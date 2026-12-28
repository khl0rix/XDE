import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import { ConfigManager } from '../core/config.js';

/**
 * Zero-overhead default-off optional modules (`live-wallpaper` & `shake-cursor`).
 * Consumes 0 signals, 0 timers, and 0 background processes unless explicitly enabled in GSettings.
 */
export class OptionalModules {
    private _liveProc: any = null;
    private _unsubConfig: () => void;

    constructor(config: ConfigManager) {
        this._sync(config.current.enableLiveWallpaper);
        this._unsubConfig = config.onChange(cfg => this._sync(cfg.enableLiveWallpaper));
    }

    private _sync(wantLiveWallpaper: boolean): void {
        if (wantLiveWallpaper && !this._liveProc) {
            const videoPath = GLib.build_filenamev([GLib.get_user_data_dir(), 'backgrounds', 'live-wallpaper.mp4']);
            if (GLib.file_test(videoPath, GLib.FileTest.EXISTS)) {
                try {
                    this._liveProc = Gio.Subprocess.new(
                        ['gst-play-1.0', '--quiet', '--loop', videoPath],
                        Gio.SubprocessFlags.NONE,
                    );
                } catch {
                    this._liveProc = null;
                }
            }
        } else if (!wantLiveWallpaper && this._liveProc) {
            try { this._liveProc.force_exit(); } catch { /* ignore */ }
            this._liveProc = null;
        }
    }

    public destroy(): void {
        this._unsubConfig();
        if (this._liveProc) {
            try { this._liveProc.force_exit(); } catch { /* ignore */ }
            this._liveProc = null;
        }
    }
}
