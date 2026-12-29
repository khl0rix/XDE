import St from 'gi://St';

let reduceMotion = false;
export function setReducedMotion(value: boolean): void { reduceMotion = value; }
export function animationsEnabled(): boolean {
    return !reduceMotion && St.Settings.get().enable_animations;
}

// User-facing animation Softness (0 = firm, 0.5 = calibrated default,
// 1 = loose/bouncy). Synced from config by extension.ts alongside
// reduce-motion; springTable.applySoftness turns it into a damping scale.
// Gel deformation and spring evaluation read it at animation start (springs
// re-read per frame, so dragging the slider retunes in-flight motion).
let animationSoftness = 0.5;
export function setAnimationSoftness(value: number): void {
    animationSoftness = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0.5;
}
export function getAnimationSoftness(): number { return animationSoftness; }
