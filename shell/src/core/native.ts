import type XdeNamespace from 'gi://Xde';
import Shell from 'gi://Shell';
import { GlassClarityMode, MaterialTier } from './config.js';

/**
 * @deprecated Superseded by the TS spring table in core/springTable.ts
 * (SPRINGS + springValue/springSettleMs), which the shell now uses so the
 * Softness setting can rescale damping live. The native Rust presets in
 * crates/xde-core-native/src/spring.rs have no shell callers left and can
 * be deleted in a later cleanup; these wrappers stay only so any external
 * reference keeps compiling until then.
 */
export const enum SpringPreset {
    ControlCenterOpen = 0,
    ControlCenterClose = 1,
    PopoverSnap = 2,
    PopoverDissolve = 3,
    SpotlightFan = 4,
    NotificationSlide = 5,
    AppsBloom = 6,
    RevealDesktop = 7,
    DockBounce = 8,
}

let cachedXde: typeof XdeNamespace | null | undefined = undefined;

export async function loadNativeXde(): Promise<typeof XdeNamespace | null> {
    if (cachedXde !== undefined)
        return cachedXde;
    try {
        const mod = await import('gi://Xde');
        cachedXde = mod.default;
        console.log('[XDE] Native Rust+C v3 engine (Xde-1.0.typelib) loaded.');
    } catch (e) {
        cachedXde = null;
        console.warn(`[XDE] Native Xde-1.0 typelib unavailable, using Shell.BlurEffect fallback: ${e}`);
    }
    return cachedXde;
}

export function getNativeXde(): typeof XdeNamespace | null {
    return cachedXde ?? null;
}

/** Creates a native Rust+C Liquid Glass v3 Carved-Center effect (or Shell.BlurEffect fallback). */
export function createGlassEffect(
    tier: MaterialTier,
    cornerRadius: number,
    scaleFactor: number,
    clarity: GlassClarityMode = GlassClarityMode.BalancedClear,
): any {
    const xde = getNativeXde();
    if (xde) {
        const fx = xde.GlassEffect.new(tier);
        if (typeof fx.set_clarity_mode === 'function')
            fx.set_clarity_mode(clarity);
        fx.set_corner_radius(cornerRadius);
        fx.set_scale_factor(Math.max(1.0, scaleFactor));
        return fx;
    }
    const radius = tier === MaterialTier.CrystalClearLens ? 8
        : tier === MaterialTier.CapsuleLiquidGlass ? 16
        : tier === MaterialTier.DeepAtmosphericGlass ? 52 : 26;
    return new Shell.BlurEffect({
        mode: Shell.BlurMode.BACKGROUND,
        radius: Math.round(radius * Math.max(1.0, scaleFactor)),
        brightness: 0.92,
    });
}

export function createBackdropCapture(blurRadius: number, scaleFactor: number): any | null {
    const xde = getNativeXde();
    if (!xde?.BackdropCapture)
        return null;
    const cap = xde.BackdropCapture.new(blurRadius);
    cap.set_scale_factor(Math.max(1.0, scaleFactor));
    return cap;
}

export function createSpotlightEffect(scaleFactor: number): any | null {
    const xde = getNativeXde();
    if (!xde?.SpotlightEffect)
        return null;
    const fx = xde.SpotlightEffect.new();
    fx.set_scale_factor(Math.max(1.0, scaleFactor));
    return fx;
}

export function createRoundedEffect(): any | null {
    const xde = getNativeXde();
    return xde ? xde.RoundedEffect.new() : null;
}

export function createShadowEffect(): any | null {
    const xde = getNativeXde();
    return xde?.ShadowEffect ? xde.ShadowEffect.new() : null;
}

export function createMagicLampEffect(): any | null {
    const xde = getNativeXde();
    return xde ? xde.MagicLampEffect.new() : null;
}

/** @deprecated Use springValue(springParamsFor(name, softness), tMs) from core/springTable.ts. */
export function springEval(preset: SpringPreset, tMs: number, initialVelocity = 0): number {
    const xde = getNativeXde();
    if (xde && typeof xde.spring_eval === 'function')
        return xde.spring_eval(preset, tMs, initialVelocity);
    const dur = springDurationMs(preset);
    const t = Math.max(0, Math.min(1, tMs / Math.max(1, dur)));
    return 1 - Math.pow(1 - t, 4);
}

/** @deprecated Use springSettleMs(springParamsFor(name, softness)) from core/springTable.ts. */
export function springDurationMs(preset: SpringPreset): number {
    const xde = getNativeXde();
    if (xde && typeof xde.spring_duration_ms === 'function')
        return xde.spring_duration_ms(preset);
    const fallback = [215, 165, 60, 185, 255, 280, 205, 245, 340];
    return fallback[preset] ?? 200;
}

export function sampleWallpaperLumaNative(pathOrUri: string, prevLight: boolean): { isLight: boolean; luma: number } {
    const xde = getNativeXde();
    if (!xde)
        return { isLight: prevLight, luma: -1.0 };
    try {
        const [isLight, luma] = xde.luma_sample_wallpaper(pathOrUri, 0.03, prevLight);
        return { isLight: Boolean(isLight), luma: Number(luma) };
    } catch {
        return { isLight: prevLight, luma: -1.0 };
    }
}
