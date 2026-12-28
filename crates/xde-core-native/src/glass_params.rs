//! Dual Kawase Blur pyramid scheduling & bounded FBO capacity sizing.
//!
//! Replaces JS `kawase_sampling.js` & `texture_region.js` with zero-allocation C-callable math.

pub const MAX_KAWASE_PASSES: i32 = 6;

#[derive(Debug, Clone, Copy, PartialEq)]
#[repr(C)]
pub struct KawaseConfig {
    pub passes: i32,
    pub blend: f32,
    pub padding_px: f32,
}

/// Computes optimal Dual Kawase pyramid depth (`passes`) and continuous top-level blend
/// (`blend` in [0, 1]) from a scaled blur radius in physical pixels.
#[inline]
pub fn compute_kawase_config(scaled_radius: f32) -> KawaseConfig {
    if scaled_radius <= 0.25 {
        return KawaseConfig {
            passes: 0,
            blend: 0.0,
            padding_px: 0.0,
        };
    }

    // Dual Kawase effective radius grows exponentially (~2^passes * 2.5px).
    // Continuous log2 mapping guarantees smooth animated blur transitions without popping.
    let raw = (scaled_radius * 0.35 + 1.0).log2();
    let clamped = raw.clamp(0.0, MAX_KAWASE_PASSES as f32);
    let ceil_passes = (clamped.ceil() as i32).clamp(1, MAX_KAWASE_PASSES);
    let floor_level = (ceil_passes - 1) as f32;
    let blend = (clamped - floor_level).clamp(0.0, 1.0);
    let padding_px = ((1 << ceil_passes) as f32) * 1.5;

    KawaseConfig {
        passes: ceil_passes,
        blend,
        padding_px,
    }
}

/// Computes level dimensions (ceil(size / 2^level), at least 1).
#[inline]
pub fn kawase_level_size(size: i32, level: i32) -> i32 {
    if size <= 1 || level <= 0 {
        return size.max(1);
    }
    let shift = level.min(10) as u32;
    let denom = 1i32 << shift;
    ((size + denom - 1) / denom).max(1)
}

/// Power-of-two / 64px-aligned FBO capacity growth to avoid reallocating textures during resize.
#[inline]
pub fn aligned_fbo_capacity(needed: i32, current: i32) -> i32 {
    let needed = needed.max(1);
    if current >= needed && current <= needed * 2 + 128 {
        return current;
    }
    ((needed + 63) / 64) * 64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kawase_zero_radius_skips_passes() {
        let cfg = compute_kawase_config(0.0);
        assert_eq!(cfg.passes, 0);
        assert_eq!(cfg.blend, 0.0);
    }

    #[test]
    fn kawase_monotonic_with_radius() {
        let mut prev_eff = -1.0f32;
        for r in [2.0, 8.0, 20.0, 30.0, 48.0, 68.0] {
            let cfg = compute_kawase_config(r);
            assert!(cfg.passes >= 1 && cfg.passes <= MAX_KAWASE_PASSES);
            assert!(cfg.blend >= 0.0 && cfg.blend <= 1.0);
            let eff = (cfg.passes - 1) as f32 + cfg.blend;
            assert!(eff >= prev_eff, "non-monotonic at r={r}");
            prev_eff = eff;
        }
    }

    #[test]
    fn fbo_capacity_avoids_churn() {
        let cap = aligned_fbo_capacity(1920, 0);
        assert_eq!(cap, 1920);
        assert_eq!(aligned_fbo_capacity(1800, cap), cap);
        assert_eq!(aligned_fbo_capacity(1950, cap), 1984);
    }
}
