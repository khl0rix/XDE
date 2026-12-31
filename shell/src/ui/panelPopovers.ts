import { styleNotification } from './notificationCard.js';
import * as MessageList from 'resource:///org/gnome/shell/ui/messageList.js';
import Cairo from 'gi://cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import NM from 'gi://NM';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import UPower from 'gi://UPowerGlib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import { isActorAlive, SafeModalGrab, trackActor } from '../core/actorSafe.js';
import { MaterialTier, spawnManagedGtkApp } from '../core/config.js';
import { PowerProfilesClient, PowerProfileId } from '../core/powerProfiles.js';
import { GlassManager, SharedBackdropGroup } from '../compositor/glassManager.js';
import { settle } from '../compositor/timing.js';
import { animationsEnabled } from '../core/animationPolicy.js';
import {
    animateNotificationSlideIn,
    animateNotificationSlideOut,
    animatePopoverClose,
    animatePopoverOpen,
    cancelActorMotion,
} from '../compositor/motion.js';
import {
    WEEKDAY_LETTERS,
    WIDGET_MEDIUM_HEIGHT,
    WIDGET_RADIUS,
    WIDGET_SMALL_HEIGHT,
    batteryWidgetText,
    clockText,
    dateLine,
    monthGrid,
    weatherWidgetText,
} from './widgetLogic.js';

function drawRoundedRect(cr: any, x: number, y: number, w: number, h: number, r: number): void {
    const radius = Math.min(r, w * 0.5, h * 0.5);
    cr.newSubPath();
    cr.arc(x + w - radius, y + radius, radius, -Math.PI / 2, 0);
    cr.arc(x + w - radius, y + h - radius, radius, 0, Math.PI / 2);
    cr.arc(x + radius, y + h - radius, radius, Math.PI / 2, Math.PI);
    cr.arc(x + radius, y + radius, radius, Math.PI, (3 * Math.PI) / 2);
    cr.closePath();
}

const NC_SHADOW_X = 44;

interface CachedNcCard {
    card: any;
    notif: any;
}

interface ManagedPopover {
    id: string;
    overlay: any;
    card: any;
    effect: any;
    anchorBtn: any;
    grab: SafeModalGrab;
    isOpen: boolean;
}

/**
 * macOS 27 Standalone Top-Bar Popovers (Wi-Fi & Battery) + Frameless Right-Edge Notification Center.
 *
 * - Wi-Fi & Battery popovers use Class B motion: crisp ~45ms tactile open + 180ms silky dissolve close,
 *   plus a frosted active pill capsule around the clicked menu-bar icon.
 * - Notification Center uses Class C motion: zero sidebar box, floating Liquid Glass notification cards
 *   sliding from the right screen edge (`+370px -> 0`) with spring physics.
 */
export class PanelPopovers {
    private _glass: GlassManager;
    private _power: PowerProfilesClient;
    private _onBeforeOpen?: (immediate?: boolean) => void;
    private _onTopBarScrub?: (x: number, y: number, currentId: string) => boolean;
    private _registerScrub?: (target: { id: string; actor: any; openImmediate: () => void; isOpen: () => boolean }) => void;
    private _createdButtons: any[] = [];
    private _popovers: ManagedPopover[] = [];
    private _signals: Array<{ obj: any; id: number }> = [];

    // Wi-Fi popover state
    private _wifiSwitch: any = null;
    private _wifiSsidLbl: any = null;
    private _wifiOtherBox: any = null;
    private _wifiPop: ManagedPopover | null = null;
    private _nmClient: any = null;

    // Battery popover state (1:1 `apple-polish` Cairo numeric horizontal pill + ROG charge limit)
    private _batCanvas: any = null;
    private _batPctLbl: any = null;
    private _batSrcLbl: any = null;
    private _batLimitLbl: any = null;
    private _batTimerId = 0;
    private _batProxy: any = null;
    private _batProxyId = 0;
    private _batModeRows = new Map<PowerProfileId, any>();

    // Frameless Notification Center state (reusable card & glass pool)
    private _ncOverlay: any = null;
    private _ncRoot: any = null;
    private _ncList: any = null;
    private _ncWidgets: any = null;
    private _ncScroll: any = null;
    private _ncClear: any = null;
    private _ncGlass: SharedBackdropGroup | null = null;
    private _ncGroups = new Map<any, any>();
    private _expanded = new WeakSet<object>();
    private _week: any = null;
    private _ncEmptyCard: any = null;
    private _ncCardPool = new Map<any, CachedNcCard>();
    private _ncTraySignals: Array<{ obj: any; id: number }> = [];
    private _ncGrab = new SafeModalGrab();
    private _ncOpen = false;
    private _origDateMenuOpen: any = null;
    private _origDateMenuToggle: any = null;

    // Notification Center widget grid (clock/calendar, weather, battery/system)
    private _widgetTimerId = 0;
    private _clockTimeLbl: any = null;
    private _clockDateLbl: any = null;
    private _calMonthLbl: any = null;
    private _calGridBox: any = null;
    private _calBuiltFor = '';
    private _weatherLocLbl: any = null;
    private _weatherBigLbl: any = null;
    private _weatherSubLbl: any = null;
    private _weatherIcon: any = null;
    private _sysTitleLbl: any = null;
    private _sysBigLbl: any = null;
    private _sysSubLbl: any = null;
    private _sysRingCanvas: any = null;

    private _weatherInfo: any = null;
    private _weatherInfoSignalId = 0;
    private _weatherTriedAtUs = 0;
    private _weatherUpdatedAtUs = 0;
    private _interfaceSettings: any = null;
    private _widgetCards: any[] = [];

    constructor(
        glass: GlassManager,
        power: PowerProfilesClient,
        onBeforeOpen?: (immediate?: boolean) => void,
        onTopBarScrub?: (x: number, y: number, currentId: string) => boolean,
        registerScrub?: (target: { id: string; actor: any; openImmediate: () => void; isOpen: () => boolean }) => void,
    ) {
        this._glass = glass;
        this._power = power;
        this._onBeforeOpen = onBeforeOpen;
        this._onTopBarScrub = onTopBarScrub;
        this._registerScrub = registerScrub;

        this._buildWifiButton();
        this._buildBatteryButton();
        this._buildNotificationCenter();
        this._hookNotificationBanners();
    }

    private _hookNotificationBanners(): void {
        const bin = Main.messageTray?._bannerBin;
        if (!bin?.connect) return;
        const applyBannerGlass = (child: any) => {
            if (!isActorAlive(child)) return;
            this._glass.attach(child, {
                tier: MaterialTier.FrostedLiquidGlass,
                cornerRadius: 20,
                interactivePointer: false,
            });
        };
        for (const c of (bin.get_children?.() ?? [])) applyBannerGlass(c);
        this._signals.push({
            obj: bin,
            id: bin.connect('child-added', (_b: any, child: any) => applyBannerGlass(child)),
        });
    }

    private _makeActionRow(text: string, onClick: () => void): any {
        const btn = new St.Button({
            style_class: 'xde-pop-action-row',
            x_expand: true,
            reactive: true,
            can_focus: true,
        });
        const lbl = new St.Label({
            text,
            style_class: 'xde-pop-action-label',
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });
        btn.set_child(lbl);
        btn.connect('clicked', onClick);
        return btn;
    }

    public get hasOpenOverlay(): boolean {
        return this._ncOpen || this._popovers.some(p => p.isOpen);
    }

    private _closeAllPopovers(except?: ManagedPopover | null, immediate = false): void {
        for (const p of this._popovers) {
            if (p !== except && p.isOpen)
                this._closePopover(p, immediate);
        }
        if (this._ncOpen && except !== null)
            this.closeNotificationCenter(immediate);
    }

    private _createPopoverShell(id: string, anchorBtn: any, width: number, styleClass: string): ManagedPopover {
        const overlay = new St.Widget({
            reactive: true,
            visible: false,
        });
        const card = new St.BoxLayout({
            vertical: true,
            style_class: `xde-toolbar-popover ${styleClass}`,
            width,
            reactive: true,
        });
        overlay.add_child(card);
        Main.uiGroup.add_child(overlay);

        const effect = this._glass.attach(card, {
            tier: MaterialTier.FrostedLiquidGlass,
            cornerRadius: 15,
            interactivePointer: false,
        });
        trackActor(overlay);
        trackActor(card);

        const pop: ManagedPopover = {
            id,
            overlay,
            card,
            effect,
            anchorBtn,
            grab: new SafeModalGrab(),
            isOpen: false,
        };

        overlay.connect('button-press-event', (_a: any, ev: any) => {
            const [ex, ey] = ev.get_coords();
            const [cx, cy] = card.get_transformed_position();
            const [cw, ch] = card.get_transformed_size();
            if (ex < cx || ex > cx + cw || ey < cy || ey > cy + ch) {
                this._closePopover(pop);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        overlay.connect('motion-event', (_a: any, ev: any) => {
            if (!pop.isOpen || !this._onTopBarScrub) return Clutter.EVENT_PROPAGATE;
            const [ex, ey] = ev.get_coords();
            if (this._onTopBarScrub(ex, ey, pop.id))
                return Clutter.EVENT_STOP;
            return Clutter.EVENT_PROPAGATE;
        });
        overlay.connect('key-press-event', (_a: any, ev: any) => {
            if (ev.get_key_symbol() === Clutter.KEY_Escape) {
                this._closePopover(pop);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._popovers.push(pop);
        return pop;
    }

    private _openPopover(pop: ManagedPopover, beforeOpen?: () => void, immediate = false): void {
        if (pop.isOpen) {
            if (!immediate) this._closePopover(pop);
            return;
        }
        this._onBeforeOpen?.(immediate);
        this._closeAllPopovers(pop, immediate);
        beforeOpen?.();

        const mon = Main.layoutManager.primaryMonitor;
        if (mon) {
            pop.overlay.set_position(mon.x, mon.y);
            pop.overlay.set_size(mon.width, mon.height);
            const [bx] = pop.anchorBtn.get_transformed_position();
            const [bw] = pop.anchorBtn.get_transformed_size();
            const panelH = Main.panel?.height || 28;
            const maxW = Math.max(220, mon.width - 20);
            const cw = Math.min(pop.card.width || 260, maxW);
            const x = Math.max(8, Math.min(mon.width - cw - 10, Math.round(bx + bw * 0.5 - cw * 0.5)));
            pop.card.set_position(x, panelH + 6);
        }

        pop.isOpen = true;
        pop.anchorBtn.add_style_class_name('xde-panel-pill-active');
        pop.overlay.reactive = true;
        pop.overlay.visible = true;
        pop.grab.acquire(pop.overlay, Shell.ActionMode.POPUP);
        if (immediate) {
            cancelActorMotion(pop.card);
            pop.card.set({ opacity: 255, scale_x: 1.0, scale_y: 1.0, translation_x: 0, translation_y: 0 });
            pop.effect?.set_blur_mix?.(1.0);
            pop.effect?.set_opacity_factor?.(1.0);
            return;
        }
        animatePopoverOpen(pop.card, pop.effect);
    }

    private _closePopover(pop: ManagedPopover, immediate = false): void {
        if (!pop.isOpen) {
            pop.grab.release();
            return;
        }
        pop.isOpen = false;
        pop.anchorBtn.remove_style_class_name('xde-panel-pill-active');
        pop.grab.release();
        if (isActorAlive(pop.overlay)) pop.overlay.reactive = false;
        if (immediate) {
            cancelActorMotion(pop.card);
            if (isActorAlive(pop.card)) pop.card.opacity = 255;
            pop.effect?.set_blur_mix?.(1.0);
            pop.effect?.set_opacity_factor?.(1.0);
            if (isActorAlive(pop.overlay)) pop.overlay.visible = false;
            return;
        }
        animatePopoverClose(pop.card, pop.effect, () => {
            if (!pop.isOpen && isActorAlive(pop.overlay))
                pop.overlay.visible = false;
        });
    }

    private _buildWifiButton(): void {
        const panel = Main.panel;
        if (!panel) return;

        const btn = new PanelMenu.Button(0.5, 'Wi-Fi', true);
        btn.add_style_class_name('xde-panel-icon-btn');
        btn.set_style('-natural-hpadding: 9px; -minimum-hpadding: 9px;');
        btn.add_child(new St.Icon({
            icon_name: 'network-wireless-signal-excellent-symbolic',
            style_class: 'system-status-icon',
            icon_size: 16,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        }));

        const pop = this._createPopoverShell('wifi', btn, 286, 'xde-wifi-popover');
        this._wifiPop = pop;

        const header = new St.BoxLayout({ style_class: 'xde-pop-header', x_expand: true });
        header.add_child(new St.Label({ text: 'Wi-Fi', style_class: 'xde-pop-title', x_expand: true, y_align: Clutter.ActorAlign.CENTER }));
        this._wifiSwitch = new St.Button({ style_class: 'xde-mac-switch on', reactive: true, y_align: Clutter.ActorAlign.CENTER });
        this._wifiSwitch.set_child(new St.Widget({ style_class: 'xde-mac-switch-knob' }));
        this._wifiSwitch.connect('clicked', () => {
            const client = this._nmClient;
            if (client) client.wireless_enabled = !client.wireless_enabled;
        });
        header.add_child(this._wifiSwitch);
        pop.card.add_child(header);
        pop.card.add_child(new St.Widget({ style_class: 'xde-pop-sep' }));

        pop.card.add_child(new St.Label({ text: 'Known Network', style_class: 'xde-pop-section' }));
        const netRow = new St.BoxLayout({ style_class: 'xde-pop-net-row' });
        netRow.add_child(new St.Bin({
            style_class: 'xde-pop-net-badge',
            child: new St.Icon({ icon_name: 'network-wireless-symbolic', icon_size: 13 }),
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._wifiSsidLbl = new St.Label({ text: 'Connected', style_class: 'xde-pop-item-label', x_expand: true, y_align: Clutter.ActorAlign.CENTER });
        this._wifiSsidLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        netRow.add_child(this._wifiSsidLbl);
        netRow.add_child(new St.Icon({ icon_name: 'channel-secure-symbolic', icon_size: 12, style_class: 'xde-pop-muted-icon', y_align: Clutter.ActorAlign.CENTER }));
        pop.card.add_child(netRow);

        pop.card.add_child(new St.Widget({ style_class: 'xde-pop-sep' }));
        pop.card.add_child(new St.Label({ text: 'Other Networks', style_class: 'xde-pop-section' }));
        this._wifiOtherBox = new St.BoxLayout({ vertical: true, style_class: 'xde-pop-net-list', x_expand: true });
        pop.card.add_child(this._wifiOtherBox);

        pop.card.add_child(new St.Widget({ style_class: 'xde-pop-sep' }));
        const settingsBtn = this._makeActionRow('Wi-Fi Settings…', () => {
            this._closePopover(pop);
            spawnManagedGtkApp('gnome-control-center wifi');
        });
        pop.card.add_child(settingsBtn);

        btn.connect('button-press-event', () => {
            this._openPopover(pop, () => this._syncWifiPopover());
            return Clutter.EVENT_STOP;
        });

        panel.addToStatusArea('xde-wifi-popover', btn, 0, 'right');
        this._createdButtons.push(btn);
        this._registerScrub?.({
            id: 'wifi',
            actor: btn,
            isOpen: () => pop.isOpen,
            openImmediate: () => this._openPopover(pop, () => this._syncWifiPopover(), true),
        });
    }

    private _syncWifiPopover(): void {
        const client = Main.panel?.statusArea?.quickSettings?._network?._client;
        if (client && client !== this._nmClient) {
            this._nmClient = client;
            for (const signal of ['notify::wireless-enabled', 'notify::active-connections']) {
                this._signals.push({ obj: client, id: client.connect(signal, () => {
                    if (this._wifiPop?.isOpen) this._syncWifiPopover();
                }) });
            }
        }
        const on = Boolean(client?.wireless_enabled);
        if (this._wifiSwitch) {
            if (on) this._wifiSwitch.add_style_class_name('on');
            else this._wifiSwitch.remove_style_class_name('on');
        }

        let activeSsid = '';
        const otherAps: Array<{ ssid: string; strength: number; secured: boolean; device: any; ap: any }> = [];

        if (on && client) {
            try {
                const devices: any[] = client.get_devices?.() ?? [];
                const wifiDev = devices.find(d => d.get_device_type?.() === NM.DeviceType.WIFI);
                if (wifiDev) {
                    const activeAp = wifiDev.get_active_access_point?.();
                    const decodeSsid = (ap: any): string => {
                        const bytes = ap?.get_ssid?.();
                        if (!bytes) return '';
                        const data = bytes.get_data?.();
                        if (!data || data.length === 0) return '';
                        try { return NM.utils_ssid_to_utf8(data); } catch {
                            return new TextDecoder().decode(data);
                        }
                    };
                    if (activeAp) activeSsid = decodeSsid(activeAp);

                    const bySsid = new Map<string, { ssid: string; strength: number; secured: boolean; device: any; ap: any }>();
                    for (const ap of (wifiDev.get_access_points?.() ?? [])) {
                        const ssid = decodeSsid(ap).trim();
                        if (!ssid || ssid === activeSsid) continue;
                        const strength = Number(ap.get_strength?.() ?? 0);
                        const flags = Number(ap.get_flags?.() ?? 0) | Number(ap.get_wpa_flags?.() ?? 0) | Number(ap.get_rsn_flags?.() ?? 0);
                        const prev = bySsid.get(ssid);
                        if (!prev || strength > prev.strength) {
                            bySsid.set(ssid, { ssid, strength, secured: flags !== 0, device: wifiDev, ap });
                        }
                    }
                    otherAps.push(
                        ...[...bySsid.values()].sort((a, b) => b.strength - a.strength).slice(0, 5),
                    );
                }
            } catch { /* ignore */ }
        }

        if (this._wifiSsidLbl) {
            this._wifiSsidLbl.text = on ? (activeSsid || 'On') : 'Wi-Fi Turned Off';
        }

        if (this._wifiOtherBox) {
            this._wifiOtherBox.destroy_all_children();
            if (!on) {
                this._wifiOtherBox.add_child(new St.Label({
                    text: 'Turn on Wi-Fi to view networks',
                    style_class: 'xde-pop-empty-hint',
                }));
            } else if (otherAps.length === 0) {
                this._wifiOtherBox.add_child(new St.Label({
                    text: 'No other networks found',
                    style_class: 'xde-pop-empty-hint',
                }));
            } else {
                for (const net of otherAps) {
                    const rowBtn = new St.Button({
                        style_class: 'xde-pop-action-row',
                        x_expand: true,
                        reactive: true,
                    });
                    const inner = new St.BoxLayout({ style_class: 'xde-pop-mode-inner', x_expand: true });
                    const sigIcon = net.strength >= 75 ? 'network-wireless-signal-excellent-symbolic'
                        : net.strength >= 50 ? 'network-wireless-signal-good-symbolic'
                        : net.strength >= 25 ? 'network-wireless-signal-ok-symbolic'
                        : 'network-wireless-signal-weak-symbolic';
                    inner.add_child(new St.Icon({ icon_name: sigIcon, icon_size: 13, y_align: Clutter.ActorAlign.CENTER }));
                    const lbl = new St.Label({
                        text: net.ssid,
                        style_class: 'xde-pop-item-label',
                        x_expand: true,
                        x_align: Clutter.ActorAlign.START,
                        y_align: Clutter.ActorAlign.CENTER,
                    });
                    lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                    inner.add_child(lbl);
                    if (net.secured) {
                        inner.add_child(new St.Icon({
                            icon_name: 'channel-secure-symbolic',
                            icon_size: 11,
                            style_class: 'xde-pop-muted-icon',
                            y_align: Clutter.ActorAlign.CENTER,
                        }));
                    }
                    rowBtn.set_child(inner);
                    rowBtn.connect('clicked', () => {
                        if (this._wifiPop) this._closePopover(this._wifiPop);
                        try {
                            const conns: any[] = client?.get_connections?.() ?? [];
                            const match = conns.find((c: any) => {
                                const sw = c.get_setting_wireless?.();
                                const b = sw?.get_ssid?.()?.get_data?.();
                                if (!b) return false;
                                try { return NM.utils_ssid_to_utf8(b) === net.ssid; } catch { return false; }
                            });
                            if (match && client) {
                                client.activate_connection_async(match, net.device, net.ap.get_path(), null, null);
                            } else {
                                spawnManagedGtkApp('gnome-control-center wifi');
                            }
                        } catch {
                            spawnManagedGtkApp('gnome-control-center wifi');
                        }
                    });
                    this._wifiOtherBox.add_child(rowBtn);
                }
            }
        }
    }

    private _readBatteryStatus(): { pct: number; charging: boolean; fullyCharged: boolean; seconds: number; present: boolean } {
        try {
            const proxy = this._batProxy ?? Main.panel?.statusArea?.quickSettings?._system?._systemItem?.powerToggle?._proxy;
            if (proxy && typeof proxy.Percentage === 'number' && Number.isFinite(proxy.Percentage) && proxy.IsPresent !== false) {
                const pct = Math.max(0, Math.min(100, Math.round(proxy.Percentage)));
                const state = proxy.State;
                const charging = state === UPower.DeviceState.CHARGING;
                const fullyCharged = state === UPower.DeviceState.FULLY_CHARGED;
                const seconds = charging ? Number(proxy.TimeToFull || 0) : Number(proxy.TimeToEmpty || 0);
                return { pct, charging, fullyCharged, seconds, present: true };
            }
        } catch { /* fallback to sysfs */ }

        for (const bat of ['BAT1', 'BAT0', 'BATT']) {
            const capPath = `/sys/class/power_supply/${bat}/capacity`;
            const statPath = `/sys/class/power_supply/${bat}/status`;
            if (GLib.file_test(capPath, GLib.FileTest.EXISTS)) {
                try {
                    const [, capBytes] = GLib.file_get_contents(capPath);
                    const pct = Math.max(0, Math.min(100, parseInt(new TextDecoder().decode(capBytes).trim(), 10) || 100));
                    let charging = false;
                    let fullyCharged = false;
                    if (GLib.file_test(statPath, GLib.FileTest.EXISTS)) {
                        const [, stBytes] = GLib.file_get_contents(statPath);
                        const st = new TextDecoder().decode(stBytes).trim().toLowerCase();
                        charging = st === 'charging';
                        fullyCharged = st === 'full' || st === 'not charging';
                    }
                    return { pct, charging, fullyCharged, seconds: 0, present: true };
                } catch { /* ignore */ }
            }
        }
        return { pct: 100, charging: false, fullyCharged: true, seconds: 0, present: false };
    }

    public repaintBatteryCanvas(): void {
        if (isActorAlive(this._batCanvas))
            this._batCanvas.queue_repaint();
    }

    private _refreshChargeLimitAsync(): void {
        const paths = [
            '/sys/class/power_supply/BAT1/charge_control_end_threshold',
            '/sys/class/power_supply/BAT0/charge_control_end_threshold',
        ];
        const found = paths.find(p => GLib.file_test(p, GLib.FileTest.EXISTS));
        if (!found || !isActorAlive(this._batLimitLbl)) {
            if (isActorAlive(this._batLimitLbl)) this._batLimitLbl.visible = false;
            return;
        }
        try {
            const file = Gio.File.new_for_path(found);
            file.load_contents_async(null, (f: any, res: any) => {
                if (!isActorAlive(this._batLimitLbl)) return;
                try {
                    const [ok, bytes] = f.load_contents_finish(res);
                    if (ok) {
                        const lim = new TextDecoder().decode(bytes).trim();
                        if (lim) {
                            this._batLimitLbl.text = `Charge Limit: ${lim}%`;
                            this._batLimitLbl.visible = true;
                            return;
                        }
                    }
                } catch { /* ignore */ }
                this._batLimitLbl.visible = false;
            });
        } catch {
            if (isActorAlive(this._batLimitLbl)) this._batLimitLbl.visible = false;
        }
    }

    private _buildBatteryButton(): void {
        const panel = Main.panel;
        if (!panel) return;
        this._batProxy = Main.panel?.statusArea?.quickSettings?._system?._systemItem?.powerToggle?._proxy ?? null;
        const info = this._readBatteryStatus();
        if (!info.present) return;

        const btn = new PanelMenu.Button(0.5, 'Battery', true);
        btn.add_style_class_name('macos-battery-button');
        btn.add_style_class_name('xde-panel-icon-btn');
        btn.set_style('-natural-hpadding: 9px; -minimum-hpadding: 9px;');

        // 1:1 `apple-polish` Cairo 26x13 borderless horizontal translucent battery capsule with centered Inter digits
        const canvas = new St.DrawingArea({
            style_class: 'macos-battery-pill',
            y_align: Clutter.ActorAlign.CENTER,
            width: 26,
            height: 13,
        });
        trackActor(canvas);
        canvas.connect('repaint', (area: any) => {
            const cr = area.get_context();
            const [w, h] = area.get_surface_size();
            const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
            const { pct, charging } = this._readBatteryStatus();

            cr.setOperator(Cairo.Operator.CLEAR);
            cr.paint();
            cr.setOperator(Cairo.Operator.OVER);

            const nubW = 1.8 * scale;
            const nubGap = 1.0 * scale;
            const bodyW = w - nubW - nubGap;
            const bodyH = h - 0.8 * scale;
            const bodyX = 0;
            const bodyY = 0.4 * scale;
            const radius = 3.6 * scale;

            const isLightBg = Main.panel?.has_style_class_name?.('macos-panel-light-bg') ?? false;
            drawRoundedRect(cr, bodyX, bodyY, bodyW, bodyH, radius);
            if (isLightBg) cr.setSourceRGBA(0, 0, 0, 0.20);
            else cr.setSourceRGBA(1, 1, 1, 0.28);
            cr.fill();

            // Positive terminal nub on right
            const nubH = bodyH * 0.36;
            const nubX = bodyX + bodyW + nubGap;
            const nubY = bodyY + (bodyH - nubH) * 0.5;
            cr.newSubPath();
            cr.arc(nubX, nubY + nubH * 0.5, nubH * 0.5, -Math.PI / 2, Math.PI / 2);
            cr.closePath();
            if (isLightBg) cr.setSourceRGBA(0, 0, 0, 0.38);
            else cr.setSourceRGBA(1, 1, 1, 0.44);
            cr.fill();

            // Inner charge fill clipped to capsule (charging = macOS green #34c759, low <= 20% = red #ff3b30)
            const fillW = bodyW * (pct / 100);
            let fillR = isLightBg ? 0.10 : 0.94;
            let fillG = isLightBg ? 0.11 : 0.95;
            let fillB = isLightBg ? 0.13 : 0.97;
            let fillA = isLightBg ? 0.86 : 0.88;
            let darkText = isLightBg ? (pct < 52) : (pct >= 52);
            if (charging) {
                fillR = 0.204; fillG = 0.780; fillB = 0.349; fillA = 0.96;
                darkText = false;
            } else if (pct <= 20) {
                fillR = 1.0; fillG = 0.231; fillB = 0.188; fillA = 0.96;
                darkText = false;
            }

            if (fillW > 0.5) {
                cr.save();
                drawRoundedRect(cr, bodyX, bodyY, bodyW, bodyH, radius);
                cr.clip();
                cr.rectangle(bodyX, bodyY, fillW, bodyH);
                cr.setSourceRGBA(fillR, fillG, fillB, fillA);
                cr.fill();
                cr.restore();
            }

            const text = `${pct}`;
            cr.selectFontFace('Inter', Cairo.FontSlant.NORMAL, Cairo.FontWeight.BOLD);
            cr.setFontSize((pct === 100 ? 8.6 : 9.8) * scale);
            const ext = cr.textExtents(text);
            const tx = bodyX + (bodyW - ext.width) * 0.5 - ext.xBearing;
            const ty = bodyY + (bodyH - ext.height) * 0.5 - ext.yBearing;
            if (darkText) cr.setSourceRGBA(0.08, 0.08, 0.10, 0.95);
            else cr.setSourceRGBA(1.0, 1.0, 1.0, 0.98);
            cr.moveTo(tx, ty);
            cr.showText(text);
            cr.$dispose();
        });
        this._batCanvas = canvas;
        btn.add_child(canvas);

        if (this._batProxy?.connect) {
            try {
                this._batProxyId = this._batProxy.connect('g-properties-changed', () => this._syncBatteryPopover());
            } catch { /* ignore */ }
        }
        this._batTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 30, () => {
            this.repaintBatteryCanvas();
            return GLib.SOURCE_CONTINUE;
        });

        const pop = this._createPopoverShell('battery', btn, 258, 'xde-battery-popover');

        const header = new St.BoxLayout({ style_class: 'xde-pop-header', x_expand: true });
        header.add_child(new St.Label({ text: 'Battery', style_class: 'xde-pop-title', x_expand: true }));
        this._batPctLbl = new St.Label({ text: `${info.pct}%`, style_class: 'xde-pop-pct' });
        header.add_child(this._batPctLbl);
        pop.card.add_child(header);

        this._batSrcLbl = new St.Label({
            text: info.charging ? 'Power Source: Power Adapter' : 'Power Source: Battery',
            style_class: 'xde-pop-section',
        });
        pop.card.add_child(this._batSrcLbl);
        this._batLimitLbl = new St.Label({
            text: '',
            style_class: 'xde-pop-section',
            visible: false,
        });
        trackActor(this._batLimitLbl);
        pop.card.add_child(this._batLimitLbl);
        pop.card.add_child(new St.Widget({ style_class: 'xde-pop-sep' }));
        pop.card.add_child(new St.Label({ text: 'Energy Mode', style_class: 'xde-pop-section' }));

        const modes: Array<{ id: PowerProfileId; label: string; icon: string }> = [
            { id: 'power-saver', label: 'Low Power', icon: 'power-profile-power-saver-symbolic' },
            { id: 'balanced', label: 'Balanced', icon: 'power-profile-balanced-symbolic' },
            { id: 'performance', label: 'Performance', icon: 'power-profile-performance-symbolic' },
        ];
        for (const m of modes) {
            const r = new St.Button({ style_class: 'xde-pop-action-row', x_expand: true, reactive: true });
            const box = new St.BoxLayout({
                style_class: 'xde-pop-mode-inner',
                x_expand: true,
                x_align: Clutter.ActorAlign.FILL,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const badge = new St.Bin({
                style_class: 'xde-pop-mode-badge',
                child: new St.Icon({ icon_name: m.icon, icon_size: 13 }),
                y_align: Clutter.ActorAlign.CENTER,
            });
            box.add_child(badge);
            box.add_child(new St.Label({
                text: m.label,
                style_class: 'xde-pop-item-label',
                x_expand: true,
                x_align: Clutter.ActorAlign.START,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            r.set_child(box);
            r.connect('clicked', () => {
                this._power.setProfile(m.id);
                this._syncBatteryPopover();
            });
            pop.card.add_child(r);
            this._batModeRows.set(m.id, r);
        }

        pop.card.add_child(new St.Widget({ style_class: 'xde-pop-sep' }));
        const setBtn = this._makeActionRow('Battery Settings…', () => {
            this._closePopover(pop);
            spawnManagedGtkApp('gnome-control-center power');
        });
        pop.card.add_child(setBtn);

        btn.connect('button-press-event', () => {
            this._openPopover(pop, () => this._syncBatteryPopover());
            return Clutter.EVENT_STOP;
        });

        panel.addToStatusArea('xde-battery-popover', btn, 0, 'right');
        this._createdButtons.push(btn);
        this._registerScrub?.({
            id: 'battery',
            actor: btn,
            isOpen: () => pop.isOpen,
            openImmediate: () => this._openPopover(pop, () => this._syncBatteryPopover(), true),
        });
        this._syncBatteryPopover();
    }

    private _syncBatteryPopover(): void {
        const info = this._readBatteryStatus();
        if (this._batPctLbl) this._batPctLbl.text = `${info.pct}%`;
        if (this._batSrcLbl) {
            let status = info.charging ? 'Charging' : info.fullyCharged ? 'Fully Charged' : 'On Battery';
            if (info.seconds > 0) {
                const dur = info.seconds >= 3600
                    ? `${Math.floor(info.seconds / 3600)}h ${Math.floor((info.seconds % 3600) / 60)}m`
                    : `${Math.max(1, Math.floor(info.seconds / 60))}m`;
                status += ` · ${dur}`;
            }
            this._batSrcLbl.text = `Power Source: ${info.charging || info.fullyCharged ? 'Power Adapter' : 'Battery'} (${status})`;
        }
        this._refreshChargeLimitAsync();
        this.repaintBatteryCanvas();
        if (this._ncOpen)
            this._syncSystemWidget();
        for (const [id, row] of this._batModeRows) {
            if (id === this._power.activeProfile) row.add_style_class_name('active');
            else row.remove_style_class_name('active');
        }
    }

    private _buildNotificationCenter(): void {
        const dateMenu = Main.panel?.statusArea?.dateMenu;
        if (!dateMenu) return;

        this._ncOverlay = new St.Widget({
            name: 'xde-nc-scrim',
            reactive: true,
            visible: false,
        });
        this._ncOverlay.connect('button-press-event', (_a: any, ev: any) => {
            const [ex, ey] = ev.get_coords();
            const [rx, ry] = this._ncRoot.get_transformed_position();
            const [rw, rh] = this._ncRoot.get_transformed_size();
            if (ex < rx + NC_SHADOW_X || ex > rx + rw - NC_SHADOW_X || ey < ry || ey > ry + rh) {
                this.closeNotificationCenter();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._ncOverlay.connect('motion-event', (_a: any, ev: any) => {
            if (!this._ncOpen || !this._onTopBarScrub) return Clutter.EVENT_PROPAGATE;
            const [ex, ey] = ev.get_coords();
            if (this._onTopBarScrub(ex, ey, 'nc'))
                return Clutter.EVENT_STOP;
            return Clutter.EVENT_PROPAGATE;
        });
        this._ncOverlay.connect('key-press-event', (_a: any, ev: any) => {
            if (ev.get_key_symbol() === Clutter.KEY_Escape) {
                this.closeNotificationCenter();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Frameless right-edge container (ZERO background drawer box — just floating cards!
        // Includes transparent 36px horizontal shadow gutters so St.ScrollView never clips shadows.)
        this._ncRoot = new St.BoxLayout({
            vertical: true,
            style_class: 'xde-nc-root',
            width: 356 + NC_SHADOW_X * 2,
            reactive: true,
        });

        const hdr = new St.BoxLayout({ style_class: 'xde-nc-header', x_expand: true });
        hdr.add_child(new St.Label({ text: 'Notification Center', style_class: 'xde-nc-title',
            x_expand: true, y_align: Clutter.ActorAlign.CENTER }));
        const clearBtn = new St.Button({
            accessible_name: 'Clear All Notifications', style_class: 'xde-nc-clear-pill',
            child: new St.Icon({ icon_name: 'window-close-symbolic', icon_size: 12 }),
            reactive: true, y_align: Clutter.ActorAlign.CENTER,
        });
        clearBtn.connect('clicked', () => this._clearAllNotifications());
        this._ncClear = clearBtn;
        hdr.add_child(clearBtn);
        this._ncRoot.add_child(hdr);

        const scroll = new St.ScrollView({
            style_class: 'xde-nc-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            y_expand: false,
            x_expand: true,
        });
        // Direct St.ScrollView child clips to its content_box (inside its own CSS padding),
        // so keep zero padding on the viewport wrapper and put the shadow-gutter padding on `_ncList`.
        const viewport = new St.BoxLayout({ vertical: true, x_expand: true });
        this._ncList = new St.BoxLayout({ vertical: true, style_class: 'xde-nc-list', x_expand: true });
        viewport.add_child(this._ncList);
        scroll.set_child(viewport);
        this._ncRoot.add_child(scroll);

        this._ncScroll = scroll;
        this._ncWidgets = this._buildWidgets();
        this._ncWidgets.visible = false;
        this._ncList.add_child(this._ncWidgets);
        const footer = new St.BoxLayout({
            style_class: 'xde-nc-footer',
            x_align: Clutter.ActorAlign.CENTER,
            translation_y: -38,
        });
        const settingsBtn = new St.Button({ label: 'Edit Widgets', style_class: 'xde-nc-edit-pill', reactive: true });
        settingsBtn.connect('clicked', () => {
            this._ncWidgets.visible = !this._ncWidgets.visible;
            settingsBtn.label = this._ncWidgets.visible ? 'Done' : 'Edit Widgets';
            this._sizeNotificationList();
            if (this._ncWidgets.visible) {
                this._syncWidgets();
                this._refreshWeather();
                this._startWidgetTimer();
                scroll.vadjustment?.set_value?.(0);
            } else this._stopWidgetTimer();
        });
        const preferences = new St.Button({
            child: new St.Icon({ icon_name: 'emblem-system-symbolic', icon_size: 13 }),
            accessible_name: 'Notification Settings', style_class: 'xde-nc-clear-pill', reactive: true,
        });
        preferences.connect('clicked', () => {
            this.closeNotificationCenter();
            spawnManagedGtkApp('gnome-control-center notifications');
        });
        footer.add_child(settingsBtn);
        footer.add_child(preferences);
        this._ncRoot.add_child(footer);

        this._ncOverlay.add_child(this._ncRoot);
        try { this._ncOverlay.set_offscreen_redirect?.(0 as any); } catch { /* ignore */ }
        const ncCaptureAnchor = this._glass.addPanelSurround(this._ncOverlay, this._ncRoot, this._ncRoot, 22, NC_SHADOW_X);
        Main.uiGroup.add_child(this._ncOverlay);

        // Capture clean stage below surround halo before cards, header text and children paint.
        this._ncGlass = this._glass.createSharedGroup(this._ncRoot, 17, ncCaptureAnchor);
        this._ncGlass.attachCapsule(preferences, MaterialTier.CapsuleLiquidGlass, 13);
        this._ncGlass.attachCapsule(clearBtn, MaterialTier.CapsuleLiquidGlass, 13);
        this._ncGlass.attachCapsule(settingsBtn, MaterialTier.CapsuleLiquidGlass, 14);
        for (const card of this._widgetCards)
            this._ncGlass.attachCapsule(card, MaterialTier.FrostedLiquidGlass, WIDGET_RADIUS);

        // Persistent reusable empty-state card (glass attached ONCE!)
        this._ncEmptyCard = new St.BoxLayout({ vertical: true, style_class: 'xde-nc-empty-card', height: 92, x_expand: true, y_expand: false });
        const emptyInner = new St.BoxLayout({ vertical: true, style_class: 'xde-nc-empty-inner', x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER, y_expand: true });
        emptyInner.add_child(new St.Icon({
            icon_name: 'preferences-system-notifications-symbolic',
            icon_size: 20,
            style_class: 'xde-nc-empty-icon',
            x_align: Clutter.ActorAlign.CENTER,
        }));
        emptyInner.add_child(new St.Label({
            text: 'No Notifications',
            style_class: 'xde-nc-empty-label',
            x_align: Clutter.ActorAlign.CENTER,
        }));
        emptyInner.add_child(new St.Label({
            text: 'You’re all caught up',
            style_class: 'xde-nc-empty-sub',
            x_align: Clutter.ActorAlign.CENTER,
        }));
        this._ncEmptyCard.add_child(emptyInner);
        trackActor(this._ncEmptyCard);
        this._ncList.add_child(this._ncEmptyCard);
        this._ncGlass?.attachCapsule(this._ncEmptyCard, MaterialTier.FrostedLiquidGlass, 20);

        // Live sync when notifications arrive/clear while NC is open
        const tray = Main.messageTray;
        if (tray?.connect) {
            const onTrayChanged = () => {
                if (this._ncOpen) this._populateNotifications();
            };
            const watchSource = (source: any) => {
                source.connectObject('notification-added', onTrayChanged,
                    'notification-removed', onTrayChanged, this._ncRoot);
            };
            for (const source of tray.getSources()) watchSource(source);
            this._ncTraySignals.push(
                { obj: tray, id: tray.connect('source-added', (_tray: any, source: any) => {
                    watchSource(source);
                    onTrayChanged();
                }) },
                { obj: tray, id: tray.connect('source-removed', onTrayChanged) },
            );
        }

        // Intercept GNOME stock dateMenu.menu.open & toggle directly so the stock Calendar popup
        // NEVER opens; clicking the top-right Clock cleanly toggles our frameless Notification Center!
        if (dateMenu.menu) {
            this._origDateMenuOpen = dateMenu.menu.open;
            this._origDateMenuToggle = dateMenu.menu.toggle;
            try { dateMenu.menu.close?.(false); } catch { /* ignore */ }
            dateMenu.menu.open = () => {
                this.openNotificationCenter();
            };
            dateMenu.menu.toggle = () => {
                this.toggleNotificationCenter();
            };
        }
        this._registerScrub?.({
            id: 'nc',
            actor: dateMenu,
            isOpen: () => this._ncOpen,
            openImmediate: () => this.openNotificationCenter(true),
        });
    }

    /**
     * Incrementally reconciles Notification Center cards & reuses existing glass effects
     * (ZERO full destroy+rebuild FBO churn on open!).
     */
    private _populateNotifications(): void {
        if (!isActorAlive(this._ncList)) return;

        const sources: any[] = Main.messageTray?.getSources?.() ?? [];
        const stamp = (n: any) => n.datetime?.to_unix?.() ?? 0;
        const groups = sources.map(source => ({
            source, items: [...(source.notifications ?? [])].sort((a,b) => stamp(b) - stamp(a)),
        })).filter(g => g.items.length).sort((a,b) => stamp(b.items[0]) - stamp(a.items[0]));
        const shown = groups.flatMap(g => g.items);
        for (const [source, button] of this._ncGroups) {
            if (!groups.some(g => g.source === source && g.items.length > 2)) {
                button.destroy();
                this._ncGroups.delete(source);
            }
        }
        const activeSet = new Set(shown);

        // Capture live Y positions before removing/reordering so surviving cards
        // smoothly FLIP-slide upward when notifications above them are cleared.
        const beforeY = new Map<any, number>();
        if (this._ncOpen && animationsEnabled()) {
            for (const rec of this._ncCardPool.values()) {
                if (isActorAlive(rec.card) && rec.card.mapped && rec.card.visible) {
                    const [, y] = rec.card.get_transformed_position();
                    if (Number.isFinite(y))
                        beforeY.set(rec.card, y);
                }
            }
        }

        // 1. Remove cards for dismissed notifications only
        for (const [notif, rec] of [...this._ncCardPool.entries()]) {
            if (!activeSet.has(notif)) {
                this._ncCardPool.delete(notif);
                if (isActorAlive(rec.card)) {
                    this._ncGlass?.detachCapsule(rec.card);
                    rec.card.destroy();
                }
            }
        }

        // 2. Toggle persistent empty-state card cleanly
        if (isActorAlive(this._ncEmptyCard))
            this._ncEmptyCard.visible = shown.length === 0;

        // 3. Reuse existing cards & glass effects; only build cards for brand-new notifications
        let orderIdx = 0;
        for (const { source, items } of groups) {
            const collapsed = items.length > 2 && !this._expanded.has(source);
            if (items.length > 2) {
                let toggle = this._ncGroups.get(source);
                if (!toggle) {
                    toggle = new St.Button({ style_class: 'xde-nc-group', x_align: Clutter.ActorAlign.START });
                    toggle.connect('clicked', () => {
                        if (this._expanded.has(source)) this._expanded.delete(source);
                        else this._expanded.add(source);
                        this._populateNotifications();
                    });
                    this._ncGroups.set(source, toggle);
                    this._ncList.add_child(toggle);
                }
                toggle.label = `${source.title} · ${items.length}  ${collapsed ? 'Show all' : 'Show less'}`;
                this._ncList.set_child_at_index(toggle, orderIdx++);
            }
            for (const notif of items) {
                const visible = !collapsed || notif === items[0];
                if (!visible && !this._ncCardPool.has(notif)) continue;
                let rec = this._ncCardPool.get(notif);
                if (!rec || !isActorAlive(rec.card)) {
                    // Native bindings keep the icon, timestamp, text and actions in sync with the toast.
                    const card = new (MessageList as any).NotificationMessage(notif);
                    styleNotification(card);
                    card.x_expand = true;
                    trackActor(card);
                    card.connect('clicked', () => this.closeNotificationCenter());
                    this._ncList.add_child(card);
                    this._ncGlass?.attachCapsule(card, MaterialTier.FrostedLiquidGlass, 20);
                    rec = { card, notif };
                    this._ncCardPool.set(notif, rec);
                }
                if (isActorAlive(rec.card) && rec.card.get_parent?.() === this._ncList) {
                    rec.card.visible = visible;
                    this._ncList.set_child_at_index(rec.card, orderIdx++);
                }
            }
        }

        this._ncClear.visible = shown.length > 0;
        this._ncList.set_child_at_index(this._ncWidgets, 0);
        this._sizeNotificationList();

        // 4. FLIP-animate surviving notification cards smoothly into their new Y slots
        if (beforeY.size > 0 && this._ncOpen && animationsEnabled() && isActorAlive(this._ncList)) {
            let paintId = 0;
            paintId = global.stage.connect('before-paint', () => {
                if (paintId) {
                    try { global.stage.disconnect(paintId); } catch { /* ignore */ }
                    paintId = 0;
                }
                if (!this._ncOpen || !isActorAlive(this._ncList))
                    return;
                for (const [card, oldY] of beforeY) {
                    if (!isActorAlive(card) || !card.mapped || !card.visible) continue;
                    const [, nowY] = card.get_transformed_position();
                    const deltaY = (Number.isFinite(card.translation_y) ? card.translation_y : 0) + (oldY - nowY);
                    if (!Number.isFinite(deltaY) || Math.abs(deltaY) < 1.5) continue;
                    card.remove_transition('translation-y');
                    card.translation_y = deltaY;
                    card.ease({
                        translation_y: 0,
                        duration: 240,
                        mode: settle,
                    });
                }
            });
            this._ncList.queue_redraw();
        }
    }

    private _sizeNotificationList(): void {
        const available = Math.max(80, this._ncOverlay.height - this._ncRoot.y - 72);
        const [, natural] = this._ncList.get_preferred_height(this._ncRoot.width);
        const overflows = Math.ceil(natural) > available;
        this._ncScroll.height = Math.min(available, Math.ceil(natural) + 2);
        if (overflows)
            this._ncScroll.add_style_class_name('xde-nc-scroll-overflow');
        else
            this._ncScroll.remove_style_class_name('xde-nc-scroll-overflow');
    }

    public getNcReuseStats() {
        return {
            open: this._ncOpen,
            pooledCards: this._ncCardPool.size,
            translationX: isActorAlive(this._ncRoot) ? this._ncRoot.translation_x : 0,
            opacity: isActorAlive(this._ncRoot) ? this._ncRoot.opacity : 0,
        };
    }

    private _clearAllNotifications(): void {
        try {
            const section = Main.panel?.statusArea?.dateMenu?._messageList?._notificationSection;
            section?.clear?.();
            for (const src of (Main.messageTray?.getSources?.() ?? [])) {
                for (const n of [...(src.notifications ?? [])]) n.destroy?.();
            }
        } catch { /* ignore */ }
        this._populateNotifications();
    }

    private _showWeek(offset: number): void {
        if (!isActorAlive(this._week)) return;
        this._week.destroy_all_children();
        const today = GLib.DateTime.new_now_local();
        const monday = today.add_days(1 - today.get_day_of_week() + offset * 7);
        const arrow = (delta: number) => {
            const button = new St.Button({
                label: delta < 0 ? '‹' : '›', accessible_name: delta < 0 ? 'Previous week' : 'Next week',
                style_class: 'xde-calendar-arrow', reactive: true, can_focus: true,
            });
            button.connect('clicked', () => this._showWeek(offset + delta));
            this._week.add_child(button);
        };
        arrow(-1);
        for (let i = 0; i < 7; i++) {
            const day = monday.add_days(i);
            const current = !offset && i + 1 === today.get_day_of_week();
            const label = new St.Label({
                text: day.format('%a\n%d'), accessible_name: day.format('%x'),
                style_class: 'xde-calendar-day' + (current ? ' today' : ''),
            });
            label.clutter_text.set_line_alignment(Pango.Alignment.CENTER);
            this._week.add_child(label);
        }
        arrow(1);
    }

    /**
     * macOS-style widget grid: medium Clock/Calendar card (both columns),
     * small Weather + Battery/System cards (2-column grid, 10px gutters,
     * 22px radius). Cards are buttons like real widgets (tap opens the app).
     */
    private _buildWidgets(): any {
        const makeCard = (styleClass: string, height: number, onClick: () => void): { card: any; body: any } => {
            const card = new St.Button({
                style_class: `xde-widget-card ${styleClass}`,
                height,
                x_expand: true,
                reactive: true,
                can_focus: true,
            });
            const body = new St.BoxLayout({ vertical: true, style_class: 'xde-widget-body', x_expand: true, y_expand: true });
            card.set_child(body);
            card.connect('clicked', onClick);
            trackActor(card);
            this._widgetCards.push(card);
            return { card, body };
        };
        const titleRow = (iconName: string, text: string): { row: any; label: any } => {
            const row = new St.BoxLayout({ style_class: 'xde-widget-title-row', x_expand: true });
            row.add_child(new St.Icon({ icon_name: iconName, icon_size: 12, style_class: 'xde-widget-title-icon', y_align: Clutter.ActorAlign.CENTER }));
            const label = new St.Label({ text, style_class: 'xde-widget-title', x_expand: true, y_align: Clutter.ActorAlign.CENTER });
            label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            row.add_child(label);
            return { row, label };
        };

        const grid = new St.BoxLayout({ vertical: true, style_class: 'xde-widget-grid', x_expand: true });

        // Medium: clock + date on the left, mini month calendar on the right.
        const clock = makeCard('xde-widget-clock', WIDGET_MEDIUM_HEIGHT, () => {
            this.closeNotificationCenter();
            spawnManagedGtkApp('gnome-calendar');
        });
        const clockRow = new St.BoxLayout({ style_class: 'xde-widget-clock-row', x_expand: true, y_expand: true });
        const clockCol = new St.BoxLayout({ vertical: true, style_class: 'xde-widget-clock-col', x_expand: true, y_align: Clutter.ActorAlign.CENTER });
        this._clockDateLbl = new St.Label({ text: '', style_class: 'xde-widget-date' });
        this._clockDateLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._clockTimeLbl = new St.Label({ text: '', style_class: 'xde-widget-time' });
        clockCol.add_child(this._clockDateLbl);
        clockCol.add_child(this._clockTimeLbl);
        clockRow.add_child(clockCol);
        const calCol = new St.BoxLayout({ vertical: true, style_class: 'xde-widget-cal', y_align: Clutter.ActorAlign.CENTER });
        this._calMonthLbl = new St.Label({ text: '', style_class: 'xde-widget-cal-month', x_align: Clutter.ActorAlign.CENTER });
        calCol.add_child(this._calMonthLbl);
        this._calGridBox = new St.BoxLayout({ vertical: true, style_class: 'xde-widget-cal-grid' });
        calCol.add_child(this._calGridBox);
        clockRow.add_child(calCol);
        clock.body.add_child(clockRow);
        grid.add_child(clock.card);

        const row2 = new St.BoxLayout({ style_class: 'xde-widget-row', x_expand: true });

        // Small: weather (GWeather when available, placeholder otherwise).
        const weather = makeCard('xde-widget-weather', WIDGET_SMALL_HEIGHT, () => {
            this.closeNotificationCenter();
            spawnManagedGtkApp('gnome-weather');
        });
        const wTitle = titleRow('weather-clear-symbolic', 'Weather');
        this._weatherLocLbl = wTitle.label;
        weather.body.add_child(wTitle.row);
        const wBigRow = new St.BoxLayout({ style_class: 'xde-widget-big-row', x_expand: true });
        this._weatherBigLbl = new St.Label({ text: '--°', style_class: 'xde-widget-big', y_align: Clutter.ActorAlign.CENTER });
        this._weatherIcon = new St.Icon({ icon_name: 'weather-clear-symbolic', icon_size: 26, style_class: 'xde-widget-weather-icon', y_align: Clutter.ActorAlign.CENTER });
        wBigRow.add_child(this._weatherBigLbl);
        wBigRow.add_child(new St.Widget({ x_expand: true }));
        wBigRow.add_child(this._weatherIcon);
        weather.body.add_child(wBigRow);
        this._weatherSubLbl = new St.Label({ text: 'Weather unavailable', style_class: 'xde-widget-sub' });
        this._weatherSubLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        weather.body.add_child(this._weatherSubLbl);
        row2.add_child(weather.card);

        // Small: battery ring gauge (macOS circular Battery widget).
        const system = makeCard('xde-widget-system', WIDGET_SMALL_HEIGHT, () => {
            this.closeNotificationCenter();
            spawnManagedGtkApp('gnome-control-center power');
        });
        const sTop = new St.BoxLayout({ style_class: 'xde-widget-bat-top', x_expand: true, y_align: Clutter.ActorAlign.CENTER });
        const ring = new St.DrawingArea({
            style_class: 'xde-widget-bat-ring',
            width: 44,
            height: 44,
            y_align: Clutter.ActorAlign.CENTER,
        });
        trackActor(ring);
        ring.connect('repaint', (area: any) => {
            const cr = area.get_context();
            const [w, h] = area.get_surface_size();
            const info = this._readBatteryStatus();
            const cx = w * 0.5;
            const cy = h * 0.5;
            const stroke = Math.max(3, Math.min(w, h) * 0.11);
            const r = Math.min(w, h) * 0.5 - stroke * 0.7;
            cr.setOperator(Cairo.Operator.CLEAR);
            cr.paint();
            cr.setOperator(Cairo.Operator.OVER);
            cr.setLineWidth(stroke);
            cr.setLineCap(Cairo.LineCap.ROUND);
            // Track
            cr.arc(cx, cy, r, 0, Math.PI * 2);
            cr.setSourceRGBA(1, 1, 1, 0.22);
            cr.stroke();
            // Fill arc
            const frac = Math.max(0.02, Math.min(1, info.pct / 100));
            const start = -Math.PI * 0.5;
            cr.arc(cx, cy, r, start, start + frac * Math.PI * 2);
            if (info.charging) cr.setSourceRGBA(0.204, 0.780, 0.349, 0.98);
            else if (info.pct <= 20) cr.setSourceRGBA(1.0, 0.231, 0.188, 0.98);
            else cr.setSourceRGBA(0.188, 0.820, 0.345, 0.96);
            cr.stroke();
            cr.$dispose();
        });
        this._sysRingCanvas = ring;
        sTop.add_child(ring);
        const sMeta = new St.BoxLayout({ vertical: true, x_expand: true, y_align: Clutter.ActorAlign.CENTER, style_class: 'xde-widget-bat-meta' });
        const sTitle = titleRow('battery-good-symbolic', 'Battery');
        this._sysTitleLbl = sTitle.label;
        sMeta.add_child(sTitle.row);
        this._sysBigLbl = new St.Label({ text: '--', style_class: 'xde-widget-bat-pct' });
        sMeta.add_child(this._sysBigLbl);
        sTop.add_child(sMeta);
        system.body.add_child(sTop);
        this._sysSubLbl = new St.Label({ text: '', style_class: 'xde-widget-sub' });
        this._sysSubLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        system.body.add_child(this._sysSubLbl);
        row2.add_child(system.card);

        grid.add_child(row2);
        return grid;
    }

    private _syncWidgets(): void {
        this._syncClockWidget();
        this._syncSystemWidget();
        this._syncWeatherWidget();
    }

    private _syncClockWidget(): void {
        if (!isActorAlive(this._clockTimeLbl))
            return;
        const now = GLib.DateTime.new_now_local();
        let use24h = true;
        try {
            if (!this._interfaceSettings)
                this._interfaceSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.interface' });
            use24h = this._interfaceSettings.get_string('clock-format') !== '12h';
        } catch { /* default 24h */ }
        this._clockTimeLbl.text = clockText(now.get_hour(), now.get_minute(), use24h);
        this._clockDateLbl.text = dateLine(now.format('%A') ?? '', now.format('%B') ?? '', now.get_day_of_month());
        this._calMonthLbl.text = now.format('%B %Y') ?? '';

        const key = `${now.get_year()}-${now.get_month()}-${now.get_day_of_month()}`;
        if (key === this._calBuiltFor || !isActorAlive(this._calGridBox))
            return;
        this._calBuiltFor = key;
        this._calGridBox.destroy_all_children();
        const header = new St.BoxLayout({ style_class: 'xde-widget-cal-row' });
        for (const letter of WEEKDAY_LETTERS) {
            header.add_child(new St.Label({ text: letter, style_class: 'xde-widget-cal-head' }));
        }
        this._calGridBox.add_child(header);
        const cells = monthGrid(now.get_year(), now.get_month(), {
            year: now.get_year(), month: now.get_month(), day: now.get_day_of_month(),
        });
        for (let r = 0; r < 6; r++) {
            const rowBox = new St.BoxLayout({ style_class: 'xde-widget-cal-row' });
            for (let c = 0; c < 7; c++) {
                const cell = cells[r * 7 + c];
                const cls = 'xde-widget-cal-day' +
                    (cell.isToday ? ' today' : cell.inMonth ? '' : ' other-month');
                rowBox.add_child(new St.Label({ text: String(cell.day), style_class: cls }));
            }
            this._calGridBox.add_child(rowBox);
        }
    }

    private _syncSystemWidget(): void {
        if (!isActorAlive(this._sysBigLbl))
            return;
        const info = this._readBatteryStatus();
        const profileLabel = this._power.activeProfile === 'power-saver' ? 'Low Power'
            : this._power.activeProfile === 'performance' ? 'Performance' : 'Balanced';
        let uptimeSeconds = 0;
        try {
            const [, bytes] = GLib.file_get_contents('/proc/uptime');
            uptimeSeconds = parseFloat(new TextDecoder().decode(bytes).split(/\s+/)[0]) || 0;
        } catch { /* ignore */ }
        const text = batteryWidgetText({ ...info, profileLabel, uptimeSeconds });
        this._sysTitleLbl.text = info.present ? 'Battery' : 'System';
        this._sysBigLbl.text = text.big;
        this._sysSubLbl.text = text.sub;
        if (isActorAlive(this._sysRingCanvas))
            this._sysRingCanvas.queue_repaint();
    }

    private _syncWeatherWidget(): void {
        if (!isActorAlive(this._weatherBigLbl))
            return;
        const info = this._weatherInfo;
        let input = null;
        if (info) {
            try {
                const temp = typeof info.get_temp === 'function' ? info.get_temp() : null;
                const high = typeof info.get_temp_max === 'function' ? info.get_temp_max() : null;
                const low = typeof info.get_temp_min === 'function' ? info.get_temp_min() : null;
                const value = (tuple: any): number | null =>
                    Array.isArray(tuple) && tuple[0] && Number.isFinite(tuple[2]) ? tuple[2] : null;
                input = {
                    locationName: info.get_location_name?.() ?? '',
                    tempC: value(temp),
                    condition: info.get_conditions?.() ?? '',
                    highC: value(high),
                    lowC: value(low),
                };
                const iconName = info.get_icon_name?.();
                if (iconName && isActorAlive(this._weatherIcon))
                    this._weatherIcon.icon_name = iconName;
            } catch { input = null; }
        }
        const text = weatherWidgetText(input);
        this._weatherLocLbl.text = text.location;
        this._weatherBigLbl.text = text.big;
        this._weatherSubLbl.text = text.sub;
    }

    /**
     * Lazily wires libgweather (the same GI GNOME Shell's own date-menu
     * weather uses). Location: a world city in the local timezone — no
     * Geoclue prompt from a widget. Any failure (no typelib, no city, no
     * network/provider data) leaves the placeholder card in place.
     * Refreshes at most every 20 minutes, only while NC is being opened.
     */
    private _refreshWeather(): void {
        const nowUs = GLib.get_monotonic_time();
        if (this._weatherInfo) {
            if (nowUs - this._weatherUpdatedAtUs > 20 * 60 * 1000 * 1000) {
                this._weatherUpdatedAtUs = nowUs;
                try { this._weatherInfo.update(); } catch { /* ignore */ }
            }
            return;
        }
        // Failed setup (no typelib/city) retries on a later open, not never.
        if (nowUs - this._weatherTriedAtUs < 10 * 60 * 1000 * 1000)
            return;
        this._weatherTriedAtUs = nowUs;
        void (async () => {
            for (const modName of ['gi://GWeather?version=4.0', 'gi://GWeather?version=3.0']) {
                try {
                    const GWeather = (await import(modName)).default;
                    const world = GWeather.Location.get_world();
                    const localTz = GLib.TimeZone.new_local().get_identifier();
                    let city: any = null;
                    const visit = (loc: any, depth: number): void => {
                        if (city || !loc || depth > 4)
                            return;
                        try {
                            const tz = loc.get_timezone?.()?.get_identifier?.();
                            const level = loc.get_level?.();
                            if (tz === localTz &&
                                (level === GWeather.LocationLevel?.CITY || level === 4)) {
                                city = loc;
                                return;
                            }
                        } catch { /* keep searching */ }
                        for (const child of (loc.get_children?.() ?? []))
                            visit(child, depth + 1);
                    };
                    visit(world, 0);
                    if (!city)
                        continue;
                    const info = GWeather.Info.new(city);
                    info.set_application_id?.('org.xde.desktop');
                    if (GWeather.Provider?.ALL !== undefined)
                        info.set_enabled_providers?.(GWeather.Provider.ALL);
                    this._weatherInfo = info;
                    this._weatherUpdatedAtUs = GLib.get_monotonic_time();
                    this._weatherInfoSignalId = info.connect('updated', () => {
                        if (this._ncOpen)
                            this._syncWeatherWidget();
                    });
                    info.update();
                    if (this._ncOpen)
                        this._syncWeatherWidget();
                    return;
                } catch { /* try next version / placeholder */ }
            }
        })();
    }

    /** Widget refresh runs only while Notification Center is open. */
    private _startWidgetTimer(): void {
        this._stopWidgetTimer();
        this._widgetTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 10, () => {
            if (!this._ncOpen) {
                this._widgetTimerId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._syncClockWidget();
            this._syncSystemWidget();
            return GLib.SOURCE_CONTINUE;
        });
    }

    private _stopWidgetTimer(): void {
        if (this._widgetTimerId) {
            GLib.source_remove(this._widgetTimerId);
            this._widgetTimerId = 0;
        }
    }

    public openNotificationCenter(immediate = false): void {
        if (this._ncOpen || !this._ncOverlay || !this._ncRoot) return;
        this._onBeforeOpen?.(immediate);
        this._closeAllPopovers(null, immediate);
        this._ncOpen = true;
        this._showWeek(0);
        this._syncWidgets();
        if (this._ncWidgets.visible) {
            this._refreshWeather();
            this._startWidgetTimer();
        }
        // Hide the floating toast banner visually while Notification Center is open WITHOUT
        // calling `_hideNotification()`, so transient `Main.notify()` items stay visible in NC!
        try {
            const tray = Main.messageTray;
            if (tray?._bannerBin) {
                cancelActorMotion(tray._bannerBin);
                tray._bannerBin.remove_all_transitions();
                tray._bannerBin.opacity = 0;
                tray._bannerBin.visible = false;
            }
        } catch { /* ignore */ }
        Main.panel?.statusArea?.dateMenu?.add_style_class_name?.('xde-panel-pill-active');

        const mon = Main.layoutManager.primaryMonitor;
        if (mon) {
            const panelH = Main.panel?.height || 28;
            const ncW = Math.min(356, Math.max(280, mon.width - 28));
            this._ncOverlay.set_position(mon.x, mon.y);
            this._ncOverlay.set_size(mon.width, mon.height);
            this._ncRoot.width = ncW + NC_SHADOW_X * 2;
            this._ncRoot.set_position(mon.width - ncW - 13 - NC_SHADOW_X, panelH + 10);
            this._ncRoot.height = -1;
            this._ncGlass?.syncAll();
        }

        this._populateNotifications();
        this._ncOverlay.reactive = true;
        this._ncOverlay.visible = true;
        this._ncGrab.acquire(this._ncOverlay, Shell.ActionMode.POPUP);
        if (immediate) {
            cancelActorMotion(this._ncRoot);
            this._ncRoot.set({ translation_x: 0, opacity: 255 });
            return;
        }
        animateNotificationSlideIn(this._ncRoot, 372);
    }

    public closeNotificationCenter(immediate = false): void {
        this._stopWidgetTimer();
        if (!this._ncOpen || !isActorAlive(this._ncOverlay) || !isActorAlive(this._ncRoot)) {
            this._ncGrab.release();
            return;
        }
        this._ncOpen = false;
        try {
            if (Main.messageTray?._bannerBin)
                Main.messageTray._bannerBin.visible = true;
        } catch { /* ignore */ }
        Main.panel?.statusArea?.dateMenu?.remove_style_class_name?.('xde-panel-pill-active');
        this._ncGrab.release();
        this._ncOverlay.reactive = false;
        if (immediate) {
            cancelActorMotion(this._ncRoot);
            this._ncRoot.set({ translation_x: 0, opacity: 255 });
            this._ncOverlay.visible = false;
            return;
        }
        animateNotificationSlideOut(this._ncRoot, 372, () => {
            if (!this._ncOpen && isActorAlive(this._ncOverlay))
                this._ncOverlay.visible = false;
        });
    }

    public toggleNotificationCenter(): void {
        if (this._ncOpen) this.closeNotificationCenter();
        else this.openNotificationCenter();
    }

    public closeAll(immediate = false): void {
        this._closeAllPopovers(null, immediate);
        this.closeNotificationCenter(immediate);
    }

    public destroy(): void {
        this._stopWidgetTimer();
        if (this._weatherInfo && this._weatherInfoSignalId) {
            try { this._weatherInfo.disconnect(this._weatherInfoSignalId); } catch { /* ignore */ }
            this._weatherInfoSignalId = 0;
        }
        this._weatherInfo = null;
        this.closeAll();
        if (this._batTimerId) {
            GLib.source_remove(this._batTimerId);
            this._batTimerId = 0;
        }
        if (this._batProxy && this._batProxyId) {
            try { this._batProxy.disconnect(this._batProxyId); } catch { /* ignore */ }
            this._batProxyId = 0;
        }
        this._batProxy = null;
        this._batCanvas = null;
        this._sysRingCanvas = null;
        this._ncWidgets = this._ncScroll = this._ncClear = null;
        this._batLimitLbl = null;
        const dateMenu = Main.panel?.statusArea?.dateMenu;
        if (dateMenu?.menu) {
            if (this._origDateMenuOpen) {
                dateMenu.menu.open = this._origDateMenuOpen;
                this._origDateMenuOpen = null;
            }
            if (this._origDateMenuToggle) {
                dateMenu.menu.toggle = this._origDateMenuToggle;
                this._origDateMenuToggle = null;
            }
        }
        for (const { obj, id } of this._signals) {
            try { obj.disconnect(id); } catch { /* ignore */ }
        }
        this._signals = [];
        for (const p of this._popovers) {
            cancelActorMotion(p.card);
            this._glass.detach(p.card);
            try { p.overlay.destroy(); } catch { /* ignore */ }
        }
        this._popovers = [];
        for (const { obj, id } of this._ncTraySignals) {
            try { obj.disconnect(id); } catch { /* ignore */ }
        }
        this._ncTraySignals = [];
        for (const card of this._widgetCards) {
            if (isActorAlive(card)) this._ncGlass?.detachCapsule(card);
        }
        this._widgetCards = [];
        if (isActorAlive(this._week)) this._ncGlass?.detachCapsule(this._week);
        for (const rec of this._ncCardPool.values()) {
            if (isActorAlive(rec.card)) this._ncGlass?.detachCapsule(rec.card);
        }
        this._ncCardPool.clear();
        this._ncGroups.clear();
        this._week = null;
        if (isActorAlive(this._ncEmptyCard)) this._ncGlass?.detachCapsule(this._ncEmptyCard);
        this._ncEmptyCard = null;
        this._ncGlass = null;
        if (this._ncOverlay) {
            cancelActorMotion(this._ncRoot);
            this._ncOverlay.destroy();
            this._ncOverlay = null;
        }
        for (const b of this._createdButtons) {
            try { b.destroy(); } catch { /* ignore */ }
        }
        this._createdButtons = [];
    }
}
