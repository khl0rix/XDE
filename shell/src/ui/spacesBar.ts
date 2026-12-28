import { animationsEnabled } from '../core/animationPolicy.js';
import { settle } from '../compositor/timing.js';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { isActorAlive, trackActor } from '../core/actorSafe.js';
import { MaterialTier } from '../core/config.js';
import { GlassManager } from '../compositor/glassManager.js';

const DndMod: any = DND;

export const SPACES_BAR_COLLAPSED_H = 38;
export const SPACES_BAR_EXPANDED_H = 134;

export type SharpBgResolver = (monitorIndex: number) => any | null;

interface SpaceRecord {
    ws: any;
    index: number;
    pillBtn: any;
    pillLabel: any;
    slot: any;
    frameWrap: any;
    ringBin: any;
    card: any;
    bgClone: any | null;
    winLayer: any;
    closeBtn: any;
    thumbLabel: any;
}

/**
 * Authentic macOS Tahoe / Sequoia Mission Control Top Spaces Bar (Reusable Per-Workspace Pool).
 *
 * - Reuses pill buttons, thumbnail cards, and sharp wallpaper clones per `Meta.Workspace`
 *   (zero `destroy_all_children()` flicker or GC churn during rapid swipes & workspace switches!).
 * - Synchronized cleanly to unified Mission Control gesture progress `0 -> 1`.
 */
export class MacOSSpacesBar {
    private _glass: GlassManager;
    private _resolveSharpBg: SharpBgResolver;
    private _mutterSettings: any = null;
    private _wmPrefs: any = null;

    private _root: any = null;
    private _panel: any = null;
    private _panelEffect: any = null;
    private _collapsedRow: any = null;
    private _expandedRow: any = null;
    private _pillsBox: any = null;
    private _thumbsBox: any = null;
    private _addBtnCollapsed: any = null;
    private _addBtnExpanded: any = null;
    private _addPeekCard: any = null;

    private _records = new Map<any, SpaceRecord>();
    private _thumbW = 148;
    private _thumbH = 84;

    private _visible = false;
    private _expanded = false;
    private _hovered = false;
    private _draggingWindow = false;
    private _collapseTimerId = 0;
    private _dragMonitor: any = null;
    private _signals: Array<{ obj: any; id: number }> = [];

    constructor(glass: GlassManager, resolveSharpBg: SharpBgResolver) {
        this._glass = glass;
        this._resolveSharpBg = resolveSharpBg;
        try { this._mutterSettings = new Gio.Settings({ schema_id: 'org.gnome.mutter' }); } catch { /* ignore */ }
        try { this._wmPrefs = new Gio.Settings({ schema_id: 'org.gnome.desktop.wm.preferences' }); } catch { /* ignore */ }
        this._build();
        this._connectSignals();
    }

    public get isExpanded(): boolean {
        return this._expanded;
    }

    public get rootActor(): any {
        return this._root;
    }

    private _bind(obj: any, sig: string, fn: (...args: any[]) => any): void {
        if (!obj?.connect) return;
        this._signals.push({ obj, id: obj.connect(sig, fn) });
    }

    private _build(): void {
        this._root = new St.Widget({
            name: 'xde-spaces-bar-root',
            reactive: true,
            visible: false,
            clip_to_allocation: true,
            layout_manager: new Clutter.BinLayout(),
        });
        trackActor(this._root);

        this._panel = new St.Widget({
            name: 'xde-spaces-bar-panel',
            style_class: 'xde-spaces-bar-panel',
            reactive: true,
            x_expand: true,
            y_expand: true,
            layout_manager: new Clutter.BinLayout(),
        });
        trackActor(this._panel);

        // Collapsed strip (38px)
        this._collapsedRow = new St.Widget({
            style_class: 'xde-spaces-collapsed-row',
            x_expand: true,
            y_expand: true,
            layout_manager: new Clutter.BinLayout(),
        });
        trackActor(this._collapsedRow);

        this._pillsBox = new St.BoxLayout({
            style_class: 'xde-spaces-pills-box',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
        });
        trackActor(this._pillsBox);
        this._collapsedRow.add_child(this._pillsBox);

        this._addBtnCollapsed = this._createAddButton(false);
        this._collapsedRow.add_child(this._addBtnCollapsed);

        // Expanded strip (134px)
        this._expandedRow = new St.Widget({
            style_class: 'xde-spaces-expanded-row',
            x_expand: true,
            y_expand: true,
            visible: false,
            opacity: 0,
            layout_manager: new Clutter.BinLayout(),
        });
        trackActor(this._expandedRow);

        this._thumbsBox = new St.BoxLayout({
            style_class: 'xde-spaces-thumbs-box',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
        });
        trackActor(this._thumbsBox);
        this._expandedRow.add_child(this._thumbsBox);

        const rightAddHolder = new St.Widget({
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
            layout_manager: new Clutter.BinLayout(),
        });
        this._addPeekCard = new St.Widget({
            style_class: 'xde-spaces-add-peek',
            width: 54,
            height: 84,
            opacity: 0,
            translation_x: 24,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
            reactive: false,
        });
        this._addBtnExpanded = this._createAddButton(true);
        rightAddHolder.add_child(this._addPeekCard);
        rightAddHolder.add_child(this._addBtnExpanded);
        this._expandedRow.add_child(rightAddHolder);

        this._panel.add_child(this._collapsedRow);
        this._panel.add_child(this._expandedRow);
        this._root.add_child(this._panel);
        Main.uiGroup.add_child(this._root);

        this._panelEffect = this._glass.attach(this._panel, {
            tier: MaterialTier.FrostedLiquidGlass,
            cornerRadius: 0,
            cornersTop: false,
            cornersBottom: false,
            interactivePointer: false,
        });

        this._bind(this._root, 'enter-event', () => {
            this._hovered = true;
            this._cancelCollapseTimer();
            if (this._visible)
                this.setExpanded(true, true);
            return Clutter.EVENT_PROPAGATE;
        });
        this._bind(this._root, 'leave-event', () => {
            this._hovered = false;
            if (!this._draggingWindow)
                this._scheduleCollapse();
            return Clutter.EVENT_PROPAGATE;
        });
    }

    private _createAddButton(expanded: boolean): any {
        const btn = new St.Button({
            style_class: expanded ? 'xde-spaces-add-btn expanded' : 'xde-spaces-add-btn',
            reactive: true,
            track_hover: true,
            can_focus: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
        });
        btn.set_child(new St.Label({
            text: '+',
            style_class: expanded ? 'xde-spaces-add-glyph expanded' : 'xde-spaces-add-glyph',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        btn.connect('clicked', () => {
            this.addSpace(true);
        });
        if (expanded) {
            btn.connect('notify::hover', () => {
                if (!isActorAlive(this._addPeekCard)) return;
                this._addPeekCard.remove_all_transitions();
                this._addPeekCard.ease({
                    opacity: btn.hover ? 210 : 0,
                    translation_x: btn.hover ? 0 : 24,
                    duration: 180,
                    mode: settle,
                });
            });
            (btn as any)._delegate = {
                handleDragOver: (source: any) => {
                    if (source?.metaWindow)
                        return DndMod.DragMotionResult.MOVE_DROP;
                    return DndMod.DragMotionResult.NO_DROP;
                },
                acceptDrop: (source: any) => {
                    const win = source?.metaWindow;
                    if (!win) return false;
                    const newWs = this.addSpace(false);
                    if (newWs) {
                        try { win.change_workspace(newWs); } catch { /* ignore */ }
                        this.rebuild();
                        return true;
                    }
                    return false;
                },
            };
        }
        return btn;
    }

    private _connectSignals(): void {
        const wm = global.workspace_manager;
        if (wm) {
            this._bind(wm, 'notify::n-workspaces', () => { if (this._visible) this.rebuild(); });
            this._bind(wm, 'active-workspace-changed', () => { if (this._visible) this.rebuild(); });
            this._bind(wm, 'workspaces-reordered', () => { if (this._visible) this.rebuild(); });
        }
        if (Main.layoutManager) {
            this._bind(Main.layoutManager, 'monitors-changed', () => {
                if (this._visible) {
                    this._syncGeometry(false);
                    this.rebuild();
                }
            });
        }
        if (Main.overview) {
            this._bind(Main.overview, 'window-drag-begin', () => {
                this._draggingWindow = true;
                this._cancelCollapseTimer();
            });
            this._bind(Main.overview, 'window-drag-end', () => {
                this._draggingWindow = false;
                if (!this._hovered)
                    this._scheduleCollapse();
                if (this._visible) this.rebuild();
            });
            this._bind(Main.overview, 'window-drag-cancelled', () => {
                this._draggingWindow = false;
                if (!this._hovered)
                    this._scheduleCollapse();
            });
        }

        this._dragMonitor = {
            dragMotion: (dragEvent: any) => {
                if (!this._visible || !this._draggingWindow)
                    return DndMod.DragMotionResult.CONTINUE;
                const mon = Main.layoutManager?.primaryMonitor;
                if (mon && dragEvent.y <= mon.y + SPACES_BAR_EXPANDED_H + 24) {
                    this._cancelCollapseTimer();
                    if (!this._expanded)
                        this.setExpanded(true, true);
                }
                return DndMod.DragMotionResult.CONTINUE;
            },
        };
        try { DndMod.addDragMonitor(this._dragMonitor); } catch { /* ignore */ }
    }

    private _cancelCollapseTimer(): void {
        if (this._collapseTimerId) {
            GLib.source_remove(this._collapseTimerId);
            this._collapseTimerId = 0;
        }
    }

    private _scheduleCollapse(): void {
        this._cancelCollapseTimer();
        this._collapseTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 260, () => {
            this._collapseTimerId = 0;
            if (this._visible && !this._hovered && !this._draggingWindow)
                this.setExpanded(false, true);
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Updates wallpaper clone source on all cached thumbnails after an async wallpaper swap. */
    public refreshWallpaperSources(): void {
        const bgSource = this._resolveSharpBg(Main.layoutManager?.primaryIndex ?? 0);
        if (!isActorAlive(bgSource)) return;
        for (const rec of this._records.values()) {
            if (isActorAlive(rec.bgClone)) {
                try { rec.bgClone.source = bgSource; } catch { /* ignore */ }
            }
        }
    }

    public setOverviewProgress(progress: number): void {
        if (!isActorAlive(this._root)) return;
        const p = Math.max(0, Math.min(1, progress));
        if (p <= 0.004) {
            if (this._visible) {
                this._visible = false;
                this._expanded = false;
                this._hovered = false;
                this._cancelCollapseTimer();
                this._root.remove_all_transitions();
                this._collapsedRow.remove_all_transitions();
                this._expandedRow.remove_all_transitions();
                this._root.visible = false;
                this._root.opacity = 0;
                this._root.height = SPACES_BAR_COLLAPSED_H;
                this._expandedRow.visible = false;
                this._expandedRow.opacity = 0;
                this._collapsedRow.visible = true;
                this._collapsedRow.opacity = 255;
            }
            return;
        }

        if (!this._visible) {
            this._visible = true;
            this._expanded = true;
            this._root.remove_all_transitions();
            this._root.visible = true;
            this._collapsedRow.visible = false;
            this._collapsedRow.opacity = 0;
            this._expandedRow.visible = true;
            this._expandedRow.opacity = 255;
            this._syncGeometry(false);
            this.rebuild();
            this._panelEffect?.invalidate_cache?.();
            try { Main.uiGroup.set_child_above_sibling(this._root, null); } catch { /* ignore */ }
            const [px, py] = global.get_pointer();
            const mon = Main.layoutManager?.primaryMonitor;
            if (mon && !(px === 0 && py === 0) && py <= mon.y + SPACES_BAR_COLLAPSED_H + 2) {
                this._hovered = true;
                this.setExpanded(true, true);
            }
        }

        const h = this._expanded ? SPACES_BAR_EXPANDED_H : SPACES_BAR_COLLAPSED_H;
        const ease = 1 - Math.pow(1 - p, 2);
        this._root.translation_y = Math.round(-(1 - ease) * h);
        this._root.opacity = Math.round(255 * Math.min(1, p * 1.4));
        this._panelEffect?.set_opacity_factor?.(Math.min(1, p * 1.3));
    }

    public setExpanded(expand: boolean, animate = true): void {
        if (!isActorAlive(this._root)) return;
        if (this._expanded === expand) return;
        this._expanded = expand;
        if (expand)
            this.rebuild();

        const targetH = expand ? SPACES_BAR_EXPANDED_H : SPACES_BAR_COLLAPSED_H;
        this._root.remove_all_transitions();
        this._collapsedRow.remove_all_transitions();
        this._expandedRow.remove_all_transitions();

        if (!animate || !animationsEnabled()) {
            this._root.height = targetH;
            this._collapsedRow.visible = !expand;
            this._collapsedRow.opacity = expand ? 0 : 255;
            this._expandedRow.visible = expand;
            this._expandedRow.opacity = expand ? 255 : 0;
            return;
        }

        this._root.ease({
            height: targetH,
            duration: 210,
            mode: settle,
        });

        if (expand) {
            if (!this._expandedRow.visible) this._expandedRow.opacity = 0;
            this._expandedRow.visible = true;
            this._collapsedRow.ease({
                opacity: 0,
                duration: 110,
                mode: settle,
                onComplete: () => {
                    if (this._expanded && isActorAlive(this._collapsedRow))
                        this._collapsedRow.visible = false;
                },
            });
            this._expandedRow.ease({
                opacity: 255,
                duration: 190,
                delay: 30,
                mode: settle,
            });
        } else {
            if (!this._collapsedRow.visible) this._collapsedRow.opacity = 0;
            this._collapsedRow.visible = true;
            this._expandedRow.ease({
                opacity: 0,
                duration: 130,
                mode: settle,
                onComplete: () => {
                    if (!this._expanded && isActorAlive(this._expandedRow))
                        this._expandedRow.visible = false;
                },
            });
            this._collapsedRow.ease({
                opacity: 255,
                duration: 170,
                delay: 40,
                mode: settle,
            });
        }
    }

    private _syncGeometry(animate: boolean): void {
        if (!isActorAlive(this._root)) return;
        const mon = Main.layoutManager?.primaryMonitor;
        if (!mon) return;
        const targetH = this._expanded ? SPACES_BAR_EXPANDED_H : SPACES_BAR_COLLAPSED_H;
        this._root.set_position(mon.x, mon.y);
        if (animate && animationsEnabled()) {
            this._root.width = mon.width;
            this._root.ease({ height: targetH, duration: 200, mode: settle });
        } else {
            this._root.set_size(mon.width, targetH);
        }
    }

    private _spaceLabel(ws: any, idx: number, total: number): string {
        try {
            const wins = ws.list_windows?.() ?? [];
            const fsWin = wins.find((w: any) =>
                !w.is_skip_taskbar?.() && w.is_fullscreen?.() && w.get_window_type?.() === Meta.WindowType.NORMAL,
            );
            if (fsWin) {
                const app = Shell.WindowTracker.get_default().get_window_app(fsWin);
                const name = app?.get_name?.() || fsWin.get_title?.() || '';
                if (name.trim().length > 0)
                    return name.trim();
            }
        } catch { /* ignore */ }
        return total <= 1 ? 'Desktop' : `Desktop ${idx + 1}`;
    }

    public addSpace(expandAfter = true): any | null {
        const wm = global.workspace_manager;
        if (!wm) return null;

        try {
            if (this._mutterSettings?.get_boolean('dynamic-workspaces'))
                this._mutterSettings.set_boolean('dynamic-workspaces', false);
        } catch { /* ignore */ }

        const nBefore = wm.get_n_workspaces();
        let newWs: any = null;
        try {
            newWs = wm.append_new_workspace(false, global.get_current_time());
        } catch { /* ignore */ }

        try {
            const nAfter = wm.get_n_workspaces();
            if (this._wmPrefs && nAfter > nBefore)
                this._wmPrefs.set_int('num-workspaces', nAfter);
        } catch { /* ignore */ }

        if (expandAfter && this._visible)
            this.setExpanded(true, true);
        this.rebuild();
        return newWs;
    }

    public removeSpace(index: number): boolean {
        const wm = global.workspace_manager;
        if (!wm) return false;
        const total = wm.get_n_workspaces();
        if (total <= 1 || index < 0 || index >= total)
            return false;

        try {
            if (this._mutterSettings?.get_boolean('dynamic-workspaces'))
                this._mutterSettings.set_boolean('dynamic-workspaces', false);
        } catch { /* ignore */ }

        const targetWs = wm.get_workspace_by_index(index);
        if (!targetWs) return false;

        const fallbackIdx = index > 0 ? index - 1 : 1;
        const fallbackWs = wm.get_workspace_by_index(fallbackIdx);
        const now = global.get_current_time();

        if (fallbackWs) {
            try {
                for (const w of [...(targetWs.list_windows?.() ?? [])]) {
                    if (!w.is_on_all_workspaces?.())
                        w.change_workspace(fallbackWs);
                }
            } catch { /* ignore */ }

            if (wm.get_active_workspace_index() === index) {
                try { fallbackWs.activate(now); } catch { /* ignore */ }
            }
        }

        try {
            wm.remove_workspace(targetWs, now);
            const nAfter = wm.get_n_workspaces();
            if (this._wmPrefs && nAfter >= 1)
                this._wmPrefs.set_int('num-workspaces', nAfter);
        } catch {
            return false;
        }

        this.rebuild();
        return true;
    }

    private _createSpaceRecord(ws: any, index: number, bgSource: any): SpaceRecord {
        const pillBtn = new St.Button({
            style_class: 'xde-space-pill',
            reactive: true,
            track_hover: true,
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const pillLabel = new St.Label({
            text: '',
            style_class: 'xde-space-pill-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        pillLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        pillBtn.set_child(pillLabel);

        const slot = new St.BoxLayout({
            vertical: true,
            style_class: 'xde-space-slot',
            reactive: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const frameWrap = new St.Widget({
            width: this._thumbW + 18,
            height: this._thumbH + 14,
            reactive: true,
            clip_to_allocation: false,
        });

        const ringBin = new St.Bin({
            style_class: 'xde-space-thumb-card',
            x: 7,
            y: 7,
            reactive: true,
        });

        const card = new St.Widget({
            width: this._thumbW,
            height: this._thumbH,
            reactive: false,
            clip_to_allocation: true,
        });
        ringBin.set_child(card);

        let bgClone: any = null;
        if (isActorAlive(bgSource)) {
            try {
                bgClone = new Clutter.Clone({
                    source: bgSource,
                    x: 0,
                    y: 0,
                    width: this._thumbW,
                    height: this._thumbH,
                    reactive: false,
                });
                card.add_child(bgClone);
            } catch { /* ignore */ }
        }

        const winLayer = new Clutter.Actor({
            x: 0,
            y: 0,
            width: this._thumbW,
            height: this._thumbH,
            reactive: false,
        });
        card.add_child(winLayer);
        frameWrap.add_child(ringBin);

        const closeBtn = new St.Button({
            style_class: 'xde-space-close-btn',
            x: 0,
            y: 0,
            width: 20,
            height: 20,
            reactive: true,
            opacity: 0,
            visible: false,
        });
        closeBtn.set_child(new St.Label({
            text: '×',
            style_class: 'xde-space-close-glyph',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        frameWrap.add_child(closeBtn);

        const thumbLabel = new St.Label({
            text: '',
            style_class: 'xde-space-thumb-label',
            x_align: Clutter.ActorAlign.CENTER,
        });
        thumbLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        slot.add_child(frameWrap);
        slot.add_child(thumbLabel);

        const rec: SpaceRecord = {
            ws,
            index,
            pillBtn,
            pillLabel,
            slot,
            frameWrap,
            ringBin,
            card,
            bgClone,
            winLayer,
            closeBtn,
            thumbLabel,
        };

        pillBtn.connect('clicked', () => this._activateSpace(rec.index, true));
        ringBin.connect('button-press-event', (_a: any, ev: any) => {
            if (ev.get_button() !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_PROPAGATE;
            this._activateSpace(rec.index, true);
            return Clutter.EVENT_STOP;
        });
        closeBtn.connect('clicked', () => this.removeSpace(rec.index));

        (ringBin as any)._delegate = {
            handleDragOver: (source: any) => {
                if (source?.metaWindow) {
                    ringBin.add_style_class_name('drag-over');
                    return DndMod.DragMotionResult.MOVE_DROP;
                }
                return DndMod.DragMotionResult.NO_DROP;
            },
            acceptDrop: (source: any) => {
                ringBin.remove_style_class_name('drag-over');
                const win = source?.metaWindow;
                if (!win || !rec.ws) return false;
                try { win.change_workspace(rec.ws); } catch { /* ignore */ }
                this.rebuild();
                return true;
            },
        };

        slot.connect('notify::hover', () => {
            const total = global.workspace_manager?.get_n_workspaces?.() ?? 1;
            if (!isActorAlive(closeBtn)) return;
            closeBtn.remove_all_transitions();
            if (slot.hover && total > 1) {
                closeBtn.visible = true;
                closeBtn.ease({ opacity: 255, duration: 120, mode: settle });
            } else {
                closeBtn.ease({
                    opacity: 0,
                    duration: 110,
                    mode: settle,
                    onComplete: () => {
                        if (isActorAlive(closeBtn) && !slot.hover)
                            closeBtn.visible = false;
                    },
                });
            }
        });

        this._pillsBox.add_child(pillBtn);
        this._thumbsBox.add_child(slot);
        return rec;
    }

    /**
     * Incremental per-workspace reconciliation (reuses existing pills, thumbnails & bg clones).
     */
    public rebuild(): void {
        if (!isActorAlive(this._pillsBox) || !isActorAlive(this._thumbsBox))
            return;

        const wm = global.workspace_manager;
        if (!wm) return;
        const total = Math.max(1, wm.get_n_workspaces());
        const activeIdx = wm.get_active_workspace_index();

        const mon = Main.layoutManager?.primaryMonitor;
        const monW = Math.max(1, mon?.width || 1440);
        const monH = Math.max(1, mon?.height || 900);
        const aspect = monW / monH;
        const maxPerCard = Math.min(152, Math.max(96, Math.floor((monW - 140) / Math.max(1, total) - 24)));
        const thumbW = Math.round(maxPerCard);
        const thumbH = Math.min(86, Math.max(54, Math.round(thumbW / aspect)));
        const sizeChanged = thumbW !== this._thumbW || thumbH !== this._thumbH;
        this._thumbW = thumbW;
        this._thumbH = thumbH;
        const scaleX = thumbW / monW;
        const scaleY = thumbH / monH;

        const bgSource = this._resolveSharpBg(Main.layoutManager?.primaryIndex ?? 0);
        const liveWorkspaces = new Set<any>();

        for (let i = 0; i < total; i++) {
            const ws = wm.get_workspace_by_index(i);
            if (!ws) continue;
            liveWorkspaces.add(ws);

            let rec = this._records.get(ws);
            if (!rec) {
                rec = this._createSpaceRecord(ws, i, bgSource);
                this._records.set(ws, rec);
            }
            rec.index = i;

            const labelText = this._spaceLabel(ws, i, total);
            const isActive = i === activeIdx;

            rec.pillLabel.text = labelText;
            if (isActive) rec.pillBtn.add_style_class_name('active');
            else rec.pillBtn.remove_style_class_name('active');

            rec.thumbLabel.text = labelText;
            if (isActive) {
                rec.ringBin.add_style_class_name('active');
                rec.thumbLabel.add_style_class_name('active');
            } else {
                rec.ringBin.remove_style_class_name('active');
                rec.thumbLabel.remove_style_class_name('active');
            }

            if (total <= 1 && isActorAlive(rec.closeBtn)) {
                rec.closeBtn.visible = false;
                rec.closeBtn.opacity = 0;
            }

            if (sizeChanged) {
                rec.frameWrap.set_size(thumbW + 18, thumbH + 14);
                rec.card.set_size(thumbW, thumbH);
                rec.winLayer.set_size(thumbW, thumbH);
                if (isActorAlive(rec.bgClone))
                    rec.bgClone.set_size(thumbW, thumbH);
            }

            if (isActorAlive(bgSource) && isActorAlive(rec.bgClone) && rec.bgClone.source !== bgSource) {
                try { rec.bgClone.source = bgSource; } catch { /* ignore */ }
            }

            // Refresh only miniature window clones inside this Space's winLayer
            rec.winLayer.destroy_all_children();
            if (mon) {
                const wsWins = (ws.list_windows?.() ?? [])
                    .filter((w: any) =>
                        !w.minimized &&
                        !w.is_skip_taskbar?.() &&
                        w.get_monitor?.() === Main.layoutManager.primaryIndex &&
                        (w.get_window_type?.() === Meta.WindowType.NORMAL ||
                         w.get_window_type?.() === Meta.WindowType.DIALOG),
                    );
                for (const w of wsWins) {
                    const actor = w.get_compositor_private?.();
                    const rect = w.get_frame_rect?.();
                    if (!isActorAlive(actor) || !rect || rect.width < 16 || rect.height < 16)
                        continue;
                    const cx = Math.round((rect.x - mon.x) * scaleX);
                    const cy = Math.round((rect.y - mon.y) * scaleY);
                    const cw = Math.max(8, Math.round(rect.width * scaleX));
                    const ch = Math.max(6, Math.round(rect.height * scaleY));
                    try {
                        rec.winLayer.add_child(new Clutter.Clone({
                            source: actor,
                            x: cx,
                            y: cy,
                            width: cw,
                            height: ch,
                            reactive: false,
                        }));
                    } catch { /* ignore */ }
                }
            }

            // Keep visual order matched to workspace index
            try {
                this._pillsBox.set_child_at_index(rec.pillBtn, i);
                this._thumbsBox.set_child_at_index(rec.slot, i);
            } catch { /* ignore */ }
        }

        // Clean up only records for deleted workspaces
        for (const [ws, rec] of [...this._records.entries()]) {
            if (!liveWorkspaces.has(ws)) {
                this._records.delete(ws);
                if (isActorAlive(rec.pillBtn)) rec.pillBtn.destroy();
                if (isActorAlive(rec.slot)) rec.slot.destroy();
            }
        }
    }

    private _activateSpace(index: number, exitOverview: boolean): void {
        const wm = global.workspace_manager;
        if (!wm) return;
        const ws = wm.get_workspace_by_index(index);
        if (!ws) return;
        const wasActive = wm.get_active_workspace_index() === index;
        if (!wasActive) {
            try { ws.activate(global.get_current_time()); } catch { /* ignore */ }
        }
        if (exitOverview && Main.overview?.visible)
            Main.overview.hide();
    }

    public destroy(): void {
        this._cancelCollapseTimer();
        if (this._dragMonitor) {
            try { DndMod.removeDragMonitor(this._dragMonitor); } catch { /* ignore */ }
            this._dragMonitor = null;
        }
        for (const { obj, id } of this._signals) {
            if (isActorAlive(obj)) {
                try { obj.disconnect(id); } catch { /* ignore */ }
            }
        }
        this._signals = [];
        this._records.clear();
        if (isActorAlive(this._panel))
            this._glass.detach(this._panel);
        if (isActorAlive(this._root))
            this._root.destroy();
        this._root = null;
        this._panel = null;
        this._panelEffect = null;
    }
}
