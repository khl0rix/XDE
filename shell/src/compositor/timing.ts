import Clutter from 'gi://Clutter';

// Standard transitions for Shell controls. Gesture-driven springs keep their own clock.
export const settle = Clutter.AnimationMode.EASE_OUT_CUBIC;

// Core Animation easeInEaseOut (0.42, 0, 0.58, 1). Invert x before sampling y.
export function easeInOut(t: number): number {
    let u = t;
    for (let i = 0; i < 4; i++) {
        const x = u * (1.26 + u * (-0.78 + 0.52 * u));
        u -= (x - t) / (1.26 - 1.56 * u * (1 - u));
    }
    return u * u * (3 - 2 * u);
}
