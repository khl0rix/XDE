#pragma once

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    XDE_SHADER_KAWASE_DOWN = 0,
    XDE_SHADER_KAWASE_UP = 1,
    XDE_SHADER_LIQUID_GLASS_FUSED = 2,
    XDE_SHADER_ROUNDED_WINDOW = 3,
    XDE_SHADER_SPOTLIGHT_LIQUID = 4,
    XDE_SHADER_WINDOW_SHADOW = 5,
} XdeShaderId;

typedef enum {
    XDE_MATERIAL_CRYSTAL_CLEAR_LENS = 0,
    XDE_MATERIAL_CAPSULE_LIQUID_GLASS = 1,
    XDE_MATERIAL_FROSTED_LIQUID_GLASS = 2,
    XDE_MATERIAL_DEEP_ATMOSPHERIC_GLASS = 3,
    XDE_MATERIAL_ADAPTIVE_WINDOW_GLASS = 4,
} XdeMaterialTier;

typedef enum {
    XDE_CLARITY_ULTRA_CLEAR = 0,
    XDE_CLARITY_BALANCED_CLEAR = 1,
    XDE_CLARITY_FROSTED = 2,
} XdeGlassClarityMode;

typedef enum {
    XDE_SPRING_CONTROL_CENTER_OPEN = 0,
    XDE_SPRING_CONTROL_CENTER_CLOSE = 1,
    XDE_SPRING_POPOVER_SNAP = 2,
    XDE_SPRING_POPOVER_DISSOLVE = 3,
    XDE_SPRING_SPOTLIGHT_FAN = 4,
    XDE_SPRING_NOTIFICATION_SLIDE = 5,
    XDE_SPRING_APPS_BLOOM = 6,
    XDE_SPRING_REVEAL_DESKTOP = 7,
    XDE_SPRING_DOCK_BOUNCE = 8,
} XdeSpringPreset;

typedef struct {
    float blur_radius;
    float saturation_mul;
    float contrast;
    float contrast_center;
    float brightness_shift;
    float frost_shoulder;
    float grain_amount;
    float adaptive_frost;
    float carve_depth;

    float strength;
    float refraction_style;
    float edge_size;
    float rim_width;
    float reach;
    float falloff;
    float rgb_fringing;
    float backdrop_zoom;
    float ior;
    float caustic_strength;

    float gloss;
    float specular_strength;
    float fresnel_angle;
    float fresnel_width;
    float fresnel_two_sided;
    float edge_shadow;
    float edge_glow;
    float shadow;
    float tint;
    float tint_r;
    float tint_g;
    float tint_b;
    float tint_a;

    float bevel_power;
    float outer_lip;
    float wide_bleed;
    float wide_dark_glow;
    float rim_ease;
    float rim_glow_len;
    float tint_max;
    float shadow_alpha;
    float shadow_blur;
    float shadow_y;
} XdeGlassMaterialConfig;

typedef struct {
    int32_t passes;
    float blend;
    float padding_px;
} XdeKawaseConfig;

typedef enum {
    XDE_DOCK_SIDE_LEFT = 0,
    XDE_DOCK_SIDE_TOP = 1,
    XDE_DOCK_SIDE_RIGHT = 2,
    XDE_DOCK_SIDE_BOTTOM = 3,
} XdeDockSide;

typedef struct {
    XdeDockSide side;
    int32_t sine_mode;
    float k;
    float j;
    float win_x;
    float win_y;
    float win_w;
    float win_h;
    float icon_x;
    float icon_y;
    float icon_w;
    float icon_h;
    float mon_w;
    float mon_h;
} XdeMagicLampState;

typedef struct {
    float x;
    float y;
} XdeVertex2D;

typedef struct {
    float bounds_x1;
    float bounds_y1;
    float bounds_x2;
    float bounds_y2;
    float clip_radius;
    float border_width;
    float exponent;
    float pixel_step_x;
    float pixel_step_y;
} XdeRoundedUniforms;

typedef struct {
    float mean_luma;
    int32_t is_light_bg;
} XdeLumaResult;

const char *xde_shader_get_decls(XdeShaderId id);
const char *xde_shader_get_body(XdeShaderId id);
XdeGlassMaterialConfig xde_material_get_preset(XdeMaterialTier tier);
XdeGlassMaterialConfig xde_material_get_preset_with_clarity(XdeMaterialTier tier, XdeGlassClarityMode clarity);
float xde_spring_sample(XdeSpringPreset preset, float t_ms, float initial_velocity);
float xde_spring_settling_ms(XdeSpringPreset preset);
XdeKawaseConfig xde_kawase_compute(float scaled_radius);
int32_t xde_kawase_level_size(int32_t size, int32_t level);
int32_t xde_fbo_aligned_capacity(int32_t needed, int32_t current);
XdeVertex2D xde_magic_lamp_deform(const XdeMagicLampState *state, float actor_w, float actor_h, float tx, float ty);
XdeRoundedUniforms xde_rounded_compute(
    float actor_w, float actor_h,
    float x1, float y1, float x2, float y2,
    float outer_radius, float smoothing, float border_width);
XdeLumaResult xde_luma_sample_file(const char *path_utf8, float strip_fraction, int32_t prev_light);

#ifdef __cplusplus
}
#endif
