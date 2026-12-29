// Unit tests for the pure spring table + gel math
// (shell/src/core/springTable.ts). Run: node tests/spring-gel.test.mjs
// Bundles the TS module with the shell's esbuild, no GNOME runtime needed.
import { build } from '../shell/node_modules/esbuild/lib/main.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(mkdtempSync(join(tmpdir(), 'xde-spring-')), 'springTable.mjs');
await build({
    entryPoints: [join(root, 'shell/src/core/springTable.ts')],
    bundle: true,
    format: 'esm',
    outfile: out,
    logLevel: 'silent',
});
const st = await import(pathToFileURL(out).href);

let passed = 0;
function check(name, fn) {
    fn();
    passed++;
    console.log(`ok - ${name}`);
}
const near = (a, b, eps, msg) =>
    assert.ok(Math.abs(a - b) <= eps, `${msg ?? 'near'}: ${a} vs ${b} (eps ${eps})`);

// Peak of springValue sampled finely over the settle window.
function peak(params) {
    const dur = st.springSettleMs(params);
    let max = -Infinity;
    let maxT = 0;
    for (let t = 0; t <= dur; t += 0.25) {
        const v = st.springValue(params, t);
        if (v > max) { max = v; maxT = t; }
    }
    return { max, maxT };
}

check('springValue endpoints: 0 at t=0, 1 after settle, monotone start', () => {
    for (const name of Object.keys(st.SPRINGS)) {
        const p = st.SPRINGS[name];
        assert.equal(st.springValue(p, 0), 0, name);
        assert.equal(st.springValue(p, -50), 0, name);
        near(st.springValue(p, st.springSettleMs(p)), 1, 0.0015, `${name} settle endpoint`);
        assert.ok(st.springValue(p, p.response * 250) > 0, `${name} moves immediately`);
        assert.ok(st.springValue(p, p.response * 250) < 1, `${name} not instant`);
    }
});

check('overshoot peak matches theory exp(-pi*zeta/sqrt(1-zeta^2))', () => {
    // GelRelease zeta=0.35 -> ~30.9% overshoot (spec: about 31%).
    near(st.overshootRatio(0.35), 0.309, 0.002, 'overshootRatio(0.35)');
    const gel = peak(st.SPRINGS.GelRelease);
    near(gel.max - 1, st.overshootRatio(0.35), 0.002, 'GelRelease sampled peak');
    // Peak time is half the damped period: response / (2*sqrt(1-zeta^2)).
    near(gel.maxT, 300 / (2 * Math.sqrt(1 - 0.35 ** 2)), 3, 'GelRelease peak time');
    for (const zeta of [0.66, 0.72, 0.8, 0.86]) {
        const p = { response: 0.4, zeta };
        near(peak(p).max - 1, st.overshootRatio(zeta), 0.0015, `peak zeta=${zeta}`);
    }
    assert.equal(st.overshootRatio(1), 0);
    assert.equal(st.overshootRatio(1.05), 0);
});

check('critical and overdamped springs never overshoot', () => {
    for (const zeta of [1.0, 1.05, 1.3]) {
        const p = { response: 0.24, zeta };
        let prev = 0;
        for (let t = 0; t <= st.springSettleMs(p); t += 1) {
            const v = st.springValue(p, t);
            assert.ok(v <= 1 + 1e-9, `zeta=${zeta} t=${t} v=${v}`);
            assert.ok(v >= prev - 1e-9, `zeta=${zeta} monotone at t=${t}`);
            prev = v;
        }
    }
});

check('initial velocity shifts the curve (v0 in progress/second)', () => {
    const p = { response: 0.36, zeta: 0.8 };
    assert.ok(st.springValue(p, 50, 3) > st.springValue(p, 50, 0));
    assert.ok(st.springValue(p, 50, -3) < st.springValue(p, 50, 0));
    near(st.springValue(p, 3000, 3), 1, 1e-6, 'still settles at 1');
});

check('Softness mapping at 0 / 0.5 / 1 and closing-class floor', () => {
    // s=0.5 is the identity (calibrated table values unchanged).
    near(st.applySoftness(0.8, 0.5), 0.8, 1e-12);
    near(st.applySoftness(0.35, 0.5), 0.35, 1e-12);
    // s=0 firms up x1.6, capped at 1.05 (no overshoot anywhere).
    near(st.applySoftness(0.35, 0), 0.56, 1e-12);
    assert.equal(st.applySoftness(0.8, 0), 1.05);
    assert.equal(st.applySoftness(1.0, 0), 1.05);
    // s=1 loosens to 0.4*zeta...
    near(st.applySoftness(0.8, 1), 0.32, 1e-12);
    near(st.applySoftness(0.35, 1), 0.14, 1e-12);
    // ...except closing-class springs (zeta >= 0.99) keep the 0.9 floor.
    assert.equal(st.applySoftness(1.0, 1), 0.9);
    assert.equal(st.applySoftness(0.99, 1), 0.9);
    assert.equal(st.applySoftness(0.8, 1, false), 0.9, 'allowOvershoot=false floors too');
    // Out-of-range softness clamps.
    near(st.applySoftness(0.8, 2), 0.32, 1e-12);
    assert.equal(st.applySoftness(0.8, -1), 1.05);
    // springParamsFor applies softness, keeps response.
    const soft = st.springParamsFor('GelRelease', 1);
    assert.equal(soft.response, 0.30);
    near(soft.zeta, 0.14, 1e-12);
    const close = st.springParamsFor('WindowClose', 1);
    assert.equal(close.zeta, 0.9);
});

check('gelScale: stretch/thin, near volume conservation, negative press reverses', () => {
    assert.deepEqual(st.gelScale(0, 'x'), { x: 1, y: 1 });
    const full = st.gelScale(1, 'x');
    near(full.x, 1.09, 1e-12, 'along +9%');
    near(full.y, Math.pow(1.09, -0.7), 1e-12, 'cross = along^-0.7');
    assert.ok(full.y < 1, 'cross thins');
    // Area grows only slightly (exponent 0.7 < 1): within 3% at full press.
    near(full.x * full.y, 1.026, 0.001, 'near volume conservation');
    // Axis swap.
    const fullY = st.gelScale(1, 'y');
    near(fullY.y, 1.09, 1e-12);
    near(fullY.x, full.y, 1e-12);
    // Release overshoot segment: press negative -> squash along, bulge across.
    const rebound = st.gelScale(-0.31, 'x');
    assert.ok(rebound.x < 1 && rebound.y > 1, 'negative press reverses');
    near(rebound.x, 1 - 0.09 * 0.31, 1e-12);
    // Press clamps to [-0.4, 1].
    assert.deepEqual(st.gelScale(5, 'x'), st.gelScale(1, 'x'));
    assert.deepEqual(st.gelScale(-5, 'x'), st.gelScale(-0.4, 'x'));
});

check('gel release trajectory: press overshoots to about -0.31 then settles', () => {
    // press(t) = 1 - springValue(GelRelease, t), as gel.ts drives it.
    const p = st.SPRINGS.GelRelease;
    let min = Infinity;
    for (let t = 0; t <= st.springSettleMs(p); t += 0.5)
        min = Math.min(min, 1 - st.springValue(p, t));
    near(min, -0.309, 0.002, 'press rebound depth');
    assert.ok(min >= -0.4, 'within gelScale clamp range at default softness');
});

check('settle durations are sane magnitudes (~1.5x response, ordered)', () => {
    const settle = name => st.springSettleMs(st.SPRINGS[name]);
    // Fast snap vs slow reveal ordering.
    assert.ok(settle('PopoverSnap') < settle('WindowClose'));
    assert.ok(settle('WindowClose') < settle('SpotlightFan'));
    assert.ok(settle('SpotlightFan') < settle('RevealDesktop'));
    for (const name of Object.keys(st.SPRINGS)) {
        const p = st.SPRINGS[name];
        const ratio = settle(name) / (p.response * 1000);
        assert.ok(ratio > 1.2 && ratio < 3.5, `${name} settle/response=${ratio.toFixed(2)}`);
    }
    // Known magnitudes at default softness.
    near(settle('ControlCenterClose'), 353, 5, 'close settle');
    near(settle('NotificationSlide'), 533, 8, 'notification settle');
    near(settle('GelRelease'), 951, 15, 'gel settle (long low-damping tail)');
    // Softer = longer tail. Firmer shortens the tail while still
    // underdamped (GelRelease 0.35 -> 0.56); past critical the slow root
    // takes over, so SpotlightFan at s=0 (zeta capped 1.05) settles no
    // faster than at default — it just never overshoots.
    assert.ok(st.springSettleMs(st.springParamsFor('SpotlightFan', 1)) >
        st.springSettleMs(st.springParamsFor('SpotlightFan', 0.5)));
    assert.ok(st.springSettleMs(st.springParamsFor('GelRelease', 0)) <
        st.springSettleMs(st.springParamsFor('GelRelease', 0.5)));
    assert.equal(st.overshootRatio(st.springParamsFor('SpotlightFan', 0).zeta), 0);
});

check('springStep matches springValue from rest, all damping regimes', () => {
    for (const zeta of [0.35, 0.66, 0.86, 1.0, 1.05, 1.3]) {
        const p = { response: 0.42, zeta };
        for (const t of [16, 50, 120, 300, 700]) {
            const stepped = st.springStep({ x: 0, v: 0 }, 1, p, t);
            near(stepped.x, st.springValue(p, t), 1e-9, `zeta=${zeta} t=${t}`);
        }
        // Velocity is the derivative: finite-difference check at t=120.
        const h = 0.05;
        const fd = (st.springValue(p, 120 + h) - st.springValue(p, 120 - h)) / (2 * h / 1000);
        near(st.springStep({ x: 0, v: 0 }, 1, p, 120).v, fd, 1e-3, `velocity zeta=${zeta}`);
    }
    // Non-unit target / offset start: x0=10 -> target 4, v0 carried.
    const p = st.SPRINGS.RevealDesktop;
    const one = st.springStep({ x: 10, v: -30 }, 4, p, 200);
    assert.ok(one.x < 10 && one.x > 0, `moves toward target: ${one.x}`);
    near(st.springStep({ x: 10, v: 0 }, 4, p, 5000).x, 4, 1e-6, 'settles on target');
    assert.deepEqual(st.springStep({ x: 3, v: 2 }, 9, p, 0), { x: 3, v: 2 }, 'dt=0 is identity');
});

check('springStep slicing is exact and retargeting keeps velocity', () => {
    const p = st.springParamsFor('RevealDesktop', 0.5);
    // 30 slices of 16.7ms == one 500ms step (frame-rate independence).
    let sliced = { x: 0, v: 0 };
    for (let i = 0; i < 30; i++)
        sliced = st.springStep(sliced, 800, p, 500 / 30);
    const whole = st.springStep({ x: 0, v: 0 }, 800, p, 500);
    near(sliced.x, whole.x, 1e-6, 'sliced x');
    near(sliced.v, whole.v, 1e-4, 'sliced v');
    // Reverse mid-flight (Reveal push -> restore): position and velocity
    // are continuous at the reversal instant, then it comes back.
    let s = st.springStep({ x: 0, v: 0 }, 800, p, 180);
    assert.ok(s.v > 500, `flying outward v=${s.v}`);
    const atReversal = { ...s };
    s = st.springStep(s, 0, p, 16);
    assert.ok(s.x > atReversal.x, 'still moves outward briefly (velocity carried)');
    for (let i = 0; i < 120; i++)
        s = st.springStep(s, 0, p, 16.7);
    near(s.x, 0, 0.5, 'returns to base');
    near(s.v, 0, 5, 'velocity settles');
});

check('springInterruptDurationMs scales with remaining travel', () => {
    const p = st.SPRINGS.MenuPop;
    assert.equal(st.springInterruptDurationMs(p, 1), st.springSettleMs(p), 'fresh = settle');
    const half = st.springInterruptDurationMs(p, 0.5);
    assert.ok(half < st.springSettleMs(p) && half > 85, `half=${half}`);
    assert.equal(st.springInterruptDurationMs(p, 0), 85, 'floor for near-complete');
    assert.ok(st.springInterruptDurationMs(p, 0.25) < half, 'monotone in remaining');
});

check('dockBounceLift: 18px first hop, decay by overshoot ratio, softness', () => {
    const liftAt = (softness, t) =>
        st.dockBounceLift(st.springParamsFor('DockBounce', softness), t, 18);
    const peakIn = (softness, t0, t1) => {
        let max = 0;
        let maxT = 0;
        for (let t = t0; t <= t1; t += 0.5) {
            const v = liftAt(softness, t);
            if (v > max) { max = v; maxT = t; }
        }
        return { max, maxT };
    };
    assert.equal(liftAt(0.5, 0), 0, 'starts on the Dock');
    const first = peakIn(0.5, 0, 300);
    near(first.max, 18, 0.05, 'first hop peaks at heightPx');
    assert.ok(first.maxT > 50 && first.maxT < 140, `first peak t=${first.maxT}`);
    // Landing between hops: lift returns to ~0 at the half-period.
    let minBetween = Infinity;
    for (let t = first.maxT + 50; t <= 420; t += 0.5)
        minBetween = Math.min(minBetween, liftAt(0.5, t));
    assert.ok(minBetween < 0.2, `lands between hops min=${minBetween}`);
    // Second hop decays by overshootRatio(zeta): ~6.3% at default,
    // ~42% at maximum softness (zeta 0.264).
    const second = peakIn(0.5, 320, 700);
    near(second.max / 18, st.overshootRatio(0.66), 0.01, 'default second hop ratio');
    const softFirst = peakIn(1, 0, 300);
    near(softFirst.max, 18, 0.05, 'soft first hop still 18px');
    const softSecond = peakIn(1, 260, 700);
    near(softSecond.max / 18, st.overshootRatio(0.66 * 0.4), 0.02, 'soft second hop ratio');
    assert.ok(softSecond.max > second.max * 4, 'softness visibly adds hops');
    // Firm (zeta capped 1.05): single smooth hop, never negative, settles.
    const firm = peakIn(0, 0, 900);
    near(firm.max, 18, 0.1, 'firm hop peaks at heightPx');
    for (let t = 0; t <= 1200; t += 5)
        assert.ok(liftAt(0, t) >= 0, `firm lift >= 0 at ${t}`);
    assert.ok(liftAt(0.5, 798) < 0.05, 'settled by DockBounce settle time');
});

check('dock magnification spring matches old tau=65ms exponential', () => {
    const p = st.dockMagParams(0.5);
    assert.equal(p.response, 0.21);
    near(p.zeta, 0.92, 1e-12);
    const stepAt = t => st.springStep({ x: 1, v: 0 }, 1.7, p, t).x;
    const expAt = t => 1 + 0.7 * (1 - Math.exp(-t / 65));
    // 63% point of the old follower (65ms) matched within 4 points of travel.
    near((stepAt(65) - 1) / 0.7, (expAt(65) - 1) / 0.7, 0.04, '65ms step fraction');
    // Settles at least as fast as the exponential by 200ms, no overshoot
    // worth mentioning at default softness.
    assert.ok(stepAt(200) >= expAt(200) - 0.01, `200ms ${stepAt(200)} vs ${expAt(200)}`);
    let max = 0;
    for (let t = 0; t <= 600; t += 2)
        max = Math.max(max, stepAt(t));
    assert.ok(max < 1.7 * 1.001, `default overshoot negligible max=${max}`);
    // Firm: zeta capped past critical, monotone, never overshoots.
    const firm = st.dockMagParams(0);
    assert.equal(firm.zeta, 1.05);
    let prev = 1;
    for (let t = 0; t <= 600; t += 8) {
        const x = st.springStep({ x: 1, v: 0 }, 1.7, firm, t).x;
        assert.ok(x >= prev - 1e-9 && x <= 1.7 + 1e-9, `firm monotone t=${t} x=${x}`);
        prev = x;
    }
    // Soft: zeta drops to 0.4x, overshoot appears (Dock clamps to [1,1.8]).
    near(st.dockMagParams(1).zeta, 0.92 * 0.4, 1e-12);
    let softMax = 0;
    for (let t = 0; t <= 900; t += 2)
        softMax = Math.max(softMax,
            st.springStep({ x: 1, v: 0 }, 1.7, st.dockMagParams(1), t).x);
    assert.ok(softMax > 1.75, `soft overshoots target max=${softMax}`);
    // Retarget mid-flight (pointer sweeps): velocity continuous, lands on 1.
    let s = st.springStep({ x: 1, v: 0 }, 1.7, p, 60);
    assert.ok(s.v > 1, `rising v=${s.v}`);
    for (let i = 0; i < 60; i++)
        s = st.springStep(s, 1, p, 16.7);
    near(s.x, 1, 0.002, 'returns to rest size');
});

console.log(`\n${passed} checks passed`);
