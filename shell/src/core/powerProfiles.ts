import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export type PowerProfileId = 'performance' | 'balanced' | 'power-saver';

const primary = 'org.freedesktop.UPower.PowerProfiles';
const legacy = 'net.hadess.PowerProfiles';

export class PowerProfilesClient {
    private _proxy: any | null = null;
    private _propSignalId = 0;
    private _listeners = new Set<(profile: string) => void>();
    public activeProfile: string = 'balanced';

    private _cancel = new Gio.Cancellable();

    constructor() {
        this._connect(primary);
    }

    private _connect(name: string): void {
        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SYSTEM, Gio.DBusProxyFlags.NONE, null,
            name, '/' + name.replaceAll('.', '/'), name, this._cancel,
            (_src: any, res: any) => {
                try {
                    const proxy = Gio.DBusProxy.new_for_bus_finish(res);
                    if (this._cancel.is_cancelled()) return;
                    if (!proxy.get_cached_property('ActiveProfile') && name === primary) {
                        this._connect(legacy);
                        return;
                    }
                    this._proxy = proxy;
                    this._propSignalId = proxy.connect('g-properties-changed', () => this._syncFromProxy());
                    this._syncFromProxy();
                } catch {
                    if (!this._cancel.is_cancelled() && name === primary) this._connect(legacy);
                }
            });
    }

    private _syncFromProxy(): void {
        const val = this._proxy?.get_cached_property('ActiveProfile');
        if (!val)
            return;
        this._publish(val.unpack());
    }

    private _publish(next: PowerProfileId): void {
        if (next && next !== this.activeProfile) {
            this.activeProfile = next;
            for (const fn of this._listeners) {
                try {
                    fn(next);
                } catch {
                    // ignore
                }
            }
        }
    }

    public setProfile(profile: PowerProfileId): void {
        if (!this._proxy)
            return;
        try {
            this._proxy.call(
                'org.freedesktop.DBus.Properties.Set',
                new GLib.Variant('(ssv)', [
                    this._proxy.get_interface_name(),
                    'ActiveProfile',
                    new GLib.Variant('s', profile),
                ]),
                Gio.DBusCallFlags.NONE,
                2000, this._cancel,
                (proxy: any, res: any) => {
                    try {
                        proxy.call_finish(res);
                        if (!this._cancel.is_cancelled()) this._publish(profile);
                    } catch (err) {
                        this._syncFromProxy();
                        console.warn(`[XDE] Failed to set power profile: ${err}`);
                    }
                },
            );
        } catch (e) {
            console.warn(`[XDE] Failed to set power profile: ${e}`);
        }
    }

    public cycleProfile(): PowerProfileId {
        const next: PowerProfileId = this.activeProfile === 'power-saver'
            ? 'balanced'
            : this.activeProfile === 'balanced'
                ? 'performance'
                : 'power-saver';
        this.setProfile(next);
        return next;
    }

    public onChange(fn: (profile: string) => void): () => void {
        this._listeners.add(fn);
        return () => this._listeners.delete(fn);
    }

    public destroy(): void {
        this._cancel.cancel();
        if (this._proxy && this._propSignalId) {
            try {
                this._proxy.disconnect(this._propSignalId);
            } catch {
                // ignore
            }
            this._propSignalId = 0;
        }
        this._listeners.clear();
        this._proxy = null;
    }
}
