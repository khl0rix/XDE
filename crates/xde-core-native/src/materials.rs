//! XDE Liquid Glass v6 — Unified Global Convex Lens & Directional Top/Bottom Fresnel Material System.
//!
//! macOS 27 Golden Gate readability direction: the default (BalancedClear) and Frosted
//! clarity modes carry a neutral dark-grey `tint` so labels stay legible over busy
//! backdrops; only UltraClear stays near-tint-free (`tint = 0`). The Dock lens tier
//! (CrystalClearLens) takes half the tint so icons do not grey out. See
//! `preset_with_clarity` for the per-mode values; the shell's continuous tint slider
//! can override them at runtime via the bridge setter.
//! - `fresnel_angle = 1.57324 rad` (`(0.14 + 90.0) * π / 180`), strictly matching original
//!   `blur-my-shell/effects/refraction/refraction.js` so luminous white inner + crisp black outer
//!   hairlines illuminate TOP & BOTTOM edges and taper smoothly through the corners!
//! - Calibrated for true 2x physical HiDPI scaling (after removing C-bridge 4x double-scaling).

/// Exact vertical Fresnel axis matching original `(0.14 deg + 90 deg) * PI / 180` -> TOP & BOTTOM!
pub const FRESNEL_TOP_BOTTOM_RAD: f32 = 1.57324;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(C)]
pub enum MaterialTier {
    /// Tier 0: Crystal Clear Lens (Dock unified global stadium lens, circular toggles, Spotlight bubbles)
    CrystalClearLens = 0,
    /// Tier 1: Capsule Liquid Glass (Control Center capsules/sliders/Now Playing, Spotlight pill, Dock tooltip)
    CapsuleLiquidGlass = 1,
    /// Tier 2: Frosted Liquid Glass (IBus IME bar, Panel left menus, Desktop/Dock/Nautilus context menus, Wi-Fi/Battery popovers, Notifications)
    FrostedLiquidGlass = 2,
    /// Tier 3: Deep Atmospheric Glass (Applications launcher popup, App folders, Lockscreen)
    DeepAtmosphericGlass = 3,
    /// Tier 4: Adaptive Window Glass (GTK3/GTK4/Libadwaita whitelisted sidebars & headerbars)
    AdaptiveWindowGlass = 4,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(C)]
pub enum GlassClarityMode {
    /// Pure water-clear optical crystal with near-zero blur
    UltraClear = 0,
    /// Recommended default: macOS 27 Golden Gate Liquid Glass — refractive, with a
    /// neutral readability tint (see `preset_with_clarity`) instead of a
    /// fully transparent look
    BalancedClear = 1,
    /// Neutral-tinted frosted glass with stronger blur/tint for busy bright backgrounds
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
}

impl GlassMaterialConfig {
    pub const fn preset(tier: MaterialTier) -> Self {
        match tier {
            // Tier 0: Dock — crystal-clear global convex stadium lens (`blur_radius: 2.2`,
            // global distortion with ZERO center-to-edge crease, TOP & BOTTOM white+black hairlines!)
            MaterialTier::CrystalClearLens => Self {
                blur_radius: 2.2,
                saturation_mul: 1.08,
                contrast: 0.96,
                contrast_center: 0.56,
                brightness_shift: 0.040,
                frost_shoulder: 0.0,
                grain_amount: 0.0,
                adaptive_frost: 0.0,
                carve_depth: 0.65,

                strength: 1.00,
                refraction_style: 0.88,
                edge_size: 26.0,
                rim_width: 2.6,
                reach: 60.0,
                falloff: 1.65,
                rgb_fringing: 0.058,
                backdrop_zoom: 1.04,
                ior: 1.50,
                caustic_strength: 0.16,

                gloss: 0.62,
                specular_strength: 0.54,
                fresnel_angle: FRESNEL_TOP_BOTTOM_RAD,
                fresnel_width: 0.62,
                fresnel_two_sided: 1.0,
                edge_shadow: 0.26,
                edge_glow: 0.16,
                shadow: 0.0,
                tint: 0.0,
                tint_r: 1.0,
                tint_g: 1.0,
                tint_b: 1.0,
                tint_a: 1.0,
            },

            // Tier 1: Control Center capsules/sliders/Now Playing, Spotlight pill, Dock tooltip
            MaterialTier::CapsuleLiquidGlass => Self {
                blur_radius: 8.0,
                saturation_mul: 1.07,
                contrast: 0.84,
                contrast_center: 0.52,
                brightness_shift: 0.036,
                frost_shoulder: 0.07,
                grain_amount: 0.003,
                adaptive_frost: 0.0,
                carve_depth: 0.55,

                strength: 0.84,
                refraction_style: 0.88,
                edge_size: 20.0,
                rim_width: 1.95,
                reach: 18.0,
                falloff: 1.55,
                rgb_fringing: 0.022,
                backdrop_zoom: 1.015,
                ior: 1.50,
                caustic_strength: 0.10,

                gloss: 0.78,
                specular_strength: 0.80,
                fresnel_angle: FRESNEL_TOP_BOTTOM_RAD,
                fresnel_width: 0.74,
                fresnel_two_sided: 1.0,
                edge_shadow: 0.34,
                edge_glow: 0.16,
                shadow: 0.0,
                tint: 0.0,
                tint_r: 1.0,
                tint_g: 1.0,
                tint_b: 1.0,
                tint_a: 1.0,
            },

            // Tier 2: Frosted Liquid Glass (IBus IME, Panel left menus/submenus, Desktop/Dock/Nautilus
            // context menus, Wi-Fi/Battery popovers, Notifications) — smooth optical frost!
            MaterialTier::FrostedLiquidGlass => Self {
                blur_radius: 16.0,
                saturation_mul: 1.06,
                contrast: 0.72,
                contrast_center: 0.50,
                brightness_shift: 0.038,
                frost_shoulder: 0.14,
                grain_amount: 0.004,
                adaptive_frost: 0.0,
                carve_depth: 0.44,

                strength: 0.72,
                refraction_style: 0.86,
                edge_size: 16.0,
                rim_width: 1.70,
                reach: 15.0,
                falloff: 1.55,
                rgb_fringing: 0.012,
                backdrop_zoom: 1.0,
                ior: 1.49,
                caustic_strength: 0.14,

                gloss: 0.78,
                specular_strength: 0.78,
                fresnel_angle: FRESNEL_TOP_BOTTOM_RAD,
                fresnel_width: 0.72,
                fresnel_two_sided: 1.0,
                edge_shadow: 0.34,
                edge_glow: 0.15,
                shadow: 0.0,
                tint: 0.0,
                tint_r: 1.0,
                tint_g: 1.0,
                tint_b: 1.0,
                tint_a: 1.0,
            },

            // Tier 3: Applications Dock popup, App Folders, Lockscreen
            MaterialTier::DeepAtmosphericGlass => Self {
                blur_radius: 26.0,
                saturation_mul: 1.06,
                contrast: 0.70,
                contrast_center: 0.50,
                brightness_shift: 0.036,
                frost_shoulder: 0.16,
                grain_amount: 0.005,
                adaptive_frost: 0.0,
                carve_depth: 0.35,

                strength: 0.56,
                refraction_style: 0.86,
                edge_size: 14.0,
                rim_width: 1.45,
                reach: 13.0,
                falloff: 1.55,
                rgb_fringing: 0.008,
                backdrop_zoom: 1.0,
                ior: 1.48,
                caustic_strength: 0.0,

                gloss: 0.76,
                specular_strength: 0.74,
                fresnel_angle: FRESNEL_TOP_BOTTOM_RAD,
                fresnel_width: 0.70,
                fresnel_two_sided: 1.0,
                edge_shadow: 0.32,
                edge_glow: 0.14,
                shadow: 0.0,
                tint: 0.0,
                tint_r: 1.0,
                tint_g: 1.0,
                tint_b: 1.0,
                tint_a: 1.0,
            },

            // Tier 4: Whitelisted GTK3/GTK4/Libadwaita windows (`pipeline_apple_menu_frosted` 1:1 parity)
            MaterialTier::AdaptiveWindowGlass => Self {
                blur_radius: 28.0,
                saturation_mul: 1.06,
                contrast: 0.70,
                contrast_center: 0.50,
                brightness_shift: 0.040,
                frost_shoulder: 0.12,
                grain_amount: 0.004,
                adaptive_frost: 0.0,
                carve_depth: 0.40,

                strength: 1.02,
                refraction_style: 0.86,
                edge_size: 20.0,
                rim_width: 2.15,
                reach: 10.5,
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
                tint_r: 1.0,
                tint_g: 1.0,
                tint_b: 1.0,
                tint_a: 1.0,
            },
        }
    }

    pub fn preset_with_clarity(tier: MaterialTier, clarity: GlassClarityMode) -> Self {
        let mut m = Self::preset(tier);
        // A neutral shoulder protects white labels while retaining backdrop hue.
        m.adaptive_frost = match tier {
            MaterialTier::FrostedLiquidGlass => 1.0,
            MaterialTier::CapsuleLiquidGlass => 1.0,
            MaterialTier::DeepAtmosphericGlass => 0.90,
            _ => 0.0,
        };
        // macOS 27 readability tint: mix toward a neutral dark grey (same colour
        // direction as the bridge's opaque reduce-transparency fallback,
        // 0.16/0.16/0.17). UltraClear stays tint-free; the default BalancedClear
        // gets a moderate tint and Frosted a stronger one. The Dock lens tier
        // takes half so icons sitting on it do not grey out.
        let base_tint = match clarity {
            GlassClarityMode::UltraClear => 0.0,
            GlassClarityMode::BalancedClear => 0.19,
            GlassClarityMode::Frosted => 0.34,
        };
        m.tint = if tier == MaterialTier::CrystalClearLens {
            base_tint * 0.5
        } else {
            base_tint
        };
        m.tint_r = 0.16;
        m.tint_g = 0.16;
        m.tint_b = 0.17;
        m.tint_a = 1.0;
        match clarity {
            GlassClarityMode::UltraClear => {
                m.blur_radius = (m.blur_radius * 0.45).max(1.2);
                m.frost_shoulder *= 0.35;
                m.strength *= 1.12;
                m.rgb_fringing *= 1.25;
                m.specular_strength = (m.specular_strength * 1.08).min(0.92);
            }
            GlassClarityMode::BalancedClear => {}
            GlassClarityMode::Frosted => {
                m.blur_radius = (m.blur_radius * 1.75).min(64.0);
                m.frost_shoulder = (m.frost_shoulder + 0.12).min(0.32);
                m.strength *= 0.78;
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
                assert!(m.saturation_mul >= 0.8 && m.saturation_mul <= 1.5);
                assert_eq!(m.adaptive_frost > 0.0, matches!(tier, MaterialTier::FrostedLiquidGlass | MaterialTier::CapsuleLiquidGlass | MaterialTier::DeepAtmosphericGlass));
                // macOS 27 readability tint: ultra ~0, default > 0, frosted > default;
                // Dock lens tier takes half the tint of the other tiers.
                let base_tint = match clarity {
                    GlassClarityMode::UltraClear => 0.0,
                    GlassClarityMode::BalancedClear => 0.19,
                    GlassClarityMode::Frosted => 0.34,
                };
                let expected_tint = if tier == MaterialTier::CrystalClearLens {
                    base_tint * 0.5
                } else {
                    base_tint
                };
                assert!(
                    (m.tint - expected_tint).abs() < 1e-6,
                    "tint {m_tint} != expected {expected_tint} for {tier:?}/{clarity:?}",
                    m_tint = m.tint
                );
                assert_eq!((m.tint_r, m.tint_g, m.tint_b, m.tint_a), (0.16, 0.16, 0.17, 1.0));
                assert!(
                    (m.fresnel_angle - FRESNEL_TOP_BOTTOM_RAD).abs() < 0.02,
                    "Fresnel angle must be vertical (~1.573 rad) for TOP & BOTTOM white+black edges!"
                );
            }
        }
        let ultra = GlassMaterialConfig::preset_with_clarity(
            MaterialTier::CapsuleLiquidGlass,
            GlassClarityMode::UltraClear,
        );
        let frosted = GlassMaterialConfig::preset_with_clarity(
            MaterialTier::CapsuleLiquidGlass,
            GlassClarityMode::Frosted,
        );
        assert!(ultra.blur_radius < frosted.blur_radius);
        assert!(ultra.strength > frosted.strength);
        let balanced = GlassMaterialConfig::preset_with_clarity(
            MaterialTier::CapsuleLiquidGlass,
            GlassClarityMode::BalancedClear,
        );
        assert!(ultra.tint.abs() < 1e-6, "UltraClear stays tint-free");
        assert!(balanced.tint > 0.0, "default BalancedClear carries readability tint");
        assert!(frosted.tint > balanced.tint, "Frosted tints more than BalancedClear");
        let dock_balanced = GlassMaterialConfig::preset_with_clarity(
            MaterialTier::CrystalClearLens,
            GlassClarityMode::BalancedClear,
        );
        assert!(
            (dock_balanced.tint - balanced.tint * 0.5).abs() < 1e-6,
            "Dock lens tint is halved so icons do not grey out"
        );
    }
}
