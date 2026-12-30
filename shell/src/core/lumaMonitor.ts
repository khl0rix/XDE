import { isActorAlive, trackActor } from './actorSafe.js';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { EventHub } from './eventHub.js';
import { sampleWallpaperLumaNative } from './native.js';

try {
    Gio._promisify(Shell.Screenshot.prototype, 'pick_color');
} catch { /* already promisified */ }

/**
 * Event-Driven Adaptive Top-Bar Luminance Monitor (Zero Idle Polling):
 *
 * - Primary path: instant native Rust BT.709 top-strip wallpaper analysis (<20ms on wallpaper change).
 * - Bright-window parity (`apple-polish` `_patchAdaptivePanelTheme`): when a window is focused or
 *   restacked near the top 28px bar, runs a single debounced 5-point top-edge luminance sample with
 *   hysteresis (`>= 0.56` light / `<= 0.48` dark) and 0 permanent background timers.
 */
export class LumaMonitor {
    private _bgSettings: any;
    private _ifaceSettings: any;
    private _screenshot: any = null;
    private _signals: Array<{ obj: any; id: number }> = [];
    private _unsubs: Array<() => void> = [];
    private _isLightBg = false;
    private _wallpaperIsLight = false;
    private _sampling = false;
    private _debounceId = 0;
    private _destroyed = false;
    private _onThemeChange?: (isLight: boolean) => void;

    constructor(hub: EventHub, onThemeChange?: (isLight: boolean) => void) {
        this._onThemeChange = onThemeChange;
        trackActor(Main.panel);
        this._bgSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.background' });
        this._ifaceSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.interface' });
        try { this._screenshot = new Shell.Screenshot(); } catch { this._screenshot = null; }

        const resampleWallpaper = () => {
            this._sampleWallpaper();
            this._queueTopEdgeSample(220);
        };
        this._bind(this._bgSettings, 'changed::primary-color', resampleWallpaper);
        this._bind(this._bgSettings, 'changed::picture-options', resampleWallpaper);
        this._bind(this._bgSettings, 'changed::picture-uri', resampleWallpaper);
        this._bind(this._bgSettings, 'changed::picture-uri-dark', resampleWallpaper);
        this._bind(this._ifaceSettings, 'changed::color-scheme', resampleWallpaper);
        this._bind(global.display, 'restacked', () => this._queueTopEdgeSample(240));
        this._bind(global.workspace_manager, 'active-workspace-changed', () => this._queueTopEdgeSample(200));

        this._unsubs.push(
            hub.on('overview-showing', () => this._applyLightState(false)),
            hub.on('overview-hidden', () => {
                this._applyLightState(this._wallpaperIsLight);
                this._queueTopEdgeSample(180);
            }),
            hub.on('fullscreen-changed', () => this._syncPanelState()),
            hub.on('focus-window', () => {
                this._syncPanelState();
                this._queueTopEdgeSample(180);
            }),
        );

        this._sampleWallpaper();
    }

    public setThemeChangeHandler(fn: (isLight: boolean) => void): void {
        this._onThemeChange = fn;
    }

    public get isLightBg(): boolean {
        return this._isLightBg;
    }

    private _bind(obj: any, sig: string, fn: () => void): void {
        if (!obj?.connect) return;
        this._signals.push({ obj, id: obj.connect(sig, fn) });
    }

    private _activeWallpaperUri(): string {
        const scheme = this._ifaceSettings.get_string('color-scheme') || '';
        const key = scheme === 'prefer-dark' ? 'picture-uri-dark' : 'picture-uri';
        return (
            this._bgSettings.get_string(key) ||
            this._bgSettings.get_string('picture-uri') ||
            ''
        );
    }

    private _sampleWallpaper(): void {
        const uri = this._activeWallpaperUri();
        if (!uri || this._bgSettings.get_string('picture-options') === 'none') {
            const color = this._bgSettings.get_string('primary-color');
            const rgb = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color);
            if (rgb) {
                const luma = (parseInt(rgb[1], 16) * 0.2126 + parseInt(rgb[2], 16) * 0.7152
                    + parseInt(rgb[3], 16) * 0.0722) / 255;
                this._wallpaperIsLight = luma >= (this._wallpaperIsLight ? 0.48 : 0.56);
            }
            this._syncPanelState();
            return;
        }
        const { isLight, luma } = sampleWallpaperLumaNative(uri, this._wallpaperIsLight);
        if (luma >= 0)
            this._wallpaperIsLight = isLight;
        this._syncPanelState();
    }

    private _queueTopEdgeSample(delayMs = 180): void {
        if (this._destroyed || !this._screenshot)
            return;
        if (this._debounceId) {
            GLib.source_remove(this._debounceId);
            this._debounceId = 0;
        }
        this._debounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._debounceId = 0;
            this._sampleTopEdgeAsync().catch(() => {});
            return GLib.SOURCE_REMOVE;
        });
    }

    private async _sampleTopEdgeAsync(): Promise<void> {
        if (this._destroyed || this._sampling || !this._screenshot)
            return;
        if (Main.screenShield?.locked)
            return;
        const panel = Main.panel;
        if (
            !panel ||
            !panel.visible ||
            Main.overview.visible ||
            panel.has_style_class_name('macos-fullscreen-panel-black') ||
            panel.has_style_class_name('macos-fullscreen-panel-revealed')
        ) {
            this._applyLightState(false);
            return;
        }
        const mon = Main.layoutManager?.primaryMonitor;
        if (!mon || mon.width < 100)
            return;

        // Only spend a GPU color pick if a visible window is near the top bar; otherwise rely on 0-GPU Rust wallpaper luma!
        const panelH = Math.max(28, panel.height || 28);
        const ws = global.workspace_manager?.get_active_workspace?.();
        const nearTop = (ws?.list_windows?.() ?? []).some((w: any) => {
            if (!w || w.minimized || w.get_monitor?.() !== mon.index) return false;
            const r = w.get_frame_rect?.();
            return Boolean(r && r.y <= mon.y + panelH + 6 && r.width > 120);
        });
        if (!nearTop) {
            this._applyLightState(this._wallpaperIsLight);
            return;
        }

        this._sampling = true;
        try {
            const fracs = [0.08, 0.28, 0.50, 0.72, 0.90];
            let sum = 0;
            let count = 0;
            const py = Math.round(mon.y + 2);
            for (const f of fracs) {
                if (this._destroyed) return;
                const px = Math.round(mon.x + mon.width * f);
                const [color] = await this._screenshot.pick_color(px, py);
                if (!color) continue;
                sum += (0.2126 * color.red + 0.7152 * color.green + 0.0722 * color.blue) / 255.0;
                count++;
            }
            if (count > 0 && !this._destroyed) {
                const avg = sum / count;
                if (!this._isLightBg && avg >= 0.56)
                    this._applyLightState(true);
                else if (this._isLightBg && avg <= 0.48)
                    this._applyLightState(false);
            }
        } catch {
            // ignore transient pick_color error
        } finally {
            this._sampling = false;
        }
    }

    public _syncPanelState(): void {
        const panel = Main.panel;
        if (!isActorAlive(panel))
            return;
        if (
            Main.overview.visible ||
            panel.has_style_class_name('macos-fullscreen-panel-black') ||
            panel.has_style_class_name('macos-fullscreen-panel-revealed')
        ) {
            this._applyLightState(false);
            return;
        }
        this._applyLightState(this._wallpaperIsLight);
    }

    private _applyLightState(light: boolean): void {
        const panel = Main.panel;
        if (!isActorAlive(panel) || this._isLightBg === light)
            return;
        this._isLightBg = light;
        if (light)
            panel.add_style_class_name('macos-panel-light-bg');
        else
            panel.remove_style_class_name('macos-panel-light-bg');
        this._onThemeChange?.(light);
    }

    public destroy(): void {
        this._destroyed = true;
        if (this._debounceId) {
            GLib.source_remove(this._debounceId);
            this._debounceId = 0;
        }
        for (const u of this._unsubs) u();
        this._unsubs = [];
        for (const { obj, id } of this._signals) {
            try {
                obj.disconnect(id);
            } catch {
                // ignore
            }
        }
        this._signals = [];
        this._screenshot = null;
        Main.panel?.remove_style_class_name('macos-panel-light-bg');
    }
}
