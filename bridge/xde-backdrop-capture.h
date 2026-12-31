#pragma once

#include <clutter/clutter.h>
#include <cogl/cogl.h>

G_BEGIN_DECLS

#define XDE_TYPE_BACKDROP_CAPTURE (xde_backdrop_capture_get_type ())
G_DECLARE_FINAL_TYPE (XdeBackdropCapture, xde_backdrop_capture, XDE, BACKDROP_CAPTURE, ClutterEffect)

XdeBackdropCapture *xde_backdrop_capture_new (float blur_radius);

void xde_backdrop_capture_set_blur_radius (XdeBackdropCapture *self, float blur_radius);
void xde_backdrop_capture_set_scale_factor (XdeBackdropCapture *self, float scale);
void xde_backdrop_capture_set_live_input (XdeBackdropCapture *self, gboolean live);
void xde_backdrop_capture_invalidate (XdeBackdropCapture *self);

/* Internal C helper (not introspected) for child XdeGlassEffect capsules */
gboolean xde_backdrop_capture_peek_textures (XdeBackdropCapture  *self,
                                             CoglTexture        **out_blur_tex,
                                             float               *out_blur_rw,
                                             float               *out_blur_rh,
                                             CoglTexture        **out_mid_tex,
                                             float               *out_mid_rw,
                                             float               *out_mid_rh,
                                             CoglTexture        **out_sharp_tex,
                                             float               *out_sharp_rw,
                                             float               *out_sharp_rh,
                                             CoglTexture        **out_wide_tex,
                                             float               *out_wide_rw,
                                             float               *out_wide_rh,
                                             int                 *out_raw_x,
                                             int                 *out_raw_y,
                                             int                 *out_phys_w,
                                             int                 *out_phys_h,
                                             int                 *out_pad_x,
                                             int                 *out_pad_y,
                                             CoglFramebuffer    **out_source_fb,
                                             float               *out_cap_scale);

G_END_DECLS
