import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { isActorAlive, trackActor } from '../core/actorSafe.js';
import { ConfigManager, GlassClarityMode, MaterialTier } from '../core/config.js';
import { createBackdropCapture, createGlassEffect } from '../core/native.js';

export interface GlassOptions {
    tier: MaterialTier;
    cornerRadius: number;
    cornersTop?: boolean;
    cornersBottom?: boolean;
    interactivePointer?: boolean;
    blurRadiusOverride?: number;
    paintForeground?: boolean;
}

interface ManagedGlass {
    target: any;
    effect: any;
    signals: Array<{ obj: any; id: number }>;
    pointerActive: boolean;
    /** Explicit blur radius the surface asked for, before the tint multiplier. */
    baseBlurRadius?: number;
    /** Last scale factor pushed to the effect; allocation notifies are frequent. */
    lastScale?: number;
    /**
     * Clarity/tint changed while the actor was unmapped and has not been
     * pushed to the effect yet. Flushed on notify::mapped (attach surfaces)
     * or on the next visible syncWindowGlass call (window surfaces).
     */
    clarityDirty?: boolean;
    /** syncWindowGlass: last clip/radius/scale key pushed to the effect. */
    windowKey?: string;
    /** syncWindowGlass: last opacity factor pushed to the effect. */
    windowOpacity?: number;
}

/**
 * macOS 27 continuous glass tint -> backdrop blur multiplier, piecewise linear
 * through the legacy preset points: ultra-clear (0) keeps the old clear 0.45x,
 * the balanced default (0.35) is 1.0x, and fully tinted (1) reaches 1.9x
 * (the old frosted step sat at 1.48x, i.e. tint ~0.75 maps to ~1.55x now).
 */
export function glassTintBlurMultiplier(tint: number): number {
    const t = Math.max(0, Math.min(1, Number.isFinite(tint) ? tint : 0.35));
    if (t <= 0.35)
        return 0.78 + (1.0 - 0.78) * (t / 0.35);
    return 1.0 + (1.9 - 1.0) * ((t - 0.35) / 0.65);
}

/**
 * Shared Backdrop Group for frameless multi-capsule overlays (macOS 27 Control Center).
 * Captures the live screen behind `parentActor` ONCE per frame into a sharp + Kawase pyramid.
 */
export class SharedBackdropGroup {
    private _capture: any | null = null;
    private _parentActor: any;
    private _captureActor: any;
    private _glass: GlassManager;
    private _children = new Map<any, {
        effect: any;
        signals: Array<{ obj: any; id: number }>;
        /** Last offset/scale pushed to the effect (damage-avoidance cache). */
        offX?: number;
        offY?: number;
        scale?: number;
    }>();
    private _syncSignals: Array<{ obj: any; id: number }> = [];
    private _baseBlur: number;
    /** Last clarity key actually applied; identical re-applies are skipped. */
    private _clarityKey: string | null = null;
    /** Clarity change deferred while the parent was unmapped. */
    private _pendingClarity: { mode: GlassClarityMode; tint?: number } | null = null;
    private _lastMapped = false;
    private _lastCaptureScale = 0;

    constructor(glass: GlassManager, parentActor: any, blurRadius = 12.0, captureActor: any = parentActor) {
        this._glass = glass;
        this._parentActor = parentActor;
        this._captureActor = captureActor ?? parentActor;
        this._baseBlur = blurRadius;
        trackActor(parentActor);
        try { parentActor.set_offscreen_redirect?.(0 as any); } catch { /* ignore */ }
        if (this._captureActor !== parentActor) {
            trackActor(this._captureActor);
            try { this._captureActor.set_offscreen_redirect?.(0 as any); } catch { /* ignore */ }
        }

        const scale = glass.scaleFactor();
        this._capture = createBackdropCapture(blurRadius, scale);
        if (this._capture) {
            this._captureActor.add_effect_with_name('xde-shared-capture', this._capture);
            const syncParent = () => this.syncAll();
            for (const sig of ['notify::allocation', 'notify::mapped']) {
                try {
                    this._syncSignals.push({ obj: parentActor, id: parentActor.connect(sig, syncParent) });
                } catch { /* ignore */ }
            }
            this.syncAll();
        }
    }

    public setClarity(mode: GlassClarityMode, tint?: number): void {
        const key = `${mode}/${tint ?? ''}`;
        if (key === this._clarityKey && !this._pendingClarity)
            return;
        // Unmapped groups paint nothing; pushing setters now would queue
        // repaints and invalidate the capture pyramid for a surface nobody
        // sees (e.g. dragging the tint slider while NC is closed). Defer to
        // the next mapped syncAll; children attach with current values.
        if (isActorAlive(this._parentActor) && !this._parentActor.mapped) {
            this._pendingClarity = { mode, tint };
            return;
        }
        this._pendingClarity = null;
        this._clarityKey = key;
        const mult = tint !== undefined
            ? glassTintBlurMultiplier(tint)
            : mode === GlassClarityMode.UltraClear ? 0.78
            : mode === GlassClarityMode.Frosted ? 1.48 : 1.0;
        this._capture?.set_blur_radius?.(Math.max(2.0, this._baseBlur * mult));
        for (const entry of this._children.values()) {
            entry.effect?.set_clarity_mode?.(mode);
            // Native continuous-tint setter (bridge); absent on older builds.
            if (tint !== undefined)
                entry.effect?.set_tint_amount?.(tint);
        }
    }

    /**
     * Freeze/thaw the shared backdrop capture (mirrors the standalone
     * GlassManager.setLiveInput). While frozen the native capture reuses
     * its last pyramid instead of re-blitting every paint; thawing
     * invalidates so the next paint recaptures the live backdrop.
     */
    public setLiveInput(live: boolean): void {
        try {
            this._capture?.set_live_input?.(live);
            if (live)
                this._capture?.invalidate?.();
        } catch { /* ignore */ }
    }

    public get effects(): any[] {
        return [...this._children.values()].map(c => c.effect);
    }

    public attachCapsule(
        target: any,
        tier: MaterialTier,
        cornerRadius: number,
        _interactivePointer = false,
    ): any | null {
        if (!isActorAlive(target) || this._children.has(target))
            return this._children.get(target)?.effect ?? null;

        if (!this._capture) {
            return this._glass.attach(target, { tier, cornerRadius, interactivePointer: false });
        }

        const scale = this._glass.scaleFactor();
        const effect = createGlassEffect(tier, cornerRadius, scale, this._glass.clarityMode());
        effect.set_tint_amount?.(this._glass.effectiveTint());
        effect.set_paint_foreground?.(true);
        // Prevent Mutter's AUTOMATIC_FOR_OPACITY from redirecting fading menus/popovers
        // into an empty RGBA(0,0,0,0) offscreen FBO during open/close animations.
        try { target.set_offscreen_redirect?.(0 as any); } catch { /* ignore */ }
        target.add_effect_with_name('xde-glass', effect);

        const signals: Array<{ obj: any; id: number }> = [];
        const syncOne = () => this._syncChild(target, effect);
        for (const sig of ['notify::allocation', 'notify::mapped']) {
            try {
                signals.push({ obj: target, id: target.connect(sig, syncOne) });
            } catch { /* ignore */ }
        }
        signals.push({
            obj: target,
            id: target.connect('destroy', () => this.detachCapsule(target, true)),
        });

        target.add_style_class_name?.('xde-glass-surface');
        this._children.set(target, { effect, signals });
        syncOne();
        return effect;
    }

    private _syncChild(target: any, effect: any): void {
        if (!isActorAlive(target) || !isActorAlive(this._parentActor))
            return;
        let ox = 0;
        let oy = 0;
        if (target.mapped && target.has_allocation?.() && this._parentActor.has_allocation?.()) {
            const [px, py] = this._parentActor.get_transformed_position();
            const [tx, ty] = target.get_transformed_position();
            ox = tx - px;
            oy = ty - py;
        }
        // Parent allocation notifies fire per frame during open/close morphs,
        // but a capsule that moves with its parent keeps the same relative
        // offset. Skip the GIR setter calls (and the C-side epsilon check /
        // potential queue_repaint) when nothing actually changed.
        const entry = this._children.get(target);
        const scale = this._glass.scaleFactor();
        if (entry && entry.offX === ox && entry.offY === oy && entry.scale === scale)
            return;
        if (entry) {
            entry.offX = ox;
            entry.offY = oy;
            entry.scale = scale;
        }
        effect.set_scale_factor?.(scale);
        effect.set_shared_backdrop?.(this._capture, ox, oy);
    }

    /**
     * Re-sync child offsets after parent allocation/mapped changes.
     *
     * Damage note: this used to invalidate the capture pyramid on EVERY
     * sync, which defeated the native partial-blit path (have_capture=false
     * forces a full backdrop blit + full Kawase blur on the next paint).
     * The native capture already recaptures correctly on its own: geometry
     * changes fail its same-surface identity check, and backdrop changes
     * arrive as redraw-clip damage that it blits partially. So only
     * invalidate when the backdrop may have changed without damage reaching
     * us — the unmapped->mapped transition — or when forced by
     * GlassManager.invalidateAllCaches (overview enter/exit).
     */
    public syncAll(forceInvalidate = false): void {
        if (!isActorAlive(this._parentActor))
            return;
        const mapped = Boolean(this._parentActor.mapped);
        if (this._captureActor !== this._parentActor && isActorAlive(this._captureActor)) {
            this._captureActor.visible = mapped;
            if (mapped) {
                this._captureActor.set_position(this._parentActor.x, this._parentActor.y);
                this._captureActor.set_size(this._parentActor.width, this._parentActor.height);
                this._captureActor.translation_x = this._parentActor.translation_x;
                this._captureActor.translation_y = this._parentActor.translation_y;
            }
        }
        if (mapped && this._pendingClarity) {
            const pending = this._pendingClarity;
            this.setClarity(pending.mode, pending.tint);
        }
        const scale = this._glass.scaleFactor();
        if (scale !== this._lastCaptureScale) {
            this._lastCaptureScale = scale;
            this._capture?.set_scale_factor?.(scale);
        }
        // Forced invalidation while unmapped is redundant: the map
        // transition below invalidates before the next paint anyway.
        if (mapped && (forceInvalidate || !this._lastMapped))
            this._capture?.invalidate?.();
        this._lastMapped = mapped;
        for (const [target, entry] of this._children) {
            this._syncChild(target, entry.effect);
        }
    }

    public detachCapsule(target: any, fromDestroy = false): void {
        const entry = this._children.get(target);
        if (!entry) return;
        this._children.delete(target);
        for (const { obj, id } of entry.signals) {
            if (isActorAlive(obj)) {
                try { obj.disconnect(id); } catch { /* ignore */ }
            }
        }
        try { entry.effect?.clear_shared_backdrop?.(); } catch { /* ignore */ }
        if (!fromDestroy && isActorAlive(target)) {
            try {
                if (entry.effect?.get_actor?.() === target)
                    target.remove_effect(entry.effect);
            } catch { /* ignore */ }
            try { target.remove_style_class_name?.('xde-glass-surface'); } catch { /* ignore */ }
        }
    }

    public destroy(): void {
        for (const t of [...this._children.keys()]) this.detachCapsule(t, false);
        this._children.clear();
        for (const { obj, id } of this._syncSignals) {
            if (isActorAlive(obj)) {
                try { obj.disconnect(id); } catch { /* ignore */ }
            }
        }
        this._syncSignals = [];
        if (isActorAlive(this._captureActor) && this._capture) {
            try {
                if (this._capture.get_actor?.() === this._captureActor)
                    this._captureActor.remove_effect(this._capture);
            } catch { /* ignore */ }
        }
        this._capture = null;
    }
}

/**
 * Unified Liquid Glass v6 Surface Manager (Mutter 18 Hardware Cogl Blit).
 * Zero hover-brightening motion churn; zero `Clutter.Clone` ghosting.
 */
export class GlassManager {
    private _surfaces = new Map<any, ManagedGlass>();
    private _sharedGroups = new Set<SharedBackdropGroup>();
    private _config: ConfigManager;
    private _unsubConfig: () => void;
    /**
     * Last clarity key pushed to surfaces. ConfigManager emits on EVERY key
     * change (softness slider, dock toggles, ...), so without this guard
     * dragging an unrelated slider re-pushed clarity setters to every glass
     * surface per motion event. Surfaces attach with current values, so
     * seeding the key from the initial config is safe.
     */
    private _clarityKey: string;

    constructor(config: ConfigManager) {
        this._config = config;
        this._clarityKey = `${config.current.glassClarityMode}/${this.effectiveTint()}`;
        this._unsubConfig = config.onChange((cfg) =>
            this._applyClarityToAll(cfg.glassClarityMode, cfg.glassTint));
    }

    public scaleFactor(): number {
        try {
            return Math.max(1.0, St.ThemeContext.get_for_stage(global.stage).scale_factor);
        } catch {
            return 1.0;
        }
    }

    public clarityMode(): GlassClarityMode {
        return this._config.current.glassClarityMode;
    }

    /**
     * Tint handed to the native effect. Reduce-transparency stays fully opaque
     * (clarity mode Opaque + tint pinned to 1) regardless of the slider.
     */
    public effectiveTint(): number {
        return this.clarityMode() === GlassClarityMode.Opaque
            ? 1.0
            : this._config.current.glassTint;
    }

    /** A separate sibling blurs the stage around the panel and in card gaps.
     * Places a clean `captureAnchor` BELOW the feathered `halo` so `XdeBackdropCapture`
     * always captures unblurred live stage pixels (for crisp edge refraction and flicker-free
     * animations) while `halo` renders the full ambient frosted surround behind gaps. */
    public addPanelSurround(overlay: any, root: any, fadeActor = root, blurRadius = 22, insetX = 0): any {
        const pad = 116;
        const captureAnchor = new St.Widget({ reactive: false, visible: false });
        const halo = new St.Widget({ reactive: false, visible: false });
        try { captureAnchor.set_offscreen_redirect?.(0 as any); } catch { /* ignore */ }
        try { halo.set_offscreen_redirect?.(0 as any); } catch { /* ignore */ }
        overlay.insert_child_below(halo, root);
        overlay.insert_child_below(captureAnchor, halo);
        trackActor(captureAnchor);
        trackActor(halo);
        const fx = this.attach(halo, {
            tier: MaterialTier.FrostedLiquidGlass, cornerRadius: 0,
            paintForeground: false, blurRadiusOverride: blurRadius,
        });
        const sync = () => {
            if (!isActorAlive(root)) return;
            const mapped = Boolean(root.mapped);
            if (isActorAlive(captureAnchor)) {
                captureAnchor.visible = mapped;
                if (mapped) {
                    captureAnchor.set_position(root.x, root.y);
                    captureAnchor.set_size(root.width, root.height);
                    captureAnchor.translation_x = root.translation_x;
                    captureAnchor.translation_y = root.translation_y;
                }
            }
            if (!isActorAlive(halo) || !fx?.set_feather) return;
            halo.visible = mapped && this.clarityMode() !== GlassClarityMode.Opaque;
            if (!halo.visible) return;
            const visW = Math.max(1, root.width - 2 * insetX);
            halo.set_position(root.x + insetX - pad, root.y - pad);
            halo.set_size(visW + 2 * pad, root.height + 2 * pad);
            halo.translation_x = root.translation_x;
            halo.translation_y = root.translation_y;
            halo.opacity = fadeActor.opacity;
        };
        if (fx?.set_feather)
            fx.set_feather(pad);
        for (const prop of ['mapped', 'allocation', 'translation-x', 'translation-y'])
            root.connect('notify::' + prop, sync);
        fadeActor.connect('notify::opacity', sync);
        const unsubscribe = this._config.onChange(sync);
        halo.connect('destroy', unsubscribe);
        return captureAnchor;
    }

    public pointerSheenEnabled(): boolean {
        return false;
    }

    private _applyClarityToEntry(entry: ManagedGlass, mode: GlassClarityMode, effective: number): void {
        // Nearest legacy step still goes to the native clarity mode; the
        // continuous value rides along for builds that support it.
        entry.effect?.set_clarity_mode?.(mode);
        entry.effect?.set_tint_amount?.(effective);
        if (entry.baseBlurRadius !== undefined)
            entry.effect?.set_blur_radius?.(Math.max(2.0,
                entry.baseBlurRadius * glassTintBlurMultiplier(effective)));
        entry.clarityDirty = false;
    }

    private _applyClarityToAll(mode: GlassClarityMode, tint: number): void {
        const effective = mode === GlassClarityMode.Opaque ? 1.0 : tint;
        const key = `${mode}/${effective}`;
        if (key === this._clarityKey)
            return;
        this._clarityKey = key;
        for (const entry of this._surfaces.values()) {
            // Unmapped surfaces (closed CC/NC/launcher/menus, minimized
            // windows) paint nothing: defer instead of queueing repaints and
            // invalidating pyramids nobody sees. Flushed when they map /
            // next sync visible; see ManagedGlass.clarityDirty.
            if (isActorAlive(entry.target) && entry.target.mapped)
                this._applyClarityToEntry(entry, mode, effective);
            else
                entry.clarityDirty = true;
        }
        for (const grp of this._sharedGroups) {
            grp.setClarity(mode, effective);
        }
    }

    public createSharedGroup(parentActor: any, blurRadius = 12.0, captureActor?: any): SharedBackdropGroup {
        const grp = new SharedBackdropGroup(this, parentActor, blurRadius, captureActor);
        grp.setClarity(this.clarityMode(), this.effectiveTint());
        this._sharedGroups.add(grp);
        parentActor.connect('destroy', () => {
            this._sharedGroups.delete(grp);
            grp.destroy();
        });
        return grp;
    }

    public getEffect(target: any): any | null {
        return this._surfaces.get(target)?.effect ?? null;
    }

    /**
     * Actively invalidates cached backdrop pyramids (e.g., on Overview
     * enter/exit or monitor change). Only mapped surfaces: invalidating a
     * hidden surface just forces a full backdrop blit on its next show,
     * while the damage clip that accompanies mapping already refreshes the
     * region through the native partial-blit path (shared groups also
     * invalidate on their unmapped->mapped transition in syncAll).
     */
    public invalidateAllCaches(): void {
        for (const [actor, entry] of this._surfaces) {
            if (this._frozen.has(actor)) continue;
            if (!isActorAlive(actor) || !actor.mapped) continue;
            try { entry.effect?.invalidate_cache?.(); } catch { /* ignore */ }
        }
        for (const grp of this._sharedGroups) {
            try { grp.syncAll(true); } catch { /* ignore */ }
        }
    }

    private _frozen = new WeakSet<object>();

    public setLiveInput(target: any, live: boolean): void {
        const fx = this._surfaces.get(target)?.effect;
        if (fx) {
            try {
                fx.set_live_input?.(live);
                if (live) this._frozen.delete(target);
                else this._frozen.add(target);
                if (live) fx.invalidate_cache?.();
            } catch { /* ignore */ }
            return;
        }
        // Shared-backdrop parents (CC/NC roots) have no standalone surface;
        // freeze/thaw their capture instead.
        for (const grp of this._sharedGroups) {
            if ((grp as any)._parentActor === target)
                grp.setLiveInput(live);
        }
    }

    public attach(target: any, opts: GlassOptions): any | null {
        if (!isActorAlive(target))
            return null;
        if (this._surfaces.has(target))
            return this._surfaces.get(target)?.effect ?? null;

        const scale = this.scaleFactor();
        const effect = createGlassEffect(opts.tier, opts.cornerRadius, scale, this.clarityMode());
        effect.set_tint_amount?.(this.effectiveTint());
        effect.set_paint_foreground?.(opts.paintForeground ?? true);

        if (typeof effect.set_corners === 'function')
            effect.set_corners(opts.cornersTop ?? true, opts.cornersBottom ?? true);
        if (opts.blurRadiusOverride !== undefined && typeof effect.set_blur_radius === 'function')
            effect.set_blur_radius(Math.max(2.0,
                opts.blurRadiusOverride * glassTintBlurMultiplier(this.effectiveTint())));

        // Prevent Mutter's AUTOMATIC_FOR_OPACITY from redirecting fading menus/popovers
        // into an empty RGBA(0,0,0,0) offscreen FBO during open/close animations.
        try { target.set_offscreen_redirect?.(0 as any); } catch { /* ignore */ }
        target.add_effect_with_name('xde-glass', effect);

        const entry: ManagedGlass = {
            target,
            effect,
            signals: [],
            pointerActive: false,
            baseBlurRadius: opts.blurRadiusOverride,
            lastScale: scale,
        };
        const syncScale = () => {
            if (!isActorAlive(target)) return;
            // Allocation notifies fire per frame during morph animations;
            // the scale factor only changes on monitor/scale changes.
            const s = this.scaleFactor();
            if (s !== entry.lastScale) {
                entry.lastScale = s;
                effect.set_scale_factor?.(s);
            }
            // Flush a clarity change that was deferred while unmapped.
            if (entry.clarityDirty && target.mapped)
                this._applyClarityToEntry(entry, this.clarityMode(), this.effectiveTint());
        };
        for (const sig of ['notify::mapped', 'notify::allocation']) {
            try { entry.signals.push({ obj: target, id: target.connect(sig, syncScale) }); } catch { /* ignore */ }
        }
        entry.signals.push({
            obj: target,
            id: target.connect('destroy', () => this.detach(target, true)),
        });

        target.add_style_class_name?.('xde-glass-surface');
        this._surfaces.set(target, entry);
        return effect;
    }

    /**
     * Direct-attached Liquid Glass backdrop for whitelisted GTK3/GTK4/Libadwaita windows
     * AND Wayland right-click/dropdown menus (`FrostedLiquidGlass`).
     * Ensures `xde-glass` always sits BEFORE `xde-rounded-corners` so it blits the real Stage FB!
     */
    public syncWindowGlass(
        windowActor: any,
        clipX: number,
        clipY: number,
        clipW: number,
        clipH: number,
        cornerRadius: number,
        visible: boolean,
        tier: MaterialTier = MaterialTier.AdaptiveWindowGlass,
    ): void {
        if (!isActorAlive(windowActor))
            return;

        let entry = this._surfaces.get(windowActor);
        if (!visible || clipW < 10 || clipH < 10 || Main.overview.visible) {
            if (entry && entry.windowOpacity !== 0.0) {
                entry.windowOpacity = 0.0;
                entry.effect?.set_opacity_factor?.(0.0);
            }
            return;
        }

        const scale = this.scaleFactor();
        if (!entry) {
            const effect = createGlassEffect(tier, cornerRadius, scale, this.clarityMode());
            effect.set_tint_amount?.(this.effectiveTint());
            effect.set_paint_foreground?.(true);

            // Guarantee xde-glass runs BEFORE xde-rounded-corners so glass blits the Stage FB!
            const existingRounded = windowActor.get_effect?.('xde-rounded-corners');
            if (existingRounded) {
                try { windowActor.remove_effect(existingRounded); } catch { /* ignore */ }
            }
            windowActor.add_effect_with_name('xde-glass', effect);
            if (existingRounded) {
                try { windowActor.add_effect_with_name('xde-rounded-corners', existingRounded); } catch { /* ignore */ }
            }

            const signals = [
                { obj: windowActor, id: windowActor.connect('destroy', () => this.detach(windowActor, true)) },
            ];
            entry = {
                target: windowActor,
                effect,
                signals,
                pointerActive: false,
            };
            this._surfaces.set(windowActor, entry);
        }

        // Window surfaces have no notify::mapped hook; flush a clarity
        // change deferred while the window was minimized/unmapped here.
        if (entry.clarityDirty)
            this._applyClarityToEntry(entry, this.clarityMode(), this.effectiveTint());

        // windowPolish re-syncs on focus/allocation/size events; when the
        // geometry key is unchanged the four setters below would only hit
        // the C-side epsilon guards. Skip the GIR calls entirely.
        const key = `${clipX}/${clipY}/${clipW}/${clipH}/${cornerRadius}/${scale}`;
        if (entry.windowKey === key && entry.windowOpacity === 1.0)
            return;
        entry.windowKey = key;
        entry.windowOpacity = 1.0;
        entry.effect.set_opacity_factor?.(1.0);
        entry.effect.set_scale_factor?.(scale);
        entry.effect.set_corner_radius?.(cornerRadius);
        entry.effect.set_clip_rect?.(clipX, clipY, clipW, clipH);
    }

    public detach(target: any, fromDestroy = false): void {
        const entry = this._surfaces.get(target);
        if (!entry)
            return;
        this._surfaces.delete(target);

        for (const { obj, id } of entry.signals) {
            if (isActorAlive(obj)) {
                try { obj.disconnect(id); } catch { /* ignore */ }
            }
        }
        if (!fromDestroy && isActorAlive(target)) {
            try {
                if (entry.effect?.get_actor?.() === target)
                    target.remove_effect(entry.effect);
            } catch { /* ignore */ }
            try { target.remove_style_class_name?.('xde-glass-surface'); } catch { /* ignore */ }
        }
    }

    public destroy(): void {
        this._unsubConfig();
        for (const grp of [...this._sharedGroups]) grp.destroy();
        this._sharedGroups.clear();
        for (const target of [...this._surfaces.keys()]) this.detach(target);
        this._surfaces.clear();
    }
}
