//! XDE Liquid Glass v3 — Compile-Time Validated WGSL Shaders (Naga 30).
//!
//! All 5 shaders (KawaseDown, KawaseUp, LiquidGlassFused Carved-Center v3,
//! RoundedWindow, SpotlightLiquid Metaball) are authored in strongly-typed WGSL,
//! statically validated at build time, and compiled to both Cogl GLSL snippets and SPIR-V.

include!(concat!(env!("OUT_DIR"), "/shaders_gen.rs"));

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(C)]
pub enum ShaderId {
    KawaseDown = 0,
    KawaseUp = 1,
    LiquidGlassFused = 2,
    RoundedWindow = 3,
    SpotlightLiquid = 4,
    WindowShadow = 5,
}

pub struct CoglSnippetSource {
    pub declarations: &'static str,
    pub body: &'static str,
    pub raw_glsl: &'static str,
    pub spv_words: usize,
}

pub fn get_shader(id: ShaderId) -> CoglSnippetSource {
    match id {
        ShaderId::KawaseDown => CoglSnippetSource {
            declarations: KAWASE_DOWN_COGL_DECLS,
            body: KAWASE_DOWN_COGL_BODY,
            raw_glsl: KAWASE_DOWN_GLSL_RAW,
            spv_words: KAWASE_DOWN_SPV_WORDS,
        },
        ShaderId::KawaseUp => CoglSnippetSource {
            declarations: KAWASE_UP_COGL_DECLS,
            body: KAWASE_UP_COGL_BODY,
            raw_glsl: KAWASE_UP_GLSL_RAW,
            spv_words: KAWASE_UP_SPV_WORDS,
        },
        ShaderId::LiquidGlassFused => CoglSnippetSource {
            declarations: LIQUID_GLASS_FUSED_COGL_DECLS,
            body: LIQUID_GLASS_FUSED_COGL_BODY,
            raw_glsl: LIQUID_GLASS_FUSED_GLSL_RAW,
            spv_words: LIQUID_GLASS_FUSED_SPV_WORDS,
        },
        ShaderId::RoundedWindow => CoglSnippetSource {
            declarations: ROUNDED_WINDOW_COGL_DECLS,
            body: ROUNDED_WINDOW_COGL_BODY,
            raw_glsl: ROUNDED_WINDOW_GLSL_RAW,
            spv_words: ROUNDED_WINDOW_SPV_WORDS,
        },
        ShaderId::SpotlightLiquid => CoglSnippetSource {
            declarations: SPOTLIGHT_LIQUID_COGL_DECLS,
            body: SPOTLIGHT_LIQUID_COGL_BODY,
            raw_glsl: SPOTLIGHT_LIQUID_GLSL_RAW,
            spv_words: SPOTLIGHT_LIQUID_SPV_WORDS,
        },
        ShaderId::WindowShadow => CoglSnippetSource {
            declarations: WINDOW_SHADOW_COGL_DECLS,
            body: WINDOW_SHADOW_COGL_BODY,
            raw_glsl: WINDOW_SHADOW_GLSL_RAW,
            spv_words: WINDOW_SHADOW_SPV_WORDS,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_six_shaders_compiled_to_glsl_and_spv() {
        for id in [
            ShaderId::KawaseDown,
            ShaderId::KawaseUp,
            ShaderId::LiquidGlassFused,
            ShaderId::RoundedWindow,
            ShaderId::SpotlightLiquid,
            ShaderId::WindowShadow,
        ] {
            let s = get_shader(id);
            assert!(s.spv_words > 20, "{id:?} SPIR-V unexpectedly small");
            assert!(
                s.declarations.contains("uniform "),
                "{id:?} missing uniform decls"
            );
            assert!(
                !s.declarations.contains("layout(") && !s.declarations.contains("_group_0_binding_"),
                "{id:?} still has unflattened UBO/layout"
            );
            assert!(
                !s.declarations.contains(" gl_"),
                "{id:?} contains reserved GLSL `gl_` identifier"
            );
            assert!(
                s.declarations.contains("vec4 xde_fs_eval(vec2 xde_uv)"),
                "{id:?} missing wrapped xde_fs_eval"
            );
            assert!(
                !s.body.contains("return;"),
                "{id:?} body must not contain bare return"
            );
            assert!(
                s.body.contains("cogl_color_out = xde_fs_eval(cogl_tex_coord0_in.xy) * cogl_color_in;"),
                "{id:?} unexpected body"
            );
            if id != ShaderId::WindowShadow {
                assert!(
                    s.declarations.contains("cogl_sampler0"),
                    "{id:?} missing cogl_sampler0"
                );
            }
        }

        let sh = get_shader(ShaderId::WindowShadow);
        for field in ["quad_w", "quad_h", "inner_left", "inner_top", "inner_radius", "shadow_left", "shadow_sigma", "shadow_opacity"] {
            assert!(
                sh.declarations.contains(&format!("uniform float {field};")),
                "WindowShadow missing uniform `{field}`"
            );
        }

        let glass = get_shader(ShaderId::LiquidGlassFused);
        assert!(glass.declarations.contains("cogl_sampler1"), "LiquidGlassFused missing sharp cogl_sampler1");
        assert!(glass.declarations.contains("cogl_sampler2"), "LiquidGlassFused missing wide cogl_sampler2");
        for field in [
            "width", "height", "blur_mix", "active_glow", "adaptive_frost",
            "carve_depth", "ior", "caustic_strength", "sub_off_x", "sub_scale_x",
            "sharp_region_w", "wide_region_w", "pointer_active", "specular_strength",
            "bevel_power", "outer_lip", "wide_bleed", "tint_max", "shadow_alpha",
        ] {
            assert!(
                glass.declarations.contains(&format!("uniform float {field};")),
                "LiquidGlassFused missing uniform `{field}`"
            );
        }

        let spot = get_shader(ShaderId::SpotlightLiquid);
        assert!(spot.declarations.contains("cogl_sampler1"), "SpotlightLiquid missing sharp cogl_sampler1");
        assert!(spot.declarations.contains("cogl_sampler2"), "SpotlightLiquid missing wide cogl_sampler2");
        for field in ["pill_cx", "pill_hw", "bubble_a_x", "bubble_d_r", "metaball_k", "active_idx", "wide_region_w", "shadow_alpha"] {
            assert!(
                spot.declarations.contains(&format!("uniform float {field};")),
                "SpotlightLiquid missing uniform `{field}`"
            );
        }
    }
}
