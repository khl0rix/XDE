import { metrics } from "./metrics.js";
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export const enum MaterialTier {
    CrystalClearLens = 0,
    CapsuleLiquidGlass = 1,
    FrostedLiquidGlass = 2,
    DeepAtmosphericGlass = 3,
    AdaptiveWindowGlass = 4,
}

export const enum GlassClarityMode {
    UltraClear = 0,
    BalancedClear = 1,
    Frosted = 2,
    Opaque = 3,
}

export type ClarityKey = 'clear' | 'balanced' | 'frosted';
export type IconStyleKey = 'default' | 'dark' | 'clear' | 'tinted';
export type DockStackSortKey = 'date-added' | 'date-modified' | 'date-created' | 'name' | 'kind';
export type DockStackViewKey = 'automatic' | 'fan' | 'grid' | 'list';
export type DockStackDisplayKey = 'stack' | 'folder';
export type WindowControlsSide = 'left' | 'right';
export type TitlebarDoubleClickAction = 'zoom' | 'fill' | 'minimize' | 'none';
export type GreenButtonAction = 'fullscreen' | 'zoom';

const XDE_GTK_LAUNCH_BIN = GLib.getenv('XDE_GTK_LAUNCH_BIN') ?? '/usr/local/libexec/xde-gtk-launch';

/**
 * Spawns a native GTK3/GTK4/Libadwaita app command through XDE's private `bwrap` GTK CSS mount
 * wrapper whenever available, falling back cleanly in headless/uninstalled runs.
 */
export function spawnManagedGtkApp(commandLine: string): void {
    try {
        const useWrapper = GLib.file_test(XDE_GTK_LAUNCH_BIN, GLib.FileTest.IS_EXECUTABLE);
        GLib.spawn_command_line_async(useWrapper ? `${XDE_GTK_LAUNCH_BIN} ${commandLine}` : commandLine);
    } catch { /* ignore */ }
}

export function spawnManagedGtkArgv(argv: string[]): void {
    try {
        const useWrapper = GLib.file_test(XDE_GTK_LAUNCH_BIN, GLib.FileTest.IS_EXECUTABLE);
        const full = useWrapper ? [XDE_GTK_LAUNCH_BIN, ...argv] : argv;
        GLib.spawn_async(null, full, null, GLib.SpawnFlags.SEARCH_PATH, null);
    } catch { /* ignore */ }
}

export function clarityKeyToMode(k: ClarityKey): GlassClarityMode {
    if (k === 'clear') return GlassClarityMode.UltraClear;
    if (k === 'frosted') return GlassClarityMode.Frosted;
    return GlassClarityMode.BalancedClear;
}

/**
 * macOS 27 continuous Liquid Glass transparency (`glass-tint`, 0 = ultra-clear,
 * 1 = fully tinted). The legacy three-step `glass-clarity-mode` preset maps onto
 * fixed points of the slider so existing users keep their chosen look, and the
 * slider writes back the nearest preset so rolling back to an older XDE (which
 * only knows the preset) lands on the closest step instead of resetting.
 */
export function clarityKeyToTint(k: ClarityKey): number {
    if (k === 'clear') return 0.05;
    if (k === 'frosted') return 0.75;
    return 0.35;
}

export function tintToClarityKey(tint: number): ClarityKey {
    // Midpoints between the preset points 0.05 / 0.35 / 0.75.
    if (tint < 0.2) return 'clear';
    if (tint > 0.55) return 'frosted';
    return 'balanced';
}

export function clampGlassTint(v: number): number {
    return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.35;
}

/** Animation Softness slider value, 0 = firm … 1 = loose (default 0.5). */
export function clampAnimationSoftness(v: number): number {
    return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.5;
}

export interface WindowCornerOverride {
    readonly padding: { readonly left: number; readonly right: number; readonly top: number; readonly bottom: number };
}

export const GLASS_WINDOW_WHITELIST: ReadonlySet<string> = new Set([
    'org.gnome.Nautilus',
    'org.gnome.Settings',
    'org.gnome.Ptyxis',
    'org.gnome.Ptyxis.Devel',
    'ptyxis',
    'Ptyxis',
    'org.gnome.TextEditor',
    'org.gnome.Calculator',
    'org.gnome.Papers',
    'org.gnome.DiskUtility',
    'org.gnome.Logs',
    'xdg-desktop-portal-gnome',
    'xdg-desktop-portal-gtk',
    'org.gnome.FileRoller',
    'org.gnome.Software',
    'org.gnome.Calendar',
    'org.gnome.clocks',
    'org.gnome.Evince',
    'org.gnome.Loupe',
    'org.gnome.Shell.Extensions',
    'org.gnome.SystemMonitor',
    'org.gnome.Weather',
    'org.gnome.Characters',
    'org.gnome.Contacts',
    'org.gnome.baobab',
    'org.gnome.Snapshot',
    'org.gnome.Music',
    'org.gnome.Zenity',
    'org.gnome.Tecla',
    'net.nokyan.Resources',
]);

export const ROUNDED_CORNER_BLACKLIST: ReadonlySet<string> = new Set([
    'Waydroid',
    'waydroid.com.android.vending',
]);

export const CUSTOM_WINDOW_OVERRIDES: Readonly<Record<string, WindowCornerOverride>> = {
    'com.openai.ChatGPT': { padding: { left: 0, right: 0, top: 0, bottom: 0 } },
    ChatGPT: { padding: { left: 0, right: 0, top: 0, bottom: 0 } },
    wechat: { padding: { left: 0, right: 0, top: 0, bottom: 0 } },
    WeChat: { padding: { left: 0, right: 0, top: 0, bottom: 0 } },
    'comfyui-desktop-2': { padding: { left: 2, right: 2, top: 2, bottom: 2 } },
    ComfyUI: { padding: { left: 2, right: 2, top: 2, bottom: 2 } },
    'comfy-desktop': { padding: { left: 2, right: 2, top: 2, bottom: 2 } },
    antigravity: { padding: { left: 2, right: 2, top: 2, bottom: 0 } },
    Antigravity: { padding: { left: 2, right: 2, top: 2, bottom: 0 } },
};

export interface XdeConfig {
    reduceMotion: boolean;
    compact: boolean;
    enableDock: boolean;
    dockIconSize: number;
    dockIntellihide: boolean;
    dockMagnification: boolean;
    dockMagnificationSize: number;
    dockAnimateOpening: boolean;
    dockShowIndicators: boolean;
    dockShowTooltips: boolean;
    glassClarity: ClarityKey;
    glassClarityMode: GlassClarityMode;
    /** Continuous macOS 27 glass tint, 0 = ultra-clear … 1 = fully tinted. */
    glassTint: number;
    /** Animation Softness, 0 = firm … 0.5 = calibrated default … 1 = loose. */
    animationSoftness: number;
    iconStyle: IconStyleKey;
    /** Tinted-icon colour: '' follows the system accent, else #rrggbb / accent name. */
    iconTintColor: string;
    /** macOS: minimized windows get a thumbnail slot right of the separator. */
    dockMinimizeToSlot: boolean;
    dockDownloadsStack: boolean;
    dockStackSort: DockStackSortKey;
    dockStackView: DockStackViewKey;
    dockStackDisplay: DockStackDisplayKey;
    enableBluetoothCard: boolean;
    enablePointerSheen: boolean;
    enableDesktopIcons: boolean;
    enableSniTray: boolean;
    enableMagicLamp: boolean;
    magicLampDuration: number;
    windowCornerRadius: number;
    windowControlsSide: WindowControlsSide;
    titlebarDoubleClickAction: TitlebarDoubleClickAction;
    tileMargins: boolean;
    greenButtonAction: GreenButtonAction;
    fullscreenOwnWorkspace: boolean;
    enableLiveWallpaper: boolean;
    enableShakeCursor: boolean;
}

export class ConfigManager {
    private _settings: any | null = null;
    private _changedId = 0;
    private _listeners = new Set<(cfg: XdeConfig) => void>();
    // Slider value kept locally only when the installed schema predates
    // `glass-tint` (degraded mode); normally the dconf key is authoritative.
    private _localGlassTint: number | null = null;
    // Same degraded-mode fallback for `animation-softness`.
    private _localAnimationSoftness: number | null = null;
    public current: XdeConfig;

    constructor(schemaDirPath?: string) {
        this._settings = this._loadSettings(schemaDirPath);
        this.current = this._readAll();
        if (this._settings) {
            this._changedId = this._settings.connect('changed', (_settings: any, key: string) => {
                if (key === 'desktop-positions') return;
                this.current = this._readAll();
                this._emit();
            });
        }
    }

    public get rawSettings(): any | null {
        return this._settings;
    }

    private _emit(): void {
        for (const fn of this._listeners) {
            try {
                fn(this.current);
            } catch (e) {
                console.warn(`[XDE] config listener error: ${e}`);
            }
        }
    }

    private _loadSettings(schemaDirPath?: string): any | null {
        try {
            if (schemaDirPath && GLib.file_test(schemaDirPath, GLib.FileTest.IS_DIR)) {
                const src = Gio.SettingsSchemaSource.new_from_directory(
                    schemaDirPath,
                    Gio.SettingsSchemaSource.get_default(),
                    false,
                );
                const schema = src?.lookup('org.xde.desktop', true);
                if (schema)
                    return new Gio.Settings({ settings_schema: schema });
            }
            const defSrc = Gio.SettingsSchemaSource.get_default();
            const schema = defSrc?.lookup('org.xde.desktop', true);
            if (schema)
                return new Gio.Settings({ settings_schema: schema });
        } catch (e) {
            console.warn(`[XDE] Falling back to built-in config defaults: ${e}`);
        }
        return null;
    }

    private _readAll(): XdeConfig {
        const s = this._settings;
        const has = (k: string): boolean => {
            try { return Boolean(s?.settings_schema?.has_key?.(k)); } catch { return false; }
        };
        const bool = (k: string, def: boolean): boolean => (s && has(k) ? Boolean(s.get_boolean(k)) : def);
        const int = (k: string, def: number): number => (s && has(k) ? Number(s.get_int(k)) : def);
        const str = (k: string, def: string): string => (s && has(k) ? String(s.get_string(k)) : def);

        const rawClarity = str('glass-clarity-mode', 'balanced');
        const presetClarity: ClarityKey =
            rawClarity === 'clear' || rawClarity === 'frosted' ? rawClarity : 'balanced';
        // Back-compat: only trust `glass-tint` once the user has actually set it
        // (get_user_value is null while the key still holds its schema default);
        // before that, derive the slider position from the legacy preset so an
        // existing clear/frosted choice is not silently reset to 0.35.
        let glassTint = clarityKeyToTint(presetClarity);
        let tintIsUserSet = false;
        if (s && has('glass-tint')) {
            try {
                if (s.get_user_value('glass-tint') != null) {
                    glassTint = clampGlassTint(Number(s.get_double('glass-tint')));
                    tintIsUserSet = true;
                }
            } catch { /* fall through to the preset mapping */ }
        } else if (this._localGlassTint !== null) {
            glassTint = this._localGlassTint;
            tintIsUserSet = true;
        }
        const glassClarity: ClarityKey = tintIsUserSet ? tintToClarityKey(glassTint) : presetClarity;
        const rawIcon = str('icon-style', 'default');
        const iconStyle: IconStyleKey =
            rawIcon === 'dark' || rawIcon === 'clear' || rawIcon === 'tinted' ? rawIcon : 'default';
        const rawStackSort = str('dock-stack-sort', 'date-added');
        const dockStackSort: DockStackSortKey =
            rawStackSort === 'date-modified' || rawStackSort === 'date-created' ||
            rawStackSort === 'name' || rawStackSort === 'kind' ? rawStackSort : 'date-added';
        const rawStackView = str('dock-stack-view', 'automatic');
        const dockStackView: DockStackViewKey =
            rawStackView === 'fan' || rawStackView === 'grid' || rawStackView === 'list'
                ? rawStackView : 'automatic';
        const rawDbl = str('titlebar-double-click-action', 'zoom');
        const titlebarDoubleClickAction: TitlebarDoubleClickAction =
            rawDbl === 'fill' || rawDbl === 'minimize' || rawDbl === 'none' ? rawDbl : 'zoom';
        const rawSide = str('window-controls-side', 'left');
        const windowControlsSide: WindowControlsSide = rawSide === 'right' ? 'right' : 'left';
        // Degraded mode: installed schema predates `animation-softness`, so
        // the slider position lives in memory for the session (like tint).
        const animationSoftness = s && has('animation-softness')
            ? clampAnimationSoftness(Number(s.get_double('animation-softness')))
            : (this._localAnimationSoftness ?? 0.5);

        return {
            reduceMotion: bool('reduce-motion', false),
            compact: str('visual-profile', 'standard') === 'compact',
            enableDock: bool('enable-dock', true),
            dockIconSize: Math.max(24, Math.min(96, int('dock-icon-size', 48))),
            dockIntellihide: bool('dock-intellihide', false),
            dockMagnification: bool('dock-magnification', true),
            dockMagnificationSize: Math.max(36, Math.min(128, int('dock-magnification-size', 82))),
            dockAnimateOpening: bool('dock-animate-opening', true),
            dockShowIndicators: bool('dock-show-indicators', true),
            dockShowTooltips: bool('dock-show-tooltips', true),
            glassClarity,
            glassTint,
            animationSoftness,
            glassClarityMode: bool('reduce-transparency', false) ? GlassClarityMode.Opaque : clarityKeyToMode(glassClarity),
            iconStyle,
            iconTintColor: str('icon-tint-color', ''),
            dockMinimizeToSlot: bool('dock-minimize-to-slot', true),
            dockDownloadsStack: bool('dock-downloads-stack', true),
            dockStackSort,
            dockStackView,
            dockStackDisplay: str('dock-stack-display', 'stack') === 'folder' ? 'folder' : 'stack',
            enableBluetoothCard: bool('enable-bluetooth-card', true),
            enablePointerSheen: bool('enable-pointer-sheen', false),
            enableDesktopIcons: bool('enable-desktop-icons', true),
            enableSniTray: bool('enable-sni-tray', true),
            enableMagicLamp: bool('enable-magic-lamp', true),
            magicLampDuration: int('magic-lamp-duration', metrics.lampMs),
            windowCornerRadius: int('window-corner-radius', 16),
            windowControlsSide,
            titlebarDoubleClickAction,
            tileMargins: bool('tile-margins', true),
            greenButtonAction: str('green-button-action', 'fullscreen') === 'zoom' ? 'zoom' : 'fullscreen',
            fullscreenOwnWorkspace: bool('fullscreen-own-workspace', true),
            enableLiveWallpaper: bool('enable-live-wallpaper', false),
            enableShakeCursor: bool('enable-shake-cursor', false),
        };
    }

    public setClarity(clarity: ClarityKey): void {
        this.setGlassTint(clarityKeyToTint(clarity));
    }

    /**
     * Writes the continuous tint and keeps the legacy preset key synced to the
     * nearest step (clear/balanced/frosted) so an older XDE still sees a sane
     * value. Tint is written first: the `changed` handler re-reads both keys,
     * and the user-set tint wins over the preset during that re-read.
     */
    public setGlassTint(value: number): void {
        const tint = clampGlassTint(value);
        const clarity = tintToClarityKey(tint);
        const schema = this._settings?.settings_schema;
        const hasTint = Boolean(schema?.has_key?.('glass-tint'));
        const hasClarity = Boolean(schema?.has_key?.('glass-clarity-mode'));
        if (hasTint) {
            this._localGlassTint = null;
            this._settings.set_double('glass-tint', tint);
            if (hasClarity && this._settings.get_string('glass-clarity-mode') !== clarity)
                this._settings.set_string('glass-clarity-mode', clarity);
            // If neither write changed anything dconf emits no `changed`, but
            // listeners (slider UI, glass) still expect the current value.
            if (this.current.glassTint !== tint) {
                this.current = this._readAll();
                this._emit();
            }
        } else if (hasClarity) {
            // Installed schema predates `glass-tint`: persist the nearest preset
            // and keep the exact slider position for this session.
            this._localGlassTint = tint;
            if (this._settings.get_string('glass-clarity-mode') !== clarity)
                this._settings.set_string('glass-clarity-mode', clarity);
            this.current = this._readAll();
            this._emit();
        } else {
            this._localGlassTint = tint;
            this.current = {
                ...this.current,
                glassTint: tint,
                glassClarity: clarity,
                glassClarityMode: this.current.glassClarityMode === GlassClarityMode.Opaque
                    ? GlassClarityMode.Opaque
                    : clarityKeyToMode(clarity),
            };
            this._emit();
        }
    }

    /**
     * Writes the Softness slider value. With a current schema the dconf key
     * is authoritative and the `changed` handler re-reads + emits (extension
     * syncs it into animationPolicy, so dragging retunes springs live);
     * with an older schema the value is kept locally for the session.
     */
    public setAnimationSoftness(value: number): void {
        const softness = clampAnimationSoftness(value);
        if (this._settings?.settings_schema?.has_key?.('animation-softness')) {
            this._localAnimationSoftness = null;
            this._settings.set_double('animation-softness', softness);
            // No dconf `changed` when the value is unchanged; listeners
            // (slider UI) still expect the current value to be confirmed.
            if (this.current.animationSoftness !== softness) {
                this.current = this._readAll();
                this._emit();
            }
        } else {
            this._localAnimationSoftness = softness;
            this.current = { ...this.current, animationSoftness: softness };
            this._emit();
        }
    }

    public setIconStyle(style: IconStyleKey): void {
        if (this._settings?.settings_schema?.has_key?.('icon-style')) {
            this._settings.set_string('icon-style', style);
        } else {
            this.current = { ...this.current, iconStyle: style };
            this._emit();
        }
    }

    public setIconTintColor(color: string): void {
        this._setKey('icon-tint-color',
            s => s.set_string('icon-tint-color', color),
            { iconTintColor: color });
    }

    public setDockIconSize(size: number): void {
        const clamped = Math.max(24, Math.min(96, Math.round(size)));
        this._setKey('dock-icon-size',
            s => s.set_int('dock-icon-size', clamped),
            { dockIconSize: clamped });
    }

    public setDockIntellihide(on: boolean): void {
        this._setKey('dock-intellihide',
            s => s.set_boolean('dock-intellihide', on),
            { dockIntellihide: on });
    }

    public setDockMagnification(on: boolean): void {
        this._setKey('dock-magnification',
            s => s.set_boolean('dock-magnification', on),
            { dockMagnification: on });
    }

    public setDockMagnificationSize(size: number): void {
        const clamped = Math.max(36, Math.min(128, Math.round(size)));
        this._setKey('dock-magnification-size',
            s => s.set_int('dock-magnification-size', clamped),
            { dockMagnificationSize: clamped });
    }

    public setDockAnimateOpening(on: boolean): void {
        this._setKey('dock-animate-opening',
            s => s.set_boolean('dock-animate-opening', on),
            { dockAnimateOpening: on });
    }

    public setDockShowIndicators(on: boolean): void {
        this._setKey('dock-show-indicators',
            s => s.set_boolean('dock-show-indicators', on),
            { dockShowIndicators: on });
    }

    public setDockShowTooltips(on: boolean): void {
        this._setKey('dock-show-tooltips',
            s => s.set_boolean('dock-show-tooltips', on),
            { dockShowTooltips: on });
    }

    public setEnableMagicLamp(on: boolean): void {
        this._setKey('enable-magic-lamp',
            s => s.set_boolean('enable-magic-lamp', on),
            { enableMagicLamp: on });
    }

    public setDockMinimizeToSlot(on: boolean): void {
        this._setKey('dock-minimize-to-slot',
            s => s.set_boolean('dock-minimize-to-slot', on),
            { dockMinimizeToSlot: on });
    }

    public setDockDownloadsStack(on: boolean): void {
        this._setKey('dock-downloads-stack',
            s => s.set_boolean('dock-downloads-stack', on),
            { dockDownloadsStack: on });
    }

    public setDockStackSort(sort: DockStackSortKey): void {
        this._setKey('dock-stack-sort',
            s => s.set_string('dock-stack-sort', sort),
            { dockStackSort: sort });
    }

    public setDockStackView(view: DockStackViewKey): void {
        this._setKey('dock-stack-view',
            s => s.set_string('dock-stack-view', view),
            { dockStackView: view });
    }

    public setDockStackDisplay(display: DockStackDisplayKey): void {
        this._setKey('dock-stack-display',
            s => s.set_string('dock-stack-display', display),
            { dockStackDisplay: display });
    }

    /**
     * Switches XDE window button placement (`left` = `close,minimize,maximize:`,
     * `right` = `:minimize,maximize,close`). Only writes `org.gnome.desktop.wm.preferences`
     * when running under XDE's isolated `DCONF_PROFILE=xde` so Ubuntu's shared dconf DB is never modified!
     */
    public setWindowControlsSide(side: WindowControlsSide): void {
        if (this._settings?.settings_schema?.has_key?.('window-controls-side')) {
            this._settings.set_string('window-controls-side', side);
        } else {
            this.current = { ...this.current, windowControlsSide: side };
            this._emit();
        }
        this.syncIsolatedButtonLayout(side);
    }

    public syncIsolatedButtonLayout(side: WindowControlsSide = this.current.windowControlsSide): void {
        const profile = GLib.getenv('DCONF_PROFILE') ?? '';
        const isIsolated = profile === 'xde' || profile.includes('/xde');
        if (!isIsolated)
            return;
        try {
            const wmPrefs = new Gio.Settings({ schema_id: 'org.gnome.desktop.wm.preferences' });
            const desired = side === 'right' ? ':minimize,maximize,close' : 'close,minimize,maximize:';
            if (wmPrefs.get_string('button-layout') !== desired)
                wmPrefs.set_string('button-layout', desired);
        } catch { /* ignore */ }
    }

    /**
     * Mirrors the macOS title-bar double-click setting onto Mutter's
     * `action-double-click-titlebar` (zoom/fill both map to toggle-maximize:
     * XDE's Zoom is Fill-sized, see windowTiling). Isolated profile only,
     * same guard as the button layout.
     */
    public syncIsolatedTitlebarAction(): void {
        const profile = GLib.getenv('DCONF_PROFILE') ?? '';
        if (!(profile === 'xde' || profile.includes('/xde')))
            return;
        try {
            const wmPrefs = new Gio.Settings({ schema_id: 'org.gnome.desktop.wm.preferences' });
            const action = this.current.titlebarDoubleClickAction;
            const desired = action === 'minimize' ? 'minimize'
                : action === 'none' ? 'none' : 'toggle-maximize';
            if (wmPrefs.get_string('action-double-click-titlebar') !== desired)
                wmPrefs.set_string('action-double-click-titlebar', desired);
        } catch { /* ignore */ }
    }

    private _setKey(key: string, write: (s: any) => void, local: Partial<XdeConfig>): void {
        if (this._settings?.settings_schema?.has_key?.(key)) {
            write(this._settings);
        } else {
            this.current = { ...this.current, ...local };
            this._emit();
        }
    }

    public setTitlebarDoubleClickAction(action: TitlebarDoubleClickAction): void {
        this._setKey('titlebar-double-click-action',
            s => s.set_string('titlebar-double-click-action', action),
            { titlebarDoubleClickAction: action });
        this.syncIsolatedTitlebarAction();
    }

    public setTileMargins(on: boolean): void {
        this._setKey('tile-margins', s => s.set_boolean('tile-margins', on),
            { tileMargins: on });
    }

    public setGreenButtonAction(action: GreenButtonAction): void {
        this._setKey('green-button-action',
            s => s.set_string('green-button-action', action),
            { greenButtonAction: action });
    }

    public onChange(fn: (cfg: XdeConfig) => void): () => void {
        this._listeners.add(fn);
        return () => this._listeners.delete(fn);
    }

    public destroy(): void {
        if (this._settings && this._changedId) {
            this._settings.disconnect(this._changedId);
            this._changedId = 0;
        }
        this._listeners.clear();
        this._settings = null;
    }
}
