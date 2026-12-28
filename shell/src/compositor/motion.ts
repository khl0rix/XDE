import { animationsEnabled } from '../core/animationPolicy.js';
import Clutter from 'gi://Clutter';
import { isActorAlive, trackActor } from '../core/actorSafe.js';
import { SpringPreset, springDurationMs, springEval } from '../core/native.js';

export interface ActiveAnimation {
    stop(): void;
}

const activeByActor = new WeakMap<any, ActiveAnimation>();

export function cancelActorMotion(actor: any): void {
    if (!actor || typeof actor !== 'object')
        return;
    const prev = activeByActor.get(actor);
    if (prev) {
        activeByActor.delete(actor);
        prev.stop();
    }
}

/**
 * Drives a high-refresh (60/120/165Hz) Clutter.Timeline using Rust's exact closed-form
 * damped harmonic oscillator (`Xde.spring_eval`). Automatically halts on actor destroy
 * (zero disposed-object crashes!) and respects system reduced-motion.
 */
export function runSpringTimeline(
    actor: any,
    durationMs: number,
    onFrame: (elapsedMs: number, progress: number) => void,
    onComplete?: () => void,
): ActiveAnimation {
    cancelActorMotion(actor);

    if (!isActorAlive(actor))
        return { stop() {} };

    trackActor(actor);

    if (!animationsEnabled() || durationMs <= 1) {
        if (isActorAlive(actor))
            onFrame(durationMs, 1.0);
        onComplete?.();
        return { stop() {} };
    }

    const timeline = new Clutter.Timeline({ actor, duration: Math.round(durationMs) });
    let stopped = false;

    let frameId = 0;
    let doneId = 0;
    let destroyId = 0;

    const cleanup = () => {
        if (frameId) {
            try { timeline.disconnect(frameId); } catch { /* ignore */ }
            frameId = 0;
        }
        if (doneId) {
            try { timeline.disconnect(doneId); } catch { /* ignore */ }
            doneId = 0;
        }
        if (destroyId && isActorAlive(actor)) {
            try { actor.disconnect(destroyId); } catch { /* ignore */ }
            destroyId = 0;
        }
        if (activeByActor.get(actor) === handle)
            activeByActor.delete(actor);
    };

    const stop = () => {
        if (stopped) return;
        stopped = true;
        try { timeline.stop(); } catch { /* ignore */ }
        cleanup();
    };

    frameId = timeline.connect('new-frame', (_t: any, elapsedMs: number) => {
        if (stopped || !isActorAlive(actor)) {
            stop();
            return;
        }
        onFrame(elapsedMs, timeline.get_progress());
    });

    doneId = timeline.connect('completed', () => {
        if (stopped) return;
        stopped = true;
        cleanup();
        if (isActorAlive(actor))
            onFrame(durationMs, 1.0);
        onComplete?.();
    });

    try {
        destroyId = actor.connect('destroy', () => {
            destroyId = 0;
            stop();
        });
    } catch {
        destroyId = 0;
    }

    const handle: ActiveAnimation = { stop };
    activeByActor.set(actor, handle);
    timeline.start();
    return handle;
}

// Menu-bar controls appear in place. Keep the lens fully computed while
// fading its composite once, including during an interrupted close.
function fadePanel(actor: any, opening: boolean, effects: any[], done?: () => void, expand = false): ActiveAnimation {
    if (!isActorAlive(actor)) {
        done?.();
        return { stop() {} };
    }
    const fresh = opening && !activeByActor.has(actor);
    const start = fresh ? 0 : actor.opacity;
    const startScale = fresh ? 0.875 : actor.scale_x;
    if (expand) {
        actor.set_pivot_point(0.54, 0);
        actor.set_scale(startScale, startScale);
    }
    const end = opening ? 255 : 0;
    actor.opacity = start;
    for (const fx of effects) {
        fx?.set_blur_mix?.(1);
        fx?.set_opacity_factor?.(1);
    }
    const distance = Math.abs(end - start) / 255;
    const duration = Math.max(16, Math.round(expand && opening
        ? 174 * Math.sqrt(Math.max(distance, (1 - startScale) / 0.125))
        : (opening ? 64 : 104) * distance));
    return runSpringTimeline(actor, duration, (_, t) => {
        if (expand) {
            const scale = opening ? 1 - (1 - startScale) * (1 - t) ** 3 : startScale;
            actor.set_scale(scale, scale);
        }
        const fade = expand && opening ? Math.min(1, t * 2.15) : t;
        const progress = opening ? 1 - (1 - fade) ** 2 : t * t * (3 - 2 * t);
        actor.opacity = Math.round(start + (end - start) * progress);
    }, () => {
        if (isActorAlive(actor)) actor.opacity = end;
        done?.();
    });
}

export function animateControlCenterOpen(actor: any, effects: any[], done?: () => void): ActiveAnimation {
    return fadePanel(actor, true, effects, done, true);
}
export function animateControlCenterClose(actor: any, effects: any[], done?: () => void): ActiveAnimation {
    return fadePanel(actor, false, effects, done, true);
}
export function animatePopoverOpen(actor: any, fx?: any): ActiveAnimation {
    return fadePanel(actor, true, [fx]);
}
export function animatePopoverClose(actor: any, fx?: any, done?: () => void): ActiveAnimation {
    return fadePanel(actor, false, [fx], done);
}

/**
 * Class C — Frameless Notification Center right-edge spring slide (zero-residual endpoint).
 * Continuously interruptible: if triggered mid-close or mid-open, resumes seamlessly from
 * the actor's live `translation_x` and `opacity` with zero positional snap!
 */
export function animateNotificationSlideIn(actor: any, slideWidth = 370, onComplete?: () => void): ActiveAnimation {
    if (!isActorAlive(actor)) {
        onComplete?.();
        return { stop() {} };
    }
    const baseDur = springDurationMs(SpringPreset.NotificationSlide);
    const curX = Number.isFinite(actor.translation_x) ? actor.translation_x : slideWidth;
    const isMidFlight = activeByActor.has(actor);
    const startX = isMidFlight ? curX : slideWidth;
    const startOp = isMidFlight ? actor.opacity : 0;
    const frac = Math.max(0.28, Math.min(1.0, startX / Math.max(1, slideWidth)));
    const dur = Math.max(95, Math.round(baseDur * Math.pow(frac, 0.72)));

    actor.translation_x = startX;
    actor.opacity = startOp;
    return runSpringTimeline(
        actor,
        dur,
        (_elapsedMs, progress) => {
            if (!isActorAlive(actor)) return;
            const s = springEval(SpringPreset.NotificationSlide, progress * baseDur, 0);
            actor.translation_x = startX * (1 - s);
            const opT = Math.min(1, progress * 3.2);
            actor.opacity = Math.round(startOp + (255 - startOp) * opT);
        },
        () => {
            if (isActorAlive(actor)) {
                actor.translation_x = 0;
                actor.opacity = 255;
            }
            onComplete?.();
        },
    );
}

export function animateNotificationSlideOut(actor: any, slideWidth = 370, onComplete?: () => void): ActiveAnimation {
    if (!isActorAlive(actor)) {
        onComplete?.();
        return { stop() {} };
    }
    const baseDur = springDurationMs(SpringPreset.ControlCenterClose);
    const curX = Number.isFinite(actor.translation_x) ? Math.max(0, Math.min(slideWidth, actor.translation_x)) : 0;
    const startOp = Number.isFinite(actor.opacity) ? actor.opacity : 255;
    const remFrac = Math.max(0.22, Math.min(1.0, (slideWidth - curX) / Math.max(1, slideWidth)));
    const dur = Math.max(85, Math.round(baseDur * Math.pow(remFrac, 0.72)));

    return runSpringTimeline(
        actor,
        dur,
        (_elapsedMs, progress) => {
            if (!isActorAlive(actor)) return;
            const s = Math.max(0, Math.min(1, springEval(SpringPreset.ControlCenterClose, progress * baseDur, 0)));
            actor.translation_x = curX + (slideWidth - curX) * s;
            actor.opacity = Math.round(startOp * (1 - s * 0.94));
        },
        () => {
            if (isActorAlive(actor)) {
                actor.translation_x = slideWidth;
                actor.opacity = 0;
            }
            onComplete?.();
        },
    );
}
