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
}

/**
 * Shared Backdrop Group for frameless multi-capsule overlays (macOS 27 Control Center).
 * Captures the live screen behind `parentActor` ONCE per frame into a sharp + Kawase pyramid.
 */
export class SharedBackdropGroup {
    private _capture: any | null = null;
    private _parentActor: any;
    private _glass: GlassManager;
    private _children = new Map<any, { effect: any; signals: Array<{ obj: any; id: number }> }>();
    private _syncSignals: Array<{ obj: any; id: number }> = [];
    private _baseBlur: number;

    constructor(glass: GlassManager, parentActor: any, blurRadius = 12.0) {
        this._glass = glass;
        this._parentActor = parentActor;
        this._baseBlur = blurRadius;
        trackActor(parentActor);

        const scale = glass.scaleFactor();
        this._capture = createBackdropCapture(blurRadius, scale);
        if (this._capture) {
            parentActor.add_effect_with_name('xde-shared-capture', this._capture);
            const syncParent = () => this.syncAll();
            for (const sig of ['notify::allocation', 'notify::mapped']) {
                try {
                    this._syncSignals.push({ obj: parentActor, id: parentActor.connect(sig, syncParent) });
                } catch { /* ignore */ }
            }
            this.syncAll();
        }
    }

    public setClarity(mode: GlassClarityMode): void {
        const mult = mode === GlassClarityMode.UltraClear ? 0.45
            : mode === GlassClarityMode.Frosted ? 1.48 : 1.0;
        this._capture?.set_blur_radius?.(Math.max(2.0, this._baseBlur * mult));
        for (const entry of this._children.values()) {
            entry.effect?.set_clarity_mode?.(mode);
        }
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
        effect.set_paint_foreground?.(true);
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
        effect.set_scale_factor?.(this._glass.scaleFactor());
        effect.set_shared_backdrop?.(this._capture, ox, oy);
    }

    public syncAll(): void {
        if (!isActorAlive(this._parentActor))
            return;
        this._capture?.set_scale_factor?.(this._glass.scaleFactor());
        this._capture?.invalidate?.();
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
        if (isActorAlive(this._parentActor) && this._capture) {
            try {
                if (this._capture.get_actor?.() === this._parentActor)
                    this._parentActor.remove_effect(this._capture);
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

    constructor(config: ConfigManager) {
        this._config = config;
        this._unsubConfig = config.onChange((cfg) => this._applyClarityToAll(cfg.glassClarityMode));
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

    public pointerSheenEnabled(): boolean {
        return false;
    }

    private _applyClarityToAll(mode: GlassClarityMode): void {
        for (const entry of this._surfaces.values()) {
            entry.effect?.set_clarity_mode?.(mode);
        }
        for (const grp of this._sharedGroups) {
            grp.setClarity(mode);
        }
    }

    public createSharedGroup(parentActor: any, blurRadius = 12.0): SharedBackdropGroup {
        const grp = new SharedBackdropGroup(this, parentActor, blurRadius);
        grp.setClarity(this.clarityMode());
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

    /** Actively invalidates every cached backdrop pyramid (e.g., on Overview enter/exit or monitor change). */
    public invalidateAllCaches(): void {
        for (const [actor, entry] of this._surfaces) {
            if (this._frozen.has(actor)) continue;
            try { entry.effect?.invalidate_cache?.(); } catch { /* ignore */ }
        }
        for (const grp of this._sharedGroups) {
            try { grp.syncAll(); } catch { /* ignore */ }
        }
    }

    private _frozen = new WeakSet<object>();

    public setLiveInput(target: any, live: boolean): void {
        const fx = this._surfaces.get(target)?.effect;
        if (!fx) return;
        try {
            fx.set_live_input?.(live);
            if (live) this._frozen.delete(target);
            else this._frozen.add(target);
            if (live) fx.invalidate_cache?.();
        } catch { /* ignore */ }
    }

    public attach(target: any, opts: GlassOptions): any | null {
        if (!isActorAlive(target))
            return null;
        if (this._surfaces.has(target))
            return this._surfaces.get(target)?.effect ?? null;

        const scale = this.scaleFactor();
        const effect = createGlassEffect(opts.tier, opts.cornerRadius, scale, this.clarityMode());
        effect.set_paint_foreground?.(opts.paintForeground ?? true);

        if (typeof effect.set_corners === 'function')
            effect.set_corners(opts.cornersTop ?? true, opts.cornersBottom ?? true);
        if (opts.blurRadiusOverride !== undefined && typeof effect.set_blur_radius === 'function')
            effect.set_blur_radius(opts.blurRadiusOverride);

        target.add_effect_with_name('xde-glass', effect);

        const signals: Array<{ obj: any; id: number }> = [];
        const syncScale = () => {
            if (!isActorAlive(target)) return;
            effect.set_scale_factor?.(this.scaleFactor());
        };
        for (const sig of ['notify::mapped', 'notify::allocation']) {
            try { signals.push({ obj: target, id: target.connect(sig, syncScale) }); } catch { /* ignore */ }
        }
        signals.push({
            obj: target,
            id: target.connect('destroy', () => this.detach(target, true)),
        });

        const entry: ManagedGlass = {
            target,
            effect,
            signals,
            pointerActive: false,
        };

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
            entry?.effect?.set_opacity_factor?.(0.0);
            return;
        }

        const scale = this.scaleFactor();
        if (!entry) {
            const effect = createGlassEffect(tier, cornerRadius, scale, this.clarityMode());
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
