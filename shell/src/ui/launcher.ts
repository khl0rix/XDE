import { animationsEnabled, getAnimationSoftness } from '../core/animationPolicy.js';
import { springInterruptDurationMs, springParamsFor } from '../core/springTable.js';
import { cancelActorMotion, runPresetSpring } from '../compositor/motion.js';
import { PointerDrag } from './pointerDrag.js';
import type { XdeDock } from './dock.js';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as IBusManager from 'resource:///org/gnome/shell/misc/ibusManager.js';
import { ensureActorVisibleInScrollView } from 'resource:///org/gnome/shell/misc/animationUtils.js';
import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { isActorAlive, SafeModalGrab, trackActor } from '../core/actorSafe.js';
import { MaterialTier } from '../core/config.js';
import { attachGel } from '../compositor/gel.js';
import { GlassManager } from '../compositor/glassManager.js';

interface CategorySpec {
    readonly id: string;
    readonly label: string;
    readonly match?: readonly string[];
}

const CATEGORIES: readonly CategorySpec[] = [
    { id: 'all', label: 'All' },
    { id: 'utilities', label: 'Utilities', match: ['Utility', 'Accessories', 'FileManager', 'Archiving', 'Calculator'] },
    { id: 'dev', label: 'Developer Tools', match: ['Development', 'IDE', 'TextEditor', 'TerminalEmulator'] },
    { id: 'productivity', label: 'Productivity', match: ['Office', 'Finance', 'Spreadsheet', 'WordProcessor', 'Presentation', 'Calendar'] },
    { id: 'entertainment', label: 'Entertainment', match: ['AudioVideo', 'Audio', 'Video', 'Game', 'Graphics', 'Photography', 'Viewer'] },
    { id: 'social', label: 'Social', match: ['Network', 'WebBrowser', 'Email', 'Chat', 'InstantMessaging'] },
    { id: 'system', label: 'System', match: ['System', 'Settings', 'PackageManager', 'Monitor'] },
];

const CARD_W = 740;
const CARD_H = 508;
const GRID_MAX_COLS = 7;
const GRID_MIN_COL_W = 94;
const LIST_MIN_TWO_COL_W = 520;
const GRID_ICON_SIZE = 56;
const LIST_ICON_SIZE = 36;

// Custom overlay whose vfunc_pick immediately stops blocking clicks the instant close() starts
const XdeLauncherOverlay = GObject.registerClass(
    class XdeLauncherOverlay extends St.Widget {
        vfunc_pick(context: any): void {
            if (!this.reactive)
                return;
            super.vfunc_pick(context);
            for (const child of this.get_children())
                child.pick(context);
        }
    },
);

/**
 * GNOME Shell 50 compatible installed-app resolver (`Shell.AppSystem.get_installed()` -> `Shell.App[]`).
 */
export function getVisibleInstalledApps(): any[] {
    const appSys = Shell.AppSystem.get_default();
    const usage = Shell.AppUsage.get_default();
    const seen = new Set<string>();
    const out: any[] = [];

    const collect = (list: any[]) => {
        for (const entry of list) {
            let app: any = null;
            if (typeof entry?.create_icon_texture === 'function') {
                if (entry.get_app_info?.()?.should_show?.() === false) continue;
                app = entry;
            } else if (typeof entry?.get_id === 'function') {
                if (typeof entry.should_show === 'function' && !entry.should_show()) continue;
                const id = entry.get_id();
                if (id) app = appSys.lookup_app(id);
            }
            if (!app) continue;
            const id = app.get_id?.();
            if (!id || seen.has(id)) continue;
            seen.add(id);
            out.push(app);
        }
    };

    try { collect((appSys.get_installed?.() as any[]) ?? []); } catch { /* ignore */ }
    if (out.length === 0) {
        try { collect((Gio.AppInfo.get_all?.() as any[]) ?? []); } catch { /* ignore */ }
    }

    out.sort((a, b) => {
        try {
            const diff = usage.compare(a.get_id(), b.get_id());
            if (diff !== 0) return diff;
        } catch { /* ignore */ }
        return (a.get_name?.() ?? '').localeCompare(b.get_name?.() ?? '');
    });
    return out;
}

/**
 * macOS 27 Floating Applications Launcher — 1:1 parity with `macos-apps-launcher@local`.
 *
 * - Strictly centered inside `workArea` (`740 × 508` responsive card + cached exterior soft shadow halo).
 * - Open animation: AppsBloom spring (0.42/0.72, Softness-aware),
 *   `pivot(0.5, 0.5)`, `scale 0.92 -> 1.00` with the spring's own ~3.8%
 *   overshoot past 1 (replacing the old hand-tuned 1.012 two-stage ease),
 *   `ty +12 -> 0`, overlay fade leading the spring; interruptible from
 *   the live transform when reopening mid-close.
 * - Close animation: immediate `SafeModalGrab.release()` + `reactive = false`,
 *   PopoverDissolve spring (0.24/1.0) driving `Shell.BlurEffect('dissolve-blur')`
 *   `radius 0 -> 22`, `scale -> 0.94`, `ty -> +6`, `opacity -> 0`.
 * - Top frequent-apps row + divider + A-Z grid, Grid/2-col List toggle, `Tab` category cycling,
 *   IBus composition guard, and right-click Pin/Unpin to Dock with OSD feedback.
 */
export class XdeLauncher {
    private _glass: GlassManager;
    private _onBeforeOpen?: () => void;
    private _overlay: any = null;
    private _shadow: any = null;
    private _card: any = null;
    private _entry: any = null;
    private _clearBtn: any = null;
    private _viewBtn: any = null;
    private _viewIcon: any = null;
    private _catScroll: any = null;
    private _catBox: any = null;
    private _catButtons = new Map<string, any>();
    private _scroll: any = null;
    private _gridBox: any = null;
    private _grab = new SafeModalGrab();
    private _isOpen = false;
    private _viewMode: 'grid' | 'list' = 'grid';
    private _activeCat = 'all';
    private _query = '';
    private _gridCols = GRID_MAX_COLS;
    private _listCols = 2;
    private _cachedApps: any[] | null = null;
    private _navItems: Array<{ app: any; actor: any }> = [];
    private _selectedIdx = -1;
    private _origShowApps: any = null;
    private _installedChangedId = 0;

    private _drag = new PointerDrag();

    constructor(glass: GlassManager, private readonly _dock: () => XdeDock | null, onBeforeOpen?: () => void) {
        this._glass = glass;
        this._onBeforeOpen = onBeforeOpen;
        this._buildOverlay();
        this._hookShowApps();
        const appSys = Shell.AppSystem.get_default();
        this._installedChangedId = appSys.connect('installed-changed', () => {
            this._cachedApps = null;
            if (this._isOpen) this._populateContent();
        });
    }

    public refreshIcons(): void {
        if (this._isOpen && !this._drag.active) this._populateContent();
    }

    private _hookShowApps(): void {
        if (Main.overview && typeof Main.overview.showApps === 'function') {
            this._origShowApps = Main.overview.showApps;
            Main.overview.showApps = () => this.toggle();
        }
    }

    private _buildOverlay(): void {
        this._overlay = new XdeLauncherOverlay({
            style_class: 'macos-apps-scrim',
            reactive: false,
            visible: false,
            x_expand: true,
            y_expand: true,
            layout_manager: new Clutter.BinLayout(),
        });
        trackActor(this._overlay);

        this._overlay.connect('button-press-event', (_a: any, ev: any) => {
            if (!this._isOpen || !isActorAlive(this._card))
                return Clutter.EVENT_PROPAGATE;
            const [ex, ey] = ev.get_coords();
            const [cx, cy] = this._card.get_transformed_position();
            const [cw, ch] = this._card.get_transformed_size();
            if (ex < cx || ex > cx + cw || ey < cy || ey > cy + ch) {
                this.close(true);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._overlay.connect('key-press-event', (_a: any, ev: any) => this._onKeyPress(ev));

        // Exterior soft drop shadow cached in Cairo (never bleeds inside transparent glass card!)
        this._shadow = new St.DrawingArea({
            reactive: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        trackActor(this._shadow);
        this._shadow.connect('repaint', (area: any) => {
            const cr = area.get_context();
            try {
                const [w, h] = area.get_surface_size();
                const q = Math.PI / 2;
                for (let i = 0; i < 24; i++) {
                    const r = 26.5 + i;
                    cr.arc(w - 50, 50, r, -q, 0);
                    cr.arc(w - 50, h - 50, r, 0, q);
                    cr.arc(50, h - 50, r, q, 2 * q);
                    cr.arc(50, 50, r, 2 * q, 3 * q);
                    cr.closePath();
                    cr.setSourceRGBA(0, 0, 0, 0.24 * Math.pow(1 - i / 24, 2));
                    cr.setLineWidth(1);
                    cr.stroke();
                }
            } finally {
                cr.$dispose();
            }
        });
        this._overlay.add_child(this._shadow);

        this._card = new St.BoxLayout({
            style_class: 'macos-apps-card',
            vertical: true,
            reactive: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        trackActor(this._card);

        // Header row: search box + clear button + grid/list toggle
        const headerRow = new St.BoxLayout({
            style_class: 'macos-apps-header',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const searchBox = new St.BoxLayout({
            style_class: 'macos-apps-search-box',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        searchBox.add_child(new St.Icon({
            icon_name: 'edit-find-symbolic',
            style_class: 'macos-apps-search-icon',
            icon_size: 20,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._entry = new St.Entry({
            style_class: 'macos-apps-search-entry',
            hint_text: 'Applications',
            can_focus: true,
            x_expand: true,
        });
        this._clearBtn = new St.Button({
            style_class: 'macos-apps-clear-btn',
            child: new St.Icon({ icon_name: 'edit-clear-symbolic', icon_size: 14 }),
            visible: false,
            can_focus: false,
        });
        this._clearBtn.connect('clicked', () => {
            this._entry.set_text('');
            global.stage.set_key_focus(this._entry.clutter_text);
        });
        this._entry.clutter_text.connect('text-changed', () => {
            const raw: string = this._entry.get_text() ?? '';
            const q = raw.trim().toLowerCase();
            this._clearBtn.visible = raw.length > 0;
            if (!this._isOpen || q === this._query) return;
            this._query = q;
            this._selectedIdx = q ? 0 : -1;
            this._populateContent();
        });
        this._entry.clutter_text.connect('activate', () => this._launchSelectedOrFirst());

        searchBox.add_child(this._entry);
        searchBox.add_child(this._clearBtn);
        headerRow.add_child(searchBox);

        this._viewIcon = new St.Icon({ icon_name: 'view-more-horizontal-symbolic', icon_size: 17 });
        this._viewBtn = new St.Button({
            style_class: 'macos-apps-more-btn',
            child: this._viewIcon,
            can_focus: false,
            reactive: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._viewBtn.connect('clicked', () => {
            this._viewMode = this._viewMode === 'grid' ? 'list' : 'grid';
            if (this._viewMode === 'list') this._viewBtn.add_style_class_name('active');
            else this._viewBtn.remove_style_class_name('active');
            this._selectedIdx = -1;
            this._populateContent();
            global.stage.set_key_focus(this._entry.clutter_text);
        });
        headerRow.add_child(this._viewBtn);
        this._card.add_child(headerRow);

        // Scrollable horizontal category pills
        this._catScroll = new St.ScrollView({
            style_class: 'macos-apps-category-scroll',
            hscrollbar_policy: St.PolicyType.EXTERNAL,
            vscrollbar_policy: St.PolicyType.NEVER,
            overlay_scrollbars: true,
            x_expand: true,
        });
        this._catBox = new St.BoxLayout({ style_class: 'macos-apps-categories', reactive: true });
        this._catScroll.set_child(this._catBox);

        for (const cat of CATEGORIES) {
            const lbl = new St.Label({ text: cat.label });
            lbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            const btn = new St.Button({
                child: lbl,
                style_class: cat.id === 'all' ? 'macos-apps-cat-pill active' : 'macos-apps-cat-pill',
                can_focus: false,
                reactive: true,
            });
            btn.connect('clicked', () => {
                this._activeCat = (this._activeCat === cat.id && cat.id !== 'all') ? 'all' : cat.id;
                this._selectedIdx = -1;
                this._syncCategoryStyles();
                this._populateContent();
                global.stage.set_key_focus(this._entry.clutter_text);
            });
            this._catBox.add_child(btn);
            this._catButtons.set(cat.id, btn);
        }
        this._card.add_child(this._catScroll);

        // Main scrollable apps grid/list
        this._scroll = new St.ScrollView({
            style_class: 'macos-apps-scroll vfade',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            y_expand: true,
            x_expand: true,
        });
        this._gridBox = new St.BoxLayout({ vertical: true, style_class: 'macos-apps-content', x_expand: true });
        this._scroll.set_child(this._gridBox);
        this._card.add_child(this._scroll);

        this._overlay.add_child(this._card);
        Main.layoutManager.uiGroup.add_child(this._overlay);

        this._glass.attach(this._card, {
            tier: MaterialTier.DeepAtmosphericGlass,
            cornerRadius: 23,
            interactivePointer: false,
        });
    }

    private _syncCategoryStyles(): void {
        for (const [id, btn] of this._catButtons.entries()) {
            if (id === this._activeCat) btn.add_style_class_name('active');
            else btn.remove_style_class_name('active');
        }
    }

    private _matchesCategory(app: any): boolean {
        if (this._activeCat === 'all') return true;
        const cat = CATEGORIES.find(c => c.id === this._activeCat);
        if (!cat?.match) return true;
        const raw: string = app.get_app_info?.()?.get_categories?.() || '';
        const tokens = raw.split(';').filter(Boolean);
        return tokens.some(t => cat.match!.includes(t));
    }

    private _attachAppActions(btn: any, app: any): void {
        btn.connect('clicked', () => this._launchApp(app));
        btn.connect('captured-event', (_a: any, ev: any) => {
            if (ev.type() !== Clutter.EventType.BUTTON_PRESS) return Clutter.EVENT_PROPAGATE;
            if (ev.get_button() === Clutter.BUTTON_PRIMARY) {
                this._drag.start(btn, ev, {
                    click: () => this._launchApp(app),
                    begin: () => {
                        this._dock()?.showDropTarget(true);
                        this._card.opacity = 100;
                        return app.create_icon_texture(44);
                    },
                    finish: () => {
                        this._card.opacity = 255;
                        this._dock()?.showDropTarget(false);
                    },
                    drop: (x, y) => {
                        if (this._dock()?.dropApp(app, x, y)) this.close(true);
                    },
                }, this._overlay);
                return Clutter.EVENT_STOP;
            }
            if (ev.get_button() !== Clutter.BUTTON_SECONDARY)
                return Clutter.EVENT_PROPAGATE;
            const appId = app?.get_id?.();
            if (!appId) return Clutter.EVENT_STOP;
            try {
                const favs = AppFavorites.getAppFavorites();
                const wasFav = favs.isFavorite(appId);
                if (wasFav) favs.removeFavorite(appId);
                else favs.addFavorite(appId);
                if (favs.isFavorite(appId) !== wasFav) {
                    const osd = Main.osdWindowManager;
                    const icon = Gio.Icon.new_for_string(wasFav ? 'list-remove-symbolic' : 'list-add-symbolic');
                    const label = wasFav ? 'Removed from Dock' : 'Pinned to Dock';
                    const show = osd.showOne ?? osd.show;
                    show.call(osd, Main.layoutManager.currentMonitor?.index ?? 0, icon, label, null);
                }
            } catch { /* ignore */ }
            return Clutter.EVENT_STOP;
        });
    }

    private _createGridTile(app: any): any {
        const box = new St.BoxLayout({
            vertical: true,
            style_class: 'macos-apps-tile-box',
            x_align: Clutter.ActorAlign.CENTER,
        });
        const iconBin = new St.Bin({
            child: app.create_icon_texture(GRID_ICON_SIZE),
            style_class: 'macos-apps-tile-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(iconBin);
        const lbl = new St.Label({
            text: app.get_name(),
            style_class: 'macos-apps-tile-label',
            x_align: Clutter.ActorAlign.CENTER,
        });
        lbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        lbl.clutter_text.line_wrap = true;
        lbl.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        lbl.clutter_text.line_alignment = Pango.Alignment.CENTER;
        box.add_child(lbl);

        const tile = new St.Button({
            child: box,
            style_class: 'macos-apps-tile',
            can_focus: false,
            reactive: true,
            x_expand: true,
        });
        // Gel on the icon; capture phase because _attachAppActions stops
        // the primary press in captured-event for drag-to-Dock.
        attachGel(tile, { target: iconBin, eventPhase: 'capture' });
        this._attachAppActions(tile, app);
        return tile;
    }

    private _createListRow(app: any): any {
        const inner = new St.BoxLayout({
            style_class: 'macos-apps-list-item-box',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const iconBin = new St.Bin({
            child: app.create_icon_texture(LIST_ICON_SIZE),
            style_class: 'macos-apps-list-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        inner.add_child(iconBin);
        const txt = new St.BoxLayout({ vertical: true, x_expand: true, y_align: Clutter.ActorAlign.CENTER });
        const title = new St.Label({ text: app.get_name(), style_class: 'macos-apps-list-name' });
        title.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        title.clutter_text.line_wrap = true;
        title.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        txt.add_child(title);
        const desc = app.get_description?.();
        if (desc) {
            const dLbl = new St.Label({ text: desc, style_class: 'macos-apps-list-desc' });
            dLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            txt.add_child(dLbl);
        }
        inner.add_child(txt);

        const rowBtn = new St.Button({
            child: inner,
            style_class: 'macos-apps-list-item',
            can_focus: false,
            reactive: true,
            x_expand: true,
        });
        attachGel(rowBtn, { target: iconBin, eventPhase: 'capture' });
        this._attachAppActions(rowBtn, app);
        return rowBtn;
    }

    private _addAppRows(apps: any[], columns: number): void {
        const isGrid = this._viewMode === 'grid';
        const gridLayout = new Clutter.GridLayout({
            column_homogeneous: true,
            column_spacing: isGrid ? 4 : 8,
            row_spacing: 4,
        });
        const grid = new St.Widget({ x_expand: true, layout_manager: gridLayout });
        for (let i = 0; i < apps.length; i++) {
            const app = apps[i];
            const btn = isGrid ? this._createGridTile(app) : this._createListRow(app);
            this._navItems.push({ app, actor: btn });
            gridLayout.attach(btn, i % columns, Math.floor(i / columns), 1, 1);
        }
        for (let col = apps.length; col < columns; col++)
            gridLayout.attach(new St.Widget({ x_expand: true }), col, 0, 1, 1);
        this._gridBox.add_child(grid);
    }

    private _populateContent(): void {
        if (!isActorAlive(this._gridBox)) return;
        this._scroll?.vadjustment?.set_value?.(0);
        this._gridBox.destroy_all_children();
        this._navItems = [];

        if (!this._cachedApps)
            this._cachedApps = getVisibleInstalledApps();

        const apps = this._cachedApps.filter(a => {
            if (!this._matchesCategory(a)) return false;
            if (!this._query) return true;
            const name = (a.get_name?.() ?? '').toLowerCase();
            const desc = (a.get_description?.() ?? '').toLowerCase();
            const id = (a.get_id?.() ?? '').toLowerCase();
            return name.includes(this._query) || desc.includes(this._query) || id.includes(this._query);
        });

        if (apps.length === 0) {
            this._gridBox.add_child(new St.Label({
                text: 'No Matching Apps',
                style_class: 'macos-apps-empty',
                x_align: Clutter.ActorAlign.CENTER,
            }));
            return;
        }

        const columns = this._viewMode === 'grid' ? this._gridCols : this._listCols;
        if (this._activeCat === 'all' && !this._query && apps.length > columns) {
            this._addAppRows(apps.slice(0, columns), columns);
            this._gridBox.add_child(new St.Widget({ style_class: 'macos-apps-divider' }));
            const alpha = apps.slice(columns).sort((a, b) => (a.get_name?.() ?? '').localeCompare(b.get_name?.() ?? ''));
            this._addAppRows(alpha, columns);
        } else {
            const cat = CATEGORIES.find(c => c.id === this._activeCat);
            const hdr = new St.BoxLayout({ style_class: 'macos-apps-section-header', x_expand: true });
            hdr.add_child(new St.Label({
                text: this._query ? 'Search results' : (cat?.label ?? 'All'),
                style_class: 'macos-apps-section-title',
            }));
            hdr.add_child(new St.Label({ text: `${apps.length}`, style_class: 'macos-apps-section-count' }));
            this._gridBox.add_child(hdr);
            this._addAppRows(apps, columns);
        }

        if (this._selectedIdx >= 0 && this._selectedIdx < this._navItems.length)
            this._navItems[this._selectedIdx].actor.add_style_class_name('selected');
    }

    private _moveSelection(idx: number): void {
        if (this._selectedIdx >= 0 && this._selectedIdx < this._navItems.length)
            this._navItems[this._selectedIdx].actor.remove_style_class_name('selected');
        this._selectedIdx = idx;
        if (this._selectedIdx >= 0 && this._selectedIdx < this._navItems.length) {
            const item = this._navItems[this._selectedIdx];
            item.actor.add_style_class_name('selected');
            try { ensureActorVisibleInScrollView(this._scroll, item.actor); } catch { /* ignore */ }
        }
    }

    private _launchApp(app: any): void {
        this.close(false);
        try {
            if (app.state === Shell.AppState.RUNNING && app.can_open_new_window?.())
                app.open_new_window(-1);
            else
                app.activate();
        } catch {
            try { app.open_new_window(-1); } catch { /* ignore */ }
        }
    }

    private _launchSelectedOrFirst(): void {
        if (this._navItems.length === 0) return;
        const idx = this._selectedIdx >= 0 && this._selectedIdx < this._navItems.length ? this._selectedIdx : 0;
        this._launchApp(this._navItems[idx].app);
    }

    private _onKeyPress(ev: any): number {
        const sym = ev.get_key_symbol();
        // Leave IBus candidate selection untouched while composing!
        if (
            global.stage.get_key_focus() === this._entry?.clutter_text &&
            IBusManager.getIBusManager?.()?._candidatePopup?._candidateArea?.mapped
        ) {
            return Clutter.EVENT_PROPAGATE;
        }
        if (sym === Clutter.KEY_Escape) {
            if (this._query.length > 0) {
                this._entry.set_text('');
                return Clutter.EVENT_STOP;
            }
            this.close(true);
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Tab || sym === Clutter.KEY_ISO_Left_Tab) {
            const idx = CATEGORIES.findIndex(c => c.id === this._activeCat);
            const step = sym === Clutter.KEY_ISO_Left_Tab ? -1 : 1;
            const next = (idx + step + CATEGORIES.length) % CATEGORIES.length;
            this._activeCat = CATEGORIES[next].id;
            this._selectedIdx = -1;
            this._syncCategoryStyles();
            this._populateContent();
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter) {
            this._launchSelectedOrFirst();
            return Clutter.EVENT_STOP;
        }
        const total = this._navItems.length;
        if (total === 0) return Clutter.EVENT_PROPAGATE;
        const cols = this._viewMode === 'grid' ? this._gridCols : this._listCols;
        if (sym === Clutter.KEY_Right) {
            this._moveSelection(this._selectedIdx < 0 ? 0 : Math.min(total - 1, this._selectedIdx + 1));
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Left) {
            this._moveSelection(this._selectedIdx < 0 ? 0 : Math.max(0, this._selectedIdx - 1));
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Down) {
            this._moveSelection(this._selectedIdx < 0 ? 0 : Math.min(total - 1, this._selectedIdx + cols));
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Up) {
            this._moveSelection(this._selectedIdx < 0 ? 0 : Math.max(0, this._selectedIdx - cols));
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    private _clearDissolve(keepBlur = false): void {
        if (isActorAlive(this._card)) {
            // The bloom/dissolve spring timeline lives on the card.
            cancelActorMotion(this._card);
            this._card.remove_all_transitions();
            if (!keepBlur)
                try { this._card.remove_effect_by_name?.('dissolve-blur'); } catch { /* ignore */ }
        }
        if (isActorAlive(this._shadow))
            this._shadow.remove_all_transitions();
    }

    public open(): void {
        if (this._isOpen || !isActorAlive(this._overlay) || !isActorAlive(this._card))
            return;
        this._onBeforeOpen?.();
        if (Main.overview.visible) Main.overview.hide();

        const mon = Main.layoutManager.currentMonitor ?? Main.layoutManager.primaryMonitor;
        if (!mon) return;

        // Strictly centered inside monitor workArea — exact 1:1 parity with `macos-apps-launcher@local`!
        const workArea = Main.layoutManager.getWorkAreaForMonitor(mon.index);
        const hInset = Math.min(32, Math.floor(workArea.width * 0.03));
        const vInset = Math.min(34, Math.floor(workArea.height * 0.04));
        const width = Math.min(CARD_W, workArea.width - 2 * hInset);
        const height = Math.min(CARD_H, workArea.height - 2 * vInset);

        this._overlay.set_position(workArea.x, workArea.y);
        this._overlay.set_size(workArea.width, workArea.height);
        this._shadow.set_size(width + 48, height + 48);
        this._card.set_size(width, height);

        const contentW = width - 44;
        this._gridCols = Math.max(1, Math.min(GRID_MAX_COLS, Math.floor(contentW / GRID_MIN_COL_W)));
        this._listCols = contentW >= LIST_MIN_TWO_COL_W ? 2 : 1;

        this._query = '';
        this._activeCat = 'all';
        this._selectedIdx = -1;
        this._entry.set_text('');
        this._clearBtn.visible = false;
        this._catScroll?.hadjustment?.set_value?.(0);
        this._syncCategoryStyles();
        this._populateContent();

        const freshOpen = !this._overlay.visible;
        const animate = animationsEnabled();
        // Capture the live transform before _clearDissolve cancels the
        // close spring: reopening mid-dissolve blooms from exactly where
        // the card currently is (scale/ty/overlay opacity/blur radius).
        const blurFx = this._card.get_effect?.('dissolve-blur');
        const startScale = freshOpen || !animate ? (animate ? 0.92 : 1.0) : this._card.scale_x;
        const startTy = freshOpen || !animate ? (animate ? 12 : 0) : this._card.translation_y;
        const startOverlayOpacity = freshOpen || !animate
            ? (animate ? 0 : 255) : this._overlay.opacity;
        const startBlur = freshOpen || !animate ? 0 : Math.max(0, blurFx?.radius ?? 0);
        this._overlay.remove_transition('opacity');
        this._clearDissolve(!freshOpen && animate);

        if (freshOpen)
            this._card.opacity = 255;
        this._overlay.opacity = startOverlayOpacity;
        for (const actor of [this._card, this._shadow]) {
            actor.set_pivot_point(0.5, 0.5);
            actor.set({
                scale_x: startScale,
                scale_y: startScale,
                translation_y: startTy,
            });
        }

        this._isOpen = true;
        this._overlay.reactive = true;
        this._overlay.show();
        Main.uiGroup.set_child_above_sibling(this._overlay, null);
        this._grab.acquire(this._overlay, Shell.ActionMode.SYSTEM_MODAL);
        global.stage.set_key_focus(this._entry.clutter_text);

        if (!animate) {
            this._overlay.opacity = 255;
            this._clearDissolve(false);
            return;
        }

        // AppsBloom spring drives card + shadow + overlay + blur from one
        // timeline (on the card), so they can never drift apart. The
        // spring overshoots scale past 1 by ~0.3% (3.8% of the 0.08
        // travel) — the bloom settle the old two-stage ease faked.
        const remaining = Math.max(
            (255 - startOverlayOpacity) / 255,
            Math.min(1, Math.abs(1 - startScale) / 0.08),
        );
        const duration = springInterruptDurationMs(
            springParamsFor('AppsBloom', getAnimationSoftness()), remaining);
        const card = this._card;
        const shadow = this._shadow;
        const overlay = this._overlay;
        runPresetSpring(card, 'AppsBloom', s => {
            const scale = startScale + (1 - startScale) * s;
            const ty = startTy * (1 - s);
            for (const actor of [card, shadow]) {
                if (!isActorAlive(actor)) continue;
                actor.set_scale(scale, scale);
                actor.translation_y = ty;
            }
            if (isActorAlive(overlay))
                overlay.opacity = Math.round(startOverlayOpacity +
                    (255 - startOverlayOpacity) * Math.min(1, Math.max(0, s) * 1.7));
            if (blurFx && startBlur > 0) {
                try { blurFx.radius = startBlur * Math.max(0, 1 - s); } catch { /* ignore */ }
            }
        }, () => {
            if (!this._isOpen) return;
            for (const actor of [card, shadow]) {
                if (isActorAlive(actor))
                    actor.set({ scale_x: 1.0, scale_y: 1.0, translation_y: 0 });
            }
            if (isActorAlive(overlay))
                overlay.opacity = 255;
            if (isActorAlive(card))
                try { card.remove_effect_by_name('dissolve-blur'); } catch { /* ignore */ }
        }, { durationMs: duration });
    }

    public close(animate = true): void {
        this._drag.cancel();
        if (!isActorAlive(this._overlay)) {
            this._grab.release();
            return;
        }
        if (!this._isOpen && animate) {
            this._grab.release();
            return;
        }
        this._isOpen = false;
        this._overlay.reactive = false;
        this._grab.release();

        // Capture the live bloom transform before cancelling it: closing
        // mid-bloom dissolves from exactly where the card is.
        const startScale = isActorAlive(this._card) ? this._card.scale_x : 1;
        const startTy = isActorAlive(this._card) ? this._card.translation_y : 0;
        const startOverlayOpacity = this._overlay.opacity;
        const existingBlur = this._card.get_effect?.('dissolve-blur');
        const startBlur = Math.max(0, existingBlur?.radius ?? 0);
        this._overlay.remove_transition('opacity');
        this._clearDissolve(true);

        if (!animate || !this._overlay.visible || !animationsEnabled()) {
            this._clearDissolve(false);
            this._overlay.hide();
            return;
        }

        let blurFx = existingBlur;
        if (!blurFx) {
            blurFx = new Shell.BlurEffect({
                mode: Shell.BlurMode.ACTOR,
                radius: 0,
                brightness: 1,
            });
            this._card.add_effect_with_name('dissolve-blur', blurFx);
        }

        const remaining = Math.max(
            startOverlayOpacity / 255,
            Math.min(1, Math.abs(startScale - 0.94) / 0.06),
        );
        const duration = springInterruptDurationMs(
            springParamsFor('PopoverDissolve', getAnimationSoftness()), remaining);
        const card = this._card;
        const shadow = this._shadow;
        const overlay = this._overlay;
        runPresetSpring(card, 'PopoverDissolve', s => {
            const scale = startScale + (0.94 - startScale) * s;
            const ty = startTy + (6 - startTy) * s;
            for (const actor of [card, shadow]) {
                if (!isActorAlive(actor)) continue;
                actor.set_scale(scale, scale);
                actor.translation_y = ty;
            }
            if (isActorAlive(overlay))
                overlay.opacity = Math.round(
                    startOverlayOpacity * (1 - Math.min(1, Math.max(0, s) * 1.25)));
            try { blurFx.radius = startBlur + (22 - startBlur) * Math.min(1, Math.max(0, s)); }
            catch { /* ignore */ }
        }, () => {
            if (!this._isOpen && isActorAlive(overlay)) {
                overlay.hide();
                this._clearDissolve(false);
            }
        }, { durationMs: duration });
    }

    public toggle(): void {
        if (this._isOpen) this.close(true);
        else this.open();
    }

    public destroy(): void {
        this.close(false);
        this._grab.release();
        if (this._installedChangedId) {
            try { Shell.AppSystem.get_default().disconnect(this._installedChangedId); } catch { /* ignore */ }
            this._installedChangedId = 0;
        }
        if (this._origShowApps && Main.overview) {
            Main.overview.showApps = this._origShowApps;
            this._origShowApps = null;
        }
        if (isActorAlive(this._card)) this._glass.detach(this._card);
        if (isActorAlive(this._overlay)) this._overlay.destroy();
        this._overlay = null;
        this._shadow = null;
        this._card = null;
        this._cachedApps = null;
    }
}
