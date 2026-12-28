//! XDE Native Rust Engine (`xde-core-native`) — FFI exports for `bridge/libxde.so`.

pub mod glass_params;
pub mod luma;
pub mod magic_lamp;
pub mod materials;
pub mod rounded;
pub mod spring;

use std::ffi::{CStr, CString};
use std::os::raw::c_char;
use std::path::Path;
use std::sync::OnceLock;

use glass_params::{KawaseConfig, aligned_fbo_capacity, compute_kawase_config, kawase_level_size};
use luma::{LumaResult, sample_wallpaper_top_strip};
use magic_lamp::{MagicLampState, Vertex2D, deform_vertex};
use materials::{GlassClarityMode, GlassMaterialConfig, MaterialTier};
use rounded::{RoundedUniforms, compute_rounded_uniforms};
use spring::{SpringPreset, sample_preset};
use xde_shaders::{ShaderId, get_shader};

struct CachedShaderCStr {
    decls: CString,
    body: CString,
}

fn shader_cstr(id: ShaderId) -> &'static CachedShaderCStr {
    static KAWASE_DOWN: OnceLock<CachedShaderCStr> = OnceLock::new();
    static KAWASE_UP: OnceLock<CachedShaderCStr> = OnceLock::new();
    static LIQUID_GLASS: OnceLock<CachedShaderCStr> = OnceLock::new();
    static ROUNDED: OnceLock<CachedShaderCStr> = OnceLock::new();
    static SPOTLIGHT: OnceLock<CachedShaderCStr> = OnceLock::new();
    static WINDOW_SHADOW: OnceLock<CachedShaderCStr> = OnceLock::new();

    let cell = match id {
        ShaderId::KawaseDown => &KAWASE_DOWN,
        ShaderId::KawaseUp => &KAWASE_UP,
        ShaderId::LiquidGlassFused => &LIQUID_GLASS,
        ShaderId::RoundedWindow => &ROUNDED,
        ShaderId::SpotlightLiquid => &SPOTLIGHT,
        ShaderId::WindowShadow => &WINDOW_SHADOW,
    };
    cell.get_or_init(|| {
        let s = get_shader(id);
        CachedShaderCStr {
            decls: CString::new(s.declarations).expect("shader decls contain NUL"),
            body: CString::new(s.body).expect("shader body contains NUL"),
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn xde_shader_get_decls(id: ShaderId) -> *const c_char {
    shader_cstr(id).decls.as_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn xde_shader_get_body(id: ShaderId) -> *const c_char {
    shader_cstr(id).body.as_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn xde_material_get_preset(tier: MaterialTier) -> GlassMaterialConfig {
    GlassMaterialConfig::preset(tier)
}

#[unsafe(no_mangle)]
pub extern "C" fn xde_material_get_preset_with_clarity(
    tier: MaterialTier,
    clarity: GlassClarityMode,
) -> GlassMaterialConfig {
    GlassMaterialConfig::preset_with_clarity(tier, clarity)
}

#[unsafe(no_mangle)]
pub extern "C" fn xde_spring_sample(preset: SpringPreset, t_ms: f32, initial_velocity: f32) -> f32 {
    sample_preset(preset, t_ms, initial_velocity)
}

#[unsafe(no_mangle)]
pub extern "C" fn xde_spring_settling_ms(preset: SpringPreset) -> f32 {
    preset.spec().settling_ms
}

#[unsafe(no_mangle)]
pub extern "C" fn xde_kawase_compute(scaled_radius: f32) -> KawaseConfig {
    compute_kawase_config(scaled_radius)
}

#[unsafe(no_mangle)]
pub extern "C" fn xde_kawase_level_size(size: i32, level: i32) -> i32 {
    kawase_level_size(size, level)
}

#[unsafe(no_mangle)]
pub extern "C" fn xde_fbo_aligned_capacity(needed: i32, current: i32) -> i32 {
    aligned_fbo_capacity(needed, current)
}

#[unsafe(no_mangle)]
pub extern "C" fn xde_magic_lamp_deform(
    state: *const MagicLampState,
    actor_w: f32,
    actor_h: f32,
    tx: f32,
    ty: f32,
) -> Vertex2D {
    if state.is_null() {
        return Vertex2D {
            x: tx * actor_w,
            y: ty * actor_h,
        };
    }
    // SAFETY: Caller passes valid pointer to initialized MagicLampState.
    let st = unsafe { &*state };
    deform_vertex(st, actor_w, actor_h, tx, ty)
}

#[unsafe(no_mangle)]
pub extern "C" fn xde_rounded_compute(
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
    compute_rounded_uniforms(
        actor_w,
        actor_h,
        x1,
        y1,
        x2,
        y2,
        outer_radius,
        smoothing,
        border_width,
    )
}

#[unsafe(no_mangle)]
pub extern "C" fn xde_luma_sample_file(
    path_utf8: *const c_char,
    strip_fraction: f32,
    prev_light: i32,
) -> LumaResult {
    if path_utf8.is_null() {
        return LumaResult {
            mean_luma: -1.0,
            is_light_bg: prev_light,
        };
    }
    // SAFETY: Caller passes valid NUL-terminated UTF-8 path string.
    let Ok(raw) = (unsafe { CStr::from_ptr(path_utf8) }).to_str() else {
        return LumaResult {
            mean_luma: -1.0,
            is_light_bg: prev_light,
        };
    };
    let clean = raw.strip_prefix("file://").unwrap_or(raw);
    sample_wallpaper_top_strip(Path::new(clean), strip_fraction, prev_light != 0)
}
