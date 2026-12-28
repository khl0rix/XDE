import St from 'gi://St';

let reduceMotion = false;
export function setReducedMotion(value: boolean): void { reduceMotion = value; }
export function animationsEnabled(): boolean {
    return !reduceMotion && St.Settings.get().enable_animations;
}
