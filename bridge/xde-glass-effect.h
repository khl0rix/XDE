#pragma once

#include <clutter/clutter.h>
#include "xde-backdrop-capture.h"

G_BEGIN_DECLS

#define XDE_TYPE_GLASS_EFFECT (xde_glass_effect_get_type ())
G_DECLARE_FINAL_TYPE (XdeGlassEffect, xde_glass_effect, XDE, GLASS_EFFECT, ClutterEffect)

XdeGlassEffect *xde_glass_effect_new (int tier);

void xde_glass_effect_set_tier (XdeGlassEffect *self, int tier);
void xde_glass_effect_set_clarity_mode (XdeGlassEffect *self, int clarity);
void xde_glass_effect_set_tint_amount (XdeGlassEffect *self, float amount);
void xde_glass_effect_set_corner_radius (XdeGlassEffect *self, float radius);
void xde_glass_effect_set_corners (XdeGlassEffect *self, gboolean top, gboolean bottom);
void xde_glass_effect_set_blur_radius (XdeGlassEffect *self, float radius);
void xde_glass_effect_set_blur_mix (XdeGlassEffect *self, float blur_mix);
void xde_glass_effect_set_snapshot_mode (XdeGlassEffect *self, gboolean snapshot);
void xde_glass_effect_set_inactive_tint (XdeGlassEffect *self, float tint);
void xde_glass_effect_set_active_glow (XdeGlassEffect *self, float active_glow);
void xde_glass_effect_set_opacity_factor (XdeGlassEffect *self, float opacity_factor);
void xde_glass_effect_set_paint_foreground (XdeGlassEffect *self, gboolean paint_foreground);
void xde_glass_effect_set_clip_rect (XdeGlassEffect *self, float x, float y, float width, float height);
void xde_glass_effect_clear_clip_rect (XdeGlassEffect *self);
void xde_glass_effect_set_shared_backdrop (XdeGlassEffect *self, XdeBackdropCapture *capture, float offset_x, float offset_y);
void xde_glass_effect_clear_shared_backdrop (XdeGlassEffect *self);
void xde_glass_effect_set_pointer (XdeGlassEffect *self, float x, float y, float active);
void xde_glass_effect_set_scale_factor (XdeGlassEffect *self, float scale);
void xde_glass_effect_set_live_input (XdeGlassEffect *self, gboolean live);
void xde_glass_effect_invalidate_cache (XdeGlassEffect *self);

void xde_glass_effect_set_lamp_projection (XdeGlassEffect *self, float k, float j, float target_x, float target_y, float target_width);
void xde_glass_effect_set_feather (XdeGlassEffect *self, float width);

G_END_DECLS
