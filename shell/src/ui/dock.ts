import { animationsEnabled } from '../core/animationPolicy.js';
import { settle } from '../compositor/timing.js';
import { PointerDrag } from './pointerDrag.js';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { isActorAlive, trackActor } from '../core/actorSafe.js';
import { ConfigManager, MaterialTier, spawnManagedGtkApp } from '../core/config.js';
import { EventHub } from '../core/eventHub.js';
import { GlassManager } from '../compositor/glassManager.js';
import { animatePopoverClose, animatePopoverOpen, cancelActorMotion } from '../compositor/motion.js';
import { IconBounds, MinimizedSnapshot } from '../compositor/windowPolish.js';
import { GlassMenuEntry, XdeGlassContextMenu } from './glassMenu.js';

interface DockEntry {
    key: string;
    app: any | null;
    isPinned: boolean;
    wasRunning: boolean;
    btn: any;
    iconStage: any;
    iconWrap: any;
    iconActor: any;
    dot: any;
    badge: any;
    label: string;
    animatingOut: boolean;
}

interface BounceHandle {
    clone: any;
    timeline: any;
    origOpacity: number;
    destroyId: number;
    sourceDestroyed: boolean;
}

export type MinimizedSnapshotProvider = (win: any) => MinimizedSnapshot | null;

function getNormalAppWindows(app: any): any[] {
    const raw = (app?.get_windows?.() as any[]) ?? [];
    return raw.filter((w: any) => {
        if (!w || w.is_skip_taskbar?.())
            return false;
        const wt = w.get_window_type?.();
        return (
            wt === Meta.WindowType.NORMAL ||
            wt === Meta.WindowType.DIALOG ||
            wt === Meta.WindowType.MODAL_DIALOG
        );
    });
}

function activateWindowAcrossWorkspaces(win: any): void {
    if (!win) return;
    try {
        const ws = win.get_workspace?.();
        const activeWs = global.workspace_manager?.get_active_workspace?.();
        if (ws && activeWs && ws !== activeWs)
            ws.activate(global.get_current_time());
    } catch { /* ignore */ }
    try {
        if (win.minimized) win.unminimize();
    } catch { /* ignore */ }
    try {
        Main.activateWindow(win);
    } catch { /* ignore */ }
}

/**
 * Built-in Native macOS 27 Liquid Glass Dock (`xde@core`).
 *
 * - Separated Glass Background Layer (`_pillBg`, `paintForeground: false`) vs Interactive Icon Layer (`_pill`):
 *     * Cursor motion, tooltips & hover previews NEVER trigger unnecessary Dock backdrop re-captures or flashes!
 *     * Active cache invalidation on Overview enter/exit, remap, reveal & monitor changes.
 * - Strict macOS 27 proportions (logical px):
 *     * Dock height `56px`, visible icon height `~34px` (`iconSize = 37px` for 0.922 squircles),
 *       center-to-center `44px`, dedicated independent bottom `4px` running dot zone (`y = 47..51`),
 *       freshly drawn macOS 27 frosted tapered Trash (`~34px`, shared empty/full silhouette, no mask).
 * - Zero standalone minimized-window slots — all minimized windows retract cleanly into their own app icon:
 *     * Hover running app ~300ms -> non-modal scrollable preview for ALL windows (live `Clutter.Clone` +
 *       downsampled pre-minimize snapshots; no 6-window cap; cursor glides seamlessly onto preview cards!).
 *     * Click unrunning -> fast launch + double-hop bounce.
 *     * Click 1-window app -> activate / minimize / restore across workspaces.
 *     * Click multi-window app -> pin preview open for selection.
 *     * Right-click -> complete window list + app management menu.
 *     * Keeps Mutter `win.set_icon_geometry()` synced to visible app icon stage coordinates.
 */
export class XdeDock {
    private _config: ConfigManager;
    private _glass: GlassManager;
    private _openAppsPopup: () => void;
    private _getMinimizedSnapshot: MinimizedSnapshotProvider;
    private _extensionPath: string;
    private _container: any = null;
    private _popupRestoreIndex = -1;
    private _popupFrames: any[] = [];
    private _pillBg: any = null;
    private _pill: any = null;
    private _pillEffect: any = null;
    private _itemsBox: any = null;
    private _tooltipBin: any = null;
    private _tooltipLabel: any = null;

    // Incremental item tracking (keyed by '__apps__', appId, '__trash__')
    private _entries = new Map<string, DockEntry>();
    private _appButtons = new Map<string, any>();
    private _sepRunning: any = null;
    private _sepTrash: any = null;
    private _trashIcon: any = null;
    private _trashIsFull = false;
    private _trashItemCount = 0;
    private _initialized = false;
    private _destroyed = false;

    // FLIP reflow, new-item appear & bounce state
    private _flipPaintId = 0;
    private _pendingBeforeX: Map<string, number> | null = null;
    private _pendingAppears: any[] = [];
    private _reconcileTimerId = 0;
    private _activeBounces = new Map<any, BounceHandle>();
    private _removeTimers = new Set<number>();
    private _trackedWinSignals = new Map<any, number[]>();
    private _lastScrollTime = 0;
    private _lastBarrierX1 = -1;
    private _lastBarrierX2 = -1;

    // Drag-to-reorder state for pinned icons
    private _drag = new PointerDrag();
    private _externalDrag = false;
    private _dropIndex = -1;

    // Non-modal Hover + Click-Pinned Scrollable Window Preview Picker
    private _pickerCard: any = null;
    private _pickerEffect: any = null;
    private _pickerOpen = false;
    private _pickerPinned = false;
    private _pickerAppId: string | null = null;
    private _pickerHovered = false;
    private _pickerTiles: { win: any; actor: any }[] = [];
    private _pickerIndex = -1;
    private _pickerScroll: any = null;

    private _selectPreview(index: number): void {
        const tiles = this._pickerTiles;
        if (!tiles.length) return;
        tiles[this._pickerIndex]?.actor.remove_style_class_name('selected');
        this._pickerIndex = (index + tiles.length) % tiles.length;
        const item = tiles[this._pickerIndex].actor;
        item.add_style_class_name('selected');
        const adj = this._pickerScroll?.hadjustment;
        if (adj) {
            const start = Math.min(item.x, Math.max(adj.value, item.x + item.width - adj.page_size));
            adj.value = Math.max(adj.lower, Math.min(start, adj.upper - adj.page_size));
        }
    }
    private _hoveredEntryKey: string | null = null;
    private _hoverPreviewTimerId = 0;
    private _hoverCloseTimerId = 0;
    private _pinnedCaptureId = 0;

    // Zero-leak Frosted Liquid Glass context menu
    private _ctxMenu: XdeGlassContextMenu | null = null;

    // Trash & notification badge monitors
    private _trashMonitor: any = null;
    private _trashMonitorId = 0;
    private _traySignals: Array<{ obj: any; id: number }> = [];
    private _sourceSignals = new Map<any, number[]>();

    // Intellihide (Fullscreen push-out + bottom edge barrier)
    private _signals: Array<{ obj: any; id: number }> = [];
    private _unsubs: Array<() => void> = [];
    private _bottomBarrier: any | null = null;
    private _barrierHitId = 0;
    private _hideTimerId = 0;
    private _isHidden = false;
    private _returnFrame = 0;
    private _returning = false;

    public get stackingActor(): any { return this._container; }

    private _finishReturn(): void {
        if (this._returnFrame) global.stage.disconnect(this._returnFrame);
        this._returnFrame = 0;
        this._returning = false;
        this._glass.setLiveInput(this._pillBg, true);
    }
    private _hovered = false;

    constructor(
        hub: EventHub,
        config: ConfigManager,
        glass: GlassManager,
        openAppsPopup: () => void,
        getMinimizedSnapshot: MinimizedSnapshotProvider = () => null,
        extensionPath = '',
    ) {
        this._config = config;
        this._glass = glass;
        this._openAppsPopup = openAppsPopup;
        this._getMinimizedSnapshot = getMinimizedSnapshot;
        this._extensionPath = extensionPath;

        if (!this._config.current.enableDock)
            return;

        this._ctxMenu = new XdeGlassContextMenu(this._glass, 'xde-dock-context-menu');
        this._buildDock();
        this._buildWindowPicker();
        this._watchTrash();
        this._watchNotifications();
        this._reconcileItems(false);
        this._initialized = true;
        this._positionDock();
        this._setupBottomBarrier();

        for (const actor of global.get_window_actors()) {
            if (actor?.meta_window)
                this._watchWindowLifecycle(actor.meta_window);
        }

        const appSys = Shell.AppSystem.get_default();
        const favs = AppFavorites.getAppFavorites();
        this._bind(appSys, 'app-state-changed', () => this._scheduleReconcile(true));
        this._bind(favs, 'changed', () => this._scheduleReconcile(true));

        this._unsubs.push(
            this._config.onChange(() => this._rebuildItems()),
            hub.on('window-created', (win: any) => {
                this._watchWindowLifecycle(win);
                this._scheduleReconcile(true);
            }),
            hub.on('monitors-changed', () => {
                this._positionDock();
                this._setupBottomBarrier();
                this._invalidateGlassCache();
            }),
            hub.on('focus-window', () => {
                this._syncIntellihide();
                this._syncRunningDots(false);
            }),
            hub.on('fullscreen-changed', () => this._syncIntellihide()),
            hub.on('workspace-changed', () => {
                this._closeWindowPicker(true);
                this._syncIntellihide();
            }),
            hub.on('overview-showing', () => {
                if (this._returning) this._finishReturn();
                this._hideTooltip();
                this._cancelHoverPreviewTimer();
                this._closeWindowPicker(true);
                this._ctxMenu?.close(true);
                this._setShown(true);
                if (this._popupRestoreIndex < 0)
                    Main.uiGroup.set_child_above_sibling(this._container, null);
                this._invalidateGlassCache();
            }),
            hub.on('overview-hiding', () => {
                // Hold the last complete backdrop while Mutter swaps scene groups.
                this._returning = true;
                this._glass.setLiveInput(this._pillBg, false);
            }),
            hub.on('overview-hidden', () => {
                if (this._returnFrame) return;
                this._returnFrame = global.stage.connect('after-paint', () => {
                    this._finishReturn();
                    this.syncPopupOverlap(this._popupFrames);
                    this._syncIntellihide();
                });
                global.stage.queue_redraw();
            }),
        );
        this._syncIntellihide();
    }

    /**
     * Exact macOS 27 proportions (logical px):
     * - Default (`dockIconSize = 36` or `37`): `pillH = 56`, `iconSize = 37` (~34.1px visible squircle & Trash),
     *   `slotW = 44` (exact 44px center-to-center), `iconZoneH = 44`, `dotZoneH = 12` (independent 4px dot zone),
     *   `mh = 10`, `radius = 19`.
     */
    private _metrics() {
        const raw = Math.max(28, Math.min(64, this._config.current.dockIconSize || 36));
        if (raw === 36 || raw === 37) {
            return {
                s: 37,
                pillH: 56,
                iconZoneH: 44,
                dotZoneH: 12,
                slotW: 44,
                mh: 10,
                radius: 19,
                sepH: 42,
            };
        }
        const scale = raw / 37;
        const pillH = Math.max(46, Math.round(56 * scale));
        const dotZoneH = Math.max(10, Math.round(12 * scale));
        const iconZoneH = Math.max(raw + 4, pillH - dotZoneH);
        const slotW = Math.max(raw + 6, Math.round(44 * scale));
        const mh = Math.max(8, Math.round(10 * scale));
        const radius = Math.max(16, Math.round(19 * scale));
        const sepH = Math.max(24, Math.round(42 * scale));
        return { s: raw, pillH, iconZoneH, dotZoneH, slotW, mh, radius, sepH };
    }

    public getMetricsForDiag() {
        return {
            ...this._metrics(),
            entryCount: this._entries.size,
            pickerOpen: this._pickerOpen,
            pickerPinned: this._pickerPinned,
            pickerAppId: this._pickerAppId,
        };
    }

    private _invalidateGlassCache(): void {
        if (this._returning) return;
        try { this._pillEffect?.invalidate_cache?.(); } catch { /* ignore */ }
    }

    private _bind(obj: any, sig: string, fn: (...args: any[]) => any): void {
        if (!obj?.connect) return;
        this._signals.push({ obj, id: obj.connect(sig, fn) });
    }

    private _watchWindowLifecycle(win: any): void {
        if (!win || this._trackedWinSignals.has(win)) return;
        const ids: number[] = [];
        try {
            ids.push(win.connect('notify::minimized', () => {
                this._syncRunningDots(false);
                if (this._pickerOpen && this._pickerAppId) {
                    const entry = this._entries.get(this._pickerAppId);
                    if (entry?.app) {
                        const wins = getNormalAppWindows(entry.app);
                        if (wins.length === 0)
                            this._closeWindowPicker(true);
                        else
                            this._populatePickerContent(entry.btn, entry.app, wins);
                    }
                }
            }));
            ids.push(win.connect('notify::fullscreen', () => {
                this._syncIntellihide();
            }));
            ids.push(win.connect('unmanaged', () => {
                const list = this._trackedWinSignals.get(win) ?? [];
                this._trackedWinSignals.delete(win);
                for (const id of list) {
                    try { win.disconnect(id); } catch { /* ignore */ }
                }
                if (this._pickerOpen && this._pickerAppId) {
                    const entry = this._entries.get(this._pickerAppId);
                    const wins = entry?.app ? getNormalAppWindows(entry.app).filter(w => w !== win) : [];
                    if (wins.length === 0)
                        this._closeWindowPicker(true);
                    else if (entry?.app)
                        this._populatePickerContent(entry.btn, entry.app, wins);
                }
                this._scheduleReconcile(true);
                this._syncIntellihide();
            }));
            this._trackedWinSignals.set(win, ids);
        } catch { /* ignore */ }
    }

    private _scheduleReconcile(animate: boolean): void {
        if (this._destroyed) return;
        if (this._reconcileTimerId)
            return;
        this._reconcileTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            this._reconcileTimerId = 0;
            if (!this._destroyed)
                this._reconcileItems(animate);
            return GLib.SOURCE_REMOVE;
        });
    }

    private _buildDock(): void {
        const m = this._metrics();

        this._container = new St.Widget({
            name: 'xde-dock-container',
            reactive: false,
            clip_to_allocation: false,
            layout_manager: new Clutter.BinLayout(),
        });
        trackActor(this._container);

        // Layer 1 (BOTTOM): Isolated Liquid Glass background surface (`paintForeground: false`, non-reactive).
        // Hovering icons, showing tooltips, or opening previews will NOT dirty this glass layer!
        this._pillBg = new St.Widget({
            name: 'xde-dock-pill-bg',
            style_class: 'xde-dock-pill',
            height: m.pillH,
            x_expand: true,
            y_expand: true,
            reactive: false,
            clip_to_allocation: false,
        });
        trackActor(this._pillBg);

        // Layer 2 (TOP): Interactive foreground icon strip (transparent background, owns pointer events).
        this._pill = new St.BoxLayout({
            name: 'xde-dock-pill',
            style_class: 'xde-dock-fg',
            height: m.pillH,
            reactive: true,
            track_hover: true,
            clip_to_allocation: false,
        });
        trackActor(this._pill);

        this._itemsBox = new St.BoxLayout({
            style_class: 'xde-dock-items',
            height: m.pillH,
            y_align: Clutter.ActorAlign.CENTER,
            clip_to_allocation: false,
        });
        trackActor(this._itemsBox);

        this._pill.add_child(this._itemsBox);
        this._container.add_child(this._pillBg);
        this._container.add_child(this._pill);

        this._tooltipLabel = new St.Label({
            style_class: 'xde-dock-tooltip-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        trackActor(this._tooltipLabel);
        this._tooltipBin = new St.Bin({
            name: 'xde-dock-tooltip',
            style_class: 'xde-dock-tooltip',
            child: this._tooltipLabel,
            reactive: false,
            visible: false,
        });
        trackActor(this._tooltipBin);

        Main.layoutManager.addChrome(this._container, {
            affectsStruts: false,
            trackFullscreen: false,
        });
        Main.uiGroup.add_child(this._tooltipBin);

        this._pillEffect = this._glass.attach(this._pillBg, {
            tier: MaterialTier.CrystalClearLens,
            cornerRadius: m.radius,
            interactivePointer: false,
            paintForeground: false,
        });
        this._glass.attach(this._tooltipBin, {
            tier: MaterialTier.FrostedLiquidGlass,
            cornerRadius: 11,
            interactivePointer: false,
        });

        this._bind(this._pillBg, 'notify::mapped', () => this._invalidateGlassCache());
        this._bind(this._pill, 'notify::hover', () => {
            if (this._pill.hover) {
                this._hovered = true;
                this._cancelHideTimer();
                this._cancelHoverCloseTimer();
            } else {
                this._hovered = false;
                this._hoveredEntryKey = null;
                this._cancelHoverPreviewTimer();
                this._hideTooltip();
                if (this._pickerOpen && !this._pickerPinned)
                    this._scheduleHoverClose();
                this._scheduleIntellihideCheck();
            }
        });
        this._bind(this._pill, 'button-press-event', (_a: any, ev: any) => {
            if (ev.get_button() === Clutter.BUTTON_SECONDARY) {
                const [ex, ey] = ev.get_coords();
                this._cancelHoverPreviewTimer();
                this._hideTooltip();
                this._closeWindowPicker(true);
                this._openDockSettingsMenu(ex, ey);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._bind(this._pill, 'notify::width', () => this._positionDock());
    }

    // ---- Non-Modal Hover + Pinned Scrollable Window Preview Picker ----
    private _buildWindowPicker(): void {
        this._pickerCard = new St.BoxLayout({
            name: 'xde-dock-window-picker',
            can_focus: true,
            vertical: true,
            style_class: 'xde-dock-window-picker',
            reactive: true,
            track_hover: true,
            visible: false,
        });
        trackActor(this._pickerCard);
        Main.uiGroup.add_child(this._pickerCard);

        this._pickerEffect = this._glass.attach(this._pickerCard, {
            tier: MaterialTier.FrostedLiquidGlass,
            cornerRadius: 23,
            interactivePointer: false,
        });

        this._pickerCard.connect('notify::hover', () => {
            if (this._pickerCard.hover) {
                this._cancelHoverPreviewTimer();
                this._pickerHovered = true;
                this._cancelHideTimer();
                this._cancelHoverCloseTimer();
            } else {
                this._pickerHovered = false;
                if (this._pickerOpen && !this._pickerPinned)
                    this._scheduleHoverClose();
                this._scheduleIntellihideCheck();
            }
        });
    }

    private _cancelHoverPreviewTimer(): void {
        if (this._hoverPreviewTimerId) {
            GLib.source_remove(this._hoverPreviewTimerId);
            this._hoverPreviewTimerId = 0;
        }
    }

    private _cancelHoverCloseTimer(): void {
        if (this._hoverCloseTimerId) {
            GLib.source_remove(this._hoverCloseTimerId);
            this._hoverCloseTimerId = 0;
        }
    }

    private _scheduleHoverPreview(entry: DockEntry): void {
        this._cancelHoverPreviewTimer();
        this._cancelHoverCloseTimer();
        if (this._pickerPinned || !entry.app || entry.animatingOut || (this._drag.active || this._externalDrag) || this._ctxMenu?.isOpen)
            return;
        const wins = getNormalAppWindows(entry.app);
        if (wins.length === 0) {
            if (this._pickerOpen && !this._pickerPinned)
                this._scheduleHoverClose(140);
            return;
        }
        // Fast handoff (90ms) if switching between running icons while preview is already open;
        // authentic ~300ms dwell delay when opening fresh!
        const delayMs = this._pickerOpen ? 90 : 300;
        const appId = entry.app.get_id();
        this._hoverPreviewTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._hoverPreviewTimerId = 0;
            if (
                this._destroyed ||
                this._hoveredEntryKey !== entry.key ||
                (this._drag.active || this._externalDrag) ||
                this._ctxMenu?.isOpen ||
                Main.overview.visible ||
                !isActorAlive(entry.btn)
            ) {
                return GLib.SOURCE_REMOVE;
            }
            const curWins = getNormalAppWindows(entry.app);
            if (curWins.length > 0 && (!this._pickerOpen || this._pickerAppId !== appId)) {
                this._openWindowPicker(entry.btn, entry.app, curWins, false);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    private _scheduleHoverClose(delayMs = 240): void {
        this._cancelHoverCloseTimer();
        this._hoverCloseTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._hoverCloseTimerId = 0;
            if (this._destroyed || this._pickerPinned || this._pickerHovered || this._pickerCard?.hover)
                return GLib.SOURCE_REMOVE;
            // Keep open if pointer is still over the active app's Dock icon
            if (this._hoveredEntryKey && this._hoveredEntryKey === this._pickerAppId)
                return GLib.SOURCE_REMOVE;
            this._closeWindowPicker(false);
            return GLib.SOURCE_REMOVE;
        });
    }

    private _installPinnedCapture(): void {
        this._removePinnedCapture();
        try {
            global.stage.set_key_focus(this._pickerCard);
            this._pinnedCaptureId = global.stage.connect('captured-event', (_s: any, ev: any) => {
                if (!this._pickerOpen || !this._pickerPinned || !isActorAlive(this._pickerCard))
                    return Clutter.EVENT_PROPAGATE;
                const type = ev.type();
                if (type === Clutter.EventType.KEY_PRESS && this._pickerTiles.length) {
                    const key = ev.get_key_symbol();
                    if (key === Clutter.KEY_Home || key === Clutter.KEY_End) {
                        this._selectPreview(key === Clutter.KEY_Home ? 0 : -1);
                        return Clutter.EVENT_STOP;
                    }
                    if (key === Clutter.KEY_m && ev.get_state() === 0) {
                        const selected = this._pickerTiles[this._pickerIndex]?.win;
                        if (selected && !(ev.get_flags() & Clutter.EventFlags.FLAG_REPEATED)) this._previewAction(selected, 'minimize');
                        return Clutter.EVENT_STOP;
                    }
                    if (key === Clutter.KEY_Left || key === Clutter.KEY_Right) {
                        this._selectPreview(this._pickerIndex + (key === Clutter.KEY_Right ? 1 : -1));
                        return Clutter.EVENT_STOP;
                    }
                    if (key === Clutter.KEY_Return || key === Clutter.KEY_KP_Enter) {
                        const selected = this._pickerTiles[this._pickerIndex]?.win;
                        this._closeWindowPicker(true);
                        if (selected) activateWindowAcrossWorkspaces(selected);
                        return Clutter.EVENT_STOP;
                    }
                }
                if (type === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                    this._closeWindowPicker(false);
                    return Clutter.EVENT_STOP;
                }
                if (type === Clutter.EventType.BUTTON_PRESS) {
                    const [ex, ey] = ev.get_coords();
                    const [cx, cy] = this._pickerCard.get_transformed_position();
                    const [cw, ch] = this._pickerCard.get_transformed_size();
                    const inCard = ex >= cx && ex <= cx + cw && ey >= cy && ey <= cy + ch;
                    if (inCard)
                        return Clutter.EVENT_PROPAGATE;
                    // Also allow clicking Dock icons directly (handled by icon itself)
                    if (isActorAlive(this._pill)) {
                        const [px, py] = this._pill.get_transformed_position();
                        const [pw, ph] = this._pill.get_transformed_size();
                        if (ex >= px && ex <= px + pw && ey >= py && ey <= py + ph)
                            return Clutter.EVENT_PROPAGATE;
                    }
                    this._closeWindowPicker(false);
                }
                return Clutter.EVENT_PROPAGATE;
            });
        } catch {
            this._pinnedCaptureId = 0;
        }
    }

    private _removePinnedCapture(): void {
        if (this._pickerCard && global.stage.get_key_focus() === this._pickerCard)
            global.stage.set_key_focus(null);
        if (this._pinnedCaptureId) {
            try { global.stage.disconnect(this._pinnedCaptureId); } catch { /* ignore */ }
            this._pinnedCaptureId = 0;
        }
    }

    /** Public helper for automated tests & right-click "Show All Windows". */
    public openWindowPreviewForApp(appId: string, pinned = true): boolean {
        const entry = this._entries.get(appId);
        if (!entry?.app || !isActorAlive(entry.btn))
            return false;
        const wins = getNormalAppWindows(entry.app);
        if (wins.length === 0)
            return false;
        this._openWindowPicker(entry.btn, entry.app, wins, pinned);
        return true;
    }

    private _previewAction(w: any, action: 'minimize' | 'close'): void {
        if (!this._pickerOpen) return;
        const index = this._pickerTiles.findIndex(t => t.win === w);
        if (index < 0) return;
        this._cancelHoverCloseTimer();
        this._selectPreview(index);
        if (!this._pickerPinned) {
            this._pickerPinned = true;
            this._installPinnedCapture();
        }
        if (action === 'close') {
            if (w.can_close()) w.delete(global.get_current_time());
        } else if (w.minimized) {
            w.unminimize();
        } else if (w.can_minimize()) {
            w.minimize();
        }
    }

    private _populatePickerContent(btn: any, app: any, wins: any[]): void {
        if (!isActorAlive(this._pickerCard))
            return;
        // Keep tiles in place while focus/MRU order changes behind the panel.
        const refresh = this._pickerOpen && this._pickerAppId === app.get_id();
        const previous = this._pickerIndex;
        const selected = refresh ? this._pickerTiles[previous]?.win : null;
        if (refresh) {
            const retained = this._pickerTiles.map(t => t.win).filter(w => wins.includes(w));
            wins = retained.concat(wins.filter(w => !retained.includes(w)));
        }
        const oldOffset = selected ? this._pickerScroll?.hadjustment?.value ?? 0 : 0;
        this._pickerTiles = [];
        this._pickerIndex = -1;
        this._pickerScroll = null;
        this._pickerCard.destroy_all_children();

        // Header: App Name + total window count + New Window button
        const header = new St.BoxLayout({ style_class: 'xde-picker-header', x_expand: true });
        header.add_child(new St.Label({
            text: app.get_name() || 'Windows',
            style_class: 'xde-picker-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        header.add_child(new St.Label({
            text: `${wins.length}`,
            style_class: 'xde-picker-count',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        if (app.can_open_new_window?.()) {
            const addBtn = new St.Button({
                style_class: 'xde-picker-new-btn',
                reactive: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            addBtn.set_child(new St.Icon({ icon_name: 'list-add-symbolic', icon_size: 12 }));
            addBtn.connect('button-press-event', () => {
                this._closeWindowPicker(true);
                try { app.open_new_window(-1); } catch { /* ignore */ }
                return Clutter.EVENT_STOP;
            });
            header.add_child(addBtn);
        }
        this._pickerCard.add_child(header);
        this._pickerCard.add_child(new St.Widget({ style_class: 'xde-pop-sep' }));

        // ALL windows rendered with zero 6-window cap; horizontal St.ScrollView when wider than monitor!
        const strip = new St.BoxLayout({ style_class: 'xde-picker-thumb-strip' });
        const focusWin = global.display?.focus_window;
        const THUMB_W = wins.length === 1 ? 248 : wins.length <= 3 ? 212 : 172;
        const THUMB_H = Math.round(THUMB_W * 0.60);

        for (const w of wins) {
            const isFocused = w === focusWin && !w.minimized;
            const tile = new St.BoxLayout({
                vertical: true,
                style_class: isFocused ? 'xde-picker-thumb-card focused' : 'xde-picker-thumb-card',
                width: THUMB_W + 12,
                reactive: true,
            });

            const bar = new St.BoxLayout({ style_class: 'xde-picker-thumb-bar', x_expand: true });
            bar.add_child(new St.Widget({
                style_class: isFocused ? 'xde-picker-dot active' : 'xde-picker-dot',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const title = (w.get_title?.() || app.get_name() || 'Window').trim();
            const lbl = new St.Label({
                text: w.minimized ? `${title} · Minimized` : title,
                style_class: w.minimized ? 'xde-picker-row-label minimized' : 'xde-picker-row-label',
                x_expand: true,
                x_align: Clutter.ActorAlign.START,
                y_align: Clutter.ActorAlign.CENTER,
            });
            lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            bar.add_child(lbl);

            const minBtn = new St.Button({
                style_class: 'xde-picker-close-btn',
                reactive: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            minBtn.set_child(new St.Icon({
                icon_name: w.minimized ? 'window-restore-symbolic' : 'window-minimize-symbolic',
                icon_size: 10,
            }));
            minBtn.reactive = w.minimized || w.can_minimize();
            minBtn.accessible_name = w.minimized ? 'Restore window' : 'Minimize window';
            minBtn.connect('captured-event', (_b: any, ev: any) => {
                if (ev.type() !== Clutter.EventType.BUTTON_PRESS || ev.get_button() !== Clutter.BUTTON_PRIMARY)
                    return Clutter.EVENT_PROPAGATE;
                this._previewAction(w, 'minimize');
                return Clutter.EVENT_STOP;
            });

            const closeBtn = new St.Button({
                style_class: 'xde-picker-close-btn close',
                reactive: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            closeBtn.set_child(new St.Icon({ icon_name: 'window-close-symbolic', icon_size: 10 }));
            closeBtn.reactive = w.can_close();
            closeBtn.accessible_name = 'Close window';
            closeBtn.connect('captured-event', (_b: any, ev: any) => {
                if (ev.type() !== Clutter.EventType.BUTTON_PRESS || ev.get_button() !== Clutter.BUTTON_PRIMARY)
                    return Clutter.EVENT_PROPAGATE;
                this._previewAction(w, 'close');
                return Clutter.EVENT_STOP;
            });

            bar.add_child(minBtn);
            bar.add_child(closeBtn);
            tile.add_child(bar);

            const previewBin = new St.Bin({
                style_class: 'xde-picker-thumb-frame',
                width: THUMB_W,
                height: THUMB_H,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                clip_to_allocation: true,
            });

            const winActor = w.get_compositor_private?.();
            if (!w.minimized && isActorAlive(winActor) && winActor.width > 1 && winActor.height > 1) {
                // Live hardware Clutter.Clone for visible/running windows
                const sc = Math.min(THUMB_W / winActor.width, THUMB_H / winActor.height);
                previewBin.set_child(new Clutter.Clone({
                    source: winActor,
                    width: Math.max(24, Math.round(winActor.width * sc)),
                    height: Math.max(18, Math.round(winActor.height * sc)),
                    reactive: false,
                }));
            } else {
                // Minimized window: reuse downsampled pre-minimize snapshot!
                const snap = this._getMinimizedSnapshot(w);
                if (snap?.content && snap.width > 1 && snap.height > 1) {
                    const sc = Math.min(THUMB_W / snap.width, THUMB_H / snap.height);
                    previewBin.set_child(new Clutter.Actor({
                        content: snap.content,
                        width: Math.max(24, Math.round(snap.width * sc)),
                        height: Math.max(18, Math.round(snap.height * sc)),
                        opacity: 235,
                        reactive: false,
                    }));
                } else if (isActorAlive(winActor) && winActor.width > 1 && winActor.height > 1) {
                    const sc = Math.min(THUMB_W / winActor.width, THUMB_H / winActor.height);
                    previewBin.set_child(new Clutter.Clone({
                        source: winActor,
                        width: Math.max(24, Math.round(winActor.width * sc)),
                        height: Math.max(18, Math.round(winActor.height * sc)),
                        opacity: 215,
                        reactive: false,
                    }));
                } else {
                    previewBin.set_child(app.create_icon_texture(44));
                }
            }
            const child = previewBin.get_child();
            if (child) {
                child.x_align = Clutter.ActorAlign.CENTER;
                child.y_align = Clutter.ActorAlign.CENTER;
            }
            tile.add_child(previewBin);
            this._pickerTiles.push({ win: w, actor: tile });
            tile.connect('enter-event', () => {
                if (this._pickerPinned) {
                    const idx = this._pickerTiles.findIndex(t => t.win === w);
                    if (idx >= 0) this._selectPreview(idx);
                }
                return Clutter.EVENT_PROPAGATE;
            });

            tile.connect('button-press-event', (_t: any, ev: any) => {
                if (ev.get_button() === Clutter.BUTTON_MIDDLE) {
                    this._previewAction(w, 'close');
                    return Clutter.EVENT_STOP;
                }
                if (ev.get_button() !== Clutter.BUTTON_PRIMARY)
                    return Clutter.EVENT_PROPAGATE;
                this._closeWindowPicker(true);
                activateWindowAcrossWorkspaces(w);
                return Clutter.EVENT_STOP;
            });

            strip.add_child(tile);
        }

        const mon = Main.layoutManager.primaryMonitor;
        this._pickerIndex = selected && !wins.includes(selected)
            ? Math.min(previous, wins.length - 1)
            : Math.max(0, wins.indexOf(selected ?? focusWin));
        const maxCardW = mon ? Math.min(Math.max(260, mon.width - 32), 1140) : 1140;
        const estStripW = wins.length * (THUMB_W + 12) + Math.max(0, wins.length - 1) * 9 + 24;

        // Ensure card is visible with unconstrained width BEFORE measuring preferred size,
        // otherwise Clutter returns 0x0 on hidden actors and mis-sizes / mis-positions the card!
        const wasVis = this._pickerCard.visible;
        this._pickerCard.width = -1;
        this._pickerCard.visible = true;

        if (estStripW > maxCardW) {
            const scroller = new St.ScrollView({
                style_class: 'xde-picker-scroll',
                hscrollbar_policy: St.PolicyType.AUTOMATIC,
                vscrollbar_policy: St.PolicyType.NEVER,
                overlay_scrollbars: true,
                x_expand: true,
            });
            this._pickerScroll = scroller;
            scroller.set_child(strip);
            if (oldOffset > 0) {
                scroller.connect('notify::mapped', () => {
                    const adj = scroller.hadjustment;
                    if (scroller.mapped && adj) adj.value = Math.min(oldOffset, Math.max(0, adj.upper - adj.page_size));
                });
            }
            scroller.connect('scroll-event', (_sv: any, ev: any) => {
                try {
                    const hadj = scroller.hadjustment;
                    if (!hadj) return Clutter.EVENT_PROPAGATE;
                    const dir = ev.get_scroll_direction();
                    let delta = 0;
                    if (dir === Clutter.ScrollDirection.UP || dir === Clutter.ScrollDirection.LEFT) delta = -120;
                    else if (dir === Clutter.ScrollDirection.DOWN || dir === Clutter.ScrollDirection.RIGHT) delta = 120;
                    else if (dir === Clutter.ScrollDirection.SMOOTH) {
                        const [dx, dy] = ev.get_scroll_delta();
                        delta = (Math.abs(dx) > Math.abs(dy) ? dx : dy) * 70;
                    }
                    if (delta !== 0) {
                        hadj.value = Math.max(hadj.lower, Math.min(hadj.upper - hadj.page_size, hadj.value + delta));
                        return Clutter.EVENT_STOP;
                    }
                } catch { /* ignore */ }
                return Clutter.EVENT_PROPAGATE;
            });
            this._pickerCard.add_child(scroller);
            this._pickerCard.width = maxCardW;
        } else {
            this._pickerCard.add_child(strip);
            const [, natW] = this._pickerCard.get_preferred_width(-1);
            this._pickerCard.width = Math.min(maxCardW, Math.max(estStripW, Math.ceil(natW)));
        }

        if (mon && isActorAlive(btn)) {
            const [bx] = btn.get_transformed_position();
            const [bw] = btn.get_transformed_size();
            const [, pillTopY] = isActorAlive(this._pill)
                ? this._pill.get_transformed_position()
                : btn.get_transformed_position();
            const cardW = this._pickerCard.width;
            const [, natH] = this._pickerCard.get_preferred_height(cardW);
            const cardH = Math.max(156, Math.ceil(natH));
            const px = Math.max(mon.x + 12, Math.min(mon.x + mon.width - cardW - 12, Math.round(bx + bw * 0.5 - cardW * 0.5)));
            // Float cleanly 10px above Dock pill top edge with zero overlap
            const py = Math.max(mon.y + 38, Math.round(pillTopY - cardH - 10));
            this._pickerCard.set_position(px, py);
        }
        if (refresh && this._pickerPinned) {
            this._selectPreview(this._pickerIndex);
            if (this._pickerScroll) {
                const scroll = this._pickerScroll;
                const signal = scroll.connect('notify::allocation', () => {
                    scroll.disconnect(signal);
                    if (this._pickerScroll === scroll && this._pickerOpen)
                        this._selectPreview(this._pickerIndex);
                });
            }
        }
        if (!wasVis && !this._pickerOpen)
            this._pickerCard.visible = false;
    }

    private _openWindowPicker(btn: any, app: any, wins: any[], pinned: boolean): void {
        const appId: string = app.get_id();
        this._cancelHoverPreviewTimer();
        this._cancelHoverCloseTimer();
        this._ctxMenu?.close(true);
        this._hideTooltip();
        if (!isActorAlive(this._pickerCard))
            return;

        const wasSameOpen = this._pickerOpen && this._pickerAppId === appId;
        if (wasSameOpen && pinned && this._pickerPinned) {
            this._closeWindowPicker(false);
            return;
        }

        this._populatePickerContent(btn, app, wins);

        const wasOpen = this._pickerOpen;
        this._pickerOpen = true;
        this._pickerPinned = pinned;
        this._pickerAppId = appId;
        this._pickerCard.visible = true;
        Main.uiGroup.set_child_above_sibling(this._pickerCard, null);

        if (pinned) {
            this._selectPreview(this._pickerIndex);
            this._installPinnedCapture();
        }
        else
            this._removePinnedCapture();

        try { this._pickerEffect?.invalidate_cache?.(); } catch { /* ignore */ }
        if (!wasOpen)
            animatePopoverOpen(this._pickerCard, this._pickerEffect);
    }

    private _closeWindowPicker(immediate = false): void {
        this._cancelHoverCloseTimer();
        this._removePinnedCapture();
        if (!this._pickerOpen)
            return;
        this._pickerOpen = false;
        this._pickerPinned = false;
        this._pickerAppId = null;
        this._pickerTiles = [];
        this._pickerScroll = null;
        this._pickerIndex = -1;
        this._pickerHovered = false;

        if (immediate || !isActorAlive(this._pickerCard)) {
            if (isActorAlive(this._pickerCard)) {
                cancelActorMotion(this._pickerCard);
                this._pickerCard.visible = false;
            }
            return;
        }
        animatePopoverClose(this._pickerCard, this._pickerEffect, () => {
            if (!this._pickerOpen && isActorAlive(this._pickerCard))
                this._pickerCard.visible = false;
        });
    }

    // ---- Drag-to-Reorder Pinned Icons ----
    public showDropTarget(active: boolean): void {
        if (!this._container) return;
        if (active === this._externalDrag) return;
        this._externalDrag = active;
        if (active) {
            this._dropIndex = Main.uiGroup.get_children().indexOf(this._container);
            this._setShown(true);
            Main.uiGroup.set_child_above_sibling(this._container, null);
        } else {
            if (this._dropIndex >= 0)
                Main.uiGroup.set_child_at_index(this._container, Math.min(this._dropIndex, Main.uiGroup.get_n_children() - 1));
            this._dropIndex = -1;
            this._syncIntellihide();
        }
    }

    public dropApp(app: any, x: number, y: number, fromDock = false): boolean {
        const id = app?.get_id();
        if (!id || !this._pill || !app.get_app_info?.()) return false;
        const favs = AppFavorites.getAppFavorites();
        const [left, top] = this._pill.get_transformed_position();
        const [width, height] = this._pill.get_transformed_size();
        const pinned = favs.isFavorite(id);
        if (fromDock && pinned && y < top - 58) {
            favs.removeFavorite(id);
            return true;
        }
        if (x < left - 12 || x > left + width + 12 || y < top - 12 || y > top + height + 8)
            return false;
        let position = 0;
        for (const item of favs.getFavorites()) {
            if (item.get_id() === id) continue;
            const btn = this._entries.get(item.get_id())?.btn;
            if (!isActorAlive(btn)) continue;
            const [bx] = btn.get_transformed_position();
            if (x < bx + btn.width / 2) break;
            position++;
        }
        if (pinned) favs.moveFavoriteToPos(id, position);
        else favs.addFavoriteAtPos(id, position);
        return true;
    }

    private _startDragWatch(entry: DockEntry, event: any): void {
        this._drag.start(entry.btn, event, {
            click: () => this._handleAppLeftClick(entry),
            begin: () => {
                this._cancelHoverPreviewTimer();
                this._closeWindowPicker(true);
                this._hideTooltip();
                entry.iconActor.opacity = 64;
                return entry.app.create_icon_texture(this._metrics().s);
            },
            finish: () => {
                if (isActorAlive(entry.iconActor)) entry.iconActor.opacity = 255;
            },
            drop: (x, y) => this.dropApp(entry.app, x, y, true),
        });
    }

    private _createEntry(
        key: string,
        label: string,
        iconActor: any,
        app: any | null,
        isPinned: boolean,
        running: boolean,
        onLeftClick: (entry: DockEntry) => void,
        onRightClick?: (entry: DockEntry) => void,
    ): DockEntry {
        const m = this._metrics();

        // Dedicated two-zone vertical layout inside exact `44 x 56` slot:
        //   Zone 1 (`iconZone`, height=44): fixed icon + notification badge overlay
        //   Zone 2 (`dotZone`,  height=12): strictly independent 4x4px running indicator dot!
        //   -> Badges, icons, or launch bounce animations can NEVER displace the running dot upward!
        const btn = new St.Button({
            style_class: 'xde-dock-item',
            width: m.slotW,
            height: m.pillH,
            reactive: true,
            can_focus: true,
            track_hover: true,
            clip_to_allocation: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        trackActor(btn);

        const slot = new St.BoxLayout({
            vertical: true,
            width: m.slotW,
            height: m.pillH,
            x_expand: true,
            y_expand: true,
            clip_to_allocation: false,
        });

        const iconZone = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            width: m.slotW,
            height: m.iconZoneH,
            // Center on the complete glass pill, independently of the running dot.
            translation_y: m.pillH / 2 - (m.iconZoneH - m.s / 2),
            clip_to_allocation: false,
        });

        const iconStage = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            width: m.s,
            height: m.s,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.END,
            clip_to_allocation: false,
        });
        const iconWrap = new St.Bin({
            child: iconActor,
            width: m.s,
            height: m.s,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            clip_to_allocation: false,
        });
        trackActor(iconActor);

        const badge = new St.Label({
            style_class: 'xde-dock-badge',
            text: '',
            visible: false,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.START,
            x_expand: true,
            y_expand: true,
        });
        badge.clutter_text.x_align = Clutter.ActorAlign.CENTER;
        badge.clutter_text.y_align = Clutter.ActorAlign.CENTER;
        badge.translation_x = 4;
        badge.translation_y = -4;

        iconStage.add_child(iconWrap);
        iconStage.add_child(badge);
        iconZone.add_child(iconStage);

        const dot = new St.Widget({
            style_class: running ? 'xde-dock-dot running' : 'xde-dock-dot',
            width: 4,
            height: 4,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        trackActor(dot);

        const dotZone = new St.Bin({
            style_class: 'xde-dock-dot-zone',
            translation_y: Math.max(0, m.dotZoneH / 2 - 6),
            width: m.slotW,
            height: m.dotZoneH,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            child: dot,
        });

        slot.add_child(iconZone);
        slot.add_child(dotZone);
        btn.set_child(slot);

        const entry: DockEntry = {
            key,
            app,
            isPinned,
            wasRunning: running,
            btn,
            iconStage,
            iconWrap,
            iconActor,
            dot,
            badge,
            label,
            animatingOut: false,
        };

        // Hover: ZERO icon scaling, ZERO Dock brightening — tooltip + 300ms hover window preview
        btn.connect('notify::hover', () => {
            if (btn.hover) {
                this._hoveredEntryKey = entry.key;
                if (!entry.animatingOut && !(this._drag.active || this._externalDrag) && isActorAlive(btn)) {
                    if (!this._pickerOpen)
                        this._showTooltip(btn, entry.label);
                    if (entry.app)
                        this._scheduleHoverPreview(entry);
                    else if (this._pickerOpen && !this._pickerPinned)
                        this._scheduleHoverClose(140);
                }
            } else {
                if (this._hoveredEntryKey === entry.key)
                    this._hoveredEntryKey = null;
                this._cancelHoverPreviewTimer();
                this._hideTooltip();
                if (this._pickerOpen && !this._pickerPinned)
                    this._scheduleHoverClose();
            }
        });

        // Click / Middle-Click / Right-Click / Pinned Drag-Reorder
        btn.connect('button-press-event', (_a: any, ev: any) => {
            if (entry.animatingOut) return Clutter.EVENT_STOP;
            const b = ev.get_button();
            if (b === Clutter.BUTTON_PRIMARY) {
                this._cancelHoverPreviewTimer();
                this._hideTooltip();
                if (entry.app) {
                    this._startDragWatch(entry, ev);
                } else {
                    onLeftClick(entry);
                }
                return Clutter.EVENT_STOP;
            }
            if (b === Clutter.BUTTON_MIDDLE && entry.app) {
                this._cancelHoverPreviewTimer();
                this._hideTooltip();
                this._closeWindowPicker(true);
                this._launchBounce(entry.iconActor);
                try {
                    if (entry.app.can_open_new_window?.())
                        entry.app.open_new_window(-1);
                    else
                        entry.app.activate();
                } catch { /* ignore */ }
                return Clutter.EVENT_STOP;
            }
            if (b === Clutter.BUTTON_SECONDARY && onRightClick) {
                this._cancelHoverPreviewTimer();
                this._hideTooltip();
                this._closeWindowPicker(true);
                onRightClick(entry);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        if (app) {
            btn.connect('scroll-event', (_a: any, ev: any) => {
                if (entry.animatingOut || !entry.app) return Clutter.EVENT_PROPAGATE;
                const now = GLib.get_monotonic_time();
                if (now - this._lastScrollTime < 130_000)
                    return Clutter.EVENT_STOP;
                const dir = ev.get_scroll_direction();
                let step = 0;
                if (dir === Clutter.ScrollDirection.UP || dir === Clutter.ScrollDirection.LEFT)
                    step = -1;
                else if (dir === Clutter.ScrollDirection.DOWN || dir === Clutter.ScrollDirection.RIGHT)
                    step = 1;
                else if (dir === Clutter.ScrollDirection.SMOOTH) {
                    const [dx, dy] = ev.get_scroll_delta();
                    const delta = Math.abs(dx) > Math.abs(dy) ? dx : dy;
                    if (Math.abs(delta) >= 0.35) step = delta > 0 ? 1 : -1;
                }
                if (step === 0) return Clutter.EVENT_PROPAGATE;

                const wins = getNormalAppWindows(entry.app);
                if (wins.length === 0) return Clutter.EVENT_PROPAGATE;
                this._lastScrollTime = now;
                this._cancelHoverPreviewTimer();
                if (!this._pickerPinned) this._closeWindowPicker(true);
                this._hideTooltip();

                if (wins.length === 1) {
                    const w = wins[0];
                    if (step > 0 && !w.minimized && global.display?.focus_window === w)
                        w.minimize();
                    else
                        activateWindowAcrossWorkspaces(w);
                    return Clutter.EVENT_STOP;
                }

                // MRU order moves the just-activated window to the front. A
                // stable order lets a third and subsequent window be reached.
                wins.sort((a, b) => a.get_stable_sequence() - b.get_stable_sequence());
                if (this._pickerPinned && this._pickerAppId === entry.app.get_id()) {
                    this._selectPreview(this._pickerIndex + step);
                    return Clutter.EVENT_STOP;
                }
                const focusWin = global.display?.focus_window;
                const curIdx = wins.indexOf(focusWin);
                const nextIdx = curIdx < 0
                    ? 0
                    : (curIdx + step + wins.length) % wins.length;
                activateWindowAcrossWorkspaces(wins[nextIdx]);
                return Clutter.EVENT_STOP;
            });
        }

        return entry;
    }

    /** Authentic macOS double-hop launch bounce (`18px -> 0 -> 9px -> 0`, 520ms). */
    private _launchBounce(iconActor: any): void {
        if (!animationsEnabled() || !isActorAlive(iconActor) || !iconActor.mapped)
            return;
        this._cleanupBounce(iconActor);

        const [stageX, stageY] = iconActor.get_transformed_position();
        const [width, height] = iconActor.get_transformed_size();
        if (!Number.isFinite(stageX) || !Number.isFinite(stageY) || width <= 0 || height <= 0)
            return;

        const clone = new Clutter.Clone({
            source: iconActor,
            x: stageX,
            y: stageY,
            width,
            height,
            reactive: false,
        });
        trackActor(clone);

        const timeline = new Clutter.Timeline({ actor: clone, duration: 520 });
        const handle: BounceHandle = {
            clone,
            timeline,
            origOpacity: iconActor.opacity,
            destroyId: 0,
            sourceDestroyed: false,
        };
        const finish = () => this._cleanupBounce(iconActor);
        handle.destroyId = iconActor.connect('destroy', () => {
            handle.sourceDestroyed = true;
            finish();
        });
        this._activeBounces.set(iconActor, handle);
        Main.uiGroup.add_child(clone);
        iconActor.opacity = 0;

        timeline.connect('new-frame', (_t: any, elapsed: number) => {
            if (handle.sourceDestroyed || !isActorAlive(iconActor) || !isActorAlive(clone))
                return;
            const [x, y] = iconActor.get_transformed_position();
            if (!Number.isFinite(x) || !Number.isFinite(y)) return;
            clone.translation_x = x - stageX;
            let lift: number;
            if (elapsed < 150)
                lift = 18 * (1 - Math.pow(1 - elapsed / 150, 2));
            else if (elapsed < 295)
                lift = 18 * (1 - Math.pow((elapsed - 150) / 145, 2));
            else if (elapsed < 405)
                lift = 9 * (1 - Math.pow(1 - (elapsed - 295) / 110, 2));
            else
                lift = 9 * (1 - Math.pow(Math.min(1, (elapsed - 405) / 115), 2));
            clone.translation_y = y - stageY - lift;
        });
        timeline.connect('stopped', finish);
        timeline.start();
    }

    private _cleanupBounce(iconActor: any): void {
        const handle = this._activeBounces.get(iconActor);
        if (!handle) return;
        this._activeBounces.delete(iconActor);
        try {
            if (handle.destroyId && !handle.sourceDestroyed && isActorAlive(iconActor))
                iconActor.disconnect(handle.destroyId);
        } catch { /* ignore */ }
        try { handle.timeline.stop(); } catch { /* ignore */ }
        if (isActorAlive(handle.clone))
            handle.clone.destroy();
        if (!handle.sourceDestroyed && isActorAlive(iconActor))
            iconActor.opacity = handle.origOpacity;
    }

    private _captureBeforeX(): Map<string, number> {
        const map = new Map<string, number>();
        for (const entry of this._entries.values()) {
            if (entry.animatingOut || !isActorAlive(entry.btn) || !entry.btn.mapped) continue;
            const [x] = entry.btn.get_transformed_position();
            const [w] = entry.btn.get_transformed_size();
            if (Number.isFinite(x) && Number.isFinite(w))
                map.set(entry.key, x + w * 0.5);
        }
        return map;
    }

    private _scheduleFlipAndAppear(beforeX: Map<string, number>, newBtns: any[]): void {
        if (!animationsEnabled() || Main.overview.animationInProgress) {
            for (const b of newBtns) {
                if (isActorAlive(b))
                    b.set({ opacity: 255, scale_x: 1.0, scale_y: 1.0, translation_y: 0 });
            }
            return;
        }
        if (!this._pendingBeforeX && beforeX.size > 0)
            this._pendingBeforeX = beforeX;
        for (const b of newBtns)
            this._pendingAppears.push(b);

        if (this._flipPaintId)
            return;

        this._flipPaintId = global.stage.connect('before-paint', () => {
            if (this._flipPaintId) {
                try { global.stage.disconnect(this._flipPaintId); } catch { /* ignore */ }
                this._flipPaintId = 0;
            }
            const prev = this._pendingBeforeX;
            this._pendingBeforeX = null;
            const appears = this._pendingAppears;
            this._pendingAppears = [];
            if (!isActorAlive(this._itemsBox))
                return;

            for (const btn of appears) {
                if (!isActorAlive(btn)) continue;
                btn.remove_all_transitions();
                btn.set_pivot_point(0.5, 1.0);
                btn.set({ scale_x: 0.16, scale_y: 0.16, translation_y: 16, opacity: 0 });
                btn.ease({
                    scale_x: 1.0,
                    scale_y: 1.0,
                    translation_y: 0,
                    opacity: 255,
                    duration: 250,
                    mode: settle,
                });
            }

            if (prev) {
                for (const entry of this._entries.values()) {
                    if (entry.animatingOut || !isActorAlive(entry.btn) || !entry.btn.mapped) continue;
                    const oldStageX = prev.get(entry.key);
                    if (oldStageX === undefined) continue;
                    const [nowX] = entry.btn.get_transformed_position();
                    const [nowW] = entry.btn.get_transformed_size();
                    const nowStageX = nowX + nowW * 0.5;
                    const delta = entry.btn.translation_x + (oldStageX - nowStageX);
                    if (!Number.isFinite(delta) || Math.abs(delta) < 0.75)
                        continue;
                    entry.btn.remove_transition('translation-x');
                    entry.btn.translation_x = delta;
                    entry.btn.ease({
                        translation_x: 0,
                        duration: 240,
                        mode: settle,
                    });
                }
            }
            this._syncAllWindowIconGeometries();
        });
        global.stage.queue_redraw();
    }

    private _animateItemRemove(entry: DockEntry): void {
        if (entry.animatingOut) return;
        entry.animatingOut = true;
        this._entries.delete(entry.key);
        this._appButtons.delete(entry.key);
        this._cleanupBounce(entry.iconActor);

        if (!animationsEnabled() || !isActorAlive(entry.btn) || !entry.btn.mapped || Main.overview.animationInProgress) {
            if (isActorAlive(entry.btn)) entry.btn.destroy();
            return;
        }
        const btn = entry.btn;
        btn.set_pivot_point(0.5, 1.0);
        btn.ease({
            scale_x: 0.12,
            scale_y: 0.12,
            translation_y: 14,
            opacity: 0,
            duration: 185,
            mode: Clutter.AnimationMode.EASE_IN_CUBIC,
        });
        const tid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 185, () => {
            this._removeTimers.delete(tid);
            const before = this._captureBeforeX();
            if (isActorAlive(btn)) btn.destroy();
            this._positionDock();
            this._scheduleFlipAndAppear(before, []);
            return GLib.SOURCE_REMOVE;
        });
        this._removeTimers.add(tid);
    }

    /** Public hook invoked by `AppIconsManager` or config updates. */
    public _rebuildItems(): void {
        const m = this._metrics();
        if (isActorAlive(this._pillBg)) {
            this._pillBg.height = m.pillH;
            this._pillEffect?.set_corner_radius?.(m.radius);
            this._invalidateGlassCache();
        }
        if (isActorAlive(this._pill))
            this._pill.height = m.pillH;
        if (isActorAlive(this._itemsBox))
            this._itemsBox.height = m.pillH;

        for (const entry of [...this._entries.values()]) {
            this._cleanupBounce(entry.iconActor);
            if (isActorAlive(entry.btn)) entry.btn.destroy();
        }
        this._entries.clear();
        this._appButtons.clear();
        if (isActorAlive(this._sepRunning)) this._sepRunning.destroy();
        this._sepRunning = null;
        if (isActorAlive(this._sepTrash)) this._sepTrash.destroy();
        this._sepTrash = null;
        this._trashIcon = null;
        this._reconcileItems(false);
    }

    private _reconcileItems(animate: boolean): void {
        if (!isActorAlive(this._itemsBox)) return;

        const m = this._metrics();
        const doAnim = animate && this._initialized && animationsEnabled();
        const beforeX = doAnim ? this._captureBeforeX() : new Map<string, number>();
        const newBtns: any[] = [];

        const favs = AppFavorites.getAppFavorites().getFavorites() as any[];
        const pinnedIds = new Set<string>();
        for (const a of favs) pinnedIds.add(a.get_id());

        const running = Shell.AppSystem.get_default().get_running() as any[];
        const extra = running.filter(a => !pinnedIds.has(a.get_id()) && getNormalAppWindows(a).length > 0);

        // NO standalone minimized-window slots! Minimized windows stay grouped under their app icon.
        const desiredKeys = new Set<string>(['__apps__', '__trash__']);
        for (const a of favs) desiredKeys.add(a.get_id());
        for (const a of extra) desiredKeys.add(a.get_id());

        let structureChanged = false;
        for (const [key, entry] of [...this._entries.entries()]) {
            if (!desiredKeys.has(key)) {
                structureChanged = true;
                if (doAnim) {
                    this._animateItemRemove(entry);
                } else {
                    this._entries.delete(key);
                    this._appButtons.delete(key);
                    this._cleanupBounce(entry.iconActor);
                    if (isActorAlive(entry.btn)) entry.btn.destroy();
                }
            }
        }

        // Apps launcher icon
        let appsEntry = this._entries.get('__apps__');
        if (!appsEntry) {
            const lpCandidates = [
                GLib.build_filenamev([GLib.getenv('MACOS_ICON_DIR') ??
                    GLib.build_filenamev([GLib.get_user_cache_dir(), 'xde', 'app-icons']), 'xde-launcher.png']),
                '/usr/local/share/xde/icons/launchpad.svg',
                GLib.build_filenamev([GLib.get_user_cache_dir(), 'xde', 'app-icons', 'launchpad.svg']),
            ];
            const lpPath = lpCandidates.find(p => GLib.file_test(p, GLib.FileTest.EXISTS));
            const lpIcon = new St.Icon({
                icon_size: m.s,
                gicon: lpPath
                    ? Gio.FileIcon.new(Gio.File.new_for_path(lpPath))
                    : new Gio.ThemedIcon({ name: 'view-app-grid-symbolic' }),
            });
            appsEntry = this._createEntry(
                '__apps__',
                'Applications',
                lpIcon,
                null,
                false,
                false,
                () => {
                    this._closeWindowPicker(true);
                    this._ctxMenu?.close(true);
                    this._openAppsPopup();
                },
                (ent) => this._openAppsButtonMenu(ent.btn),
            );
            this._entries.set('__apps__', appsEntry);
            this._itemsBox.add_child(appsEntry.btn);
            structureChanged = true;
        }

        const ensureAppEntry = (app: any, isPinned: boolean): DockEntry => {
            const id: string = app.get_id();
            const isRunning = getNormalAppWindows(app).length > 0;
            let entry = this._entries.get(id);
            if (entry) {
                entry.app = app;
                entry.isPinned = isPinned;
                entry.label = app.get_name();
                this._setDotState(entry, isRunning, doAnim);
                this._appButtons.set(id, entry.btn);
                return entry;
            }
            const icon = app.create_icon_texture(m.s);
            entry = this._createEntry(
                id,
                app.get_name(),
                icon,
                app,
                isPinned,
                isRunning,
                (ent) => this._handleAppLeftClick(ent),
                (ent) => this._openAppContextMenu(ent.btn, ent.app, ent.isPinned),
            );
            this._entries.set(id, entry);
            this._appButtons.set(id, entry.btn);
            this._itemsBox.add_child(entry.btn);
            if (doAnim) {
                entry.btn.opacity = 0;
                newBtns.push(entry.btn);
            }
            structureChanged = true;
            return entry;
        };

        const orderedActors: any[] = [appsEntry.btn];
        for (const app of favs)
            orderedActors.push(ensureAppEntry(app, true).btn);

        if (extra.length > 0) {
            if (!isActorAlive(this._sepRunning)) {
                this._sepRunning = new St.Widget({
                    style_class: 'xde-dock-separator',
                    height: m.sepH,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                trackActor(this._sepRunning);
                this._itemsBox.add_child(this._sepRunning);
            }
            this._sepRunning.visible = true;
            orderedActors.push(this._sepRunning);
            for (const app of extra)
                orderedActors.push(ensureAppEntry(app, false).btn);
        } else if (isActorAlive(this._sepRunning)) {
            this._sepRunning.visible = false;
        }

        // Right section divider -> Freestanding macOS 27 Frosted Trash (no squircle mask)
        if (!isActorAlive(this._sepTrash)) {
            this._sepTrash = new St.Widget({
                style_class: 'xde-dock-separator',
                height: m.sepH,
                y_align: Clutter.ActorAlign.CENTER,
            });
            trackActor(this._sepTrash);
            this._itemsBox.add_child(this._sepTrash);
        }
        orderedActors.push(this._sepTrash);

        let trashEntry = this._entries.get('__trash__');
        if (!trashEntry) {
            this._trashIcon = new St.Icon({ icon_size: m.s });
            trackActor(this._trashIcon);
            this._applyTrashIcon(this._trashIsFull);
            this._syncTrashIconAsync();
            trashEntry = this._createEntry(
                '__trash__',
                'Trash',
                this._trashIcon,
                null,
                false,
                false,
                () => {
                    this._closeWindowPicker(true);
                    spawnManagedGtkApp('nautilus trash:///');
                },
                (ent) => this._openTrashContextMenu(ent.btn),
            );
            this._entries.set('__trash__', trashEntry);
            this._itemsBox.add_child(trashEntry.btn);
            structureChanged = true;
        }
        orderedActors.push(trashEntry.btn);

        for (let i = 0; i < orderedActors.length; i++) {
            const actor = orderedActors[i];
            if (isActorAlive(actor) && actor.get_parent?.() === this._itemsBox)
                this._itemsBox.set_child_at_index(actor, i);
        }

        this._syncNotificationBadges();
        this._positionDock();
        this._syncAllWindowIconGeometries();
        if (doAnim && (structureChanged || newBtns.length > 0))
            this._scheduleFlipAndAppear(beforeX, newBtns);
    }

    private _setDotState(entry: DockEntry, running: boolean, animate: boolean): void {
        if (!isActorAlive(entry.dot)) return;
        const changed = entry.wasRunning !== running;
        entry.wasRunning = running;
        if (running) {
            entry.dot.add_style_class_name('running');
            if (changed && animate && animationsEnabled()) {
                entry.dot.set_pivot_point(0.5, 0.5);
                entry.dot.set({ scale_x: 0.2, scale_y: 0.2, opacity: 0 });
                entry.dot.ease({
                    scale_x: 1.0,
                    scale_y: 1.0,
                    opacity: 255,
                    duration: 210,
                    mode: Clutter.AnimationMode.EASE_OUT_BACK,
                });
            } else {
                entry.dot.set({ scale_x: 1.0, scale_y: 1.0, opacity: 255 });
            }
        } else {
            entry.dot.remove_style_class_name('running');
        }
    }

    private _syncRunningDots(animate = true): void {
        for (const entry of this._entries.values()) {
            if (!entry.app || entry.animatingOut) continue;
            this._setDotState(entry, getNormalAppWindows(entry.app).length > 0, animate);
        }
    }

    private _handleAppLeftClick(entry: DockEntry): void {
        const app = entry.app;
        if (!app) return;
        const wins = getNormalAppWindows(app);

        // 0 windows: direct launch + double-hop bounce
        if (wins.length === 0) {
            this._closeWindowPicker(true);
            this._ctxMenu?.close(true);
            this._launchBounce(entry.iconActor);
            try {
                if (app.state === Shell.AppState.RUNNING && app.can_open_new_window?.()) {
                    app.open_new_window(-1);
                } else if (typeof app.open_new_window === 'function' && app.state === Shell.AppState.RUNNING) {
                    app.open_new_window(-1);
                } else if (typeof app.activate === 'function') {
                    app.activate();
                } else {
                    app.open_new_window(-1);
                }
            } catch {
                try { app.open_new_window(-1); } catch { /* ignore */ }
            }
            return;
        }

        // 1 window: activate, minimize, or restore across workspaces
        if (wins.length === 1) {
            this._closeWindowPicker(true);
            this._ctxMenu?.close(true);
            const win = wins[0];
            if (global.display?.focus_window === win && !win.minimized)
                win.minimize();
            else
                activateWindowAcrossWorkspaces(win);
            return;
        }

        // 2+ windows: pin scrollable Frosted Liquid Glass window preview open for selection
        this._openWindowPicker(entry.btn, app, wins, true);
    }

    // ---- Notification Red Badges ----
    private _watchNotifications(): void {
        const tray = Main.messageTray;
        if (!tray?.connect) return;

        const hookSource = (src: any) => {
            if (!src || this._sourceSignals.has(src)) return;
            const ids: number[] = [];
            for (const sig of ['notify::count', 'notification-added']) {
                try { ids.push(src.connect(sig, () => this._syncNotificationBadges())); } catch { /* ignore */ }
            }
            try {
                ids.push(src.connect('destroy', () => {
                    this._sourceSignals.delete(src);
                    this._syncNotificationBadges();
                }));
            } catch { /* ignore */ }
            this._sourceSignals.set(src, ids);
        };

        for (const s of (tray.getSources?.() ?? [])) hookSource(s);
        this._traySignals.push(
            { obj: tray, id: tray.connect('source-added', (_t: any, src: any) => { hookSource(src); this._syncNotificationBadges(); }) },
            { obj: tray, id: tray.connect('source-removed', () => this._syncNotificationBadges()) },
        );
    }

    private _syncNotificationBadges(): void {
        const counts = new Map<string, number>();
        const countsByName = new Map<string, number>();
        try {
            for (const src of (Main.messageTray?.getSources?.() ?? [])) {
                const n = Number(src.count ?? src.notifications?.length ?? 0);
                if (n <= 0) continue;
                const appId = src.app?.get_id?.() || src._app?.get_id?.() || src._appId || '';
                if (appId) {
                    counts.set(appId, (counts.get(appId) ?? 0) + n);
                } else if (src.title) {
                    const k = String(src.title).toLowerCase();
                    countsByName.set(k, (countsByName.get(k) ?? 0) + n);
                }
            }
        } catch { /* ignore */ }

        for (const entry of this._entries.values()) {
            if (!entry.app || entry.animatingOut || !isActorAlive(entry.badge))
                continue;
            const id = entry.app.get_id();
            const cnt = counts.get(id) ?? countsByName.get((entry.label || '').toLowerCase()) ?? 0;
            if (cnt > 0) {
                const txt = cnt > 99 ? '99+' : String(cnt);
                entry.badge.text = txt;
                if (txt.length <= 1) entry.badge.add_style_class_name('single');
                else entry.badge.remove_style_class_name('single');
                entry.badge.visible = true;
            } else {
                entry.badge.visible = false;
            }
        }
    }

    // ---- Freshly Drawn macOS 27 Frosted Tapered Trash Icon (Isolated XDE Assets) ----
    private _resolveTrashIconPath(full: boolean): string | null {
        const file = full ? 'trash-full.svg' : 'trash-empty.svg';
        const candidates = [
            this._extensionPath ? GLib.build_filenamev([this._extensionPath, 'assets', 'icons', file]) : '',
            this._extensionPath ? GLib.build_filenamev([this._extensionPath, '..', '..', 'assets', 'icons', file]) : '',
            `/usr/local/share/xde/icons/${file}`,
        ];
        for (const p of candidates) {
            if (p && GLib.file_test(p, GLib.FileTest.EXISTS))
                return p;
        }
        return null;
    }

    private _applyTrashIcon(full: boolean): void {
        this._trashIsFull = full;
        if (!isActorAlive(this._trashIcon)) return;
        const xdeSvg = this._resolveTrashIconPath(full);
        if (xdeSvg) {
            this._trashIcon.gicon = Gio.FileIcon.new(Gio.File.new_for_path(xdeSvg));
        } else {
            this._trashIcon.icon_name = full ? 'user-trash-full' : 'user-trash';
        }
    }

    private _syncTrashIconAsync(): void {
        try {
            const trash = Gio.File.new_for_uri('trash:///');
            trash.query_info_async(
                'trash::item-count',
                Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT_IDLE,
                null,
                (f: any, res: any) => {
                    if (this._destroyed) return;
                    try {
                        const info = f.query_info_finish(res);
                        const cnt = info.get_attribute_uint32('trash::item-count');
                        this._trashItemCount = cnt;
                        this._applyTrashIcon(cnt > 0);
                    } catch { /* ignore */ }
                },
            );
        } catch { /* ignore */ }
    }

    private _watchTrash(): void {
        try {
            const trash = Gio.File.new_for_uri('trash:///');
            this._trashMonitor = trash.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._trashMonitorId = this._trashMonitor.connect('changed', () => this._syncTrashIconAsync());
        } catch {
            this._trashMonitor = null;
        }
    }

    private _emptyTrashAsync(): void {
        try {
            const trash = Gio.File.new_for_uri('trash:///');
            trash.enumerate_children_async(
                'standard::name',
                Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT_IDLE,
                null,
                (dir: any, res: any) => {
                    let en: any;
                    try { en = dir.enumerate_children_finish(res); } catch { return; }
                    const step = () => {
                        en.next_files_async(32, GLib.PRIORITY_DEFAULT_IDLE, null, (e2: any, r2: any) => {
                            let list: any[];
                            try { list = e2.next_files_finish(r2) ?? []; } catch { list = []; }
                            if (list.length === 0) {
                                try { e2.close_async(GLib.PRIORITY_DEFAULT_IDLE, null, null); } catch { /* ignore */ }
                                this._syncTrashIconAsync();
                                return;
                            }
                            for (const fi of list) {
                                try {
                                    dir.get_child(fi.get_name()).delete_async(GLib.PRIORITY_DEFAULT_IDLE, null, null);
                                } catch { /* ignore */ }
                            }
                            step();
                        });
                    };
                    step();
                },
            );
        } catch { /* ignore */ }
    }

    // ---- Complete macOS Frosted Liquid Glass Right-Click Menus ----
    private _openAppContextMenu(btn: any, app: any, isPinned: boolean): void {
        if (!this._ctxMenu || !isActorAlive(btn)) return;
        const [bx, by] = btn.get_transformed_position();
        const [bw] = btn.get_transformed_size();

        const wins = getNormalAppWindows(app);
        const focusWin = global.display?.focus_window;
        const entries: GlassMenuEntry[] = [];

        if (wins.length > 0) {
            for (const w of wins) {
                const rawTitle = (w.get_title?.() || app.get_name() || 'Window').trim();
                const shortTitle = rawTitle.length > 32 ? `${rawTitle.slice(0, 31)}…` : rawTitle;
                entries.push({
                    type: 'item',
                    label: w.minimized ? `◆ ${shortTitle}` : shortTitle,
                    checked: w === focusWin && !w.minimized,
                    onActivate: () => activateWindowAcrossWorkspaces(w),
                });
            }
            entries.push({ type: 'separator' });
        }

        if (wins.length === 0) {
            entries.push({
                type: 'item',
                label: 'Open',
                onActivate: () => {
                    try {
                        if (app.state === Shell.AppState.RUNNING && app.can_open_new_window?.())
                            app.open_new_window(-1);
                        else
                            app.activate();
                    } catch { /* ignore */ }
                },
            });
        }
        if (app.can_open_new_window?.() || wins.length > 0) {
            entries.push({
                type: 'item',
                label: 'New Window',
                onActivate: () => {
                    try {
                        if (app.can_open_new_window?.()) app.open_new_window(-1);
                        else app.activate();
                    } catch { /* ignore */ }
                },
            });
        }

        entries.push({ type: 'separator' });
        entries.push({ type: 'header', label: 'Options' });
        const favs = AppFavorites.getAppFavorites();
        if (isPinned) {
            entries.push({
                type: 'item',
                label: 'Keep in Dock',
                checked: true,
                onActivate: () => favs.removeFavorite(app.get_id()),
            });
            entries.push({
                type: 'item',
                label: 'Remove from Dock',
                onActivate: () => favs.removeFavorite(app.get_id()),
            });
        } else if (app.get_id() && !String(app.get_id()).startsWith('window:')) {
            entries.push({
                type: 'item',
                label: 'Keep in Dock',
                onActivate: () => favs.addFavorite(app.get_id()),
            });
        }
        if (app.get_id?.()) {
            entries.push({
                type: 'item',
                label: 'App Details…',
                onActivate: () => {
                    spawnManagedGtkApp('gnome-control-center applications');
                },
            });
        }

        if (wins.length > 0) {
            entries.push({ type: 'separator' });
            entries.push({
                type: 'item',
                label: wins.length > 1 ? `Show All Windows (${wins.length})` : 'Show All Windows',
                onActivate: () => this._openWindowPicker(btn, app, wins, true),
            });
            const anyVisible = wins.some((w: any) => !w.minimized);
            entries.push({
                type: 'item',
                label: anyVisible ? 'Hide' : 'Show',
                onActivate: () => {
                    for (const w of wins) {
                        try {
                            if (anyVisible) w.minimize();
                            else activateWindowAcrossWorkspaces(w);
                        } catch { /* ignore */ }
                    }
                },
            });
            entries.push({ type: 'separator' });
            entries.push({
                type: 'item',
                label: 'Quit',
                onActivate: () => { try { app.request_quit(); } catch { /* ignore */ } },
            });
            entries.push({
                type: 'item',
                label: 'Force Quit',
                destructive: true,
                onActivate: () => {
                    for (const w of wins) {
                        try { w.kill(); } catch { /* ignore */ }
                    }
                },
            });
        }

        this._ctxMenu.openAt(bx + bw * 0.5, by, entries, 'above-anchor', () => this._scheduleIntellihideCheck(220));
    }

    private _openAppsButtonMenu(btn: any): void {
        if (!this._ctxMenu || !isActorAlive(btn)) return;
        const [bx, by] = btn.get_transformed_position();
        const [bw] = btn.get_transformed_size();
        this._ctxMenu.openAt(bx + bw * 0.5, by, [
            { type: 'item', label: 'Open Applications', onActivate: () => this._openAppsPopup() },
            { type: 'separator' },
            { type: 'item', label: 'Mission Control', onActivate: () => Main.overview?.toggle?.() },
        ], 'above-anchor', () => this._scheduleIntellihideCheck(220));
    }

    private _openDockSettingsMenu(x: number, y: number): void {
        if (!this._ctxMenu) return;
        const hidingOn = Boolean(this._config.current.dockIntellihide);
        this._ctxMenu.openAt(x, y - 6, [
            {
                type: 'item',
                label: hidingOn ? 'Turn Hiding Off' : 'Turn Hiding On',
                checked: hidingOn,
                onActivate: () => {
                    try { this._config.rawSettings?.set_boolean('dock-intellihide', !hidingOn); } catch { /* ignore */ }
                },
            },
            { type: 'separator' },
            {
                type: 'item',
                label: 'Dock & Desktop Settings…',
                onActivate: () => spawnManagedGtkApp('gnome-control-center'),
            },
        ], 'above-anchor', () => this._scheduleIntellihideCheck(220));
    }

    private _openTrashContextMenu(btn: any): void {
        if (!this._ctxMenu || !isActorAlive(btn)) return;
        const [bx, by] = btn.get_transformed_position();
        const [bw] = btn.get_transformed_size();
        const emptyLabel = this._trashItemCount > 0
            ? `Empty Trash (${this._trashItemCount})…`
            : 'Empty Trash…';
        const entries: GlassMenuEntry[] = [
            {
                type: 'item',
                label: 'Open Trash',
                onActivate: () => spawnManagedGtkApp('nautilus trash:///'),
            },
            { type: 'separator' },
            {
                type: 'item',
                label: emptyLabel,
                disabled: !this._trashIsFull,
                destructive: this._trashIsFull,
                onActivate: () => this._emptyTrashAsync(),
            },
        ];
        this._ctxMenu.openAt(bx + bw * 0.5, by, entries, 'above-anchor', () => this._scheduleIntellihideCheck(220));
    }

    private _showTooltip(btn: any, text: string): void {
        if (!isActorAlive(this._tooltipBin) || !isActorAlive(this._tooltipLabel) || !isActorAlive(btn)) return;
        // The previous tooltip's explicit width otherwise becomes the next
        // label's preferred width (e.g. a short app followed by Trash).
        this._tooltipBin.set_size(-1, -1);
        this._tooltipLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._tooltipLabel.clutter_text.line_wrap = true;
        this._tooltipLabel.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        this._tooltipLabel.text = text;
        this._tooltipBin.visible = true;
        this._tooltipBin.opacity = 255;
        const [, natW] = this._tooltipBin.get_preferred_width(-1);
        const tw = Math.min((Main.layoutManager.primaryMonitor?.width ?? 1440) - 16,
            Math.max(36, Math.ceil(natW) + 2));
        const [, natH] = this._tooltipBin.get_preferred_height(tw);
        const th = Math.max(24, Math.ceil(natH));
        this._tooltipBin.set_size(tw, th);
        const [bx, by] = btn.get_transformed_position();
        const [bw] = btn.get_transformed_size();
        const mon = Main.layoutManager?.primaryMonitor;
        let tx = Math.round(bx + (bw - tw) * 0.5);
        if (mon)
            tx = Math.max(mon.x + 8, Math.min(mon.x + mon.width - tw - 8, tx));
        this._tooltipBin.set_position(tx, Math.round(by - th - 12));
        try { Main.uiGroup.set_child_above_sibling(this._tooltipBin, null); } catch { /* ignore */ }
    }

    private _hideTooltip(): void {
        if (isActorAlive(this._tooltipBin))
            this._tooltipBin.visible = false;
    }

    public syncPopupOverlap(frames: any[]): void {
        this._popupFrames = frames;
        if (this._returning) return;
        if (!isActorAlive(this._container)) return;
        const { x, y, width, height } = this._container;
        const overlap = frames.some(r => r.x < x + width && r.x + r.width > x &&
            r.y < y + height && r.y + r.height > y);
        if (overlap === (this._popupRestoreIndex >= 0)) return;
        const children = Main.uiGroup.get_children();
        if (overlap) {
            this._hideTooltip();
            this._popupRestoreIndex = children.indexOf(this._container);
            Main.uiGroup.set_child_below_sibling(this._container, global.window_group);
        } else {
            // Restore chrome order, including the Dock's position above the overview.
            Main.uiGroup.set_child_at_index(this._container, Math.min(this._popupRestoreIndex, children.length - 1));
            this._popupRestoreIndex = -1;
        }
    }

    private _positionDock(): void {
        if (!isActorAlive(this._container) || !isActorAlive(this._pill)) return;
        const mon = Main.layoutManager?.primaryMonitor;
        if (!mon) return;
        const m = this._metrics();
        const [, natW] = this._pill.get_preferred_width(-1);
        const dockW = Math.max(64, Math.ceil(natW));
        const x = Math.round(mon.x + (mon.width - dockW) * 0.5);
        const y = Math.round(mon.y + mon.height - m.pillH - 5);
        this._hideTooltip();
        this._container.set_position(x, y);
        this._container.set_size(dockW, m.pillH);
        if (this._popupFrames.length) this.syncPopupOverlap(this._popupFrames);
        if (isActorAlive(this._pillBg))
            this._pillBg.set_size(dockW, m.pillH);

        const bx1 = Math.max(mon.x, x - 48);
        const bx2 = Math.min(mon.x + mon.width, x + dockW + 48);
        if (Math.abs(bx1 - this._lastBarrierX1) > 4 || Math.abs(bx2 - this._lastBarrierX2) > 4) {
            this._setupBottomBarrier(bx1, bx2);
        }
    }

    /** Keeps Mutter's `win.set_icon_geometry()` synced to each app's actual visible Dock icon rect! */
    private _syncAllWindowIconGeometries(): void {
        try {
            const tracker = Shell.WindowTracker.get_default();
            for (const actor of global.get_window_actors()) {
                const win = actor?.meta_window;
                if (!win || win.is_skip_taskbar?.()) continue;
                const bounds = this.getIconBoundsForWindow(win, tracker);
                if (!bounds) continue;
                if (typeof win.set_icon_geometry === 'function') {
                    const rect = new Mtk.Rectangle({
                        x: Math.round(bounds.x),
                        y: Math.round(bounds.y),
                        width: Math.max(1, Math.round(bounds.width)),
                        height: Math.max(1, Math.round(bounds.height)),
                    });
                    win.set_icon_geometry(rect);
                }
            }
        } catch { /* ignore */ }
    }

    private _setupBottomBarrier(customX1?: number, customX2?: number): void {
        if (this._bottomBarrier) {
            if (this._barrierHitId) this._bottomBarrier.disconnect(this._barrierHitId);
            this._bottomBarrier.destroy();
            this._bottomBarrier = null;
            this._barrierHitId = 0;
        }
        const mon = Main.layoutManager?.primaryMonitor;
        if (!mon) return;
        const x1 = customX1 !== undefined ? customX1 : Math.round(mon.x + mon.width * 0.25);
        const x2 = customX2 !== undefined ? customX2 : Math.round(mon.x + mon.width * 0.75);
        this._lastBarrierX1 = x1;
        this._lastBarrierX2 = x2;
        try {
            const bottomY = mon.y + mon.height;
            this._bottomBarrier = new Meta.Barrier({
                backend: global.display.get_context?.()?.get_backend?.() ?? Meta.get_backend?.(),
                x1,
                y1: bottomY,
                x2,
                y2: bottomY,
                directions: Meta.BarrierDirection.NEGATIVE_Y,
            });
            this._barrierHitId = this._bottomBarrier.connect('hit', () => {
                if (this._isHidden) {
                    this._setShown(true);
                    this._scheduleIntellihideCheck(480);
                }
            });
        } catch {
            this._bottomBarrier = null;
        }
    }

    private _cancelHideTimer(): void {
        if (this._hideTimerId) {
            GLib.source_remove(this._hideTimerId);
            this._hideTimerId = 0;
        }
    }

    private _shouldHide(): boolean {
        if (
            Main.overview.visible ||
            this._hovered ||
            this._pickerHovered ||
            this._ctxMenu?.isOpen ||
            this._pickerOpen ||
            (this._drag.active || this._externalDrag)
        ) {
            return false;
        }
        const mon = Main.layoutManager?.primaryMonitor;
        const fw = global.display?.focus_window;
        const inFullscreen = Boolean(mon?.inFullscreen || (fw && !fw.minimized && fw.is_fullscreen?.()));
        if (inFullscreen)
            return true;

        if (!this._config.current.dockIntellihide)
            return false;

        return Boolean(fw && !fw.minimized && fw.maximized_horizontally && fw.maximized_vertically);
    }

    private _syncIntellihide(): void {
        if (this._returning) return;
        this._setShown(this._externalDrag || this._drag.active || !this._shouldHide());
    }

    private _scheduleIntellihideCheck(delayMs = 280): void {
        this._cancelHideTimer();
        this._hideTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._hideTimerId = 0;
            this._syncIntellihide();
            return GLib.SOURCE_REMOVE;
        });
    }

    private _setShown(show: boolean): void {
        if (!isActorAlive(this._container)) return;
        const wantHidden = !show;
        if (this._isHidden === wantHidden) return;
        this._isHidden = wantHidden;
        this._container.remove_all_transitions();
        if (show) {
            this._container.visible = true;
            this._invalidateGlassCache();
            try { if (this._popupRestoreIndex < 0) Main.uiGroup.set_child_above_sibling(this._container, null); } catch { /* ignore */ }
            this._container.ease({
                translation_y: 0,
                opacity: 255,
                duration: 230,
                mode: settle,
            });
        } else {
            this._cancelHoverPreviewTimer();
            this._hideTooltip();
            this._closeWindowPicker(true);
            this._container.ease({
                translation_y: (this._container.height || 56) + 26,
                opacity: 0,
                duration: 210,
                mode: settle,
                onComplete: () => {
                    if (this._isHidden && isActorAlive(this._container))
                        this._container.visible = false;
                },
            });
        }
    }

    /**
     * Returns the exact stage coordinates of the visible app icon (`entry.iconWrap`) for `metaWindow`.
     * Minimized windows always retract into and erupt out of their owning app icon!
     */
    public getIconBoundsForWindow(metaWindow: any, tracker?: any): IconBounds | null {
        const wt = tracker ?? Shell.WindowTracker.get_default();
        const app = wt?.get_window_app?.(metaWindow);
        const appId = app?.get_id?.();
        const entry = appId ? this._entries.get(appId) : null;
        const target = entry && isActorAlive(entry.iconWrap) && entry.iconWrap.mapped && entry.iconWrap.has_allocation?.()
            ? entry.iconWrap
            : (entry && isActorAlive(entry.btn) && entry.btn.mapped && entry.btn.has_allocation?.() ? entry.btn : null);
        if (!target)
            return null;
        const [x, y] = target.get_transformed_position();
        const [width, height] = target.get_transformed_size();
        if (!Number.isFinite(x) || !Number.isFinite(y) || width <= 0 || height <= 0)
            return null;
        return { x, y, width, height };
    }

    public destroy(): void {
        if (this._returning || this._returnFrame) this._finishReturn();
        this._destroyed = true;
        this._drag.cancel();
        this._cancelHideTimer();
        this._cancelHoverPreviewTimer();
        this._cancelHoverCloseTimer();
        if (this._reconcileTimerId) {
            GLib.source_remove(this._reconcileTimerId);
            this._reconcileTimerId = 0;
        }
        this._ctxMenu?.destroy();
        this._ctxMenu = null;
        this._closeWindowPicker(true);
        if (this._flipPaintId) {
            try { global.stage.disconnect(this._flipPaintId); } catch { /* ignore */ }
            this._flipPaintId = 0;
        }
        for (const tid of this._removeTimers) {
            try { GLib.source_remove(tid); } catch { /* ignore */ }
        }
        this._removeTimers.clear();
        for (const [win, ids] of this._trackedWinSignals.entries()) {
            for (const id of ids) {
                try { win.disconnect(id); } catch { /* ignore */ }
            }
        }
        this._trackedWinSignals.clear();
        for (const actor of [...this._activeBounces.keys()])
            this._cleanupBounce(actor);
        for (const { obj, id } of this._traySignals) {
            try { obj.disconnect(id); } catch { /* ignore */ }
        }
        this._traySignals = [];
        for (const [src, ids] of this._sourceSignals.entries()) {
            for (const id of ids) {
                try { src.disconnect(id); } catch { /* ignore */ }
            }
        }
        this._sourceSignals.clear();

        if (this._trashMonitor) {
            if (this._trashMonitorId) this._trashMonitor.disconnect(this._trashMonitorId);
            this._trashMonitor.cancel();
            this._trashMonitor = null;
        }
        if (this._bottomBarrier) {
            if (this._barrierHitId) this._bottomBarrier.disconnect(this._barrierHitId);
            this._bottomBarrier.destroy();
            this._bottomBarrier = null;
        }
        for (const u of this._unsubs) u();
        this._unsubs = [];
        for (const { obj, id } of this._signals) {
            try { obj.disconnect(id); } catch { /* ignore */ }
        }
        this._signals = [];
        if (isActorAlive(this._pickerCard)) {
            cancelActorMotion(this._pickerCard);
            this._glass.detach(this._pickerCard);
            this._pickerCard.destroy();
        }
        this._pickerCard = null;
        this._pickerEffect = null;
        if (isActorAlive(this._pillBg)) this._glass.detach(this._pillBg);
        if (isActorAlive(this._tooltipBin)) {
            this._glass.detach(this._tooltipBin);
            this._tooltipBin.destroy();
        }
        this._tooltipBin = null;
        this._tooltipLabel = null;
        if (isActorAlive(this._container)) {
            Main.layoutManager.removeChrome(this._container);
            this._container.destroy();
        }
        this._container = null;
        this._pillBg = null;
        this._pill = null;
        this._pillEffect = null;
        this._itemsBox = null;
        this._entries.clear();
        this._appButtons.clear();
    }
}
