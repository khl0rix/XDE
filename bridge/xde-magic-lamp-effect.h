#pragma once

#include <clutter/clutter.h>

G_BEGIN_DECLS

#define XDE_TYPE_MAGIC_LAMP_EFFECT (xde_magic_lamp_effect_get_type ())
G_DECLARE_FINAL_TYPE (XdeMagicLampEffect, xde_magic_lamp_effect, XDE, MAGIC_LAMP_EFFECT, ClutterDeformEffect)

XdeMagicLampEffect *xde_magic_lamp_effect_new (void);

void xde_magic_lamp_effect_configure (XdeMagicLampEffect *self,
                                      int side, gboolean sine_mode,
                                      float win_x, float win_y, float win_w, float win_h,
                                      float icon_x, float icon_y, float icon_w, float icon_h,
                                      float mon_w, float mon_h);

void xde_magic_lamp_effect_set_progress (XdeMagicLampEffect *self, float k, float j);

G_END_DECLS
