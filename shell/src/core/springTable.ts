/**
 * XDE spring parameter table + closed-form damped-oscillator evaluation.
 *
 * Pure logic, no GI imports, so it can be unit-tested under node
 * (tests/spring-gel.test.mjs). This table supersedes the native Rust presets
 * in crates/xde-core-native/src/spring.rs: the shell now evaluates springs in
 * TS so the user-facing Softness setting can rescale damping live. The Rust
 * presets are no longer called from the shell and can be removed later.
 *
 * Parameters use the SwiftUI convention: `response` is the spring's natural
 * period in seconds (omega0 = 2*pi/response) and `zeta` is the damping ratio
 * (1 = critically damped, < 1 overshoots). Values were calibrated against
 * the old Rust presets (converted via response = 2*pi/sqrt(k),
 * zeta = c/(2*sqrt(k))) and the reference points SNAPPY 0.36/0.80,
 * BOUNCY 0.46/0.66, GENTLE 0.62/0.86, window-open 0.42/0.72,
 * window-close 0.24/1.0. See IMPROVEMENTS.md round 4 for the old->new table.
 */

export interface SpringParams {
    /** Natural period in seconds (SwiftUI `response`). */
    readonly response: number;
    /** Damping ratio (SwiftUI `dampingFraction`); 1 = critical. */
    readonly zeta: number;
}

export const SPRINGS = {
    ControlCenterOpen: { response: 0.34, zeta: 0.80 },
    ControlCenterClose: { response: 0.24, zeta: 1.0 },
    PopoverSnap: { response: 0.07, zeta: 1.0 },
    PopoverDissolve: { response: 0.24, zeta: 1.0 },
    SpotlightFan: { response: 0.36, zeta: 0.80 },
    NotificationSlide: { response: 0.38, zeta: 0.86 },
    AppsBloom: { response: 0.42, zeta: 0.72 },
    RevealDesktop: { response: 0.50, zeta: 0.86 },
    DockBounce: { response: 0.46, zeta: 0.66 },
    WindowOpen: { response: 0.42, zeta: 0.72 },
    WindowClose: { response: 0.24, zeta: 1.0 },
    MenuPop: { response: 0.30, zeta: 0.85 },
    GelRelease: { response: 0.30, zeta: 0.35 },
} as const satisfies Record<string, SpringParams>;

export type SpringName = keyof typeof SPRINGS;

function clamp(v: number, lo: number, hi: number): number {
    return Math.max(lo, Math.min(hi, v));
}

/**
 * Closed-form solution of x'' + 2*zeta*omega0*x' + omega0^2*(x - 1) = 0
 * with x(0) = 0 and x'(0) = v0 (progress per second). Returns progress
 * toward 1; underdamped springs overshoot above 1. tMs <= 0 returns 0.
 */
export function springValue(params: SpringParams, tMs: number, v0 = 0): number {
    if (!(tMs > 0))
        return 0;
    const t = tMs / 1000;
    const omega0 = 2 * Math.PI / Math.max(0.01, params.response);
    const zeta = Math.max(0.01, params.zeta);
    // y = x - 1, y(0) = -1, y'(0) = v0.
    let y: number;
    if (zeta < 1) {
        const a = zeta * omega0;
        const omegaD = omega0 * Math.sqrt(1 - zeta * zeta);
        y = Math.exp(-a * t) *
            (-Math.cos(omegaD * t) + ((v0 - a) / omegaD) * Math.sin(omegaD * t));
    } else if (zeta > 1) {
        const s = Math.sqrt(zeta * zeta - 1);
        const r1 = -omega0 * (zeta - s);
        const r2 = -omega0 * (zeta + s);
        const A = (v0 + r2) / (r1 - r2);
        const B = -1 - A;
        y = A * Math.exp(r1 * t) + B * Math.exp(r2 * t);
    } else {
        y = Math.exp(-omega0 * t) * (-1 + (v0 - omega0) * t);
    }
    return 1 + y;
}

/** Envelope bound on |1 - springValue| for v0 = 0; monotone decreasing. */
function residualEnvelope(params: SpringParams, tSec: number): number {
    const omega0 = 2 * Math.PI / Math.max(0.01, params.response);
    const zeta = Math.max(0.01, params.zeta);
    if (zeta < 1) {
        const a = zeta * omega0;
        return Math.exp(-a * tSec) / Math.sqrt(1 - zeta * zeta);
    }
    if (zeta > 1) {
        const s = Math.sqrt(zeta * zeta - 1);
        const r1 = -omega0 * (zeta - s);
        const r2 = -omega0 * (zeta + s);
        const A = r2 / (r1 - r2);
        const B = -1 - A;
        return Math.abs(A) * Math.exp(r1 * tSec) + Math.abs(B) * Math.exp(r2 * tSec);
    }
    return Math.exp(-omega0 * tSec) * (1 + omega0 * tSec);
}

/**
 * Time until the spring's residual envelope drops below 0.1% of the travel,
 * i.e. a safe animation duration after which snapping to the endpoint is
 * invisible. Found by bisection on the monotone envelope.
 */
export function springSettleMs(params: SpringParams): number {
    const target = 0.001;
    let lo = 0;
    let hi = Math.max(0.05, params.response);
    while (residualEnvelope(params, hi) > target && hi < 10)
        hi *= 2;
    for (let i = 0; i < 60; i++) {
        const mid = (lo + hi) / 2;
        if (residualEnvelope(params, mid) > target)
            lo = mid;
        else
            hi = mid;
    }
    return Math.round(hi * 1000);
}

/** Peak overshoot as a fraction of travel (0 for zeta >= 1). */
export function overshootRatio(zeta: number): number {
    if (!(zeta > 0) || zeta >= 1)
        return zeta > 0 ? 0 : 1;
    return Math.exp(-Math.PI * zeta / Math.sqrt(1 - zeta * zeta));
}

/**
 * Softness remaps damping: zeta' = zeta * (1.6 - 1.2*s) for s in [0, 1].
 * s = 0.5 (default) is the identity, s = 0 firms every spring up toward
 * critical (capped at 1.05, so no overshoot), s = 1 drops damping to
 * 0.4*zeta for a loose, bouncy feel. Closing-class springs (zeta >= 0.99,
 * or allowOvershoot = false) keep a 0.9 floor so dismissals never bounce
 * back into view even at maximum softness.
 */
export function applySoftness(zeta: number, softness: number, allowOvershoot = true): number {
    const s = clamp(Number.isFinite(softness) ? softness : 0.5, 0, 1);
    let z = zeta * (1.6 - 1.2 * s);
    z = Math.min(z, 1.05);
    if (!allowOvershoot || zeta >= 0.99)
        z = Math.max(z, 0.9);
    return z;
}

/** Table params for `name` with the current Softness applied to zeta. */
export function springParamsFor(name: SpringName, softness: number): SpringParams {
    const base = SPRINGS[name];
    return { response: base.response, zeta: applySoftness(base.zeta, softness) };
}

export interface SpringState {
    /** Current value (same units as the target). */
    x: number;
    /** Current velocity, units per second. */
    v: number;
}

/**
 * Exact analytic step of the damped oscillator toward a constant `target`
 * over `dtMs`, carrying velocity in the state. Unlike springValue (which
 * always starts from rest at 0), this is the interruptible form: retarget
 * mid-flight — or reverse direction — and motion continues from the current
 * position AND velocity with no snap. Used by the Dock magnification
 * follower and Reveal Desktop, whose targets move or reverse while flying.
 * Stepping in slices lands on the same trajectory as one long step (the
 * closed form is exact for a constant target), so frame-rate changes do
 * not change the feel.
 */
export function springStep(
    state: SpringState, target: number, params: SpringParams, dtMs: number,
): SpringState {
    if (!(dtMs > 0) || !Number.isFinite(state.x) || !Number.isFinite(state.v))
        return { x: state.x, v: state.v };
    const t = dtMs / 1000;
    const omega0 = 2 * Math.PI / Math.max(0.01, params.response);
    const zeta = Math.max(0.01, params.zeta);
    const y0 = state.x - target;
    const v0 = state.v;
    let y: number;
    let v: number;
    if (zeta < 1) {
        const a = zeta * omega0;
        const omegaD = omega0 * Math.sqrt(1 - zeta * zeta);
        const b = (v0 + a * y0) / omegaD;
        const e = Math.exp(-a * t);
        const cos = Math.cos(omegaD * t);
        const sin = Math.sin(omegaD * t);
        y = e * (y0 * cos + b * sin);
        v = e * ((b * omegaD - a * y0) * cos - (y0 * omegaD + a * b) * sin);
    } else if (zeta > 1) {
        const s = Math.sqrt(zeta * zeta - 1);
        const r1 = -omega0 * (zeta - s);
        const r2 = -omega0 * (zeta + s);
        const A = (v0 - r2 * y0) / (r1 - r2);
        const B = y0 - A;
        const e1 = Math.exp(r1 * t);
        const e2 = Math.exp(r2 * t);
        y = A * e1 + B * e2;
        v = A * r1 * e1 + B * r2 * e2;
    } else {
        const e = Math.exp(-omega0 * t);
        const c = v0 + omega0 * y0;
        y = e * (y0 + c * t);
        v = e * (v0 - omega0 * c * t);
    }
    return { x: target + y, v };
}

/**
 * Duration for a spring animation interrupted part-way: the full settle
 * scaled by the remaining travel fraction (notification-slide precedent,
 * exponent 0.72), floored so a near-complete reversal still reads as motion
 * instead of a snap. `remainingFrac` is 1 for a fresh start.
 */
export function springInterruptDurationMs(params: SpringParams, remainingFrac: number): number {
    const frac = clamp(Number.isFinite(remainingFrac) ? remainingFrac : 1, 0, 1);
    if (frac >= 0.999)
        return springSettleMs(params);
    return Math.max(85, Math.round(springSettleMs(params) * Math.pow(Math.max(frac, 0.05), 0.72)));
}

/**
 * Dock launch-bounce lift (px above rest) at `tMs`, driven by the
 * DockBounce preset params (Softness already applied by the caller).
 * The trajectory is the absolute damped sine of the same oscillator —
 * |e^(-zeta*omega0*t) * sin(omegaD*t)| normalised so the first hop peaks
 * at exactly `heightPx`. Each half-period is a hop landing back on the
 * Dock; hop heights decay by overshootRatio(zeta) per landing, so at the
 * calibrated zeta=0.66 the second hop is a ~6% settle-tap, while maximum
 * Softness (zeta~0.26) gives the classic ~42% second hop. Firm settings
 * (zeta >= 1, no oscillation) fall back to a single smooth hop shaped by
 * 4*s*(1-s) over the spring progress s.
 */
export function dockBounceLift(params: SpringParams, tMs: number, heightPx = 18): number {
    if (!(tMs > 0) || !(heightPx > 0))
        return 0;
    const t = tMs / 1000;
    const omega0 = 2 * Math.PI / Math.max(0.01, params.response);
    const zeta = Math.max(0.01, params.zeta);
    if (zeta >= 1) {
        const s = clamp(springValue(params, tMs), 0, 1);
        return heightPx * 4 * s * (1 - s);
    }
    const a = zeta * omega0;
    const omegaD = omega0 * Math.sqrt(1 - zeta * zeta);
    // Peak of e^(-a*t)*sin(omegaD*t) at t* = atan(omegaD/a)/omegaD, where
    // sin(omegaD*t*) = omegaD/omega0.
    const tPeak = Math.atan2(omegaD, a) / omegaD;
    const peak = Math.exp(-a * tPeak) * (omegaD / omega0);
    return heightPx * Math.abs(Math.exp(-a * t) * Math.sin(omegaD * t)) / peak;
}

/**
 * Dock magnification follower calibration. The old follower was an
 * exponential with tau ~65ms (63% of a step in 65ms, 95% in ~195ms, no
 * overshoot). This spring (response 0.21, zeta 0.92) matches the 65ms
 * point (~61%) and settles a touch faster, with negligible overshoot
 * (0.06%) at default Softness; Softness rescales zeta like every preset,
 * so firm removes the overshoot entirely and soft lets icons wobble
 * around the pointer target. Magnification itself is clamped to
 * [1, 1.8] by the Dock, so soft overshoot can never shrink an icon
 * below rest size or blow past the pill.
 */
export const DOCK_MAG_SPRING: SpringParams = { response: 0.21, zeta: 0.92 };

export function dockMagParams(softness: number): SpringParams {
    return {
        response: DOCK_MAG_SPRING.response,
        zeta: applySoftness(DOCK_MAG_SPRING.zeta, softness),
    };
}

/**
 * Gel press deformation: pressing stretches the actor along `axis` and thins
 * it across, approximating volume conservation (cross = along^-0.7).
 * `press` is 0 at rest, 1 fully pressed; negative values are the release
 * overshoot segment (stretch reverses into a squash). Clamped to [-0.4, 1]
 * so extreme softness cannot deform without bound. Transform-only: callers
 * multiply these factors by the actor's baseline scale.
 */
export function gelScale(press: number, axis: 'x' | 'y' = 'x'): { x: number; y: number } {
    const p = clamp(Number.isFinite(press) ? press : 0, -0.4, 1);
    const along = 1 + 0.09 * p;
    const cross = Math.pow(along, -0.7);
    return axis === 'x' ? { x: along, y: cross } : { x: cross, y: along };
}
