import { settle, easeInOut } from "./timing.js";
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { isActorAlive, trackActor } from '../core/actorSafe.js';
import { animationsEnabled } from '../core/animationPolicy.js';
import { ConfigManager, MaterialTier } from '../core/config.js';
import { attachGel } from './gel.js';
import { GlassManager } from './glassManager.js';
import { XdeGlassContextMenu, GlassMenuEntry } from '../ui/glassMenu.js';
import {
    ArrangeKind,
    DEFAULT_TILE_GAP_PX,
    LayoutMemory,
    Rect,
    TileZone,
    WINDOW_ANIM_MS,
    WindowMode,
    clampRectToArea,
    detectDragZone,
    detectOptionDragZone,
    dragRestoreRect,
    greenLightAction,
    rectsEqual,
    trafficLightCenter,
    trafficLightHit,
    zoneRect,
} from './windowState.js';

export type { TileZone };

interface RadiusOverrideSink {
    setCornerRadiusOverride(win: any, radius: number | null): void;
}

const LONG_PRESS_MS = 450;
const HOVER_DWELL_MS = 650;
const DRAG_RESTORE_THRESHOLD_PX = 20;

/**
 * macOS 27 window behaviour: full screen, Fill/Zoom, Move & Resize tiling,
 * green traffic-light semantics, drag tiling and shortcuts.
 *
 * - Green light click = full screen in its own Space (dedicated workspace);
 *   Option+click = Fill toggle; hover/long-press opens the tiling panel
 *   (Move & Resize / Fill & Arrange / Full Screen, Option transforms it).
 * - Fill/Zoom fill the work area (menu bar + Dock excluded), keep rounded
 *   corners and title bar; Return to Previous Size restores exact geometry.
 * - Drag to left/right edge = half, corner = quarter, top = Fill, with a
 *   glass preview; Option-drag tiles from a wider region (macOS behaviour,
 *   not a bypass); dragging a tiled window away restores its normal size.
 * - Shortcuts: Ctrl+Super+F (⌃⌘F) full screen; Ctrl+Alt+arrows etc. stand
 *   in for Fn+Control chords (no Globe key on PC keyboards); Super+arrows
 *   kept as legacy. Esc exits only XDE-entered full screen.
 *
 * Green-light clicks are intercepted on the stage captured-event when the
 * compositor delivers them; a maximize-notification fallback converts a
 * GTK maximize-button click (pointer over the green light) into full
 * screen when interception is unavailable, so the semantics hold either
 * way. Long-press/hover panel needs the intercepted events.
 */
export class WindowTiling {
    private _glass: GlassManager;
    private _config: ConfigManager;
    private _polish: RadiusOverrideSink | null;
    private _preview: any = null;
    private _signals: Array<{ obj: any; id: number }> = [];
    private _layout = new LayoutMemory();
    private _panel: XdeGlassContextMenu;
    private _panelWin: any = null;
    private _panelOption = false;
    private _panelAnchor = { x: 0, y: 0 };

    /** Windows whose maximize we initiated (suppress green-click conversion). */
    private _intentionalMax = new WeakMap<any, number>();
    /** Last frame seen while a window was in normal mode (exact restore). */
    private _lastNormalFrame = new WeakMap<any, Rect>();
    private _tracked = new Map<any, number[]>();
    /** Split View pairs: win -> partner. */
    private _splitPartner = new Map<any, any>();
    private _suppressFrameTrack = new WeakSet<any>();

    private _dragWin: any = null;
    private _dragTimerId = 0;
    private _activeZone: TileZone | null = null;
    private _activeMonIdx = -1;
    private _dragStart: { x: number; y: number; frame: Rect; mode: WindowMode } | null = null;
    private _dragRestored = false;

    private _press: { win: any; x: number; y: number; option: boolean; longPressed: boolean } | null = null;
    private _longPressTimerId = 0;
    private _hoverTimerId = 0;
    private _hoverWin: any = null;
    private _lastMotionCheck = 0;
    private _radiusTimers = new Map<any, number>();
    private _greenOverlay: any = null;
    private _greenGlyph: any = null;
    private _overlayWin: any = null;
    private _unsubConfig: (() => void) | null = null;
    private _keybindings: string[] = [];

    constructor(glass: GlassManager, config: ConfigManager, polish: RadiusOverrideSink | null = null) {
        this._glass = glass;
        this._config = config;
        this._polish = polish;
        this._panel = new XdeGlassContextMenu(glass, 'xde-green-light-panel');
        this._buildPreview();
        this._buildGreenOverlay();
        this._unsubConfig = config.onChange(() => this._syncGreenOverlay());
        this._bindDisplayEvents();
        this._bindStageEvents();
        this._registerKeybindings();
        for (const actor of global.get_window_actors?.() ?? []) {
            if (actor?.meta_window)
                this._trackWindow(actor.meta_window);
        }
    }

    // ------------------------------------------------------------------ util

    private _gap(): number {
        return this._config.current.tileMargins ? DEFAULT_TILE_GAP_PX : 0;
    }

    private _isNormal(win: any): boolean {
        return Boolean(win) && win.get_window_type?.() === Meta.WindowType.NORMAL;
    }

    private _frame(win: any): Rect | null {
        const f = win?.get_frame_rect?.();
        if (!f || f.width <= 0 || f.height <= 0) return null;
        return { x: f.x, y: f.y, width: f.width, height: f.height };
    }

    private _workArea(monIdx: number): Rect | null {
        try {
            const ws = global.workspace_manager?.get_active_workspace?.();
            const wa = ws?.get_work_area_for_monitor?.(monIdx);
            if (wa && wa.width > 100 && wa.height > 100)
                return { x: wa.x, y: wa.y, width: wa.width, height: wa.height };
        } catch { /* fallback */ }
        const mon = Main.layoutManager.monitors?.[monIdx] ?? Main.layoutManager.primaryMonitor;
        if (!mon) return null;
        const panelH = Math.max(28, Main.panel?.height || 28);
        return { x: mon.x, y: mon.y + panelH, width: mon.width, height: Math.max(100, mon.height - panelH) };
    }

    private _monitorRect(monIdx: number): Rect | null {
        const mon = Main.layoutManager.monitors?.[monIdx];
        return mon ? { x: mon.x, y: mon.y, width: mon.width, height: mon.height } : null;
    }

    private _monitorOf(win: any): number {
        return win?.get_monitor?.() ?? Main.layoutManager.primaryIndex ?? 0;
    }

    public modeOf(win: any): WindowMode {
        if (win?.is_fullscreen?.()) return 'fullscreen';
        return this._layout.peek(win)?.mode ?? 'normal';
    }

    private _bind(obj: any, sig: string, fn: (...args: any[]) => any): void {
        if (!obj?.connect) return;
        this._signals.push({ obj, id: obj.connect(sig, fn) });
    }

    // ------------------------------------------------------------- animation

    /**
     * FLIP animation for geometry changes Mutter does not animate itself
     * (tile/center/restore/arrange/split): resize instantly, then ease the
     * actor transform from the old frame mapping back to identity.
     */
    private _flipAnimate(win: any, from: Rect, to: Rect, durationMs: number): void {
        if (!animationsEnabled() || rectsEqual(from, to, 2))
            return;
        const actor = win?.get_compositor_private?.();
        if (!isActorAlive(actor) || to.width <= 0 || to.height <= 0)
            return;
        try {
            actor.remove_all_transitions();
            actor.set_pivot_point(0, 0);
            actor.scale_x = from.width / to.width;
            actor.scale_y = from.height / to.height;
            actor.translation_x = from.x - to.x;
            actor.translation_y = from.y - to.y;
            actor.ease({
                scale_x: 1,
                scale_y: 1,
                translation_x: 0,
                translation_y: 0,
                duration: durationMs,
                mode: settle,
                onStopped: () => {
                    if (isActorAlive(actor)) {
                        actor.scale_x = 1;
                        actor.scale_y = 1;
                        actor.translation_x = 0;
                        actor.translation_y = 0;
                    }
                },
            });
        } catch { /* transform is best-effort */ }
    }

    /** Tween the corner radius (full-screen morph 14 <-> 0). */
    private _tweenRadius(win: any, from: number, to: number, durationMs: number): void {
        if (!this._polish)
            return;
        const existing = this._radiusTimers.get(win);
        if (existing) GLib.source_remove(existing);
        if (!animationsEnabled() || durationMs <= 0) {
            this._polish.setCornerRadiusOverride(win, null);
            return;
        }
        this._polish.setCornerRadiusOverride(win, from);
        const start = GLib.get_monotonic_time();
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            const t = Math.min(1, (GLib.get_monotonic_time() - start) / 1000 / durationMs);
            const r = from + (to - from) * easeInOut(t);
            this._polish?.setCornerRadiusOverride(win, r);
            if (t >= 1) {
                this._radiusTimers.delete(win);
                // Hand back to the state-driven radius (0 in FS, config else).
                this._polish?.setCornerRadiusOverride(win, null);
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
        this._radiusTimers.set(win, id);
    }

    private _moveResize(win: any, rect: Rect, durationMs: number): void {
        const from = this._frame(win);
        this._suppressFrameTrack.add(win);
        try {
            if (win.maximized_horizontally || win.maximized_vertically) {
                this._intentionalMax.set(win, Date.now());
                win.unmaximize();
            }
            win.move_resize_frame(true, Math.round(rect.x), Math.round(rect.y),
                Math.round(rect.width), Math.round(rect.height));
        } catch { /* ignore */ }
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._suppressFrameTrack.delete(win);
            return GLib.SOURCE_REMOVE;
        });
        if (from)
            this._flipAnimate(win, from, rect, durationMs);
    }

    // -------------------------------------------------------- core operations

    public tileWindow(win: any, zone: TileZone, monIdx?: number): boolean {
        if (!this._isNormal(win) || !win.allows_resize?.())
            return false;
        if (win.is_fullscreen?.())
            this.exitFullscreen(win);
        if (zone === 'fill')
            return this.fillWindow(win, monIdx);
        if (zone === 'center')
            return this.centerWindow(win, monIdx);
        const mon = monIdx ?? this._monitorOf(win);
        const wa = this._workArea(mon);
        const frame = this._frame(win);
        if (!wa || !frame) return false;
        const rect = zoneRect(wa, zone, this._gap(), frame);
        this._layout.enterArranged(win, 'tiled', zone, frame);
        this._moveResize(win, rect, WINDOW_ANIM_MS.tile);
        return true;
    }

    /** Fill = Zoom in XDE: occupy the work area, keep corners/title bar. */
    public fillWindow(win: any, monIdx?: number): boolean {
        if (!this._isNormal(win) || !win.allows_resize?.())
            return false;
        if (win.is_fullscreen?.())
            this.exitFullscreen(win);
        const frame = this._frame(win);
        if (!frame) return false;
        if (monIdx !== undefined && monIdx !== this._monitorOf(win)) {
            const wa = this._workArea(monIdx);
            if (wa)
                this._moveResize(win, clampRectToArea(frame, wa), 0);
        }
        this._layout.enterArranged(win, 'filled', 'fill', frame);
        this._intentionalMax.set(win, Date.now());
        try { win.maximize(); } catch { return false; }
        return true;
    }

    public zoomToggle(win: any): boolean {
        if (!this._isNormal(win))
            return false;
        if (win.is_fullscreen?.())
            return this.exitFullscreen(win);
        const mode = this.modeOf(win);
        if (mode === 'filled' || (win.maximized_horizontally && win.maximized_vertically))
            return this.restoreWindow(win);
        return this.fillWindow(win);
    }

    public centerWindow(win: any, monIdx?: number): boolean {
        if (!this._isNormal(win) || !win.allows_resize?.())
            return false;
        if (win.is_fullscreen?.())
            this.exitFullscreen(win);
        const wa = this._workArea(monIdx ?? this._monitorOf(win));
        const frame = this._frame(win);
        if (!wa || !frame) return false;
        // Centring a filled/tiled window uses its normal size (macOS Center
        // keeps the current size; from Fill that would be the whole screen).
        const layout = this._layout.peek(win);
        const size = layout?.mode !== 'normal' && layout?.normalRect
            ? layout.normalRect : frame;
        const rect = zoneRect(wa, 'center', this._gap(), size);
        this._layout.enterArranged(win, 'centered', 'center', frame);
        this._moveResize(win, rect, WINDOW_ANIM_MS.tile);
        return true;
    }

    /** Return to Previous Size: exact pre-arrangement geometry. */
    public restoreWindow(win: any): boolean {
        if (!this._isNormal(win))
            return false;
        if (win.is_fullscreen?.() || this._layout.peek(win)?.mode === 'split')
            return this.exitFullscreen(win);
        const layout = this._layout.peek(win);
        const normal = layout?.normalRect ?? this._lastNormalFrame.get(win) ?? null;
        const frame = this._frame(win);
        this._layout.restoreNormal(win);
        if (win.maximized_horizontally || win.maximized_vertically) {
            this._intentionalMax.set(win, Date.now());
            try { win.unmaximize(); } catch { /* ignore */ }
        }
        if (normal) {
            const wa = this._workArea(this._monitorOf(win));
            const target = wa ? clampRectToArea(normal, wa) : normal;
            // unmaximize already lands on Mutter's remembered geometry;
            // enforce ours so tile->fill->restore is exact too.
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 30, () => {
                const now = this._frame(win);
                if (now && !rectsEqual(now, target, 2))
                    this._moveResize(win, target, WINDOW_ANIM_MS.restore);
                else if (frame)
                    this._flipAnimate(win, frame, target, WINDOW_ANIM_MS.restore);
                return GLib.SOURCE_REMOVE;
            });
            return true;
        }
        return Boolean(frame);
    }

    private _otherWindows(win: any): any[] {
        const ws = win.get_workspace?.();
        let list: any[] = [];
        try {
            list = global.display?.get_tab_list?.(Meta.TabList.NORMAL_ALL, ws) ?? [];
        } catch { list = []; }
        if (!list.length) {
            list = (global.get_window_actors?.() ?? [])
                .map((a: any) => a?.meta_window)
                .filter(Boolean)
                .reverse();
        }
        return list.filter((w: any) =>
            w !== win && this._isNormal(w) && !w.minimized &&
            w.allows_resize?.() && !w.is_fullscreen?.() &&
            w.get_workspace?.() === ws);
    }

    /** Fill & Arrange: multi-window layouts with the most recent windows. */
    public arrange(win: any, kind: ArrangeKind): boolean {
        if (!this._isNormal(win) || !win.allows_resize?.())
            return false;
        const mon0 = this._monitorOf(win);
        const others = this._otherWindows(win)
            .filter((w: any) => this._monitorOf(w) === mon0);
        const plan: Array<{ w: any; zone: TileZone }> = [];
        switch (kind) {
            case 'left-right':
                plan.push({ w: win, zone: 'left' });
                if (others[0]) plan.push({ w: others[0], zone: 'right' });
                break;
            case 'right-left':
                plan.push({ w: win, zone: 'right' });
                if (others[0]) plan.push({ w: others[0], zone: 'left' });
                break;
            case 'top-bottom':
                plan.push({ w: win, zone: 'top' });
                if (others[0]) plan.push({ w: others[0], zone: 'bottom' });
                break;
            case 'bottom-top':
                plan.push({ w: win, zone: 'bottom' });
                if (others[0]) plan.push({ w: others[0], zone: 'top' });
                break;
            case 'left-quarters':
                plan.push({ w: win, zone: 'left' });
                if (others[0]) plan.push({ w: others[0], zone: 'top-right' });
                if (others[1]) plan.push({ w: others[1], zone: 'bottom-right' });
                break;
            case 'right-quarters':
                plan.push({ w: win, zone: 'right' });
                if (others[0]) plan.push({ w: others[0], zone: 'top-left' });
                if (others[1]) plan.push({ w: others[1], zone: 'bottom-left' });
                break;
            case 'quarters': {
                const zones: TileZone[] = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];
                plan.push({ w: win, zone: zones[0] });
                others.slice(0, 3).forEach((w: any, i: number) =>
                    plan.push({ w, zone: zones[i + 1] }));
                break;
            }
        }
        const mon = this._monitorOf(win);
        let ok = false;
        for (const { w, zone } of plan)
            ok = this.tileWindow(w, zone, mon) || ok;
        try { win.activate(global.get_current_time()); } catch { /* ignore */ }
        return ok;
    }

    // ------------------------------------------------------------ full screen

    public toggleFullscreen(win: any): boolean {
        if (!this._isNormal(win))
            return false;
        return win.is_fullscreen?.() || this._layout.peek(win)?.mode === 'split'
            ? this.exitFullscreen(win)
            : this.enterFullscreen(win, true);
    }

    /**
     * Enter full screen as its own Space: move the window to a fresh
     * dedicated workspace (when enabled and workspaces are dynamic), then
     * make_fullscreen on its own monitor. Other monitors keep their own
     * workspace content; the menu bar/Dock hide only on the full-screen
     * monitor (topBar/dock check the primary monitor's inFullscreen).
     */
    public enterFullscreen(win: any, viaXde = true): boolean {
        if (!this._isNormal(win) || win.is_fullscreen?.())
            return false;
        const frame = this._frame(win);
        if (!frame) return false;
        const layout = this._layout.enterFullscreen(win, frame, viaXde);
        const radius = this._config.current.windowCornerRadius;
        this._tweenRadius(win, radius, 0, WINDOW_ANIM_MS.fullscreen);

        if (this._config.current.fullscreenOwnWorkspace)
            this._moveToFullscreenSpace(win, layout);
        try {
            win.make_fullscreen();
        } catch {
            return false;
        }
        try { win.activate(global.get_current_time()); } catch { /* ignore */ }
        return true;
    }

    private _moveToFullscreenSpace(win: any, layout: ReturnType<LayoutMemory['get']>): void {
        try {
            const mgr = global.workspace_manager;
            if (!mgr?.append_new_workspace)
                return;
            const home = win.get_workspace?.();
            const homeIdx = home ? mgr.get_workspace_index?.(home) ?? -1 : -1;
            const time = global.get_current_time();
            const space = mgr.append_new_workspace(false, time);
            if (!space || space === home)
                return;
            layout.homeWorkspace = homeIdx;
            layout.fullscreenWorkspace = mgr.get_workspace_index?.(space) ?? null;
            win.change_workspace(space);
            space.activate_with_focus(win, time);
        } catch { /* static workspaces: stay on the current one */ }
    }

    public exitFullscreen(win: any): boolean {
        if (!this._isNormal(win))
            return false;
        const layout = this._layout.peek(win);
        const partner = this._splitPartner.get(win);
        if (layout?.mode === 'split' || partner)
            return this._exitSplit(win);
        if (!win.is_fullscreen?.())
            return false;
        const homeIdx = layout?.homeWorkspace ?? null;
        const spaceIdx = layout?.fullscreenWorkspace ?? null;
        const back = this._layout.exitFullscreen(win);
        this._tweenRadius(win, 0, this._config.current.windowCornerRadius,
            WINDOW_ANIM_MS.unfullscreen);
        try { win.unmake_fullscreen(); } catch { /* ignore */ }
        this._returnFromFullscreenSpace(win, homeIdx, spaceIdx);
        // Restore the exact pre-full-screen arrangement, unless the user
        // already arranged the window elsewhere in the meantime.
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
            if (this._layout.peek(win)?.mode !== back.mode)
                return GLib.SOURCE_REMOVE;
            if (back.mode === 'filled') {
                this._intentionalMax.set(win, Date.now());
                try { win.maximize(); } catch { /* ignore */ }
                const l = this._layout.get(win);
                l.mode = 'filled';
                l.zone = 'fill';
            } else if (back.mode === 'tiled' && back.zone) {
                this.tileWindow(win, back.zone);
            } else if (back.mode === 'centered') {
                this.centerWindow(win);
            } else if (back.rect) {
                const now = this._frame(win);
                if (now && !rectsEqual(now, back.rect, 2))
                    this._moveResize(win, back.rect, WINDOW_ANIM_MS.restore);
            }
            return GLib.SOURCE_REMOVE;
        });
        return true;
    }

    private _returnFromFullscreenSpace(win: any, homeIdx: number | null, spaceIdx: number | null): void {
        if (homeIdx === null || spaceIdx === null || homeIdx === spaceIdx)
            return;
        try {
            const mgr = global.workspace_manager;
            const home = mgr?.get_workspace_by_index?.(homeIdx);
            const space = mgr?.get_workspace_by_index?.(spaceIdx);
            if (!home)
                return;
            const time = global.get_current_time();
            win.change_workspace(home);
            home.activate_with_focus(win, time);
            // Remove the dedicated Space once empty (dynamic workspaces).
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
                try {
                    if (space && mgr.n_workspaces > 1 &&
                        (space.list_windows?.() ?? []).length === 0)
                        mgr.remove_workspace(space, global.get_current_time());
                } catch { /* ignore */ }
                return GLib.SOURCE_REMOVE;
            });
        } catch { /* ignore */ }
    }

    // -------------------------------------------------------------- split view

    /**
     * Split View approximation: the window takes one half of its monitor at
     * full height (square corners, no margin) in a dedicated Space, then a
     * picker lists other windows for the other half. Mutter cannot flag two
     * windows full-screen at once, so neither carries the fullscreen flag
     * and the menu bar stays visible — the main divergence from macOS.
     */
    public enterSplit(win: any, side: 'left' | 'right'): boolean {
        if (!this._isNormal(win) || !win.allows_resize?.())
            return false;
        // Join an existing full-screen window's Space if there is one.
        const fsPartner = (global.get_window_actors?.() ?? [])
            .map((a: any) => a?.meta_window)
            .find((w: any) => w && w !== win && w.is_fullscreen?.()) ?? null;
        const frame = this._frame(win);
        if (!frame) return false;
        const layout = this._layout.enterFullscreen(win, frame, true, true);
        if (this._config.current.fullscreenOwnWorkspace && !fsPartner)
            this._moveToFullscreenSpace(win, layout);
        if (win.is_fullscreen?.()) {
            try { win.unmake_fullscreen(); } catch { /* ignore */ }
        }
        const mon = this._monitorRect(this._monitorOf(win));
        if (!mon) return false;
        const half = Math.floor(mon.width / 2);
        const rect: Rect = side === 'left'
            ? { x: mon.x, y: mon.y, width: half, height: mon.height }
            : { x: mon.x + half, y: mon.y, width: mon.width - half, height: mon.height };
        this._polish?.setCornerRadiusOverride(win, 0);
        this._moveResize(win, rect, WINDOW_ANIM_MS.fullscreen);
        if (fsPartner) {
            this._placeSplitPartner(fsPartner, win, side === 'left' ? 'right' : 'left');
        } else {
            this._showSplitPicker(win, side);
        }
        return true;
    }

    private _placeSplitPartner(partner: any, win: any, side: 'left' | 'right'): void {
        const frame = this._frame(partner);
        if (!frame) return;
        const layout = this._layout.enterFullscreen(partner, frame, true, true);
        const homeWs = win.get_workspace?.();
        try {
            if (partner.get_workspace?.() !== homeWs)
                partner.change_workspace(homeWs);
        } catch { /* ignore */ }
        if (partner.is_fullscreen?.()) {
            try { partner.unmake_fullscreen(); } catch { /* ignore */ }
        }
        void layout;
        const mon = this._monitorRect(this._monitorOf(win));
        if (!mon) return;
        const half = Math.floor(mon.width / 2);
        const rect: Rect = side === 'left'
            ? { x: mon.x, y: mon.y, width: half, height: mon.height }
            : { x: mon.x + half, y: mon.y, width: mon.width - half, height: mon.height };
        this._polish?.setCornerRadiusOverride(partner, 0);
        this._moveResize(partner, rect, WINDOW_ANIM_MS.fullscreen);
        this._splitPartner.set(win, partner);
        this._splitPartner.set(partner, win);
    }

    private _showSplitPicker(win: any, side: 'left' | 'right'): void {
        const others = this._otherWindows(win).slice(0, 8);
        if (!others.length)
            return;
        const mon = this._monitorRect(this._monitorOf(win));
        if (!mon) return;
        const entries: GlassMenuEntry[] = [
            { type: 'header', label: side === 'left' ? 'Choose a window for the right side' : 'Choose a window for the left side' },
            ...others.map((w: any): GlassMenuEntry => ({
                type: 'item',
                label: String(w.get_title?.() ?? w.get_wm_class?.() ?? 'Window').slice(0, 48),
                onActivate: () => this._placeSplitPartner(w, win, side === 'left' ? 'right' : 'left'),
            })),
        ];
        this._panel.openAt(mon.x + mon.width / 2, mon.y + 64, entries, 'below-anchor');
    }

    private _exitSplit(win: any): boolean {
        const partner = this._splitPartner.get(win);
        const wins = partner ? [win, partner] : [win];
        const ownerHome = this._layout.peek(win)?.homeWorkspace ?? null;
        for (const w of wins) {
            this._splitPartner.delete(w);
            const layout = this._layout.peek(w);
            const homeIdx = layout?.homeWorkspace ?? ownerHome;
            const spaceIdx = layout?.fullscreenWorkspace ?? null;
            const back = this._layout.exitFullscreen(w);
            this._polish?.setCornerRadiusOverride(w, null);
            this._returnFromFullscreenSpace(w, homeIdx, spaceIdx);
            const target = back.rect ?? layout?.normalRect ?? null;
            if (back.mode === 'filled') {
                this._intentionalMax.set(w, Date.now());
                try { w.maximize(); } catch { /* ignore */ }
            } else if (target) {
                this._moveResize(w, target, WINDOW_ANIM_MS.unfullscreen);
            }
        }
        try { win.activate(global.get_current_time()); } catch { /* ignore */ }
        return true;
    }

    // --------------------------------------------------------- green light UI

    private _greenPanelEntries(win: any, option: boolean): GlassMenuEntry[] {
        const item = (label: string, fn: () => void, shortcut?: string): GlassMenuEntry =>
            ({ type: 'item', label, onActivate: fn, ...(shortcut ? { shortcut } : {}) });
        const mode = this.modeOf(win);
        if (win.is_fullscreen?.() || mode === 'split') {
            return [
                item('Exit Full Screen', () => this.exitFullscreen(win), '⌃⌘F'),
                { type: 'separator' },
                { type: 'header', label: 'Full Screen' },
                item('Left of Screen', () => this.enterSplit(win, 'left')),
                item('Right of Screen', () => this.enterSplit(win, 'right')),
            ];
        }
        const moveResize: GlassMenuEntry[] = option
            ? [
                item('Top Left', () => this.tileWindow(win, 'top-left')),
                item('Top Right', () => this.tileWindow(win, 'top-right')),
                item('Bottom Left', () => this.tileWindow(win, 'bottom-left')),
                item('Bottom Right', () => this.tileWindow(win, 'bottom-right')),
            ]
            : [
                item('Left', () => this.tileWindow(win, 'left')),
                item('Right', () => this.tileWindow(win, 'right')),
                item('Top', () => this.tileWindow(win, 'top')),
                item('Bottom', () => this.tileWindow(win, 'bottom')),
            ];
        return [
            { type: 'header', label: 'Move & Resize' },
            ...moveResize,
            { type: 'separator' },
            { type: 'header', label: 'Fill & Arrange' },
            option
                ? item('Center', () => this.centerWindow(win))
                : item('Fill', () => this.fillWindow(win)),
            option
                ? item('Right & Left', () => this.arrange(win, 'right-left'))
                : item('Left & Right', () => this.arrange(win, 'left-right')),
            option
                ? item('Right & Quarters', () => this.arrange(win, 'right-quarters'))
                : item('Left & Quarters', () => this.arrange(win, 'left-quarters')),
            item('Quarters', () => this.arrange(win, 'quarters')),
            { type: 'separator' },
            { type: 'header', label: 'Full Screen' },
            item('Entire Screen', () => this.enterFullscreen(win, true), '⌃⌘F'),
            item('Left of Screen', () => this.enterSplit(win, 'left')),
            item('Right of Screen', () => this.enterSplit(win, 'right')),
            ...(mode !== 'normal'
                ? [
                    { type: 'separator' } as GlassMenuEntry,
                    item('Return to Previous Size', () => this.restoreWindow(win)),
                ]
                : []),
        ];
    }

    public openGreenPanel(win: any, option = false): void {
        const frame = this._frame(win);
        if (!frame) return;
        const side = this._config.current.windowControlsSide;
        const c = trafficLightCenter(frame, 'zoom', side);
        this._panelWin = win;
        this._panelOption = option;
        this._panelAnchor = { x: c.x, y: c.y + 10 };
        try { win.activate(global.get_current_time()); } catch { /* ignore */ }
        this._panel.openAt(this._panelAnchor.x, this._panelAnchor.y,
            this._greenPanelEntries(win, option), 'below-anchor',
            () => { this._panelWin = null; });
    }

    private _refreshGreenPanel(option: boolean): void {
        if (!this._panel.isOpen || !this._panelWin || option === this._panelOption)
            return;
        this._panelOption = option;
        this._panel.updateEntries(this._greenPanelEntries(this._panelWin, option));
    }

    private _greenClick(win: any, option: boolean): void {
        if (this._panel.isOpen)
            this._panel.close(true);
        const action = greenLightAction({
            optionHeld: option,
            isFullscreen: Boolean(win.is_fullscreen?.()) ||
                this._layout.peek(win)?.mode === 'split',
            mode: this.modeOf(win),
            configuredAction: this._config.current.greenButtonAction,
        });
        if (action === 'enter-fullscreen')
            this.enterFullscreen(win, true);
        else if (action === 'exit-fullscreen')
            this.exitFullscreen(win);
        else if (action === 'fill-toggle') {
            // Option+click: Fill on, or restore previous size when filled.
            if (this.modeOf(win) === 'filled' ||
                (win.maximized_horizontally && win.maximized_vertically))
                this.restoreWindow(win);
            else
                this.fillWindow(win);
        } else {
            this.zoomToggle(win);
        }
    }

    /** Window-menu / View-menu entry point used by the top bar. */
    public handleMenuAction(win: any, action: string): void {
        if (!this._isNormal(win))
            return;
        switch (action) {
            case 'fullscreen': this.toggleFullscreen(win); break;
            case 'zoom': this.zoomToggle(win); break;
            case 'fill': this.fillWindow(win); break;
            case 'center': this.centerWindow(win); break;
            case 'restore': this.restoreWindow(win); break;
            case 'split-left': this.enterSplit(win, 'left'); break;
            case 'split-right': this.enterSplit(win, 'right'); break;
            default:
                if (action.startsWith('tile-'))
                    this.tileWindow(win, action.slice(5) as TileZone);
                else if (action.startsWith('arrange-'))
                    this.arrange(win, action.slice(8) as ArrangeKind);
        }
    }

    // ------------------------------------------------------------ tracking

    private _trackWindow(win: any): void {
        if (!this._isNormal(win) || this._tracked.has(win))
            return;
        const ids: number[] = [];
        const connect = (sig: string, fn: (...args: any[]) => void) => {
            try { ids.push(win.connect(sig, fn)); } catch { /* signal may not exist */ }
        };
        connect('unmanaged', () => this._onWindowGone(win));
        connect('notify::fullscreen', () => this._onFullscreenChanged(win));
        connect('notify::maximized-horizontally', () => this._onMaximizedChanged(win));
        connect('notify::maximized-vertically', () => this._onMaximizedChanged(win));
        const trackFrame = () => {
            if (global.display?.focus_window === win)
                this._syncGreenOverlay();
            if (this._suppressFrameTrack.has(win))
                return;
            const layout = this._layout.peek(win);
            if ((!layout || layout.mode === 'normal') &&
                !win.maximized_horizontally && !win.maximized_vertically &&
                !win.is_fullscreen?.()) {
                const f = this._frame(win);
                if (f && f.width > 60 && f.height > 60)
                    this._lastNormalFrame.set(win, f);
            }
        };
        connect('size-changed', trackFrame);
        connect('position-changed', trackFrame);
        this._tracked.set(win, ids);
        trackFrame();
    }

    private _onWindowGone(win: any): void {
        const layout = this._layout.peek(win);
        const partner = this._splitPartner.get(win);
        if (partner) {
            this._splitPartner.delete(partner);
            this._splitPartner.delete(win);
        }
        // Full-screen Space cleanup when its window closes inside it.
        if (layout && layout.fullscreenWorkspace !== null && layout.homeWorkspace !== null) {
            const homeIdx = layout.homeWorkspace;
            const spaceIdx = layout.fullscreenWorkspace;
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
                try {
                    const mgr = global.workspace_manager;
                    const space = mgr?.get_workspace_by_index?.(spaceIdx);
                    const home = mgr?.get_workspace_by_index?.(homeIdx);
                    if (space && home && mgr.get_active_workspace?.() === space &&
                        (space.list_windows?.() ?? []).length === 0) {
                        home.activate(global.get_current_time());
                        if (mgr.n_workspaces > 1)
                            mgr.remove_workspace(space, global.get_current_time());
                    }
                } catch { /* ignore */ }
                return GLib.SOURCE_REMOVE;
            });
        }
        this._layout.forget(win);
        this._tracked.delete(win);
    }

    private _onFullscreenChanged(win: any): void {
        const layout = this._layout.peek(win);
        if (win.is_fullscreen?.()) {
            if (!layout || layout.mode !== 'fullscreen') {
                // App-initiated full screen (F11, video): record it so exit
                // restores geometry, but Esc stays the app's (fullscreenViaXde
                // false) and no dedicated Space is forced on it.
                const frame = this._lastNormalFrame.get(win) ?? this._frame(win);
                if (frame)
                    this._layout.enterFullscreen(win, frame, false);
            }
        } else if (layout?.mode === 'fullscreen') {
            // Exited behind our back (app or Mutter): reconcile bookkeeping.
            const homeIdx = layout.homeWorkspace;
            const spaceIdx = layout.fullscreenWorkspace;
            this._layout.exitFullscreen(win);
            this._polish?.setCornerRadiusOverride(win, null);
            if (homeIdx !== null)
                this._returnFromFullscreenSpace(win, homeIdx, spaceIdx);
        }
    }

    /**
     * Maximize-notification fallback: if stage interception did not deliver
     * the green-light click, GTK maximized the window itself. A maximize
     * that arrives with the pointer over the green light (and no Option)
     * is a green click => convert to full screen. Title-bar double-click,
     * drag-to-top, Window > Zoom and app-requested maximize have the
     * pointer elsewhere (or our intentional token) and stay Fill/Zoom.
     */
    private _onMaximizedChanged(win: any): void {
        const maximized = Boolean(win.maximized_horizontally && win.maximized_vertically);
        const layout = this._layout.peek(win);
        const intentional = Date.now() - (this._intentionalMax.get(win) ?? 0) < 900;
        if (maximized) {
            if (layout?.mode === 'filled' || layout?.mode === 'fullscreen')
                return;
            const frame = this._lastNormalFrame.get(win);
            if (intentional) {
                if (frame)
                    this._layout.enterArranged(win, 'filled', 'fill', frame);
                return;
            }
            const [px, py, mask] = global.get_pointer();
            const option = (mask & Clutter.ModifierType.MOD1_MASK) !== 0;
            const hit = frame
                ? trafficLightHit(frame, px, py, this._config.current.windowControlsSide)
                : null;
            if (hit === 'zoom' && !option &&
                this._config.current.greenButtonAction === 'fullscreen' &&
                !this._dragWin) {
                // Convert: unmaximize to recover exact geometry, then FS.
                this._intentionalMax.set(win, Date.now());
                try { win.unmaximize(); } catch { /* ignore */ }
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
                    if (!win.maximized_horizontally && !win.is_fullscreen?.())
                        this.enterFullscreen(win, true);
                    return GLib.SOURCE_REMOVE;
                });
                return;
            }
            // External Fill/Zoom (double-click, drag-to-top, app request):
            // adopt it, keeping the exact pre-maximize geometry for restore.
            if (frame)
                this._layout.enterArranged(win, 'filled', 'fill', frame);
            return;
        }
        // Unmaximized.
        if (layout?.mode !== 'filled' || intentional)
            return;
        const [px, py, mask] = global.get_pointer();
        const option = (mask & Clutter.ModifierType.MOD1_MASK) !== 0;
        const wa = this._workArea(this._monitorOf(win));
        const hit = wa
            ? trafficLightHit(wa, px, py, this._config.current.windowControlsSide)
            : null;
        if (hit === 'zoom' && !this._dragWin) {
            // Green click on a filled window: Option restores, plain click
            // enters full screen (macOS), unless configured for Zoom.
            if (option || this._config.current.greenButtonAction === 'zoom') {
                this.restoreWindow(win);
            } else {
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
                    this.enterFullscreen(win, true);
                    return GLib.SOURCE_REMOVE;
                });
            }
        } else if (!this._dragWin) {
            // Restored by other means (title-bar double-click, app request).
            // Mutter returns to its pre-maximize frame, which is the tile
            // rect when Fill came from a tile; enforce the exact normal
            // geometry so Zoom toggle means Return to Previous Size.
            const normal = layout?.normalRect ?? null;
            this._layout.markNormal(win);
            if (normal) {
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 30, () => {
                    const now = this._frame(win);
                    if (now && !rectsEqual(now, normal, 2))
                        this._moveResize(win, normal, WINDOW_ANIM_MS.restore);
                    return GLib.SOURCE_REMOVE;
                });
            }
        }
    }

    // ------------------------------------------------------------------ drag

    private _buildPreview(): void {
        this._preview = new St.Widget({
            style_class: 'xde-tile-preview',
            reactive: false,
            visible: false,
            opacity: 0,
        });
        trackActor(this._preview);
        Main.layoutManager.uiGroup.add_child(this._preview);
        this._glass.attach(this._preview, {
            tier: MaterialTier.CapsuleLiquidGlass,
            cornerRadius: 14,
            interactivePointer: false,
        });
    }

    private _showPreview(monIdx: number, zone: TileZone): void {
        if (!isActorAlive(this._preview)) return;
        const wa = this._workArea(monIdx);
        if (!wa) return;
        const rect = zoneRect(wa, zone, this._gap());
        const alreadyShowing = this._preview.visible && this._preview.opacity > 10;
        this._preview.remove_all_transitions();
        try { Main.layoutManager.uiGroup.set_child_above_sibling(this._preview, global.window_group); } catch { /* ignore */ }
        if (!alreadyShowing) {
            this._preview.set_position(rect.x + 12, rect.y + 12);
            this._preview.set_size(Math.max(40, rect.width - 24), Math.max(40, rect.height - 24));
            this._preview.opacity = 0;
            this._preview.visible = true;
        }
        this._preview.ease({
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
            opacity: 255,
            duration: 150,
            mode: settle,
        });
    }

    private _hidePreview(immediate = false): void {
        if (!isActorAlive(this._preview)) return;
        this._preview.remove_all_transitions();
        if (immediate || !this._preview.visible) {
            this._preview.opacity = 0;
            this._preview.visible = false;
            return;
        }
        this._preview.ease({
            opacity: 0,
            duration: 120,
            mode: settle,
            onComplete: () => {
                if (isActorAlive(this._preview) && !this._activeZone)
                    this._preview.visible = false;
            },
        });
    }

    private _stopDragWatch(): void {
        if (this._dragTimerId) {
            GLib.source_remove(this._dragTimerId);
            this._dragTimerId = 0;
        }
        this._dragWin = null;
        this._dragStart = null;
        this._dragRestored = false;
        this._activeZone = null;
        this._activeMonIdx = -1;
        this._hidePreview();
    }

    private _bindDisplayEvents(): void {
        const display = global.display;
        if (!display?.connect) return;
        this._bind(display, 'window-created', (_d: any, win: any) => this._trackWindow(win));
        this._bind(display, 'notify::focus-window', () => this._syncGreenOverlay());
        this._bind(Main.overview, 'showing', () => this._syncGreenOverlay());
        this._bind(Main.overview, 'hidden', () => this._syncGreenOverlay());
        this._bind(global.workspace_manager, 'active-workspace-changed',
            () => this._syncGreenOverlay());

        this._bind(display, 'grab-op-begin', (_d: any, win: any, op: number) => {
            // MOVING_UNCONSTRAINED is MOVING plus the 1024 unconstrained flag.
            const moving = (op & ~1024) === Meta.GrabOp.MOVING ||
                op === Meta.GrabOp.KEYBOARD_MOVING;
            if (!moving || !this._isNormal(win) || !win.allows_resize?.() || win.is_fullscreen?.())
                return;
            this._stopDragWatch();
            const frame = this._frame(win);
            if (!frame) return;
            const [px, py] = global.get_pointer();
            this._dragWin = win;
            this._dragStart = { x: px, y: py, frame, mode: this.modeOf(win) };
            this._dragTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 28, () => {
                if (!this._dragWin || Main.overview.visible) {
                    this._stopDragWatch();
                    return GLib.SOURCE_REMOVE;
                }
                const [cx, cy, mask] = global.get_pointer();
                const option = (mask & Clutter.ModifierType.MOD1_MASK) !== 0;
                this._maybeRestoreDraggedWindow(cx, cy);
                const monitors: any[] = Main.layoutManager.monitors ?? [];
                let monIdx = Main.layoutManager.primaryIndex ?? 0;
                let mon: Rect | null = null;
                for (let i = 0; i < monitors.length; i++) {
                    const m = monitors[i];
                    if (cx >= m.x && cx < m.x + m.width && cy >= m.y && cy < m.y + m.height) {
                        monIdx = i;
                        mon = { x: m.x, y: m.y, width: m.width, height: m.height };
                        break;
                    }
                }
                const zone = mon
                    ? (option
                        ? detectOptionDragZone(cx, cy, mon) ?? detectDragZone(cx, cy, mon, Main.panel?.height || 28)
                        : detectDragZone(cx, cy, mon, Main.panel?.height || 28))
                    : null;
                if (zone !== this._activeZone || monIdx !== this._activeMonIdx) {
                    this._activeZone = zone;
                    this._activeMonIdx = monIdx;
                    if (zone) this._showPreview(monIdx, zone);
                    else this._hidePreview();
                }
                return GLib.SOURCE_CONTINUE;
            });
        });

        this._bind(display, 'grab-op-end', (_d: any, win: any, op: number) => {
            const moving = (op & ~1024) === Meta.GrabOp.MOVING ||
                op === Meta.GrabOp.KEYBOARD_MOVING;
            // Resize grab ops are per-edge (RESIZING_N/SE/…), no single value.
            const resizing = !moving && op !== Meta.GrabOp.NONE;
            if (resizing && win && this._layout.peek(win)?.mode === 'tiled') {
                // Manual resize of a tiled window: it is a normal window now.
                this._layout.markNormal(win);
                return;
            }
            if (!moving) return;
            const targetWin = win ?? this._dragWin;
            const zone = this._activeZone;
            const monIdx = this._activeMonIdx;
            const start = this._dragStart;
            const restored = this._dragRestored;
            this._stopDragWatch();
            if (!targetWin || !start)
                return;
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                if (zone) {
                    this.tileWindow(targetWin, zone, monIdx >= 0 ? monIdx : undefined);
                } else if ((start.mode === 'tiled' || start.mode === 'centered' || start.mode === 'filled') &&
                    !restored) {
                    // Dragged away from its arrangement without tiling:
                    // restore the normal size anchored at the pointer.
                    const [px, py] = global.get_pointer();
                    const moved = Math.hypot(px - start.x, py - start.y);
                    const layout = this._layout.peek(targetWin);
                    const normal = layout?.normalRect;
                    if (moved > DRAG_RESTORE_THRESHOLD_PX && normal) {
                        const wa = this._workArea(this._monitorOf(targetWin));
                        if (wa) {
                            const ratio = (start.x - start.frame.x) / Math.max(1, start.frame.width);
                            const rect = dragRestoreRect(normal, { x: px, y: py },
                                ratio, start.y - start.frame.y, wa);
                            this._layout.markNormal(targetWin);
                            this._moveResize(targetWin, rect, WINDOW_ANIM_MS.restore);
                        }
                    }
                }
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    /**
     * Dragging a tiled/centered window away restores its normal size during
     * the drag (macOS). Resizing mid-grab is best-effort: if Mutter ignores
     * it, grab-op-end applies the same restore on release.
     */
    private _maybeRestoreDraggedWindow(px: number, py: number): void {
        const win = this._dragWin;
        const start = this._dragStart;
        if (!win || !start || this._dragRestored)
            return;
        if (start.mode !== 'tiled' && start.mode !== 'centered')
            return;
        if (Math.hypot(px - start.x, py - start.y) <= DRAG_RESTORE_THRESHOLD_PX)
            return;
        const normal = this._layout.peek(win)?.normalRect;
        const wa = this._workArea(this._monitorOf(win));
        if (!normal || !wa)
            return;
        const ratio = (start.x - start.frame.x) / Math.max(1, start.frame.width);
        const rect = dragRestoreRect(normal, { x: px, y: py }, ratio, start.y - start.frame.y, wa);
        this._suppressFrameTrack.add(win);
        try {
            win.move_resize_frame(true, rect.x, rect.y, rect.width, rect.height);
        } catch { /* grab may reject it; release path retries */ }
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
            this._suppressFrameTrack.delete(win);
            const now = this._frame(win);
            if (now && Math.abs(now.width - normal.width) <= 4 &&
                Math.abs(now.height - normal.height) <= 4) {
                this._dragRestored = true;
                this._layout.markNormal(win);
                if (this._dragStart)
                    this._dragStart = { ...this._dragStart, mode: 'normal' };
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // ------------------------------------------------------------ stage input

    private _windowAtGreenLight(px: number, py: number): any | null {
        const side = this._config.current.windowControlsSide;
        const candidates: any[] = [];
        const actors = global.get_window_actors?.() ?? [];
        for (let i = actors.length - 1; i >= 0; i--) {
            const w = actors[i]?.meta_window;
            if (w)
                candidates.push(w);
        }
        for (const win of candidates) {
            if (!this._isNormal(win) || win.minimized || !win.allows_resize?.())
                continue;
            if (win.get_workspace?.() !== global.workspace_manager?.get_active_workspace?.() &&
                !win.is_on_all_workspaces?.())
                continue;
            const frame = win.is_fullscreen?.()
                ? this._monitorRect(this._monitorOf(win))
                : this._frame(win);
            if (!frame)
                continue;
            // Only the topmost window containing the pointer can own the
            // click; if the pointer is inside a window but not on its green
            // light, no window below it can be hit either.
            const inside = px >= frame.x && px < frame.x + frame.width &&
                py >= frame.y && py < frame.y + frame.height;
            if (!inside)
                continue;
            return trafficLightHit(frame, px, py, side) === 'zoom' ? win : null;
        }
        return null;
    }

    private _cancelHover(): void {
        if (this._hoverTimerId) {
            GLib.source_remove(this._hoverTimerId);
            this._hoverTimerId = 0;
        }
        this._hoverWin = null;
    }

    private _cancelLongPress(): void {
        if (this._longPressTimerId) {
            GLib.source_remove(this._longPressTimerId);
            this._longPressTimerId = 0;
        }
    }

    /**
     * Pointer events over Wayland client windows do not reliably reach the
     * shell stage, so hover/long-press on the green light needs a shell
     * actor of our own sitting exactly over it (focus window, GTK apps
     * whose headerbar geometry the XDE theme defines). It redraws the
     * green glass dot + expand glyph on hover, replacing the GTK button
     * visually; clicks fall through the same press/release logic, and the
     * maximize-notification fallback covers windows without an overlay.
     */
    private _buildGreenOverlay(): void {
        const overlay = new St.Widget({
            name: 'xde-green-light-overlay',
            reactive: true,
            visible: false,
            width: 23,
            height: 23,
        });
        trackActor(overlay);
        const dot = new St.Bin({
            width: 14,
            height: 14,
            x: 4.5,
            y: 4.5,
        });
        dot.set_style(
            'border-radius: 9999px;' +
            'background-color: rgba(40, 200, 64, 0.92);' +
            'background-image: radial-gradient(circle at 32% 26%, rgba(255,255,255,0.65), rgba(255,255,255,0) 58%),' +
            ' linear-gradient(to bottom, rgba(150,240,170,0.55), rgba(40,200,64,0) 55%, rgba(20,120,40,0.45));' +
            'box-shadow: inset 0 1px 1px rgba(255,255,255,0.55), inset 0 -1px 2px rgba(10,80,30,0.35),' +
            ' inset 0 0 0 1px rgba(30,160,60,0.55), 0 1px 2px rgba(0,0,0,0.28);');
        this._greenGlyph = new St.Label({
            text: '↖↘',
            opacity: 0,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._greenGlyph.set_style('font-size: 6px; font-weight: 700; color: rgba(0,60,20,0.9);');
        dot.set_child(this._greenGlyph);
        overlay.add_child(dot);
        Main.layoutManager.uiGroup.add_child(overlay);
        this._greenOverlay = overlay;
        // Gel press deformation on the green dot (the only traffic light
        // with a shell actor; red/yellow are GTK-client-drawn and keep
        // their CSS :active approximation). Attach before the EVENT_STOP
        // press/release handlers below.
        attachGel(overlay, { target: dot });

        overlay.connect('enter-event', (_a: any, ev: any) => {
            if (this._greenGlyph) this._greenGlyph.opacity = 255;
            const win = this._overlayWin;
            if (win && !this._panel.isOpen && !this._press) {
                const state = ev.get_state?.() ?? 0;
                const option = (state & Clutter.ModifierType.MOD1_MASK) !== 0;
                this._cancelHover();
                this._hoverWin = win;
                this._hoverTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HOVER_DWELL_MS, () => {
                    this._hoverTimerId = 0;
                    if (this._overlayWin === win && !this._panel.isOpen && !this._press)
                        this.openGreenPanel(win, option);
                    this._hoverWin = null;
                    return GLib.SOURCE_REMOVE;
                });
            }
            return Clutter.EVENT_PROPAGATE;
        });
        overlay.connect('leave-event', () => {
            if (this._greenGlyph) this._greenGlyph.opacity = 0;
            this._cancelHover();
            return Clutter.EVENT_PROPAGATE;
        });
        overlay.connect('button-press-event', (_a: any, ev: any) => {
            if (ev.get_button?.() !== 1 || !this._overlayWin)
                return Clutter.EVENT_PROPAGATE;
            const [px, py] = ev.get_coords?.() ?? [0, 0];
            const state = ev.get_state?.() ?? 0;
            this._greenPress(this._overlayWin, px, py,
                (state & Clutter.ModifierType.MOD1_MASK) !== 0);
            return Clutter.EVENT_STOP;
        });
        overlay.connect('button-release-event', (_a: any, ev: any) => {
            if (ev.get_button?.() !== 1 || !this._press)
                return Clutter.EVENT_PROPAGATE;
            const [px, py] = ev.get_coords?.() ?? [0, 0];
            this._greenRelease(px, py);
            return Clutter.EVENT_STOP;
        });
    }

    private _syncGreenOverlay(): void {
        const overlay = this._greenOverlay;
        if (!isActorAlive(overlay))
            return;
        const win = global.display?.focus_window;
        const eligible = this._isNormal(win) && !win.minimized &&
            win.allows_resize?.() && !win.is_fullscreen?.() &&
            Boolean(win.get_gtk_application_id?.()) &&
            this._layout.peek(win)?.mode !== 'split' &&
            !Main.overview.visible;
        const frame = eligible ? this._frame(win) : null;
        if (!frame) {
            overlay.visible = false;
            this._overlayWin = null;
            this._cancelHover();
            return;
        }
        const c = trafficLightCenter(frame, 'zoom', this._config.current.windowControlsSide);
        overlay.set_position(Math.round(c.x - 11.5), Math.round(c.y - 11.5));
        overlay.visible = true;
        this._overlayWin = win;
        try {
            Main.layoutManager.uiGroup.set_child_above_sibling(overlay, global.window_group);
        } catch { /* ignore */ }
    }

    private _greenPress(win: any, px: number, py: number, option: boolean): void {
        this._cancelHover();
        this._press = { win, x: px, y: py, option, longPressed: false };
        this._cancelLongPress();
        this._longPressTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LONG_PRESS_MS, () => {
            this._longPressTimerId = 0;
            if (this._press && this._press.win === win) {
                this._press.longPressed = true;
                this.openGreenPanel(win, this._press.option);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    private _greenRelease(px: number, py: number): void {
        if (!this._press)
            return;
        const press = this._press;
        this._press = null;
        this._cancelLongPress();
        if (press.longPressed)
            return;
        const frame = press.win.is_fullscreen?.()
            ? this._monitorRect(this._monitorOf(press.win))
            : this._frame(press.win);
        const stillOnGreen = frame &&
            trafficLightHit(frame, px, py, this._config.current.windowControlsSide) === 'zoom';
        if (stillOnGreen)
            this._greenClick(press.win, press.option);
    }

    private _bindStageEvents(): void {
        if (!global.stage?.connect) return;
        this._bind(global.stage, 'captured-event', (_s: any, ev: any) => {
            const type = ev.type?.();
            if (type === Clutter.EventType.KEY_PRESS)
                return this._onKeyPress(ev);
            if (type === Clutter.EventType.KEY_RELEASE) {
                const sym = ev.get_key_symbol?.();
                if (sym === Clutter.KEY_Alt_L || sym === Clutter.KEY_Alt_R)
                    this._refreshGreenPanel(false);
                return Clutter.EVENT_PROPAGATE;
            }
            if (Main.overview.visible || Main.modalCount > 0)
                return Clutter.EVENT_PROPAGATE;
            if (type === Clutter.EventType.BUTTON_PRESS)
                return this._onButtonPress(ev);
            if (type === Clutter.EventType.BUTTON_RELEASE)
                return this._onButtonRelease(ev);
            if (type === Clutter.EventType.MOTION)
                return this._onMotion(ev);
            return Clutter.EVENT_PROPAGATE;
        });
    }

    private _onButtonPress(ev: any): number {
        if (ev.get_button?.() !== 1)
            return Clutter.EVENT_PROPAGATE;
        const [px, py] = ev.get_coords?.() ?? [0, 0];
        const win = this._windowAtGreenLight(px, py);
        if (!win)
            return Clutter.EVENT_PROPAGATE;
        const state = ev.get_state?.() ?? 0;
        const option = (state & Clutter.ModifierType.MOD1_MASK) !== 0;
        this._greenPress(win, px, py, option);
        // Consume the press so GTK's maximize button never sees it; the
        // release decides click vs long-press panel.
        return Clutter.EVENT_STOP;
    }

    private _onButtonRelease(ev: any): number {
        if (ev.get_button?.() !== 1 || !this._press)
            return Clutter.EVENT_PROPAGATE;
        const [px, py] = ev.get_coords?.() ?? [0, 0];
        this._greenRelease(px, py);
        return Clutter.EVENT_STOP;
    }

    private _onMotion(ev: any): number {
        // Hover dwell opens the panel, as on macOS. Throttled; only the
        // focus window's green light is considered to keep this cheap.
        const now = GLib.get_monotonic_time();
        if (now - this._lastMotionCheck < 40000)
            return Clutter.EVENT_PROPAGATE;
        this._lastMotionCheck = now;
        if (this._press || this._panel.isOpen || this._dragWin)
            return Clutter.EVENT_PROPAGATE;
        const [px, py] = ev.get_coords?.() ?? [0, 0];
        const focus = global.display?.focus_window;
        if (!this._isNormal(focus) || focus.minimized) {
            this._cancelHover();
            return Clutter.EVENT_PROPAGATE;
        }
        const frame = focus.is_fullscreen?.()
            ? this._monitorRect(this._monitorOf(focus))
            : this._frame(focus);
        const onGreen = frame &&
            trafficLightHit(frame, px, py, this._config.current.windowControlsSide) === 'zoom';
        if (!onGreen) {
            this._cancelHover();
            return Clutter.EVENT_PROPAGATE;
        }
        if (this._hoverWin === focus && this._hoverTimerId)
            return Clutter.EVENT_PROPAGATE;
        this._cancelHover();
        this._hoverWin = focus;
        const state = ev.get_state?.() ?? 0;
        const option = (state & Clutter.ModifierType.MOD1_MASK) !== 0;
        this._hoverTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HOVER_DWELL_MS, () => {
            this._hoverTimerId = 0;
            const [cx, cy] = global.get_pointer();
            const f = focus.is_fullscreen?.()
                ? this._monitorRect(this._monitorOf(focus))
                : this._frame(focus);
            if (f && trafficLightHit(f, cx, cy, this._config.current.windowControlsSide) === 'zoom' &&
                !this._panel.isOpen && !this._press)
                this.openGreenPanel(focus, option);
            this._hoverWin = null;
            return GLib.SOURCE_REMOVE;
        });
        return Clutter.EVENT_PROPAGATE;
    }

    private _onKeyPress(ev: any): number {
        // Only the green-panel Option transform is handled here: it works
        // while the panel's modal grab gives the shell keyboard focus.
        // Global shortcuts are Mutter keybindings (below) because stage
        // captured-event never sees keys while a client window has focus,
        // and Esc is deliberately left to the app (macOS has no system
        // Esc full-screen exit either).
        const sym = ev.get_key_symbol?.();
        if (sym === Clutter.KEY_Alt_L || sym === Clutter.KEY_Alt_R)
            this._refreshGreenPanel(true);
        return Clutter.EVENT_PROPAGATE;
    }

    private _registerKeybindings(): void {
        const settings = this._config.rawSettings;
        if (!settings || !Main.wm?.addKeybinding)
            return;
        const bindings: Array<[string, (win: any) => void]> = [
            ['window-fullscreen-shortcut', w => this.toggleFullscreen(w)],
            ['window-tile-left-shortcut', w => this.tileWindow(w, 'left')],
            ['window-tile-right-shortcut', w => this.tileWindow(w, 'right')],
            ['window-tile-top-shortcut', w => this.tileWindow(w, 'top')],
            ['window-tile-bottom-shortcut', w => this.tileWindow(w, 'bottom')],
            ['window-fill-shortcut', w => this.fillWindow(w)],
            ['window-center-shortcut', w => this.centerWindow(w)],
            ['window-restore-shortcut', w => this.restoreWindow(w)],
            ['window-tile-top-left-shortcut', w => this.tileWindow(w, 'top-left')],
            ['window-tile-top-right-shortcut', w => this.tileWindow(w, 'top-right')],
            ['window-tile-bottom-left-shortcut', w => this.tileWindow(w, 'bottom-left')],
            ['window-tile-bottom-right-shortcut', w => this.tileWindow(w, 'bottom-right')],
            ['window-arrange-left-right-shortcut', w => this.arrange(w, 'left-right')],
            ['window-arrange-right-left-shortcut', w => this.arrange(w, 'right-left')],
            ['window-arrange-top-bottom-shortcut', w => this.arrange(w, 'top-bottom')],
            ['window-arrange-bottom-top-shortcut', w => this.arrange(w, 'bottom-top')],
        ];
        for (const [name, fn] of bindings) {
            try {
                Main.wm.addKeybinding(
                    name,
                    settings,
                    Meta.KeyBindingFlags.NONE,
                    Shell.ActionMode.NORMAL,
                    () => {
                        const win = global.display?.focus_window;
                        if (this._isNormal(win) && !Main.overview.visible)
                            fn(win);
                    },
                );
                this._keybindings.push(name);
            } catch (e) {
                console.warn(`[XDE] Could not bind ${name}: ${e}`);
            }
        }
    }

    public destroy(): void {
        this._stopDragWatch();
        this._cancelHover();
        this._cancelLongPress();
        this._press = null;
        for (const id of this._radiusTimers.values())
            GLib.source_remove(id);
        this._radiusTimers.clear();
        for (const name of this._keybindings) {
            try { Main.wm?.removeKeybinding?.(name); } catch { /* ignore */ }
        }
        this._keybindings = [];
        this._panel.destroy();
        this._unsubConfig?.();
        this._unsubConfig = null;
        if (isActorAlive(this._greenOverlay))
            this._greenOverlay.destroy();
        this._greenOverlay = null;
        this._overlayWin = null;
        for (const [win, ids] of this._tracked) {
            for (const id of ids) {
                try { win.disconnect(id); } catch { /* ignore */ }
            }
        }
        this._tracked.clear();
        for (const { obj, id } of this._signals) {
            if (isActorAlive(obj)) {
                try { obj.disconnect(id); } catch { /* ignore */ }
            }
        }
        this._signals = [];
        if (isActorAlive(this._preview)) {
            this._glass.detach(this._preview);
            try { this._preview.destroy(); } catch { /* ignore */ }
        }
        this._preview = null;
    }
}
