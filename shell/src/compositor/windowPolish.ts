import { animationsEnabled, getAnimationSoftness } from '../core/animationPolicy.js';
import { springInterruptDurationMs, springParamsFor } from '../core/springTable.js';
import { cancelActorMotion, runPresetSpring } from './motion.js';
import GLib from 'gi://GLib';
import { easeInOut, settle } from './timing.js';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { isActorAlive, trackActor } from '../core/actorSafe.js';
import {
    ConfigManager,
    CUSTOM_WINDOW_OVERRIDES,
    GLASS_WINDOW_WHITELIST,
    MaterialTier,
    ROUNDED_CORNER_BLACKLIST,
} from '../core/config.js';
import { EventHub } from '../core/eventHub.js';
import { createMagicLampEffect, createRoundedEffect, createShadowEffect } from '../core/native.js';
import { GlassManager } from './glassManager.js';

const WarpTarget = GObject.registerClass(class WarpTarget extends Shell.GLSLEffect {
    vfunc_build_pipeline(): void {}
});

interface ActiveLampWarp {
    actor: any;
    win: any;
    shellwm: any;
    layer: any;
    layerX: number;
    layerY: number;
    layerW: number;
    layerH: number;
    clone: any;
    effect: any;
    timeline: any;
    newFrameId: number;
    completedId: number;
    visGuardId: number;
    destroyId: number;
    hidingGuard: boolean;
    minimize: boolean;
    wmCompleted: boolean;
    currentU: number;
    startU: number;
    targetU: number;
    durationMs: number;
    finished: boolean;
}

export interface IconBounds {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface MinimizedSnapshot {
    content: any;
    width: number;
    height: number;
}

export type DockIconResolver = (metaWindow: any) => IconBounds | null;

interface TrackedWindow {
    win: any;
    actor: any;
    roundedTarget: any | null;
    roundedEffect: any | null;
    shadowActor: any | null;
    shadowEffect: any | null;
    shadowBindings: any[];
    isWhitelistedGlass: boolean;
    glassFrame?: { x:number; y:number; w:number; h:number; radius:number };
    signals: Array<{ obj: any; id: number }>;
}

interface TrackedPopup {
    win: any;
    actor: any | null;
    blurred: boolean;
    signals: Array<{ obj: any; id: number }>;
}

/**
 * Unified Window Polish, recording-fitted continuous corners, Wayland Menu Glass,
 * Pre-Minimize Downsampled Snapshots & Sub-Pixel Accurate Rust Magic Lamp Engine.
 */
export class WindowPolish {
    private _config: ConfigManager;
    private _glass: GlassManager;
    private _resolveDockIcon: DockIconResolver;
    private _tracked = new Map<any, TrackedWindow>();
    private _popups = new Map<any, TrackedPopup>();
    private _exitTracked = new Map<any, number>();
    private _minimizedSnapshots = new Map<any, MinimizedSnapshot>();
    private _unsubs: Array<() => void> = [];
    private _wmSignals: Array<{ obj: any; id: number }> = [];
    private _screenLockId = 0;
    private _origShouldAnimateActor: any = null;
    private _origCompletedMinimize: any = null;
    private _origCompletedUnminimize: any = null;
    private _origPrepareAnimInfo: any = null;
    private _origSizeChangedWindow: any = null;
    private _activeSnapshots = new Set<any>();
    private _radiusOverrides = new WeakMap<any, number>();
    private _activeLamps = new Map<any, ActiveLampWarp>();
    public _lastLampDiag = 'none';
    public _lastLampTarget: {
        minimize: boolean;
        iconCenterX: number;
        iconCenterY: number;
        targetCenterX: number;
        targetCenterY: number;
        errPx: number;
        wmCommitCount: number;
    } | null = null;
    private _wmCommitCount = 0;

    constructor(
        hub: EventHub,
        config: ConfigManager,
        glass: GlassManager,
        resolveDockIcon: DockIconResolver,
        private readonly _syncDock: (frames: any[]) => void,
        private readonly _dockActor: () => any,
    ) {
        this._config = config;
        this._glass = glass;
        this._resolveDockIcon = resolveDockIcon;
        const themeChange = this._interface.connect('changed::color-scheme', () => this._syncAllFocusedBorders());
        this._unsubs.push(() => this._interface.disconnect(themeChange));

        this._installWindowAnimationHooks();
        this._installMaximizeMorphHooks();
        this._installMagicLampHooks();

        if (global.display?.connect) {
            try {
                this._wmSignals.push({
                    obj: global.display,
                    id: global.display.connect('restacked', () => this._syncShadowStacking()),
                });
            } catch { /* ignore */ }
        }

        // Release all cached minimized snapshots whenever the screen locks (privacy + VRAM hygiene)
        try {
            if (Main.screenShield?.connect) {
                this._screenLockId = Main.screenShield.connect('notify::locked', () => {
                    if (Main.screenShield?.locked)
                        this._minimizedSnapshots.clear();
                });
            }
        } catch { /* ignore */ }

        this._unsubs.push(
            hub.on('window-created', (win: any) => {
                this._trackWindow(win);
                this._trackPopupWindow(win);
                this._trackExitDissolve(win);
            }),
            hub.on('focus-window', () => this._syncAllFocusedBorders()),
            hub.on('overview-showing', () => this._syncAllGlassVisibility()),
            hub.on('overview-hidden', () => this._syncAllGlassVisibility()),
        );

        // Track all existing mapped windows & popups
        for (const actor of global.get_window_actors()) {
            if (actor?.meta_window) {
                this._trackWindow(actor.meta_window);
                this._trackPopupWindow(actor.meta_window);
                this._trackExitDissolve(actor.meta_window);
            }
        }
    }

    /** Returns the cached downsampled pre-minimize snapshot for Dock hover previews. */
    public getMinimizedSnapshot(win: any): MinimizedSnapshot | null {
        if (!win) return null;
        return this._minimizedSnapshots.get(win) ?? null;
    }

    /** Corner-radius override for animated full-screen transitions. */
    public setCornerRadiusOverride(win: any, radius: number | null): void {
        if (radius === null)
            this._radiusOverrides.delete(win);
        else
            this._radiusOverrides.set(win, Math.max(0, radius));
        const rec = this._tracked.get(win);
        if (rec)
            this._syncWindow(rec);
    }

    public releaseMinimizedSnapshot(win: any): void {
        if (!win) return;
        this._minimizedSnapshots.delete(win);
    }

    /**
     * Captures a compact downsampled GPU texture snapshot (`<= 360px` wide) of `actor`
     * right before minimize so Dock hover previews stay crisp at tiny VRAM cost.
     */
    private _captureDownsampledSnapshot(win: any, actor: any, existingContent?: any): void {
        if (!win || !isActorAlive(actor) || actor.width < 8 || actor.height < 8)
            return;

        let fullContent = existingContent ?? null;
        if (!fullContent) {
            const glassFx = this._glass.getEffect(actor);
            const wasGlass = Boolean(glassFx?.enabled);
            try {
                if (wasGlass) glassFx.set_snapshot_mode?.(true);
                fullContent = actor.paint_to_content(null);
            } catch {
                fullContent = null;
            } finally {
                if (wasGlass) glassFx.set_snapshot_mode?.(false);
            }
        }
        if (!fullContent) return;

        const origW = Math.max(1, Math.round(actor.width));
        const origH = Math.max(1, Math.round(actor.height));
        const maxDim = 360;
        const scale = Math.min(1.0, maxDim / Math.max(origW, origH));
        const tw = Math.max(32, Math.round(origW * scale));
        const th = Math.max(24, Math.round(origH * scale));

        let storedContent = fullContent;
        if (scale < 0.92) {
            // Render once into a compact downsampled Clutter.Content so full-res VRAM frees after warp
            let tmp: any = null;
            try {
                tmp = new Clutter.Actor({
                    content: fullContent,
                    x: -tw - 64,
                    y: -th - 64,
                    width: tw,
                    height: th,
                    opacity: 255,
                    reactive: false,
                });
                Main.uiGroup.add_child(tmp);
                const small = tmp.paint_to_content(null);
                if (small)
                    storedContent = small;
            } catch {
                storedContent = fullContent;
            } finally {
                if (isActorAlive(tmp)) {
                    try { tmp.destroy(); } catch { /* ignore */ }
                }
            }
        }

        this._minimizedSnapshots.set(win, {
            content: storedContent,
            width: origW,
            height: origH,
        });
    }

    private _isEligibleWindow(actor: any): boolean {
        const win = actor?.meta_window;
        if (!win) return false;
        const wt = win.get_window_type?.();
        if (
            wt !== Meta.WindowType.NORMAL &&
            wt !== Meta.WindowType.DIALOG &&
            wt !== Meta.WindowType.MODAL_DIALOG
        ) {
            return false;
        }
        const appId = win.get_gtk_application_id?.() || '';
        const wmClass = win.get_wm_class?.() || '';
        if (
            appId === 'com.rastersoft.ding' ||
            appId === 'local.livewallpaper.renderer' ||
            wmClass === 'local.livewallpaper.renderer'
        ) {
            return false;
        }
        return true;
    }

    private _isWaylandAppPopup(win: any): boolean {
        if (!win) return false;
        const wt = win.get_window_type?.();
        if (wt !== Meta.WindowType.POPUP_MENU && wt !== Meta.WindowType.DROPDOWN_MENU)
            return false;
        if (win.get_client_type?.() !== Meta.WindowClientType.WAYLAND)
            return false;
        const root = win.find_root_ancestor?.() ?? win;
        const ids = this._windowIdentifiers(root);
        return (Boolean(root.get_gtk_application_id?.()) || ids.some(id => GLASS_WINDOW_WHITELIST.has(id))) &&
            !ids.some(id => ROUNDED_CORNER_BLACKLIST.has(id));
    }

    private _installWindowAnimationHooks(): void {
        const wm = Main.wm;
        if (wm && !this._origShouldAnimateActor) {
            this._origShouldAnimateActor = wm._shouldAnimateActor;
            const origShould = this._origShouldAnimateActor;
            const self = this;

            wm._shouldAnimateActor = function (actor: any, types: any) {
                // Suppress stock GNOME map scale-in (XDE owns the WindowOpen
                // spring in the map handler below — never both)
                if (
                    Array.isArray(types) &&
                    types.length === 3 &&
                    types[0] === Meta.WindowType.NORMAL &&
                    types[1] === Meta.WindowType.DIALOG &&
                    types[2] === Meta.WindowType.MODAL_DIALOG
                ) {
                    return false;
                }
                // Suppress stock GNOME minimize/unminimize ease so our direct signal handler
                // drives native Rust XdeMagicLampEffect without competing transitions!
                if (self._config.current.enableMagicLamp) {
                    const stack = new Error().stack ?? '';
                    if (stack.includes('_minimizeWindow') || stack.includes('_unminimizeWindow'))
                        return false;
                }
                return origShould.call(this, actor, types);
            };
        }

        // WindowOpen spring (0.42/0.72, Softness-aware) + ensure
        // late-attached actors get rounded corners. Stock GNOME map
        // animation is suppressed above, so this is the only open
        // animation. Transform/opacity only; the shadow actor binds to
        // pivot/scale/translation/opacity, so it tracks the spring.
        // Client popup menus (POPUP_MENU/DROPDOWN_MENU) are deliberately
        // NOT animated here: the client owns those surfaces and may run
        // its own popover animation inside the buffer, with no signal to
        // tell — scaling them would double-animate. XDE-owned menus get
        // MenuPop in glassMenu/topBar instead.
        this._wmSignals.push({
            obj: global.window_manager,
            id: global.window_manager.connect('map', (_shellwm: any, actor: any) => {
                const win = actor?.meta_window;
                if (win) {
                    this._trackWindow(win);
                    this._trackPopupWindow(win);
                    const rec = this._tracked.get(win);
                    if (rec) this._syncWindow(rec);
                    const pop = this._popups.get(win);
                    if (pop) this._checkPopupBlur(pop);
                }

                if (!this._isEligibleWindow(actor))
                    return;
                // The magic lamp owns the actor while it flies; a map
                // spring on top would double-animate the unminimize.
                if (this._activeLamps.has(actor))
                    return;
                trackActor(actor);
                actor.remove_all_transitions();
                if (!animationsEnabled()) {
                    cancelActorMotion(actor);
                    actor.set({
                        scale_x: 1.0,
                        scale_y: 1.0,
                        translation_x: 0,
                        translation_y: 0,
                        opacity: 255,
                    });
                    actor.set_pivot_point(0, 0);
                    return;
                }
                // A re-map mid-spring (workspace switch back, unminimize
                // without the lamp) continues from the live transform
                // instead of restarting from the closed state.
                const startScale = Math.min(1, Math.max(0.9, actor.scale_x || 1));
                const startTy = Math.max(0, Math.min(12, actor.translation_y || 0));
                const startOpacity = Math.max(0, Math.min(255, actor.opacity ?? 255));
                const fresh = startScale >= 0.999 && startOpacity >= 250;
                // Full-screen windows fade only: scaling one would pull
                // its edges in from the screen bezel.
                const fullscreen = Boolean(win?.is_fullscreen?.());
                const fromScale = fullscreen ? 1 : fresh ? 0.94 : startScale;
                const fromTy = fullscreen ? 0 : fresh ? 10 : startTy;
                const fromOpacity = fresh ? 0 : startOpacity;
                actor.set_pivot_point(0.5, 0.5);
                actor.set({
                    scale_x: fromScale,
                    scale_y: fromScale,
                    translation_x: 0,
                    translation_y: fromTy,
                    opacity: fromOpacity,
                });
                const remaining = Math.max(
                    (255 - fromOpacity) / 255,
                    Math.min(1, (1 - fromScale) / 0.06),
                );
                const duration = springInterruptDurationMs(
                    springParamsFor('WindowOpen', getAnimationSoftness()), remaining);
                runPresetSpring(actor, 'WindowOpen', s => {
                    if (!isActorAlive(actor)) return;
                    const scale = fromScale + (1 - fromScale) * s;
                    actor.set_scale(scale, scale);
                    actor.translation_y = fromTy * (1 - s);
                    actor.opacity = Math.round(
                        fromOpacity + (255 - fromOpacity) * Math.min(1, Math.max(0, s) * 1.7));
                }, () => {
                    if (isActorAlive(actor)) {
                        actor.set({ scale_x: 1.0, scale_y: 1.0, translation_y: 0, opacity: 255 });
                        // Restore the stock pivot: Mutter's size-changed
                        // morph math assumes (0,0), ours needed centre.
                        actor.set_pivot_point(0, 0);
                    }
                }, { durationMs: duration });
            }),
        });
    }

    private _trackExitDissolve(win: any): void {
        if (!win || this._exitTracked.has(win)) return;
        try {
            const id = win.connect('unmanaging', () => {
                this._exitTracked.delete(win);
                this._minimizedSnapshots.delete(win);
                try { win.disconnect(id); } catch { /* ignore */ }
                const actor = win.get_compositor_private?.();
                if (!isActorAlive(actor) || !actor.mapped || win.minimized) return;
                // Closing interrupts any in-flight WindowOpen spring; the
                // snapshot card below takes over from the live transform.
                cancelActorMotion(actor);
                if (this._isEligibleWindow(actor))
                    this._dissolveWindowSnapshot(actor, 'WindowClose');
                else if (this._isWaylandAppPopup(win))
                    this._dissolveWindowSnapshot(actor, 'PopoverDissolve');
            });
            this._exitTracked.set(win, id);
        } catch { /* ignore */ }
    }

    private _dissolveWindowSnapshot(actor: any, preset: 'WindowClose' | 'PopoverDissolve'): void {
        if (!animationsEnabled() || Main.overview.visible || !isActorAlive(actor) || !actor.has_allocation?.())
            return;
        const [x, y] = actor.get_transformed_position();
        const [width, height] = actor.get_transformed_size();
        if (!Number.isFinite(x) || !Number.isFinite(y) || width < 24 || height < 24)
            return;

        try {
            const glassFx = this._glass.getEffect(actor);
            const wasEnabled = Boolean(glassFx?.enabled);
            if (wasEnabled) glassFx.set_snapshot_mode?.(true);
            let content: any = null;
            try {
                content = actor.paint_to_content(null);
            } finally {
                if (wasEnabled) glassFx.set_snapshot_mode?.(false);
            }
            if (!content) return;

            const card = new Clutter.Actor({
                name: 'xde-close-dissolve',
                content,
                x,
                y,
                width,
                height,
                reactive: false,
                // Inherit the live opacity so closing mid-WindowOpen does
                // not pop brighter than the window was.
                opacity: Math.max(0, Math.min(255, actor.opacity ?? 255)),
            });
            trackActor(card);
            card.set_pivot_point(0.5, 0.5);
            const blur = new Shell.BlurEffect({
                mode: Shell.BlurMode.ACTOR,
                radius: 0,
                brightness: 1,
            });
            card.add_effect_with_name('exit-blur', blur);
            if (global.window_group?.get_parent?.() === Main.uiGroup)
                Main.uiGroup.insert_child_above(card, global.window_group);
            else
                Main.uiGroup.add_child(card);

            this._activeSnapshots.add(card);
            const startOpacity = card.opacity;
            // WindowClose / PopoverDissolve spring (0.24/1.0, critically
            // damped: closing never bounces back into view, Softness
            // floor keeps it that way). The real window actor is already
            // unmanaging — Mutter/Shell offer no way to animate it out
            // in place — so the spring drives this snapshot card, which
            // is also why it cannot double-play with a stock close
            // animation (there is none to suppress).
            runPresetSpring(card, preset, s => {
                if (!isActorAlive(card)) return;
                const scale = 1 - 0.04 * s;
                card.set_scale(scale, scale);
                card.translation_y = 4 * s;
                card.opacity = Math.round(startOpacity * (1 - Math.min(1, Math.max(0, s) * 1.25)));
                try { blur.radius = 20 * Math.min(1, Math.max(0, s)); } catch { /* ignore */ }
            }, () => {
                this._activeSnapshots.delete(card);
                if (isActorAlive(card))
                    card.destroy();
            });
        } catch { /* ignore */ }
    }

    private _installMaximizeMorphHooks(): void {
        const wm = Main.wm;
        if (!wm || this._origPrepareAnimInfo) return;
        if (typeof wm._prepareAnimationInfo !== 'function' || typeof wm._sizeChangedWindow !== 'function')
            return;

        this._origPrepareAnimInfo = wm._prepareAnimationInfo;
        this._origSizeChangedWindow = wm._sizeChangedWindow;
        const origPrepare = this._origPrepareAnimInfo;
        const origSizeChanged = this._origSizeChangedWindow;
        const glass = this._glass;

        wm._prepareAnimationInfo = function (shellwm: any, actor: any, oldFrameRect: any, whichChange: any) {
            const fx = glass.getEffect(actor);
            const hidFx = Boolean(fx?.enabled);
            if (hidFx) fx.set_snapshot_mode?.(true);
            try {
                return origPrepare.call(this, shellwm, actor, oldFrameRect, whichChange);
            } finally {
                if (hidFx) fx.set_snapshot_mode?.(false);
            }
        };

        wm._sizeChangedWindow = function (shellwm: any, actor: any) {
            origSizeChanged.call(this, shellwm, actor);
            try {
                // macOS magnitudes: full screen ~0.5s, fill/zoom ~0.32s,
                // restore slightly faster. Meta.SizeChange: MAXIMIZE=0,
                // UNMAXIMIZE=1, FULLSCREEN=2, UNFULLSCREEN=3 (values read
                // defensively; unknown changes keep the fill duration).
                const change = actor.__animationInfo?.change;
                const dur = change === 2 ? 500
                    : change === 3 ? 460
                    : change === 1 ? 300 : 320;
                const mode = settle;
                const clone = actor.__animationInfo?.clone;
                const hasGlass = Boolean(glass.getEffect(actor));
                const cloneOpDur = hasGlass ? 160 : dur;
                for (const prop of ['x', 'y', 'scale-x', 'scale-y', 'opacity']) {
                    const t = clone?.get_transition?.(prop);
                    if (t) {
                        t.set_duration(prop === 'opacity' ? cloneOpDur : dur);
                        t.set_progress_mode(mode);
                    }
                }
                for (const prop of ['scale-x', 'scale-y', 'translation-x', 'translation-y']) {
                    const t = actor.get_transition?.(prop);
                    if (t) {
                        t.set_duration(dur);
                        t.set_progress_mode(mode);
                    }
                }
            } catch { /* ignore */ }
        };
    }

    private _windowIdentifiers(win: any): string[] {
        const out: string[] = [];
        const add = (s: unknown) => {
            if (typeof s === 'string' && s.length > 0)
                out.push(s);
        };
        add(win?.get_gtk_application_id?.());
        add(win?.get_wm_class?.());
        add(win?.get_wm_class_instance?.());
        return out;
    }

    private _shouldRoundWindow(win: any): boolean {
        const wt = win.get_window_type?.();
        if (
            wt !== Meta.WindowType.NORMAL &&
            wt !== Meta.WindowType.DIALOG &&
            wt !== Meta.WindowType.MODAL_DIALOG
        ) {
            return false;
        }
        const ids = this._windowIdentifiers(win);
        if (ids.includes('com.rastersoft.ding') || ids.includes('local.livewallpaper.renderer'))
            return false;
        return !ids.some(id => ROUNDED_CORNER_BLACKLIST.has(id));
    }

    /**
     * Wayland -> attach `XdeRoundedEffect` directly to `MetaWindowActor` (clips ALL Wayland subsurfaces
     * cleanly! `XdeGlassEffect` chains into it via `clutter_actor_continue_paint`).
     * X11 / XWayland uses the same composed frame space.
     */
    private _unwrapRoundedTarget(_win: any, actor: any): any {
        // Clip the composed frame, including XWayland child surfaces.
        // The first child may be an undecorated client or transient shadow.
        return actor;
    }

    // ---- Wayland Application Popup Menus (Nautilus / GTK4 Right-Click Menus) ----
    private _trackPopupWindow(win: any): void {
        if (!win || this._popups.has(win)) return;
        const wt = win.get_window_type?.();
        if (wt === Meta.WindowType.NORMAL && win.get_client_type?.() === Meta.WindowClientType.WAYLAND)
            return;

        const rec: TrackedPopup = {
            win,
            actor: null,
            blurred: false,
            signals: [],
        };
        this._popups.set(win, rec);

        try {
            rec.signals.push({
                obj: win,
                id: win.connect('notify::window-type', () => this._checkPopupBlur(rec)),
            });
            rec.signals.push({
                obj: win,
                id: win.connect('unmanaging', () => this._untrackPopupWindow(win)),
            });
            rec.signals.push({
                obj: win,
                id: win.connect('unmanaged', () => this._untrackPopupWindow(win)),
            });
        } catch { /* ignore */ }

        this._checkPopupBlur(rec);
    }

    private _checkPopupBlur(rec: TrackedPopup): void {
        const { win } = rec;
        const type = win.get_window_type();
        if (type !== Meta.WindowType.POPUP_MENU && type !== Meta.WindowType.DROPDOWN_MENU) {
            if (rec.blurred) this._glass.detach(rec.actor);
            rec.blurred = false;
            this._updateDockOverlap();
            return;
        }
        const actor = win.get_compositor_private?.();
        if (!isActorAlive(actor))
            return;

        if (!rec.actor) {
            rec.actor = actor;
            const syncPopup = () => this._syncPopupGlass(rec);
            for (const sig of ['size-changed', 'position-changed']) {
                try { rec.signals.push({ obj: win, id: win.connect(sig, syncPopup) }); } catch { /* ignore */ }
            }
            for (const sig of ['first-frame', 'notify::width', 'notify::height', 'notify::visible', 'notify::mapped']) {
                try { rec.signals.push({ obj: actor, id: actor.connect(sig, syncPopup) }); } catch { /* ignore */ }
            }
            rec.signals.push({
                obj: actor,
                id: actor.connect('destroy', () => this._untrackPopupWindow(win)),
            });
        }
        const allowGlass = this._isWaylandAppPopup(win);
        if (rec.blurred && !allowGlass) this._glass.detach(actor);
        rec.blurred = allowGlass;
        this._syncPopupGlass(rec);
    }

    private _updateDockOverlap(): void {
        const frames = [];
        for (const { actor, win } of this._popups.values()) {
            if (!actor?.mapped || !actor.visible) continue;
            const type = win.get_window_type();
            if (type === Meta.WindowType.POPUP_MENU || type === Meta.WindowType.DROPDOWN_MENU)
                frames.push(win.get_frame_rect());
        }
        this._syncDock(frames);
    }

    private _pixelSnap(actor: any): (n: number) => number {
        const scale = Math.max(1, actor.get_resource_scale());
        return n => Math.round(n * scale) / scale;
    }

    private _syncPopupGlass(rec: TrackedPopup): void {
        this._updateDockOverlap();
        if (!rec.blurred) return;
        const { win, actor } = rec;
        if (!isActorAlive(actor)) return;
        const frame = win.get_frame_rect?.();
        const buffer = win.get_buffer_rect?.();
        if (!frame || !buffer || frame.width < 12 || frame.height < 12)
            return;

        const actorW = Math.max(1, actor.width || buffer.width || frame.width);
        const actorH = Math.max(1, actor.height || buffer.height || frame.height);
        const sx = buffer.width > 0 ? (actorW / buffer.width) : 1.0;
        const sy = buffer.height > 0 ? (actorH / buffer.height) : 1.0;
        const clipX = Math.max(0, (frame.x - buffer.x) * sx);
        const clipY = Math.max(0, (frame.y - buffer.y) * sy);
        const clipW = Math.min(actorW - clipX, Math.max(0, frame.width * sx));
        const clipH = Math.min(actorH - clipY, Math.max(0, frame.height * sy));
        const visible = Boolean(actor.visible && !Main.overview.visible);
        const snap = this._pixelSnap(actor);

        this._glass.syncWindowGlass(
            actor,
            snap(clipX),
            snap(clipY),
            snap(clipX + clipW) - snap(clipX),
            snap(clipY + clipH) - snap(clipY),
            14,
            visible,
            MaterialTier.FrostedLiquidGlass,
        );
    }

    private _untrackPopupWindow(win: any): void {
        const rec = this._popups.get(win);
        if (!rec) return;
        this._popups.delete(win);
        if (rec.actor) this._updateDockOverlap();
        for (const { obj, id } of rec.signals) {
            if (isActorAlive(obj)) {
                try { obj.disconnect(id); } catch { /* ignore */ }
            }
        }
        if (rec.blurred && rec.actor)
            this._glass.detach(rec.actor);
    }

    // ---- Global Window Continuous Rounded Corners + Whitelisted Window Glass ----
    private _trackWindow(win: any): void {
        if (!win || this._tracked.has(win))
            return;

        const actor = win.get_compositor_private?.();
        if (!isActorAlive(actor))
            return;

        const ids = this._windowIdentifiers(win);
        const type = win.get_window_type();
        if (type === Meta.WindowType.POPUP_MENU || type === Meta.WindowType.DROPDOWN_MENU) return;
        const isWhitelistedGlass = (this._shouldRoundWindow(win) && Boolean(win.get_gtk_application_id?.()) || ids.some(id => GLASS_WINDOW_WHITELIST.has(id)));
        const shouldRound = this._shouldRoundWindow(win);
        if (!isWhitelistedGlass && !shouldRound)
            return;

        const roundedTarget = shouldRound ? this._unwrapRoundedTarget(win, actor) : null;
        const roundedEffect = shouldRound && isActorAlive(roundedTarget) ? createRoundedEffect() : null;
        if (roundedEffect && isActorAlive(roundedTarget)) {
            roundedTarget.add_effect_with_name('xde-rounded-corners', roundedEffect);
        }

        // Dedicated zero-FBO sibling shadow actor placed directly beneath `actor` in `window_group`.
        // Keeps `MetaWindowActor`'s paint volume untouched so `XdeRoundedEffect` (ClutterOffscreenEffect)
        // maps UV [0,1] 1:1 to actor bounds with zero FBO coordinate shift and zero wasted VRAM padding!
        let shadowActor: any = null;
        let shadowEffect: any = null;
        const shadowBindings: any[] = [];
        if (shouldRound && isActorAlive(actor)) {
            shadowEffect = createShadowEffect();
            if (shadowEffect) {
                shadowActor = new Clutter.Actor({
                    name: 'xde-shadow-actor',
                    reactive: false,
                    visible: false,
                });
                trackActor(shadowActor);
                shadowActor.add_effect_with_name('xde-shadow', shadowEffect);
                const parent = actor.get_parent?.() ?? global.window_group;
                if (parent) {
                    try {
                        if (actor.get_parent?.() === parent && parent.insert_child_below)
                            parent.insert_child_below(shadowActor, actor);
                        else
                            parent.add_child(shadowActor);
                    } catch { /* ignore */ }
                }
                for (const coord of [
                    Clutter.BindCoordinate.X,
                    Clutter.BindCoordinate.Y,
                    Clutter.BindCoordinate.WIDTH,
                    Clutter.BindCoordinate.HEIGHT,
                ]) {
                    try {
                        shadowActor.add_constraint(new Clutter.BindConstraint({
                            source: actor,
                            coordinate: coord,
                            offset: 0,
                        }));
                    } catch { /* ignore */ }
                }
                for (const prop of ['pivot-point', 'translation-x', 'translation-y', 'scale-x', 'scale-y', 'opacity']) {
                    try {
                        shadowBindings.push(actor.bind_property(prop, shadowActor, prop, GObject.BindingFlags.SYNC_CREATE));
                    } catch { /* ignore */ }
                }
            }
        }

        const rec: TrackedWindow = {
            win,
            actor,
            roundedTarget,
            roundedEffect,
            shadowActor,
            shadowEffect,
            shadowBindings,
            isWhitelistedGlass,
            signals: [],
        };

        const syncGeometry = () => this._syncWindow(rec);
        for (const sig of [
            'size-changed',
            'position-changed',
            'notify::maximized-horizontally',
            'notify::maximized-vertically',
            'notify::fullscreen',
            'notify::appears-focused',
            'notify::gtk-application-id',
            'notify::wm-class',
        ]) {
            try {
                rec.signals.push({ obj: win, id: win.connect(sig, syncGeometry) });
            } catch { /* ignore */ }
        }
        try {
            rec.signals.push({
                obj: win,
                id: win.connect('notify::minimized', () => {
                    if (!win.minimized)
                        this._minimizedSnapshots.delete(win);
                    this._syncWindow(rec);
                }),
            });
        } catch { /* ignore */ }
        for (const sig of ['first-frame', 'notify::visible', 'notify::width', 'notify::height']) {
            try {
                rec.signals.push({ obj: actor, id: actor.connect(sig, syncGeometry) });
            } catch { /* ignore */ }
        }
        rec.signals.push({ obj: actor, id: actor.connect('destroy', () => this._untrackWindow(win)) });
        rec.signals.push({ obj: win, id: win.connect('unmanaged', () => this._untrackWindow(win)) });

        this._tracked.set(win, rec);
        syncGeometry();
    }

    private _syncWindow(rec: TrackedWindow): void {
        const { win, actor, roundedEffect } = rec;
        if (!isActorAlive(actor))
            return;

        const frame = win.get_frame_rect?.();
        const buffer = win.get_buffer_rect?.();
        if (!frame || !buffer || frame.width <= 0 || frame.height <= 0)
            return;

        const fullscreen = Boolean(win.is_fullscreen?.());
        const maximized = win.maximized_horizontally && win.maximized_vertically;
        const isMaxOrFs = fullscreen || maximized;
        const ids = this._windowIdentifiers(win);
        if (!rec.isWhitelistedGlass && (this._shouldRoundWindow(win) && Boolean(win.get_gtk_application_id?.()) || ids.some(id => GLASS_WINDOW_WHITELIST.has(id)))) {
            rec.isWhitelistedGlass = true;
        }
        const target = this._unwrapRoundedTarget(win, actor);
        if (roundedEffect && isActorAlive(target) && (target !== rec.roundedTarget || roundedEffect.get_actor() !== target)) {
            const previous = roundedEffect.get_actor();
            if (isActorAlive(previous)) previous.remove_effect(roundedEffect);
            target.add_effect_with_name('xde-rounded-corners', roundedEffect);
            rec.roundedTarget = target;
        }
        const activeRoundedTarget = rec.roundedTarget;
        // Full-screen enter/exit tweens the radius 14<->0 through an override
        // (macOS morphs the corners instead of snapping them square).
        const radiusOverride = this._radiusOverrides.get(win);
        let radius = radiusOverride !== undefined
            ? radiusOverride
            : fullscreen ? 0 : this._config.current.windowCornerRadius;
        let pad = { left: 0, right: 0, top: 0, bottom: 0 };

        for (const id of ids) {
            const ov = CUSTOM_WINDOW_OVERRIDES[id];
            if (ov) {
                if (!isMaxOrFs) {
                    pad = ov.padding;
                }
                break;
            }
        }

        // macOS 27: one uniform, smaller corner radius for every window. The
        // configured radius IS the effective radius (default 14px) — the old
        // Tahoe-era cornerScale 1.15 inflation (20 -> 23px) is gone, so the
        // rounded clip, drop shadow and window glass all share this value.
        // Exact proportional mapping from `frame_rect` inside `buffer_rect` into `targetActor` coordinates.
        // Handles Wayland CSD shadow margins, XWayland scaling, fractional HiDPI, and live resize identically!
        const targetActor = isActorAlive(activeRoundedTarget) ? activeRoundedTarget : actor;
        const actorW = Math.max(0, targetActor.width || buffer.width || frame.width);
        const actorH = Math.max(0, targetActor.height || buffer.height || frame.height);
        const sx = buffer.width > 0 ? (actorW / buffer.width) : 1.0;
        const sy = buffer.height > 0 ? (actorH / buffer.height) : 1.0;

        const offX = (frame.x - buffer.x) * sx;
        const offY = (frame.y - buffer.y) * sy;
        const frameW = frame.width * sx;
        const frameH = frame.height * sy;

        let bx1 = Math.max(0, offX) + (isMaxOrFs ? 0 : pad.left);
        let by1 = Math.max(0, offY) + (isMaxOrFs ? 0 : pad.top);
        let bx2 = Math.min(actorW, offX + frameW) - (isMaxOrFs ? 0 : pad.right);
        let by2 = Math.min(actorH, offY + frameH) - (isMaxOrFs ? 0 : pad.bottom);
        if (bx2 <= bx1 + 2) { bx1 = 0; bx2 = actorW; }
        if (by2 <= by1 + 2) { by1 = 0; by2 = actorH; }

        const snap = this._pixelSnap(actor);
        bx1 = snap(bx1);
        by1 = snap(by1);
        bx2 = snap(bx2);
        by2 = snap(by2);
        const focused = Boolean(win.appears_focused ?? (global.display?.focus_window === win));

        // 1. Analytic Gaussian outer drop shadow on dedicated sibling `shadowActor` beneath `actor`
        // Baked 1:1 from `rounded-window-corners@fxgn` (`focused-shadow: offset(0,8) blur=30 spread=-2 opacity=52%`).
        if (rec.shadowEffect && isActorAlive(rec.shadowActor) && isActorAlive(actor)) {
            const showShadow = !this._shadowsPaused && Boolean(
                !isMaxOrFs &&
                !win.minimized &&
                !Main.overview.visible &&
                actor.visible &&
                !this._activeLamps.has(actor) &&
                radius > 0.5 &&
                actorW > 20 &&
                actorH > 20,
            );
            rec.shadowActor.visible = showShadow;
            rec.shadowEffect.enabled = showShadow;
            if (showShadow) {
                const parent = actor.get_parent?.();
                if (parent && rec.shadowActor.get_parent?.() === parent) {
                    try { parent.set_child_below_sibling(rec.shadowActor, actor); } catch { /* ignore */ }
                }
                const fullW = Math.max(0, actor.width || buffer.width || frame.width);
                const fullH = Math.max(0, actor.height || buffer.height || frame.height);
                const asx = buffer.width > 0 ? (fullW / buffer.width) : 1.0;
                const asy = buffer.height > 0 ? (fullH / buffer.height) : 1.0;
                let sx1 = Math.max(0, (frame.x - buffer.x) * asx) + pad.left;
                let sy1 = Math.max(0, (frame.y - buffer.y) * asy) + pad.top;
                let sx2 = Math.min(fullW, (frame.x - buffer.x + frame.width) * asx) - pad.right;
                let sy2 = Math.min(fullH, (frame.y - buffer.y + frame.height) * asy) - pad.bottom;
                if (sx2 <= sx1 + 2) { sx1 = 0; sx2 = fullW; }
                if (sy2 <= sy1 + 2) { sy1 = 0; sy2 = fullH; }

                if (focused)
                    rec.shadowEffect.update(snap(sx1), snap(sy1), snap(sx2), snap(sy2), radius, 0.0, 8.0, 30.0, -2.0, 0.34);
                else
                    rec.shadowEffect.update(snap(sx1), snap(sy1), snap(sx2), snap(sy2), radius, 0.0, 4.0, 20.0, -3.0, 0.19);
            }
        }

        if (rec.isWhitelistedGlass) {
            const visible = Boolean(actor.visible && !win.minimized && !Main.overview.visible);
            // Map identical content rect into `actor` space (same continuous contour as `roundedEffect`)
            const fullW = Math.max(0, actor.width || buffer.width || frame.width);
            const fullH = Math.max(0, actor.height || buffer.height || frame.height);
            const asx = buffer.width > 0 ? (fullW / buffer.width) : 1.0;
            const asy = buffer.height > 0 ? (fullH / buffer.height) : 1.0;
            const clipX = Math.max(0, (frame.x - buffer.x) * asx) + (isMaxOrFs ? 0 : pad.left);
            const clipY = Math.max(0, (frame.y - buffer.y) * asy) + (isMaxOrFs ? 0 : pad.top);
            const clipW = Math.max(0, frame.width * asx - (isMaxOrFs ? 0 : (pad.left + pad.right)));
            const clipH = Math.max(0, frame.height * asy - (isMaxOrFs ? 0 : (pad.top + pad.bottom)));
            rec.glassFrame = { x: snap(clipX), y: snap(clipY),
                w: snap(clipX + clipW) - snap(clipX), h: snap(clipY + clipH) - snap(clipY), radius };
            this._glass.syncWindowGlass(
                actor,
                snap(clipX),
                snap(clipY),
                snap(clipX + clipW) - snap(clipX),
                snap(clipY + clipH) - snap(clipY),
                radius,
                visible,
                MaterialTier.AdaptiveWindowGlass,
            );
            const tint = focused ? -1 : this._interface.get_string('color-scheme') === 'prefer-dark' ? 0.15 : 0.93;
            this._glass.getEffect(actor)?.set_inactive_tint?.(tint);
        }

        if (roundedEffect && isActorAlive(activeRoundedTarget)) {
            const shouldClip = !fullscreen && radius > 0.5 && actorW > 20 && actorH > 20;
            roundedEffect.enabled = shouldClip;
            if (shouldClip) {
                // One physical pixel, shaded within the original alpha mask.
                const borderW = 1;
                const borderA = focused ? 0.19 : 0.10;
                roundedEffect.update(bx1, by1, bx2, by2, radius, 0.0, borderW, 1.0, 1.0, 1.0, borderA);
            }
        }
    }

    private _shadowsPaused = false;
    private _interface = new Gio.Settings({ schema_id: 'org.gnome.desktop.interface' });

    public setShadowsPaused(paused: boolean): void {
        if (paused === this._shadowsPaused) return;
        this._shadowsPaused = paused;
        for (const rec of this._tracked.values()) {
            if (rec.shadowEffect) this._syncWindow(rec);
        }
    }

    private _syncAllFocusedBorders(): void {
        for (const rec of this._tracked.values()) {
            if (rec.roundedEffect)
                this._syncWindow(rec);
        }
    }

    private _syncAllGlassVisibility(): void {
        for (const rec of this._tracked.values()) {
            if (rec.isWhitelistedGlass || rec.shadowEffect)
                this._syncWindow(rec);
        }
        for (const pop of this._popups.values()) {
            if (pop.blurred)
                this._syncPopupGlass(pop);
        }
    }

    private _syncShadowStacking(): void {
        for (const rec of this._tracked.values()) {
            const { actor, shadowActor } = rec;
            if (!isActorAlive(actor) || !isActorAlive(shadowActor)) continue;
            const parent = actor.get_parent?.();
            if (!parent || shadowActor.get_parent?.() !== parent) continue;
            try { parent.set_child_below_sibling(shadowActor, actor); } catch { /* ignore */ }
        }
    }

    private _untrackWindow(win: any): void {
        this._minimizedSnapshots.delete(win);
        const rec = this._tracked.get(win);
        if (!rec)
            return;
        this._tracked.delete(win);

        for (const { obj, id } of rec.signals) {
            if (isActorAlive(obj)) {
                try { obj.disconnect(id); } catch { /* ignore */ }
            }
        }
        for (const b of rec.shadowBindings) {
            try { b.unbind(); } catch { /* ignore */ }
        }
        rec.shadowBindings = [];
        if (isActorAlive(rec.shadowActor)) {
            try { rec.shadowActor.clear_constraints?.(); } catch { /* ignore */ }
            try {
                if (rec.shadowEffect?.get_actor?.() === rec.shadowActor)
                    rec.shadowActor.remove_effect(rec.shadowEffect);
            } catch { /* ignore */ }
            try { rec.shadowActor.get_parent?.()?.remove_child?.(rec.shadowActor); } catch { /* ignore */ }
            try { rec.shadowActor.destroy(); } catch { /* ignore */ }
        }
        if (rec.roundedEffect && isActorAlive(rec.roundedTarget)) {
            try {
                if (rec.roundedEffect.get_actor?.() === rec.roundedTarget)
                    rec.roundedTarget.remove_effect(rec.roundedEffect);
            } catch { /* ignore */ }
        }
        this._glass.detach(rec.actor);
    }

    /**
     * Stops an in-flight WindowOpen spring before minimize/unminimize takes
     * the actor over (magic lamp or stock ease), so the two never write
     * scale/opacity at once. Translation is left alone: Reveal Desktop
     * owns it and restores it from its own bookkeeping.
     */
    private _cancelWindowSpring(actor: any): void {
        if (!isActorAlive(actor)) return;
        cancelActorMotion(actor);
        actor.set({ scale_x: 1.0, scale_y: 1.0, opacity: 255 });
        actor.set_pivot_point(0, 0);
    }

    // ---- Native Rust Magic Lamp (Single-Commit WM Callback + Sub-Pixel Target + Cross-Monitor) ----
    private _installMagicLampHooks(): void {
        const shellwm = Main.wm?._shellwm ?? global.window_manager;
        if (!shellwm || this._origCompletedMinimize)
            return;

        this._origCompletedMinimize = shellwm.completed_minimize;
        this._origCompletedUnminimize = shellwm.completed_unminimize;
        shellwm.completed_minimize = (_actor: any) => {};
        shellwm.completed_unminimize = (_actor: any) => {};

        this._wmSignals.push({
            obj: global.window_manager,
            id: global.window_manager.connect('minimize', (swm: any, actor: any) => {
                // Capture pre-minimize downsampled snapshot even if Magic Lamp is skipped/disabled!
                const win = actor?.meta_window;
                if (win && isActorAlive(actor) && !this._activeLamps.has(actor)) {
                    this._captureDownsampledSnapshot(win, actor);
                }
                this._cancelWindowSpring(actor);
                if (!this._runMagicLamp(swm, actor, true)) {
                    this._abortLamp(actor, false);
                    this._commitWmOp(swm, actor, true);
                }
            }),
        });
        this._wmSignals.push({
            obj: global.window_manager,
            id: global.window_manager.connect('unminimize', (swm: any, actor: any) => {
                this._cancelWindowSpring(actor);
                if (!this._runMagicLamp(swm, actor, false)) {
                    this._abortLamp(actor, false);
                    if (isActorAlive(actor)) actor.show();
                    this._commitWmOp(swm, actor, false);
                }
            }),
        });
        this._wmSignals.push({
            obj: global.window_manager,
            id: global.window_manager.connect('kill-window-effects', (_swm: any, actor: any) => {
                const warp = this._activeLamps.get(actor);
                if (!warp || warp.finished || warp.wmCompleted) return;
                // Mutter requires synchronous acknowledgement. Keep the visual until
                // the paired reverse signal has had a chance to take ownership.
                warp.wmCompleted = true;
                const oldTimeline = warp.timeline;
                this._commitWmOp(warp.shellwm, actor, warp.minimize);
                GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    if (!warp.finished && warp.timeline === oldTimeline)
                        this._finishLamp(warp, false);
                    return GLib.SOURCE_REMOVE;
                });
            }),
        });
    }

    private _commitWmOp(shellwm: any, actor: any, minimize: boolean): void {
        if (!shellwm || !isActorAlive(actor)) return;
        this._wmCommitCount++;
        try {
            if (minimize)
                this._origCompletedMinimize?.call(shellwm, actor);
            else
                this._origCompletedUnminimize?.call(shellwm, actor);
        } catch { /* ignore */ }
    }

    private _configureLampEffect(
        effect: any,
        win: any,
        actor: any,
        layerX: number,
        layerY: number,
        layerW: number,
        layerH: number,
        minimize: boolean,
    ): void {
        const primary = Main.layoutManager.primaryMonitor;
        const mon = Main.layoutManager.monitors[win.get_monitor?.()] ?? primary;
        const fallback = {
            x: (primary?.x ?? mon?.x ?? 0) + ((primary?.width ?? mon?.width ?? 1440) * 0.5) - 18,
            y: (primary?.y ?? mon?.y ?? 0) + (primary?.height ?? mon?.height ?? 900) - 48,
            width: 37,
            height: 37,
        };
        const icon = this._resolveDockIcon(win) ?? fallback;

        // Pass exact visible Dock icon coordinates relative to the warp layer!
        // `magic_lamp.rs` converges DockSide::Bottom directly onto `(icon_x + icon_w/2, icon_y + icon_h/2)`.
        const relIconX = icon.x - layerX;
        const relIconY = icon.y - layerY;
        const iconW = Math.max(16, icon.width);
        const iconH = Math.max(16, icon.height);

        // The capture includes the CSD shadow margin. Only deform visible
        // pixels, otherwise that transparent margin shortens the neck.
        const frame = win.get_frame_rect();
        const buffer = win.get_buffer_rect();
        const sx = actor.width / Math.max(1, buffer.width);
        const sy = actor.height / Math.max(1, buffer.height);
        const left = Math.max(0, (frame.x - buffer.x) * sx);
        const top = Math.max(0, (frame.y - buffer.y) * sy);
        effect.configure(
            3, // DockSide::Bottom
            false,
            actor.x + left - layerX,
            actor.y + top - layerY,
            Math.max(1, Math.min(actor.width - left, frame.width * sx)),
            Math.max(1, Math.min(actor.height - top, frame.height * sy)),
            relIconX,
            relIconY,
            iconW,
            iconH,
            layerW,
            layerH,
        );

        const iconCenterX = icon.x + icon.width * 0.5;
        const iconCenterY = icon.y + icon.height * 0.5;
        const targetCenterX = layerX + relIconX + iconW * 0.5;
        const targetCenterY = layerY + relIconY + iconH * 0.5;
        const errPx = Math.hypot(targetCenterX - iconCenterX, targetCenterY - iconCenterY);
        this._lastLampTarget = {
            minimize,
            iconCenterX,
            iconCenterY,
            targetCenterX,
            targetCenterY,
            errPx,
            wmCommitCount: this._wmCommitCount,
        };
    }

    private _applyLampProgress(warp: ActiveLampWarp, u: number): void {
        const clamped = Math.max(0.0, Math.min(1.0, u));
        warp.currentU = clamped;
        const split = 0.28;
        const k = clamped <= split ? clamped / split : 1.0;
        const j = clamped > split ? (clamped - split) / (1.0 - split) : 0.0;
        warp.effect.set_progress(k, j);
        // Invalidate both the source capture and the entire swept mesh.
        warp.layer.queue_redraw();
        warp.clone.queue_redraw();
    }

    private _startLampTimeline(warp: ActiveLampWarp, durationMs: number): void {
        if (warp.timeline) {
            try {
                if (warp.newFrameId) warp.timeline.disconnect(warp.newFrameId);
                if (warp.completedId) warp.timeline.disconnect(warp.completedId);
                warp.timeline.stop();
            } catch { /* ignore */ }
            warp.timeline = null;
            warp.newFrameId = 0;
            warp.completedId = 0;
        }
        const tl = new Clutter.Timeline({
            actor: warp.clone,
            duration: Math.max(65, Math.round(durationMs)),
            progress_mode: Clutter.AnimationMode.LINEAR,
        });
        warp.timeline = tl;
        warp.newFrameId = tl.connect('new-frame', () => {
            if (warp.finished || !isActorAlive(warp.clone)) return;
            const p = easeInOut(tl.get_progress());
            const u = warp.startU + (warp.targetU - warp.startU) * p;
            this._applyLampProgress(warp, u);
        });
        warp.completedId = tl.connect('completed', () => {
            this._finishLamp(warp, true);
        });
        tl.start();
    }

    private _finishLamp(warp: ActiveLampWarp, notifyWm: boolean): void {
        if (warp.finished) return;
        warp.finished = true;
        this._activeLamps.delete(warp.actor);

        if (warp.timeline) {
            try {
                if (warp.newFrameId) warp.timeline.disconnect(warp.newFrameId);
                if (warp.completedId) warp.timeline.disconnect(warp.completedId);
                warp.timeline.stop();
            } catch { /* ignore */ }
            warp.timeline = null;
        }
        if (warp.visGuardId && isActorAlive(warp.actor)) {
            try { warp.actor.disconnect(warp.visGuardId); } catch { /* ignore */ }
            warp.visGuardId = 0;
        }
        if (warp.destroyId && isActorAlive(warp.actor)) {
            try { warp.actor.disconnect(warp.destroyId); } catch { /* ignore */ }
            warp.destroyId = 0;
        }
        if (isActorAlive(warp.clone)) {
            try {
                warp.effect?.get_actor?.()?.remove_effect(warp.effect);
            } catch { /* ignore */ }
        }
        if (isActorAlive(warp.layer)) {
            try { warp.layer.destroy(); } catch { /* ignore */ }
        }
        if (!warp.minimize && isActorAlive(warp.actor)) {
            warp.hidingGuard = true;
            try { warp.actor.show(); } catch { /* ignore */ }
            warp.hidingGuard = false;
            this._minimizedSnapshots.delete(warp.win);
            const rec = this._tracked.get(warp.win);
            if (rec) this._syncWindow(rec);
        }
        if (notifyWm && !warp.wmCompleted) {
            warp.wmCompleted = true;
            this._commitWmOp(warp.shellwm, warp.actor, warp.minimize);
            if (this._lastLampTarget)
                this._lastLampTarget.wmCommitCount = this._wmCommitCount;
        }
    }

    private _abortLamp(actor: any, notifyWm: boolean): void {
        const prev = this._activeLamps.get(actor);
        if (prev)
            this._finishLamp(prev, notifyWm);
    }

    private _runMagicLamp(shellwm: any, actor: any, minimize: boolean): boolean {
        if (!this._config.current.enableMagicLamp || !animationsEnabled() || Main.overview.visible) {
            this._lastLampDiag = `skip:cfg=${this._config.current.enableMagicLamp},anim=${animationsEnabled()},ov=${Main.overview.visible}`;
            return false;
        }
        if (!isActorAlive(actor)) {
            this._lastLampDiag = 'skip:dead-actor';
            return false;
        }
        trackActor(actor);
        const win = actor.meta_window;
        if (!win) {
            this._lastLampDiag = 'skip:no-win';
            return false;
        }
        const wt = win.get_window_type?.();
        if (wt !== Meta.WindowType.NORMAL && wt !== Meta.WindowType.DIALOG && wt !== Meta.WindowType.MODAL_DIALOG) {
            this._lastLampDiag = `skip:wt=${wt}`;
            return false;
        }

        // Smooth mid-flight reversal + live icon target refresh (e.g. if Dock icons reordered!)
        const existing = this._activeLamps.get(actor);
        if (existing && !existing.finished && isActorAlive(existing.clone) && isActorAlive(existing.layer)) {
            // Commit the previous pending WM operation exactly once before adopting the new one
            if (!existing.wmCompleted) {
                existing.wmCompleted = true;
                this._commitWmOp(existing.shellwm, actor, existing.minimize);
            }
            existing.shellwm = shellwm;
            existing.minimize = minimize;
            existing.wmCompleted = false;
            existing.hidingGuard = true;
            if (actor.visible) actor.hide();
            existing.hidingGuard = false;

            // Refresh live icon bounds in case Dock reordered/resized mid-animation!
            this._configureLampEffect(
                existing.effect,
                win,
                actor,
                existing.layerX,
                existing.layerY,
                existing.layerW,
                existing.layerH,
                minimize,
            );
            existing.startU = existing.currentU;
            existing.targetU = minimize ? 1.0 : 0.0;
            const rem = Math.max(0.08, Math.abs(existing.targetU - existing.startU));
            const dur = Math.max(65, Math.round(existing.durationMs * Math.sqrt(rem)));
            this._startLampTimeline(existing, dur);
            this._lastLampDiag = `retarget:${minimize ? 'min' : 'unmin'}:${dur}ms`;
            return true;
        }

        const winMon = Main.layoutManager.monitors[win.get_monitor?.()] ?? Main.layoutManager.primaryMonitor;
        const primaryMon = Main.layoutManager.primaryMonitor ?? winMon;
        if (!winMon || actor.width < 2 || actor.height < 2) {
            this._lastLampDiag = `skip:geom=${actor.width}x${actor.height}`;
            return false;
        }

        const effect = createMagicLampEffect();
        if (!effect) {
            this._lastLampDiag = 'skip:no-effect';
            return false;
        }

        // Snapshot window into clean offscreen texture (pause glass so backdrop isn't double-baked)
        const glassFx = this._glass.getEffect(actor);
        const wasGlass = Boolean(glassFx?.enabled);
        const glassFrame = this._tracked.get(win)?.glassFrame;
        const live = wasGlass && glassFrame && glassFrame.w > 1 && glassFrame.h > 1;
        let content: any = null;
        try {
            actor.show();
            if (live) glassFx.enabled = false;
            content = actor.paint_to_content(null);
        } catch (e) {
            this._lastLampDiag = `skip:paint-err=${e}`;
            content = null;
        } finally {
            if (live) glassFx.enabled = true;
        }
        if (!content) {
            if (!this._lastLampDiag.startsWith('skip:paint-err'))
                this._lastLampDiag = 'skip:no-content';
            return false;
        }

        if (minimize) {
            // Save a compact downsampled preview texture for Dock hover preview while minimized
            this._captureDownsampledSnapshot(win, actor, content);
        }
        const trackedRec = this._tracked.get(win);
        if (trackedRec && isActorAlive(trackedRec.shadowActor)) {
            trackedRec.shadowActor.visible = false;
        }

        // Include off-monitor CSD buffers and reserve room for the warped shadow.
        const dockMon = primaryMon ?? winMon;
        const layerX = Math.floor(Math.min(winMon.x, dockMon.x, actor.x)) - 48;
        const layerY = Math.floor(Math.min(winMon.y, dockMon.y, actor.y)) - 48;
        const layerRight = Math.ceil(Math.max(winMon.x + winMon.width, dockMon.x + dockMon.width,
            actor.x + actor.width)) + 48;
        const layerBottom = Math.ceil(Math.max(winMon.y + winMon.height, dockMon.y + dockMon.height,
            actor.y + actor.height)) + 48;
        const layerW = Math.max(1, layerRight - layerX);
        const layerH = Math.max(1, layerBottom - layerY);

        this._configureLampEffect(effect, win, actor, layerX, layerY, layerW, layerH, minimize);

        const layer = new Clutter.Actor({
            name: 'xde-magic-lamp-layer',
            x: layerX,
            y: layerY,
            width: layerW,
            height: layerH,
            reactive: false,
        });
        trackActor(layer);
        const clone = new Clutter.Actor({
            name: 'xde-magic-lamp-clone',
            content,
            x: actor.x - layerX,
            y: actor.y - layerY,
            width: actor.width,
            height: actor.height,
            reactive: false,
        });
        trackActor(clone);
        // Capture the stage before entering the deformation FBO. The clone
        // supplies foreground pixels only, so background changes remain live.
        if (live && glassFrame) {
            const source = new Clutter.Actor({ name: 'xde-lamp-backdrop',
                x: clone.x, y: clone.y, width: actor.width, height: actor.height, reactive: false });
            trackActor(source);
            layer.add_child(source);
            const group = this._glass.createSharedGroup(source, 14);
            const fx = group.attachCapsule(clone, MaterialTier.AdaptiveWindowGlass, glassFrame.radius);
            fx?.set_clip_rect?.(glassFrame.x, glassFrame.y, glassFrame.w, glassFrame.h);
        }
        const surface = new Clutter.Actor({ name: 'xde-warp-surface', width: layerW, height: layerH, reactive: false });
        surface.add_child(clone);
        const target = new Clutter.Actor({ width: layerW, height: layerH });
        target.add_effect_with_name('xde-warp-output', new WarpTarget());
        target.add_child(surface);
        layer.add_child(target);
        const dock = this._dockActor();
        if (dock?.get_parent?.() === Main.uiGroup)
            Main.uiGroup.insert_child_below(layer, dock);
        else if (global.top_window_group?.get_parent?.() === Main.uiGroup)
            Main.uiGroup.insert_child_above(layer, global.top_window_group);
        else
            Main.uiGroup.add_child(layer);

        const baseDur = Math.max(240, this._config.current.magicLampDuration || 360);
        const warp: ActiveLampWarp = {
            actor,
            win,
            shellwm,
            layer,
            layerX,
            layerY,
            layerW,
            layerH,
            clone,
            effect,
            timeline: null,
            newFrameId: 0,
            completedId: 0,
            visGuardId: 0,
            destroyId: 0,
            hidingGuard: false,
            minimize,
            wmCompleted: false,
            currentU: minimize ? 0.0 : 1.0,
            startU: minimize ? 0.0 : 1.0,
            targetU: minimize ? 1.0 : 0.0,
            durationMs: baseDur,
            finished: false,
        };

        warp.visGuardId = actor.connect('notify::visible', () => {
            if (warp.hidingGuard || warp.finished) return;
            warp.hidingGuard = true;
            if (isActorAlive(actor) && actor.visible) actor.hide();
            warp.hidingGuard = false;
        });
        warp.destroyId = actor.connect('destroy', () => {
            this._finishLamp(warp, false);
        });

        warp.hidingGuard = true;
        actor.hide();
        warp.hidingGuard = false;

        this._activeLamps.set(actor, warp);
        this._lastLampDiag = `started:${minimize ? 'min' : 'unmin'}:${baseDur}ms`;
        surface.add_effect_with_name('xde-magic-lamp', effect);
        this._applyLampProgress(warp, warp.startU);
        this._startLampTimeline(warp, baseDur);
        return true;
    }

    public destroy(): void {
        if (this._screenLockId && Main.screenShield) {
            try { Main.screenShield.disconnect(this._screenLockId); } catch { /* ignore */ }
            this._screenLockId = 0;
        }
        this._minimizedSnapshots.clear();

        for (const warp of [...this._activeLamps.values()]) {
            this._finishLamp(warp, true);
        }
        this._activeLamps.clear();

        if (Main.wm) {
            if (this._origShouldAnimateActor) {
                Main.wm._shouldAnimateActor = this._origShouldAnimateActor;
                this._origShouldAnimateActor = null;
            }
            if (this._origPrepareAnimInfo) {
                Main.wm._prepareAnimationInfo = this._origPrepareAnimInfo;
                this._origPrepareAnimInfo = null;
            }
            if (this._origSizeChangedWindow) {
                Main.wm._sizeChangedWindow = this._origSizeChangedWindow;
                this._origSizeChangedWindow = null;
            }
            const shellwm = Main.wm._shellwm ?? global.window_manager;
            if (shellwm && this._origCompletedMinimize) {
                shellwm.completed_minimize = this._origCompletedMinimize;
                this._origCompletedMinimize = null;
            }
            if (shellwm && this._origCompletedUnminimize) {
                shellwm.completed_unminimize = this._origCompletedUnminimize;
                this._origCompletedUnminimize = null;
            }
        }
        for (const u of this._unsubs) u();
        this._unsubs = [];
        for (const { obj, id } of this._wmSignals) {
            if (isActorAlive(obj)) {
                try { obj.disconnect(id); } catch { /* ignore */ }
            }
        }
        this._wmSignals = [];
        for (const [win, id] of this._exitTracked.entries()) {
            try { win.disconnect(id); } catch { /* ignore */ }
        }
        this._exitTracked.clear();
        for (const snap of this._activeSnapshots) {
            cancelActorMotion(snap);
            if (isActorAlive(snap)) snap.destroy();
        }
        this._activeSnapshots.clear();
        for (const rec of this._tracked.values())
            this._cancelWindowSpring(rec.actor);
        for (const win of [...this._popups.keys()]) {
            this._untrackPopupWindow(win);
        }
        this._popups.clear();
        for (const win of [...this._tracked.keys()]) {
            this._untrackWindow(win);
        }
        this._tracked.clear();
    }
}
