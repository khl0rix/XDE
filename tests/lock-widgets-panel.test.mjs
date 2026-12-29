// Unit tests for the pure round-3 logic: lock-screen morph
// (shell/src/compositor/lockScreenLogic.ts), Notification Center widgets
// (shell/src/ui/widgetLogic.ts) and menu-bar ordering
// (shell/src/ui/panelOrder.ts).
// Run: node tests/lock-widgets-panel.test.mjs
import { build } from '../shell/node_modules/esbuild/lib/main.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = mkdtempSync(join(tmpdir(), 'xde-r3-'));
async function load(rel, name) {
    const out = join(outDir, name);
    await build({
        entryPoints: [join(root, rel)],
        bundle: true,
        format: 'esm',
        outfile: out,
        logLevel: 'silent',
    });
    return import(pathToFileURL(out).href);
}
const lock = await load('shell/src/compositor/lockScreenLogic.ts', 'lock.mjs');
const widget = await load('shell/src/ui/widgetLogic.ts', 'widget.mjs');
const panel = await load('shell/src/ui/panelOrder.ts', 'panel.mjs');

let passed = 0;
function check(name, fn) {
    fn();
    passed++;
    console.log(`ok - ${name}`);
}

// --- Lock blur fade ---
check('blur fade endpoints', () => {
    assert.deepEqual(lock.lockBlurAt(0), { radius: 0, brightness: 1 });
    const end = lock.lockBlurAt(1);
    assert.equal(end.radius, lock.LOCK_BLUR_RADIUS);
    assert.ok(Math.abs(end.brightness - lock.LOCK_BLUR_BRIGHTNESS) < 1e-9);
    assert.deepEqual(lock.lockBlurAt(2), end); // clamped
    assert.deepEqual(lock.lockBlurAt(-1), { radius: 0, brightness: 1 });
});
check('blur fade is monotonic and ease-out', () => {
    let prev = -1;
    for (const t of [0, 0.25, 0.5, 0.75, 1]) {
        const { radius } = lock.lockBlurAt(t);
        assert.ok(radius > prev, `radius at ${t}`);
        prev = radius;
    }
    // Ease-out: more than half the blur arrives in the first half.
    assert.ok(lock.lockBlurAt(0.5).radius > lock.LOCK_BLUR_RADIUS / 2);
});
check('clock font size scales and clamps', () => {
    assert.equal(lock.lockClockFontSize(1080), 113);
    assert.equal(lock.lockClockFontSize(800), 84);
    assert.equal(lock.lockClockFontSize(600), 64); // floor
    assert.equal(lock.lockClockFontSize(2160), 128); // cap
    assert.equal(lock.lockClockFontSize(0), 96); // fallback
});

// --- Lock actor classification ---
check('classifies GNOME unlock-dialog actors', () => {
    assert.equal(lock.classifyLockActor(['unlock-dialog-clock']), 'clock');
    assert.equal(lock.classifyLockActor(['unlock-dialog-date']), 'date');
    assert.equal(lock.classifyLockActor(['login-dialog-prompt-entry', 'capslock-warning']), 'passwordEntry');
    assert.equal(lock.classifyLockActor(['user-icon']), 'avatar');
    assert.equal(lock.classifyLockActor(['user-widget-label']), 'userName');
    assert.equal(lock.classifyLockActor(['unlock-dialog-notifications-container']), 'notifications');
    assert.equal(lock.classifyLockActor(['login-dialog-button', 'cancel-button']), 'cancelButton');
    assert.equal(lock.classifyLockActor(['login-dialog-button', 'default-button']), 'loginButton');
    assert.equal(lock.classifyLockActor(['login-dialog-user-list-item']), 'authPrompt');
    assert.equal(lock.classifyLockActor(['something-else']), null);
    assert.equal(lock.classifyLockActor([]), null);
});
check('power actions: sleep instant, restart/shutdown confirm', () => {
    assert.deepEqual(lock.LOCK_POWER_ACTIONS.map(a => a.id), ['sleep', 'restart', 'shutdown']);
    assert.equal(lock.LOCK_POWER_ACTIONS[0].needsConfirm, false);
    assert.ok(lock.LOCK_POWER_ACTIONS.slice(1).every(a => a.needsConfirm));
});
check('power row centred at bottom', () => {
    assert.deepEqual(lock.lockPowerRowPosition(1920, 1080, 300, 76),
        { x: 810, y: 1080 - 76 - lock.LOCK_POWER_ROW_BOTTOM });
    assert.deepEqual(lock.lockPowerRowPosition(200, 100, 300, 76), { x: 0, y: 0 });
});

// --- Widget calendar ---
check('month grid: Dec 2026, Monday-first, today marked', () => {
    // 2026-12-01 is a Tuesday; 2026-12-28 is a Monday.
    const cells = widget.monthGrid(2026, 12, { year: 2026, month: 12, day: 28 });
    assert.equal(cells.length, 42);
    assert.deepEqual(cells[0], { day: 30, inMonth: false, isToday: false }); // Nov 30 (Mon)
    assert.deepEqual(cells[1], { day: 1, inMonth: true, isToday: false });
    const today = cells.find(c => c.isToday);
    assert.equal(today.day, 28);
    assert.equal(cells.indexOf(today) % 7, 0); // Monday column
    assert.equal(cells.filter(c => c.inMonth).length, 31);
    assert.deepEqual(cells[41], { day: 10, inMonth: false, isToday: false }); // Jan 10
});
check('month grid: Feb 2027 (28 days, starts Monday)', () => {
    const cells = widget.monthGrid(2027, 2, { year: 2027, month: 3, day: 1 });
    assert.deepEqual(cells[0], { day: 1, inMonth: true, isToday: false });
    assert.equal(cells.filter(c => c.inMonth).length, 28);
    assert.equal(cells.some(c => c.isToday), false);
});
check('weekdayMon0 anchors', () => {
    assert.equal(widget.weekdayMon0(2026, 12, 28), 0); // Monday
    assert.equal(widget.weekdayMon0(2026, 12, 27), 6); // Sunday
    assert.equal(widget.weekdayMon0(2027, 1, 1), 4); // Friday
});

// --- Widget text ---
check('clock text 24h/12h', () => {
    assert.equal(widget.clockText(9, 41, true), '9:41');
    assert.equal(widget.clockText(23, 5, true), '23:05');
    assert.equal(widget.clockText(0, 0, false), '12:00');
    assert.equal(widget.clockText(13, 7, false), '1:07');
    assert.equal(widget.dateLine('Monday', 'December', 28), 'Monday, December 28');
});
check('battery widget text', () => {
    assert.deepEqual(
        widget.batteryWidgetText({ pct: 82, charging: true, fullyCharged: false, seconds: 4800, present: true, profileLabel: 'Balanced', uptimeSeconds: 0 }),
        { big: '82%', sub: 'Charging · 1h 20m to full · Balanced' });
    assert.deepEqual(
        widget.batteryWidgetText({ pct: 41, charging: false, fullyCharged: false, seconds: 9000, present: true, profileLabel: 'Low Power', uptimeSeconds: 0 }),
        { big: '41%', sub: '2h 30m remaining · Low Power' });
    assert.deepEqual(
        widget.batteryWidgetText({ pct: 100, charging: false, fullyCharged: true, seconds: 0, present: true, profileLabel: 'Balanced', uptimeSeconds: 0 }),
        { big: '100%', sub: 'Fully Charged · Balanced' });
    assert.deepEqual(
        widget.batteryWidgetText({ pct: 100, charging: false, fullyCharged: true, seconds: 0, present: false, profileLabel: 'Performance', uptimeSeconds: 90000 }),
        { big: '1d 1h', sub: 'Uptime · AC Power · Performance' });
});
check('weather widget text + placeholder', () => {
    assert.deepEqual(
        widget.weatherWidgetText({ locationName: 'Perth', tempC: 31.4, condition: 'Sunny', highC: 34, lowC: 19 }),
        { big: '31°', sub: 'Sunny · H:34°  L:19°', location: 'Perth' });
    assert.deepEqual(widget.weatherWidgetText(null),
        { big: '--°', sub: 'Weather unavailable', location: 'Set a location in Weather' });
    assert.equal(
        widget.weatherWidgetText({ locationName: 'Perth', tempC: null, condition: '', highC: null, lowC: null }).location,
        'Perth');
});
check('uptime/duration text', () => {
    assert.equal(widget.uptimeText(42 * 60), '42m');
    assert.equal(widget.uptimeText(5 * 3600 + 12 * 60), '5h 12m');
    assert.equal(widget.durationText(0), '');
    assert.equal(widget.durationText(3600), '1h');
});

// --- Panel order ---
check('macOS right-side order', () => {
    const shuffled = ['dateMenu', 'xde-spotlight', 'xde-battery-popover', 'keyboard',
        'xde-control-center-btn', 'xde-wifi-popover', 'xde-sni-telegram', 'quickSettings'];
    assert.deepEqual(panel.sortPanelRoles(shuffled), [
        'quickSettings', 'xde-sni-telegram', 'keyboard', 'xde-wifi-popover',
        'xde-battery-popover', 'xde-spotlight', 'xde-control-center-btn', 'dateMenu',
    ]);
});
check('unknown roles keep relative order in third-party group', () => {
    assert.deepEqual(
        panel.sortPanelRoles(['dateMenu', 'tray-b', 'tray-a', 'xde-wifi-popover']),
        ['tray-b', 'tray-a', 'xde-wifi-popover', 'dateMenu']);
    assert.equal(panel.panelRoleRank(''), panel.PANEL_UNKNOWN_RANK);
    assert.equal(panel.panelRoleRank(null), panel.PANEL_UNKNOWN_RANK);
    assert.ok(panel.panelRoleRank('xde-bluetooth') < panel.panelRoleRank('xde-wifi-popover'));
    assert.ok(panel.panelRoleRank('dateMenu') > panel.panelRoleRank('xde-control-center-btn'));
});

console.log(`\n${passed} tests passed`);
