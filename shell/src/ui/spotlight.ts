import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';
import { ConfigManager, MaterialTier, spawnManagedGtkApp } from '../core/config.js';
import { getAnimationSoftness } from '../core/animationPolicy.js';
import { createSpotlightEffect } from '../core/native.js';
import { springParamsFor, springSettleMs, springValue } from '../core/springTable.js';
import { PowerProfilesClient } from '../core/powerProfiles.js';
import { GlassManager } from '../compositor/glassManager.js';
import { cancelActorMotion, runSpringTimeline } from '../compositor/motion.js';
import { getVisibleInstalledApps } from './launcher.js';

type SpotlightMode = 'all' | 'apps' | 'files' | 'actions' | 'clipboard';

interface SearchResult {
    title: string;
    subtitle: string;
    iconName?: string;
    iconWidget?: any;
    activate: () => void;
}

/**
 * Safe arithmetic evaluator for Spotlight's calculator row — a small
 * recursive-descent parser, never eval(). Supports + - * / % ^ (right
 * associative), parentheses, implicit multiplication (2pi, 2(3+1)), postfix
 * factorial, constants pi/e/tau and common functions. Returns null for
 * anything that is not a well-formed expression with at least one operator
 * or function, so plain numbers and ordinary search text never hijack the
 * results list.
 */
const CALC_FUNCTIONS: Record<string, (...args: number[]) => number> = {
    sqrt: Math.sqrt,
    abs: Math.abs,
    round: Math.round,
    floor: Math.floor,
    ceil: Math.ceil,
    sin: Math.sin,
    cos: Math.cos,
    tan: Math.tan,
    asin: Math.asin,
    acos: Math.acos,
    atan: Math.atan,
    ln: Math.log,
    log: Math.log10,
    log10: Math.log10,
    log2: Math.log2,
    exp: Math.exp,
    min: Math.min,
    max: Math.max,
    pow: Math.pow,
    hypot: Math.hypot,
};
const CALC_CONSTANTS: Record<string, number> = {
    pi: Math.PI,
    e: Math.E,
    tau: Math.PI * 2,
};

export function evaluateCalcExpression(rawInput: string): number | null {
    const input = rawInput.trim().replace(/=$/, '').trim()
        .replace(/×/g, '*').replace(/÷/g, '/').replace(/−/g, '-')
        .replace(/(\d),(?=\d{3}(\D|$))/g, '$1'); // thousands separators, not arg commas
    if (!input || input.length > 120)
        return null;
    // Must look like maths, not a search term: an operator, parenthesis,
    // factorial, or a known function/constant next to something else.
    if (!/[+\-*/%^()!]/.test(input) &&
        !Object.keys(CALC_FUNCTIONS).some(f => input.toLowerCase().includes(f)) &&
        !/\d\s*(pi|tau)\b/i.test(input))
        return null;
    if (/[^0-9a-zA-Z.+\-*/%^(),!\s]/.test(input))
        return null;

    type Tok = { kind: 'num'; value: number } | { kind: 'ident'; value: string } | { kind: 'op'; value: string };
    const toks: Tok[] = [];
    let i = 0;
    while (i < input.length) {
        const c = input[i];
        if (/\s/.test(c)) { i++; continue; }
        if (/[0-9.]/.test(c)) {
            const m = /^[0-9]*\.?[0-9]+(?:[eE][+-]?[0-9]+)?/.exec(input.slice(i));
            if (!m) return null;
            toks.push({ kind: 'num', value: Number(m[0]) });
            i += m[0].length;
            continue;
        }
        if (/[a-zA-Z]/.test(c)) {
            const m = /^[a-zA-Z][a-zA-Z0-9]*/.exec(input.slice(i))!;
            toks.push({ kind: 'ident', value: m[0].toLowerCase() });
            i += m[0].length;
            continue;
        }
        if ('+-*/%^(),!'.includes(c)) {
            toks.push({ kind: 'op', value: c });
            i++;
            continue;
        }
        return null;
    }
    if (!toks.length)
        return null;

    let pos = 0;
    const peek = (): Tok | undefined => toks[pos];
    const isOp = (v: string): boolean => {
        const t = peek();
        return t?.kind === 'op' && t.value === v;
    };
    const eatOp = (v: string): boolean => {
        if (!isOp(v)) return false;
        pos++;
        return true;
    };

    const parseExpr = (): number => {
        let v = parseTerm();
        for (;;) {
            if (eatOp('+')) v += parseTerm();
            else if (eatOp('-')) v -= parseTerm();
            else return v;
        }
    };
    const parseTerm = (): number => {
        let v = parseUnary();
        for (;;) {
            if (eatOp('*')) v *= parseUnary();
            else if (eatOp('/')) v /= parseUnary();
            else if (eatOp('%')) v %= parseUnary();
            else if (isOp('(') || peek()?.kind === 'ident') v *= parseUnary(); // implicit multiplication
            else return v;
        }
    };
    const parseUnary = (): number => {
        if (eatOp('-')) return -parseUnary();
        if (eatOp('+')) return parseUnary();
        return parsePower();
    };
    const parsePower = (): number => {
        const base = parsePostfix();
        if (eatOp('^'))
            return Math.pow(base, parseUnary()); // right-associative, allows 2^-3
        return base;
    };
    const parsePostfix = (): number => {
        let v = parsePrimary();
        while (eatOp('!')) {
            if (!Number.isInteger(v) || v < 0 || v > 170)
                throw new Error('factorial domain');
            let r = 1;
            for (let k = 2; k <= v; k++) r *= k;
            v = r;
        }
        return v;
    };
    const parsePrimary = (): number => {
        const t = peek();
        if (!t)
            throw new Error('unexpected end');
        if (t.kind === 'num') {
            pos++;
            return t.value;
        }
        if (t.kind === 'ident') {
            pos++;
            if (eatOp('(')) {
                const fn = CALC_FUNCTIONS[t.value];
                if (!fn)
                    throw new Error(`unknown function ${t.value}`);
                const args: number[] = [parseExpr()];
                while (eatOp(','))
                    args.push(parseExpr());
                if (!eatOp(')'))
                    throw new Error('missing )');
                return fn(...args);
            }
            const c = CALC_CONSTANTS[t.value];
            if (c === undefined)
                throw new Error(`unknown name ${t.value}`);
            return c;
        }
        if (eatOp('(')) {
            const v = parseExpr();
            if (!eatOp(')'))
                throw new Error('missing )');
            return v;
        }
        throw new Error('unexpected token');
    };

    try {
        const value = parseExpr();
        if (pos !== toks.length || !Number.isFinite(value))
            return null;
        return value;
    } catch {
        return null;
    }
}

export function formatCalcResult(value: number): string {
    if (Number.isInteger(value) && Math.abs(value) < 1e15)
        return String(value);
    // 12 significant digits, trailing noise trimmed (0.1+0.2 -> 0.3).
    return String(parseFloat(value.toPrecision(12)));
}

const STAGE_W = 776;
const STAGE_H = 74;
const PILL_W = 496;
const PILL_H = 56;
const BUBBLE_R = 26;
const BUBBLE_GAP = 10;

/**
 * macOS 27 Floating Spotlight Search Pill + 4 Liquid-Detaching Circular Action Bubbles
 * (`Apps`, `Files`, `Actions`, `Clipboard`).
 *
 * Driven by our single-draw-call WGSL metaball shader (`Xde.SpotlightEffect`) and the
 * `SpotlightFan` spring (core/springTable.ts) — faithfully reproducing `60fps_spotlight_fan.jpg` where
 * the search pill shifts left as 4 crystal bubbles stretch and detach from its right cap!
 *
 * Keybinding: `<Alt>space` (keeps `<Super>space` completely untouched for Rime IME!).
 */
export class XdeSpotlight {
    private _config: ConfigManager;
    private _glass: GlassManager;
    private _power: PowerProfilesClient;
    private _openAppsGrid: () => void;
    private _onBeforeOpen?: () => void;

    private _overlay: any = null;
    private _barGroup: any = null;
    private _spotEffect: any = null;
    private _pillUi: any = null;
    private _entry: any = null;
    private _bubbleBtns: any[] = [];
    private _resultsCard: any = null;
    private _resultsBox: any = null;

    private _grab: any = null;
    private _isOpen = false;
    private _mode: SpotlightMode = 'all';
    private _results: SearchResult[] = [];
    private _resultRows: any[] = [];
    private _selectedIdx = 0;
    private _clipboardHistory: string[] = [];
    private _lastClipText = '';
    private _clipSigId = 0;
    private _keybindingRegistered = false;
    private _unsubConfig: () => void;

    constructor(
        config: ConfigManager,
        glass: GlassManager,
        power: PowerProfilesClient,
        openAppsGrid: () => void,
        onBeforeOpen?: () => void,
    ) {
        this._config = config;
        this._glass = glass;
        this._power = power;
        this._openAppsGrid = openAppsGrid;
        this._onBeforeOpen = onBeforeOpen;

        this._build();
        this._watchClipboard();
        this._registerKeybinding();
        this._unsubConfig = config.onChange(() => {
            if (this._isOpen) this._updateShaderState(1.0, 1.0);
        });
    }

    private _registerKeybinding(): void {
        const settings = this._config.rawSettings;
        if (!settings || !Main.wm?.addKeybinding)
            return;
        try {
            Main.wm.addKeybinding(
                'spotlight-shortcut',
                settings,
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
                () => this.toggle(),
            );
            this._keybindingRegistered = true;
        } catch (e) {
            console.warn(`[XDE] Could not bind Spotlight shortcut: ${e}`);
        }
    }

    private _watchClipboard(): void {
        try {
            const sel = global.display?.get_selection?.();
            if (sel) {
                this._clipSigId = sel.connect('owner-changed', (_s: any, type: number) => {
                    if (type === Meta.SelectionType.SELECTION_CLIPBOARD)
                        this._captureClipboardAsync();
                });
            }
        } catch { /* ignore */ }
    }

    private _captureClipboardAsync(): void {
        try {
            St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD, (_cb: any, text: string | null) => {
                const clean = (text || '').trim();
                if (!clean || clean === this._lastClipText || clean.length > 4000)
                    return;
                this._lastClipText = clean;
                this._clipboardHistory = [
                    clean,
                    ...this._clipboardHistory.filter(t => t !== clean),
                ].slice(0, 15);
            });
        } catch { /* ignore */ }
    }

    private _build(): void {
        this._overlay = new St.Widget({
            name: 'xde-spotlight-scrim',
            reactive: true,
            visible: false,
        });
        this._overlay.connect('button-press-event', (_a: any, ev: any) => {
            const [ex, ey] = ev.get_coords();
            const inActor = (a: any) => {
                if (!a?.visible) return false;
                const [x, y] = a.get_transformed_position();
                const [w, h] = a.get_transformed_size();
                return ex >= x && ex <= x + w && ey >= y && ey <= y + h;
            };
            if (!inActor(this._barGroup) && !inActor(this._resultsCard)) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Fixed-bounds bar container for pill + 4 right-side liquid bubbles
        this._barGroup = new St.Widget({
            name: 'xde-spotlight-bar-group',
            reactive: true,
            width: STAGE_W,
            height: STAGE_H,
        });

        // Native single-draw-call WGSL metaball shader attached directly to `_barGroup`
        // (uses hardware Cogl blit, zero Clutter.Clone, paints foreground pill + bubbles cleanly on top!)
        this._spotEffect = createSpotlightEffect(this._glass.scaleFactor());
        if (this._spotEffect) {
            this._barGroup.add_effect_with_name('xde-spotlight-liquid', this._spotEffect);
        }

        // Foreground search input pill
        this._pillUi = new St.BoxLayout({
            style_class: this._spotEffect ? 'xde-spotlight-pill native' : 'xde-spotlight-pill',
            width: PILL_W,
            height: PILL_H,
            y: Math.round((STAGE_H - PILL_H) / 2),
            reactive: true,
        });
        this._pillUi.add_child(new St.Icon({
            icon_name: 'edit-find-symbolic',
            style_class: 'xde-spotlight-search-icon',
            icon_size: 20,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._entry = new St.Entry({
            style_class: 'xde-spotlight-entry',
            hint_text: 'Spotlight Search',
            can_focus: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._entry.clutter_text.connect('text-changed', () => this._refreshResults());
        this._entry.clutter_text.connect('activate', () => this._activateSelected());
        this._entry.clutter_text.connect('key-press-event', (_t: any, ev: any) => this._onKeyPress(ev));
        this._pillUi.add_child(this._entry);
        this._barGroup.add_child(this._pillUi);

        // 4 circular action bubble foreground buttons (Apps, Files, Actions, Clipboard)
        const modes: Array<{ mode: SpotlightMode; icon: string; tip: string }> = [
            { mode: 'apps', icon: 'view-app-grid-symbolic', tip: 'Apps' },
            { mode: 'files', icon: 'folder-symbolic', tip: 'Files' },
            { mode: 'actions', icon: 'system-run-symbolic', tip: 'Actions' },
            { mode: 'clipboard', icon: 'edit-paste-symbolic', tip: 'Clipboard' },
        ];

        for (let i = 0; i < modes.length; i++) {
            const spec = modes[i];
            const btn = new St.Button({
                style_class: this._spotEffect ? 'xde-spotlight-bubble native' : 'xde-spotlight-bubble',
                accessible_name: spec.tip,
                reactive: true,
                width: BUBBLE_R * 2,
                height: BUBBLE_R * 2,
                y: Math.round((STAGE_H - BUBBLE_R * 2) / 2),
            });
            btn.set_child(new St.Icon({
                icon_name: spec.icon,
                icon_size: 19,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            btn.connect('clicked', () => {
                if (spec.mode === 'apps' && this._mode === 'apps' && !this._entry.text.trim()) {
                    this.close();
                    this._openAppsGrid();
                    return;
                }
                this._setMode(this._mode === spec.mode ? 'all' : spec.mode);
            });
            this._barGroup.add_child(btn);
            this._bubbleBtns.push(btn);
        }

        // Pointer reactive rim sweep across Spotlight pill + bubbles
        this._barGroup.connect('motion-event', (_a: any, ev: any) => {
            if (!this._spotEffect) return Clutter.EVENT_PROPAGATE;
            const [ex] = ev.get_coords();
            const [bx] = this._barGroup.get_transformed_position();
            this._spotEffect.set_pointer((ex - bx) * this._glass.scaleFactor(), 1.0);
            return Clutter.EVENT_PROPAGATE;
        });
        this._barGroup.connect('leave-event', () => {
            this._spotEffect?.set_pointer(0, 0.0);
            return Clutter.EVENT_PROPAGATE;
        });

        // Floating Carved-Center results card below the search bar
        this._resultsCard = new St.BoxLayout({
            vertical: true,
            style_class: 'xde-spotlight-results',
            width: PILL_W,
            visible: false,
            reactive: true,
        });
        this._resultsBox = new St.BoxLayout({ vertical: true, style_class: 'xde-spotlight-results-list' });
        this._resultsCard.add_child(this._resultsBox);

        this._overlay.add_child(this._barGroup);
        this._overlay.add_child(this._resultsCard);
        Main.uiGroup.add_child(this._overlay);

        this._glass.attach(this._resultsCard, {
            tier: MaterialTier.FrostedLiquidGlass,
            cornerRadius: 14,
            interactivePointer: true,
        });
    }

    private _modeIndex(): number {
        return ['apps', 'files', 'actions', 'clipboard'].indexOf(this._mode);
    }

    private _setMode(mode: SpotlightMode): void {
        this._mode = mode;
        const idx = this._modeIndex();
        for (let i = 0; i < this._bubbleBtns.length; i++) {
            if (i === idx) this._bubbleBtns[i].add_style_class_name('active');
            else this._bubbleBtns[i].remove_style_class_name('active');
        }
        const hints: Record<SpotlightMode, string> = {
            all: 'Spotlight Search',
            apps: 'Search Applications…',
            files: 'Search Files…',
            actions: 'Search System Actions…',
            clipboard: 'Clipboard History…',
        };
        this._entry.hint_text = hints[mode];
        this._updateShaderState(1.0, 1.0);
        this._refreshResults();
        this._entry.grab_key_focus();
    }

    private _updateShaderState(blurMix: number, opacity: number): void {
        this._spotEffect?.set_tint_amount?.(this._glass.effectiveTint());
        this._spotEffect?.set_state(
            blurMix,
            opacity,
            this._modeIndex(),
            this._config.current.glassClarityMode,
        );
    }

    private _applyLiquidFanFrame(elapsedMs: number): void {
        const scale = this._glass.scaleFactor();
        const cy = STAGE_H * 0.5;
        const pillCenterStart = STAGE_W * 0.5;
        const pillCenterEnd = PILL_W * 0.5 + 8;

        // Resolve the pill before releasing the staggered shortcut bubbles.
        const pPop = Math.min(1, elapsedMs / 86);
        const popEase = 1 - Math.pow(1 - pPop, 3);

        // Stage 2 (50..260ms): pill shifts left while 4 bubbles peel out from right cap!
        const tFan = Math.max(0, elapsedMs - 50);
        const fanParams = springParamsFor('SpotlightFan', getAnimationSoftness());
        const sPill = springValue(fanParams, tFan);
        const pillCx = pillCenterStart + (pillCenterEnd - pillCenterStart) * sPill;
        const pillRightEdge = pillCx + PILL_W * 0.5;

        this._pillUi.x = Math.round(pillCx - PILL_W * 0.5);
        this._pillUi.opacity = Math.round(255 * popEase);

        const bubbleTargets = [0, 1, 2, 3].map(
            i => pillCenterEnd + PILL_W * 0.5 + 14 + BUBBLE_R + i * (BUBBLE_R * 2 + BUBBLE_GAP),
        );
        const bx: number[] = [];
        const br: number[] = [];

        for (let i = 0; i < 4; i++) {
            const stagger = i * 24;
            const ti = Math.max(0, tFan - stagger);
            const si = springValue(fanParams, ti);
            const startX = pillRightEdge - BUBBLE_R * 0.85;
            const curX = startX + (bubbleTargets[i] - startX) * si;
            const curR = BUBBLE_R * Math.max(0, Math.min(1.03, si * 1.15));
            bx.push(curX);
            br.push(curR);

            const btn = this._bubbleBtns[i];
            btn.x = Math.round(curX - BUBBLE_R);
            // Icons fade in gently during second half of bubble detachment (matching 60fps_spotlight_fan.jpg)
            btn.opacity = Math.round(255 * Math.max(0, Math.min(1, (si - 0.35) / 0.55)));
        }

        // Liquid glass meniscus neck peaks during detachment then snaps cleanly to 0!
        const neckEnv = tFan <= 0 ? 0 : Math.sin(Math.min(1, tFan / 170) * Math.PI);
        const metaballK = 22.0 * Math.max(0, neckEnv) * scale;

        if (this._spotEffect) {
            this._spotEffect.set_scale_factor(scale);
            this._spotEffect.set_layout(
                pillCx * scale, cy * scale,
                (PILL_W * 0.5 * (0.96 + 0.04 * popEase)) * scale,
                (PILL_H * 0.5 * (0.96 + 0.04 * popEase)) * scale,
                bx[0] * scale, br[0] * scale,
                bx[1] * scale, br[1] * scale,
                bx[2] * scale, br[2] * scale,
                bx[3] * scale, br[3] * scale,
                metaballK,
            );
            this._updateShaderState(Math.min(1, elapsedMs / 80), popEase);
        }
    }

    private _collectActions(q: string): SearchResult[] {
        const sys = SystemActions.getDefault();
        const all: SearchResult[] = [
            { title: 'Open Applications Grid', subtitle: 'Action · macOS 27 Apps Launcher', iconName: 'view-app-grid-symbolic', activate: () => this._openAppsGrid() },
            { title: 'Toggle Dark / Light Appearance', subtitle: 'Action · System Theme', iconName: 'weather-clear-night-symbolic', activate: () => {
                try {
                    const s = new Gio.Settings({ schema_id: 'org.gnome.desktop.interface' });
                    s.set_string('color-scheme', s.get_string('color-scheme') === 'prefer-dark' ? 'default' : 'prefer-dark');
                } catch { /* ignore */ }
            } },
            { title: 'Screenshot', subtitle: 'Action · Capture Screen or Window', iconName: 'applets-screenshooter-symbolic', activate: () => Main.screenshotUI?.open?.() },
            { title: 'Performance Power Mode', subtitle: 'Action · ROG Power Profile', iconName: 'power-profile-performance-symbolic', activate: () => this._power.setProfile('performance') },
            { title: 'Balanced Power Mode', subtitle: 'Action · ROG Power Profile', iconName: 'power-profile-balanced-symbolic', activate: () => this._power.setProfile('balanced') },
            { title: 'Power Saver Mode', subtitle: 'Action · ROG Power Profile', iconName: 'power-profile-power-saver-symbolic', activate: () => this._power.setProfile('power-saver') },
            { title: 'Liquid Glass: Clear', subtitle: 'Action · Ultra-Clear Tint', iconName: 'applications-graphics-symbolic', activate: () => this._config.setGlassTint(0.05) },
            { title: 'Liquid Glass: Balanced', subtitle: 'Action · macOS 27 Default Tint', iconName: 'applications-graphics-symbolic', activate: () => this._config.setGlassTint(0.35) },
            { title: 'Liquid Glass: Tinted', subtitle: 'Action · Fully Tinted Glass', iconName: 'applications-graphics-symbolic', activate: () => this._config.setGlassTint(0.75) },
            { title: 'System Settings', subtitle: 'Action · GNOME Control Center', iconName: 'preferences-system-symbolic', activate: () => spawnManagedGtkApp('gnome-control-center') },
            { title: 'Lock Screen', subtitle: 'Action · Security', iconName: 'system-lock-screen-symbolic', activate: () => Main.screenShield?.lock(true) },
            { title: 'Sleep', subtitle: 'Action · Suspend System', iconName: 'weather-clear-night-symbolic', activate: () => sys.activateSuspend() },
        ];
        if (!q) return all.slice(0, 7);
        return all.filter(a => a.title.toLowerCase().includes(q) || a.subtitle.toLowerCase().includes(q)).slice(0, 7);
    }

    private _collectFiles(q: string): SearchResult[] {
        const out: SearchResult[] = [];
        const home = GLib.get_home_dir();
        const dirs = ['Desktop', 'Documents', 'Downloads'].map(d => GLib.build_filenamev([home, d]));
        for (const dirPath of dirs) {
            try {
                const dir = Gio.File.new_for_path(dirPath);
                const en = dir.enumerate_children('standard::name,standard::type', Gio.FileQueryInfoFlags.NONE, null);
                let fi: any;
                while ((fi = en.next_file(null)) !== null) {
                    const name: string = fi.get_name();
                    if (name.startsWith('.')) continue;
                    if (q && !name.toLowerCase().includes(q)) continue;
                    const child = dir.get_child(name);
                    const isDir = fi.get_file_type() === Gio.FileType.DIRECTORY;
                    out.push({
                        title: name,
                        subtitle: dirPath.replace(home, '~'),
                        iconName: isDir ? 'folder-symbolic' : 'text-x-generic-symbolic',
                        activate: () => { try { Gio.AppInfo.launch_default_for_uri(child.get_uri(), null); } catch { /* ignore */ } },
                    });
                    if (out.length >= 8) break;
                }
                en.close(null);
            } catch { /* ignore */ }
            if (out.length >= 8) break;
        }
        return out;
    }


    // ---- Tracker / LocalSearch file index (async, with directory fallback) ----

    private _trackerConn: any = null;
    private _trackerConnTried = false;
    private _trackerGen = 0;
    private _trackerQuery = '';
    private _trackerResults: SearchResult[] | null = null;
    private _trackerCancellable: any = null;

    /**
     * Lazily opens a TinySPARQL bus connection to the file indexer. GNOME 47+
     * renamed Tracker to LocalSearch (`org.freedesktop.LocalSearch3`, GIR
     * `Tsparql`); older systems expose `org.freedesktop.Tracker3.Miner.Files`
     * (GIR `Tracker`), Tracker2 before that. Any failure leaves the
     * three-directory enumeration as the file source.
     */
    private async _getTrackerConnection(): Promise<any> {
        if (this._trackerConnTried)
            return this._trackerConn;
        this._trackerConnTried = true;
        for (const modName of ['gi://Tsparql?version=3.0', 'gi://Tracker?version=3.0']) {
            let ns: any;
            try {
                ns = (await import(modName)).default;
            } catch {
                continue;
            }
            for (const busName of [
                'org.freedesktop.LocalSearch3',
                'org.freedesktop.Tracker3.Miner.Files',
                'org.freedesktop.Tracker2.Miner.Files',
            ]) {
                // bus_new signature grew an object-path argument over versions;
                // try the spellings in order, all failures are non-fatal.
                for (const args of [[busName, null, null], [busName, null], [busName]]) {
                    try {
                        this._trackerConn = ns.SparqlConnection.bus_new(...args);
                        if (this._trackerConn)
                            return this._trackerConn;
                    } catch { /* next spelling / bus name */ }
                }
            }
        }
        return null;
    }

    private _trackerFileResult(url: string, name: string, mime: string): SearchResult {
        const home = GLib.get_home_dir();
        let subtitle = url;
        try {
            const path = Gio.File.new_for_uri(url).get_path() ?? url;
            const parent = GLib.path_get_dirname(path);
            subtitle = parent.startsWith(home) ? `~${parent.slice(home.length)}` : parent;
        } catch { /* keep the URI as subtitle */ }
        let iconWidget: any = undefined;
        try {
            if (mime)
                iconWidget = new St.Icon({ gicon: Gio.content_type_get_icon(mime), icon_size: 20 });
        } catch { /* generic icon below */ }
        return {
            title: name || url.split('/').pop() || url,
            subtitle,
            iconName: mime === 'inode/directory' ? 'folder-symbolic' : 'text-x-generic-symbolic',
            iconWidget,
            activate: () => {
                try { Gio.AppInfo.launch_default_for_uri(url, null); } catch { /* ignore */ }
            },
        };
    }

    /**
     * Full-text + filename-substring SPARQL over the index. Fully async with a
     * hard timeout; stale generations are discarded, and any error simply
     * keeps the fallback enumeration already on screen.
     */
    private async _queryTracker(q: string, gen: number): Promise<void> {
        const conn = await this._getTrackerConnection();
        if (!conn || gen !== this._trackerGen)
            return;
        const escape = (t: string) => t.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        const terms = q.split(/\s+/).filter(t => t.length >= 2);
        if (!terms.length)
            return;
        const fts = escape(terms.map(t => `${t}*`).join(' '));
        const sparql = `
            SELECT DISTINCT ?url ?name ?mime ?mtime WHERE {
              GRAPH tracker:FileSystem {
                { ?f a nfo:FileDataObject ; nie:url ?url ; nfo:fileName ?name .
                  ?f fts:match "${fts}" }
                UNION
                { ?f a nfo:FileDataObject ; nie:url ?url ; nfo:fileName ?name .
                  FILTER(CONTAINS(LCASE(?name), "${escape(q)}")) }
                OPTIONAL { ?f nie:mimeType ?mime }
                OPTIONAL { ?f nfo:fileLastModified ?mtime }
              }
            } ORDER BY DESC(?mtime) LIMIT 8`;

        this._trackerCancellable?.cancel();
        const cancellable = new Gio.Cancellable();
        this._trackerCancellable = cancellable;
        const timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
            cancellable.cancel();
            return GLib.SOURCE_REMOVE;
        });
        try {
            const cursor: any = await new Promise((resolve, reject) => {
                conn.query_async(sparql, cancellable, (_src: any, res: any) => {
                    try { resolve(conn.query_finish(res)); }
                    catch (e) { reject(e); }
                });
            });
            const results: SearchResult[] = [];
            for (;;) {
                const hasRow: boolean = await new Promise((resolve, reject) => {
                    cursor.next_async(cancellable, (_src: any, res: any) => {
                        try { resolve(Boolean(cursor.next_finish(res))); }
                        catch (e) { reject(e); }
                    });
                });
                if (!hasRow)
                    break;
                // GJS returns [string, length] for get_string's out-param.
                const col = (idx: number): string => {
                    const v = cursor.get_string(idx);
                    return String((Array.isArray(v) ? v[0] : v) ?? '');
                };
                const url = col(0);
                const name = col(1);
                const mime = col(2);
                if (url)
                    results.push(this._trackerFileResult(String(url), String(name ?? ''), String(mime ?? '')));
                if (results.length >= 8)
                    break;
            }
            try { cursor.close(); } catch { /* ignore */ }
            if (gen !== this._trackerGen || !this._isOpen)
                return;
            this._trackerQuery = q;
            this._trackerResults = results;
            this._refreshResults(true);
        } catch {
            // Timeout / no indexer / SPARQL dialect mismatch: the fallback
            // enumeration stays. Remember the query so we do not retry-loop.
            if (gen === this._trackerGen) {
                this._trackerQuery = q;
                this._trackerResults = null;
            }
        } finally {
            GLib.source_remove(timeoutId);
            if (this._trackerCancellable === cancellable)
                this._trackerCancellable = null;
        }
    }

    /**
     * File results for the current query: index hits first, then any
     * three-directory fallback entries the index did not already return
     * (covers unindexed locations and sub-3-char terms FTS cannot match).
     */
    private _collectFilesMerged(q: string, limit: number): SearchResult[] {
        const fallback = this._collectFiles(q);
        if (this._trackerQuery !== q || !this._trackerResults?.length)
            return fallback.slice(0, limit);
        const seen = new Set(this._trackerResults.map(r => `${r.title}\n${r.subtitle}`));
        const merged = [...this._trackerResults];
        for (const r of fallback) {
            if (!seen.has(`${r.title}\n${r.subtitle}`))
                merged.push(r);
        }
        return merged.slice(0, limit);
    }

    private _collectApps(q: string): SearchResult[] {
        const apps = getVisibleInstalledApps();
        const matched = apps
            .filter(a => {
                if (!q) return true;
                const n = (a.get_name?.() ?? '').toLowerCase();
                const d = (a.get_description?.() ?? '').toLowerCase();
                const id = (a.get_id?.() ?? '').toLowerCase();
                return n.includes(q) || d.includes(q) || id.includes(q);
            })
            .sort((a, b) => {
                const an = (a.get_name?.() ?? '').toLowerCase();
                const bn = (b.get_name?.() ?? '').toLowerCase();
                const ap = q && an.startsWith(q) ? 0 : 1;
                const bp = q && bn.startsWith(q) ? 0 : 1;
                return ap !== bp ? ap - bp : an.localeCompare(bn);
            })
            .slice(0, this._mode === 'apps' ? 8 : 5);

        return matched.map(app => ({
            title: app.get_name(),
            subtitle: app.get_description?.() || 'Application',
            iconWidget: app.create_icon_texture(26),
            activate: () => app.activate(),
        }));
    }

    private _collectClipboard(q: string): SearchResult[] {
        const list = this._clipboardHistory.filter(t => !q || t.toLowerCase().includes(q)).slice(0, 8);
        return list.map((text, idx) => ({
            title: text.replace(/\s+/g, ' ').slice(0, 72),
            subtitle: `Clipboard #${idx + 1} · Press Enter to copy`,
            iconName: 'edit-paste-symbolic',
            activate: () => {
                try { St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text); } catch { /* ignore */ }
            },
        }));
    }

    public refreshIcons(): void {
        if (this._isOpen) this._refreshResults();
    }

    private _refreshResults(preserveSelection = false): void {
        if (!this._resultsBox || !this._resultsCard) return;
        const prevSelected = this._selectedIdx;
        this._resultsBox.destroy_all_children();
        this._resultRows = [];

        const rawQ = (this._entry?.text ?? '').trim();
        const q = rawQ.toLowerCase();
        if (this._mode === 'all' && !q) {
            this._results = [];
            this._resultsCard.visible = false;
            return;
        }

        // Calculator: a well-formed arithmetic expression pins its result on
        // top (macOS Spotlight behaviour); Enter copies it to the clipboard.
        const calcValue = this._mode === 'all' ? evaluateCalcExpression(rawQ) : null;
        const calcResult: SearchResult[] = calcValue === null ? [] : [{
            title: formatCalcResult(calcValue),
            subtitle: `${rawQ.replace(/=$/, '').trim()} = · Press Enter to copy`,
            iconName: 'accessories-calculator-symbolic',
            activate: () => {
                try {
                    St.Clipboard.get_default().set_text(
                        St.ClipboardType.CLIPBOARD, formatCalcResult(calcValue));
                } catch { /* ignore */ }
            },
        }];

        if (this._mode === 'apps') this._results = this._collectApps(q);
        else if (this._mode === 'files') this._results = this._collectFilesMerged(q, 8);
        else if (this._mode === 'actions') this._results = this._collectActions(q);
        else if (this._mode === 'clipboard') this._results = this._collectClipboard(q);
        else {
            this._results = [
                ...calcResult,
                ...this._collectApps(q).slice(0, 4),
                ...this._collectActions(q).slice(0, 2),
                ...this._collectFilesMerged(q, 3),
            ];
        }

        // Index search runs async behind the instant fallback results; when it
        // lands it re-renders with selection preserved (see _queryTracker).
        if ((this._mode === 'all' || this._mode === 'files') && q.length >= 2 &&
            this._trackerQuery !== q) {
            const gen = ++this._trackerGen;
            void this._queryTracker(q, gen);
        }

        this._selectedIdx = preserveSelection
            ? Math.max(0, Math.min(prevSelected, this._results.length - 1))
            : 0;
        if (this._results.length === 0) {
            this._resultsBox.add_child(new St.Label({
                text: this._mode === 'clipboard' ? 'Clipboard history is empty' : 'No matching results',
                style_class: 'xde-spotlight-empty',
            }));
            this._resultsCard.visible = true;
            return;
        }

        for (let i = 0; i < this._results.length; i++) {
            const item = this._results[i];
            const row = new St.Button({
                style_class: i === this._selectedIdx ? 'xde-spotlight-row selected' : 'xde-spotlight-row',
                reactive: true,
                x_expand: true,
                x_align: Clutter.ActorAlign.FILL,
            });
            const box = new St.BoxLayout({
                style_class: 'xde-spotlight-row-inner',
                x_expand: true,
                x_align: Clutter.ActorAlign.FILL,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const iconBin = new St.Bin({
                style_class: 'xde-spotlight-row-icon',
                child: item.iconWidget ?? new St.Icon({ icon_name: item.iconName || 'system-search-symbolic', icon_size: 20 }),
                y_align: Clutter.ActorAlign.CENTER,
            });
            const txt = new St.BoxLayout({
                vertical: true,
                x_expand: true,
                x_align: Clutter.ActorAlign.START,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const tLbl = new St.Label({
                text: item.title,
                style_class: 'xde-spotlight-row-title',
                x_align: Clutter.ActorAlign.START,
            });
            tLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            const sLbl = new St.Label({
                text: item.subtitle,
                style_class: 'xde-spotlight-row-sub',
                x_align: Clutter.ActorAlign.START,
            });
            sLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            txt.add_child(tLbl);
            txt.add_child(sLbl);
            box.add_child(iconBin);
            box.add_child(txt);
            row.set_child(box);
            row.connect('clicked', () => {
                this.close();
                item.activate();
            });
            this._resultsBox.add_child(row);
            this._resultRows.push(row);
        }
        this._resultsCard.visible = true;
    }

    private _setSelected(idx: number): void {
        if (this._resultRows.length === 0) return;
        this._resultRows[this._selectedIdx]?.remove_style_class_name('selected');
        this._selectedIdx = (idx + this._resultRows.length) % this._resultRows.length;
        this._resultRows[this._selectedIdx]?.add_style_class_name('selected');
    }

    private _activateSelected(): void {
        const item = this._results[this._selectedIdx];
        if (!item) return;
        this.close();
        item.activate();
    }

    private _onKeyPress(ev: any): number {
        const sym = ev.get_key_symbol();
        if (sym === Clutter.KEY_Escape) {
            this.close();
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Down) {
            this._setSelected(this._selectedIdx + 1);
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Up) {
            this._setSelected(this._selectedIdx - 1);
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Tab) {
            const cycle: SpotlightMode[] = ['all', 'apps', 'files', 'actions', 'clipboard'];
            this._setMode(cycle[(cycle.indexOf(this._mode) + 1) % cycle.length]);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    public open(): void {
        if (this._isOpen || !this._overlay) return;
        this._onBeforeOpen?.();
        if (Main.overview.visible) Main.overview.hide();
        this._captureClipboardAsync();

        const mon = Main.layoutManager.primaryMonitor;
        if (mon) {
            this._overlay.set_position(mon.x, mon.y);
            this._overlay.set_size(mon.width, mon.height);
            const bx = Math.round((mon.width - STAGE_W) * 0.5);
            const by = Math.round(mon.height * 0.22);
            this._barGroup.set_position(bx, by);
            this._resultsCard.set_position(bx + 8, by + STAGE_H + 8);
        }

        this._isOpen = true;
        this._mode = 'all';
        this._entry.text = '';
        this._setMode('all');
        this._resultsCard.visible = false;
        this._barGroup.opacity = 255;
        this._applyLiquidFanFrame(0);
        this._overlay.visible = true;

        try {
            this._grab = Main.pushModal(this._overlay, { actionMode: Shell.ActionMode.POPUP });
        } catch {
            this._grab = null;
        }

        // Allow the last staggered bubble to reach its target before stopping.
        const rawFanDur = springSettleMs(
            springParamsFor('SpotlightFan', getAnimationSoftness())) + 122;
        const fanDur = 285;
        runSpringTimeline(
            this._barGroup,
            fanDur,
            (elapsedMs) => this._applyLiquidFanFrame(elapsedMs * (rawFanDur / fanDur)),
            () => this._applyLiquidFanFrame(rawFanDur),
        );
        this._entry.grab_key_focus();
    }

    public close(): void {
        if (!this._isOpen || !this._overlay) return;
        this._isOpen = false;
        this._trackerGen++;
        this._trackerCancellable?.cancel();
        this._trackerCancellable = null;
        if (this._grab) {
            try { Main.popModal(this._grab); } catch { /* ignore */ }
            this._grab = null;
        }
        this._resultsCard.visible = false;

        // Fade the current pose, including interrupted opens.
        runSpringTimeline(
            this._barGroup,
            105,
            (_, p) => {
                const alpha = (1 - p) ** 2;
                this._barGroup.opacity = Math.round(255 * alpha);

            },
            () => {
                if (!this._isOpen && this._overlay) {
                    this._overlay.visible = false;
                    this._barGroup.opacity = 255;
                }
            },
        );
    }

    public toggle(): void {
        if (this._isOpen) this.close();
        else this.open();
    }

    public destroy(): void {
        this._trackerGen++;
        this._trackerCancellable?.cancel();
        this._trackerCancellable = null;
        this._unsubConfig();
        cancelActorMotion(this._barGroup);
        if (this._keybindingRegistered && Main.wm?.removeKeybinding) {
            try { Main.wm.removeKeybinding('spotlight-shortcut'); } catch { /* ignore */ }
            this._keybindingRegistered = false;
        }
        if (this._clipSigId) {
            try { global.display?.get_selection?.()?.disconnect(this._clipSigId); } catch { /* ignore */ }
            this._clipSigId = 0;
        }
        if (this._grab) {
            try { Main.popModal(this._grab); } catch { /* ignore */ }
            this._grab = null;
        }
        if (this._resultsCard) this._glass.detach(this._resultsCard);
        if (this._overlay) {
            this._overlay.destroy();
            this._overlay = null;
        }
    }
}
