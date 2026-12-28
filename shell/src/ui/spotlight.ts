import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';
import { ConfigManager, MaterialTier, spawnManagedGtkApp } from '../core/config.js';
import { createSpotlightEffect, SpringPreset, springDurationMs, springEval } from '../core/native.js';
import { PowerProfilesClient } from '../core/powerProfiles.js';
import { GlassManager } from '../compositor/glassManager.js';
import { cancelActorMotion, runSpringTimeline } from '../compositor/motion.js';
import { getVisibleInstalledApps } from './launcher.js';

type SpotlightMode = 'all' | 'apps' | 'files' | 'actions' | 'clipboard';

interface SearchResult {
    title: string;
    subtitle: string;
    iconName?: string;
    iconWidget?: any;
    activate: () => void;
}

const STAGE_W = 776;
const STAGE_H = 74;
const PILL_W = 496;
const PILL_H = 56;
const BUBBLE_R = 26;
const BUBBLE_GAP = 10;

/**
 * macOS 27 Floating Spotlight Search Pill + 4 Liquid-Detaching Circular Action Bubbles
 * (`Apps`, `Files`, `Actions`, `Clipboard`).
 *
 * Driven by our single-draw-call WGSL metaball shader (`Xde.SpotlightEffect`) and Rust
 * `SpringPreset.SpotlightFan` — faithfully reproducing `60fps_spotlight_fan.jpg` where
 * the search pill shifts left as 4 crystal bubbles stretch and detach from its right cap!
 *
 * Keybinding: `<Alt>space` (keeps `<Super>space` completely untouched for Rime IME!).
 */
export class XdeSpotlight {
    private _config: ConfigManager;
    private _glass: GlassManager;
    private _power: PowerProfilesClient;
    private _openAppsGrid: () => void;
    private _onBeforeOpen?: () => void;

    private _overlay: any = null;
    private _barGroup: any = null;
    private _spotEffect: any = null;
    private _pillUi: any = null;
    private _entry: any = null;
    private _bubbleBtns: any[] = [];
    private _resultsCard: any = null;
    private _resultsBox: any = null;

    private _grab: any = null;
    private _isOpen = false;
    private _mode: SpotlightMode = 'all';
    private _results: SearchResult[] = [];
    private _resultRows: any[] = [];
    private _selectedIdx = 0;
    private _clipboardHistory: string[] = [];
    private _lastClipText = '';
    private _clipSigId = 0;
    private _keybindingRegistered = false;
    private _unsubConfig: () => void;

    constructor(
        config: ConfigManager,
        glass: GlassManager,
        power: PowerProfilesClient,
        openAppsGrid: () => void,
        onBeforeOpen?: () => void,
    ) {
        this._config = config;
        this._glass = glass;
        this._power = power;
        this._openAppsGrid = openAppsGrid;
        this._onBeforeOpen = onBeforeOpen;

        this._build();
        this._watchClipboard();
        this._registerKeybinding();
        this._unsubConfig = config.onChange(() => {
            if (this._isOpen) this._updateShaderState(1.0, 1.0);
        });
    }

    private _registerKeybinding(): void {
        const settings = this._config.rawSettings;
        if (!settings || !Main.wm?.addKeybinding)
            return;
        try {
            Main.wm.addKeybinding(
                'spotlight-shortcut',
                settings,
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
                () => this.toggle(),
            );
            this._keybindingRegistered = true;
        } catch (e) {
            console.warn(`[XDE] Could not bind Spotlight shortcut: ${e}`);
        }
    }

    private _watchClipboard(): void {
        try {
            const sel = global.display?.get_selection?.();
            if (sel) {
                this._clipSigId = sel.connect('owner-changed', (_s: any, type: number) => {
                    if (type === Meta.SelectionType.SELECTION_CLIPBOARD)
                        this._captureClipboardAsync();
                });
            }
        } catch { /* ignore */ }
    }

    private _captureClipboardAsync(): void {
        try {
            St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD, (_cb: any, text: string | null) => {
                const clean = (text || '').trim();
                if (!clean || clean === this._lastClipText || clean.length > 4000)
                    return;
                this._lastClipText = clean;
                this._clipboardHistory = [
                    clean,
                    ...this._clipboardHistory.filter(t => t !== clean),
                ].slice(0, 15);
            });
        } catch { /* ignore */ }
    }

    private _build(): void {
        this._overlay = new St.Widget({
            name: 'xde-spotlight-scrim',
            reactive: true,
            visible: false,
        });
        this._overlay.connect('button-press-event', (_a: any, ev: any) => {
            const [ex, ey] = ev.get_coords();
            const inActor = (a: any) => {
                if (!a?.visible) return false;
                const [x, y] = a.get_transformed_position();
                const [w, h] = a.get_transformed_size();
                return ex >= x && ex <= x + w && ey >= y && ey <= y + h;
            };
            if (!inActor(this._barGroup) && !inActor(this._resultsCard)) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Fixed-bounds bar container for pill + 4 right-side liquid bubbles
        this._barGroup = new St.Widget({
            name: 'xde-spotlight-bar-group',
            reactive: true,
            width: STAGE_W,
            height: STAGE_H,
        });

        // Native single-draw-call WGSL metaball shader attached directly to `_barGroup`
        // (uses hardware Cogl blit, zero Clutter.Clone, paints foreground pill + bubbles cleanly on top!)
        this._spotEffect = createSpotlightEffect(this._glass.scaleFactor());
        if (this._spotEffect) {
            this._barGroup.add_effect_with_name('xde-spotlight-liquid', this._spotEffect);
        }

        // Foreground search input pill
        this._pillUi = new St.BoxLayout({
            style_class: this._spotEffect ? 'xde-spotlight-pill native' : 'xde-spotlight-pill',
            width: PILL_W,
            height: PILL_H,
            y: Math.round((STAGE_H - PILL_H) / 2),
            reactive: true,
        });
        this._pillUi.add_child(new St.Icon({
            icon_name: 'edit-find-symbolic',
            style_class: 'xde-spotlight-search-icon',
            icon_size: 20,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._entry = new St.Entry({
            style_class: 'xde-spotlight-entry',
            hint_text: 'Spotlight Search',
            can_focus: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._entry.clutter_text.connect('text-changed', () => this._refreshResults());
        this._entry.clutter_text.connect('activate', () => this._activateSelected());
        this._entry.clutter_text.connect('key-press-event', (_t: any, ev: any) => this._onKeyPress(ev));
        this._pillUi.add_child(this._entry);
        this._barGroup.add_child(this._pillUi);

        // 4 circular action bubble foreground buttons (Apps, Files, Actions, Clipboard)
        const modes: Array<{ mode: SpotlightMode; icon: string; tip: string }> = [
            { mode: 'apps', icon: 'view-app-grid-symbolic', tip: 'Apps' },
            { mode: 'files', icon: 'folder-symbolic', tip: 'Files' },
            { mode: 'actions', icon: 'system-run-symbolic', tip: 'Actions' },
            { mode: 'clipboard', icon: 'edit-paste-symbolic', tip: 'Clipboard' },
        ];

        for (let i = 0; i < modes.length; i++) {
            const spec = modes[i];
            const btn = new St.Button({
                style_class: this._spotEffect ? 'xde-spotlight-bubble native' : 'xde-spotlight-bubble',
                accessible_name: spec.tip,
                reactive: true,
                width: BUBBLE_R * 2,
                height: BUBBLE_R * 2,
                y: Math.round((STAGE_H - BUBBLE_R * 2) / 2),
            });
            btn.set_child(new St.Icon({
                icon_name: spec.icon,
                icon_size: 19,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            btn.connect('clicked', () => {
                if (spec.mode === 'apps' && this._mode === 'apps' && !this._entry.text.trim()) {
                    this.close();
                    this._openAppsGrid();
                    return;
                }
                this._setMode(this._mode === spec.mode ? 'all' : spec.mode);
            });
            this._barGroup.add_child(btn);
            this._bubbleBtns.push(btn);
        }

        // Pointer reactive rim sweep across Spotlight pill + bubbles
        this._barGroup.connect('motion-event', (_a: any, ev: any) => {
            if (!this._spotEffect) return Clutter.EVENT_PROPAGATE;
            const [ex] = ev.get_coords();
            const [bx] = this._barGroup.get_transformed_position();
            this._spotEffect.set_pointer((ex - bx) * this._glass.scaleFactor(), 1.0);
            return Clutter.EVENT_PROPAGATE;
        });
        this._barGroup.connect('leave-event', () => {
            this._spotEffect?.set_pointer(0, 0.0);
            return Clutter.EVENT_PROPAGATE;
        });

        // Floating Carved-Center results card below the search bar
        this._resultsCard = new St.BoxLayout({
            vertical: true,
            style_class: 'xde-spotlight-results',
            width: PILL_W,
            visible: false,
            reactive: true,
        });
        this._resultsBox = new St.BoxLayout({ vertical: true, style_class: 'xde-spotlight-results-list' });
        this._resultsCard.add_child(this._resultsBox);

        this._overlay.add_child(this._barGroup);
        this._overlay.add_child(this._resultsCard);
        Main.uiGroup.add_child(this._overlay);

        this._glass.attach(this._resultsCard, {
            tier: MaterialTier.FrostedLiquidGlass,
            cornerRadius: 23,
            interactivePointer: true,
        });
    }

    private _modeIndex(): number {
        return ['apps', 'files', 'actions', 'clipboard'].indexOf(this._mode);
    }

    private _setMode(mode: SpotlightMode): void {
        this._mode = mode;
        const idx = this._modeIndex();
        for (let i = 0; i < this._bubbleBtns.length; i++) {
            if (i === idx) this._bubbleBtns[i].add_style_class_name('active');
            else this._bubbleBtns[i].remove_style_class_name('active');
        }
        const hints: Record<SpotlightMode, string> = {
            all: 'Spotlight Search',
            apps: 'Search Applications…',
            files: 'Search Files…',
            actions: 'Search System Actions…',
            clipboard: 'Clipboard History…',
        };
        this._entry.hint_text = hints[mode];
        this._updateShaderState(1.0, 1.0);
        this._refreshResults();
        this._entry.grab_key_focus();
    }

    private _updateShaderState(blurMix: number, opacity: number): void {
        this._spotEffect?.set_state(
            blurMix,
            opacity,
            this._modeIndex(),
            this._config.current.glassClarityMode,
        );
    }

    private _applyLiquidFanFrame(elapsedMs: number): void {
        const scale = this._glass.scaleFactor();
        const cy = STAGE_H * 0.5;
        const pillCenterStart = STAGE_W * 0.5;
        const pillCenterEnd = PILL_W * 0.5 + 8;

        // Stage 1 (0..45ms): pill pops in centered
        const pPop = Math.min(1, elapsedMs / 48);
        const popEase = 1 - Math.pow(1 - pPop, 3);

        // Stage 2 (42..300ms): pill shifts left while 4 bubbles peel out from right cap!
        const tFan = Math.max(0, elapsedMs - 40);
        const sPill = springEval(SpringPreset.SpotlightFan, tFan, 0);
        const pillCx = pillCenterStart + (pillCenterEnd - pillCenterStart) * sPill;
        const pillRightEdge = pillCx + PILL_W * 0.5;

        this._pillUi.x = Math.round(pillCx - PILL_W * 0.5);
        this._pillUi.opacity = Math.round(255 * popEase);

        const bubbleTargets = [0, 1, 2, 3].map(
            i => pillCenterEnd + PILL_W * 0.5 + 14 + BUBBLE_R + i * (BUBBLE_R * 2 + BUBBLE_GAP),
        );
        const bx: number[] = [];
        const br: number[] = [];

        for (let i = 0; i < 4; i++) {
            const stagger = i * 24;
            const ti = Math.max(0, tFan - stagger);
            const si = springEval(SpringPreset.SpotlightFan, ti, 0);
            const startX = pillRightEdge - BUBBLE_R * 0.85;
            const curX = startX + (bubbleTargets[i] - startX) * si;
            const curR = BUBBLE_R * Math.max(0, Math.min(1.03, si * 1.15));
            bx.push(curX);
            br.push(curR);

            const btn = this._bubbleBtns[i];
            btn.x = Math.round(curX - BUBBLE_R);
            // Icons fade in gently during second half of bubble detachment (matching 60fps_spotlight_fan.jpg)
            btn.opacity = Math.round(255 * Math.max(0, Math.min(1, (si - 0.35) / 0.55)));
        }

        // Liquid glass meniscus neck peaks during detachment then snaps cleanly to 0!
        const neckEnv = tFan <= 0 ? 0 : Math.sin(Math.min(1, tFan / 170) * Math.PI);
        const metaballK = 22.0 * Math.max(0, neckEnv) * scale;

        if (this._spotEffect) {
            this._spotEffect.set_scale_factor(scale);
            this._spotEffect.set_layout(
                pillCx * scale, cy * scale,
                (PILL_W * 0.5 * (0.96 + 0.04 * popEase)) * scale,
                (PILL_H * 0.5 * (0.96 + 0.04 * popEase)) * scale,
                bx[0] * scale, br[0] * scale,
                bx[1] * scale, br[1] * scale,
                bx[2] * scale, br[2] * scale,
                bx[3] * scale, br[3] * scale,
                metaballK,
            );
            this._updateShaderState(Math.min(1, elapsedMs / 80), popEase);
        }
    }

    private _collectActions(q: string): SearchResult[] {
        const sys = SystemActions.getDefault();
        const all: SearchResult[] = [
            { title: 'Open Applications Grid', subtitle: 'Action · macOS 27 Apps Launcher', iconName: 'view-app-grid-symbolic', activate: () => this._openAppsGrid() },
            { title: 'Toggle Dark / Light Appearance', subtitle: 'Action · System Theme', iconName: 'weather-clear-night-symbolic', activate: () => {
                try {
                    const s = new Gio.Settings({ schema_id: 'org.gnome.desktop.interface' });
                    s.set_string('color-scheme', s.get_string('color-scheme') === 'prefer-dark' ? 'default' : 'prefer-dark');
                } catch { /* ignore */ }
            } },
            { title: 'Screenshot', subtitle: 'Action · Capture Screen or Window', iconName: 'applets-screenshooter-symbolic', activate: () => Main.screenshotUI?.open?.() },
            { title: 'Performance Power Mode', subtitle: 'Action · ROG Power Profile', iconName: 'power-profile-performance-symbolic', activate: () => this._power.setProfile('performance') },
            { title: 'Balanced Power Mode', subtitle: 'Action · ROG Power Profile', iconName: 'power-profile-balanced-symbolic', activate: () => this._power.setProfile('balanced') },
            { title: 'Power Saver Mode', subtitle: 'Action · ROG Power Profile', iconName: 'power-profile-power-saver-symbolic', activate: () => this._power.setProfile('power-saver') },
            { title: 'Glass Clarity: Ultra Clear', subtitle: 'Action · Yadokari Carved-Center Crystal', iconName: 'applications-graphics-symbolic', activate: () => this._config.setClarity('clear') },
            { title: 'Glass Clarity: Balanced Clear', subtitle: 'Action · Adaptive macOS 27 Default', iconName: 'applications-graphics-symbolic', activate: () => this._config.setClarity('balanced') },
            { title: 'Glass Clarity: Frosted', subtitle: 'Action · High Contrast Frosted Glass', iconName: 'applications-graphics-symbolic', activate: () => this._config.setClarity('frosted') },
            { title: 'System Settings', subtitle: 'Action · GNOME Control Center', iconName: 'preferences-system-symbolic', activate: () => spawnManagedGtkApp('gnome-control-center') },
            { title: 'Lock Screen', subtitle: 'Action · Security', iconName: 'system-lock-screen-symbolic', activate: () => Main.screenShield?.lock(true) },
            { title: 'Sleep', subtitle: 'Action · Suspend System', iconName: 'weather-clear-night-symbolic', activate: () => sys.activateSuspend() },
        ];
        if (!q) return all.slice(0, 7);
        return all.filter(a => a.title.toLowerCase().includes(q) || a.subtitle.toLowerCase().includes(q)).slice(0, 7);
    }

    private _collectFiles(q: string): SearchResult[] {
        const out: SearchResult[] = [];
        const home = GLib.get_home_dir();
        const dirs = ['Desktop', 'Documents', 'Downloads'].map(d => GLib.build_filenamev([home, d]));
        for (const dirPath of dirs) {
            try {
                const dir = Gio.File.new_for_path(dirPath);
                const en = dir.enumerate_children('standard::name,standard::type', Gio.FileQueryInfoFlags.NONE, null);
                let fi: any;
                while ((fi = en.next_file(null)) !== null) {
                    const name: string = fi.get_name();
                    if (name.startsWith('.')) continue;
                    if (q && !name.toLowerCase().includes(q)) continue;
                    const child = dir.get_child(name);
                    const isDir = fi.get_file_type() === Gio.FileType.DIRECTORY;
                    out.push({
                        title: name,
                        subtitle: dirPath.replace(home, '~'),
                        iconName: isDir ? 'folder-symbolic' : 'text-x-generic-symbolic',
                        activate: () => { try { Gio.AppInfo.launch_default_for_uri(child.get_uri(), null); } catch { /* ignore */ } },
                    });
                    if (out.length >= 8) break;
                }
                en.close(null);
            } catch { /* ignore */ }
            if (out.length >= 8) break;
        }
        return out;
    }

    private _collectApps(q: string): SearchResult[] {
        const apps = getVisibleInstalledApps();
        const matched = apps
            .filter(a => {
                if (!q) return true;
                const n = (a.get_name?.() ?? '').toLowerCase();
                const d = (a.get_description?.() ?? '').toLowerCase();
                const id = (a.get_id?.() ?? '').toLowerCase();
                return n.includes(q) || d.includes(q) || id.includes(q);
            })
            .sort((a, b) => {
                const an = (a.get_name?.() ?? '').toLowerCase();
                const bn = (b.get_name?.() ?? '').toLowerCase();
                const ap = q && an.startsWith(q) ? 0 : 1;
                const bp = q && bn.startsWith(q) ? 0 : 1;
                return ap !== bp ? ap - bp : an.localeCompare(bn);
            })
            .slice(0, this._mode === 'apps' ? 8 : 5);

        return matched.map(app => ({
            title: app.get_name(),
            subtitle: app.get_description?.() || 'Application',
            iconWidget: app.create_icon_texture(26),
            activate: () => app.activate(),
        }));
    }

    private _collectClipboard(q: string): SearchResult[] {
        const list = this._clipboardHistory.filter(t => !q || t.toLowerCase().includes(q)).slice(0, 8);
        return list.map((text, idx) => ({
            title: text.replace(/\s+/g, ' ').slice(0, 72),
            subtitle: `Clipboard #${idx + 1} · Press Enter to copy`,
            iconName: 'edit-paste-symbolic',
            activate: () => {
                try { St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text); } catch { /* ignore */ }
            },
        }));
    }

    public refreshIcons(): void {
        if (this._isOpen) this._refreshResults();
    }

    private _refreshResults(): void {
        if (!this._resultsBox || !this._resultsCard) return;
        this._resultsBox.destroy_all_children();
        this._resultRows = [];

        const q = (this._entry?.text ?? '').trim().toLowerCase();
        if (this._mode === 'all' && !q) {
            this._results = [];
            this._resultsCard.visible = false;
            return;
        }

        if (this._mode === 'apps') this._results = this._collectApps(q);
        else if (this._mode === 'files') this._results = this._collectFiles(q);
        else if (this._mode === 'actions') this._results = this._collectActions(q);
        else if (this._mode === 'clipboard') this._results = this._collectClipboard(q);
        else {
            this._results = [
                ...this._collectApps(q).slice(0, 4),
                ...this._collectActions(q).slice(0, 2),
                ...this._collectFiles(q).slice(0, 2),
            ];
        }

        this._selectedIdx = 0;
        if (this._results.length === 0) {
            this._resultsBox.add_child(new St.Label({
                text: this._mode === 'clipboard' ? 'Clipboard history is empty' : 'No matching results',
                style_class: 'xde-spotlight-empty',
            }));
            this._resultsCard.visible = true;
            return;
        }

        for (let i = 0; i < this._results.length; i++) {
            const item = this._results[i];
            const row = new St.Button({
                style_class: i === 0 ? 'xde-spotlight-row selected' : 'xde-spotlight-row',
                reactive: true,
                x_expand: true,
                x_align: Clutter.ActorAlign.FILL,
            });
            const box = new St.BoxLayout({
                style_class: 'xde-spotlight-row-inner',
                x_expand: true,
                x_align: Clutter.ActorAlign.FILL,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const iconBin = new St.Bin({
                style_class: 'xde-spotlight-row-icon',
                child: item.iconWidget ?? new St.Icon({ icon_name: item.iconName || 'system-search-symbolic', icon_size: 20 }),
                y_align: Clutter.ActorAlign.CENTER,
            });
            const txt = new St.BoxLayout({
                vertical: true,
                x_expand: true,
                x_align: Clutter.ActorAlign.START,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const tLbl = new St.Label({
                text: item.title,
                style_class: 'xde-spotlight-row-title',
                x_align: Clutter.ActorAlign.START,
            });
            tLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            const sLbl = new St.Label({
                text: item.subtitle,
                style_class: 'xde-spotlight-row-sub',
                x_align: Clutter.ActorAlign.START,
            });
            sLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            txt.add_child(tLbl);
            txt.add_child(sLbl);
            box.add_child(iconBin);
            box.add_child(txt);
            row.set_child(box);
            row.connect('clicked', () => {
                this.close();
                item.activate();
            });
            this._resultsBox.add_child(row);
            this._resultRows.push(row);
        }
        this._resultsCard.visible = true;
    }

    private _setSelected(idx: number): void {
        if (this._resultRows.length === 0) return;
        this._resultRows[this._selectedIdx]?.remove_style_class_name('selected');
        this._selectedIdx = (idx + this._resultRows.length) % this._resultRows.length;
        this._resultRows[this._selectedIdx]?.add_style_class_name('selected');
    }

    private _activateSelected(): void {
        const item = this._results[this._selectedIdx];
        if (!item) return;
        this.close();
        item.activate();
    }

    private _onKeyPress(ev: any): number {
        const sym = ev.get_key_symbol();
        if (sym === Clutter.KEY_Escape) {
            this.close();
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Down) {
            this._setSelected(this._selectedIdx + 1);
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Up) {
            this._setSelected(this._selectedIdx - 1);
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Tab) {
            const cycle: SpotlightMode[] = ['all', 'apps', 'files', 'actions', 'clipboard'];
            this._setMode(cycle[(cycle.indexOf(this._mode) + 1) % cycle.length]);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    public open(): void {
        if (this._isOpen || !this._overlay) return;
        this._onBeforeOpen?.();
        if (Main.overview.visible) Main.overview.hide();
        this._captureClipboardAsync();

        const mon = Main.layoutManager.primaryMonitor;
        if (mon) {
            this._overlay.set_position(mon.x, mon.y);
            this._overlay.set_size(mon.width, mon.height);
            const bx = Math.round((mon.width - STAGE_W) * 0.5);
            const by = Math.round(mon.height * 0.22);
            this._barGroup.set_position(bx, by);
            this._resultsCard.set_position(bx + 8, by + STAGE_H + 8);
        }

        this._isOpen = true;
        this._mode = 'all';
        this._entry.text = '';
        this._setMode('all');
        this._resultsCard.visible = false;
        this._overlay.visible = true;

        try {
            this._grab = Main.pushModal(this._overlay, { actionMode: Shell.ActionMode.POPUP });
        } catch {
            this._grab = null;
        }

        const fanDur = springDurationMs(SpringPreset.SpotlightFan) + 70;
        runSpringTimeline(
            this._barGroup,
            fanDur,
            (elapsedMs) => this._applyLiquidFanFrame(elapsedMs),
            () => this._applyLiquidFanFrame(fanDur),
        );
        this._entry.grab_key_focus();
    }

    public close(): void {
        if (!this._isOpen || !this._overlay) return;
        this._isOpen = false;
        if (this._grab) {
            try { Main.popModal(this._grab); } catch { /* ignore */ }
            this._grab = null;
        }
        this._resultsCard.visible = false;

        runSpringTimeline(
            this._barGroup,
            110,
            (elapsedMs) => {
                const p = Math.min(1, elapsedMs / 110);
                const e = 1 - Math.pow(1 - p, 2);
                const alpha = 1 - e;
                this._barGroup.opacity = Math.round(255 * alpha);
                this._updateShaderState(1 - e * 0.5, alpha);
            },
            () => {
                if (!this._isOpen && this._overlay) {
                    this._overlay.visible = false;
                    this._barGroup.opacity = 255;
                }
            },
        );
    }

    public toggle(): void {
        if (this._isOpen) this.close();
        else this.open();
    }

    public destroy(): void {
        this._unsubConfig();
        cancelActorMotion(this._barGroup);
        if (this._keybindingRegistered && Main.wm?.removeKeybinding) {
            try { Main.wm.removeKeybinding('spotlight-shortcut'); } catch { /* ignore */ }
            this._keybindingRegistered = false;
        }
        if (this._clipSigId) {
            try { global.display?.get_selection?.()?.disconnect(this._clipSigId); } catch { /* ignore */ }
            this._clipSigId = 0;
        }
        if (this._grab) {
            try { Main.popModal(this._grab); } catch { /* ignore */ }
            this._grab = null;
        }
        if (this._resultsCard) this._glass.detach(this._resultsCard);
        if (this._overlay) {
            this._overlay.destroy();
            this._overlay = null;
        }
    }
}
