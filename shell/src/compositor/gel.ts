import Clutter from 'gi://Clutter';
import { animationsEnabled, getAnimationSoftness } from '../core/animationPolicy.js';
import { isActorAlive, trackActor } from '../core/actorSafe.js';
import { gelScale, springParamsFor, springSettleMs, springValue } from '../core/springTable.js';

export interface GelOptions {
    /**
     * Actor whose scale is deformed. Defaults to the event actor. Use a
     * child when the event actor's own scale is owned by something else
     * (e.g. Dock magnification scales iconStage; gel deforms iconWrap
     * inside it, so the two transforms multiply instead of fighting).
     */
    target?: any;
    /** Stretch axis on press; the cross axis thins. Default 'x'. */
    axis?: 'x' | 'y';
    /**
     * 'bubble' (default) listens to button-press/release-event. 'capture'
     * listens to captured-event instead, for actors whose own captured
     * handler stops the press before it bubbles (launcher tiles).
     */
    eventPhase?: 'bubble' | 'capture';
    /** Deformation amplitude multiplier (0..1, default 1.0). */
    strength?: number;
}

const PRESS_MS = 90;
const RELEASE_MAX_MS = 1600;

interface GelState {
    detach(): void;
}

// One gel per event actor; re-attaching returns the existing detach.
const attached = new WeakMap<object, GelState>();

/**
 * Gel press deformation: pressing stretches the target along one axis and
 * thins it across (gelScale, near volume-conserving); releasing springs
 * back through zero with the GelRelease preset (zeta 0.35, ~31% overshoot,
 * rescaled by the user's Softness), so the squash visibly rebounds.
 *
 * Transform-only: the target's baseline scale (captured when deformation
 * starts from rest) is multiplied by the gel factors and restored exactly
 * when the spring settles, along with the original pivot point. Gel runs
 * on its own Clutter.Timeline, deliberately NOT runSpringTimeline, so
 * cancelActorMotion() on the same actor cannot strand it mid-deformation;
 * conversely a concurrent scale animation on the same target would be
 * overwritten frame-by-frame — attach gel only to targets whose scale no
 * other animation owns (a magnified parent is fine, transforms compose).
 *
 * Handlers always return EVENT_PROPAGATE, but Clutter stops event emission
 * at the first handler returning EVENT_STOP, so attachGel must be called
 * BEFORE connecting any press/release handler that stops the event
 * (Dock buttons, green-light overlay, panel buttons).
 *
 * Release is triple-covered — button-release on the actor, leave-event
 * while pressed, and a stage captured-event watcher installed on press —
 * because modal grabs (Control Center, Spotlight) can swallow the release
 * that would otherwise leave the actor stretched. Unmapping mid-press
 * snaps back to baseline. Reduce-motion / animations off: no deformation.
 *
 * Returns a detach function; actor/target destroy cleans up automatically.
 */
export function attachGel(actor: any, opts: GelOptions = {}): () => void {
    if (!actor || typeof actor !== 'object' || typeof actor.connect !== 'function')
        return () => {};
    const existing = attached.get(actor);
    if (existing)
        return existing.detach;

    const target = opts.target ?? actor;
    const axis = opts.axis ?? 'x';
    const strength = Math.max(0, Math.min(1.5, opts.strength ?? 1.0));
    trackActor(actor);
    trackActor(target);

    let press = 0;
    let pressed = false;
    let deforming = false;
    let baseScaleX = 1;
    let baseScaleY = 1;
    let basePivotX = 0.5;
    let basePivotY = 0.5;
    let timeline: any = null;
    // Generation guard: a stopped/replaced timeline must never run its
    // onDone (e.g. re-press during release wobble, then the old release
    // timeline completing would restore scale mid-press and strand it).
    let timelineGen = 0;
    let stageReleaseId = 0;
    let detached = false;
    const signals: Array<{ obj: any; id: number }> = [];

    const stopTimeline = () => {
        timelineGen++;
        if (timeline) {
            try { timeline.stop(); } catch { /* ignore */ }
            timeline = null;
        }
    };

    const applyScale = () => {
        if (!isActorAlive(target))
            return;
        const g = gelScale(press * strength, axis);
        target.set_scale(baseScaleX * g.x, baseScaleY * g.y);
    };

    const beginDeform = () => {
        if (deforming || !isActorAlive(target))
            return;
        baseScaleX = Number.isFinite(target.scale_x) ? target.scale_x : 1;
        baseScaleY = Number.isFinite(target.scale_y) ? target.scale_y : 1;
        try {
            const [px, py] = target.get_pivot_point();
            if (Number.isFinite(px) && Number.isFinite(py)) {
                basePivotX = px;
                basePivotY = py;
            }
        } catch { /* keep 0.5/0.5 */ }
        target.set_pivot_point(0.5, 0.5);
        deforming = true;
    };

    const endDeform = () => {
        press = 0;
        if (!deforming)
            return;
        deforming = false;
        if (isActorAlive(target)) {
            target.set_scale(baseScaleX, baseScaleY);
            try { target.set_pivot_point(basePivotX, basePivotY); } catch { /* ignore */ }
        }
    };

    const runTimeline = (
        durationMs: number,
        onFrame: (elapsedMs: number) => boolean,
        onDone: () => void,
    ) => {
        stopTimeline();
        if (!isActorAlive(target) || durationMs <= 1) {
            onDone();
            return;
        }
        const tl = new Clutter.Timeline({ actor: target, duration: Math.round(durationMs) });
        timeline = tl;
        const gen = ++timelineGen;
        let finished = false;
        const finish = () => {
            if (finished || gen !== timelineGen)
                return;
            finished = true;
            if (timeline === tl)
                timeline = null;
            try { tl.stop(); } catch { /* ignore */ }
            onDone();
        };
        tl.connect('new-frame', (_t: any, elapsedMs: number) => {
            if (gen !== timelineGen)
                return;
            if (finished || detached || !isActorAlive(target)) {
                finish();
                return;
            }
            if (!onFrame(elapsedMs))
                finish();
        });
        tl.connect('completed', finish);
        tl.start();
    };

    const disconnectStageRelease = () => {
        if (stageReleaseId) {
            try { global.stage.disconnect(stageReleaseId); } catch { /* ignore */ }
            stageReleaseId = 0;
        }
    };

    const release = () => {
        if (!pressed)
            return;
        pressed = false;
        disconnectStageRelease();
        if (!deforming)
            return;
        if (!animationsEnabled() || press === 0) {
            stopTimeline();
            endDeform();
            return;
        }
        // Spring the press amount back to 0; springValue overshoots past 1,
        // driving press negative into the rebound squash. Velocity from a
        // quick tap's press-in is not carried over (spring starts at rest);
        // at 90ms press-in the discontinuity is barely visible.
        const params = springParamsFor('GelRelease', getAnimationSoftness());
        const p0 = press;
        const duration = Math.min(springSettleMs(params), RELEASE_MAX_MS);
        runTimeline(duration, (elapsedMs) => {
            press = p0 * (1 - springValue(params, elapsedMs));
            applyScale();
            // Settle tail is sub-pixel long before the 0.1% envelope; stop
            // early so pivot/scale are handed back promptly.
            return !(elapsedMs > 300 && Math.abs(press) < 0.004);
        }, endDeform);
    };

    const onPress = () => {
        if (pressed || detached || !animationsEnabled() || !isActorAlive(target))
            return;
        pressed = true;
        beginDeform();
        // Modal grabs can swallow the release; watch the stage for it.
        if (!stageReleaseId && global.stage?.connect) {
            try {
                stageReleaseId = global.stage.connect('captured-event', (_s: any, ev: any) => {
                    if (ev.type?.() === Clutter.EventType.BUTTON_RELEASE &&
                        ev.get_button?.() === Clutter.BUTTON_PRIMARY)
                        release();
                    return Clutter.EVENT_PROPAGATE;
                });
            } catch { stageReleaseId = 0; }
        }
        const p0 = press;
        if (p0 >= 1) {
            press = 1;
            applyScale();
            return;
        }
        runTimeline(PRESS_MS, (elapsedMs) => {
            const t = Math.min(1, elapsedMs / PRESS_MS);
            press = p0 + (1 - p0) * (1 - Math.pow(1 - t, 3));
            applyScale();
            return true;
        }, () => {
            if (pressed) {
                press = 1;
                applyScale();
            }
        });
    };

    const connect = (obj: any, signal: string, fn: (...args: any[]) => any) => {
        try {
            signals.push({ obj, id: obj.connect(signal, fn) });
        } catch { /* non-Clutter actor; gel simply never triggers */ }
    };

    if (opts.eventPhase === 'capture') {
        connect(actor, 'captured-event', (_a: any, ev: any) => {
            const type = ev.type?.();
            if (type === Clutter.EventType.BUTTON_PRESS &&
                ev.get_button?.() === Clutter.BUTTON_PRIMARY)
                onPress();
            else if (type === Clutter.EventType.BUTTON_RELEASE &&
                ev.get_button?.() === Clutter.BUTTON_PRIMARY)
                release();
            return Clutter.EVENT_PROPAGATE;
        });
    } else {
        connect(actor, 'button-press-event', (_a: any, ev: any) => {
            if (ev.get_button?.() === Clutter.BUTTON_PRIMARY)
                onPress();
            return Clutter.EVENT_PROPAGATE;
        });
        connect(actor, 'button-release-event', (_a: any, ev: any) => {
            if (ev.get_button?.() === Clutter.BUTTON_PRIMARY)
                release();
            return Clutter.EVENT_PROPAGATE;
        });
    }
    connect(actor, 'leave-event', () => {
        release();
        return Clutter.EVENT_PROPAGATE;
    });
    connect(target, 'notify::mapped', () => {
        if (isActorAlive(target) && !target.mapped && (pressed || deforming)) {
            pressed = false;
            disconnectStageRelease();
            stopTimeline();
            endDeform();
        }
    });

    const cleanup = (destroyed?: any) => {
        if (detached)
            return;
        detached = true;
        pressed = false;
        disconnectStageRelease();
        stopTimeline();
        if (destroyed !== target)
            endDeform();
        for (const { obj, id } of signals) {
            if (obj !== destroyed && isActorAlive(obj)) {
                try { obj.disconnect(id); } catch { /* ignore */ }
            }
        }
        signals.length = 0;
        attached.delete(actor);
    };

    connect(actor, 'destroy', () => cleanup(actor));
    if (target !== actor)
        connect(target, 'destroy', () => cleanup(target));

    const state: GelState = { detach: () => cleanup() };
    attached.set(actor, state);
    return state.detach;
}
