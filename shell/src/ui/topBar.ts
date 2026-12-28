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
import { animatePopoverClose, animatePopoverOpen, cancelActorMotion } from '../compositor/motion.js';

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
}

/**
 * Unified 28px Borderless macOS Tahoe Top Bar:
 * - Left: XDE Menu + Active App + Window + Tools with active frosted capsule highlights.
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
        // If a native GNOME PopupMenu (e.g. XDE/ActiveApp/Window/Tools/IME) is currently open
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
        const addItem = (menu: any, label: string, cb: () => void) => {
            const item = new PopupMenu.PopupMenuItem(label);
            item.connect('activate', () => {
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

        // 3. Active App + Window + Tools menu bar items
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
        // Desktop actions are exported by the focused application's .desktop file.
        // Bind each activation to its owner, even if menu focus subsequently changes.
        const { btn: fileBtn } = addMenuBtn('xde-menu-file', 'file', 'File', 'macos-global-menu-btn', 2);
        addItem(fileBtn.menu, "Open Files", () => spawnManagedGtkApp("nautilus --new-window"));
        this._bind(fileBtn.menu, 'open-state-changed', (_menu: any, open: boolean) => {
            if (!open) return;
            const app = currentApp;
            const info = app?.get_app_info?.();
            fileBtn.menu.removeAll();
            const canOpen = app?.can_open_new_window?.();
            if (!app || canOpen)
                addItem(fileBtn.menu, 'New Window', () => app
                    ? app.open_new_window(-1) : spawnManagedGtkApp('nautilus --new-window'));
            for (const id of info?.list_actions?.() ?? []) {
                if (canOpen && id.toLowerCase() === 'new-window') continue;
                const title = info.get_action_name(id);
                if (title) addItem(fileBtn.menu, title, () =>
                    info.launch_action(id, (global as any).create_app_launch_context(0, -1)));
            }
            if (app) {
                const win = getFocusWin();
                if (win?.can_close?.())
                    addItem(fileBtn.menu, 'Close Window', () => win.delete(global.get_current_time()));
            }
            if (!fileBtn.menu.numMenuItems)
                addItem(fileBtn.menu, 'Open Files', () => spawnManagedGtkApp('nautilus --new-window'));
        });
        appBtn.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const hideItem = addItem(appBtn.menu, 'Hide Application', () => {
            if (currentApp) {
                for (const w of currentApp.get_windows()) w.minimize();
            } else {
                getFocusWin()?.minimize();
            }
        });
        addItem(appBtn.menu, 'Hide Others', () => {
            const fw = getFocusWin();
            const ws = global.workspace_manager?.get_active_workspace();
            for (const w of (ws?.list_windows() ?? [])) {
                if (w !== fw && !w.is_skip_taskbar() && w.can_minimize()) w.minimize();
            }
        });
        appBtn.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const quitItem = addItem(appBtn.menu, 'Quit Application', () => {
            if (currentApp) currentApp.request_quit();
            else getFocusWin()?.delete(global.get_current_time());
        });

        this._unsubs.push(hub.on('focus-app', (app: any | null) => {
            currentApp = app;
            if (!this._activeAppLabel) return;
            const name = app ? app.get_name() : 'Desktop';
            this._activeAppLabel.text = name;
            hideItem.label.text = app ? `Hide ${name}` : 'Hide Window';
            quitItem.label.text = app ? `Quit ${name}` : 'Close Window';
        }));

        const { btn: winBtn } = addMenuBtn('xde-menu-window', 'window', 'Window', 'macos-global-menu-btn', 3);
        addItem(winBtn.menu, 'Minimize', () => getFocusWin()?.minimize());
        addItem(winBtn.menu, 'Zoom / Maximize', () => {
            const w = getFocusWin();
            if (!w) return;
            if (w.is_maximized()) w.unmaximize();
            else w.maximize();
        });
        winBtn.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        addItem(winBtn.menu, 'Tile Left', () => {
            const w = getFocusWin();
            if (!w) return;
            const a = w.get_work_area_current_monitor();
            if (w.is_maximized()) w.unmaximize();
            w.move_resize_frame(true, a.x, a.y, Math.floor(a.width / 2), a.height);
        });
        addItem(winBtn.menu, 'Tile Right', () => {
            const w = getFocusWin();
            if (!w) return;
            const a = w.get_work_area_current_monitor();
            if (w.is_maximized()) w.unmaximize();
            const half = Math.floor(a.width / 2);
            w.move_resize_frame(true, a.x + half, a.y, a.width - half, a.height);
        });
        addItem(winBtn.menu, 'Center Window', () => {
            const w = getFocusWin();
            if (!w) return;
            const a = w.get_work_area_current_monitor();
            const r = w.get_frame_rect();
            if (w.is_maximized()) w.unmaximize();
            w.move_frame(true, a.x + Math.round((a.width - r.width) / 2), a.y + Math.round((a.height - r.height) / 2));
        });
        const aboveItem = addItem(winBtn.menu, 'Keep Always on Top', () => {
            const w = getFocusWin();
            if (!w) return;
            if (w.is_above?.()) w.unmake_above?.();
            else w.make_above?.();
        });
        this._bind(winBtn.menu, 'open-state-changed', (_m: any, open: boolean) => {
            if (open) {
                const w = getFocusWin();
                aboveItem.setOrnament(w?.is_above?.() ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
            }
        });
        addItem(winBtn.menu, 'Move to Next Workspace', () => {
            const w = getFocusWin();
            const mgr = global.workspace_manager;
            if (!w || !mgr) return;
            const idx = mgr.get_active_workspace_index();
            const target = mgr.get_workspace_by_index(Math.min(mgr.n_workspaces - 1, idx + 1));
            if (target) {
                w.change_workspace(target);
                target.activate_with_focus(w, global.get_current_time());
            }
        });
        addItem(winBtn.menu, 'Toggle Fullscreen', () => {
            const w = getFocusWin();
            if (!w) return;
            if (w.is_fullscreen()) w.unmake_fullscreen();
            else w.make_fullscreen();
        });
        winBtn.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        addItem(winBtn.menu, 'Mission Control', () => Main.overview.toggle());

        const { btn: toolsBtn } = addMenuBtn('xde-menu-tools', 'tools', 'Tools', 'macos-global-menu-btn', 4);
        addItem(toolsBtn.menu, 'Spotlight Search (Alt+Space)', () => this._cbs.openSpotlight());
        addItem(toolsBtn.menu, 'Applications', () => this._cbs.openAppsGrid());
        toolsBtn.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        addItem(toolsBtn.menu, 'Terminal (Ptyxis)', () => spawnManagedGtkApp('ptyxis --new-window'));
        addItem(toolsBtn.menu, 'Files', () => spawnManagedGtkApp('nautilus --new-window'));
        addItem(toolsBtn.menu, 'Screenshot', () => Main.screenshotUI?.open?.());
        toolsBtn.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        addItem(toolsBtn.menu, 'Display Settings…', () => spawnManagedGtkApp('gnome-control-center display'));
        addItem(toolsBtn.menu, 'Sound Settings…', () => spawnManagedGtkApp('gnome-control-center sound'));
        addItem(toolsBtn.menu, 'Appearance Settings…', () => spawnManagedGtkApp('gnome-control-center appearance'));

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
        spotlightBtn.add_child(new St.Icon({
            icon_name: 'edit-find-symbolic',
            style_class: 'system-status-icon',
            icon_size: 16,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._bind(spotlightBtn, 'button-press-event', () => {
            this._cbs.openSpotlight();
            return Clutter.EVENT_STOP;
        });
        panel.addToStatusArea('xde-spotlight', spotlightBtn, 0, 'right');
        this._createdButtons.push(spotlightBtn);

        // 6. macOS Tahoe Control Center crisp Cairo double-toggle icon (borderless, HiDPI-sharp, adaptive light/dark)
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
     * macOS Native BoxPointer Open/Close:
     * - Open : crisp ~40ms pure-opacity in-place appear (ZERO scale bounce, ZERO GNOME slide-down)
     * - Close: silky 170ms optical fade-out dissolve (0ms when switching horizontally or activating)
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
                animatePopoverOpen(this, fx);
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
                animatePopoverClose(this, fx, () => {
                    if (isActorAlive(this))
                        origClose.call(this, BoxPointer.PopupAnimation.NONE, onComplete);
                });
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
                    this.actor.opacity = 0;
                    this.actor.ease({
                        opacity: 255,
                        duration: 50,
                        mode: settle,
                        onStopped: () => { if (isActorAlive(this.actor)) this.actor.opacity = 255; },
                    });
                } else {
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
                    this.actor.ease({
                        opacity: 0,
                        duration: 110,
                        mode: settle,
                        onComplete: finish,
                    });
                } else {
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
                    this.box.opacity = 255;
                } else {
                    this.box.opacity = 0;
                    this.box.ease({
                        opacity: 255,
                        duration: 50,
                        mode: settle,
                        onStopped: () => { if (isActorAlive(this.box)) this.box.opacity = 255; },
                    });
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
                    this.box.ease({
                        opacity: 0,
                        duration: 120,
                        mode: settle,
                        onComplete: finish,
                    });
                } else {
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
