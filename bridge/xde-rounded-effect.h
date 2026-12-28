#pragma once

#include <clutter/clutter.h>

G_BEGIN_DECLS

#define XDE_TYPE_ROUNDED_EFFECT (xde_rounded_effect_get_type ())
G_DECLARE_FINAL_TYPE (XdeRoundedEffect, xde_rounded_effect, XDE, ROUNDED_EFFECT, ClutterOffscreenEffect)

XdeRoundedEffect *xde_rounded_effect_new (void);

void xde_rounded_effect_update (XdeRoundedEffect *self,
                                float x1, float y1, float x2, float y2,
                                float radius, float smoothing, float border_width,
                                float border_r, float border_g, float border_b, float border_a);

G_END_DECLS
