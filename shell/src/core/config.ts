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
export type IconStyleKey = 'default' | 'dark' | 'clear';
export type WindowControlsSide = 'left' | 'right';

const XDE_GTK_LAUNCH_BIN = '/usr/local/libexec/xde-gtk-launch';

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
    glassClarity: ClarityKey;
    glassClarityMode: GlassClarityMode;
    iconStyle: IconStyleKey;
    enableBluetoothCard: boolean;
    enablePointerSheen: boolean;
    enableDesktopIcons: boolean;
    enableSniTray: boolean;
    enableMagicLamp: boolean;
    magicLampDuration: number;
    windowCornerRadius: number;
    windowControlsSide: WindowControlsSide;
    enableLiveWallpaper: boolean;
    enableShakeCursor: boolean;
}

export class ConfigManager {
    private _settings: any | null = null;
    private _changedId = 0;
    private _listeners = new Set<(cfg: XdeConfig) => void>();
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
        const glassClarity: ClarityKey =
            rawClarity === 'clear' || rawClarity === 'frosted' ? rawClarity : 'balanced';
        const rawIcon = str('icon-style', 'default');
        const iconStyle: IconStyleKey =
            rawIcon === 'dark' || rawIcon === 'clear' ? rawIcon : 'default';
        const rawSide = str('window-controls-side', 'left');
        const windowControlsSide: WindowControlsSide = rawSide === 'right' ? 'right' : 'left';

        return {
            reduceMotion: bool('reduce-motion', false),
            compact: str('visual-profile', 'standard') === 'compact',
            enableDock: bool('enable-dock', true),
            dockIconSize: int('dock-icon-size', 36),
            dockIntellihide: bool('dock-intellihide', false),
            dockMagnification: bool('dock-magnification', false),
            glassClarity,
            glassClarityMode: bool('reduce-transparency', false) ? GlassClarityMode.Opaque : clarityKeyToMode(glassClarity),
            iconStyle,
            enableBluetoothCard: bool('enable-bluetooth-card', true),
            enablePointerSheen: bool('enable-pointer-sheen', false),
            enableDesktopIcons: bool('enable-desktop-icons', true),
            enableSniTray: bool('enable-sni-tray', true),
            enableMagicLamp: bool('enable-magic-lamp', true),
            magicLampDuration: int('magic-lamp-duration', metrics.lampMs),
            windowCornerRadius: int('window-corner-radius', 20),
            windowControlsSide,
            enableLiveWallpaper: bool('enable-live-wallpaper', false),
            enableShakeCursor: bool('enable-shake-cursor', false),
        };
    }

    public setClarity(clarity: ClarityKey): void {
        if (this._settings?.settings_schema?.has_key?.('glass-clarity-mode')) {
            this._settings.set_string('glass-clarity-mode', clarity);
        } else {
            this.current = {
                ...this.current,
                glassClarity: clarity,
                glassClarityMode: clarityKeyToMode(clarity),
            };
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
