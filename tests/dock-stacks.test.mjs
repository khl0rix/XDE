// Unit tests for the pure Dock Stacks logic (shell/src/ui/dockStacks.ts).
// Run: node tests/dock-stacks.test.mjs
// Bundles the TS module with the shell's esbuild, no GNOME runtime needed.
import { build } from '../shell/node_modules/esbuild/lib/main.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(mkdtempSync(join(tmpdir(), 'xde-stacks-')), 'dockStacks.mjs');
await build({
    entryPoints: [join(root, 'shell/src/ui/dockStacks.ts')],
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

const f = (name, extra = {}) => ({
    name, displayName: name, isDir: false, mtime: 0, ctime: 0, size: 0, kind: '', ...extra,
});
const files = [
    f('b.png', { mtime: 100, ctime: 300, kind: 'image/png' }),
    f('a.txt', { mtime: 400, ctime: 100, kind: 'text/plain' }),
    f('c.zip', { mtime: 200, ctime: 200, kind: 'application/zip' }),
    f('Folder', { isDir: true, mtime: 500, ctime: 50, kind: 'inode/directory' }),
];
const names = list => list.map(x => x.name);

check('date-added sorts newest creation first, mtime fallback', () => {
    assert.deepEqual(names(st.sortStackFiles(files, 'date-added')),
        ['b.png', 'c.zip', 'a.txt', 'Folder']);
    const noCtime = [f('x', { mtime: 10 }), f('y', { mtime: 20 })];
    assert.deepEqual(names(st.sortStackFiles(noCtime, 'date-added')), ['y', 'x']);
});

check('date-modified / date-created are newest-first', () => {
    assert.deepEqual(names(st.sortStackFiles(files, 'date-modified')),
        ['Folder', 'a.txt', 'c.zip', 'b.png']);
    assert.deepEqual(names(st.sortStackFiles(files, 'date-created')),
        ['b.png', 'c.zip', 'a.txt', 'Folder']);
});

check('name sort is ascending and numeric-aware', () => {
    const list = [f('file10'), f('file2'), f('File1')];
    assert.deepEqual(names(st.sortStackFiles(list, 'name')), ['File1', 'file2', 'file10']);
});

check('kind sort groups folders first, then kind, then name', () => {
    assert.deepEqual(names(st.sortStackFiles(files, 'kind')),
        ['Folder', 'c.zip', 'b.png', 'a.txt']);
});

check('sort does not mutate the input and ties break by name', () => {
    const list = [f('z', { mtime: 5 }), f('a', { mtime: 5 })];
    assert.deepEqual(names(st.sortStackFiles(list, 'date-modified')), ['a', 'z']);
    assert.deepEqual(names(list), ['z', 'a']);
});

check('preview files are the front of the sorted stack', () => {
    assert.deepEqual(names(st.stackPreviewFiles(files, 'date-added')),
        ['b.png', 'c.zip', 'a.txt']);
    assert.deepEqual(st.stackPreviewFiles([], 'name'), []);
});

check('automatic view: fan when few, grid when many or empty', () => {
    assert.equal(st.resolveStackView('automatic', 1), 'fan');
    assert.equal(st.resolveStackView('automatic', 10), 'fan');
    assert.equal(st.resolveStackView('automatic', 11), 'grid');
    assert.equal(st.resolveStackView('automatic', 0), 'grid');
    assert.equal(st.resolveStackView('fan', 99), 'fan');
    assert.equal(st.resolveStackView('list', 3), 'list');
});

check('fan rises monotonically, drifts left and rotates', () => {
    const fan = st.fanLayout(6, 1000, 900);
    assert.equal(fan.length, 6);
    for (let i = 1; i < fan.length; i++) {
        assert.ok(fan[i].y < fan[i - 1].y, 'each item higher');
        assert.ok(fan[i].x <= fan[i - 1].x, 'each item no further right');
        assert.ok(fan[i].rotation <= fan[i - 1].rotation, 'rotation grows');
    }
    assert.equal(fan[0].y, 900 - 64);
    assert.ok(Math.abs(fan[5].rotation + 34) < 0.001);
    assert.ok(fan[5].x < 1000 - 96);
});

check('fan caps at ten items and squeezes into maxRise', () => {
    assert.equal(st.fanLayout(25, 0, 0).length, 10);
    const squeezed = st.fanLayout(10, 500, 800, { maxRise: 400 });
    assert.ok(squeezed[9].y >= 800 - 400 - 1);
    assert.deepEqual(st.fanLayout(0, 0, 0), []);
    const single = st.fanLayout(1, 500, 800);
    assert.equal(single[0].rotation, 0);
});

check('grid layout tiles row-major with padding', () => {
    const g = st.gridLayout(9);
    assert.equal(g.cols, 4);
    assert.equal(g.rows, 3);
    assert.equal(g.width, 14 * 2 + 4 * 88 + 3 * 6);
    assert.deepEqual(g.positions[0], { x: 14, y: 14 });
    assert.deepEqual(g.positions[5], { x: 14 + 94, y: 14 + 106 });
    assert.equal(st.gridLayout(0).rows, 1);
});

check('date label: today shows time, older shows date', () => {
    const now = Math.floor(new Date(2026, 11, 28, 15, 0).getTime() / 1000);
    const today = Math.floor(new Date(2026, 11, 28, 9, 30).getTime() / 1000);
    assert.ok(st.stackDateLabel(today, now).includes('9'));
    const older = Math.floor(new Date(2026, 0, 5, 9, 30).getTime() / 1000);
    assert.ok(!st.stackDateLabel(older, now).includes(':'));
    assert.equal(st.stackDateLabel(0, now), '');
});

console.log(`\n${passed} dock-stacks tests passed`);
