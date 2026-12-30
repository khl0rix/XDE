/**
 * Pure macOS window-layout logic (no GI imports) so geometry, the
 * normal/tiled/filled/fullscreen state machine, traffic-light hit testing
 * and shortcut mapping can be unit-tested under plain Node.
 *
 * Semantics follow macOS 27 (window tiling as introduced in macOS 15):
 * - Green traffic light click = full screen; Option+click = Fill toggle
 *   (macOS 15+; Zoom is Window > Zoom / title-bar double-click).
 * - Zoom/Fill occupy the visible area (work area: menu bar and Dock excluded)
 *   and keep rounded corners + title bar; restoring returns the exact
 *   pre-zoom geometry.
 * - Move & Resize tiles (halves/quarters) keep a small margin ("gap").
 * - Full screen occupies the whole monitor with square corners.
 */

export interface Rect {
    x: number;
    y: number;
    width: number;
    height: number;
}

export type TileZone =
    | 'left'
    | 'right'
    | 'top'
    | 'bottom'
    | 'top-left'
    | 'top-right'
    | 'bottom-left'
    | 'bottom-right'
    | 'fill'
    | 'center';

export type WindowMode =
    | 'normal'
    | 'tiled'
    | 'centered'
    | 'filled'
    | 'fullscreen'
    | 'split';

/** Animation durations (ms), calibrated to real macOS 60fps capture. */
export const WINDOW_ANIM_MS = {
    fullscreen: 330,
    unfullscreen: 360,
    fill: 280,
    unfill: 260,
    tile: 260,
    restore: 260,
} as const;

/** Drag-to-edge detection thresholds (logical px). */
export const DRAG_EDGE_PX = 14;
export const DRAG_CORNER_BAND_PX = 110;
/** Default margin around tiled windows (macOS "window margins" analogue). */
export const DEFAULT_TILE_GAP_PX = 6;

export function rectsEqual(a: Rect | null, b: Rect | null, eps = 1): boolean {
    if (!a || !b) return a === b;
    return Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps &&
        Math.abs(a.width - b.width) <= eps && Math.abs(a.height - b.height) <= eps;
}

export function clampRectToArea(rect: Rect, area: Rect): Rect {
    const width = Math.min(rect.width, area.width);
    const height = Math.min(rect.height, area.height);
    return {
        x: Math.round(Math.max(area.x, Math.min(rect.x, area.x + area.width - width))),
        y: Math.round(Math.max(area.y, Math.min(rect.y, area.y + area.height - height))),
        width: Math.round(width),
        height: Math.round(height),
    };
}

/**
 * Target frame for a tile zone inside `wa` (the monitor work area).
 * `fill` has no margin; halves/quarters use `gap` on every side including
 * between neighbours. `center` keeps the current size (clamped to the work
 * area) and centres it.
 */
export function zoneRect(wa: Rect, zone: TileZone, gap: number, current?: Rect): Rect {
    const g = Math.max(0, Math.round(gap));
    const halfW = Math.floor((wa.width - g * 3) / 2);
    const halfH = Math.floor((wa.height - g * 3) / 2);
    const fullW = wa.width - g * 2;
    const fullH = wa.height - g * 2;
    const rightW = wa.width - g * 3 - halfW;
    const bottomH = wa.height - g * 3 - halfH;
    switch (zone) {
        case 'fill':
            return { x: wa.x, y: wa.y, width: wa.width, height: wa.height };
        case 'center': {
            const w = Math.min(current?.width ?? Math.floor(wa.width * 0.6), wa.width);
            const h = Math.min(current?.height ?? Math.floor(wa.height * 0.6), wa.height);
            return {
                x: Math.round(wa.x + (wa.width - w) / 2),
                y: Math.round(wa.y + (wa.height - h) / 2),
                width: Math.round(w),
                height: Math.round(h),
            };
        }
        case 'left':
            return { x: wa.x + g, y: wa.y + g, width: halfW, height: fullH };
        case 'right':
            return { x: wa.x + g * 2 + halfW, y: wa.y + g, width: rightW, height: fullH };
        case 'top':
            return { x: wa.x + g, y: wa.y + g, width: fullW, height: halfH };
        case 'bottom':
            return { x: wa.x + g, y: wa.y + g * 2 + halfH, width: fullW, height: bottomH };
        case 'top-left':
            return { x: wa.x + g, y: wa.y + g, width: halfW, height: halfH };
        case 'top-right':
            return { x: wa.x + g * 2 + halfW, y: wa.y + g, width: rightW, height: halfH };
        case 'bottom-left':
            return { x: wa.x + g, y: wa.y + g * 2 + halfH, width: halfW, height: bottomH };
        case 'bottom-right':
            return { x: wa.x + g * 2 + halfW, y: wa.y + g * 2 + halfH, width: rightW, height: bottomH };
    }
}

/**
 * Which tile zone a drag pointer at (px, py) on monitor `mon` selects.
 * Top edge = Fill (macOS drag-to-top), left/right edges = halves, corners
 * (within the corner band of a side edge) = quarters. `panelHeight` is the
 * menu-bar height: the pointer must reach the very top rows for Fill so
 * ordinary title-bar drags under the menu bar do not trigger it.
 */
export function detectDragZone(
    px: number,
    py: number,
    mon: Rect,
    panelHeight: number,
): TileZone | null {
    if (px < mon.x || px >= mon.x + mon.width || py < mon.y || py >= mon.y + mon.height)
        return null;
    const nearLeft = px <= mon.x + DRAG_EDGE_PX;
    const nearRight = px >= mon.x + mon.width - DRAG_EDGE_PX;
    const nearCornerTop = py <= mon.y + Math.max(DRAG_CORNER_BAND_PX, panelHeight + 40);
    const nearCornerBottom = py >= mon.y + mon.height - DRAG_CORNER_BAND_PX;
    if (nearLeft) {
        if (nearCornerTop) return 'top-left';
        if (nearCornerBottom) return 'bottom-left';
        return 'left';
    }
    if (nearRight) {
        if (nearCornerTop) return 'top-right';
        if (nearCornerBottom) return 'bottom-right';
        return 'right';
    }
    if (py <= mon.y + DRAG_EDGE_PX)
        return 'fill';
    return null;
}

/**
 * Traffic-light geometry of the XDE GTK theme (themes/gtk/*): 14px buttons,
 * 9px border-spacing (23px centre pitch), headerbar padding 10px +
 * windowcontrols margin 6px => first centre 23px from the frame edge,
 * vertically centred in the ~40px headerbar. Hit radius is half the pitch
 * so the three targets tile without overlap.
 */
export const TRAFFIC_LIGHT = {
    diameter: 14,
    pitch: 23,
    firstCenter: 23,
    centerY: 20,
    hitRadius: 11,
    titlebarHeight: 44,
} as const;

export type TrafficLight = 'close' | 'minimize' | 'zoom';

export function trafficLightCenter(
    frame: Rect,
    light: TrafficLight,
    side: 'left' | 'right',
): { x: number; y: number } {
    const idx = light === 'close' ? 0 : light === 'minimize' ? 1 : 2;
    const offset = TRAFFIC_LIGHT.firstCenter + idx * TRAFFIC_LIGHT.pitch;
    return {
        x: side === 'left' ? frame.x + offset : frame.x + frame.width - offset,
        y: frame.y + TRAFFIC_LIGHT.centerY,
    };
}

export function trafficLightHit(
    frame: Rect,
    px: number,
    py: number,
    side: 'left' | 'right',
): TrafficLight | null {
    if (py < frame.y || py > frame.y + TRAFFIC_LIGHT.titlebarHeight)
        return null;
    for (const light of ['close', 'minimize', 'zoom'] as const) {
        const c = trafficLightCenter(frame, light, side);
        const dx = px - c.x;
        const dy = py - c.y;
        if (dx * dx + dy * dy <= TRAFFIC_LIGHT.hitRadius * TRAFFIC_LIGHT.hitRadius)
            return light;
    }
    return null;
}

/**
 * Option-drag tiling (macOS 15+): holding Option while dragging shows the
 * tile highlight well before the pointer reaches the edge; releasing inside
 * the highlighted region tiles. Regions: outer thirds select halves,
 * corners quarters, the top strip Fill. This is an *accelerator*, not a
 * bypass — to avoid tiling, drag away from the edge before releasing.
 */
export function detectOptionDragZone(px: number, py: number, mon: Rect): TileZone | null {
    if (px < mon.x || px >= mon.x + mon.width || py < mon.y || py >= mon.y + mon.height)
        return null;
    const fx = (px - mon.x) / mon.width;
    const fy = (py - mon.y) / mon.height;
    const left = fx < 1 / 3;
    const right = fx > 2 / 3;
    const top = fy < 0.18;
    const bottom = fy > 0.82;
    if (left && top) return 'top-left';
    if (right && top) return 'top-right';
    if (left && bottom) return 'bottom-left';
    if (right && bottom) return 'bottom-right';
    if (left) return 'left';
    if (right) return 'right';
    if (top) return 'fill';
    return null;
}

/** Is the pointer inside the title-bar strip (for double-click detection)? */
export function inTitlebar(frame: Rect, px: number, py: number): boolean {
    return px >= frame.x && px < frame.x + frame.width &&
        py >= frame.y && py < frame.y + TRAFFIC_LIGHT.titlebarHeight;
}

/**
 * Geometry when a tiled/filled window is dragged away: restore the normal
 * size, keeping the grab point at the same relative x within the window
 * (clamped so the title bar stays grabbable) and the same y offset.
 */
export function dragRestoreRect(
    normalSize: { width: number; height: number },
    pointer: { x: number; y: number },
    grabRatioX: number,
    grabOffsetY: number,
    workArea: Rect,
): Rect {
    const ratio = Math.max(0.05, Math.min(0.95, grabRatioX));
    const rect: Rect = {
        x: Math.round(pointer.x - normalSize.width * ratio),
        y: Math.round(pointer.y - Math.max(0, Math.min(grabOffsetY, TRAFFIC_LIGHT.titlebarHeight))),
        width: Math.round(normalSize.width),
        height: Math.round(normalSize.height),
    };
    return clampRectToArea(rect, workArea);
}

export interface LayoutSnapshot {
    mode: WindowMode;
    /** Frame to return to for this mode (normal rect / tile rect / …). */
    rect: Rect | null;
    zone: TileZone | null;
}

export interface WindowLayout {
    mode: WindowMode;
    zone: TileZone | null;
    /** Exact geometry before the first non-normal transition. */
    normalRect: Rect | null;
    /** Where exiting full screen / split view returns to. */
    returnTo: LayoutSnapshot | null;
    /** True when full screen was entered through XDE (green light/menu/key). */
    fullscreenViaXde: boolean;
    /** Workspace index the window lived on before its full-screen Space. */
    homeWorkspace: number | null;
    /** Workspace index of the dedicated full-screen Space, if created. */
    fullscreenWorkspace: number | null;
}

export function newWindowLayout(): WindowLayout {
    return {
        mode: 'normal',
        zone: null,
        normalRect: null,
        returnTo: null,
        fullscreenViaXde: false,
        homeWorkspace: null,
        fullscreenWorkspace: null,
    };
}

/**
 * Per-window layout memory. All transitions are pure bookkeeping; the
 * compositor layer performs the actual Mutter calls and then records the
 * transition here. Invariants:
 * - `normalRect` is captured once, on leaving 'normal', and survives
 *   tile->fill->tile chains so "Return to Previous Size" is exact.
 * - Entering full screen snapshots the current mode so exiting returns to
 *   filled/tiled exactly as macOS does, not always to the normal rect.
 */
export class LayoutMemory {
    private _map = new WeakMap<object, WindowLayout>();

    public get(win: object): WindowLayout {
        let layout = this._map.get(win);
        if (!layout) {
            layout = newWindowLayout();
            this._map.set(win, layout);
        }
        return layout;
    }

    public peek(win: object): WindowLayout | null {
        return this._map.get(win) ?? null;
    }

    public forget(win: object): void {
        this._map.delete(win);
    }

    /** Record entering a tile/center/fill mode from the current frame. */
    public enterArranged(
        win: object,
        mode: 'tiled' | 'centered' | 'filled',
        zone: TileZone | null,
        currentFrame: Rect,
    ): WindowLayout {
        const layout = this.get(win);
        if (layout.mode === 'normal' || !layout.normalRect)
            layout.normalRect = { ...currentFrame };
        layout.mode = mode;
        layout.zone = zone;
        return layout;
    }

    /** Record entering full screen (or split view) from the current frame. */
    public enterFullscreen(
        win: object,
        currentFrame: Rect,
        viaXde: boolean,
        split = false,
    ): WindowLayout {
        const layout = this.get(win);
        if (layout.mode !== 'fullscreen' && layout.mode !== 'split') {
            layout.returnTo = {
                mode: layout.mode,
                rect: layout.mode === 'normal' ? { ...currentFrame } : layout.normalRect,
                zone: layout.zone,
            };
            if (layout.mode === 'normal' && !layout.normalRect)
                layout.normalRect = { ...currentFrame };
        }
        layout.mode = split ? 'split' : 'fullscreen';
        layout.fullscreenViaXde = viaXde;
        return layout;
    }

    /** Snapshot to restore when leaving full screen / split view. */
    public exitFullscreen(win: object): LayoutSnapshot {
        const layout = this.get(win);
        const back: LayoutSnapshot = layout.returnTo ?? {
            mode: 'normal',
            rect: layout.normalRect,
            zone: null,
        };
        layout.returnTo = null;
        layout.fullscreenViaXde = false;
        layout.homeWorkspace = null;
        layout.fullscreenWorkspace = null;
        layout.mode = back.mode;
        layout.zone = back.zone;
        if (back.mode === 'normal')
            layout.normalRect = null;
        return back;
    }

    /** Record a return to the exact normal geometry; returns it. */
    public restoreNormal(win: object): Rect | null {
        const layout = this.get(win);
        const rect = layout.normalRect;
        layout.mode = 'normal';
        layout.zone = null;
        layout.normalRect = null;
        layout.returnTo = null;
        return rect;
    }

    /** The window was moved/resized freely by the user: it is normal again. */
    public markNormal(win: object): void {
        const layout = this.get(win);
        layout.mode = 'normal';
        layout.zone = null;
        layout.normalRect = null;
        layout.returnTo = null;
    }
}

export type ArrangeKind =
    | 'left-right' | 'right-left' | 'top-bottom' | 'bottom-top'
    | 'left-quarters' | 'right-quarters' | 'quarters';

export type WindowAction =
    | { kind: 'fullscreen-toggle' }
    | { kind: 'tile'; zone: TileZone }
    | { kind: 'arrange'; arrange: ArrangeKind }
    | { kind: 'restore' }
    | { kind: 'center' }
    | { kind: 'fill' }
    | { kind: 'escape-fullscreen' };

export interface KeyChord {
    /** Lowercase key name: 'left' | 'right' | 'up' | 'down' | 'f' | 'c' | 'r' | 'escape' | 'u' | 'i' | 'j' | 'k' … */
    key: string;
    ctrl: boolean;
    alt: boolean;   // Option
    superKey: boolean; // Command analogue in XDE
    shift: boolean;
}

/**
 * Shortcut mapping. macOS chords and their XDE mapping (⌘ = Super, ⌥ = Alt).
 * PC keyboards have no Globe/Fn key Mutter can see, so Fn+Control chords map
 * to Ctrl+Alt (documented substitution; Super+arrows kept as legacy):
 * - ⌃⌘F full screen                 -> Ctrl+Super+F
 * - Fn⌃←/→/↑/↓ halves              -> Ctrl+Alt+arrows
 * - Fn⌃⇧←/→/↑/↓ arrange pairs      -> Ctrl+Alt+Shift+arrows
 * - Fn⌃F fill / Fn⌃C center        -> Ctrl+Alt+F / Ctrl+Alt+C
 * - Fn⌃R return to previous size    -> Ctrl+Alt+R (Super+Down kept as legacy)
 * - quarters have no macOS chord    -> Ctrl+Alt+U/I/J/K (XDE extra)
 * Esc is not a macOS system full-screen exit; XDE honours it only for
 * full screen entered through XDE itself (decided by caller).
 */
export function shortcutAction(chord: KeyChord): WindowAction | null {
    const { key, ctrl, alt, superKey, shift } = chord;
    if (key === 'escape' && !ctrl && !alt && !superKey && !shift)
        return { kind: 'escape-fullscreen' };
    if (ctrl && superKey && !alt && !shift && key === 'f')
        return { kind: 'fullscreen-toggle' };
    if (ctrl && alt && !superKey && shift) {
        switch (key) {
            case 'left': return { kind: 'arrange', arrange: 'left-right' };
            case 'right': return { kind: 'arrange', arrange: 'right-left' };
            case 'up': return { kind: 'arrange', arrange: 'top-bottom' };
            case 'down': return { kind: 'arrange', arrange: 'bottom-top' };
            default: return null;
        }
    }
    if (ctrl && alt && !superKey && !shift) {
        switch (key) {
            case 'left': return { kind: 'tile', zone: 'left' };
            case 'right': return { kind: 'tile', zone: 'right' };
            case 'up': return { kind: 'tile', zone: 'top' };
            case 'down': return { kind: 'tile', zone: 'bottom' };
            case 'u': return { kind: 'tile', zone: 'top-left' };
            case 'i': return { kind: 'tile', zone: 'top-right' };
            case 'j': return { kind: 'tile', zone: 'bottom-left' };
            case 'k': return { kind: 'tile', zone: 'bottom-right' };
            case 'r': return { kind: 'restore' };
            case 'f': return { kind: 'fill' };
            case 'c': return { kind: 'center' };
            default: return null;
        }
    }
    if (superKey && !ctrl && !alt && !shift) {
        switch (key) {
            case 'left': return { kind: 'tile', zone: 'left' };
            case 'right': return { kind: 'tile', zone: 'right' };
            case 'up': return { kind: 'fill' };
            case 'down': return { kind: 'restore' };
            default: return null;
        }
    }
    return null;
}

/** Green-light click semantics. */
export function greenLightAction(opts: {
    optionHeld: boolean;
    isFullscreen: boolean;
    mode: WindowMode;
    configuredAction: 'fullscreen' | 'zoom';
}): 'enter-fullscreen' | 'exit-fullscreen' | 'fill-toggle' | 'zoom-toggle' {
    if (opts.isFullscreen)
        return 'exit-fullscreen';
    if (opts.optionHeld)
        return 'fill-toggle';
    if (opts.configuredAction === 'zoom')
        return 'zoom-toggle';
    return 'enter-fullscreen';
}

export function interpolateRect(a: Rect, b: Rect, t: number): Rect {
    const k = Math.max(0, Math.min(1, t));
    return {
        x: a.x + (b.x - a.x) * k,
        y: a.y + (b.y - a.y) * k,
        width: a.width + (b.width - a.width) * k,
        height: a.height + (b.height - a.height) * k,
    };
}
