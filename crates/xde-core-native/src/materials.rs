//! XDE Liquid Glass v7 — Unified Curved-Bevel + Carved-Center Optical Material System.
//!
//! Calibrated against macOS 27 Liquid Glass closeups and Yadokari's optical cross-section:
//! - Steep power-law curved-bevel refraction (`reach = 22–44px`, `bevel_power = 2.40–2.60`)
//!   plus subtle outermost `outer_lip` refraction, keeping interiors undistorted and crisp.
//! - 7-tap continuous spectral prism dispersion along high-curvature rims (`rgb_fringing`).
//! - 3-sampler Kawase pipeline (`blur_tex` + `sharp_tex` + `wide_tex`) with wide-area ambient
//!   chroma bleed (`wide_bleed`, `wide_dark_glow`) and Rec.709 optical vibrancy (`saturation_mul`).
//! - Smooth luminance-adaptive readability tint (`tint` on dark/midtone -> `tint_max` on bright
//!   white windows) without crushing luminous highlights into muddy grey.
//! - Backdrop-hue-tinted specular rim hairline + inner bevel glow + single-pass analytic `erfc`
//!   Gaussian elevation drop shadows (`shadow_alpha`, `shadow_blur`, `shadow_y`).

/// Exact vertical Fresnel axis matching original `(0.14 deg + 90 deg) * PI / 180` -> TOP & BOTTOM.
pub const FRESNEL_TOP_BOTTOM_RAD: f32 = 1.57324;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(C)]
pub enum MaterialTier {
    /// Tier 0: Crystal Clear Lens (Dock stadium lens & Control Center circular crystal toggles)
    CrystalClearLens = 0,
    /// Tier 1: Capsule Liquid Glass (Control Center capsules/sliders/Now Playing, Spotlight pill, Dock tooltip)
    CapsuleLiquidGlass = 1,
    /// Tier 2: Frosted Liquid Glass (IBus IME bar, Panel menus, Context menus, Wi-Fi/Battery popovers, Notifications)
    FrostedLiquidGlass = 2,
    /// Tier 3: Deep Atmospheric Glass (Applications launcher popup, App folders, Lockscreen)
    DeepAtmosphericGlass = 3,
    /// Tier 4: Adaptive Window Glass (GTK3/GTK4/Libadwaita whitelisted sidebars & headerbars)
    AdaptiveWindowGlass = 4,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(C)]
pub enum GlassClarityMode {
    /// Pure water-clear optical crystal with minimal blur and vivid refraction
    UltraClear = 0,
    /// Recommended default: macOS 27 Liquid Glass — crisp edge refraction, luminous chroma,
    /// translucent dark-glass readability tint that adapts over bright windows
    BalancedClear = 1,
    /// Stronger frosted translucency and tint for busy bright backgrounds
    Frosted = 2,
}

#[derive(Debug, Clone, Copy, PartialEq)]
#[repr(C)]
pub struct GlassMaterialConfig {
    pub blur_radius: f32,
    pub saturation_mul: f32,
    pub contrast: f32,
    pub contrast_center: f32,
    pub brightness_shift: f32,
    pub frost_shoulder: f32,
    pub grain_amount: f32,
    pub adaptive_frost: f32,
    pub carve_depth: f32,

    pub strength: f32,
    pub refraction_style: f32,
    pub edge_size: f32,
    pub rim_width: f32,
    pub reach: f32,
    pub falloff: f32,
    pub rgb_fringing: f32,
    pub backdrop_zoom: f32,
    pub ior: f32,
    pub caustic_strength: f32,

    pub gloss: f32,
    pub specular_strength: f32,
    pub fresnel_angle: f32,
    pub fresnel_width: f32,
    pub fresnel_two_sided: f32,
    pub edge_shadow: f32,
    pub edge_glow: f32,
    pub shadow: f32,
    pub tint: f32,
    pub tint_r: f32,
    pub tint_g: f32,
    pub tint_b: f32,
    pub tint_a: f32,

    // v7 optical fields (exact 1:1 layout match with XdeGlassMaterialConfig in bridge/xde-rust-ffi.h)
    pub bevel_power: f32,
    pub outer_lip: f32,
    pub wide_bleed: f32,
    pub wide_dark_glow: f32,
    pub rim_ease: f32,
    pub rim_glow_len: f32,
    pub tint_max: f32,
    pub shadow_alpha: f32,
    pub shadow_blur: f32,
    pub shadow_y: f32,
}

impl GlassMaterialConfig {
    pub const fn preset(tier: MaterialTier) -> Self {
        match tier {
            // Tier 0: Dock & circular crystal toggle buttons — 3D water-droplet convex lens
            // sampling silky ~5pt mid-blur mip (zero sharp_tex text ghosts) with Yadokari optics.
            MaterialTier::CrystalClearLens => Self {
                blur_radius: 5.5,
                saturation_mul: 1.26,
                contrast: 0.96,
                contrast_center: 0.50,
                brightness_shift: 0.016,
                frost_shoulder: 0.0,
                grain_amount: 0.0,
                adaptive_frost: 0.0,
                carve_depth: 0.56,

                strength: 0.92,
                refraction_style: 0.90,
                edge_size: 17.0,
                rim_width: 2.20,
                reach: 30.0,
                falloff: 1.60,
                rgb_fringing: 0.016,
                backdrop_zoom: 1.015,
                ior: 1.50,
                caustic_strength: 0.16,

                gloss: 0.82,
                specular_strength: 0.90,
                fresnel_angle: FRESNEL_TOP_BOTTOM_RAD,
                fresnel_width: 0.78,
                fresnel_two_sided: 1.0,
                edge_shadow: 0.28,
                edge_glow: 0.20,
                shadow: 0.0,
                tint: 0.0,
                tint_r: 0.13,
                tint_g: 0.14,
                tint_b: 0.16,
                tint_a: 1.0,

                bevel_power: 2.40,
                outer_lip: 0.0,
                wide_bleed: 0.34,
                wide_dark_glow: 0.62,
                rim_ease: 0.48,
                rim_glow_len: 2.6,
                tint_max: 0.16,
                shadow_alpha: 0.24,
                shadow_blur: 14.0,
                shadow_y: 5.0,
            },

            // Tier 1: Control Center capsules/sliders/Now Playing, Spotlight pill, Dock tooltip.
            // Authentic macOS 27 luminous white-bg frosted clarity + broad smooth corner refraction.
            MaterialTier::CapsuleLiquidGlass => Self {
                blur_radius: 13.5,
                saturation_mul: 1.24,
                contrast: 0.95,
                contrast_center: 0.50,
                brightness_shift: 0.018,
                frost_shoulder: 0.0,
                grain_amount: 0.0025,
                adaptive_frost: 0.0,
                carve_depth: 0.45,

                strength: 0.88,
                refraction_style: 0.90,
                edge_size: 17.5,
                rim_width: 2.00,
                reach: 28.0,
                falloff: 1.55,
                rgb_fringing: 0.012,
                backdrop_zoom: 1.005,
                ior: 1.50,
                caustic_strength: 0.11,

                gloss: 0.80,
                specular_strength: 0.88,
                fresnel_angle: FRESNEL_TOP_BOTTOM_RAD,
                fresnel_width: 0.82,
                fresnel_two_sided: 1.0,
                edge_shadow: 0.30,
                edge_glow: 0.22,
                shadow: 0.0,
                tint: 0.0,
                tint_r: 0.13,
                tint_g: 0.14,
                tint_b: 0.16,
                tint_a: 1.0,

                bevel_power: 2.25,
                outer_lip: 0.0,
                wide_bleed: 0.38,
                wide_dark_glow: 0.68,
                rim_ease: 0.48,
                rim_glow_len: 2.5,
                tint_max: 0.24,
                shadow_alpha: 0.24,
                shadow_blur: 12.0,
                shadow_y: 4.5,
            },

            // Tier 2: Frosted Liquid Glass (IBus IME, Panel menus, Context menus, Wi-Fi/Battery popovers, Notifications)
            MaterialTier::FrostedLiquidGlass => Self {
                blur_radius: 18.5,
                saturation_mul: 1.22,
                contrast: 0.84,
                contrast_center: 0.50,
                brightness_shift: 0.016,
                frost_shoulder: 0.08,
                grain_amount: 0.0035,
                adaptive_frost: 0.0,
                carve_depth: 0.22,

                strength: 0.80,
                refraction_style: 0.86,
                edge_size: 14.5,
                rim_width: 1.80,
                reach: 20.0,
                falloff: 1.55,
                rgb_fringing: 0.008,
                backdrop_zoom: 1.0,
                ior: 1.49,
                caustic_strength: 0.07,

                gloss: 0.78,
                specular_strength: 0.84,
                fresnel_angle: FRESNEL_TOP_BOTTOM_RAD,
                fresnel_width: 0.78,
                fresnel_two_sided: 1.0,
                edge_shadow: 0.32,
                edge_glow: 0.18,
                shadow: 0.0,
                tint: 0.0,
                tint_r: 0.13,
                tint_g: 0.14,
                tint_b: 0.16,
                tint_a: 1.0,

                bevel_power: 2.25,
                outer_lip: 0.0,
                wide_bleed: 0.30,
                wide_dark_glow: 0.48,
                rim_ease: 0.50,
                rim_glow_len: 2.2,
                tint_max: 0.50,
                shadow_alpha: 0.28,
                shadow_blur: 16.0,
                shadow_y: 6.0,
            },

            // Tier 3: Applications Dock popup, App Folders, Lockscreen (rich dark atmospheric readability over white)
            MaterialTier::DeepAtmosphericGlass => Self {
                blur_radius: 26.0,
                saturation_mul: 1.20,
                contrast: 0.80,
                contrast_center: 0.50,
                brightness_shift: 0.016,
                frost_shoulder: 0.10,
                grain_amount: 0.004,
                adaptive_frost: 0.0,
                carve_depth: 0.15,

                strength: 0.70,
                refraction_style: 0.86,
                edge_size: 15.0,
                rim_width: 1.60,
                reach: 16.0,
                falloff: 1.55,
                rgb_fringing: 0.004,
                backdrop_zoom: 1.0,
                ior: 1.48,
                caustic_strength: 0.05,

                gloss: 0.74,
                specular_strength: 0.82,
                fresnel_angle: FRESNEL_TOP_BOTTOM_RAD,
                fresnel_width: 0.74,
                fresnel_two_sided: 1.0,
                edge_shadow: 0.32,
                edge_glow: 0.15,
                shadow: 0.0,
                tint: 0.0,
                tint_r: 0.13,
                tint_g: 0.14,
                tint_b: 0.16,
                tint_a: 1.0,

                bevel_power: 2.25,
                outer_lip: 0.0,
                wide_bleed: 0.24,
                wide_dark_glow: 0.34,
                rim_ease: 0.52,
                rim_glow_len: 1.9,
                tint_max: 0.68,
                shadow_alpha: 0.0,
                shadow_blur: 16.0,
                shadow_y: 6.0,
            },

            // Tier 4: Whitelisted GTK3/GTK4/Libadwaita windows (flat undistorted frosted backdrop; XdeShadowEffect owns window shadow)
            MaterialTier::AdaptiveWindowGlass => Self {
                blur_radius: 28.0,
                saturation_mul: 1.16,
                contrast: 0.74,
                contrast_center: 0.50,
                brightness_shift: 0.034,
                frost_shoulder: 0.12,
                grain_amount: 0.004,
                adaptive_frost: 0.0,
                carve_depth: 0.0,

                strength: 0.0,
                refraction_style: 0.86,
                edge_size: 16.0,
                rim_width: 1.50,
                reach: 0.0,
                falloff: 1.55,
                rgb_fringing: 0.0,
                backdrop_zoom: 1.0,
                ior: 1.49,
                caustic_strength: 0.0,

                gloss: 0.0,
                specular_strength: 0.0,
                fresnel_angle: FRESNEL_TOP_BOTTOM_RAD,
                fresnel_width: 0.66,
                fresnel_two_sided: 1.0,
                edge_shadow: 0.0,
                edge_glow: 0.0,
                shadow: 0.0,
                tint: 0.0,
                tint_r: 0.13,
                tint_g: 0.14,
                tint_b: 0.16,
                tint_a: 1.0,

                bevel_power: 2.40,
                outer_lip: 0.0,
                wide_bleed: 0.18,
                wide_dark_glow: 0.20,
                rim_ease: 0.55,
                rim_glow_len: 2.0,
                tint_max: 0.30,
                shadow_alpha: 0.0,
                shadow_blur: 12.0,
                shadow_y: 4.0,
            },
        }
    }

    pub fn preset_with_clarity(tier: MaterialTier, clarity: GlassClarityMode) -> Self {
        let mut m = Self::preset(tier);
        // Luminance-adaptive tint enabled on shell glass surfaces (0 on flat windows).
        m.adaptive_frost = match tier {
            MaterialTier::CrystalClearLens => 0.65,
            MaterialTier::CapsuleLiquidGlass => 1.0,
            MaterialTier::FrostedLiquidGlass => 1.0,
            MaterialTier::DeepAtmosphericGlass => 0.90,
            MaterialTier::AdaptiveWindowGlass => 0.0,
        };
        // Tier-calibrated readability tint floor on dark backdrops + luminous-vs-smoke white ceiling.
        let base_tint = match clarity {
            GlassClarityMode::UltraClear => 0.0,
            GlassClarityMode::BalancedClear => 0.22,
            GlassClarityMode::Frosted => 0.38,
        };
        m.tint = match tier {
            MaterialTier::CrystalClearLens => base_tint * 0.5,
            MaterialTier::DeepAtmosphericGlass => match clarity {
                GlassClarityMode::UltraClear => 0.18,
                GlassClarityMode::BalancedClear => 0.28,
                GlassClarityMode::Frosted => 0.44,
            },
            _ => base_tint,
        };
        m.tint_r = 0.13;
        m.tint_g = 0.14;
        m.tint_b = 0.16;
        m.tint_a = 1.0;

        match clarity {
            GlassClarityMode::UltraClear => {
                // Keep silky frosted depth on CC, menus, popovers, notifications & Launcher even
                // in Clear mode (macOS 27 parity), while keeping CC/Dock bright & luminous over white.
                let clear_blur_mult = match tier {
                    MaterialTier::CrystalClearLens => 0.70,
                    MaterialTier::CapsuleLiquidGlass => 0.80,
                    MaterialTier::FrostedLiquidGlass => 0.80,
                    MaterialTier::DeepAtmosphericGlass => 0.84,
                    MaterialTier::AdaptiveWindowGlass => 0.68,
                };
                let clear_max_mult = match tier {
                    MaterialTier::CrystalClearLens => 0.44,
                    MaterialTier::CapsuleLiquidGlass => 0.40,
                    MaterialTier::FrostedLiquidGlass => 0.74,
                    MaterialTier::DeepAtmosphericGlass => 0.91,
                    MaterialTier::AdaptiveWindowGlass => 0.60,
                };
                m.blur_radius = (m.blur_radius * clear_blur_mult).max(1.2);
                m.frost_shoulder *= 0.60;
                m.strength *= 1.12;
                m.rgb_fringing *= 1.18;
                m.specular_strength = (m.specular_strength * 1.04).min(0.92);
                m.tint_max = (m.tint_max * clear_max_mult).max(m.tint);
            }
            GlassClarityMode::BalancedClear => {}
            GlassClarityMode::Frosted => {
                m.blur_radius = (m.blur_radius * 1.65).min(64.0);
                m.frost_shoulder = (m.frost_shoulder + 0.10).min(0.28);
                m.strength *= 0.68;
                m.rgb_fringing *= 0.68;
                m.tint_max = (m.tint_max + 0.22).min(0.78);
            }
        }
        m
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_five_tiers_and_clarity_modes_valid() {
        for tier in [
            MaterialTier::CrystalClearLens,
            MaterialTier::CapsuleLiquidGlass,
            MaterialTier::FrostedLiquidGlass,
            MaterialTier::DeepAtmosphericGlass,
            MaterialTier::AdaptiveWindowGlass,
        ] {
            for clarity in [
                GlassClarityMode::UltraClear,
                GlassClarityMode::BalancedClear,
                GlassClarityMode::Frosted,
            ] {
                let m = GlassMaterialConfig::preset_with_clarity(tier, clarity);
                assert!(m.blur_radius >= 1.0 && m.blur_radius <= 120.0);
                assert!(m.ior >= 1.3 && m.ior <= 1.7);
                assert!(m.carve_depth >= 0.0 && m.carve_depth <= 0.85);
                assert!(m.saturation_mul >= 1.0 && m.saturation_mul <= 1.8);
                assert!(m.bevel_power >= 1.5 && m.bevel_power <= 4.0);
                assert!(m.tint_max >= m.tint && m.tint_max <= 1.0);
                assert_eq!(
                    m.adaptive_frost > 0.0,
                    !matches!(tier, MaterialTier::AdaptiveWindowGlass)
                );
                let base_tint = match clarity {
                    GlassClarityMode::UltraClear => 0.0,
                    GlassClarityMode::BalancedClear => 0.22,
                    GlassClarityMode::Frosted => 0.38,
                };
                let expected_tint = match tier {
                    MaterialTier::CrystalClearLens => base_tint * 0.5,
                    MaterialTier::DeepAtmosphericGlass => match clarity {
                        GlassClarityMode::UltraClear => 0.18,
                        GlassClarityMode::BalancedClear => 0.28,
                        GlassClarityMode::Frosted => 0.44,
                    },
                    _ => base_tint,
                };
                assert!(
                    (m.tint - expected_tint).abs() < 1e-6,
                    "tint {} != expected {} for {tier:?}/{clarity:?}",
                    m.tint,
                    expected_tint
                );
                assert_eq!((m.tint_r, m.tint_g, m.tint_b, m.tint_a), (0.13, 0.14, 0.16, 1.0));
                assert!(
                    (m.fresnel_angle - FRESNEL_TOP_BOTTOM_RAD).abs() < 0.02,
                    "Fresnel angle must stay vertical (~1.573 rad)"
                );
            }
        }
        let ultra = GlassMaterialConfig::preset_with_clarity(
            MaterialTier::CapsuleLiquidGlass,
            GlassClarityMode::UltraClear,
        );
        let balanced = GlassMaterialConfig::preset_with_clarity(
            MaterialTier::CapsuleLiquidGlass,
            GlassClarityMode::BalancedClear,
        );
        let frosted = GlassMaterialConfig::preset_with_clarity(
            MaterialTier::CapsuleLiquidGlass,
            GlassClarityMode::Frosted,
        );
        assert!(ultra.blur_radius < balanced.blur_radius && balanced.blur_radius < frosted.blur_radius);
        assert!(ultra.strength > balanced.strength && balanced.strength > frosted.strength);
        assert!(ultra.rgb_fringing > balanced.rgb_fringing && balanced.rgb_fringing > frosted.rgb_fringing);
        assert!(ultra.tint.abs() < 1e-6, "UltraClear capsule dark floor stays tint-free");
        assert!(ultra.tint_max <= 0.12, "UltraClear capsule stays luminous over white");
        assert!(balanced.tint > 0.0 && frosted.tint > balanced.tint);
        assert!(frosted.tint_max > balanced.tint_max && balanced.tint_max > ultra.tint_max);
        let launcher_clear = GlassMaterialConfig::preset_with_clarity(
            MaterialTier::DeepAtmosphericGlass,
            GlassClarityMode::UltraClear,
        );
        assert!(launcher_clear.tint >= 0.18 && launcher_clear.tint_max >= 0.60);
        let dock_balanced = GlassMaterialConfig::preset_with_clarity(
            MaterialTier::CrystalClearLens,
            GlassClarityMode::BalancedClear,
        );
        assert!(
            (dock_balanced.tint - balanced.tint * 0.5).abs() < 1e-6,
            "Crystal lens dark tint floor is halved"
        );
    }
}
