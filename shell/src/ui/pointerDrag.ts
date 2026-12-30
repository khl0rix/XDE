import Clutter from 'gi://Clutter';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

interface DragActions {
    click(): void;
    begin(): any;
    anchor?: [number, number];
    threshold?: number;
    drop(x: number, y: number): void;
    finish?(): void;
}

/** One capture per primary press, including releases outside the original tile. */
export class PointerDrag {
    private _cancel?: () => void;
    public active = false;

    public cancel(): void {
        this._cancel?.();
    }

    public start(source: any, event: any, actions: DragActions, root: any = global.stage): void {
        this.cancel();
        const [sx, sy] = event.get_coords();
        const threshold = actions.threshold ?? 7;
        let ghost: any;
        let destroyed = false;
        const cleanup = () => {
            this._cancel = undefined;
            this.active = false;
            root.disconnect(capture);
            if (!destroyed) source.disconnect(destroy);
            ghost?.destroy();
            if (ghost) actions.finish?.();
        };
        const destroy = source.connect('destroy', () => {
            destroyed = true;
            cleanup();
        });
        const capture = root.connect('captured-event', (_stage: any, ev: any) => {
            const type = ev.type();
            if (type === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                cleanup();
                return Clutter.EVENT_STOP;
            }
            if (type === Clutter.EventType.MOTION) {
                const [x, y] = ev.get_coords();
                if (!ghost && Math.hypot(x - sx, y - sy) >= threshold) {
                    this.active = true;
                    ghost = actions.begin();
                    ghost.reactive = false;
                    ghost.opacity = 225;
                    Main.uiGroup.add_child(ghost);
                }
                if (ghost) {
                    const [ax, ay] = actions.anchor ?? [ghost.width / 2, ghost.height / 2];
                    ghost.set_position(Math.round(x - ax), Math.round(y - ay));
                }
                return this.active ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
            }
            if (type !== Clutter.EventType.BUTTON_RELEASE || ev.get_button() !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_PROPAGATE;
            const [x, y] = ev.get_coords();
            const dragged = this.active;
            cleanup();
            if (dragged) actions.drop(x, y);
            else if (Math.hypot(x - sx, y - sy) < threshold) actions.click();
            return Clutter.EVENT_STOP;
        });
        this._cancel = cleanup;
    }
}
