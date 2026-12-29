import { animationsEnabled, getAnimationSoftness } from '../core/animationPolicy.js';
import Clutter from 'gi://Clutter';
import { isActorAlive, trackActor } from '../core/actorSafe.js';
import {
    SpringName, springInterruptDurationMs, springParamsFor, springSettleMs, springValue,
} from '../core/springTable.js';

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
 * Drives a high-refresh (60/120/165Hz) Clutter.Timeline; spring curves come
 * from the closed-form TS table in core/springTable.ts (Softness-aware).
 * Automatically halts on actor destroy (zero disposed-object crashes!) and
 * respects system reduced-motion.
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

/**
 * Runs one springTable preset on `actor`: onFrame receives the spring
 * progress s (0 -> 1, overshooting past 1 for underdamped presets) and the
 * elapsed ms. Softness is re-read every frame, so dragging the Softness
 * slider retunes the in-flight animation (Spotlight precedent). Duration
 * is the preset settle time unless `durationMs` overrides it — interrupted
 * animations pass a shortened duration but still sample the full curve
 * (progress * settle), so the endpoint is always reached exactly.
 * Reduce-motion / animations-off jumps straight to s = 1 via
 * runSpringTimeline. Transform/opacity only: what onFrame writes is the
 * caller's business, but every caller here writes transforms/opacity.
 */
export function runPresetSpring(
    actor: any,
    name: SpringName,
    onFrame: (s: number, elapsedMs: number) => void,
    onComplete?: () => void,
    opts?: { durationMs?: number },
): ActiveAnimation {
    const baseDur = springSettleMs(springParamsFor(name, getAnimationSoftness()));
    const duration = Math.max(16, Math.round(opts?.durationMs ?? baseDur));
    return runSpringTimeline(actor, duration, (_elapsedMs, progress) => {
        if (!isActorAlive(actor)) return;
        const s = springValue(
            springParamsFor(name, getAnimationSoftness()), progress * baseDur);
        onFrame(s, progress * baseDur);
    }, () => {
        if (isActorAlive(actor))
            onFrame(1, baseDur);
        onComplete?.();
    });
}

export interface PanelSpringOptions {
    /** Scale pivot; only applied when closedScale != 1. */
    pivot?: [number, number];
    /** Scale in the closed state (1 = opacity-only panel). */
    closedScale?: number;
    /**
     * Explicit start captured by the caller before it had to cancel/reset
     * the actor (top-bar BoxPointer, glass menu reopen). Without it, an
     * opening panel with no active animation starts fresh from the closed
     * state, and one interrupting an active animation continues from the
     * actor's live opacity/scale.
     */
    startOpacity?: number;
    startScale?: number;
    /** Optional duration override (ms) to tighten pop-in/dissolve snappiness. */
    durationMs?: number;
}

// Menu-bar controls appear in place. Keep the lens fully computed while
// fading its composite once, including during an interrupted close. The
// curve is a springTable preset (Softness-aware); opacity is mapped ahead
// of the scale so the panel reads as present while the scale settles.
function springPanel(
    actor: any,
    preset: SpringName,
    opening: boolean,
    effects: any[],
    done?: () => void,
    opts: PanelSpringOptions = {},
): ActiveAnimation {
    if (!isActorAlive(actor)) {
        done?.();
        return { stop() {} };
    }
    const closedScale = opts.closedScale ?? 1;
    const interrupting = activeByActor.has(actor);
    const fresh = opening && !interrupting && opts.startOpacity === undefined;
    const startOpacity = opts.startOpacity ?? (fresh ? 0 : actor.opacity);
    const startScale = opts.startScale ?? (fresh ? closedScale : actor.scale_x);
    const endOpacity = opening ? 255 : 0;
    const endScale = opening ? 1 : closedScale;
    if (closedScale !== 1 || startScale !== 1) {
        if (opts.pivot)
            actor.set_pivot_point(opts.pivot[0], opts.pivot[1]);
        actor.set_scale(startScale, startScale);
    }
    actor.opacity = startOpacity;
    for (const fx of effects) {
        fx?.set_blur_mix?.(1);
        fx?.set_opacity_factor?.(1);
    }
    // Remaining travel drives the interrupted duration; a fresh start is
    // the full settle. Opacity and scale distances are normalised to their
    // full ranges and the larger one wins.
    const opacityFrac = Math.abs(endOpacity - startOpacity) / 255;
    const scaleRange = Math.abs(1 - closedScale);
    const scaleFrac = scaleRange > 0.001
        ? Math.abs(endScale - startScale) / scaleRange : 0;
    const remaining = Math.max(opacityFrac, Math.min(1, scaleFrac));
    const params = springParamsFor(preset, getAnimationSoftness());
    const baseDur = opts.durationMs !== undefined
        ? Math.max(45, Math.round(opts.durationMs * Math.max(0.25, remaining)))
        : springInterruptDurationMs(params, remaining);
    const duration = baseDur;
    return runPresetSpring(actor, preset, s => {
        if (!isActorAlive(actor)) return;
        if (closedScale !== 1 || startScale !== 1) {
            const scale = startScale + (endScale - startScale) * s;
            actor.set_scale(scale, scale);
        }
        // Opacity leads the spring (full at s~0.55 opening, gone by s~0.8
        // closing) so the settle tail is pure scale, never a lingering
        // half-transparent panel blocking the completion callback's hide.
        const fade = opening
            ? Math.min(1, Math.max(0, s) * 1.8)
            : Math.min(1, Math.max(0, s) * 1.25);
        actor.opacity = Math.round(startOpacity + (endOpacity - startOpacity) * fade);
    }, () => {
        if (isActorAlive(actor)) {
            actor.opacity = endOpacity;
            if (closedScale !== 1 || startScale !== 1)
                actor.set_scale(endScale, endScale);
        }
        done?.();
    }, { durationMs: duration });
}

/** Control Center: fast in-place opacity snap/dissolve (no edge/corner scaling). */
export function animateControlCenterOpen(actor: any, effects: any[], done?: () => void): ActiveAnimation {
    return springPanel(actor, 'PopoverSnap', true, effects, done,
        { closedScale: 1, durationMs: 95 });
}
export function animateControlCenterClose(actor: any, effects: any[], done?: () => void): ActiveAnimation {
    return springPanel(actor, 'PopoverDissolve', false, effects, done,
        { closedScale: 1, durationMs: 130 });
}

/** Plain popovers (battery/Wi-Fi popovers, Bluetooth card, Dock window picker). */
export function animatePopoverOpen(actor: any, fx?: any, opts: PanelSpringOptions = {}): ActiveAnimation {
    return springPanel(actor, 'PopoverSnap', true, [fx], undefined,
        { closedScale: 1, durationMs: 72, ...opts });
}
export function animatePopoverClose(actor: any, fx?: any, done?: () => void, opts: PanelSpringOptions = {}): ActiveAnimation {
    return springPanel(actor, 'PopoverDissolve', false, [fx], done,
        { closedScale: 1, durationMs: 120, ...opts });
}

/**
 * Menus (top-bar BoxPointer menus, app menus, glass context menus + submenus):
 * match the panel battery popover effect — crisp, fast in-place pure-opacity
 * snap/dissolve with ZERO corner/edge scaling.
 */
export function animateMenuPopOpen(
    actor: any, fx?: any, opts: PanelSpringOptions = {},
): ActiveAnimation {
    return springPanel(actor, 'PopoverSnap', true, [fx], undefined,
        { startOpacity: opts.startOpacity, closedScale: 1, durationMs: 72 });
}
export function animateMenuPopClose(
    actor: any, fx?: any, done?: () => void, _opts: PanelSpringOptions = {},
): ActiveAnimation {
    return springPanel(actor, 'PopoverDissolve', false, [fx], done,
        { closedScale: 1, durationMs: 120 });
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
    const baseDur = springSettleMs(springParamsFor('NotificationSlide', getAnimationSoftness()));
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
            const s = springValue(
                springParamsFor('NotificationSlide', getAnimationSoftness()), progress * baseDur);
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
    const baseDur = springSettleMs(springParamsFor('ControlCenterClose', getAnimationSoftness()));
    const curX = Number.isFinite(actor.translation_x) ? Math.max(0, Math.min(slideWidth, actor.translation_x)) : 0;
    const startOp = Number.isFinite(actor.opacity) ? actor.opacity : 255;
    const remFrac = Math.max(0.22, Math.min(1.0, (slideWidth - curX) / Math.max(1, slideWidth)));
    const dur = Math.max(85, Math.round(baseDur * Math.pow(remFrac, 0.72)));

    return runSpringTimeline(
        actor,
        dur,
        (_elapsedMs, progress) => {
            if (!isActorAlive(actor)) return;
            const s = Math.max(0, Math.min(1, springValue(
                springParamsFor('ControlCenterClose', getAnimationSoftness()), progress * baseDur)));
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
