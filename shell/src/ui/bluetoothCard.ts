import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { ConfigManager, MaterialTier } from '../core/config.js';
import { GlassManager } from '../compositor/glassManager.js';
import { animatePopoverClose, animatePopoverOpen, cancelActorMotion } from '../compositor/motion.js';

/**
 * Yadokari / macOS 27 Floating Bluetooth ("AirPods-style") Connection Glass Card.
 *
 * Purely D-Bus event-driven via `org.bluez` `PropertiesChanged` (0% idle CPU, zero polling):
 * whenever a Bluetooth headset, keyboard, or mouse connects, displays a floating Carved-Center
 * Liquid Glass pill in the top-right corner with device icon, name, and live battery percentage.
 */
export class BluetoothGlassCard {
    private _config: ConfigManager;
    private _glass: GlassManager;
    private _subId = 0;
    private _card: any = null;
    private _icon: any = null;
    private _title: any = null;
    private _subtitle: any = null;
    private _batteryPill: any = null;
    private _effect: any = null;
    private _dismissId = 0;

    constructor(config: ConfigManager, glass: GlassManager) {
        this._config = config;
        this._glass = glass;
        this._subscribeBlueZ();
    }

    private _subscribeBlueZ(): void {
        try {
            this._subId = Gio.DBus.system.signal_subscribe(
                'org.bluez',
                'org.freedesktop.DBus.Properties',
                'PropertiesChanged',
                null,
                null,
                Gio.DBusSignalFlags.NONE,
                (_conn: any, _sender: any, objPath: string, _iface: any, _sig: any, params: any) => {
                    if (!this._config.current.enableBluetoothCard)
                        return;
                    try {
                        const [ifaceName, changed] = params.deep_unpack();
                        if (ifaceName !== 'org.bluez.Device1')
                            return;
                        const connectedVar = changed?.Connected;
                        if (connectedVar && connectedVar.deep_unpack() === true)
                            this._inspectAndShow(objPath);
                    } catch { /* ignore */ }
                },
            );
        } catch {
            this._subId = 0;
        }
    }

    private _inspectAndShow(objPath: string): void {
        try {
            Gio.DBus.system.call(
                'org.bluez', objPath, 'org.freedesktop.DBus.Properties', 'GetAll',
                new GLib.Variant('(s)', ['org.bluez.Device1']),
                null, Gio.DBusCallFlags.NONE, 600, null,
                (conn: any, res: any) => {
                    try {
                        const [props] = conn.call_finish(res).deep_unpack();
                        const name = props?.Alias?.deep_unpack?.() || props?.Name?.deep_unpack?.() || 'Bluetooth Device';
                        const rawIcon = String(props?.Icon?.deep_unpack?.() || 'audio-headphones');
                        const iconName = rawIcon.includes('audio') || rawIcon.includes('head')
                            ? 'audio-headphones-symbolic'
                            : rawIcon.includes('mouse') ? 'input-mouse-symbolic'
                            : rawIcon.includes('keyboard') ? 'input-keyboard-symbolic'
                            : 'bluetooth-active-symbolic';

                        // Optionally query BlueZ Battery1 percentage
                        conn.call(
                            'org.bluez', objPath, 'org.freedesktop.DBus.Properties', 'Get',
                            new GLib.Variant('(ss)', ['org.bluez.Battery1', 'Percentage']),
                            null, Gio.DBusCallFlags.NONE, 400, null,
                            (c2: any, r2: any) => {
                                let battery: number | null = null;
                                try {
                                    const [v] = c2.call_finish(r2).deep_unpack();
                                    const pct = v?.deep_unpack?.() ?? v;
                                    if (typeof pct === 'number') battery = pct;
                                } catch { /* device may not expose Battery1 */ }
                                this.showDevice(String(name), iconName, battery);
                            },
                        );
                    } catch { /* ignore */ }
                },
            );
        } catch { /* ignore */ }
    }

    private _ensureCard(): void {
        if (this._card) return;
        this._card = new St.BoxLayout({
            name: 'xde-bt-card',
            style_class: 'xde-bt-card',
            reactive: true,
            visible: false,
            width: 288,
        });
        const iconWrap = new St.Bin({
            style_class: 'xde-bt-card-icon-wrap',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._icon = new St.Icon({ icon_name: 'audio-headphones-symbolic', icon_size: 24 });
        iconWrap.set_child(this._icon);

        const col = new St.BoxLayout({ vertical: true, x_expand: true, y_align: Clutter.ActorAlign.CENTER });
        this._title = new St.Label({ text: 'Bluetooth', style_class: 'xde-bt-card-title' });
        this._title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._subtitle = new St.Label({ text: 'Connected', style_class: 'xde-bt-card-sub' });
        col.add_child(this._title);
        col.add_child(this._subtitle);

        this._batteryPill = new St.Label({
            text: '',
            style_class: 'xde-bt-card-battery',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });

        this._card.add_child(iconWrap);
        this._card.add_child(col);
        this._card.add_child(this._batteryPill);
        this._card.connect('button-press-event', () => {
            this._dismiss();
            return Clutter.EVENT_STOP;
        });

        Main.uiGroup.add_child(this._card);
        this._effect = this._glass.attach(this._card, {
            tier: MaterialTier.FrostedLiquidGlass,
            cornerRadius: 14,
            interactivePointer: true,
        });
    }

    public showDevice(name: string, iconName: string, batteryPct: number | null): void {
        this._ensureCard();
        if (this._dismissId) {
            GLib.source_remove(this._dismissId);
            this._dismissId = 0;
        }
        const mon = Main.layoutManager.primaryMonitor;
        if (mon) {
            const panelH = Main.panel?.height || 28;
            this._card.set_position(mon.x + mon.width - 302, mon.y + panelH + 10);
        }
        this._icon.icon_name = iconName;
        this._title.text = name;
        this._subtitle.text = 'Connected';
        if (batteryPct !== null) {
            this._batteryPill.text = `${batteryPct}%`;
            this._batteryPill.visible = true;
        } else {
            this._batteryPill.visible = false;
        }

        this._card.visible = true;
        animatePopoverOpen(this._card, this._effect);

        this._dismissId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3400, () => {
            this._dismissId = 0;
            this._dismiss();
            return GLib.SOURCE_REMOVE;
        });
    }

    private _dismiss(): void {
        if (!this._card?.visible) return;
        animatePopoverClose(this._card, this._effect, () => {
            if (this._card) this._card.visible = false;
        });
    }

    public destroy(): void {
        if (this._dismissId) {
            GLib.source_remove(this._dismissId);
            this._dismissId = 0;
        }
        if (this._subId) {
            try { Gio.DBus.system.signal_unsubscribe(this._subId); } catch { /* ignore */ }
            this._subId = 0;
        }
        if (this._card) {
            cancelActorMotion(this._card);
            this._glass.detach(this._card);
            this._card.destroy();
            this._card = null;
        }
        this._effect = null;
    }
}
