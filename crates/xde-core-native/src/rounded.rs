//! Continuous superellipse fit to the supplied 2x recording at 4s.
//! The fitted intercept is 46 physical pixels. This is an empirical model.

pub const FITTED_CONTINUOUS_EXPONENT: f32 = 3.09;

#[derive(Debug, Clone, Copy, PartialEq)]
#[repr(C)]
pub struct RoundedUniforms {
    pub bounds_x1: f32,
    pub bounds_y1: f32,
    pub bounds_x2: f32,
    pub bounds_y2: f32,
    pub clip_radius: f32,
    pub border_width: f32,
    pub exponent: f32,
    pub pixel_step_x: f32,
    pub pixel_step_y: f32,
}

#[inline]
pub fn compute_rounded_uniforms(
    actor_w: f32,
    actor_h: f32,
    x1: f32,
    y1: f32,
    x2: f32,
    y2: f32,
    outer_radius: f32,
    smoothing: f32,
    border_width: f32,
) -> RoundedUniforms {
    let w = (x2 - x1).max(0.0);
    let h = (y2 - y1).max(0.0);
    let max_radius = (w.min(h) * 0.5).max(0.0);
    // Default (`smoothing <= 0.01`): Fitted continuous squircle p = 3.09 matching `liquid_glass_fused.wgsl`!
    let exponent = if smoothing <= 0.01 {
        FITTED_CONTINUOUS_EXPONENT
    } else {
        (2.0 + smoothing.clamp(0.0, 1.0) * 2.0).max(2.0)
    };
    // Apple continuous corner curve (p=3.09) matches nominal circular radius R at 45 deg
    // when semi-axis is 1.44 * R (16pt -> 23.04pt = 46px@2x, fitting Finder TR at 0.28px RMSE).
    let continuous_mul = if exponent > 2.05 { 1.44 } else { 1.0 };
    let radius = (outer_radius.max(0.0) * continuous_mul).min(max_radius);

    RoundedUniforms {
        bounds_x1: x1,
        bounds_y1: y1,
        bounds_x2: x2,
        bounds_y2: y2,
        clip_radius: radius,
        border_width: border_width.max(0.0),
        exponent,
        pixel_step_x: 1.0 / actor_w.max(1.0),
        pixel_step_y: 1.0 / actor_h.max(1.0),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_radius_on_small_windows_and_uses_apple_continuous_exponent() {
        let u = compute_rounded_uniforms(40.0, 30.0, 0.0, 0.0, 40.0, 30.0, 20.0, 0.0, 1.0);
        assert_eq!(u.clip_radius, 15.0);
        assert!((u.exponent - FITTED_CONTINUOUS_EXPONENT).abs() < 1e-4);
    }

    #[test]
    fn maps_nominal_16pt_window_radius_to_46px_at_2x_squircle() {
        let u = compute_rounded_uniforms(900.0, 600.0, 12.0, 12.0, 888.0, 588.0, 16.0, 0.0, 1.0);
        assert!((u.clip_radius - 23.04).abs() < 1e-3);
        assert!((u.exponent - 3.09).abs() < 1e-4);
    }
}
