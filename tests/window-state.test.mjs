// Unit tests for the pure macOS window-layout logic
// (shell/src/compositor/windowState.ts). Run: node tests/window-state.test.mjs
// Bundles the TS module with the shell's esbuild, no GNOME runtime needed.
import { build } from '../shell/node_modules/esbuild/lib/main.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(mkdtempSync(join(tmpdir(), 'xde-ws-')), 'windowState.mjs');
await build({
    entryPoints: [join(root, 'shell/src/compositor/windowState.ts')],
    bundle: true,
    format: 'esm',
    outfile: out,
    logLevel: 'silent',
});
const ws = await import(pathToFileURL(out).href);

let passed = 0;
function check(name, fn) {
    fn();
    passed++;
    console.log(`ok - ${name}`);
}

// Work area of a 1920x1080 monitor with 28px menu bar and ~84px Dock zone.
const wa = { x: 0, y: 28, width: 1920, height: 968 };
const mon = { x: 0, y: 0, width: 1920, height: 1080 };

check('fill occupies the whole work area, no margin', () => {
    assert.deepEqual(ws.zoneRect(wa, 'fill', 6), wa);
});

check('halves use margins and meet in the middle', () => {
    const l = ws.zoneRect(wa, 'left', 6);
    const r = ws.zoneRect(wa, 'right', 6);
    assert.equal(l.x, 6);
    assert.equal(l.y, 34);
    assert.equal(r.x + r.width, 1920 - 6);
    assert.equal(r.x - (l.x + l.width), 6);
    assert.equal(l.height, 968 - 12);
});

check('quarters tile without overlap', () => {
    const tl = ws.zoneRect(wa, 'top-left', 6);
    const br = ws.zoneRect(wa, 'bottom-right', 6);
    assert.equal(tl.x + tl.width + 6 + br.width, 1920 - 6 - 6 + 6);
    assert.equal(br.y + br.height, 28 + 968 - 6);
});

check('margins off = edge to edge', () => {
    const l = ws.zoneRect(wa, 'left', 0);
    const r = ws.zoneRect(wa, 'right', 0);
    assert.deepEqual(l, { x: 0, y: 28, width: 960, height: 968 });
    assert.equal(r.x, 960);
});

check('center keeps size and centres', () => {
    const c = ws.zoneRect(wa, 'center', 6, { x: 10, y: 10, width: 800, height: 600 });
    assert.deepEqual(c, { x: 560, y: 212, width: 800, height: 600 });
});

check('drag zones: edges, corners, top=fill, middle=null', () => {
    assert.equal(ws.detectDragZone(2, 540, mon, 28), 'left');
    assert.equal(ws.detectDragZone(1918, 540, mon, 28), 'right');
    assert.equal(ws.detectDragZone(2, 60, mon, 28), 'top-left');
    assert.equal(ws.detectDragZone(1918, 1040, mon, 28), 'bottom-right');
    assert.equal(ws.detectDragZone(960, 2, mon, 28), 'fill');
    assert.equal(ws.detectDragZone(960, 540, mon, 28), null);
    // Under the menu bar but not at the very top: no fill.
    assert.equal(ws.detectDragZone(960, 30, mon, 28), null);
});

check('option-drag zones trigger from outer thirds', () => {
    assert.equal(ws.detectOptionDragZone(300, 540, mon), 'left');
    assert.equal(ws.detectOptionDragZone(1700, 540, mon), 'right');
    assert.equal(ws.detectOptionDragZone(300, 80, mon), 'top-left');
    assert.equal(ws.detectOptionDragZone(960, 80, mon), 'fill');
    assert.equal(ws.detectOptionDragZone(960, 540, mon), null);
});

check('traffic-light hit testing matches theme geometry', () => {
    const frame = { x: 100, y: 100, width: 900, height: 600 };
    assert.equal(ws.trafficLightHit(frame, 123, 120, 'left'), 'close');
    assert.equal(ws.trafficLightHit(frame, 146, 120, 'left'), 'minimize');
    assert.equal(ws.trafficLightHit(frame, 169, 120, 'left'), 'zoom');
    assert.equal(ws.trafficLightHit(frame, 400, 120, 'left'), null);
    assert.equal(ws.trafficLightHit(frame, 169, 300, 'left'), null);
    // Right-side layout mirrors.
    assert.equal(ws.trafficLightHit(frame, 100 + 900 - 23, 120, 'right'), 'close');
    assert.equal(ws.trafficLightHit(frame, 100 + 900 - 69, 120, 'right'), 'zoom');
});

check('green-light semantics (macOS 15+)', () => {
    const base = { isFullscreen: false, mode: 'normal', configuredAction: 'fullscreen' };
    assert.equal(ws.greenLightAction({ ...base, optionHeld: false }), 'enter-fullscreen');
    assert.equal(ws.greenLightAction({ ...base, optionHeld: true }), 'fill-toggle');
    assert.equal(
        ws.greenLightAction({ ...base, optionHeld: false, isFullscreen: true }),
        'exit-fullscreen');
    assert.equal(
        ws.greenLightAction({ ...base, optionHeld: false, configuredAction: 'zoom' }),
        'zoom-toggle');
});

check('layout memory: exact restore through tile->fill chain', () => {
    const mem = new ws.LayoutMemory();
    const win = {};
    const normal = { x: 200, y: 150, width: 900, height: 600 };
    mem.enterArranged(win, 'tiled', 'left', normal);
    mem.enterArranged(win, 'filled', 'fill', { x: 6, y: 34, width: 951, height: 956 });
    assert.deepEqual(mem.restoreNormal(win), normal);
    assert.equal(mem.get(win).mode, 'normal');
});

check('layout memory: fullscreen returns to filled, not normal', () => {
    const mem = new ws.LayoutMemory();
    const win = {};
    const normal = { x: 200, y: 150, width: 900, height: 600 };
    mem.enterArranged(win, 'filled', 'fill', normal);
    mem.enterFullscreen(win, wa, true);
    const back = mem.exitFullscreen(win);
    assert.equal(back.mode, 'filled');
    assert.deepEqual(mem.get(win).normalRect, normal);
});

check('layout memory: fullscreen from normal restores exact frame', () => {
    const mem = new ws.LayoutMemory();
    const win = {};
    const normal = { x: 200, y: 150, width: 900, height: 600 };
    mem.enterFullscreen(win, normal, true);
    const back = mem.exitFullscreen(win);
    assert.equal(back.mode, 'normal');
    assert.deepEqual(back.rect, normal);
    assert.equal(mem.get(win).normalRect, null);
});

check('drag-restore keeps grab ratio and clamps to work area', () => {
    const r = ws.dragRestoreRect(
        { width: 900, height: 600 }, { x: 960, y: 40 }, 0.5, 20, wa);
    assert.deepEqual(r, { x: 510, y: 28, width: 900, height: 600 });
    const edge = ws.dragRestoreRect(
        { width: 900, height: 600 }, { x: 1910, y: 40 }, 0.95, 20, wa);
    assert.ok(edge.x + edge.width <= wa.x + wa.width);
});

check('shortcut mapping', () => {
    const chord = (key, mods = {}) => ws.shortcutAction({
        key, ctrl: false, alt: false, superKey: false, shift: false, ...mods,
    });
    assert.deepEqual(chord('f', { ctrl: true, superKey: true }), { kind: 'fullscreen-toggle' });
    assert.deepEqual(chord('left', { ctrl: true, alt: true }), { kind: 'tile', zone: 'left' });
    assert.deepEqual(chord('up', { ctrl: true, alt: true }), { kind: 'tile', zone: 'top' });
    assert.deepEqual(chord('f', { ctrl: true, alt: true }), { kind: 'fill' });
    assert.deepEqual(chord('c', { ctrl: true, alt: true }), { kind: 'center' });
    assert.deepEqual(chord('r', { ctrl: true, alt: true }), { kind: 'restore' });
    assert.deepEqual(chord('left', { ctrl: true, alt: true, shift: true }),
        { kind: 'arrange', arrange: 'left-right' });
    assert.deepEqual(chord('left', { superKey: true }), { kind: 'tile', zone: 'left' });
    assert.deepEqual(chord('up', { superKey: true }), { kind: 'fill' });
    assert.deepEqual(chord('escape'), { kind: 'escape-fullscreen' });
    assert.equal(chord('left', { ctrl: true }), null);
    assert.equal(chord('f', {}), null);
});

console.log(`\n${passed} checks passed`);
