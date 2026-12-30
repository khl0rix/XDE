#pragma once

#include <clutter/clutter.h>

G_BEGIN_DECLS

#define XDE_TYPE_SPOTLIGHT_EFFECT (xde_spotlight_effect_get_type ())
G_DECLARE_FINAL_TYPE (XdeSpotlightEffect, xde_spotlight_effect, XDE, SPOTLIGHT_EFFECT, ClutterEffect)

XdeSpotlightEffect *xde_spotlight_effect_new (void);

void xde_spotlight_effect_set_layout (XdeSpotlightEffect *self,
                                      float pill_cx, float pill_cy,
                                      float pill_hw, float pill_hh,
                                      float b0_x, float b0_r,
                                      float b1_x, float b1_r,
                                      float b2_x, float b2_r,
                                      float b3_x, float b3_r,
                                      float metaball_k);

void xde_spotlight_effect_set_state (XdeSpotlightEffect *self,
                                     float blur_mix,
                                     float opacity_factor,
                                     int   active_idx,
                                     int   clarity_mode);

void xde_spotlight_effect_set_pointer (XdeSpotlightEffect *self, float pointer_x, float active);
void xde_spotlight_effect_set_scale_factor (XdeSpotlightEffect *self, float scale);
void xde_spotlight_effect_set_tint_amount (XdeSpotlightEffect *self, float amount);

G_END_DECLS
