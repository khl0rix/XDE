import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import { isActorAlive, trackActor } from '../core/actorSafe.js';
import { ConfigManager } from '../core/config.js';
import { GlassManager } from '../compositor/glassManager.js';
import { GlassMenuEntry, XdeGlassContextMenu } from './glassMenu.js';

const WATCHER_IFACE_XML = `
<node>
  <interface name="org.kde.StatusNotifierWatcher">
    <method name="RegisterStatusNotifierItem">
      <arg name="service" type="s" direction="in"/>
    </method>
    <method name="RegisterStatusNotifierHost">
      <arg name="service" type="s" direction="in"/>
    </method>
    <property name="RegisteredStatusNotifierItems" type="as" access="read"/>
    <property name="IsStatusNotifierHostRegistered" type="b" access="read"/>
    <property name="ProtocolVersion" type="i" access="read"/>
    <signal name="StatusNotifierItemRegistered">
      <arg name="service" type="s"/>
    </signal>
    <signal name="StatusNotifierItemUnregistered">
      <arg name="service" type="s"/>
    </signal>
    <signal name="StatusNotifierHostRegistered"/>
    <signal name="StatusNotifierHostUnregistered"/>
  </interface>
</node>`;

interface DBusMenuNode {
    id: number;
    props: Record<string, any>;
    children: DBusMenuNode[];
}

interface TrayItem {
    key: string;
    busName: string;
    objectPath: string;
    button: any;
    icon: any;
    pixmapActor: any | null;
    watchId: number;
    proxy: any | null;
    proxySigId: number;
    propsSigId: number;
    menuPath: string;
    menuProxy: any | null;
    menuSigId: number;
    itemIsMenu: boolean;
    title: string;
    destroyed: boolean;
}

function unwrapVariant(v: any): any {
    if (v === null || v === undefined) return v;
    if (typeof v.deep_unpack === 'function')
        return v.deep_unpack();
    if (typeof v.unpack === 'function')
        return v.unpack();
    return v;
}

function stripMnemonic(raw: string): string {
    // GTK/DBusMenu mnemonic underscore handling: "__" -> literal "_", single "_" stripped
    return raw.replace(/__/g, '\x00').replace(/_/g, '').replace(/\x00/g, '_');
}

function parseDBusMenuLayoutVariant(nodeVar: any): DBusMenuNode | null {
    try {
        // nodeVar is either a GLib.Variant '(ia{sv}av)' or already unpacked [id, propsDict, childrenArr]
        let id: number;
        let propsRaw: any;
        let childrenRaw: any;

        if (nodeVar && typeof nodeVar.get_child_value === 'function') {
            id = Number(nodeVar.get_child_value(0).get_int32());
            propsRaw = nodeVar.get_child_value(1).deep_unpack();
            const kidsVar = nodeVar.get_child_value(2);
            const n = kidsVar.n_children();
            childrenRaw = [];
            for (let i = 0; i < n; i++) {
                let childV = kidsVar.get_child_value(i);
                if (childV.get_type_string() === 'v')
                    childV = childV.get_variant();
                childrenRaw.push(childV);
            }
        } else if (Array.isArray(nodeVar) && nodeVar.length >= 3) {
            id = Number(nodeVar[0]);
            propsRaw = nodeVar[1] ?? {};
            childrenRaw = Array.isArray(nodeVar[2]) ? nodeVar[2] : [];
        } else {
            return null;
        }

        const props: Record<string, any> = {};
        if (propsRaw && typeof propsRaw === 'object') {
            for (const [k, v] of Object.entries(propsRaw)) {
                props[k] = unwrapVariant(v);
            }
        }

        const children: DBusMenuNode[] = [];
        for (const c of childrenRaw) {
            const parsed = parseDBusMenuLayoutVariant(c);
            if (parsed) children.push(parsed);
        }
        return { id, props, children };
    } catch {
        return null;
    }
}

/**
 * Full-Featured StatusNotifierItem (SNI) + `com.canonical.dbusmenu` System Tray Engine.
 *
 * - Supports Ayatana AppIndicators (e.g. Bowel, ChatGPT, WeChat, Steam, Electron apps) AND KDE SNI apps.
 * - Full `com.canonical.dbusmenu` implementation:
 *     * `AboutToShow`, recursive `GetLayout`, `Event('clicked')`
 *     * Submenus, checkmarks (`✓`), radio buttons (`●`), disabled headers, tab-aligned right subtitles (`\t`)
 *     * Live refresh on `LayoutUpdated` / `ItemsPropertiesUpdated` while open
 *     * Automatic fallback to DBusMenu when `Activate` does not exist on Ayatana items!
 * - Renders inside XDE's zero-leak `XdeGlassContextMenu` (Frosted Liquid Glass + side-opening submenus).
 * - Uniform 16px visual tray icons calibrated with Panel right-box spacing (~38-40px center-to-center).
 */
export class XdeSniTray {
    private _config: ConfigManager;
    private _glass: GlassManager | null;
    private _menu: XdeGlassContextMenu | null = null;
    private _activeMenuKey: string | null = null;
    private _dbusExport: any = null;
    private _ownerId = 0;
    private _hostOwnerId = 0;
    private _items = new Map<string, TrayItem>();
    private _destroyed = false;

    constructor(config: ConfigManager, glass: GlassManager | null = null) {
        this._config = config;
        this._glass = glass;
        if (!this._config.current.enableSniTray)
            return;
        if (this._glass)
            this._menu = new XdeGlassContextMenu(this._glass, 'xde-sni-dbusmenu');
        this._exportWatcher();
    }

    private _exportWatcher(): void {
        try {
            const impl: any = {
                RegisterStatusNotifierItemAsync: (params: [string], invocation: any) => {
                    const [service] = params;
                    const sender: string = invocation.get_sender();
                    const busName = service.startsWith('/') ? sender : service;
                    const objectPath = service.startsWith('/') ? service : '/StatusNotifierItem';
                    this._addItem(busName, objectPath);
                    invocation.return_value(null);
                },
                RegisterStatusNotifierHostAsync: (_params: [string], invocation: any) => {
                    invocation.return_value(null);
                },
                IsStatusNotifierHostRegistered: true,
                ProtocolVersion: 0,
            };

            Object.defineProperty(impl, 'RegisteredStatusNotifierItems', {
                get: () => [...this._items.keys()],
            });

            this._dbusExport = Gio.DBusExportedObject.wrapJSObject(WATCHER_IFACE_XML, impl);
            this._dbusExport.export(Gio.DBus.session, '/StatusNotifierWatcher');

            this._ownerId = Gio.bus_own_name(
                Gio.BusType.SESSION,
                'org.kde.StatusNotifierWatcher',
                Gio.BusNameOwnerFlags.NONE,
                null,
                () => {
                    try {
                        this._dbusExport?.emit_signal('StatusNotifierHostRegistered', null);
                    } catch { /* ignore */ }
                },
                null,
            );
            this._hostOwnerId = Gio.bus_own_name(
                Gio.BusType.SESSION,
                `org.kde.StatusNotifierHost-${GLib.get_monotonic_time() & 0xffff}-1`,
                Gio.BusNameOwnerFlags.NONE,
                null,
                null,
                null,
            );
        } catch (e) {
            console.warn(`[XDE SniTray] Watcher init skipped: ${e}`);
        }
    }

    /** Public helper allowing tests or direct integration to register an already-running SNI item. */
    public registerItem(busName: string, objectPath: string): void {
        this._addItem(busName, objectPath);
    }

    public getItemKeys(): string[] {
        return [...this._items.keys()];
    }

    /** Public helper for automated tests: fetches live DBusMenu entries for a bus+menuPath. */
    public async fetchDBusMenuEntries(busName: string, menuPath: string): Promise<GlassMenuEntry[]> {
        const proxy = await new Promise<any>((resolve, reject) => {
            Gio.DBusProxy.new_for_bus(
                Gio.BusType.SESSION,
                Gio.DBusProxyFlags.NONE,
                null,
                busName,
                menuPath,
                'com.canonical.dbusmenu',
                null,
                (_s: any, res: any) => {
                    try { resolve(Gio.DBusProxy.new_for_bus_finish(res)); }
                    catch (e) { reject(e); }
                },
            );
        });
        return this._readDBusMenuTree(proxy, 0, -1);
    }

    private _addItem(busName: string, objectPath: string): void {
        if (this._destroyed) return;
        const key = `${busName}${objectPath}`;
        if (this._items.has(key))
            return;

        const btn = new PanelMenu.Button(0.5, key, true);
        btn.add_style_class_name('macos-tray-button');
        btn.add_style_class_name('xde-panel-icon-btn');
        btn.set_style('-natural-hpadding: 9px; -minimum-hpadding: 9px;');
        trackActor(btn);

        const icon = new St.Icon({
            icon_name: 'application-x-executable-symbolic',
            icon_size: 16,
            style_class: 'system-status-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        btn.add_child(icon);

        const watchId = Gio.bus_watch_name(
            Gio.BusType.SESSION,
            busName,
            Gio.BusNameWatcherFlags.NONE,
            null,
            () => this._removeItem(key),
        );

        const item: TrayItem = {
            key,
            busName,
            objectPath,
            button: btn,
            icon,
            pixmapActor: null,
            watchId,
            proxy: null,
            proxySigId: 0,
            propsSigId: 0,
            menuPath: '',
            menuProxy: null,
            menuSigId: 0,
            itemIsMenu: objectPath.includes('/ayatana/'),
            title: key,
            destroyed: false,
        };
        this._items.set(key, item);

        btn.connect('button-press-event', (_a: any, ev: any) => {
            const button = ev.get_button();
            const [x, y] = ev.get_coords();

            if (button === Clutter.BUTTON_MIDDLE) {
                this._callMethodSafe(item.proxy, 'SecondaryActivate', new GLib.Variant('(ii)', [Math.round(x), Math.round(y)]));
                return Clutter.EVENT_STOP;
            }

            if (button === Clutter.BUTTON_SECONDARY) {
                if (this._hasValidMenu(item)) {
                    this._openItemDBusMenu(item);
                } else {
                    this._callMethodSafe(item.proxy, 'ContextMenu', new GLib.Variant('(ii)', [Math.round(x), Math.round(y)]));
                }
                return Clutter.EVENT_STOP;
            }

            if (button === Clutter.BUTTON_PRIMARY) {
                if (item.itemIsMenu && this._hasValidMenu(item)) {
                    this._openItemDBusMenu(item);
                    return Clutter.EVENT_STOP;
                }
                // Try Activate first on standard KDE SNI; if method doesn't exist (e.g. Bowel/Ayatana),
                // automatically open its DBusMenu cleanly!
                if (item.proxy) {
                    item.proxy.call(
                        'Activate',
                        new GLib.Variant('(ii)', [Math.round(x), Math.round(y)]),
                        Gio.DBusCallFlags.NONE,
                        1200,
                        null,
                        (p: any, res: any) => {
                            try {
                                p.call_finish(res);
                            } catch {
                                if (!item.destroyed && this._hasValidMenu(item)) {
                                    item.itemIsMenu = true;
                                    this._openItemDBusMenu(item);
                                }
                            }
                        },
                    );
                } else if (this._hasValidMenu(item)) {
                    this._openItemDBusMenu(item);
                }
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        btn.connect('scroll-event', (_a: any, ev: any) => {
            if (!item.proxy) return Clutter.EVENT_PROPAGATE;
            const dir = ev.get_scroll_direction();
            let delta = 0;
            let orient = 'vertical';
            if (dir === Clutter.ScrollDirection.UP) delta = 1;
            else if (dir === Clutter.ScrollDirection.DOWN) delta = -1;
            else if (dir === Clutter.ScrollDirection.LEFT) { delta = -1; orient = 'horizontal'; }
            else if (dir === Clutter.ScrollDirection.RIGHT) { delta = 1; orient = 'horizontal'; }
            if (delta !== 0) {
                this._callMethodSafe(item.proxy, 'Scroll', new GLib.Variant('(is)', [delta, orient]));
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        Main.panel?.addToStatusArea(`xde-sni-${key}`, btn, 0, 'right');

        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SESSION,
            Gio.DBusProxyFlags.NONE,
            null,
            busName,
            objectPath,
            'org.kde.StatusNotifierItem',
            null,
            (_src: any, res: any) => {
                try {
                    const proxy = Gio.DBusProxy.new_for_bus_finish(res);
                    if (item.destroyed || !this._items.has(key)) return;
                    item.proxy = proxy;
                    this._refreshItemProperties(item);

                    item.proxySigId = proxy.connect('g-signal', (_p: any, _s: any, sig: string) => {
                        if (item.destroyed) return;
                        if (
                            sig === 'NewIcon' ||
                            sig === 'NewIconThemePath' ||
                            sig === 'NewAttentionIcon' ||
                            sig === 'NewStatus' ||
                            sig === 'NewTitle'
                        ) {
                            this._refreshItemProperties(item);
                        }
                    });
                    item.propsSigId = proxy.connect('g-properties-changed', () => {
                        if (!item.destroyed)
                            this._syncFromCachedProperties(item);
                    });
                } catch {
                    // transient item exited
                }
            },
        );

        try {
            this._dbusExport?.emit_signal('StatusNotifierItemRegistered', new GLib.Variant('(s)', [key]));
        } catch { /* ignore */ }
    }

    private _hasValidMenu(item: TrayItem): boolean {
        return Boolean(item.menuPath && item.menuPath !== '/' && item.menuPath !== '/NO_DBUSMENU');
    }

    private _callMethodSafe(proxy: any, method: string, params: any): void {
        if (!proxy) return;
        try {
            proxy.call(method, params, Gio.DBusCallFlags.NONE, 1500, null, (p: any, res: any) => {
                try { p.call_finish(res); } catch { /* ignore */ }
            });
        } catch { /* ignore */ }
    }

    /** Actively fetches fresh SNI properties via `org.freedesktop.DBus.Properties.GetAll` (Ayatana emits `NewIcon` without `PropertiesChanged`!). */
    private _refreshItemProperties(item: TrayItem): void {
        if (item.destroyed || !item.proxy) return;
        this._syncFromCachedProperties(item);
        Gio.DBus.session.call(
            item.busName,
            item.objectPath,
            'org.freedesktop.DBus.Properties',
            'GetAll',
            new GLib.Variant('(s)', ['org.kde.StatusNotifierItem']),
            new GLib.VariantType('(a{sv})'),
            Gio.DBusCallFlags.NONE,
            1500,
            null,
            (conn: any, res: any) => {
                if (item.destroyed) return;
                try {
                    const out = conn.call_finish(res);
                    const dict = out.get_child_value(0).deep_unpack() as Record<string, any>;
                    this._applyPropertiesDict(item, dict);
                } catch {
                    // fall back to cached properties already applied
                }
            },
        );
    }

    private _syncFromCachedProperties(item: TrayItem): void {
        if (!item.proxy || item.destroyed) return;
        const dict: Record<string, any> = {};
        for (const name of ['IconName', 'IconThemePath', 'AttentionIconName', 'Status', 'Menu', 'ItemIsMenu', 'Title', 'IconPixmap']) {
            try {
                const v = item.proxy.get_cached_property(name);
                if (v) dict[name] = v;
            } catch { /* ignore */ }
        }
        this._applyPropertiesDict(item, dict);
    }

    private _applyPropertiesDict(item: TrayItem, dict: Record<string, any>): void {
        if (item.destroyed || !isActorAlive(item.button)) return;

        const status = String(unwrapVariant(dict['Status']) ?? 'Active');
        item.button.visible = status !== 'Passive';

        const title = String(unwrapVariant(dict['Title']) ?? '');
        if (title) item.title = title;

        if (dict['ItemIsMenu'] !== undefined)
            item.itemIsMenu = Boolean(unwrapVariant(dict['ItemIsMenu']));

        const menuPath = String(unwrapVariant(dict['Menu']) ?? '');
        if (menuPath && menuPath !== item.menuPath) {
            item.menuPath = menuPath;
            this._connectMenuProxy(item);
        }

        const themePath = String(unwrapVariant(dict['IconThemePath']) ?? '');
        const attnIcon = status === 'NeedsAttention' ? String(unwrapVariant(dict['AttentionIconName']) ?? '') : '';
        const iconName = attnIcon || String(unwrapVariant(dict['IconName']) ?? '');

        if (iconName && this._applyIconByName(item, iconName, themePath))
            return;

        // Fallback: IconPixmap (`a(iiay)` ARGB32 network-byte-order)
        if (dict['IconPixmap'])
            this._applyIconPixmap(item, dict['IconPixmap']);
    }

    private _applyIconByName(item: TrayItem, iconName: string, themePath: string): boolean {
        if (!isActorAlive(item.icon)) return false;
        const restoreIconChild = () => {
            if (isActorAlive(item.pixmapActor)) {
                item.pixmapActor.destroy();
                item.pixmapActor = null;
            }
            if (item.icon.get_parent?.() !== item.button)
                item.button.add_child(item.icon);
            item.icon.visible = true;
        };

        if (iconName.startsWith('/') && GLib.file_test(iconName, GLib.FileTest.EXISTS)) {
            restoreIconChild();
            item.icon.gicon = Gio.FileIcon.new(Gio.File.new_for_path(iconName));
            return true;
        }
        if (themePath) {
            for (const ext of ['.svg', '.png', '']) {
                const cand = GLib.build_filenamev([themePath, `${iconName}${ext}`]);
                if (GLib.file_test(cand, GLib.FileTest.EXISTS)) {
                    restoreIconChild();
                    item.icon.gicon = Gio.FileIcon.new(Gio.File.new_for_path(cand));
                    return true;
                }
            }
        }
        restoreIconChild();
        item.icon.gicon = null;
        item.icon.icon_name = iconName;
        return true;
    }

    private _applyIconPixmap(item: TrayItem, pixmapRaw: any): void {
        try {
            const list = unwrapVariant(pixmapRaw);
            if (!Array.isArray(list) || list.length === 0) return;
            // Pick largest pixmap closest to 32px (16px @ 2x HiDPI)
            let best: any = null;
            for (const p of list) {
                const w = Number(p[0] ?? 0);
                const h = Number(p[1] ?? 0);
                const bytes = p[2];
                if (w <= 0 || h <= 0 || !bytes || bytes.length < w * h * 4) continue;
                if (!best || (w >= 24 && w < best[0]) || (best[0] < 24 && w > best[0]))
                    best = [w, h, bytes];
            }
            if (!best) return;
            const [w, h, src] = best;
            // Convert ARGB32 big-endian -> RGBA8888
            const rgba = new Uint8Array(w * h * 4);
            for (let i = 0; i < w * h * 4; i += 4) {
                rgba[i] = src[i + 1];     // R
                rgba[i + 1] = src[i + 2]; // G
                rgba[i + 2] = src[i + 3]; // B
                rgba[i + 3] = src[i];     // A
            }
            const img = new St.ImageContent({ preferred_width: 16, preferred_height: 16 });
            img.set_bytes(GLib.Bytes.new(rgba), Cogl.PixelFormat.RGBA_8888, w, h, w * 4);
            if (!isActorAlive(item.pixmapActor)) {
                item.pixmapActor = new Clutter.Actor({
                    width: 16,
                    height: 16,
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                trackActor(item.pixmapActor);
                item.button.add_child(item.pixmapActor);
            }
            item.pixmapActor.content = img;
            item.icon.visible = false;
        } catch {
            // ignore unsupported pixmap payload
        }
    }

    private _connectMenuProxy(item: TrayItem): void {
        if (!this._hasValidMenu(item)) return;
        if (item.menuProxy && item.menuSigId) {
            try { item.menuProxy.disconnect(item.menuSigId); } catch { /* ignore */ }
            item.menuSigId = 0;
        }
        item.menuProxy = null;

        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SESSION,
            Gio.DBusProxyFlags.NONE,
            null,
            item.busName,
            item.menuPath,
            'com.canonical.dbusmenu',
            null,
            (_src: any, res: any) => {
                try {
                    const proxy = Gio.DBusProxy.new_for_bus_finish(res);
                    if (item.destroyed || !this._items.has(item.key)) return;
                    item.menuProxy = proxy;
                    item.menuSigId = proxy.connect('g-signal', (_p: any, _s: any, sig: string) => {
                        if (item.destroyed) return;
                        if (
                            (sig === 'LayoutUpdated' || sig === 'ItemsPropertiesUpdated') &&
                            this._activeMenuKey === item.key &&
                            this._menu?.isOpen
                        ) {
                            this._refreshOpenDBusMenu(item);
                        }
                    });
                } catch {
                    // ignore
                }
            },
        );
    }

    private async _ensureMenuProxy(item: TrayItem): Promise<any | null> {
        if (item.menuProxy) return item.menuProxy;
        if (!this._hasValidMenu(item)) return null;
        return new Promise<any | null>((resolve) => {
            Gio.DBusProxy.new_for_bus(
                Gio.BusType.SESSION,
                Gio.DBusProxyFlags.NONE,
                null,
                item.busName,
                item.menuPath,
                'com.canonical.dbusmenu',
                null,
                (_src: any, res: any) => {
                    try {
                        const proxy = Gio.DBusProxy.new_for_bus_finish(res);
                        if (item.destroyed) { resolve(null); return; }
                        item.menuProxy = proxy;
                        resolve(proxy);
                    } catch {
                        resolve(null);
                    }
                },
            );
        });
    }

    private async _callAboutToShow(proxy: any, nodeId: number): Promise<void> {
        await new Promise<void>((resolve) => {
            try {
                proxy.call(
                    'AboutToShow',
                    new GLib.Variant('(i)', [nodeId]),
                    Gio.DBusCallFlags.NONE,
                    800,
                    null,
                    (p: any, res: any) => {
                        try { p.call_finish(res); } catch { /* optional */ }
                        resolve();
                    },
                );
            } catch {
                resolve();
            }
        });
    }

    private _sendMenuEvent(proxy: any, nodeId: number, eventType = 'clicked'): void {
        if (!proxy) return;
        const ts = Math.floor(Date.now() / 1000) >>> 0;
        try {
            proxy.call(
                'Event',
                new GLib.Variant('(isvu)', [nodeId, eventType, new GLib.Variant('i', 0), ts]),
                Gio.DBusCallFlags.NONE,
                1500,
                null,
                (p: any, res: any) => {
                    try { p.call_finish(res); } catch { /* ignore */ }
                },
            );
        } catch { /* ignore */ }
    }

    private async _readDBusMenuTree(proxy: any, parentId: number, depth: number): Promise<GlassMenuEntry[]> {
        await this._callAboutToShow(proxy, parentId);
        const layout = await new Promise<any>((resolve, reject) => {
            proxy.call(
                'GetLayout',
                new GLib.Variant('(iias)', [parentId, depth, []]),
                Gio.DBusCallFlags.NONE,
                1500,
                null,
                (p: any, res: any) => {
                    try { resolve(p.call_finish(res)); }
                    catch (e) { reject(e); }
                },
            );
        });
        // Result is `(u(ia{sv}av))`
        const rootVar = layout.get_child_value(1);
        const rootNode = parseDBusMenuLayoutVariant(rootVar);
        if (!rootNode) return [];
        return this._convertNodesToMenuEntries(proxy, rootNode.children);
    }

    private _convertNodesToMenuEntries(proxy: any, nodes: DBusMenuNode[]): GlassMenuEntry[] {
        const entries: GlassMenuEntry[] = [];
        for (const node of nodes) {
            const p = node.props;
            if (p['visible'] === false)
                continue;

            const type = String(p['type'] ?? 'standard');
            if (type === 'separator') {
                // Avoid leading or duplicate separators
                if (entries.length > 0 && entries[entries.length - 1].type !== 'separator')
                    entries.push({ type: 'separator' });
                continue;
            }

            const rawLabel = stripMnemonic(String(p['label'] ?? '')).trim();
            if (!rawLabel)
                continue;

            const tabIdx = rawLabel.indexOf('\t');
            const label = tabIdx >= 0 ? rawLabel.slice(0, tabIdx).trim() : rawLabel;
            const rightSubtitle = tabIdx >= 0 ? rawLabel.slice(tabIdx + 1).trim() : undefined;
            const enabled = p['enabled'] !== false;
            const isSubmenu = p['children-display'] === 'submenu' || node.children.length > 0;

            if (isSubmenu) {
                const subId = node.id;
                const initialChildren = this._convertNodesToMenuEntries(proxy, node.children);
                entries.push({
                    type: 'submenu',
                    label,
                    shortcut: rightSubtitle,
                    disabled: !enabled,
                    children: initialChildren,
                    onAboutToShow: async () => {
                        try {
                            const updated = await this._readDBusMenuTree(proxy, subId, -1);
                            return updated.length > 0 ? updated : initialChildren;
                        } catch {
                            return initialChildren;
                        }
                    },
                });
                continue;
            }

            const toggleType = String(p['toggle-type'] ?? '');
            const toggleState = Number(p['toggle-state'] ?? -1);
            const hasToggle = toggleType === 'checkmark' || toggleType === 'radio';

            // Non-interactive informational status rows (e.g. Bowel's disabled traffic banner)
            if (!enabled && !hasToggle && !rightSubtitle) {
                entries.push({ type: 'header', label });
                continue;
            }

            const nodeId = node.id;
            entries.push({
                type: 'item',
                label,
                shortcut: rightSubtitle,
                disabled: !enabled,
                checked: hasToggle ? toggleState === 1 : undefined,
                radio: toggleType === 'radio',
                onActivate: () => this._sendMenuEvent(proxy, nodeId, 'clicked'),
            });
        }
        // Trim trailing separator
        while (entries.length > 0 && entries[entries.length - 1].type === 'separator')
            entries.pop();
        return entries;
    }

    private _openItemDBusMenu(item: TrayItem): void {
        if (!this._menu || !isActorAlive(item.button)) return;
        if (this._activeMenuKey === item.key && this._menu.isOpen) {
            this._menu.close(false);
            return;
        }

        (async () => {
            const proxy = await this._ensureMenuProxy(item);
            if (!proxy || item.destroyed || !isActorAlive(item.button)) return;
            const entries = await this._readDBusMenuTree(proxy, 0, -1);
            if (item.destroyed || !isActorAlive(item.button) || entries.length === 0) return;

            const [bx, by] = item.button.get_transformed_position();
            const [bw, bh] = item.button.get_transformed_size();
            this._activeMenuKey = item.key;
            item.button.add_style_class_name('xde-panel-pill-active');
            this._menu?.openAt(
                bx + bw * 0.5,
                by + bh + 2,
                entries,
                'below-anchor',
                () => {
                    if (this._activeMenuKey === item.key)
                        this._activeMenuKey = null;
                    if (isActorAlive(item.button))
                        item.button.remove_style_class_name('xde-panel-pill-active');
                },
            );
        })().catch((e) => {
            console.warn(`[XDE SniTray] DBusMenu open failed for ${item.key}: ${e}`);
        });
    }

    private _refreshOpenDBusMenu(item: TrayItem): void {
        if (!item.menuProxy || !this._menu?.isOpen || this._activeMenuKey !== item.key)
            return;
        this._readDBusMenuTree(item.menuProxy, 0, -1)
            .then((entries) => {
                if (!item.destroyed && this._activeMenuKey === item.key && this._menu?.isOpen && entries.length > 0)
                    this._menu.updateEntries(entries);
            })
            .catch(() => {});
    }

    private _removeItem(key: string): void {
        const item = this._items.get(key);
        if (!item) return;
        item.destroyed = true;
        this._items.delete(key);

        if (this._activeMenuKey === key) {
            this._activeMenuKey = null;
            this._menu?.close(true);
        }
        if (item.proxy && item.proxySigId) {
            try { item.proxy.disconnect(item.proxySigId); } catch { /* ignore */ }
        }
        if (item.proxy && item.propsSigId) {
            try { item.proxy.disconnect(item.propsSigId); } catch { /* ignore */ }
        }
        if (item.menuProxy && item.menuSigId) {
            try { item.menuProxy.disconnect(item.menuSigId); } catch { /* ignore */ }
        }
        if (item.watchId) {
            try { Gio.bus_unwatch_name(item.watchId); } catch { /* ignore */ }
        }
        if (isActorAlive(item.button)) {
            try { item.button.destroy(); } catch { /* ignore */ }
        }
        try {
            this._dbusExport?.emit_signal('StatusNotifierItemUnregistered', new GLib.Variant('(s)', [key]));
        } catch { /* ignore */ }
    }

    public destroy(): void {
        this._destroyed = true;
        this._menu?.destroy();
        this._menu = null;
        this._activeMenuKey = null;
        for (const key of [...this._items.keys()])
            this._removeItem(key);
        if (this._dbusExport) {
            try { this._dbusExport.unexport(); } catch { /* ignore */ }
            this._dbusExport = null;
        }
        if (this._ownerId) {
            try { Gio.bus_unown_name(this._ownerId); } catch { /* ignore */ }
            this._ownerId = 0;
        }
        if (this._hostOwnerId) {
            try { Gio.bus_unown_name(this._hostOwnerId); } catch { /* ignore */ }
            this._hostOwnerId = 0;
        }
    }
}
