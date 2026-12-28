// Strict TypeScript declarations for GNOME Shell 50 / Mutter 18 / GJS 1.88 / Xde-1.0 v3

declare const global: {
    display: any;
    stage: any;
    workspace_manager: any;
    window_manager: any;
    window_group: any;
    top_window_group: any;
    compositor: any;
    get_pointer(): [number, number, number];
    get_current_time(): number;
    get_window_actors(): any[];
    xdeCore?: any;
};

declare class TextDecoder {
    constructor(label?: string);
    decode(input?: Uint8Array | ArrayBuffer): string;
}

declare class TextEncoder {
    encode(input?: string): Uint8Array;
}

declare namespace console {
    function log(...args: unknown[]): void;
    function warn(...args: unknown[]): void;
    function error(...args: unknown[]): void;
}

declare module 'gi://Cairo' { const Cairo: any; export default Cairo; }
declare module 'gi://cairo' { const Cairo: any; export default Cairo; }
declare module 'gi://Clutter' { const Clutter: any; export default Clutter; }
declare module 'gi://Cogl' { const Cogl: any; export default Cogl; }
declare module 'gi://GdkPixbuf' { const GdkPixbuf: any; export default GdkPixbuf; }
declare module 'gi://Gio' { const Gio: any; export default Gio; }
declare module 'gi://GLib' { const GLib: any; export default GLib; }
declare module 'gi://GObject' { const GObject: any; export default GObject; }
declare module 'gi://Meta' { const Meta: any; export default Meta; }
declare module 'gi://Mtk' { const Mtk: any; export default Mtk; }
declare module 'gi://Pango' { const Pango: any; export default Pango; }
declare module 'gi://Shell' { const Shell: any; export default Shell; }
declare module 'gi://St' { const St: any; export default St; }
declare module 'gi://UPowerGlib' { const UPower: any; export default UPower; }
declare module 'gi://Gvc' { const Gvc: any; export default Gvc; }
declare module 'gi://NM' { const NM: any; export default NM; }

declare module 'gi://Xde' {
    export class BackdropCapture {
        constructor();
        static new(blurRadius: number): BackdropCapture;
        set_blur_radius(blurRadius: number): void;
        set_scale_factor(scale: number): void;
        set_live_input(live: boolean): void;
        invalidate(): void;
    }

    export class GlassEffect {
        constructor();
        static new(tier: number): GlassEffect;
        set_tier(tier: number): void;
        set_clarity_mode(clarity: number): void;
        set_corner_radius(radius: number): void;
        set_corners(top: boolean, bottom: boolean): void;
        set_blur_radius(radius: number): void;
        set_blur_mix(blurMix: number): void;
        set_active_glow(activeGlow: number): void;
        set_opacity_factor(opacityFactor: number): void;
        set_paint_foreground(paintForeground: boolean): void;
        set_clip_rect(x: number, y: number, width: number, height: number): void;
        clear_clip_rect(): void;
        set_shared_backdrop(capture: BackdropCapture | null, offsetX: number, offsetY: number): void;
        clear_shared_backdrop(): void;
        set_pointer(x: number, y: number, active: number): void;
        set_scale_factor(scale: number): void;
        set_live_input(live: boolean): void;
        invalidate_cache(): void;
    }

    export class SpotlightEffect {
        constructor();
        static new(): SpotlightEffect;
        set_layout(
            pillCx: number, pillCy: number, pillHw: number, pillHh: number,
            b0x: number, b0r: number,
            b1x: number, b1r: number,
            b2x: number, b2r: number,
            b3x: number, b3r: number,
            metaballK: number,
        ): void;
        set_state(blurMix: number, opacityFactor: number, activeIdx: number, clarityMode: number): void;
        set_pointer(pointerX: number, active: number): void;
        set_scale_factor(scale: number): void;
    }

    export class RoundedEffect {
        constructor();
        static new(): RoundedEffect;
        update(
            x1: number, y1: number, x2: number, y2: number,
            radius: number, smoothing: number, borderWidth: number,
            borderR: number, borderG: number, borderB: number, borderA: number,
        ): void;
    }

    export class ShadowEffect {
        constructor();
        static new(): ShadowEffect;
        update(
            x1: number, y1: number, x2: number, y2: number,
            radius: number,
            offsetX: number, offsetY: number,
            blur: number, spread: number, opacity: number,
        ): void;
    }

    export class MagicLampEffect {
        constructor();
        static new(): MagicLampEffect;
        configure(
            side: number, sineMode: boolean,
            winX: number, winY: number, winW: number, winH: number,
            iconX: number, iconY: number, iconW: number, iconH: number,
            monW: number, monH: number,
        ): void;
        set_progress(k: number, j: number): void;
    }

    export function spring_eval(preset: number, tMs: number, initialVelocity: number): number;
    export function spring_duration_ms(preset: number): number;
    export function luma_sample_wallpaper(
        pathOrUri: string,
        stripFraction: number,
        prevLight: boolean,
    ): [boolean, number];
    export function get_shader_decls(shaderId: number): string;
    export function get_shader_body(shaderId: number): string;

    const Xde: {
        BackdropCapture: typeof BackdropCapture;
        GlassEffect: typeof GlassEffect;
        SpotlightEffect: typeof SpotlightEffect;
        RoundedEffect: typeof RoundedEffect;
        ShadowEffect: typeof ShadowEffect;
        MagicLampEffect: typeof MagicLampEffect;
        spring_eval: typeof spring_eval;
        spring_duration_ms: typeof spring_duration_ms;
        luma_sample_wallpaper: typeof luma_sample_wallpaper;
        get_shader_decls: typeof get_shader_decls;
        get_shader_body: typeof get_shader_body;
    };
    export default Xde;
}

declare module 'resource:///org/gnome/shell/*' {
    const mod: any;
    export default mod;
    export class Extension {
        path: string;
        uuid: string;
        constructor(metadata: any);
        enable(): void;
        disable(): void;
    }
    export const InjectionManager: any;
    export const AppIcon: any;
    export const FolderIcon: any;
    export const AppFolderDialog: any;
    export const BoxPointer: any;
    export const PopupAnimation: any;
    export const DashItemContainer: any;
    export const ControlsState: any;
    export const Workspace: any;
    export const WorkspaceBackground: any;
    export const WindowPreview: any;
    export const Button: any;
    export const PopupMenu: any;
    export const PopupSubMenu: any;
    export const PopupMenuManager: any;
    export const PopupMenuItem: any;
    export const PopupSeparatorMenuItem: any;
    export const PopupSubMenuMenuItem: any;
    export const QuickToggleMenu: any;
    export const Ornament: any;
    export const Slider: any;
    export const ensureActorVisibleInScrollView: any;
    export const getAppFavorites: any;
    export const getDefault: any;
    export const panel: any;
    export const overview: any;
    export const layoutManager: any;
    export const uiGroup: any;
    export const wm: any;
    export const screenShield: any;
    export const screenshotUI: any;
    export const messageTray: any;
    export const osdWindowManager: any;
    export const activateWindow: any;
    export const Urgency: any;
    export const State: any;
    export const modalCount: number;
    export const pushModal: any;
    export const popModal: any;
    export const notify: any;
    export const sessionMode: any;
    export const getIBusManager: any;
    export const getMixerControl: any;
}
