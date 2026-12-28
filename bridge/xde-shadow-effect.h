#pragma once

#include <clutter/clutter.h>

G_BEGIN_DECLS

#define XDE_TYPE_SHADOW_EFFECT (xde_shadow_effect_get_type ())
G_DECLARE_FINAL_TYPE (XdeShadowEffect, xde_shadow_effect, XDE, SHADOW_EFFECT, ClutterEffect)

XdeShadowEffect *xde_shadow_effect_new (void);

void xde_shadow_effect_update (XdeShadowEffect *self,
                               float x1, float y1, float x2, float y2,
                               float radius,
                               float offset_x, float offset_y,
                               float blur, float spread, float opacity);

G_END_DECLS
