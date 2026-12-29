// Unit tests for the pure OSD segment logic
// (shell/src/compositor/osdLogic.ts): value -> 16 macOS segment cells.
// Run: node tests/osd-segments.test.mjs
import { build } from '../shell/node_modules/esbuild/lib/main.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = mkdtempSync(join(tmpdir(), 'xde-osd-'));
const out = join(outDir, 'osd.mjs');
await build({
    entryPoints: [join(root, 'shell/src/compositor/osdLogic.ts')],
    bundle: true,
    format: 'esm',
    outfile: out,
    logLevel: 'silent',
});
const osd = await import(pathToFileURL(out).href);

let passed = 0;
function check(name, fn) {
    fn();
    passed++;
    console.log(`ok - ${name}`);
}
const sum = fills => fills.reduce((a, b) => a + b, 0);

check('16 segments, geometry fits the 232px capsule', () => {
    assert.equal(osd.OSD_SEGMENT_COUNT, 16);
    const bar = 16 * osd.OSD_SEGMENT_WIDTH + 15 * osd.OSD_SEGMENT_GAP;
    assert.equal(bar, 158);
    // icon 22 + spacing 12 + padding 36
    assert.ok(bar + 22 + 12 + 36 <= 232);
});

check('endpoints: 0 empty, full all lit', () => {
    assert.deepEqual(osd.osdSegmentFills(0, 1), Array(16).fill(0));
    assert.deepEqual(osd.osdSegmentFills(1, 1), Array(16).fill(1));
    assert.equal(osd.osdFullSegmentCount(0, 1), 0);
    assert.equal(osd.osdFullSegmentCount(1, 1), 16);
});

check('macOS sixteenth steps land on whole cells', () => {
    for (let step = 0; step <= 16; step++) {
        const fills = osd.osdSegmentFills(step / 16, 1);
        assert.equal(osd.osdFullSegmentCount(step / 16, 1), step);
        assert.ok(Math.abs(sum(fills) - step) < 1e-9);
        assert.ok(fills.every(f => f === 0 || f === 1));
    }
});

check('quarter step partially fills the boundary cell', () => {
    // Option+Shift volume: 1/64 = quarter of the first segment.
    const fills = osd.osdSegmentFills(1 / 64, 1);
    assert.equal(fills[0], 0.25);
    assert.ok(fills.slice(1).every(f => f === 0));
    assert.equal(osd.osdFullSegmentCount(1 / 64, 1), 0);
    const mid = osd.osdSegmentFills(0.5 + 1 / 32, 1);
    assert.equal(mid[8], 0.5);
    assert.equal(osd.osdFullSegmentCount(0.5 + 1 / 32, 1), 8);
});

check('maxLevel scaling (e.g. brightness 0..100)', () => {
    assert.equal(osd.osdFullSegmentCount(50, 100), 8);
    assert.equal(osd.osdFullSegmentCount(100, 100), 16);
    assert.equal(osd.osdLevelFraction(25, 100), 0.25);
});

check('over-max saturates, bad input reads as empty', () => {
    assert.deepEqual(osd.osdSegmentFills(1.5, 1), Array(16).fill(1));
    assert.deepEqual(osd.osdSegmentFills(-0.2, 1), Array(16).fill(0));
    assert.deepEqual(osd.osdSegmentFills(NaN, 1), Array(16).fill(0));
    assert.deepEqual(osd.osdSegmentFills(undefined, undefined), Array(16).fill(0));
    // Missing/invalid maxLevel falls back to 1.
    assert.equal(osd.osdLevelFraction(0.5, undefined), 0.5);
    assert.equal(osd.osdLevelFraction(0.5, 0), 0.5);
    assert.equal(osd.osdLevelFraction(0.5, NaN), 0.5);
});

check('muted empties the bar regardless of stored level', () => {
    assert.deepEqual(osd.osdSegmentFills(0.75, 1, true), Array(16).fill(0));
    assert.equal(osd.osdFullSegmentCount(1, 1, true), 0);
});

check('fills are monotonic and bounded across the range', () => {
    let prev = -1;
    for (let v = 0; v <= 100; v += 2) {
        const fills = osd.osdSegmentFills(v, 100);
        assert.equal(fills.length, 16);
        assert.ok(fills.every(f => f >= 0 && f <= 1));
        // Lit cells form a left-aligned prefix.
        const firstDark = fills.findIndex(f => f < 1);
        if (firstDark >= 0)
            assert.ok(fills.slice(firstDark + 1).every(f => f === 0));
        assert.ok(sum(fills) >= prev);
        prev = sum(fills);
    }
});

check('muted icon detection', () => {
    assert.equal(osd.osdIconIsMuted({ to_string: () => 'audio-volume-muted-symbolic' }), true);
    assert.equal(osd.osdIconIsMuted({ to_string: () => 'audio-volume-high-symbolic' }), false);
    assert.equal(osd.osdIconIsMuted({ get_names: () => ['audio-volume-muted'] }), true);
    assert.equal(osd.osdIconIsMuted({ to_string: () => 'display-brightness-symbolic' }), false);
    assert.equal(osd.osdIconIsMuted(null), false);
    assert.equal(osd.osdIconIsMuted(undefined), false);
});

console.log(`\n${passed} passed`);
