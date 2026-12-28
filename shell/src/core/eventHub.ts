import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export type HubEventMap = {
    'window-created': [win: any];
    'focus-window': [win: any | null];
    'focus-app': [app: any | null];
    'restacked': [];
    'fullscreen-changed': [];
    'workspace-changed': [];
    'overview-showing': [];
    'overview-shown': [];
    'overview-hiding': [];
    'overview-hidden': [];
    'monitors-changed': [];
    'workareas-changed': [];
};

type Listener<K extends keyof HubEventMap> = (...args: HubEventMap[K]) => void;

interface SignalBinding {
    obj: any;
    id: number;
}

/**
 * Single compositor-wide event coordinator for XDE.
 * Replaces duplicate global signal subscriptions across 16 fragmented extensions.
 */
export class EventHub {
    private _bindings: SignalBinding[] = [];
    private _listeners = new Map<keyof HubEventMap, Set<Function>>();

    constructor() {
        const tracker = Shell.WindowTracker.get_default();
        this._bind(global.display, 'window-created', (_d: any, win: any) => this._emit('window-created', win));
        this._bind(global.display, 'notify::focus-window', () =>
            this._emit('focus-window', global.display?.focus_window ?? null));
        this._bind(global.display, 'restacked', () => this._emit('restacked'));
        this._bind(global.display, 'in-fullscreen-changed', () => this._emit('fullscreen-changed'));
        this._bind(global.display, 'workareas-changed', () => this._emit('workareas-changed'));
        this._bind(global.workspace_manager, 'active-workspace-changed', () => this._emit('workspace-changed'));
        this._bind(Main.overview, 'showing', () => this._emit('overview-showing'));
        this._bind(Main.overview, 'shown', () => this._emit('overview-shown'));
        this._bind(Main.overview, 'hiding', () => this._emit('overview-hiding'));
        this._bind(Main.overview, 'hidden', () => this._emit('overview-hidden'));
        this._bind(Main.layoutManager, 'monitors-changed', () => this._emit('monitors-changed'));
        this._bind(tracker, 'notify::focus-app', () => this._emit('focus-app', tracker.focus_app ?? null));
    }

    private _bind(obj: any, signal: string, cb: (...args: any[]) => void): void {
        if (!obj?.connect)
            return;
        const id = obj.connect(signal, cb);
        this._bindings.push({ obj, id });
    }

    private _emit<K extends keyof HubEventMap>(event: K, ...args: HubEventMap[K]): void {
        const set = this._listeners.get(event);
        if (!set)
            return;
        for (const fn of set) {
            try {
                fn(...args);
            } catch (e) {
                console.warn(`[XDE EventHub] handler error for '${event}': ${e}`);
            }
        }
    }

    public on<K extends keyof HubEventMap>(event: K, fn: Listener<K>): () => void {
        let set = this._listeners.get(event);
        if (!set) {
            set = new Set();
            this._listeners.set(event, set);
        }
        set.add(fn);
        return () => set?.delete(fn);
    }

    public destroy(): void {
        for (const { obj, id } of this._bindings) {
            try {
                obj.disconnect(id);
            } catch {
                // ignore destroyed GObjects
            }
        }
        this._bindings = [];
        this._listeners.clear();
    }
}
