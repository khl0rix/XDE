import { animationsEnabled, getAnimationSoftness } from '../core/animationPolicy.js';
import { dockMagParams, springStep } from '../core/springTable.js';
import { settle } from '../compositor/timing.js';
import { PointerDrag } from './pointerDrag.js';
import Clutter from 'gi://Clutter';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { isActorAlive, trackActor } from '../core/actorSafe.js';
import { ConfigManager, MaterialTier, spawnManagedGtkApp, spawnManagedGtkArgv } from '../core/config.js';
import { EventHub } from '../core/eventHub.js';
import { GlassManager } from '../compositor/glassManager.js';
import { animatePopoverClose, animatePopoverOpen, cancelActorMotion } from '../compositor/motion.js';
import { IconBounds, MinimizedSnapshot } from '../compositor/windowPolish.js';
import { GlassMenuEntry, XdeGlassContextMenu } from './glassMenu.js';
import {
    FAN_MAX_ITEMS, StackFileLike, fanLayout, gridLayout, resolveStackView,
    sortStackFiles, stackDateLabel, stackPreviewFiles,
} from './dockStacks.js';

interface DockEntry {
    key: string;
    app: any | null;
    isPinned: boolean;
    wasRunning: boolean;
    btn: any;
    slot: any;
    iconZone: any;
    dotZone: any;
    /** Current magnification factor (1 = rest size). */
    mag: number;
    /** Magnification spring velocity (factor/second), for retargeting. */
    magVel: number;
    iconStage: any;
    iconWrap: any;
    iconActor: any;
    dot: any;
    badge: any;
    label: string;
    animatingOut: boolean;
    /** 'app' entries follow the old behaviour; the right section adds
     *  minimized-window slots, the Downloads stack and Trash. */
    kind: 'app' | 'apps' | 'stack' | 'trash' | 'minimized';
    /** Minimized-slot entries only: the window this slot restores. */
    win: any | null;
    /** Owning app of a minimized slot (badge icon), if resolved. */
    winApp: any | null;
    /** What the slot thumbnail currently shows, so a late snapshot can
     *  replace the live clone without rebuilding the entry. */
    thumbKind: 'snapshot' | 'clone' | 'icon' | null;
}

interface StackFile extends StackFileLike {
    uri: string;
    path: string;
    gicon: any;
    thumbPath: string;
}

interface BounceHandle {
    timeline: any;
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
 *     * Default `48px` icons in a `70px` pill, `56px` center-to-center, dedicated independent
 *       bottom running-dot zone, freshly drawn macOS 27 frosted tapered Trash (no mask).
 *     * Hover magnification (default on, `dock-magnification`): cosine falloff around the
 *       pointer, peak ~1.7x (48 -> ~82px), ~2.5-icon influence radius; slots widen in the
 *       layout so neighbours are pushed aside, icons grow from their bottom edge, the dot
 *       stays unscaled and centred, and the tooltip tracks the magnified icon. Disabled
 *       under reduce-motion; frozen while the window preview / context menu is open so
 *       their anchors do not drift.
 * - Minimized windows get a thumbnail slot right of the separator (macOS default,
 *   `dock-minimize-to-slot`), followed by the Downloads stack and Trash; with the
 *   setting off they retract into their own app icon as before:
 *     * Hover running app ~300ms -> non-modal scrollable preview for ALL windows (live `Clutter.Clone` +
 *       downsampled pre-minimize snapshots; no 6-window cap; cursor glides seamlessly onto preview cards!).
 *     * Click unrunning -> fast launch + DockBounce spring bounce.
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
    private _resizingDock = false;
    private _resizeStartY = 0;
    private _resizeStartSize = 48;
    private _resizeLiveSize: number | null = null;
    private _resizeCaptureId = 0;
    private _onOpenDockSettings: (() => void) | null = null;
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
    private _removingActors = new Set<any>();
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
    // Magnification state: pointer stage-x (null = pointer away, animate back
    // to rest), before-paint frame loop, and the entry the tooltip belongs to.
    private _magPointerX: number | null = null;
    private _magFrameId = 0;
    private _magLastMs = 0;
    private _tooltipEntry: DockEntry | null = null;
    private _lastDockCfgSig = '';
    private _hoverPreviewTimerId = 0;
    private _hoverCloseTimerId = 0;
    private _pinnedCaptureId = 0;

    // Zero-leak Frosted Liquid Glass context menu
    private _ctxMenu: XdeGlassContextMenu | null = null;

    // Minimized-window slots (right section, macOS order: slots, stack, trash)
    private _minimizedOrder = new Map<any, number>();
    private _minimizedSeq = 0;
    private _reconciling = false;
    private _forcingSlot = false;

    // Downloads stack
    private _downloadsDir: any = null;
    private _stackFiles: StackFile[] = [];
    private _stackLoaded = false;
    private _stackMonitor: any = null;
    private _stackMonitorId = 0;
    private _stackReloadTimerId = 0;
    private _stackLoadGen = 0;
    private _stackPopup: any = null;
    private _stackPopupBg: any = null;
    private _stackPopupEffect: any = null;
    private _stackOpen = false;
    private _stackCaptureId = 0;
    private _lastStackCfgSig = '';
    private _dropHighlightTimerId = 0;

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
        onOpenDockSettings?: () => void,
    ) {
        this._config = config;
        this._glass = glass;
        this._openAppsPopup = openAppsPopup;
        this._getMinimizedSnapshot = getMinimizedSnapshot;
        this._extensionPath = extensionPath;
        this._onOpenDockSettings = onOpenDockSettings ?? null;

        if (!this._config.current.enableDock)
            return;

        this._ctxMenu = new XdeGlassContextMenu(this._glass, 'xde-dock-context-menu');
        this._buildDock();
        this._buildWindowPicker();
        this._buildStackPopup();
        this._watchTrash();
        this._watchDownloads();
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

        const dockCfgSig = () => {
            const c = this._config.current;
            return `${c.dockIconSize}|${c.dockMagnification}|${c.dockMagnificationSize}|${c.dockIntellihide}` +
                `|${c.reduceMotion}|${c.dockMinimizeToSlot}|${c.dockDownloadsStack}` +
                `|${c.dockShowIndicators}|${c.dockShowTooltips}|${c.dockAnimateOpening}`;
        };
        const stackCfgSig = () => {
            const c = this._config.current;
            return `${c.dockStackSort}|${c.dockStackView}|${c.dockStackDisplay}`;
        };
        this._lastDockCfgSig = dockCfgSig();
        this._lastStackCfgSig = stackCfgSig();
        this._unsubs.push(
            this._config.onChange(() => {
                // Stack sort/view/display only refresh the stack icon and an
                // open popup; they must not rebuild the whole strip.
                const stackSig = stackCfgSig();
                if (stackSig !== this._lastStackCfgSig) {
                    this._lastStackCfgSig = stackSig;
                    this._refreshStackIcon();
                    if (this._stackOpen)
                        this._populateStackPopup();
                }
                // Only dock-relevant keys rebuild the strip; e.g. dragging the
                // glass-tint slider must not churn every Dock entry per step.
                const sig = dockCfgSig();
                if (sig === this._lastDockCfgSig) return;
                this._lastDockCfgSig = sig;
                if (!this._config.current.dockMagnification || this._config.current.reduceMotion)
                    this._resetMagnification(true);
                this._rebuildItems();
            }),
            hub.on('window-created', (win: any) => {
                this._watchWindowLifecycle(win);
                this._scheduleReconcile(true);
            }),
            hub.on('monitors-changed', () => {
                this._rebuildItems();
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
                this._closeStack(true);
                this._syncIntellihide();
            }),
            hub.on('overview-showing', () => {
                if (this._returning) this._finishReturn();
                this._resetMagnification(true);
                this._hideTooltip();
                this._cancelHoverPreviewTimer();
                this._closeWindowPicker(true);
                this._closeStack(true);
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
                // Only needs *a* frame so after-paint fires; damaging the
                // Dock container schedules it without full-stage damage
                // (stage fallback only if the Dock is unmapped).
                this._queueDockRedraw(true);
            }),
        );
        this._syncIntellihide();
    }

    /**
     * Exact macOS 27 proportions (logical px):
     * - Default (`dockIconSize = 48`): `pillH = 70`, `slotW = 56` center-to-center,
     *   `iconZoneH = 56`, `dotZoneH = 14` (independent running-dot zone), `radius = 22`.
     * - Legacy compact (`36`/`37`, only when a user explicitly set it): the old
     *   `pillH = 56`, `slotW = 44`, `radius = 19` geometry, unchanged.
     * - Other sizes scale from the 48px baseline.
     */
    private _metrics() {
        const rawSource = this._resizeLiveSize ?? this._config.current.dockIconSize ?? 48;
        let raw = Math.max(24, Math.min(96, Math.round(rawSource)));
        const mon = Main.layoutManager?.primaryMonitor;
        if (mon) {
            // Keep Dock comfortably proportioned on compact heights and prevent horizontal
            // overflow when narrow monitors hold many pinned/running icons.
            if (mon.height > 0 && mon.height < 760)
                raw = Math.min(raw, Math.max(28, Math.round(mon.height * 0.062)));
            const count = this._entries.size;
            if (mon.width > 0 && count > 0) {
                const availW = Math.max(240, mon.width - 36);
                const estW = count * (raw + 8) + 48;
                if (estW > availW) {
                    const fitted = Math.floor((availW - 48) / count) - 8;
                    raw = Math.max(24, Math.min(raw, fitted));
                }
            }
        }
        if (raw === 36 || raw === 37) {
            return {
                s: 37,
                pillH: 56,
                iconZoneH: 44,
                dotZoneH: 12,
                slotW: 44,
                mh: 10,
                radius: 15,
                sepH: 42,
            };
        }
        if (raw === 48) {
            return {
                s: 48,
                pillH: 70,
                iconZoneH: 56,
                dotZoneH: 14,
                slotW: 56,
                mh: 12,
                radius: 19,
                sepH: 52,
            };
        }
        const slotW = raw + 8;
        const iconZoneH = raw + 8;
        const dotZoneH = Math.max(10, Math.round(14 * raw / 48));
        const pillH = iconZoneH + dotZoneH;
        const mh = Math.max(8, Math.round(12 * raw / 48));
        const radius = Math.max(13, Math.round(pillH * 0.27));
        const sepH = Math.max(24, pillH - 18);
        return { s: raw, pillH, iconZoneH, dotZoneH, slotW, mh, radius, sepH };
    }

    // ---- Hover magnification (macOS parabolic/cosine Dock zoom) ----

    private _magEnabled(): boolean {
        // animationsEnabled() already folds in reduce-motion + the system
        // enable-animations setting, so magnification honours both.
        return Boolean(
            this._config.current.dockMagnification &&
            animationsEnabled() &&
            !this._resizingDock &&
            !this._drag.active &&
            !this._externalDrag &&
            !Main.overview.visible,
        );
    }

    private _magActive(): boolean {
        if (this._magPointerX !== null)
            return true;
        for (const entry of this._entries.values()) {
            if (entry.mag > 1.001 || Math.abs(entry.magVel) > 0.01)
                return true;
        }
        return false;
    }

    /**
     * Schedules the next frame by damaging only the Dock's own actors.
     * The old code called global.stage.queue_redraw() here, in the
     * magnification frame loop, on FLIP scheduling and on overview-hidden:
     * full-stage damage forced every glass surface on screen to re-sample
     * its backdrop every frame — the single largest damage source while
     * hovering the Dock. The container's allocation covers the pill; the
     * tooltip (which tracks the magnified icon) damages itself, and
     * magnified icon stages queue their own redraw in _magFrame so the
     * part of an icon overflowing the pill top is covered too.
     * `allowStageFallback` is only for callers that must guarantee a
     * frame even if the Dock is unmapped (overview-hidden must fire
     * after-paint to restore glass live-input; FLIP must fire
     * before-paint) — a mapped container already schedules that frame.
     */
    private _queueDockRedraw(allowStageFallback = false): void {
        if (isActorAlive(this._container) && this._container.mapped) {
            this._container.queue_redraw();
            if (isActorAlive(this._tooltipBin) && this._tooltipBin.visible && this._tooltipBin.has_allocation?.())
                this._tooltipBin.queue_redraw();
        } else if (allowStageFallback) {
            global.stage.queue_redraw();
        }
    }

    private _startMagLoop(): void {
        if (this._magFrameId || this._destroyed)
            return;
        this._magLastMs = GLib.get_monotonic_time() / 1000;
        this._magFrameId = global.stage.connect('before-paint', () => this._magFrame());
        this._queueDockRedraw();
    }

    private _stopMagLoop(): void {
        if (this._magFrameId) {
            try { global.stage.disconnect(this._magFrameId); } catch { /* ignore */ }
            this._magFrameId = 0;
        }
    }

    /** Resume after the preview picker / context menu froze magnification. */
    private _resumeMagnification(): void {
        if (this._magEnabled() && (this._magPointerX !== null || this._magActive()))
            this._startMagLoop();
    }

    private _resetMagnification(snap = false): void {
        this._magPointerX = null;
        if (snap || !animationsEnabled()) {
            this._stopMagLoop();
            const m = this._metrics();
            for (const entry of this._entries.values()) {
                entry.magVel = 0;
                if (entry.mag !== 1)
                    this._applyMag(entry, 1, m.slotW);
            }
            this._positionDock();
        } else if (this._magActive()) {
            this._startMagLoop();
        }
    }

    /**
     * Applies one entry's factor: the slot widens in the BoxLayout (neighbours
     * are pushed aside by real layout, not overlapped by transforms), the icon
     * stage scales about its bottom-centre so the icon grows upward out of the
     * pill, and the running dot — in its own zone — only recentres, unscaled.
     */
    private _applyMag(entry: DockEntry, mag: number, slotW: number): void {
        entry.mag = mag;
        if (!isActorAlive(entry.btn))
            return;
        const w = Math.round(slotW * mag * 100) / 100;
        entry.btn.width = w;
        if (isActorAlive(entry.slot)) entry.slot.width = w;
        if (isActorAlive(entry.iconZone)) entry.iconZone.width = w;
        if (isActorAlive(entry.dotZone)) entry.dotZone.width = w;
        if (isActorAlive(entry.iconStage)) {
            entry.iconStage.set_pivot_point(0.5, 1.0);
            entry.iconStage.scale_x = mag;
            entry.iconStage.scale_y = mag;
        }
    }

    /**
     * Target factor per entry from REST geometry: distances are measured
     * against where each icon sits unmagnified (the strip stays centred, so
     * the rest left edge is the current left edge shifted by half the growth).
     * Measuring against live centres instead would feed back on itself as
     * neighbours move away from the pointer.
     */
    private _magTargets(slotW: number): Map<string, number> {
        const targets = new Map<string, number>();
        const pointerX = this._magPointerX;
        const children = isActorAlive(this._itemsBox) ? this._itemsBox.get_children() : [];
        const entryByBtn = new Map<any, DockEntry>();
        for (const entry of this._entries.values())
            entryByBtn.set(entry.btn, entry);

        let restWidth = 0;
        const restWidths: number[] = [];
        for (const child of children) {
            const entry = entryByBtn.get(child);
            const w = entry
                ? slotW
                : (child.width || 0) + (child.margin_left || 0) + (child.margin_right || 0);
            restWidths.push(w);
            restWidth += w;
        }
        let restLeft = 0;
        if (isActorAlive(this._itemsBox) && this._itemsBox.mapped) {
            const [itemsX] = this._itemsBox.get_transformed_position();
            restLeft = itemsX - (this._itemsBox.width - restWidth) / 2;
        }

        const m = this._metrics();
        const peak = Math.max(m.s, Math.min(128, this._config.current.dockMagnificationSize || 82));
        const MAX_MAG = this._config.current.dockMagnification
            ? Math.max(1, Math.min(2.2, peak / m.s))
            : 1;
        const radius = slotW * 2.5;
        let cursor = restLeft;
        for (let i = 0; i < children.length; i++) {
            const entry = entryByBtn.get(children[i]);
            if (entry) {
                let target = 1;
                if (pointerX !== null && !entry.animatingOut) {
                    const d = Math.abs(pointerX - (cursor + slotW / 2));
                    if (d < radius)
                        target = 1 + (MAX_MAG - 1) * (0.5 + 0.5 * Math.cos(Math.PI * d / radius));
                }
                targets.set(entry.key, target);
            }
            cursor += restWidths[i];
        }
        return targets;
    }

    private _magFrame(): void {
        if (this._destroyed) {
            this._stopMagLoop();
            return;
        }
        // Frozen while a preview/context menu is anchored to a Dock icon:
        // keep current sizes so the anchor does not drift; resume on close.
        if (this._pickerOpen || this._stackOpen || this._ctxMenu?.isOpen) {
            this._stopMagLoop();
            return;
        }
        const now = GLib.get_monotonic_time() / 1000;
        const dt = Math.max(1, Math.min(50, now - this._magLastMs));
        this._magLastMs = now;
        // Spring follower (dockMagParams: response 0.21, zeta 0.92 at
        // default Softness), calibrated to the old exponential tau~65ms
        // step response. springStep carries velocity, so pointer moves
        // retarget mid-flight with continuous velocity instead of the
        // exponential's instant velocity jump. Softness rescales zeta:
        // firm = no overshoot, soft = icons wobble around the target.
        // Mag is clamped to [1, 1.8]: soft overshoot may exceed the 1.7
        // target peak slightly but never shrinks an icon below rest.
        const params = dockMagParams(getAnimationSoftness());
        const m = this._metrics();
        const targets = this._magTargets(m.slotW);
        let settled = true;
        const peak = Math.max(m.s, Math.min(128, this._config.current.dockMagnificationSize || 82));
        const maxMagCap = this._config.current.dockMagnification
            ? Math.max(1.8, Math.min(2.3, peak / m.s + 0.08))
            : 1;
        for (const entry of this._entries.values()) {
            const target = targets.get(entry.key) ?? 1;
            let next: number;
            if (!animationsEnabled()) {
                next = target;
                entry.magVel = 0;
            } else {
                const stepped = springStep(
                    { x: entry.mag, v: entry.magVel }, target, params, dt);
                next = Math.max(1, Math.min(maxMagCap, stepped.x));
                entry.magVel = stepped.v;
                if (Math.abs(target - next) < 0.0015 && Math.abs(entry.magVel) < 0.02) {
                    next = target;
                    entry.magVel = 0;
                }
            }
            if (next !== entry.mag)
                this._applyMag(entry, next, m.slotW);
            // The magnified icon overflows the pill top (clip_to_allocation
            // is false); damage its own paint volume so the overflow part
            // repaints without touching the rest of the stage.
            if (next > 1.001 && isActorAlive(entry.iconStage))
                entry.iconStage.queue_redraw();
            if (next !== target || entry.magVel !== 0)
                settled = false;
        }
        // Recentres the pill as it grows/shrinks and keeps the tooltip glued
        // to the magnified icon (see _positionDock's magnification branch).
        this._positionDock();
        if (settled) {
            this._stopMagLoop();
            this._syncAllWindowIconGeometries();
            return;
        }
        this._queueDockRedraw();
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
            ids.push(win.connect('notify::title', () => {
                const slot = this._slotEntryForWindow(win);
                if (slot) {
                    slot.label = (win.get_title?.() || slot.label || 'Window').trim();
                    if (this._tooltipEntry === slot)
                        this._showTooltip(slot);
                }
            }));
            ids.push(win.connect('notify::minimized', () => {
                this._syncRunningDots(false);
                // Slot must exist before the genie lamp resolves its target:
                // reconcile synchronously on minimize (getIconBoundsForWindow
                // also forces it, in case signal order differs). Unminimize
                // goes through the timer so the slot is still there while the
                // lamp captures its eruption point, then shrinks away.
                if (win.minimized && this._config.current.dockMinimizeToSlot)
                    this._reconcileItems(true);
                else
                    this._scheduleReconcile(true);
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
                // Pointer left the pill: icons ease back to rest size.
                this._magPointerX = null;
                if (this._magActive())
                    this._startMagLoop();
                if (this._pickerOpen && !this._pickerPinned)
                    this._scheduleHoverClose();
                this._scheduleIntellihideCheck();
            }
        });
        // Captured phase so motion over child buttons is seen too; the event
        // still propagates untouched to the buttons themselves.
        this._bind(this._pill, 'captured-event', (_a: any, ev: any) => {
            if (ev.type() === Clutter.EventType.MOTION && this._magEnabled()) {
                const [ex] = ev.get_coords();
                this._magPointerX = ex;
                this._startMagLoop();
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._bind(this._pill, 'button-press-event', (_a: any, ev: any) => {
            if (ev.get_button() === Clutter.BUTTON_SECONDARY) {
                const [ex, ey] = ev.get_coords();
                this._cancelHoverPreviewTimer();
                this._hideTooltip();
                this._closeWindowPicker(true);
                this._closeStack(true);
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
            cornerRadius: 14,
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
        this._closeStack(true);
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
        // Magnification was frozen while the picker was anchored; resume it
        // (or ease back to rest if the pointer already left the pill).
        this._resumeMagnification();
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
            this._resetMagnification();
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
                this._resetMagnification();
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
        kind: DockEntry['kind'] = 'app',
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

        iconStage.set_pivot_point(0.5, 1.0);
        const entry: DockEntry = {
            key,
            app,
            isPinned,
            wasRunning: running,
            btn,
            slot,
            iconZone,
            dotZone,
            mag: 1,
            magVel: 0,
            iconStage,
            iconWrap,
            iconActor,
            dot,
            badge,
            label,
            animatingOut: false,
            kind,
            win: null,
            winApp: null,
            thumbKind: null,
        };

        // Hover: magnification is driven by pill-level pointer tracking (see
        // _magFrame); here only tooltip + 300ms hover window preview.
        btn.connect('notify::hover', () => {
            if (btn.hover) {
                this._hoveredEntryKey = entry.key;
                if (!entry.animatingOut && !(this._drag.active || this._externalDrag) && isActorAlive(btn)) {
                    if (!this._pickerOpen)
                        this._showTooltip(entry);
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
                    if (entry.kind !== 'stack')
                        this._closeStack(true);
                    onLeftClick(entry);
                }
                return Clutter.EVENT_STOP;
            }
            if (b === Clutter.BUTTON_MIDDLE && entry.app) {
                this._cancelHoverPreviewTimer();
                this._hideTooltip();
                this._closeWindowPicker(true);
                this._launchBounce(entry.iconStage);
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
                this._closeStack(true);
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

    /**
     * macOS-authentic Dock launch bounce: animates `iconStage.translation_y` directly
     * (no Clutter.Clone size freeze or opacity-0 glitch; composes cleanly with live
     * hover magnification and lifts the badge together with the icon).
     * Two smooth gravity-parabola hops (~22px -> 0 -> ~12px -> 0, 740ms).
     */
    private _launchBounce(targetActor: any): void {
        if (!this._config.current.dockAnimateOpening || !animationsEnabled() || !isActorAlive(targetActor) || !targetActor.mapped)
            return;
        this._cleanupBounce(targetActor);

        const iconSize = this._metrics().s;
        const hop1H = Math.max(18, Math.min(28, Math.round(iconSize * 0.44)));
        const hop2H = Math.round(hop1H * 0.52);
        const hop1Ms = 420;
        const totalMs = 740;

        const timeline = new Clutter.Timeline({ actor: targetActor, duration: totalMs });
        const handle: BounceHandle = {
            timeline,
            destroyId: 0,
            sourceDestroyed: false,
        };
        const finish = () => this._cleanupBounce(targetActor);
        handle.destroyId = targetActor.connect('destroy', () => {
            handle.sourceDestroyed = true;
            finish();
        });
        this._activeBounces.set(targetActor, handle);

        timeline.connect('new-frame', (_t: any, elapsed: number) => {
            if (handle.sourceDestroyed || !isActorAlive(targetActor))
                return;
            let lift: number;
            if (elapsed < hop1Ms) {
                const u = elapsed / hop1Ms;
                lift = hop1H * 4 * u * (1 - u);
            } else {
                const u = Math.min(1, (elapsed - hop1Ms) / (totalMs - hop1Ms));
                lift = hop2H * 4 * u * (1 - u);
            }
            targetActor.translation_y = -lift;
            targetActor.queue_redraw();
        });
        timeline.connect('stopped', finish);
        timeline.start();
    }

    private _cleanupBounce(targetActor: any): void {
        const handle = this._activeBounces.get(targetActor);
        if (!handle) return;
        this._activeBounces.delete(targetActor);
        try {
            if (handle.destroyId && !handle.sourceDestroyed && isActorAlive(targetActor))
                targetActor.disconnect(handle.destroyId);
        } catch { /* ignore */ }
        try { handle.timeline.stop(); } catch { /* ignore */ }
        if (!handle.sourceDestroyed && isActorAlive(targetActor)) {
            targetActor.translation_y = 0;
            targetActor.queue_redraw();
        }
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
                // macOS-authentic center-origin scale-in (matching 60fps capture: no bottom slide).
                btn.set_pivot_point(0.5, 0.5);
                btn.set({ scale_x: 0.2, scale_y: 0.2, translation_y: 0, opacity: 0 });
                btn.ease({
                    scale_x: 1.0,
                    scale_y: 1.0,
                    translation_y: 0,
                    opacity: 255,
                    duration: 240,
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
        // Kick one frame so the before-paint FLIP handler runs; local
        // Dock damage suffices (stage fallback only if unmapped).
        this._queueDockRedraw(true);
    }

    private _animateItemRemove(entry: DockEntry): void {
        if (entry.animatingOut) return;
        entry.animatingOut = true;
        this._entries.delete(entry.key);
        this._appButtons.delete(entry.key);
        this._cleanupBounce(entry.iconStage);

        if (!animationsEnabled() || !isActorAlive(entry.btn) || !entry.btn.mapped || Main.overview.animationInProgress) {
            if (isActorAlive(entry.btn)) entry.btn.destroy();
            return;
        }
        const btn = entry.btn;
        const [stageX, stageY] = btn.get_transformed_position();
        const [width, height] = btn.get_transformed_size();
        const parent = btn.get_parent?.();
        if (!Number.isFinite(stageX) || !Number.isFinite(stageY) || width <= 0 || height <= 0 || !parent) {
            if (isActorAlive(btn)) btn.destroy();
            return;
        }

        // Detach from _itemsBox BEFORE set_child_at_index runs in _reconcileItemsInner;
        // leaving it inside _itemsBox shoved the closing icon to the rightmost slot (past Trash)!
        btn.reactive = false;
        btn.remove_all_transitions();
        try {
            parent.remove_child(btn);
            btn.set_position(Math.round(stageX), Math.round(stageY));
            btn.set_size(Math.round(width), Math.round(height));
            Main.uiGroup.add_child(btn);
        } catch {
            if (isActorAlive(btn)) btn.destroy();
            return;
        }
        this._removingActors.add(btn);
        btn.set_pivot_point(0.5, 0.5);
        btn.ease({
            scale_x: 0.15,
            scale_y: 0.15,
            translation_y: 0,
            opacity: 0,
            duration: 150,
            mode: Clutter.AnimationMode.EASE_IN_CUBIC,
        });
        const tid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 160, () => {
            this._removeTimers.delete(tid);
            this._removingActors.delete(btn);
            if (isActorAlive(btn)) btn.destroy();
            return GLib.SOURCE_REMOVE;
        });
        this._removeTimers.add(tid);
    }

    /** Public hook invoked by `AppIconsManager` or config updates. */
    public _rebuildItems(): void {
        this._closeStack(true);
        this._stopMagLoop();
        this._magPointerX = null;
        this._tooltipEntry = null;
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
            this._cleanupBounce(entry.iconStage);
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
        if (!isActorAlive(this._itemsBox) || this._reconciling) return;
        this._reconciling = true;
        try {
            this._reconcileItemsInner(animate);
        } finally {
            this._reconciling = false;
        }
    }

    private _reconcileItemsInner(animate: boolean): void {

        const m = this._metrics();
        const doAnim = animate && this._initialized && animationsEnabled();
        const beforeX = doAnim ? this._captureBeforeX() : new Map<string, number>();
        const newBtns: any[] = [];

        const favs = AppFavorites.getAppFavorites().getFavorites() as any[];
        const pinnedIds = new Set<string>();
        for (const a of favs) pinnedIds.add(a.get_id());

        const running = Shell.AppSystem.get_default().get_running() as any[];
        const extra = running.filter(a => !pinnedIds.has(a.get_id()) && getNormalAppWindows(a).length > 0);

        // Right section (macOS order): separator, minimized-window slots,
        // Downloads stack, Trash. Slots only when the setting is on;
        // otherwise minimized windows stay grouped under their app icon.
        const minimizedWins = this._config.current.dockMinimizeToSlot
            ? this._collectMinimizedWindows()
            : [];
        const desiredKeys = new Set<string>(['__apps__', '__trash__']);
        if (this._config.current.dockDownloadsStack)
            desiredKeys.add('__stack__');
        for (const a of favs) desiredKeys.add(a.get_id());
        for (const a of extra) desiredKeys.add(a.get_id());
        for (const w of minimizedWins) desiredKeys.add(this._slotKey(w));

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
                'apps',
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
            if (!isActorAlive(this._sepRunning))
                this._sepRunning = this._createDockSeparator(m.sepH, m.pillH);
            this._sepRunning.visible = true;
            orderedActors.push(this._sepRunning);
            for (const app of extra)
                orderedActors.push(ensureAppEntry(app, false).btn);
        } else if (isActorAlive(this._sepRunning)) {
            this._sepRunning.visible = false;
        }

        // Right section divider -> Freestanding macOS 27 Frosted Trash (no squircle mask)
        if (!isActorAlive(this._sepTrash))
            this._sepTrash = this._createDockSeparator(m.sepH, m.pillH);
        orderedActors.push(this._sepTrash);

        for (const win of minimizedWins) {
            const before = newBtns.length;
            const slot = this._ensureMinimizedSlot(win, doAnim, newBtns);
            if (slot) {
                orderedActors.push(slot.btn);
                if (newBtns.length > before)
                    structureChanged = true;
            }
        }

        if (this._config.current.dockDownloadsStack) {
            let stackEntry = this._entries.get('__stack__');
            if (!stackEntry) {
                stackEntry = this._createEntry(
                    '__stack__',
                    'Downloads',
                    this._buildStackIconActor(),
                    null,
                    false,
                    false,
                    () => this._toggleStack(),
                    (ent) => this._openStackContextMenu(ent.btn),
                    'stack',
                );
                this._entries.set('__stack__', stackEntry);
                this._itemsBox.add_child(stackEntry.btn);
                this._installFileDropDelegate(stackEntry, uris => this._moveUrisToDownloads(uris));
                structureChanged = true;
            }
            orderedActors.push(stackEntry.btn);
        }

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
                'trash',
            );
            this._installFileDropDelegate(trashEntry, uris => this._trashUris(uris));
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
        if (this._magPointerX !== null)
            this._startMagLoop();
        if (doAnim && (structureChanged || newBtns.length > 0))
            this._scheduleFlipAndAppear(beforeX, newBtns);
    }

    private _createDockSeparator(sepH: number, pillH: number): any {
        const handle = new St.Bin({
            style_class: 'xde-dock-separator-handle',
            width: 15,
            height: pillH,
            reactive: true,
            track_hover: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Widget({
                style_class: 'xde-dock-separator',
                height: sepH,
                y_align: Clutter.ActorAlign.CENTER,
            }),
        });
        try {
            handle.set_cursor_type?.(Clutter.CursorType.NS_RESIZE);
        } catch { /* ignore */ }
        handle.connect('button-press-event', (_a: any, ev: any) => {
            const btn = ev.get_button();
            if (btn === Clutter.BUTTON_SECONDARY) {
                const [ex, ey] = ev.get_coords();
                this._cancelHoverPreviewTimer();
                this._hideTooltip();
                this._closeWindowPicker(true);
                this._closeStack(true);
                this._openDockSettingsMenu(ex, ey);
                return Clutter.EVENT_STOP;
            }
            if (btn === Clutter.BUTTON_PRIMARY) {
                const [, ey] = ev.get_coords();
                this._startDockResize(ey);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        trackActor(handle);
        this._itemsBox.add_child(handle);
        return handle;
    }

    private _startDockResize(startY: number): void {
        this._stopDockResize(false);
        this._resizingDock = true;
        this._resizeStartY = startY;
        this._resizeStartSize = Math.max(24, Math.min(96, this._config.current.dockIconSize || 48));
        this._resizeLiveSize = this._resizeStartSize;
        this._resetMagnification(true);
        this._cancelHoverPreviewTimer();
        this._hideTooltip();
        this._closeWindowPicker(true);
        this._closeStack(true);
        this._ctxMenu?.close(true);
        this._resizeCaptureId = global.stage.connect('captured-event', (_s: any, ev: any) => {
            const t = ev.type();
            if (t === Clutter.EventType.MOTION) {
                const [, cy] = ev.get_coords();
                const next = Math.max(24, Math.min(96, Math.round(this._resizeStartSize + (this._resizeStartY - cy) * 0.55)));
                if (next !== this._resizeLiveSize) {
                    this._resizeLiveSize = next;
                    this._rebuildItems();
                    this._pillEffect?.set_corner_radius?.(this._metrics().radius);
                }
                return Clutter.EVENT_STOP;
            }
            if (t === Clutter.EventType.BUTTON_RELEASE) {
                this._stopDockResize(true);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    private _stopDockResize(commit: boolean): void {
        if (this._resizeCaptureId) {
            try { global.stage.disconnect(this._resizeCaptureId); } catch { /* ignore */ }
            this._resizeCaptureId = 0;
        }
        const finalSize = this._resizeLiveSize;
        this._resizingDock = false;
        this._resizeLiveSize = null;
        if (commit && finalSize !== null && finalSize !== this._config.current.dockIconSize) {
            this._config.setDockIconSize(finalSize);
        } else if (finalSize !== null) {
            this._rebuildItems();
        }
    }

    private _setDotState(entry: DockEntry, running: boolean, animate: boolean): void {
        if (!isActorAlive(entry.dot)) return;
        const showDot = running && this._config.current.dockShowIndicators;
        entry.dot.visible = showDot;
        const changed = entry.wasRunning !== running;
        entry.wasRunning = running;
        if (running) {
            entry.dot.add_style_class_name('running');
            if (showDot && changed && animate && animationsEnabled()) {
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
        this._closeStack(true);
        const app = entry.app;
        if (!app) return;
        const wins = getNormalAppWindows(app);

        // 0 windows: direct launch + DockBounce spring bounce
        if (wins.length === 0) {
            this._closeWindowPicker(true);
            this._ctxMenu?.close(true);
            this._launchBounce(entry.iconStage);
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

    // ---- Minimized-window slots (macOS right section) ----

    private _slotKey(win: any): string {
        return `__min__:${win.get_stable_sequence?.() ?? 0}`;
    }

    private _slotEntryForWindow(win: any): DockEntry | null {
        for (const entry of this._entries.values()) {
            if (entry.kind === 'minimized' && entry.win === win && !entry.animatingOut)
                return entry;
        }
        return null;
    }

    /**
     * All minimized normal windows, in minimize order (first minimized
     * leftmost, newest next to the stack — macOS appends slots rightward).
     */
    private _collectMinimizedWindows(): any[] {
        const wins: any[] = [];
        for (const actor of global.get_window_actors()) {
            const win = actor?.meta_window;
            if (!win || !win.minimized || win.is_skip_taskbar?.())
                continue;
            const wt = win.get_window_type?.();
            if (wt !== Meta.WindowType.NORMAL && wt !== Meta.WindowType.DIALOG &&
                wt !== Meta.WindowType.MODAL_DIALOG)
                continue;
            wins.push(win);
            if (!this._minimizedOrder.has(win))
                this._minimizedOrder.set(win, ++this._minimizedSeq);
        }
        for (const win of [...this._minimizedOrder.keys()]) {
            if (!wins.includes(win))
                this._minimizedOrder.delete(win);
        }
        wins.sort((a, b) => (this._minimizedOrder.get(a) ?? 0) - (this._minimizedOrder.get(b) ?? 0));
        return wins;
    }

    private _ensureMinimizedSlot(win: any, doAnim: boolean, newBtns: any[]): DockEntry | null {
        const key = this._slotKey(win);
        const existing = this._entries.get(key);
        if (existing) {
            existing.label = (win.get_title?.() || existing.label || 'Window').trim();
            // The pre-minimize snapshot may land after the slot was created
            // (signal order); swap the live clone for it once available.
            if (existing.thumbKind !== 'snapshot' && this._getMinimizedSnapshot(win))
                this._refreshSlotThumbnail(existing);
            return existing;
        }
        const m = this._metrics();
        const iconActor = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            width: m.s,
            height: m.s,
            clip_to_allocation: false,
        });
        trackActor(iconActor);
        const entry = this._createEntry(
            key,
            (win.get_title?.() || 'Window').trim(),
            iconActor,
            null,
            false,
            false,
            () => {
                this._closeWindowPicker(true);
                activateWindowAcrossWorkspaces(win);
            },
            (ent) => this._openMinimizedSlotMenu(ent),
            'minimized',
        );
        entry.win = win;
        try {
            entry.winApp = Shell.WindowTracker.get_default()?.get_window_app?.(win) ?? null;
        } catch { entry.winApp = null; }
        this._refreshSlotThumbnail(entry);
        this._entries.set(key, entry);
        this._itemsBox.add_child(entry.btn);
        if (doAnim) {
            entry.btn.opacity = 0;
            newBtns.push(entry.btn);
        }
        return entry;
    }

    /**
     * Slot thumbnail: downsampled pre-minimize snapshot when available
     * (cheap, static), else a live Clutter.Clone of the window actor,
     * else the app icon. The clone lives only while the slot does —
     * entry removal destroys it with the button. App-icon badge at the
     * bottom-right corner, as on macOS.
     */
    private _refreshSlotThumbnail(entry: DockEntry): void {
        const win = entry.win;
        const host = entry.iconActor;
        if (!win || !isActorAlive(host))
            return;
        host.destroy_all_children();
        const m = this._metrics();
        const fitW = m.s - 2;
        const fitH = m.s - 4;
        let thumb: any = null;
        const snap = this._getMinimizedSnapshot(win);
        if (snap?.content && snap.width > 1 && snap.height > 1) {
            const sc = Math.min(fitW / snap.width, fitH / snap.height);
            thumb = new Clutter.Actor({
                content: snap.content,
                width: Math.max(16, Math.round(snap.width * sc)),
                height: Math.max(12, Math.round(snap.height * sc)),
                reactive: false,
            });
            entry.thumbKind = 'snapshot';
        } else {
            const winActor = win.get_compositor_private?.();
            if (isActorAlive(winActor) && winActor.width > 1 && winActor.height > 1) {
                const sc = Math.min(fitW / winActor.width, fitH / winActor.height);
                thumb = new Clutter.Clone({
                    source: winActor,
                    width: Math.max(16, Math.round(winActor.width * sc)),
                    height: Math.max(12, Math.round(winActor.height * sc)),
                    reactive: false,
                });
                entry.thumbKind = 'clone';
            }
        }
        if (thumb) {
            const frame = new St.Bin({
                width: thumb.width,
                height: thumb.height,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                clip_to_allocation: true,
                style: 'border: 1px solid rgba(255,255,255,0.38); border-radius: 4px;',
            });
            frame.set_child(thumb);
            host.add_child(frame);
        } else if (entry.winApp) {
            const icon = entry.winApp.create_icon_texture(m.s - 6);
            icon.x_align = Clutter.ActorAlign.CENTER;
            icon.y_align = Clutter.ActorAlign.CENTER;
            host.add_child(icon);
            entry.thumbKind = 'icon';
        }
        if (entry.winApp && entry.thumbKind !== 'icon') {
            const badgeSize = Math.max(14, Math.round(m.s * 0.38));
            const badge = entry.winApp.create_icon_texture(badgeSize);
            badge.x_align = Clutter.ActorAlign.CENTER;
            badge.y_align = Clutter.ActorAlign.CENTER;
            badge.translation_x = m.s / 2 - badgeSize / 2 - 1;
            badge.translation_y = m.s / 2 - badgeSize / 2 - 1;
            host.add_child(badge);
        }
    }

    private _openMinimizedSlotMenu(entry: DockEntry): void {
        if (!this._ctxMenu || !entry.win || !isActorAlive(entry.btn)) return;
        const win = entry.win;
        const [bx, by] = entry.btn.get_transformed_position();
        const [bw] = entry.btn.get_transformed_size();
        this._ctxMenu.openAt(bx + bw * 0.5, by, [
            {
                type: 'item',
                label: 'Show',
                onActivate: () => activateWindowAcrossWorkspaces(win),
            },
            { type: 'separator' },
            {
                type: 'item',
                label: 'Close Window',
                destructive: true,
                disabled: !win.can_close?.(),
                onActivate: () => { try { win.delete(global.get_current_time()); } catch { /* ignore */ } },
            },
        ], 'above-anchor', () => { this._resumeMagnification(); this._scheduleIntellihideCheck(220); });
    }

    // ---- Downloads stack: data ----

    private _watchDownloads(): void {
        const path = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD)
            ?? GLib.build_filenamev([GLib.get_home_dir(), 'Downloads']);
        this._downloadsDir = Gio.File.new_for_path(path);
        try {
            this._stackMonitor = this._downloadsDir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._stackMonitorId = this._stackMonitor.connect('changed', () => {
                if (this._stackReloadTimerId)
                    GLib.source_remove(this._stackReloadTimerId);
                this._stackReloadTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
                    this._stackReloadTimerId = 0;
                    this._loadDownloads();
                    return GLib.SOURCE_REMOVE;
                });
            });
        } catch {
            this._stackMonitor = null;
        }
        this._loadDownloads();
    }

    private _loadDownloads(): void {
        if (!this._downloadsDir || this._destroyed)
            return;
        const gen = ++this._stackLoadGen;
        const attrs = 'standard::name,standard::display-name,standard::type,standard::icon,' +
            'standard::is-hidden,standard::size,standard::content-type,' +
            'time::modified,time::created,thumbnail::path';
        const attrU64 = (fi: any, name: string): number => {
            try { return Number(fi.get_attribute_uint64(name) ?? 0); } catch { return 0; }
        };
        try {
            this._downloadsDir.enumerate_children_async(
                attrs, Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT_IDLE, null,
                (dir: any, res: any) => {
                    let en: any;
                    try { en = dir.enumerate_children_finish(res); } catch {
                        if (gen === this._stackLoadGen) {
                            this._stackFiles = [];
                            this._stackLoaded = true;
                            this._refreshStackIcon();
                        }
                        return;
                    }
                    const collected: StackFile[] = [];
                    const readBatch = () => {
                        en.next_files_async(64, GLib.PRIORITY_DEFAULT_IDLE, null, (e2: any, r2: any) => {
                            let list: any[];
                            try { list = e2.next_files_finish(r2) ?? []; } catch { list = []; }
                            for (const fi of list) {
                                if (collected.length >= 1000)
                                    break;
                                const name: string = fi.get_name();
                                if (fi.get_is_hidden?.() || name.startsWith('.'))
                                    continue;
                                const child = dir.get_child(name);
                                collected.push({
                                    name,
                                    displayName: fi.get_display_name() || name,
                                    isDir: fi.get_file_type() === Gio.FileType.DIRECTORY,
                                    mtime: attrU64(fi, 'time::modified'),
                                    ctime: attrU64(fi, 'time::created'),
                                    size: Number(fi.get_size?.() ?? 0),
                                    kind: String(fi.get_content_type?.() ?? ''),
                                    uri: child.get_uri(),
                                    path: child.get_path() ?? '',
                                    gicon: fi.get_icon(),
                                    thumbPath: String(fi.get_attribute_byte_string?.('thumbnail::path') ?? ''),
                                });
                            }
                            if (list.length > 0 && collected.length < 1000) {
                                readBatch();
                                return;
                            }
                            try { e2.close_async(GLib.PRIORITY_DEFAULT_IDLE, null, null); } catch { /* ignore */ }
                            if (this._destroyed || gen !== this._stackLoadGen)
                                return;
                            this._stackFiles = collected;
                            this._stackLoaded = true;
                            this._refreshStackIcon();
                            if (this._stackOpen)
                                this._populateStackPopup();
                        });
                    };
                    readBatch();
                },
            );
        } catch { /* downloads dir missing */ }
    }

    private _sortedStackFiles(): StackFile[] {
        return sortStackFiles(this._stackFiles, this._config.current.dockStackSort);
    }

    private _fileIconActor(file: StackFile, size: number): any {
        const icon = new St.Icon({
            gicon: file.gicon ?? new Gio.ThemedIcon({ name: 'text-x-generic' }),
            icon_size: size,
            width: size,
            height: size,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        if (file.thumbPath && !file.isDir) {
            const thumbFile = Gio.File.new_for_path(file.thumbPath);
            const px = size * St.ThemeContext.get_for_stage(global.stage).scale_factor;
            thumbFile.read_async(GLib.PRIORITY_LOW, null, (f: any, result: any) => {
                try {
                    const stream = f.read_finish(result);
                    GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(stream, px, px, true, null,
                        (_src: any, res: any) => {
                            try {
                                const pixbuf = GdkPixbuf.Pixbuf.new_from_stream_finish(res);
                                if (!this._destroyed && isActorAlive(icon))
                                    icon.gicon = pixbuf;
                            } catch { /* keep the file icon */ }
                            finally { stream.close_async(GLib.PRIORITY_LOW, null, null); }
                        });
                } catch { /* thumbnail vanished */ }
            });
        }
        return icon;
    }

    /** Stack Dock icon: front file over two rotated peeking files (macOS),
     *  or a plain folder when Display as = Folder / the folder is empty. */
    private _buildStackIconActor(): any {
        const m = this._metrics();
        const host = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            width: m.s,
            height: m.s,
            clip_to_allocation: false,
        });
        trackActor(host);
        this._populateStackIcon(host);
        return host;
    }

    private _populateStackIcon(host: any): void {
        if (!isActorAlive(host))
            return;
        host.destroy_all_children();
        const m = this._metrics();
        const preview = this._config.current.dockStackDisplay === 'stack'
            ? stackPreviewFiles(this._stackFiles, this._config.current.dockStackSort)
            : [];
        if (preview.length === 0) {
            const folder = new St.Icon({
                gicon: new Gio.ThemedIcon({ name: 'folder-download' }),
                icon_size: m.s,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            host.add_child(folder);
            return;
        }
        // Back to front: third file peeks right, second peeks left.
        const layers = [
            { file: preview[2], size: Math.round(m.s * 0.80), rot: 11, tx: 5, ty: -3 },
            { file: preview[1], size: Math.round(m.s * 0.80), rot: -11, tx: -5, ty: -3 },
            { file: preview[0], size: Math.round(m.s * 0.92), rot: preview.length > 1 ? -2 : 0, tx: 0, ty: 2 },
        ];
        for (const layer of layers) {
            if (!layer.file)
                continue;
            const icon = this._fileIconActor(layer.file, layer.size);
            icon.set_pivot_point(0.5, 0.5);
            icon.rotation_angle_z = layer.rot;
            icon.translation_x = layer.tx;
            icon.translation_y = layer.ty;
            host.add_child(icon);
        }
    }

    private _refreshStackIcon(): void {
        const entry = this._entries.get('__stack__');
        if (entry && !entry.animatingOut)
            this._populateStackIcon(entry.iconActor);
    }

    // ---- Downloads stack: popup (fan / grid / list) ----

    private _buildStackPopup(): void {
        this._stackPopup = new St.Widget({
            name: 'xde-dock-stack-popup',
            layout_manager: new Clutter.FixedLayout(),
            reactive: false,
            clip_to_allocation: false,
            visible: false,
        });
        trackActor(this._stackPopup);
        // Glass card behind grid/list; fan floats bare over the desktop.
        this._stackPopupBg = new St.Widget({
            name: 'xde-dock-stack-card',
            style_class: 'xde-dock-window-picker',
            reactive: false,
            visible: false,
        });
        trackActor(this._stackPopupBg);
        this._stackPopup.add_child(this._stackPopupBg);
        Main.uiGroup.add_child(this._stackPopup);
        this._stackPopupEffect = this._glass.attach(this._stackPopupBg, {
            tier: MaterialTier.FrostedLiquidGlass,
            cornerRadius: 23,
            interactivePointer: false,
        });
    }

    private _toggleStack(): void {
        if (this._stackOpen)
            this._closeStack(false);
        else
            this._openStack();
    }

    private _openStack(): void {
        const entry = this._entries.get('__stack__');
        if (!entry || !isActorAlive(entry.btn) || !isActorAlive(this._stackPopup))
            return;
        this._closeWindowPicker(true);
        this._ctxMenu?.close(true);
        this._hideTooltip();
        this._cancelHoverPreviewTimer();
        this._stackOpen = true;
        cancelActorMotion(this._stackPopup);
        this._stackPopup.opacity = 255;
        this._stackPopup.visible = true;
        Main.uiGroup.set_child_above_sibling(this._stackPopup, null);
        this._populateStackPopup(true);
        this._installStackCapture();
        // Freeze magnification at the current size so the fan anchor and
        // the card do not drift while open (same rule as the picker).
        this._stopMagLoop();
    }

    private _closeStack(immediate = false): void {
        this._removeStackCapture();
        if (!this._stackOpen)
            return;
        this._stackOpen = false;
        this._resumeMagnification();
        this._scheduleIntellihideCheck(220);
        if (!isActorAlive(this._stackPopup))
            return;
        if (immediate || !animationsEnabled()) {
            cancelActorMotion(this._stackPopup);
            this._stackPopup.visible = false;
            this._stackPopup.opacity = 255;
            return;
        }
        const popup = this._stackPopup;
        popup.remove_all_transitions();
        popup.ease({
            opacity: 0,
            duration: 150,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (!this._stackOpen && isActorAlive(popup)) {
                    popup.visible = false;
                    popup.opacity = 255;
                }
            },
        });
    }

    private _installStackCapture(): void {
        this._removeStackCapture();
        try {
            this._stackCaptureId = global.stage.connect('captured-event', (_s: any, ev: any) => {
                if (!this._stackOpen)
                    return Clutter.EVENT_PROPAGATE;
                const type = ev.type();
                if (type === Clutter.EventType.KEY_PRESS &&
                    ev.get_key_symbol() === Clutter.KEY_Escape) {
                    this._closeStack(false);
                    return Clutter.EVENT_STOP;
                }
                if (type === Clutter.EventType.BUTTON_PRESS) {
                    const [ex, ey] = ev.get_coords();
                    // Clicks on popup items and on the Dock itself are
                    // handled by those actors (stack icon toggles, other
                    // icons close via their own handlers). The popup actor
                    // spans the monitor, so test its visible children
                    // (fan items / card), not the popup itself.
                    const targets: any[] = [this._pill];
                    if (isActorAlive(this._stackPopup))
                        targets.push(...this._stackPopup.get_children());
                    for (const actor of targets) {
                        if (!isActorAlive(actor) || !actor.visible)
                            continue;
                        const [ax, ay] = actor.get_transformed_position();
                        const [aw, ah] = actor.get_transformed_size();
                        if (ex >= ax && ex <= ax + aw && ey >= ay && ey <= ay + ah)
                            return Clutter.EVENT_PROPAGATE;
                    }
                    this._closeStack(false);
                }
                return Clutter.EVENT_PROPAGATE;
            });
        } catch {
            this._stackCaptureId = 0;
        }
    }

    private _removeStackCapture(): void {
        if (this._stackCaptureId) {
            try { global.stage.disconnect(this._stackCaptureId); } catch { /* ignore */ }
            this._stackCaptureId = 0;
        }
    }

    /** Stage anchor: centre-top of the stack icon / pill. */
    private _stackAnchor(): { x: number; y: number } | null {
        const entry = this._entries.get('__stack__');
        if (!entry || !isActorAlive(entry.btn))
            return null;
        const [bx, by] = entry.btn.get_transformed_position();
        const [bw] = entry.btn.get_transformed_size();
        return { x: bx + bw * 0.5, y: by };
    }

    private _populateStackPopup(animateIn = false): void {
        if (!isActorAlive(this._stackPopup) || !this._stackOpen)
            return;
        const mon = Main.layoutManager.primaryMonitor;
        const anchor = this._stackAnchor();
        if (!mon || !anchor)
            return;
        // Keep the glass bg, drop previous content actors.
        for (const child of [...this._stackPopup.get_children()]) {
            if (child !== this._stackPopupBg)
                child.destroy();
        }
        this._stackPopup.set_position(mon.x, mon.y);
        this._stackPopup.set_size(mon.width, mon.height);
        this._stackPopup.opacity = 255;

        const files = this._sortedStackFiles();
        const view = resolveStackView(this._config.current.dockStackView, files.length);
        if (view === 'fan' && files.length > 0)
            this._populateStackFan(files, anchor, mon, animateIn);
        else
            this._populateStackCard(files, view === 'list' ? 'list' : 'grid', anchor, mon, animateIn);
        try { this._stackPopupEffect?.invalidate_cache?.(); } catch { /* ignore */ }
    }

    private _populateStackFan(files: StackFile[], anchor: { x: number; y: number }, mon: any, animateIn: boolean): void {
        this._stackPopupBg.visible = false;
        const shown = files.slice(0, FAN_MAX_ITEMS);
        const maxRise = Math.max(160, anchor.y - mon.y - 56);
        const layout = fanLayout(shown.length, anchor.x - mon.x, anchor.y - mon.y + 28, { maxRise });
        const iconSize = 56;
        shown.forEach((file, i) => {
            const item = new St.BoxLayout({
                reactive: true,
                track_hover: true,
                style: 'spacing: 8px;',
            });
            const label = new St.Label({
                text: file.displayName,
                y_align: Clutter.ActorAlign.CENTER,
                style: 'background-color: rgba(28,28,32,0.74); color: #ffffff;' +
                    'border-radius: 9px; padding: 3px 9px; font-size: 12.5px;',
            });
            label.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
            const iconBin = new St.Bin({
                width: iconSize,
                height: iconSize,
                clip_to_allocation: false,
            });
            const icon = this._fileIconActor(file, iconSize);
            icon.set_pivot_point(0.5, 0.5);
            icon.rotation_angle_z = layout[i].rotation;
            iconBin.set_child(icon);
            item.add_child(label);
            item.add_child(iconBin);
            const [, labelW] = label.get_preferred_width(-1);
            const itemW = Math.min(260, Math.ceil(labelW)) + 8 + iconSize;
            label.width = Math.min(260, Math.ceil(labelW));
            item.set_size(itemW, iconSize);
            item.set_position(
                Math.max(8, Math.round(layout[i].x - iconSize / 2 - (itemW - iconSize))),
                Math.max(36, Math.round(layout[i].y - iconSize / 2)),
            );
            this._wireStackItem(item, file, icon);
            this._stackPopup.add_child(item);
            if (animateIn && animationsEnabled()) {
                item.set_pivot_point(1.0, 1.0);
                item.opacity = 0;
                item.scale_x = 0.3;
                item.scale_y = 0.3;
                item.translation_x = (anchor.x - mon.x) - (layout[i].x);
                item.translation_y = (anchor.y - mon.y) - layout[i].y;
                item.ease({
                    opacity: 255,
                    scale_x: 1.0,
                    scale_y: 1.0,
                    translation_x: 0,
                    translation_y: 0,
                    duration: 300,
                    delay: i * 18,
                    mode: settle,
                });
            }
        });
        if (files.length > shown.length) {
            const more = new St.Button({
                label: `Open Downloads (${files.length} items)`,
                reactive: true,
                style: 'background-color: rgba(28,28,32,0.74); color: #ffffff;' +
                    'border-radius: 10px; padding: 5px 12px; font-size: 12.5px;',
            });
            const top = layout[layout.length - 1];
            more.set_position(Math.round(top.x - 190), Math.round(top.y - 66));
            more.connect('clicked', () => {
                this._closeStack(true);
                this._openDownloadsFolder();
            });
            this._stackPopup.add_child(more);
        }
    }

    private _populateStackCard(
        files: StackFile[], view: 'grid' | 'list',
        anchor: { x: number; y: number }, mon: any, animateIn: boolean,
    ): void {
        const card = new St.BoxLayout({
            vertical: true,
            reactive: true,
            style: 'padding: 10px 12px 12px 12px; spacing: 6px;',
        });
        const header = new St.BoxLayout({ style_class: 'xde-picker-header', x_expand: true });
        header.add_child(new St.Label({
            text: 'Downloads',
            style_class: 'xde-picker-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        header.add_child(new St.Label({
            text: `${files.length}`,
            style_class: 'xde-picker-count',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const openBtn = new St.Button({
            style_class: 'xde-picker-new-btn',
            reactive: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: 'Open Downloads in Files',
        });
        openBtn.set_child(new St.Icon({ icon_name: 'folder-open-symbolic', icon_size: 13 }));
        openBtn.connect('clicked', () => {
            this._closeStack(true);
            this._openDownloadsFolder();
        });
        header.add_child(openBtn);
        card.add_child(header);
        card.add_child(new St.Widget({ style_class: 'xde-pop-sep' }));

        if (files.length === 0) {
            card.add_child(new St.Label({
                text: this._stackLoaded ? 'Downloads is empty' : 'Loading…',
                style: 'font-size: 13px; padding: 18px 24px;',
                x_align: Clutter.ActorAlign.CENTER,
            }));
        } else if (view === 'grid') {
            const grid = gridLayout(files.length, { cols: 4, tileW: 88, tileH: 100, gap: 6, pad: 2 });
            const gridBox = new St.Widget({
                layout_manager: new Clutter.FixedLayout(),
                width: grid.width,
                height: grid.height,
                clip_to_allocation: false,
            });
            files.forEach((file, i) => {
                const tile = new St.BoxLayout({
                    vertical: true,
                    reactive: true,
                    track_hover: true,
                    width: 88,
                    height: 100,
                    style: 'padding: 6px 4px 4px 4px; spacing: 4px; border-radius: 12px;',
                });
                const icon = this._fileIconActor(file, 52);
                tile.add_child(icon);
                const label = new St.Label({
                    text: file.displayName,
                    x_align: Clutter.ActorAlign.CENTER,
                    style: 'font-size: 11.5px;',
                });
                label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                label.clutter_text.line_wrap = true;
                label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
                label.clutter_text.x_align = Clutter.ActorAlign.CENTER;
                tile.add_child(label);
                tile.set_position(grid.positions[i].x, grid.positions[i].y);
                this._wireStackItem(tile, file, icon);
                gridBox.add_child(tile);
            });
            card.add_child(this._wrapStackScroll(gridBox, grid.height, 4 * 106));
        } else {
            const listBox = new St.BoxLayout({ vertical: true, style: 'spacing: 2px;' });
            const nowSec = Math.floor(Date.now() / 1000);
            for (const file of files) {
                const row = new St.BoxLayout({
                    reactive: true,
                    track_hover: true,
                    x_expand: true,
                    style: 'padding: 4px 8px; spacing: 10px; border-radius: 9px;',
                });
                const icon = this._fileIconActor(file, 28);
                row.add_child(icon);
                const label = new St.Label({
                    text: file.displayName,
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                    style: 'font-size: 13px;',
                });
                label.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
                row.add_child(label);
                row.add_child(new St.Label({
                    text: stackDateLabel(file.ctime || file.mtime, nowSec),
                    y_align: Clutter.ActorAlign.CENTER,
                    style: 'font-size: 11.5px; opacity: 0.65;',
                }));
                this._wireStackItem(row, file, icon);
                listBox.add_child(row);
            }
            card.add_child(this._wrapStackScroll(listBox, files.length * 38, 10 * 38));
        }

        this._stackPopup.add_child(card);
        const [, natW] = card.get_preferred_width(-1);
        const cardW = Math.max(280, Math.min(mon.width - 24, Math.ceil(natW)));
        card.width = cardW;
        const [, natH] = card.get_preferred_height(cardW);
        const cardH = Math.ceil(natH);
        const cx = Math.max(mon.x + 12, Math.min(mon.x + mon.width - cardW - 12,
            Math.round(anchor.x - cardW / 2)));
        const cy = Math.max(mon.y + 38, Math.round(anchor.y - cardH - 10));
        card.set_position(cx - mon.x, cy - mon.y);
        this._stackPopupBg.visible = true;
        this._stackPopupBg.set_position(cx - mon.x, cy - mon.y);
        this._stackPopupBg.set_size(cardW, cardH);
        if (animateIn && animationsEnabled()) {
            card.set_pivot_point(0.5, 1.0);
            card.opacity = 0;
            card.scale_x = 0.92;
            card.scale_y = 0.92;
            card.translation_y = 10;
            card.ease({
                opacity: 255, scale_x: 1.0, scale_y: 1.0, translation_y: 0,
                duration: 240, mode: settle,
            });
            this._stackPopupBg.opacity = 0;
            this._stackPopupBg.ease({ opacity: 255, duration: 200, mode: settle });
        }
    }

    private _wrapStackScroll(content: any, contentH: number, maxH: number): any {
        if (contentH <= maxH)
            return content;
        const scroller = new St.ScrollView({
            style_class: 'xde-picker-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
        });
        scroller.style = `max-height: ${maxH}px;`;
        scroller.set_child(content);
        return scroller;
    }

    private _wireStackItem(item: any, file: StackFile, icon: any): void {
        item.connect('notify::hover', () => {
            if (item.hover) {
                if (!(item.style ?? '').includes('rgba(255,255,255,0.16)'))
                    item.set_style(`${item.style ?? ''} background-color: rgba(255,255,255,0.16);`);
                if (isActorAlive(icon)) {
                    icon.set_pivot_point(0.5, 0.5);
                    icon.ease({ scale_x: 1.12, scale_y: 1.12, duration: 140, mode: settle });
                }
            } else {
                item.set_style((item.style ?? '').replace(' background-color: rgba(255,255,255,0.16);', ''));
                if (isActorAlive(icon))
                    icon.ease({ scale_x: 1.0, scale_y: 1.0, duration: 140, mode: settle });
            }
        });
        item.connect('button-press-event', (_a: any, ev: any) => {
            const b = ev.get_button();
            if (b === Clutter.BUTTON_PRIMARY) {
                this._closeStack(true);
                this._openStackFile(file);
                return Clutter.EVENT_STOP;
            }
            if (b === Clutter.BUTTON_SECONDARY) {
                const [ex, ey] = ev.get_coords();
                this._openStackFileMenu(file, ex, ey);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    private _openStackFile(file: StackFile): void {
        try {
            Gio.AppInfo.launch_default_for_uri_async(file.uri, null, null, null);
        } catch { /* no handler */ }
    }

    private _openDownloadsFolder(): void {
        const path = this._downloadsDir?.get_path?.();
        if (path)
            spawnManagedGtkArgv(['nautilus', path]);
    }

    private _openStackFileMenu(file: StackFile, x: number, y: number): void {
        if (!this._ctxMenu) return;
        this._ctxMenu.openAt(x, y, [
            {
                type: 'item',
                label: 'Open',
                onActivate: () => {
                    this._closeStack(true);
                    this._openStackFile(file);
                },
            },
            {
                type: 'item',
                label: 'Show in Files',
                onActivate: () => {
                    this._closeStack(true);
                    if (file.path)
                        spawnManagedGtkArgv(['nautilus', '--select', file.path]);
                },
            },
            { type: 'separator' },
            {
                type: 'item',
                label: 'Move to Trash',
                destructive: true,
                onActivate: () => this._trashUris([file.uri]),
            },
        ], 'cursor', () => { this._resumeMagnification(); });
    }

    private _openStackContextMenu(btn: any): void {
        if (!this._ctxMenu || !isActorAlive(btn)) return;
        const [bx, by] = btn.get_transformed_position();
        const [bw] = btn.get_transformed_size();
        const cfg = this._config.current;
        const radio = (
            options: [string, string][], current: string, apply: (v: string) => void,
        ): GlassMenuEntry[] => options.map(([value, label]) => ({
            type: 'item' as const,
            label,
            radio: true,
            checked: value === current,
            onActivate: () => apply(value),
        }));
        this._ctxMenu.openAt(bx + bw * 0.5, by, [
            {
                type: 'item',
                label: 'Open "Downloads"',
                onActivate: () => this._openDownloadsFolder(),
            },
            { type: 'separator' },
            {
                type: 'submenu',
                label: 'Sort By',
                children: radio(
                    [['date-added', 'Date Added'], ['date-modified', 'Date Modified'],
                     ['date-created', 'Date Created'], ['name', 'Name'], ['kind', 'Kind']],
                    cfg.dockStackSort,
                    v => this._config.setDockStackSort(v as typeof cfg.dockStackSort),
                ),
            },
            {
                type: 'submenu',
                label: 'Display as',
                children: radio(
                    [['stack', 'Stack'], ['folder', 'Folder']],
                    cfg.dockStackDisplay,
                    v => this._config.setDockStackDisplay(v as typeof cfg.dockStackDisplay),
                ),
            },
            {
                type: 'submenu',
                label: 'View Content as',
                children: radio(
                    [['automatic', 'Automatic'], ['fan', 'Fan'], ['grid', 'Grid'], ['list', 'List']],
                    cfg.dockStackView,
                    v => this._config.setDockStackView(v as typeof cfg.dockStackView),
                ),
            },
            { type: 'separator' },
            {
                type: 'item',
                label: 'Remove from Dock',
                onActivate: () => this._config.setDockDownloadsStack(false),
            },
        ], 'above-anchor', () => { this._resumeMagnification(); this._scheduleIntellihideCheck(220); });
    }

    // ---- File drops onto Trash / stack (internal Shell drag sources) ----
    // External client drags (Nautilus -> Dock) never reach Shell actors on
    // Wayland — Mutter owns wl_data_device and the Dock is not a drop
    // target — so this covers drag sources inside the Shell that carry
    // file URIs, matching what GNOME's own dash can accept.

    private _extractDropUris(source: any): string[] {
        const uris: string[] = [];
        const push = (v: any) => {
            if (typeof v === 'string' && v.includes('://') && !uris.includes(v))
                uris.push(v);
        };
        if (!source || source.app || source.metaWindow)
            return uris;
        push(source.uri);
        if (Array.isArray(source.uris))
            source.uris.forEach(push);
        for (const f of [source.file, source._file, source.gfile]) {
            try { push(f?.get_uri?.()); } catch { /* ignore */ }
        }
        return uris;
    }

    private _installFileDropDelegate(entry: DockEntry, onFiles: (uris: string[]) => void): void {
        const highlight = (on: boolean) => {
            if (!isActorAlive(entry.btn))
                return;
            entry.btn.set_style(on
                ? 'background-color: rgba(255,255,255,0.22); border-radius: 14px;'
                : '');
        };
        (entry.btn as any)._delegate = {
            handleDragOver: (source: any) => {
                if (this._extractDropUris(source).length === 0)
                    return (DND as any).DragMotionResult.NO_DROP;
                highlight(true);
                if (this._dropHighlightTimerId)
                    GLib.source_remove(this._dropHighlightTimerId);
                this._dropHighlightTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
                    this._dropHighlightTimerId = 0;
                    highlight(false);
                    return GLib.SOURCE_REMOVE;
                });
                return (DND as any).DragMotionResult.MOVE_DROP;
            },
            acceptDrop: (source: any) => {
                const uris = this._extractDropUris(source);
                highlight(false);
                if (uris.length === 0)
                    return false;
                onFiles(uris);
                return true;
            },
        };
    }

    private _trashUris(uris: string[]): void {
        for (const uri of uris) {
            try {
                Gio.File.new_for_uri(uri).trash_async(
                    GLib.PRIORITY_DEFAULT, null,
                    (_f: any, res: any) => {
                        try { _f.trash_finish(res); } catch { /* already gone */ }
                        this._syncTrashIconAsync();
                    },
                );
            } catch { /* ignore */ }
        }
    }

    private _moveUrisToDownloads(uris: string[]): void {
        if (!this._downloadsDir)
            return;
        for (const uri of uris) {
            try {
                const src = Gio.File.new_for_uri(uri);
                const name = src.get_basename();
                if (!name)
                    continue;
                const dst = this._downloadsDir.get_child(name);
                if (dst.get_uri() === uri)
                    continue;
                src.move_async(dst, Gio.FileCopyFlags.NONE, GLib.PRIORITY_DEFAULT, null, null,
                    (_f: any, res: any) => {
                        try { _f.move_finish(res); } catch { /* name clash etc. */ }
                    });
            } catch { /* ignore */ }
        }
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

        this._ctxMenu.openAt(bx + bw * 0.5, by, entries, 'above-anchor', () => { this._resumeMagnification(); this._scheduleIntellihideCheck(220); });
    }

    private _openAppsButtonMenu(btn: any): void {
        if (!this._ctxMenu || !isActorAlive(btn)) return;
        const [bx, by] = btn.get_transformed_position();
        const [bw] = btn.get_transformed_size();
        this._ctxMenu.openAt(bx + bw * 0.5, by, [
            { type: 'item', label: 'Open Applications', onActivate: () => this._openAppsPopup() },
            { type: 'separator' },
            { type: 'item', label: 'Mission Control', onActivate: () => Main.overview?.toggle?.() },
        ], 'above-anchor', () => { this._resumeMagnification(); this._scheduleIntellihideCheck(220); });
    }

    private _openDockSettingsMenu(x: number, y: number): void {
        if (!this._ctxMenu) return;
        const c = this._config.current;
        const hidingOn = Boolean(c.dockIntellihide);
        this._ctxMenu.openAt(x, y - 6, [
            {
                type: 'item',
                label: hidingOn ? 'Turn Hiding Off' : 'Turn Hiding On',
                checked: hidingOn,
                onActivate: () => this._config.setDockIntellihide(!hidingOn),
            },
            {
                type: 'item',
                label: 'Magnification',
                checked: Boolean(c.dockMagnification),
                onActivate: () => this._config.setDockMagnification(!c.dockMagnification),
            },
            {
                type: 'item',
                label: 'Animate Opening Applications',
                checked: Boolean(c.dockAnimateOpening),
                onActivate: () => this._config.setDockAnimateOpening(!c.dockAnimateOpening),
            },
            {
                type: 'item',
                label: 'Show Indicators for Open Apps',
                checked: Boolean(c.dockShowIndicators),
                onActivate: () => this._config.setDockShowIndicators(!c.dockShowIndicators),
            },
            {
                type: 'item',
                label: 'Minimize Windows into App Icon',
                checked: !c.dockMinimizeToSlot,
                onActivate: () => this._config.setDockMinimizeToSlot(!c.dockMinimizeToSlot),
            },
            {
                type: 'item',
                label: 'Show Downloads Stack',
                checked: Boolean(c.dockDownloadsStack),
                onActivate: () => this._config.setDockDownloadsStack(!c.dockDownloadsStack),
            },
            {
                type: 'item',
                label: 'Show Icon Labels',
                checked: Boolean(c.dockShowTooltips),
                onActivate: () => this._config.setDockShowTooltips(!c.dockShowTooltips),
            },
            { type: 'separator' },
            {
                type: 'item',
                label: 'Dock Settings…',
                onActivate: () => {
                    if (this._onOpenDockSettings) this._onOpenDockSettings();
                    else spawnManagedGtkApp('gnome-control-center');
                },
            },
        ], 'above-anchor', () => { this._resumeMagnification(); this._scheduleIntellihideCheck(220); });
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
                onActivate: () => this._confirmEmptyTrash(btn),
            },
        ];
        this._ctxMenu.openAt(bx + bw * 0.5, by, entries, 'above-anchor', () => { this._resumeMagnification(); this._scheduleIntellihideCheck(220); });
    }

    /** macOS asks before permanently deleting; second menu is the prompt. */
    private _confirmEmptyTrash(btn: any): void {
        if (!this._ctxMenu || !isActorAlive(btn)) return;
        const [bx, by] = btn.get_transformed_position();
        const [bw] = btn.get_transformed_size();
        const n = this._trashItemCount;
        this._ctxMenu.openAt(bx + bw * 0.5, by, [
            { type: 'header', label: `Permanently delete ${n} item${n === 1 ? '' : 's'}?` },
            {
                type: 'item',
                label: 'Empty Trash',
                destructive: true,
                onActivate: () => this._emptyTrashAsync(),
            },
            { type: 'item', label: 'Cancel', onActivate: () => {} },
        ], 'above-anchor', () => { this._resumeMagnification(); this._scheduleIntellihideCheck(220); });
    }

    private _showTooltip(entry: DockEntry): void {
        if (!this._config.current.dockShowTooltips || this._resizingDock)
            return;
        const btn = entry.btn;
        if (!isActorAlive(this._tooltipBin) || !isActorAlive(this._tooltipLabel) || !isActorAlive(btn)) return;
        this._tooltipEntry = entry;
        // The previous tooltip's explicit width otherwise becomes the next
        // label's preferred width (e.g. a short app followed by Trash).
        this._tooltipBin.set_size(-1, -1);
        this._tooltipLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._tooltipLabel.clutter_text.line_wrap = true;
        this._tooltipLabel.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        this._tooltipLabel.text = entry.label;
        const [, natW] = this._tooltipBin.get_preferred_width(-1);
        const tw = Math.min((Main.layoutManager.primaryMonitor?.width ?? 1440) - 16,
            Math.max(36, Math.ceil(natW) + 2));
        const [, natH] = this._tooltipBin.get_preferred_height(tw);
        const th = Math.max(24, Math.ceil(natH));
        this._tooltipBin.set_size(tw, th);
        this._tooltipBin.visible = true;
        this._tooltipBin.opacity = 255;
        this._positionTooltip();
        try { Main.uiGroup.set_child_above_sibling(this._tooltipBin, null); } catch { /* ignore */ }
    }

    /**
     * Centres the tooltip on the (possibly magnified) icon and floats it just
     * above the icon's current top edge; called every magnification frame so
     * it rides the growing/shrinking icon instead of staying at rest geometry.
     */
    private _positionTooltip(): void {
        const entry = this._tooltipEntry;
        if (!entry || !isActorAlive(this._tooltipBin) || !this._tooltipBin.visible)
            return;
        if (!isActorAlive(entry.btn) || !isActorAlive(entry.iconStage))
            return;
        const tw = this._tooltipBin.width;
        const th = this._tooltipBin.height;
        const [bx] = entry.btn.get_transformed_position();
        const [bw] = entry.btn.get_transformed_size();
        const [, iconTop] = entry.iconStage.get_transformed_position();
        const mon = Main.layoutManager?.primaryMonitor;
        let tx = Math.round(bx + (bw - tw) * 0.5);
        if (mon)
            tx = Math.max(mon.x + 8, Math.min(mon.x + mon.width - tw - 8, tx));
        this._tooltipBin.set_position(tx, Math.round(iconTop - th - 10));
    }

    private _hideTooltip(): void {
        this._tooltipEntry = null;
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
        const magnifying = this._magActive();
        if (!magnifying)
            this._hideTooltip();
        this._container.set_position(x, y);
        this._container.set_size(dockW, m.pillH);
        if (this._popupFrames.length) this.syncPopupOverlap(this._popupFrames);
        if (isActorAlive(this._pillBg)) {
            this._pillBg.set_size(dockW, m.pillH);
            this._pillEffect?.set_corner_radius?.(m.radius);
        }
        if (magnifying)
            this._positionTooltip();

        // The bottom-edge barrier tracks the rest width; recreating it on
        // every magnification frame would churn Meta.Barrier for nothing.
        if (!magnifying) {
            const bx1 = Math.max(mon.x, x - 48);
            const bx2 = Math.min(mon.x + mon.width, x + dockW + 48);
            if (Math.abs(bx1 - this._lastBarrierX1) > 4 || Math.abs(bx2 - this._lastBarrierX2) > 4) {
                this._setupBottomBarrier(bx1, bx2);
            }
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
        // Full-width bottom edge (macOS reveals the Dock from anywhere
        // along its edge), inset a few px so corner gestures stay free.
        const x1 = customX1 !== undefined ? customX1 : Math.round(mon.x + 4);
        const x2 = customX2 !== undefined ? customX2 : Math.round(mon.x + mon.width - 4);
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
            this._stackOpen ||
            (this._drag.active || this._externalDrag)
        ) {
            return false;
        }
        const mon = Main.layoutManager?.primaryMonitor;
        const fw = global.display?.focus_window;
        // macOS: full screen hides the Dock only on its own display. The
        // Dock lives on the primary monitor, so a full-screen window on a
        // secondary monitor must not hide it.
        const inFullscreen = Boolean(mon?.inFullscreen ||
            (fw && !fw.minimized && fw.is_fullscreen?.() &&
                fw.get_monitor?.() === Main.layoutManager?.primaryIndex));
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
            this._resetMagnification(true);
            this._cancelHoverPreviewTimer();
            this._hideTooltip();
            this._closeWindowPicker(true);
            this._closeStack(true);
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
     * Rest-geometry prediction of a slot's icon bounds. A slot created
     * synchronously during minimize has no allocation yet, but the genie
     * lamp needs its target in the same frame; the strip is centred, so
     * the slot centre follows from the rest widths of everything before it.
     */
    private _predictedSlotBounds(entry: DockEntry): IconBounds | null {
        const mon = Main.layoutManager?.primaryMonitor;
        if (!mon || !isActorAlive(this._itemsBox))
            return null;
        const m = this._metrics();
        const entryByBtn = new Map<any, DockEntry>();
        for (const e of this._entries.values())
            entryByBtn.set(e.btn, e);
        let total = 0;
        let before = 0;
        let seen = false;
        for (const child of this._itemsBox.get_children()) {
            if (!child.visible)
                continue;
            const e = entryByBtn.get(child);
            const w = e && !e.animatingOut
                ? m.slotW
                : (child.width || 0) + (child.margin_left || 0) + (child.margin_right || 0);
            if (child === entry.btn)
                seen = true;
            else if (!seen)
                before += w;
            total += w;
        }
        if (!seen || total <= 0)
            return null;
        const centreX = mon.x + mon.width / 2 - total / 2 + before + m.slotW / 2;
        const pillTop = mon.y + mon.height - m.pillH - 5;
        return {
            x: centreX - m.s / 2,
            y: pillTop + m.pillH / 2 - m.s / 2,
            width: m.s,
            height: m.s,
        };
    }

    /**
     * Returns the exact stage coordinates of the visible icon (`entry.iconWrap`)
     * for `metaWindow`: its minimized slot when slots are enabled (the genie
     * lamp retracts into / erupts out of the slot, as on macOS), otherwise
     * the owning app icon.
     */
    public getIconBoundsForWindow(metaWindow: any, tracker?: any): IconBounds | null {
        if (this._config.current.dockMinimizeToSlot) {
            let slot = this._slotEntryForWindow(metaWindow);
            if (!slot && metaWindow?.minimized && !this._reconciling && !this._forcingSlot) {
                // Lamp is resolving its target before the slot exists
                // (signal order is not guaranteed): create it now.
                this._forcingSlot = true;
                try {
                    this._reconcileItems(true);
                } finally {
                    this._forcingSlot = false;
                }
                slot = this._slotEntryForWindow(metaWindow);
            }
            if (slot && isActorAlive(slot.iconWrap) && slot.iconWrap.mapped &&
                slot.iconWrap.has_allocation?.()) {
                const [x, y] = slot.iconWrap.get_transformed_position();
                const [width, height] = slot.iconWrap.get_transformed_size();
                const predicted = this._predictedSlotBounds(slot);
                // Fresh slot: allocation is stale (pre-insertion layout).
                // Trust the prediction unless magnification legitimately
                // shifted the icon away from its rest position.
                if (predicted && !this._magActive() &&
                    Math.hypot(x + width / 2 - (predicted.x + predicted.width / 2),
                        y + height / 2 - (predicted.y + predicted.height / 2)) > 2)
                    return predicted;
                if (Number.isFinite(x) && Number.isFinite(y) && width > 0 && height > 0)
                    return { x, y, width, height };
                if (predicted)
                    return predicted;
            } else if (slot) {
                const predicted = this._predictedSlotBounds(slot);
                if (predicted)
                    return predicted;
            }
        }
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
        this._stopMagLoop();
        this._stopDockResize(false);
        this._magPointerX = null;
        this._tooltipEntry = null;
        this._drag.cancel();
        this._cancelHideTimer();
        this._cancelHoverPreviewTimer();
        this._cancelHoverCloseTimer();
        if (this._reconcileTimerId) {
            GLib.source_remove(this._reconcileTimerId);
            this._reconcileTimerId = 0;
        }
        this._closeStack(true);
        if (this._stackReloadTimerId) {
            GLib.source_remove(this._stackReloadTimerId);
            this._stackReloadTimerId = 0;
        }
        if (this._dropHighlightTimerId) {
            GLib.source_remove(this._dropHighlightTimerId);
            this._dropHighlightTimerId = 0;
        }
        if (this._stackMonitor) {
            if (this._stackMonitorId) this._stackMonitor.disconnect(this._stackMonitorId);
            this._stackMonitor.cancel();
            this._stackMonitor = null;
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
        for (const actor of this._removingActors) {
            if (isActorAlive(actor)) actor.destroy();
        }
        this._removingActors.clear();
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
        if (isActorAlive(this._stackPopupBg))
            this._glass.detach(this._stackPopupBg);
        if (isActorAlive(this._stackPopup))
            this._stackPopup.destroy();
        this._stackPopup = null;
        this._stackPopupBg = null;
        this._stackPopupEffect = null;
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
