import { animationsEnabled } from '../core/animationPolicy.js';
import { settle } from '../compositor/timing.js';
import Cairo from 'gi://cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';
import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';
import { isActorAlive, trackActor } from '../core/actorSafe.js';
import { MaterialTier, spawnManagedGtkApp } from '../core/config.js';
import { EventHub } from '../core/eventHub.js';
import { PowerProfilesClient, PowerProfileId } from '../core/powerProfiles.js';
import { GlassManager } from '../compositor/glassManager.js';
import { attachGel } from '../compositor/gel.js';
import {
    animateMenuPopClose, animateMenuPopOpen, animatePopoverClose, animatePopoverOpen,
    cancelActorMotion,
} from '../compositor/motion.js';
import { panelRoleRank } from './panelOrder.js';

export interface ScrubTarget {
    id: string;
    actor: any;
    openImmediate: () => void;
    isOpen: () => boolean;
}

export interface TopBarCallbacks {
    extensionPath: string;
    openSpotlight: () => void;
    openAppsGrid: () => void;
    toggleControlCenter: () => void;
    openControlCenterImmediate: () => void;
    isControlCenterOpen: () => boolean;
    onMenuOpened?: (immediate?: boolean) => void;
    isAnyCustomOverlayOpen?: () => boolean;
    onThemeRefresh?: () => void;
    /** macOS window operations (full screen/Fill/tile/…) on a window. */
    windowAction?: (win: any, action: string) => void;
    windowMode?: (win: any) => string;
}

/**
 * Unified 28px Borderless macOS 27 Top Bar:
 * - Left: XDE Menu + <App> / File / Edit / View / Window / Help (text-only menus,
 *   no per-item icons) with active frosted capsule highlights.
 * - Right: Standalone Wi-Fi / Battery / IME (`拼`/`A`) / Spotlight / macOS Control Center
 *   trigger / Clock (Notification Center), completely suppressing stock Activities & boxed QuickSettings.
 * - Pure macOS Menu & Submenu Motion:
 *     * Crisp ~40ms pure-opacity in-place open (ZERO scale bounce, ZERO GNOME slide/accordion)
 *     * 170ms optical fade-out dissolve on close (0ms on item activation or horizontal switch)
 *     * Unified 0ms horizontal menu-bar scrubbing across ALL menus, popovers, CC & NC!
 * - Zero-polling OLED black maximized bezel hover-reveal + fullscreen top-edge Meta.Barrier glide.
 */
export class TopBarManager {
    private _glass: GlassManager;
    private _power: PowerProfilesClient;
    private _cbs: TopBarCallbacks;
    private _unsubs: Array<() => void> = [];
    private _signals: Array<{ obj: any; id: number }> = [];
    private _createdButtons: any[] = [];
    private _scrubTargets: ScrubTarget[] = [];
    private _ccTriggerBtn: any = null;
    private _ccCanvas: any = null;
    private _activeAppLabel: any = null;
    private _movedDateMenu = false;
    private _activitiesPrevVisible = true;
    private _qsPrevVisible = true;
    private _panelOrderIdleId = 0;

    // Patched GNOME Shell prototypes (restored cleanly on destroy)
    private _origBoxOpen: any = null;
    private _origBoxClose: any = null;
    private _origChangeMenu: any = null;
    private _origSubMenuOpen: any = null;
    private _origSubMenuClose: any = null;
    private _origQtmOpen: any = null;
    private _origQtmClose: any = null;
    private _origUpdateActorVis: any = null;

    // Fullscreen & maximized OLED black bar state (barrier + fullscreen-only edge check)
    private _topBarrier: any | null = null;
    private _topBarrierHitId = 0;
    private _fsEdgeTimerId = 0;
    private _hideDelayId = 0;
    private _fsRevealed = false;
    private _blackBarActive = false;
    private _blackBarContentVisible = true;

    constructor(
        hub: EventHub,
        glass: GlassManager,
        power: PowerProfilesClient,
        cbs: TopBarCallbacks,
    ) {
        this._glass = glass;
        this._power = power;
        this._cbs = cbs;

        this._buildMacOSPanelLayout(hub);
        this._patchInputSourceBadge();
        this._patchBoxPointerGlassAndMotion();
        this._patchPanelMenuSwitching();
        this._patchSubMenuAnimations();
        this._setupZeroPollingFullscreen(hub);
    }

    public registerScrubTarget(target: ScrubTarget): void {
        if (!target?.actor) return;
        this._scrubTargets.push(target);
        // If a native GNOME PopupMenu (e.g. XDE/App/File/Edit/View/Window/Help/IME) is currently open
        // and the pointer enters this custom top-bar button (Wi-Fi/Battery/CC/NC), switch at 0ms!
        this._bind(target.actor, 'enter-event', () => {
            if (target.isOpen()) return Clutter.EVENT_PROPAGATE;
            if (Main.panel?.menuManager?.activeMenu) {
                try { Main.panel.menuManager.activeMenu.close(BoxPointer.PopupAnimation.NONE); } catch { /* ignore */ }
                target.openImmediate();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    /**
     * Called by custom modal overlays (Wi-Fi, Battery, Control Center, Notification Center)
     * on `motion-event` when pointer glides across the top 28px bar -> 0ms macOS menu scrubbing!
     */
    public handleOverlayMotionScrub(stageX: number, stageY: number, currentId: string): boolean {
        const mon = Main.layoutManager?.primaryMonitor;
        if (!mon) return false;
        const panelH = Math.max(28, Main.panel?.height || 28);
        if (stageY > mon.y + panelH + 2 || stageY < mon.y - 2)
            return false;

        for (const t of this._scrubTargets) {
            if (t.id === currentId || !isActorAlive(t.actor) || !t.actor.mapped)
                continue;
            const [ax, ay] = t.actor.get_transformed_position();
            const [aw, ah] = t.actor.get_transformed_size();
            if (stageX >= ax && stageX <= ax + aw && stageY >= ay - 2 && stageY <= ay + ah + 4) {
                if (!t.isOpen()) {
                    t.openImmediate();
                    return true;
                }
            }
        }
        return false;
    }

    public setControlCenterActive(active: boolean): void {
        if (!this._ccTriggerBtn) return;
        if (active) this._ccTriggerBtn.add_style_class_name('xde-panel-pill-active');
        else this._ccTriggerBtn.remove_style_class_name('xde-panel-pill-active');
    }

    public repaintPanelIcons(): void {
        if (isActorAlive(this._ccCanvas))
            this._ccCanvas.queue_repaint();
    }

    private _bind(obj: any, sig: string, fn: (...args: any[]) => any): void {
        if (!obj?.connect) return;
        this._signals.push({ obj, id: obj.connect(sig, fn) });
    }

    private _registerPopupMenuButton(id: string, btn: any): void {
        this._scrubTargets.push({
            id,
            actor: btn,
            isOpen: () => Boolean(btn?.menu?.isOpen),
            openImmediate: () => {
                this._cbs.onMenuOpened?.(true);
                try { Main.panel?.menuManager?.activeMenu?.close?.(BoxPointer.PopupAnimation.NONE); } catch { /* ignore */ }
                try { btn.menu?.open?.(BoxPointer.PopupAnimation.NONE); } catch { /* ignore */ }
            },
        });
    }

    private _buildMacOSPanelLayout(hub: EventHub): void {
        const panel = Main.panel;
        if (!panel) return;

        // 1. Suppress stock GNOME Activities pill & boxed QuickSettings trigger
        const activities = panel.statusArea.activities;
        if (activities?.container) {
            this._activitiesPrevVisible = Boolean(activities.container.visible);
            activities.container.hide();
        }

        const qs = panel.statusArea.quickSettings;
        if (qs?.container) {
            this._qsPrevVisible = Boolean(qs.container.visible);
            qs.container.hide();
        }

        // 2. XDE Logo Menu at leftBox[0] with zero-fork D-Bus Power Profiles
        const rogBtn = new PanelMenu.Button(0.0, 'XDE Menu', false);
        rogBtn.add_style_class_name('rog-panel-logo');
        const rogPath = GLib.build_filenamev([this._cbs.extensionPath, 'assets', 'icons', 'xde-symbolic.svg']);
        const rogIcon = new St.Icon({
            style_class: 'system-status-icon',
            icon_size: 17,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        if (GLib.file_test(rogPath, GLib.FileTest.EXISTS))
            rogIcon.gicon = Gio.FileIcon.new(Gio.File.new_for_path(rogPath));
        else
            rogIcon.icon_name = 'computer-symbolic';

        rogBtn.add_child(new St.Bin({
            child: rogIcon,
            width: 24,
            height: 24,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        }));

        const actions = SystemActions.getDefault();
        // macOS 27 menus are text-only (no per-item icons); the shortcut glyph
        // column (⌘⇧⌥⌃) is right-aligned plain text, dimmed like macOS.
        const addItem = (
            menu: any,
            label: string,
            cb: () => void,
            opts: { shortcut?: string; disabled?: boolean; checked?: boolean } = {},
        ) => {
            const item = new PopupMenu.PopupMenuItem(label);
            if (opts.shortcut) {
                const sc = new St.Label({
                    text: opts.shortcut,
                    style_class: 'macos-menu-shortcut',
                    x_expand: true,
                    x_align: Clutter.ActorAlign.END,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                sc.set_style('padding-left: 28px;');
                sc.opacity = 150;
                try { item.add_child(sc); } catch { /* label-only fallback */ }
            }
            if (opts.checked !== undefined)
                item.setOrnament(opts.checked ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
            if (opts.disabled)
                item.setSensitive?.(false);
            item.connect('activate', () => {
                if (opts.disabled) return;
                // Close menu instantly (0ms) upon item activation — matches macOS!
                try { menu.close?.(BoxPointer.PopupAnimation.NONE); } catch { /* ignore */ }
                try { cb(); } catch { /* ignore */ }
            });
            menu.addMenuItem(item);
            return item;
        };

        const profiles: Array<{ id: PowerProfileId; label: string }> = [
            { id: 'performance', label: 'Performance Mode' },
            { id: 'balanced', label: 'Balanced Mode' },
            { id: 'power-saver', label: 'Power Saver Mode' },
        ];
        const powerItems = new Map<PowerProfileId, any>();
        for (const p of profiles) {
            powerItems.set(p.id, addItem(rogBtn.menu, p.label, () => this._power.setProfile(p.id)));
        }
        const syncPowerOrnaments = () => {
            for (const [id, item] of powerItems) {
                item.setOrnament(id === this._power.activeProfile ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
            }
        };
        this._bind(rogBtn.menu, 'open-state-changed', (_m: any, open: boolean) => {
            if (open) {
                this._cbs.onMenuOpened?.(true);
                syncPowerOrnaments();
                rogBtn.add_style_class_name('xde-panel-pill-active');
                this._syncBlackBarContent(true);
            } else {
                rogBtn.remove_style_class_name('xde-panel-pill-active');
            }
        });
        this._unsubs.push(this._power.onChange(() => syncPowerOrnaments()));

        rogBtn.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        addItem(rogBtn.menu, 'System Settings…', () => spawnManagedGtkApp('gnome-control-center'));
        addItem(rogBtn.menu, 'System Monitor', () => spawnManagedGtkApp('gnome-system-monitor'));
        addItem(rogBtn.menu, 'About This Computer', () => spawnManagedGtkApp('gnome-control-center system about'));
        rogBtn.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        addItem(rogBtn.menu, 'Lock Screen', () => Main.screenShield?.lock(true));
        addItem(rogBtn.menu, 'Log Out…', () => actions.activateLogout());
        addItem(rogBtn.menu, 'Sleep', () => actions.activateSuspend());
        addItem(rogBtn.menu, 'Restart…', () => actions.activateRestart());
        addItem(rogBtn.menu, 'Shut Down…', () => actions.activatePowerOff());

        panel.addToStatusArea('xde-rog-menu', rogBtn, 0, 'left');
        this._createdButtons.push(rogBtn);
        this._registerPopupMenuButton('rog', rogBtn);

        // 3. macOS menu bar: <App> / File / Edit / View / Window / Help.
        // Wayland has no global-menu protocol, so these are the closest honest
        // equivalent: window operations act on the focus window directly, Edit /
        // zoom / save-style commands forward the app's own Linux shortcut to the
        // focus window via a virtual keyboard, .desktop actions are surfaced in
        // File, and anything that cannot be done for the current app is greyed
        // out instead of pretending (no desktop-shortcut filler in File).
        const addMenuBtn = (roleId: string, scrubId: string, text: string, styleClass: string, index: number) => {
            const btn = new PanelMenu.Button(0.0, text, false);
            btn.add_style_class_name(styleClass);
            const label = new St.Label({
                text,
                y_align: Clutter.ActorAlign.CENTER,
                style_class: styleClass === 'macos-active-app-btn' ? 'macos-active-app-label' : 'macos-global-menu-label',
            });
            btn.add_child(label);
            this._bind(btn.menu, 'open-state-changed', (_m: any, open: boolean) => {
                if (open) {
                    this._cbs.onMenuOpened?.(true);
                    btn.add_style_class_name('xde-panel-pill-active');
                    this._syncBlackBarContent(true);
                } else {
                    btn.remove_style_class_name('xde-panel-pill-active');
                }
            });
            panel.addToStatusArea(roleId, btn, index, 'left');
            this._createdButtons.push(btn);
            this._registerPopupMenuButton(scrubId, btn);
            return { btn, label };
        };

        const getFocusWin = () => global.display?.focus_window ?? null;
        const { btn: appBtn, label: appLabel } = addMenuBtn('xde-active-app', 'active-app', 'Desktop', 'macos-active-app-btn', 1);
        this._activeAppLabel = appLabel;

        let currentApp: any = null;
        const appName = () => (currentApp ? currentApp.get_name() : 'Desktop');
        const appIdLower = () => String(currentApp?.get_id?.() ?? '').toLowerCase();
        const wmClassLower = () => String(getFocusWin()?.get_wm_class?.() ?? '').toLowerCase();

        type AppKind = 'files' | 'editor' | 'browser' | 'generic';
        const appKind = (): AppKind => {
            const id = `${wmClassLower()} ${appIdLower()}`;
            if (/(nautilus|dolphin|thunar|nemo|caja|pcmanfm|org\.gnome\.files)/.test(id))
                return 'files';
            if (/(texteditor|text-editor|gedit|kate|mousepad|sublime|zed|notepad|vscodium|(^|[^a-z])code([^a-z]|$))/.test(id))
                return 'editor';
            if (/(firefox|chrome|chromium|brave|epiphany|vivaldi|opera|microsoft-edge|zen-browser|librewolf|waterfox|webkit)/.test(id))
                return 'browser';
            return 'generic';
        };
        const isTerminal = () =>
            /(ptyxis|gnome-terminal|kitty|alacritty|wezterm|foot|konsole|xterm|tilix|terminator)/.test(
                `${wmClassLower()} ${appIdLower()}`);

        /**
         * Forwards a shortcut to the focus window through a Clutter virtual
         * keyboard (the same mechanism on-screen keyboards use), so Edit/View
         * commands run the app's own implementation. Delayed briefly so the
         * menu grab has released and keyboard focus is back on the window.
         * Modifiers are the Linux ones the app actually listens for (Ctrl…);
         * only the menu label shows the macOS ⌘ glyph.
         */
        const sendShortcut = (keysym: number, mods: { ctrl?: boolean; shift?: boolean; alt?: boolean } = {}) => {
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 70, () => {
                try {
                    const seat = (Clutter as any).get_default_backend?.()?.get_default_seat?.();
                    const dev = seat?.create_virtual_device?.(Clutter.InputDeviceType.KEYBOARD_DEVICE);
                    if (!dev)
                        return GLib.SOURCE_REMOVE;
                    const now = GLib.get_monotonic_time();
                    const modKeys: number[] = [];
                    if (mods.ctrl) modKeys.push(Clutter.KEY_Control_L);
                    if (mods.alt) modKeys.push(Clutter.KEY_Alt_L);
                    if (mods.shift) modKeys.push(Clutter.KEY_Shift_L);
                    for (const k of modKeys)
                        dev.notify_key(now, k, Clutter.KeyState.PRESSED);
                    dev.notify_key(now, keysym, Clutter.KeyState.PRESSED);
                    dev.notify_key(now, keysym, Clutter.KeyState.RELEASED);
                    for (const k of [...modKeys].reverse())
                        dev.notify_key(now, k, Clutter.KeyState.RELEASED);
                } catch (e) {
                    console.warn(`[XDE] menu shortcut forward failed: ${e}`);
                }
                return GLib.SOURCE_REMOVE;
            });
        };

        const desktopActions = (): Array<{ id: string; title: string; launch: () => void }> => {
            const info = currentApp?.get_app_info?.();
            const out: Array<{ id: string; title: string; launch: () => void }> = [];
            for (const id of info?.list_actions?.() ?? []) {
                const title = info.get_action_name(id);
                if (title) {
                    out.push({
                        id: String(id),
                        title,
                        launch: () => info.launch_action(id, (global as any).create_app_launch_context(0, -1)),
                    });
                }
            }
            return out;
        };
        const findDesktopAction = (re: RegExp) => desktopActions().find(a => re.test(a.id) || re.test(a.title));

        const openAbout = () => {
            const about = findDesktopAction(/^about$/i);
            if (about) {
                about.launch();
            } else if (currentApp) {
                // No About action exported: the app's page in GNOME Settings is
                // the closest system-level equivalent.
                spawnManagedGtkApp(`gnome-control-center applications ${currentApp.get_id()}`);
            } else {
                spawnManagedGtkApp('gnome-control-center system about');
            }
        };

        const openAppHelp = (): boolean => {
            const helpAction = findDesktopAction(/help/i);
            if (helpAction) {
                helpAction.launch();
                return true;
            }
            const info = currentApp?.get_app_info?.();
            for (const key of ['X-GNOME-HelpURI', 'X-Help-URI', 'HelpURI']) {
                try {
                    const uri = info?.get_string?.(key);
                    if (uri) {
                        Gio.AppInfo.launch_default_for_uri(uri, null);
                        return true;
                    }
                } catch { /* try the next source */ }
            }
            // GNOME apps ship Yelp help addressable as help:<app-name>.
            const id = appIdLower();
            if (id.startsWith('org.gnome.')) {
                const name = id.replace(/^org\.gnome\./, '').replace(/\.desktop$/, '');
                try {
                    Gio.AppInfo.launch_default_for_uri(`help:${name}`, null);
                    return true;
                } catch { /* fall through to disabled */ }
            }
            return false;
        };
        const hasAppHelp = () =>
            Boolean(findDesktopAction(/help/i)) ||
            appIdLower().startsWith('org.gnome.') ||
            ['X-GNOME-HelpURI', 'X-Help-URI', 'HelpURI'].some(k => {
                try { return Boolean(currentApp?.get_app_info?.()?.get_string?.(k)); }
                catch { return false; }
            });

        const sep = (menu: any) => menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const rebuildOnOpen = (btn: any, build: (menu: any) => void) => {
            this._bind(btn.menu, 'open-state-changed', (_m: any, open: boolean) => {
                if (!open) return;
                btn.menu.removeAll();
                build(btn.menu);
            });
        };

        // --- App menu ---
        rebuildOnOpen(appBtn, (menu) => {
            const name = appName();
            addItem(menu, `About ${name}`, openAbout);
            sep(menu);
            const prefs = findDesktopAction(/^(preferences|settings)$/i);
            addItem(menu, 'Settings…', () => {
                if (prefs) prefs.launch();
                else sendShortcut(Clutter.KEY_comma, { ctrl: true });
            }, { shortcut: '⌘,', disabled: !currentApp });
            sep(menu);
            // Former Tools entries that are system utilities live here, in the
            // spot macOS reserves for app/system services.
            addItem(menu, 'Terminal', () => spawnManagedGtkApp('ptyxis --new-window'));
            addItem(menu, 'Files', () => spawnManagedGtkApp('nautilus --new-window'));
            addItem(menu, 'Screenshot', () => Main.screenshotUI?.open?.());
            sep(menu);
            addItem(menu, `Hide ${name}`, () => {
                if (currentApp) {
                    for (const w of currentApp.get_windows()) w.minimize();
                } else {
                    getFocusWin()?.minimize();
                }
            }, { shortcut: '⌘H', disabled: !currentApp && !getFocusWin() });
            addItem(menu, 'Hide Others', () => {
                const fw = getFocusWin();
                const ws = global.workspace_manager?.get_active_workspace();
                for (const w of (ws?.list_windows() ?? [])) {
                    if (w !== fw && !w.is_skip_taskbar() && w.can_minimize()) w.minimize();
                }
            }, { shortcut: '⌥⌘H', disabled: !getFocusWin() });
            addItem(menu, 'Show All', () => {
                const ws = global.workspace_manager?.get_active_workspace();
                for (const w of (ws?.list_windows() ?? [])) {
                    if (w.minimized && !w.is_skip_taskbar()) w.unminimize();
                }
            });
            sep(menu);
            addItem(menu, currentApp ? `Quit ${name}` : 'Close Window', () => {
                if (currentApp) currentApp.request_quit();
                else getFocusWin()?.delete(global.get_current_time());
            }, { shortcut: '⌘Q', disabled: !currentApp && !getFocusWin()?.can_close?.() });
        });

        this._unsubs.push(hub.on('focus-app', (app: any | null) => {
            currentApp = app;
            if (this._activeAppLabel)
                this._activeAppLabel.text = app ? app.get_name() : 'Desktop';
        }));

        // --- File menu: file semantics per app kind, greyed where unknowable ---
        const { btn: fileBtn } = addMenuBtn('xde-menu-file', 'file', 'File', 'macos-global-menu-btn', 2);
        rebuildOnOpen(fileBtn, (menu) => {
            const win = getFocusWin();
            const kind = appKind();
            const canNewWindow = !currentApp || Boolean(currentApp.can_open_new_window?.());
            const newWindow = () => {
                if (currentApp) currentApp.open_new_window(-1);
                else spawnManagedGtkApp('nautilus --new-window');
            };
            const closeWindow = () => win?.delete(global.get_current_time());
            const canClose = Boolean(win?.can_close?.());

            if (!currentApp) {
                // Desktop (Finder equivalent).
                addItem(menu, 'New Window', newWindow, { shortcut: '⌘N' });
                sep(menu);
                addItem(menu, 'New Folder', () => {}, { shortcut: '⇧⌘N', disabled: true });
                addItem(menu, 'Open…', () => {}, { shortcut: '⌘O', disabled: true });
                sep(menu);
                addItem(menu, 'Close Window', () => {}, { shortcut: '⌘W', disabled: true });
                return;
            }

            if (kind === 'browser') {
                addItem(menu, 'New Tab', () => sendShortcut(Clutter.KEY_t, { ctrl: true }), { shortcut: '⌘T' });
                addItem(menu, 'New Window', () => sendShortcut(Clutter.KEY_n, { ctrl: true }), { shortcut: '⌘N' });
                sep(menu);
                addItem(menu, 'Open File…', () => sendShortcut(Clutter.KEY_o, { ctrl: true }), { shortcut: '⌘O' });
            } else if (kind === 'editor') {
                addItem(menu, 'New Window', newWindow, { shortcut: '⌘N', disabled: !canNewWindow });
                sep(menu);
                addItem(menu, 'Open…', () => sendShortcut(Clutter.KEY_o, { ctrl: true }), { shortcut: '⌘O' });
                sep(menu);
                addItem(menu, 'Save', () => sendShortcut(Clutter.KEY_s, { ctrl: true }), { shortcut: '⌘S' });
                addItem(menu, 'Save As…', () => sendShortcut(Clutter.KEY_s, { ctrl: true, shift: true }), { shortcut: '⇧⌘S' });
            } else if (kind === 'files') {
                addItem(menu, 'New Window', newWindow, { shortcut: '⌘N', disabled: !canNewWindow });
                addItem(menu, 'New Folder', () => sendShortcut(Clutter.KEY_n, { ctrl: true, shift: true }), { shortcut: '⇧⌘N' });
                sep(menu);
                // Finder ⌘O opens the selection; Enter is the file-manager equivalent.
                addItem(menu, 'Open', () => sendShortcut(Clutter.KEY_Return), { shortcut: '⌘O' });
            } else {
                addItem(menu, 'New Window', newWindow, { shortcut: '⌘N', disabled: !canNewWindow });
                sep(menu);
                addItem(menu, 'Open…', () => {}, { shortcut: '⌘O', disabled: true });
            }

            // Real .desktop actions (e.g. New Private Window) after the standard
            // items, minus the duplicate new-window entry.
            const extra = desktopActions().filter(a => a.id.toLowerCase() !== 'new-window');
            if (extra.length) {
                sep(menu);
                for (const a of extra)
                    addItem(menu, a.title, a.launch);
            }

            sep(menu);
            if (kind === 'browser') {
                addItem(menu, 'Close Tab', () => sendShortcut(Clutter.KEY_w, { ctrl: true }), { shortcut: '⌘W' });
                addItem(menu, 'Close Window', closeWindow, { shortcut: '⇧⌘W', disabled: !canClose });
            } else {
                addItem(menu, 'Close Window', closeWindow, { shortcut: '⌘W', disabled: !canClose });
            }
        });

        // --- Edit menu: forwards the app's own editing shortcuts ---
        const { btn: editBtn } = addMenuBtn('xde-menu-edit', 'edit', 'Edit', 'macos-global-menu-btn', 3);
        rebuildOnOpen(editBtn, (menu) => {
            const hasWin = Boolean(getFocusWin());
            const term = isTerminal();
            // Terminals reserve Ctrl+C/V/A for the shell; copy/paste/select-all
            // live on Ctrl+Shift there, and undo/redo do not exist.
            addItem(menu, 'Undo', () => sendShortcut(Clutter.KEY_z, { ctrl: true }),
                { shortcut: '⌘Z', disabled: !hasWin || term });
            addItem(menu, 'Redo', () => sendShortcut(Clutter.KEY_z, { ctrl: true, shift: true }),
                { shortcut: '⇧⌘Z', disabled: !hasWin || term });
            sep(menu);
            addItem(menu, 'Cut', () => sendShortcut(Clutter.KEY_x, { ctrl: true, shift: term }),
                { shortcut: '⌘X', disabled: !hasWin });
            addItem(menu, 'Copy', () => sendShortcut(Clutter.KEY_c, { ctrl: true, shift: term }),
                { shortcut: '⌘C', disabled: !hasWin });
            addItem(menu, 'Paste', () => sendShortcut(Clutter.KEY_v, { ctrl: true, shift: term }),
                { shortcut: '⌘V', disabled: !hasWin });
            addItem(menu, 'Select All', () => sendShortcut(Clutter.KEY_a, { ctrl: true, shift: term }),
                { shortcut: '⌘A', disabled: !hasWin });
            sep(menu);
            addItem(menu, 'Find…', () => sendShortcut(Clutter.KEY_f, { ctrl: true, shift: term }),
                { shortcut: '⌘F', disabled: !hasWin });
        });

        // --- View menu ---
        const { btn: viewBtn } = addMenuBtn('xde-menu-view', 'view', 'View', 'macos-global-menu-btn', 4);
        rebuildOnOpen(viewBtn, (menu) => {
            const win = getFocusWin();
            const hasWin = Boolean(win);
            addItem(menu, 'Zoom In', () => sendShortcut(Clutter.KEY_plus, { ctrl: true }),
                { shortcut: '⌘+', disabled: !hasWin });
            addItem(menu, 'Zoom Out', () => sendShortcut(Clutter.KEY_minus, { ctrl: true }),
                { shortcut: '⌘-', disabled: !hasWin });
            addItem(menu, 'Actual Size', () => sendShortcut(Clutter.KEY_0, { ctrl: true }),
                { shortcut: '⌘0', disabled: !hasWin });
            sep(menu);
            const inFs = Boolean(win?.is_fullscreen?.()) ||
                this._cbs.windowMode?.(win) === 'split';
            addItem(menu, inFs ? 'Exit Full Screen' : 'Enter Full Screen', () => {
                if (win) this._cbs.windowAction?.(win, 'fullscreen');
            }, { shortcut: '⌃⌘F', disabled: !hasWin });
        });

        // --- Window menu: macOS structure (Zoom/Fill/Center/Move & Resize/
        // Full Screen Tile), operations run through the window-behaviour
        // manager so geometry restore and Spaces stay consistent. Shortcut
        // labels show the macOS chords; Fn+Control is mapped to Ctrl+Alt.
        const { btn: winBtn } = addMenuBtn('xde-menu-window', 'window', 'Window', 'macos-global-menu-btn', 5);
        rebuildOnOpen(winBtn, (menu) => {
            const win = getFocusWin();
            const hasWin = Boolean(win);
            const mode = hasWin ? (this._cbs.windowMode?.(win) ?? 'normal') : 'normal';
            const inFs = Boolean(win?.is_fullscreen?.()) || mode === 'split';
            const act = (action: string) => () => {
                if (win) this._cbs.windowAction?.(win, action);
            };
            const subMenu = (label: string) => {
                const sub = new PopupMenu.PopupSubMenuMenuItem(label);
                if (!hasWin || inFs)
                    sub.setSensitive?.(false);
                menu.addMenuItem(sub);
                return sub.menu;
            };
            addItem(menu, 'Minimize', () => win?.minimize(),
                { shortcut: '⌘M', disabled: !win?.can_minimize?.() });
            addItem(menu, 'Zoom', act('zoom'), { disabled: !hasWin || inFs });
            addItem(menu, 'Fill', act('fill'),
                { shortcut: '⌃⌥F', disabled: !hasWin || inFs, checked: mode === 'filled' });
            addItem(menu, 'Center', act('center'),
                { shortcut: '⌃⌥C', disabled: !hasWin || inFs });
            sep(menu);
            const moveResize = subMenu('Move & Resize');
            addItem(moveResize, 'Left', act('tile-left'), { shortcut: '⌃⌥←' });
            addItem(moveResize, 'Right', act('tile-right'), { shortcut: '⌃⌥→' });
            addItem(moveResize, 'Top', act('tile-top'), { shortcut: '⌃⌥↑' });
            addItem(moveResize, 'Bottom', act('tile-bottom'), { shortcut: '⌃⌥↓' });
            sep(moveResize);
            addItem(moveResize, 'Top Left', act('tile-top-left'));
            addItem(moveResize, 'Top Right', act('tile-top-right'));
            addItem(moveResize, 'Bottom Left', act('tile-bottom-left'));
            addItem(moveResize, 'Bottom Right', act('tile-bottom-right'));
            sep(moveResize);
            addItem(moveResize, 'Left & Right', act('arrange-left-right'), { shortcut: '⌃⌥⇧←' });
            addItem(moveResize, 'Right & Left', act('arrange-right-left'), { shortcut: '⌃⌥⇧→' });
            addItem(moveResize, 'Top & Bottom', act('arrange-top-bottom'), { shortcut: '⌃⌥⇧↑' });
            addItem(moveResize, 'Bottom & Top', act('arrange-bottom-top'), { shortcut: '⌃⌥⇧↓' });
            addItem(moveResize, 'Quarters', act('arrange-quarters'));
            sep(moveResize);
            addItem(moveResize, 'Return to Previous Size', act('restore'),
                { shortcut: '⌃⌥R', disabled: mode === 'normal' });
            if (inFs) {
                addItem(menu, 'Exit Full Screen', act('fullscreen'), { shortcut: '⌃⌘F' });
            } else {
                const fsTile = subMenu('Full Screen Tile');
                addItem(fsTile, 'Entire Screen', act('fullscreen'), { shortcut: '⌃⌘F' });
                addItem(fsTile, 'Left of Screen', act('split-left'));
                addItem(fsTile, 'Right of Screen', act('split-right'));
            }
            sep(menu);
            addItem(menu, 'Keep Always on Top', () => {
                if (!win) return;
                if (win.is_above?.()) win.unmake_above?.();
                else win.make_above?.();
            }, { disabled: !hasWin, checked: Boolean(win?.is_above?.()) });
            addItem(menu, 'Move to Next Workspace', () => {
                const mgr = global.workspace_manager;
                if (!win || !mgr) return;
                const idx = mgr.get_active_workspace_index();
                const target = mgr.get_workspace_by_index(Math.min(mgr.n_workspaces - 1, idx + 1));
                if (target) {
                    win.change_workspace(target);
                    target.activate_with_focus(win, global.get_current_time());
                }
            }, { disabled: !hasWin || inFs });
            sep(menu);
            addItem(menu, 'Mission Control', () => Main.overview.toggle());
        });

        // --- Help menu ---
        const { btn: helpBtn } = addMenuBtn('xde-menu-help', 'help', 'Help', 'macos-global-menu-btn', 6);
        rebuildOnOpen(helpBtn, (menu) => {
            const name = appName();
            addItem(menu, `${name} Help`, () => { openAppHelp(); },
                { disabled: !currentApp || !hasAppHelp() });
            addItem(menu, `About ${name}`, openAbout);
            sep(menu);
            // Remaining former Tools entries: system-level lookups/settings.
            addItem(menu, 'Spotlight Search', () => this._cbs.openSpotlight());
            addItem(menu, 'Applications', () => this._cbs.openAppsGrid());
            sep(menu);
            addItem(menu, 'Display Settings…', () => spawnManagedGtkApp('gnome-control-center display'));
            addItem(menu, 'Sound Settings…', () => spawnManagedGtkApp('gnome-control-center sound'));
            addItem(menu, 'Appearance Settings…', () => spawnManagedGtkApp('gnome-control-center appearance'));
        });

        // 4. Move Date & Time to far right of rightBox
        const dateMenu = panel.statusArea.dateMenu;
        if (dateMenu?.container && dateMenu.container.get_parent() === panel._centerBox) {
            panel._centerBox.remove_child(dateMenu.container);
            panel._rightBox.add_child(dateMenu.container);
            this._movedDateMenu = true;
        }

        // 5. Spotlight button in rightBox
        const spotlightBtn = new PanelMenu.Button(0.5, 'Spotlight', true);
        spotlightBtn.add_style_class_name('macos-spotlight-btn');
        spotlightBtn.add_style_class_name('xde-panel-icon-btn');
        spotlightBtn.set_style('-natural-hpadding: 9px; -minimum-hpadding: 9px;');
        const spotlightIcon = new St.Icon({
            icon_name: 'edit-find-symbolic',
            style_class: 'system-status-icon',
            icon_size: 16,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        spotlightBtn.add_child(spotlightIcon);
        // Gel on the glyph only (panel button geometry/highlight untouched);
        // attach before the EVENT_STOP press handler below.
        attachGel(spotlightBtn, { target: spotlightIcon });
        this._bind(spotlightBtn, 'button-press-event', () => {
            this._cbs.openSpotlight();
            return Clutter.EVENT_STOP;
        });
        panel.addToStatusArea('xde-spotlight', spotlightBtn, 0, 'right');
        this._createdButtons.push(spotlightBtn);

        // 6. macOS 27 Control Center crisp Cairo double-toggle icon (borderless, HiDPI-sharp, adaptive light/dark)
        const ccBtn = new PanelMenu.Button(0.5, 'Control Center', true);
        ccBtn.add_style_class_name('xde-panel-icon-btn');
        ccBtn.add_style_class_name('xde-cc-trigger-btn');
        ccBtn.set_style('-natural-hpadding: 9px; -minimum-hpadding: 9px;');
        const ccCanvas = new St.DrawingArea({
            width: 16,
            height: 15,
            y_align: Clutter.ActorAlign.CENTER,
            x_align: Clutter.ActorAlign.CENTER,
        });
        trackActor(ccCanvas);
        ccCanvas.connect('repaint', (area: any) => {
            const cr = area.get_context();
            const [w, h] = area.get_surface_size();
            const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
            const isLightBg = Main.panel?.has_style_class_name?.('macos-panel-light-bg') ?? false;
            const fgR = isLightBg ? 0.08 : 1.0;
            const fgG = isLightBg ? 0.09 : 1.0;
            const fgB = isLightBg ? 0.11 : 1.0;

            cr.setOperator(Cairo.Operator.CLEAR);
            cr.paint();
            cr.setOperator(Cairo.Operator.OVER);

            const drawPill = (cy: number, knobLeft: boolean, filled: boolean) => {
                const pw = w - 2.0 * scale;
                const ph = 5.4 * scale;
                const r = ph * 0.5;
                const px = 1.0 * scale;
                const py = cy - r;
                cr.newSubPath();
                cr.arc(px + pw - r, py + r, r, -Math.PI / 2, Math.PI / 2);
                cr.arc(px + r, py + r, r, Math.PI / 2, (3 * Math.PI) / 2);
                cr.closePath();
                if (filled) {
                    cr.setSourceRGBA(fgR, fgG, fgB, 0.94);
                    cr.fill();
                    // Inner circular cutout knob
                    const kr = r - 1.15 * scale;
                    const kx = knobLeft ? (px + r) : (px + pw - r);
                    cr.setOperator(Cairo.Operator.CLEAR);
                    cr.arc(kx, cy, kr, 0, Math.PI * 2);
                    cr.fill();
                    cr.setOperator(Cairo.Operator.OVER);
                } else {
                    cr.setLineWidth(1.15 * scale);
                    cr.setSourceRGBA(fgR, fgG, fgB, 0.90);
                    cr.stroke();
                    // Solid knob dot inside stroked pill
                    const kr = r - 1.2 * scale;
                    const kx = knobLeft ? (px + r) : (px + pw - r);
                    cr.arc(kx, cy, kr, 0, Math.PI * 2);
                    cr.setSourceRGBA(fgR, fgG, fgB, 0.96);
                    cr.fill();
                }
            };

            drawPill(h * 0.27, true, false);
            drawPill(h * 0.73, false, true);
            cr.$dispose();
        });
        this._ccCanvas = ccCanvas;
        ccBtn.add_child(ccCanvas);
        attachGel(ccBtn, { target: ccCanvas });
        this._bind(ccBtn, 'button-press-event', () => {
            this._cbs.toggleControlCenter();
            return Clutter.EVENT_STOP;
        });
        this._ccTriggerBtn = ccBtn;

        const dateIdx = dateMenu?.container
            ? panel._rightBox.get_children().indexOf(dateMenu.container)
            : -1;
        panel.addToStatusArea('xde-control-center-btn', ccBtn, dateIdx >= 0 ? dateIdx : 0, 'right');
        this._createdButtons.push(ccBtn);

        this.registerScrubTarget({
            id: 'cc',
            actor: ccBtn,
            isOpen: () => this._cbs.isControlCenterOpen(),
            openImmediate: () => this._cbs.openControlCenterImmediate(),
        });

        // 7. macOS right-side order (see panelOrder.ts). Wi-Fi/Battery/tray
        // buttons are added after this constructor runs, so re-sort on every
        // right-box child change (debounced to one idle) instead of relying
        // on addToStatusArea indices at each call site.
        this._installPanelOrder(panel);
    }

    private _installPanelOrder(panel: any): void {
        const rightBox = panel?._rightBox;
        if (!rightBox?.connect)
            return;

        const reorder = () => {
            if (!isActorAlive(rightBox))
                return;
            const children: any[] = rightBox.get_children?.() ?? [];
            if (children.length < 2)
                return;
            const roleOf = (child: any): string => {
                const statusArea = panel.statusArea ?? {};
                for (const role of Object.keys(statusArea)) {
                    if (statusArea[role]?.container === child)
                        return role;
                }
                return '';
            };
            const sorted = children
                .map((child, index) => ({ child, index, rank: panelRoleRank(roleOf(child)) }))
                .sort((a, b) => (a.rank - b.rank) || (a.index - b.index));
            if (sorted.every((entry, i) => entry.child === children[i]))
                return;
            sorted.forEach((entry, i) => {
                try { rightBox.set_child_at_index(entry.child, i); } catch { /* ignore */ }
            });
        };

        const schedule = () => {
            if (this._panelOrderIdleId)
                return;
            this._panelOrderIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this._panelOrderIdleId = 0;
                reorder();
                return GLib.SOURCE_REMOVE;
            });
        };

        this._bind(rightBox, 'child-added', schedule);
        this._bind(rightBox, 'child-removed', schedule);
        schedule();
    }

    private _patchInputSourceBadge(): void {
        const kb = Main.panel?.statusArea?.keyboard;
        if (!kb) return;
        this._bind(kb.menu, 'open-state-changed', (_m: any, open: boolean) => {
            if (open) {
                this._cbs.onMenuOpened?.(true);
                kb.add_style_class_name('xde-panel-pill-active');
                this._syncBlackBarContent(true);
            } else {
                kb.remove_style_class_name('xde-panel-pill-active');
            }
        });
        this._registerPopupMenuButton('ime', kb);

        const mapText = (raw: string): string => {
            const t = (raw || '').trim();
            if (!t || t === '拼' || t === 'A') return t;
            if (/^(zh|cn|rime|pinyin|中|雾)/i.test(t)) return '拼';
            if (/^(en|us|gb|uk)/i.test(t)) return 'A';
            return t;
        };
        const styleNode = (node: any) => {
            if (!node) return;
            if (node instanceof St.Label) {
                node.y_align = Clutter.ActorAlign.CENTER;
                node.add_style_class_name('macos-ime-badge');
                let guard = false;
                const sync = () => {
                    if (guard) return;
                    const mapped = mapText(node.text);
                    if (mapped && mapped !== node.text) {
                        guard = true;
                        node.text = mapped;
                        guard = false;
                    }
                };
                sync();
                this._bind(node, 'notify::text', sync);
                return;
            }
            for (const c of (node.get_children?.() ?? [])) styleNode(c);
        };
        styleNode(kb);
    }

    /**
     * macOS Native BoxPointer Open/Close, spring-driven (springTable):
     * - Open : MenuPop (0.30/0.85) scale 0.96 -> 1 from the panel edge +
     *   leading opacity, Softness-aware, interruptible from live values.
     * - Close: PopoverDissolve (0.24/1.0) fade + slight shrink (0ms when
     *   switching horizontally or activating, via PopupAnimation.NONE).
     * - Skips IBus candidate bar so IME candidates snap cleanly without fade artifacts.
     */
    private _patchBoxPointerGlassAndMotion(): void {
        const proto = BoxPointer.BoxPointer?.prototype;
        if (!proto || this._origBoxOpen) return;

        this._origBoxOpen = proto.open;
        this._origBoxClose = proto.close;
        const origOpen = this._origBoxOpen;
        const origClose = this._origBoxClose;
        const glass = this._glass;

        proto.open = function (animate: number, onComplete?: () => void) {
            if (!isActorAlive(this)) return;
            trackActor(this);
            // Reopening mid-dissolve continues from the live opacity/scale;
            // capture before the cancel/reset below destroys them.
            const reopen = this.visible
                ? { startOpacity: this.opacity, startScale: this.scale_x }
                : {};
            cancelActorMotion(this);
            this.remove_all_transitions();
            this.set({ scale_x: 1.0, scale_y: 1.0, translation_x: 0, translation_y: 0 });
            origOpen.call(this, BoxPointer.PopupAnimation.NONE, onComplete);
            let fx: any = null;
            const binTarget = this.bin;
            if (isActorAlive(binTarget) && !this.has_style_class_name?.('quick-settings')) {
                const innerChild = binTarget.get_child?.();
                const isCandidate = this.has_style_class_name?.('candidate-popup-boxpointer') ||
                    Boolean(innerChild?.has_style_class_name?.('candidate-popup-content'));
                // CRITICAL: BoxPointer._init() sets Clutter.OffscreenRedirect.ALWAYS, which redirects
                // children into an empty transparent FBO so backdrop blits read RGBA(0,0,0,0)!
                // Disabling offscreen redirect lets XdeGlassEffect blit the live stage framebuffer.
                try { this.set_offscreen_redirect?.(0 as any); } catch { /* ignore */ }
                try { this._border?.hide?.(); } catch { /* ignore */ }
                this.add_style_class_name?.('xde-glass-boxpointer');
                binTarget.add_style_class_name?.('xde-glass-surface');
                innerChild?.add_style_class_name?.('xde-glass-surface');
                fx = glass.attach(binTarget, {
                    tier: MaterialTier.FrostedLiquidGlass,
                    cornerRadius: isCandidate ? 16 : 15,
                    interactivePointer: false,
                });
            }
            if (animate !== BoxPointer.PopupAnimation.NONE && animationsEnabled() &&
                !this.has_style_class_name?.('candidate-popup-boxpointer')) {
                // Grow out of the anchor edge: arrow on top = menu below
                // the panel (pivot top), arrow at bottom = menu above.
                const arrowSide = this._arrowSide ?? this.arrowSide;
                const pivot: [number, number] = [0.5, arrowSide === St.Side.BOTTOM ? 1 : 0];
                animateMenuPopOpen(this, fx, { pivot, ...reopen });
            } else {
                this.opacity = 255;
                fx?.set_blur_mix?.(1.0);
                fx?.set_opacity_factor?.(1.0);
            }
        };

        proto.close = function (animate: number, onComplete?: () => void) {
            if (!isActorAlive(this))
                return;
            if (this.has_style_class_name?.('candidate-popup-boxpointer')) {
                origClose.call(this, BoxPointer.PopupAnimation.NONE, onComplete);
                return;
            }
            cancelActorMotion(this);
            if (animate !== BoxPointer.PopupAnimation.NONE && animationsEnabled() && this.visible) {
                const fx = isActorAlive(this.bin) ? glass.getEffect(this.bin) : null;
                const arrowSide = this._arrowSide ?? this.arrowSide;
                const pivot: [number, number] = [0.5, arrowSide === St.Side.BOTTOM ? 1 : 0];
                animateMenuPopClose(this, fx, () => {
                    if (isActorAlive(this))
                        origClose.call(this, BoxPointer.PopupAnimation.NONE, onComplete);
                }, { pivot });
                return;
            }
            this.opacity = 255;
            origClose.call(this, BoxPointer.PopupAnimation.NONE, onComplete);
        };
    }

    /**
     * 0ms macOS menu-bar horizontal scrubbing between open PopupMenus.
     */
    private _patchPanelMenuSwitching(): void {
        const proto = PopupMenu.PopupMenuManager?.prototype;
        if (!proto || !proto._changeMenu || this._origChangeMenu)
            return;
        this._origChangeMenu = proto._changeMenu;
        const origChangeMenu = this._origChangeMenu;
        proto._changeMenu = function (newMenu: any) {
            if (this.activeMenu && newMenu && this.activeMenu !== newMenu) {
                if (this.activeMenu.actor) cancelActorMotion(this.activeMenu.actor);
                if (newMenu.actor) cancelActorMotion(newMenu.actor);
                this.activeMenu.close(BoxPointer.PopupAnimation.NONE);
                newMenu.open(BoxPointer.PopupAnimation.NONE);
                return;
            }
            origChangeMenu.call(this, newMenu);
        };
    }

    /**
     * Suppress GNOME's vertical height-relayout accordion animations on PopupSubMenu
     * and QuickToggleMenu — pure instant-height + crisp opacity transition (macOS behavior).
     */
    private _patchSubMenuAnimations(): void {
        const subProto = PopupMenu.PopupSubMenu?.prototype;
        if (subProto && !this._origSubMenuOpen) {
            this._origSubMenuOpen = subProto.open;
            this._origSubMenuClose = subProto.close;

            subProto.open = function (animate: number) {
                if (this.isOpen) return;
                if (this.isEmpty?.()) return;
                this.isOpen = true;
                this.emit('open-state-changed', true);
                this.actor.remove_all_transitions();
                this.actor.height = -1;
                this.actor.show();
                this._arrow?.set_rotation_angle?.(Clutter.RotateAxis.Z_AXIS, 90);
                if (animate !== BoxPointer.PopupAnimation.NONE && animationsEnabled()) {
                    // PopoverSnap spring; interrupting a dissolve continues
                    // from the live opacity (no reset here on purpose).
                    animatePopoverOpen(this.actor);
                } else {
                    cancelActorMotion(this.actor);
                    this.actor.opacity = 255;
                }
            };

            subProto.close = function (animate: number) {
                if (!this.isOpen) return;
                this.isOpen = false;
                this.emit('open-state-changed', false);
                this.actor.remove_all_transitions();
                this._arrow?.set_rotation_angle?.(Clutter.RotateAxis.Z_AXIS, 0);
                const finish = () => {
                    if (!isActorAlive(this.actor)) return;
                    this.actor.opacity = 255;
                    this.actor.hide();
                    this.emit('menu-closed');
                };
                if (animate !== BoxPointer.PopupAnimation.NONE && animationsEnabled()) {
                    animatePopoverClose(this.actor, null, finish);
                } else {
                    cancelActorMotion(this.actor);
                    finish();
                }
            };
        }

        const qtmProto = QuickSettings.QuickToggleMenu?.prototype;
        if (qtmProto && !this._origQtmOpen) {
            this._origQtmOpen = qtmProto.open;
            this._origQtmClose = qtmProto.close;

            qtmProto.open = function (animate: number) {
                if (this.isOpen) return;
                this.actor.remove_all_transitions();
                this.box.remove_all_transitions();
                this.actor.height = -1;
                this.actor.show();
                this.isOpen = true;
                this.box.scale_y = 1.0;
                if (animate === BoxPointer.PopupAnimation.NONE || !animationsEnabled()) {
                    cancelActorMotion(this.box);
                    this.box.opacity = 255;
                } else {
                    animatePopoverOpen(this.box);
                }
                this.emit('open-state-changed', true);
            };

            qtmProto.close = function (animate: number) {
                if (!this.isOpen) return;
                this.isOpen = false;
                this.actor.remove_all_transitions();
                this.box.remove_all_transitions();
                const finish = () => {
                    if (!isActorAlive(this.actor)) return;
                    this.box.scale_y = 1.0;
                    this.box.opacity = 255;
                    this.actor.hide();
                    this.emit('menu-closed');
                };
                if (animate !== BoxPointer.PopupAnimation.NONE && animationsEnabled()) {
                    animatePopoverClose(this.box, null, finish);
                } else {
                    cancelActorMotion(this.box);
                    finish();
                }
                this.emit('open-state-changed', false);
            };
        }
    }

    private _isAnyPanelOverlayOpen(): boolean {
        return Boolean(
            Main.panel?.menuManager?.activeMenu ||
            this._cbs.isControlCenterOpen() ||
            this._cbs.isAnyCustomOverlayOpen?.(),
        );
    }

    private _syncBlackBarContent(show: boolean, animate = true): void {
        if (!this._blackBarActive && !show) return;
        if (this._blackBarContentVisible === show) return;
        this._blackBarContentVisible = show;
        const panel = Main.panel;
        const boxes = [panel?._leftBox, panel?._centerBox, panel?._rightBox].filter(Boolean);
        const targetOpacity = show ? 255 : 0;
        const targetY = show ? 0 : -4;
        for (const box of boxes) {
            box.remove_transition('opacity');
            box.remove_transition('translation-y');
            if (animate && animationsEnabled()) {
                box.ease({
                    opacity: targetOpacity,
                    translation_y: targetY,
                    duration: show ? 170 : 150,
                    mode: show ? settle : settle,
                });
            } else {
                box.opacity = targetOpacity;
                box.translation_y = 0;
            }
        }
    }

    private _setupZeroPollingFullscreen(hub: EventHub): void {
        const panel = Main.panel;
        const lm = Main.layoutManager;
        const panelBox = lm?.panelBox;
        if (!panel || !panelBox) return;

        // Guard LayoutManager visibility while fullscreen panel is revealed so it never flickers hidden!
        if (lm && typeof lm._updateActorVisibility === 'function' && !this._origUpdateActorVis) {
            this._origUpdateActorVis = lm._updateActorVisibility;
            const origUpdate = this._origUpdateActorVis;
            const self = this;
            lm._updateActorVisibility = function (actorData: any) {
                if (self._fsRevealed && actorData?.actor === panelBox) {
                    panelBox.visible = true;
                    return;
                }
                return origUpdate.call(this, actorData);
            };
        }

        const cancelHide = () => {
            if (this._hideDelayId) {
                GLib.source_remove(this._hideDelayId);
                this._hideDelayId = 0;
            }
        };

        const stopFsEdgeWatch = () => {
            if (this._fsEdgeTimerId) {
                GLib.source_remove(this._fsEdgeTimerId);
                this._fsEdgeTimerId = 0;
            }
        };

        const setRevealed = (reveal: boolean) => {
            cancelHide();
            if (this._fsRevealed === reveal) return;
            this._fsRevealed = reveal;
            panelBox.remove_all_transitions();
            if (reveal) {
                panelBox.visible = true;
                panelBox.reactive = true;
                panel.add_style_class_name('macos-fullscreen-panel-revealed');
                this._syncBlackBarContent(true, false);
                try { Main.uiGroup.set_child_above_sibling(panelBox, null); } catch { /* ignore */ }
                panelBox.ease({
                    translation_y: 0,
                    opacity: 255,
                    duration: 200,
                    mode: settle,
                });
            } else {
                panel.remove_style_class_name('macos-fullscreen-panel-revealed');
                panelBox.ease({
                    translation_y: -(panelBox.height || 28),
                    opacity: 0,
                    duration: 180,
                    mode: settle,
                    onComplete: () => {
                        if (!this._fsRevealed && Main.layoutManager?.primaryMonitor?.inFullscreen)
                            panelBox.visible = false;
                    },
                });
            }
            this._cbs.onThemeRefresh?.();
        };

        const rebuildBarrier = () => {
            if (this._topBarrier) {
                if (this._topBarrierHitId) this._topBarrier.disconnect(this._topBarrierHitId);
                this._topBarrier.destroy();
                this._topBarrier = null;
                this._topBarrierHitId = 0;
            }
            const mon = Main.layoutManager?.primaryMonitor;
            if (!mon) return;
            try {
                this._topBarrier = new Meta.Barrier({
                    backend: global.display.get_context?.()?.get_backend?.() ?? Meta.get_backend?.(),
                    x1: mon.x,
                    y1: mon.y,
                    x2: mon.x + mon.width,
                    y2: mon.y,
                    directions: Meta.BarrierDirection.POSITIVE_Y,
                });
                this._topBarrierHitId = this._topBarrier.connect('hit', () => {
                    if (Main.overview.visible) return;
                    if (Main.layoutManager?.primaryMonitor?.inFullscreen)
                        setRevealed(true);
                    else if (this._blackBarActive)
                        this._syncBlackBarContent(true, true);
                });
            } catch {
                this._topBarrier = null;
            }
        };

        this._bind(panelBox, 'enter-event', () => {
            cancelHide();
            if (this._blackBarActive)
                this._syncBlackBarContent(true, true);
            return Clutter.EVENT_PROPAGATE;
        });

        this._bind(panelBox, 'leave-event', () => {
            if (this._fsRevealed && Main.layoutManager?.primaryMonitor?.inFullscreen) {
                cancelHide();
                this._hideDelayId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 160, () => {
                    this._hideDelayId = 0;
                    if (Main.layoutManager?.primaryMonitor?.inFullscreen && !this._isAnyPanelOverlayOpen())
                        setRevealed(false);
                    return GLib.SOURCE_REMOVE;
                });
            } else if (this._blackBarActive) {
                cancelHide();
                this._hideDelayId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 130, () => {
                    this._hideDelayId = 0;
                    if (this._blackBarActive && !this._isAnyPanelOverlayOpen())
                        this._syncBlackBarContent(false, true);
                    return GLib.SOURCE_REMOVE;
                });
            }
            return Clutter.EVENT_PROPAGATE;
        });

        const syncMode = () => {
            const mon = Main.layoutManager?.primaryMonitor;
            const win = global.display?.focus_window;
            const inFs = Boolean(mon?.inFullscreen && !Main.overview.visible);
            const isMax = Boolean(
                !inFs && !Main.overview.visible && win &&
                win.get_window_type?.() === Meta.WindowType.NORMAL &&
                win.maximized_horizontally && win.maximized_vertically &&
                win.get_monitor?.() === Main.layoutManager.primaryIndex,
            );

            if (inFs) {
                if (this._blackBarActive) {
                    panel.remove_style_class_name('macos-fullscreen-panel-black');
                    panelBox.remove_style_class_name('macos-fullscreen-panel-black');
                    this._blackBarActive = false;
                }
                if (!this._fsEdgeTimerId) {
                    // Lightweight fullscreen-only edge dwell backup (0% CPU when not fullscreen!)
                    let dwell = 0;
                    this._fsEdgeTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
                        const m = Main.layoutManager?.primaryMonitor;
                        if (!m || !m.inFullscreen || Main.overview.visible) {
                            this._fsEdgeTimerId = 0;
                            return GLib.SOURCE_REMOVE;
                        }
                        const [px, py] = global.get_pointer();
                        const inX = px >= m.x && px < m.x + m.width;
                        const ph = Math.max(28, panelBox.height || panel.height || 28);
                        if (!this._fsRevealed) {
                            if (inX && py <= m.y + 2) {
                                if (++dwell >= 2) {
                                    dwell = 0;
                                    setRevealed(true);
                                }
                            } else {
                                dwell = 0;
                            }
                        } else if (!inX || (py > m.y + ph + 8 && !this._isAnyPanelOverlayOpen())) {
                            setRevealed(false);
                        }
                        return GLib.SOURCE_CONTINUE;
                    });
                }
                if (!this._fsRevealed) {
                    panelBox.remove_all_transitions();
                    if (animationsEnabled() && panelBox.visible && panelBox.opacity > 0) {
                        panelBox.ease({
                            translation_y: -(panelBox.height || 28),
                            opacity: 0,
                            duration: 200,
                            mode: settle,
                            onComplete: () => {
                                if (!this._fsRevealed && Main.layoutManager?.primaryMonitor?.inFullscreen)
                                    panelBox.visible = false;
                            },
                        });
                    } else {
                        panelBox.translation_y = -(panelBox.height || 28);
                        panelBox.opacity = 0;
                        panelBox.visible = false;
                    }
                }
            } else if (!Main.overview.visible) {
                stopFsEdgeWatch();
                cancelHide();
                this._fsRevealed = false;
                panel.remove_style_class_name('macos-fullscreen-panel-revealed');
                panelBox.remove_all_transitions();
                panelBox.visible = true;
                panelBox.reactive = true;
                panelBox.translation_y = 0;
                panelBox.opacity = 255;

                if (isMax && !this._blackBarActive) {
                    panel.add_style_class_name('macos-fullscreen-panel-black');
                    panelBox.add_style_class_name('macos-fullscreen-panel-black');
                    this._blackBarActive = true;
                    const [px, py] = global.get_pointer();
                    const panelH = Math.max(28, panelBox.height || panel.height || 28);
                    const hovering = Boolean(mon && px >= mon.x && px < mon.x + mon.width && py <= mon.y + panelH + 4);
                    this._syncBlackBarContent(hovering || this._isAnyPanelOverlayOpen(), true);
                } else if (!isMax && this._blackBarActive) {
                    panel.remove_style_class_name('macos-fullscreen-panel-black');
                    panelBox.remove_style_class_name('macos-fullscreen-panel-black');
                    this._blackBarActive = false;
                    this._syncBlackBarContent(true, true);
                }
            } else {
                stopFsEdgeWatch();
            }
            this._cbs.onThemeRefresh?.();
        };

        rebuildBarrier();
        syncMode();
        this._unsubs.push(
            hub.on('monitors-changed', rebuildBarrier),
            hub.on('fullscreen-changed', syncMode),
            hub.on('focus-window', syncMode),
            hub.on('overview-showing', syncMode),
            hub.on('overview-hidden', syncMode),
        );
    }

    public destroy(): void {
        if (this._panelOrderIdleId) {
            GLib.source_remove(this._panelOrderIdleId);
            this._panelOrderIdleId = 0;
        }
        if (this._fsEdgeTimerId) {
            GLib.source_remove(this._fsEdgeTimerId);
            this._fsEdgeTimerId = 0;
        }
        if (this._origUpdateActorVis && Main.layoutManager) {
            Main.layoutManager._updateActorVisibility = this._origUpdateActorVis;
            this._origUpdateActorVis = null;
        }
        this._ccCanvas = null;
        if (this._hideDelayId) {
            GLib.source_remove(this._hideDelayId);
            this._hideDelayId = 0;
        }
        if (this._topBarrier) {
            if (this._topBarrierHitId) this._topBarrier.disconnect(this._topBarrierHitId);
            this._topBarrier.destroy();
            this._topBarrier = null;
            this._topBarrierHitId = 0;
        }
        for (const u of this._unsubs) u();
        this._unsubs = [];
        for (const { obj, id } of this._signals) {
            try { obj.disconnect(id); } catch { /* ignore */ }
        }
        this._signals = [];
        this._scrubTargets = [];

        if (this._origBoxOpen && BoxPointer.BoxPointer?.prototype) {
            BoxPointer.BoxPointer.prototype.open = this._origBoxOpen;
            BoxPointer.BoxPointer.prototype.close = this._origBoxClose;
            this._origBoxOpen = null;
            this._origBoxClose = null;
        }
        if (this._origChangeMenu && PopupMenu.PopupMenuManager?.prototype) {
            PopupMenu.PopupMenuManager.prototype._changeMenu = this._origChangeMenu;
            this._origChangeMenu = null;
        }
        if (this._origSubMenuOpen && PopupMenu.PopupSubMenu?.prototype) {
            PopupMenu.PopupSubMenu.prototype.open = this._origSubMenuOpen;
            PopupMenu.PopupSubMenu.prototype.close = this._origSubMenuClose;
            this._origSubMenuOpen = null;
            this._origSubMenuClose = null;
        }
        if (this._origQtmOpen && QuickSettings.QuickToggleMenu?.prototype) {
            QuickSettings.QuickToggleMenu.prototype.open = this._origQtmOpen;
            QuickSettings.QuickToggleMenu.prototype.close = this._origQtmClose;
            this._origQtmOpen = null;
            this._origQtmClose = null;
        }

        const panel = Main.panel;
        const panelBox = Main.layoutManager?.panelBox;
        panel?.remove_style_class_name?.('macos-fullscreen-panel-black');
        panel?.remove_style_class_name?.('macos-fullscreen-panel-revealed');
        panelBox?.remove_style_class_name?.('macos-fullscreen-panel-black');
        this._blackBarActive = false;
        this._syncBlackBarContent(true, false);

        for (const btn of this._createdButtons) {
            try { btn.destroy(); } catch { /* ignore */ }
        }
        this._createdButtons = [];
        this._ccTriggerBtn = null;

        if (this._movedDateMenu && panel?.statusArea?.dateMenu?.container) {
            const dc = panel.statusArea.dateMenu.container;
            if (dc.get_parent() === panel._rightBox) {
                panel._rightBox.remove_child(dc);
                panel._centerBox.insert_child_at_index(dc, 0);
            }
            this._movedDateMenu = false;
        }
        if (panel?.statusArea?.activities?.container)
            panel.statusArea.activities.container.visible = this._activitiesPrevVisible;
        if (panel?.statusArea?.quickSettings?.container)
            panel.statusArea.quickSettings.container.visible = this._qsPrevVisible;
    }
}
