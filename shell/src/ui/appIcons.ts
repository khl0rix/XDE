import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';
import { AppIcon, FolderIcon } from 'resource:///org/gnome/shell/ui/appDisplay.js';
import { AppIcon as SwitcherAppIcon } from 'resource:///org/gnome/shell/ui/altTab.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// Desktop shortcuts and notifications use GIcons directly, bypassing Shell.App.
export function cachedApplicationIcon(desktopId: string | undefined): any | null {
    if (!desktopId || desktopId.includes('/')) return null;
    const cache = GLib.getenv('MACOS_ICON_DIR') ??
        GLib.build_filenamev([GLib.get_user_cache_dir(), 'xde', 'app-icons']);
    const id = desktopId.endsWith('.desktop') ? desktopId : desktopId + '.desktop';
    const file = Gio.File.new_for_path(GLib.build_filenamev([cache, 'by-id', id]));
    // Use the content hash as the texture key when an alias changes style.
    try {
        const info = file.query_info('standard::symlink-target', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        const target = info.get_symlink_target();
        if (target && /^\.\.\/[0-9a-f]{64}\.png$/.test(target))
            return new Gio.FileIcon({ file: Gio.File.new_for_path(cache).get_child(target.slice(3)) });
    } catch { /* A new application may still be rendering. */ }
    return null;
}

function norm(s: string | null | undefined): string {
    return (s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/**
 * Global XDE adaptive superellipse icon resolver.
 * Reads `~/.cache/xde/app-icons/index.json` (generated in ~1.5-37ms by Rust `xde-icons`).
 */
export class AppIconsManager {
    private _dir: any;
    private _indexFile: any;
    private _files = new Map<string, string>();
    private _icons = new Map<string, any>();
    private _fallbackGear: any | null = null;
    private _origCreateIcon: any = null;
    private _monitor: any | null = null;
    private _monitorId = 0;
    private _reloadTimerId = 0;
    private _onReload?: () => void;

    constructor(onReload?: () => void) {
        this._onReload = onReload;
        const path = GLib.getenv('MACOS_ICON_DIR') ??
            GLib.build_filenamev([GLib.get_user_cache_dir(), 'xde', 'app-icons']);
        this._dir = Gio.File.new_for_path(path);
        this._indexFile = this._dir.get_child('index.json');

        this._loadIndex();
        this._installOverride();
        this._watchDirectory();
        this._refreshExisting();
    }

    public get iconDirPath(): string {
        return this._dir.get_path() ?? '';
    }

    private _loadFileIcon(basename: string): any | null {
        const file = this._dir.get_child(basename);
        const type = file.query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        return type === Gio.FileType.REGULAR ? new Gio.FileIcon({ file }) : null;
    }

    private _loadIndex(): void {
        try {
            const [, encoded] = this._indexFile.load_contents(null);
            const parsed = JSON.parse(new TextDecoder().decode(encoded)) as Record<string, unknown>;
            this._files.clear();
            this._icons.clear();
            for (const [id, basename] of Object.entries(parsed)) {
                if (id.endsWith('.desktop') && typeof basename === 'string' && /^[a-f0-9]{64}\.png$/.test(basename)) {
                    this._files.set(id, basename);
                }
            }
        } catch (e) {
            console.warn(`[XDE AppIcons] index load skipped: ${e}`);
        }
        const fallback = this._dir.get_child('xde-fallback.png');
        this._fallbackGear = fallback.query_exists(null) ? new Gio.FileIcon({file: fallback}) :
            this._loadFileIcon('fallback-gear.png');
    }

    private _resolveWindowBackedId(app: any): string | null {
        const candidates: string[] = [];
        try {
            const name = app.get_name?.();
            if (name) candidates.push(name);
            for (const win of (app.get_windows?.() ?? [])) {
                for (const v of [win.get_gtk_application_id?.(), win.get_wm_class?.(), win.get_wm_class_instance?.()]) {
                    if (v) candidates.push(v);
                }
            }
        } catch {
            // ignore
        }
        const normed = candidates.map(norm).filter(s => s.length >= 3);
        if (!normed.length)
            return null;

        for (const desktopId of this._files.keys()) {
            const stem = desktopId.replace(/\.desktop$/i, '');
            const stemNorm = norm(stem);
            const lastPart = norm(stem.split('.').pop());
            for (const cand of normed) {
                if (
                    cand === stemNorm ||
                    (lastPart.length >= 4 && cand.includes(lastPart)) ||
                    (cand.length >= 4 && stemNorm.includes(cand))
                ) {
                    return desktopId;
                }
            }
        }
        // Explicit friendly alias for Comfy Desktop -> comfyui-desktop-2.desktop (`macos-app-icons@local` parity)
        if (normed.some(c => c.includes('comfy'))) {
            for (const desktopId of this._files.keys()) {
                if (desktopId.toLowerCase().includes('comfy'))
                    return desktopId;
            }
        }
        return null;
    }

    private _installOverride(): void {
        const original = Shell.App.prototype.create_icon_texture;
        this._origCreateIcon = original;
        const self = this;

        Shell.App.prototype.create_icon_texture = function (size: number) {
            const app = this;
            const id: string = app.get_id?.() ?? '';
            let resolvedId: string | null = self._files.has(id) ? id : null;
            if (!resolvedId && id.startsWith('window:'))
                resolvedId = self._resolveWindowBackedId(app);

            let gicon: any = null;
            if (resolvedId) {
                if (!self._icons.has(resolvedId))
                    self._icons.set(resolvedId, self._loadFileIcon(self._files.get(resolvedId)!));
                gicon = self._icons.get(resolvedId);
            }
            if (!gicon && self._fallbackGear) {
                gicon = self._fallbackGear;
            }

            if (!gicon)
                return original.call(app, size);

            return new St.Icon({
                gicon,
                fallback_gicon: app.get_icon?.() ?? new Gio.ThemedIcon({ name: 'application-x-executable' }),
                icon_size: size,
            });
        };
    }

    private _watchDirectory(): void {
        try {
            this._monitor = this._dir.monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
            this._monitorId = this._monitor.connect('changed', (_m: any, file: any, other: any, ev: number) => {
                if (file?.get_basename?.() !== 'index.json' && other?.get_basename?.() !== 'index.json')
                    return;
                if (
                    ev !== Gio.FileMonitorEvent.CHANGES_DONE_HINT &&
                    ev !== Gio.FileMonitorEvent.CREATED &&
                    ev !== Gio.FileMonitorEvent.MOVED_IN &&
                    ev !== Gio.FileMonitorEvent.RENAMED
                ) {
                    return;
                }
                if (this._reloadTimerId)
                    GLib.source_remove(this._reloadTimerId);
                this._reloadTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
                    this._reloadTimerId = 0;
                    this._loadIndex();
                    this._refreshExisting();
                    this._onReload?.();
                    return GLib.SOURCE_REMOVE;
                });
            });
        } catch (e) {
            console.warn(`[XDE AppIcons] monitor error: ${e}`);
        }
    }

    private _refreshExisting(): void {
        const pending: any[] = [];
        if (Main.overview?.dash) pending.push(Main.overview.dash);
        if (Main.overview?._overview?._controls?._appDisplay?.get_parent?.())
            pending.push(Main.overview._overview._controls._appDisplay);

        while (pending.length) {
            const actor = pending.pop();
            if (!actor) continue;
            if (actor instanceof AppIcon || actor instanceof FolderIcon) {
                if (actor.icon?.iconSize > 0 && actor.icon.icon)
                    actor.icon.update();
            } else if (actor instanceof SwitcherAppIcon && actor.icon?.icon_size > 0) {
                actor.set_size(actor.icon.icon_size);
            }
            for (const c of (actor.get_children?.() ?? []))
                pending.push(c);
        }
    }

    public destroy(): void {
        if (this._reloadTimerId) {
            GLib.source_remove(this._reloadTimerId);
            this._reloadTimerId = 0;
        }
        if (this._monitor) {
            if (this._monitorId) this._monitor.disconnect(this._monitorId);
            this._monitor.cancel();
            this._monitor = null;
            this._monitorId = 0;
        }
        if (this._origCreateIcon) {
            Shell.App.prototype.create_icon_texture = this._origCreateIcon;
            this._origCreateIcon = null;
        }
        this._icons.clear();
        this._files.clear();
        this._refreshExisting();
    }
}
