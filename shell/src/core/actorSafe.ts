import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const destroyedObjects = new WeakSet<object>();
const trackedObjects = new WeakSet<object>();

/**
 * Registers a Clutter/GObject actor so `isActorAlive()` reliably detects disposal.
 * (GJS `Clutter.Actor` does NOT expose an `is_destroyed()` method; calling `.is_destroyed?.()`
 * always returns `undefined`, which previously allowed animations to run on disposed BoxPointers.)
 */
export function trackActor(actor: any): void {
    if (!actor || typeof actor !== 'object')
        return;
    if (destroyedObjects.has(actor) || trackedObjects.has(actor))
        return;
    if (String(actor).includes('FINALIZED')) {
        destroyedObjects.add(actor);
        return;
    }
    trackedObjects.add(actor);
    if (typeof actor.connect === 'function') {
        try {
            actor.connect('destroy', () => {
                destroyedObjects.add(actor);
                try { actor.__xdeDestroyed = true; } catch { /* ignore */ }
            });
        } catch {
            // non-Clutter or already disposed object
        }
    }
}

export function markActorDestroyed(actor: any): void {
    if (!actor || typeof actor !== 'object')
        return;
    destroyedObjects.add(actor);
    try { actor.__xdeDestroyed = true; } catch { /* ignore */ }
}

export function isActorAlive(actor: any): boolean {
    if (!actor || typeof actor !== 'object')
        return false;
    if (destroyedObjects.has(actor) || actor.__xdeDestroyed)
        return false;
    if (String(actor).includes('FINALIZED')) {
        destroyedObjects.add(actor);
        return false;
    }
    trackActor(actor);
    return true;
}

/**
 * Idempotent, leak-proof wrapper around `Main.pushModal` / `Main.popModal`.
 * Guarantees a desktop-freezing modal grab can NEVER outlive its overlay actor.
 */
export class SafeModalGrab {
    private _grab: any = null;
    private _actor: any = null;
    private _destroyId = 0;

    public acquire(actor: any, actionMode: number = Shell.ActionMode.POPUP): boolean {
        this.release();
        if (!isActorAlive(actor))
            return false;
        try {
            this._grab = Main.pushModal(actor, { actionMode });
            this._actor = actor;
            if (typeof actor.connect === 'function') {
                this._destroyId = actor.connect('destroy', () => {
                    this._destroyId = 0;
                    this._actor = null;
                    this._popOnly();
                });
            }
            return Boolean(this._grab);
        } catch {
            this._grab = null;
            this._actor = null;
            return false;
        }
    }

    private _popOnly(): void {
        const g = this._grab;
        this._grab = null;
        if (g) {
            try { Main.popModal(g); } catch { /* ignore */ }
        }
    }

    public release(): void {
        if (this._actor && this._destroyId) {
            if (isActorAlive(this._actor)) {
                try { this._actor.disconnect(this._destroyId); } catch { /* ignore */ }
            }
            this._destroyId = 0;
        }
        this._actor = null;
        this._popOnly();
    }

    public get isActive(): boolean {
        return Boolean(this._grab);
    }
}
