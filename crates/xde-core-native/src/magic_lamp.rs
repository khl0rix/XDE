//! Native Rust macOS Genie / Magic Lamp mesh deformation math.
//!
//! Converges directly onto the exact visible Dock icon coordinates `(icon_x, icon_y, icon_w, icon_h)`
//! with <= 0.01px error (no fragile `mon_h - icon_h` derivation from the screen edge!).

use std::f32::consts::PI;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(C)]
pub enum DockSide {
    Left = 0,
    Top = 1,
    Right = 2,
    Bottom = 3,
}

#[derive(Debug, Clone, Copy, PartialEq)]
#[repr(C)]
pub struct MagicLampState {
    pub side: DockSide,
    pub sine_mode: i32,
    pub k: f32,
    pub j: f32,
    pub win_x: f32,
    pub win_y: f32,
    pub win_w: f32,
    pub win_h: f32,
    pub icon_x: f32,
    pub icon_y: f32,
    pub icon_w: f32,
    pub icon_h: f32,
    pub mon_w: f32,
    pub mon_h: f32,
}

#[derive(Debug, Clone, Copy, PartialEq)]
#[repr(C)]
pub struct Vertex2D {
    pub x: f32,
    pub y: f32,
}

/// Evaluates the exact Magic Lamp vertex displacement for normalized mesh coord `(tx, ty)`.
///
/// Exact boundary guarantees:
/// - At `(k=0, j=0)`: identity `(tx * actor_w, ty * actor_h)` (0.0px error).
/// - At `(k=1, j=1)` for `DockSide::Bottom`:
///     * X spans `[icon_x - win_x, icon_x + icon_w - win_x]` (exact icon horizontal span)
///     * Y converges to `icon_y + 0.5 * icon_h - win_y` (exact vertical center of the Dock icon!)
#[inline(always)]
pub fn deform_vertex(state: &MagicLampState, actor_w: f32, actor_h: f32, tx: f32, ty: f32) -> Vertex2D {
    let win_w = state.win_w.max(1.0);
    let win_h = state.win_h.max(1.0);
    let prop_x = actor_w / win_w;
    let prop_y = actor_h / win_h;
    let k = state.k.clamp(0.0, 1.0);
    let j = state.j.clamp(0.0, 1.0);
    let is_sine = state.sine_mode != 0;

    let (x, y, offset_x, offset_y, effect_x, effect_y) = match state.side {
        DockSide::Left => {
            let target_x = state.icon_x + state.icon_w * 0.5;
            let expand_w = (state.win_x - target_x).max(0.0);
            let full_w = (win_w + expand_w * k).max(1.0);
            let width = full_w * (1.0 - j);
            let vx = tx * width;
            let vy = ty * state.icon_h
                + ty * (win_h - state.icon_h) * (1.0 - j) * tx
                + ty * (win_h - state.icon_h) * (1.0 - k) * (1.0 - tx);
            let ox = (target_x - state.win_x) * k;
            let oy = (state.icon_y - state.win_y) * ((full_w - vx) / full_w) * k
                + (state.icon_y - state.win_y) * j * (vx / full_w);
            let ey = if is_sine {
                (vx / full_w * PI * 4.0).sin() * win_h / 14.0 * k
            } else {
                ((0.5 - (full_w - vx) / full_w) * 2.0 * PI).sin()
                    * (state.win_y + win_h * ty - (state.icon_y + state.icon_h * ty))
                    / 7.0
                    * k
            };
            (vx, vy, ox, oy, 0.0, ey)
        }
        DockSide::Top => {
            let target_y = state.icon_y + state.icon_h * 0.5;
            let expand_h = (state.win_y - target_y).max(0.0);
            let full_h = (win_h + expand_h * k).max(1.0);
            let height = full_h * (1.0 - j);
            let vy = ty * height;
            let vx = tx * state.icon_w
                + tx * (win_w - state.icon_w) * (1.0 - j) * ty
                + tx * (win_w - state.icon_w) * (1.0 - k) * (1.0 - ty);
            let ox = (state.icon_x - state.win_x) * ((full_h - vy) / full_h) * k
                + (state.icon_x - state.win_x) * j * (vy / full_h);
            let oy = (target_y - state.win_y) * k;
            let ex = if is_sine {
                (vy / full_h * PI * 4.0).sin() * win_w / 14.0 * k
            } else {
                ((0.5 - (full_h - vy) / full_h) * 2.0 * PI).sin()
                    * (state.win_x + win_w * tx - (state.icon_x + state.icon_w * tx))
                    / 7.0
                    * k
            };
            (vx, vy, ox, oy, ex, 0.0)
        }
        DockSide::Right => {
            let target_x = state.icon_x + state.icon_w * 0.5;
            let expand_w = target_x - (state.win_x + win_w);
            let full_w = ((target_x - state.win_x) - expand_w * (1.0 - k)).max(1.0);
            let width = full_w * (1.0 - j);
            let vx = tx * width;
            let vy = ty * state.icon_h
                + ty * (win_h - state.icon_h) * (1.0 - j) * (1.0 - tx)
                + ty * (win_h - state.icon_h) * (1.0 - k) * tx;
            let oy = (state.icon_y - state.win_y) * (vx / full_w) * k + (state.icon_y - state.win_y) * j;
            let ox = target_x - state.win_x - width - expand_w * (1.0 - k);
            let ey = if is_sine {
                ((width - vx) / full_w * PI * 4.0).sin() * win_h / 14.0 * k
            } else {
                (((width - vx) / full_w) * 2.0 * PI + PI).sin()
                    * (state.win_y + win_h * ty - (state.icon_y + state.icon_h * ty))
                    / 7.0
                    * k
            };
            (vx, vy, ox, oy, 0.0, ey)
        }
        DockSide::Bottom => {
            // Exact icon vertical center target (`icon_y + icon_h * 0.5`), independent of screen bottom margin!
            let target_y = state.icon_y + state.icon_h * 0.5;
            let expand_h = target_y - (state.win_y + win_h);
            let full_h = ((target_y - state.win_y) - expand_h * (1.0 - k)).max(1.0);
            let height = full_h * (1.0 - j);
            let vy = ty * height;
            let vx = tx * state.icon_w
                + tx * (win_w - state.icon_w) * (1.0 - j) * (1.0 - ty)
                + tx * (win_w - state.icon_w) * (1.0 - k) * ty;
            let ox = (state.icon_x - state.win_x) * (vy / full_h) * k + (state.icon_x - state.win_x) * j;
            let oy = target_y - state.win_y - height - expand_h * (1.0 - k);
            let ex = if is_sine {
                ((height - vy) / full_h * PI * 4.0).sin() * win_w / 14.0 * k
            } else {
                (((height - vy) / full_h) * 2.0 * PI + PI).sin()
                    * (state.win_x + win_w * tx - (state.icon_x + state.icon_w * tx))
                    / 7.0
                    * k
            };
            (vx, vy, ox, oy, ex, 0.0)
        }
    };

    Vertex2D {
        x: (x + offset_x + effect_x) * prop_x,
        y: (y + offset_y + effect_y) * prop_y,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bottom_dock_identity_at_rest() {
        let st = MagicLampState {
            side: DockSide::Bottom,
            sine_mode: 0,
            k: 0.0,
            j: 0.0,
            win_x: 200.0,
            win_y: 100.0,
            win_w: 1200.0,
            win_h: 800.0,
            icon_x: 900.0,
            icon_y: 842.0,
            icon_w: 34.0,
            icon_h: 34.0,
            mon_w: 1440.0,
            mon_h: 900.0,
        };
        let v00 = deform_vertex(&st, 1200.0, 800.0, 0.0, 0.0);
        let v11 = deform_vertex(&st, 1200.0, 800.0, 1.0, 1.0);
        assert!((v00.x - 0.0).abs() < 1e-3 && (v00.y - 0.0).abs() < 1e-3);
        assert!((v11.x - 1200.0).abs() < 1e-3 && (v11.y - 800.0).abs() < 1e-3);
    }

    #[test]
    fn bottom_dock_converges_exactly_to_floating_icon_center() {
        // Floating macOS Dock 6px above bottom: icon_y = 849, icon_h = 34 -> center = 866
        let st = MagicLampState {
            side: DockSide::Bottom,
            sine_mode: 0,
            k: 1.0,
            j: 1.0,
            win_x: 200.0,
            win_y: 100.0,
            win_w: 1000.0,
            win_h: 650.0,
            icon_x: 680.0,
            icon_y: 849.0,
            icon_w: 34.0,
            icon_h: 34.0,
            mon_w: 1440.0,
            mon_h: 900.0,
        };
        let v00 = deform_vertex(&st, 1000.0, 650.0, 0.0, 0.0);
        let v10 = deform_vertex(&st, 1000.0, 650.0, 1.0, 0.0);
        let v01 = deform_vertex(&st, 1000.0, 650.0, 0.0, 1.0);
        let expected_y = (849.0 + 17.0) - 100.0;
        assert!((v00.x - (680.0 - 200.0)).abs() < 0.05, "v00.x={}", v00.x);
        assert!((v10.x - v00.x - 34.0).abs() < 0.05, "span={}", v10.x - v00.x);
        assert!((v00.y - expected_y).abs() < 0.05, "v00.y={} expected={}", v00.y, expected_y);
        assert!((v01.y - expected_y).abs() < 0.05, "v01.y={} expected={}", v01.y, expected_y);
    }
}
