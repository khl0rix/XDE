#include "xde-backdrop-capture.h"
#include "xde-blit-common.h"

struct _XdeBackdropCapture {
    ClutterEffect parent_instance;

    float blur_radius;
    float scale_factor;
    float last_cap_scale;
    gboolean live_input;
    int pad_off_x;
    int pad_off_y;
    XdeKawasePyramid pyr;
};

G_DEFINE_FINAL_TYPE (XdeBackdropCapture, xde_backdrop_capture, CLUTTER_TYPE_EFFECT)

static gboolean
xde_backdrop_capture_modify_paint_volume (ClutterEffect      *effect G_GNUC_UNUSED,
                                          ClutterPaintVolume *volume)
{
    /* Expand paint volume by the 16px logical padded capture margin so Mutter
     * never culls live backdrop recapture when content moves just outside the panel. */
    const float pad = 16.0f;
    graphene_point3d_t origin;
    clutter_paint_volume_get_origin (volume, &origin);
    float w = clutter_paint_volume_get_width (volume);
    float h = clutter_paint_volume_get_height (volume);

    origin.x -= pad;
    origin.y -= pad;
    clutter_paint_volume_set_origin (volume, &origin);
    clutter_paint_volume_set_width (volume, w + 2.0f * pad);
    clutter_paint_volume_set_height (volume, h + 2.0f * pad);
    return TRUE;
}

static void
xde_backdrop_capture_paint_node (ClutterEffect           *effect,
                                 ClutterPaintNode        *node,
                                 ClutterPaintContext     *paint_context,
                                 ClutterEffectPaintFlags  flags G_GNUC_UNUSED)
{
    XdeBackdropCapture *self = XDE_BACKDROP_CAPTURE (effect);
    ClutterActor *actor = clutter_actor_meta_get_actor (CLUTTER_ACTOR_META (effect));
    if (!actor)
        return;

    ClutterActorBox box;
    clutter_actor_get_allocation_box (actor, &box);
    float bw = box.x2 - box.x1;
    float bh = box.y2 - box.y1;

    CoglFramebuffer *source_fb = clutter_paint_context_get_framebuffer (paint_context);
    CoglContext *ctx = source_fb ? cogl_framebuffer_get_context (source_fb) : self->pyr.ctx;

    if (source_fb && ctx && bw > 1.0f && bh > 1.0f) {
        float rscale = clutter_actor_get_resource_scale (actor);
        float phys_scale = MAX (MAX (1.0f, self->scale_factor), MAX (1.0f, rscale));
        int pad_px = (int) roundf (16.0f * phys_scale);
        XdeBlitGeometry geom;
        int pad_x = 0, pad_y = 0;
        if (xde_compute_blit_geometry_padded (source_fb, bw, bh, pad_px, &geom,
                                              NULL, NULL, NULL, NULL, &pad_x, &pad_y)) {
            ClutterStageView *view = clutter_paint_context_get_stage_view (paint_context);
            float vscale = (view && clutter_stage_view_get_framebuffer (view) == source_fb)
                               ? clutter_stage_view_get_scale (view)
                               : 0.0f;
            self->last_cap_scale = vscale > 0.0f ? vscale : phys_scale;
            self->pad_off_x = pad_x;
            self->pad_off_y = pad_y;
            gboolean reuse_frozen = !self->live_input &&
                                    self->pyr.have_capture &&
                                    self->pyr.down[0].texture != NULL &&
                                    ABS (self->pyr.last_phys_w - geom.phys_w) <= 1 &&
                                    ABS (self->pyr.last_phys_h - geom.phys_h) <= 1;
            if (!reuse_frozen) {
                XdeKawaseConfig kcfg = xde_kawase_compute (self->blur_radius * phys_scale);
                if (xde_pyramid_ensure (&self->pyr, ctx, geom.phys_w, geom.phys_h, kcfg.passes)) {
                    xde_pyramid_capture_and_blur (&self->pyr, source_fb, paint_context,
                                                  &geom, kcfg.passes, kcfg.blend);
                }
            }
        }
    }

    /* Paint children (frameless Control Center capsules) normally ON TOP using the captured backdrop! */
    ClutterPaintNode *an = clutter_actor_node_new (actor, -1);
    clutter_paint_node_add_child (node, an);
    clutter_paint_node_unref (an);
}

static void
xde_backdrop_capture_dispose (GObject *obj)
{
    xde_pyramid_release (&XDE_BACKDROP_CAPTURE (obj)->pyr);
    G_OBJECT_CLASS (xde_backdrop_capture_parent_class)->dispose (obj);
}

static void
xde_backdrop_capture_class_init (XdeBackdropCaptureClass *klass)
{
    G_OBJECT_CLASS (klass)->dispose = xde_backdrop_capture_dispose;
    CLUTTER_EFFECT_CLASS (klass)->modify_paint_volume = xde_backdrop_capture_modify_paint_volume;
    CLUTTER_EFFECT_CLASS (klass)->paint_node = xde_backdrop_capture_paint_node;
}

static void
xde_backdrop_capture_init (XdeBackdropCapture *self)
{
    self->blur_radius = 12.0f;
    self->scale_factor = 1.0f;
    self->last_cap_scale = 1.0f;
    self->live_input = TRUE;
    self->pad_off_x = 0;
    self->pad_off_y = 0;
    self->pyr.active_passes = -1;
    self->pyr.active_wide_passes = -1;
}

/**
 * xde_backdrop_capture_new:
 * @blur_radius: Kawase blur radius in logical px for the shared pyramid
 *
 * Returns: (transfer none): A new #XdeBackdropCapture.
 */
XdeBackdropCapture *
xde_backdrop_capture_new (float blur_radius)
{
    XdeBackdropCapture *self = g_object_new (XDE_TYPE_BACKDROP_CAPTURE, NULL);
    self->blur_radius = CLAMP (blur_radius, 0.0f, 120.0f);
    return self;
}

void
xde_backdrop_capture_set_blur_radius (XdeBackdropCapture *self, float blur_radius)
{
    g_return_if_fail (XDE_IS_BACKDROP_CAPTURE (self));
    float br = CLAMP (blur_radius, 0.0f, 120.0f);
    if (fabsf (self->blur_radius - br) < 1e-3f)
        return;
    self->blur_radius = br;
    xde_pyramid_invalidate (&self->pyr);
    if (clutter_actor_meta_get_actor (CLUTTER_ACTOR_META (self)) != NULL)
        clutter_effect_queue_repaint (CLUTTER_EFFECT (self));
}

void
xde_backdrop_capture_set_scale_factor (XdeBackdropCapture *self, float scale)
{
    g_return_if_fail (XDE_IS_BACKDROP_CAPTURE (self));
    float sc = MAX (1.0f, scale);
    if (fabsf (self->scale_factor - sc) < 1e-3f)
        return;
    self->scale_factor = sc;
    if (clutter_actor_meta_get_actor (CLUTTER_ACTOR_META (self)) != NULL)
        clutter_effect_queue_repaint (CLUTTER_EFFECT (self));
}

void
xde_backdrop_capture_set_live_input (XdeBackdropCapture *self, gboolean live)
{
    g_return_if_fail (XDE_IS_BACKDROP_CAPTURE (self));
    gboolean was_live = self->live_input;
    self->live_input = live;
    /* Thawing: the frozen pyramid no longer matches the live backdrop. */
    if (live && !was_live) {
        xde_pyramid_invalidate (&self->pyr);
        if (clutter_actor_meta_get_actor (CLUTTER_ACTOR_META (self)) != NULL)
            clutter_effect_queue_repaint (CLUTTER_EFFECT (self));
    }
}

void
xde_backdrop_capture_invalidate (XdeBackdropCapture *self)
{
    g_return_if_fail (XDE_IS_BACKDROP_CAPTURE (self));
    xde_pyramid_invalidate (&self->pyr);
    if (clutter_actor_meta_get_actor (CLUTTER_ACTOR_META (self)) != NULL)
        clutter_effect_queue_repaint (CLUTTER_EFFECT (self));
}

/**
 * xde_backdrop_capture_peek_textures: (skip)
 */
gboolean
xde_backdrop_capture_peek_textures (XdeBackdropCapture  *self,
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
                                    float               *out_cap_scale)
{
    if (!self || !self->pyr.have_capture || !self->pyr.down[0].texture ||
        self->pyr.last_phys_w <= 1 || self->pyr.last_phys_h <= 1)
        return FALSE;

    XdeFboTarget *blur_rt = xde_pyramid_blurred_target (&self->pyr);
    XdeFboTarget *wide_rt = xde_pyramid_wide_target (&self->pyr);
    int want_mid = (self->last_cap_scale >= 1.5f) ? 3 : 2;
    XdeFboTarget *mid_rt = blur_rt;
    while (want_mid > 0 && (want_mid > self->pyr.active_wide_passes || !self->pyr.down[want_mid].texture))
        want_mid--;
    if (want_mid > 0 && self->pyr.down[want_mid].texture)
        mid_rt = &self->pyr.down[want_mid];

    *out_blur_tex = blur_rt->texture;
    *out_blur_rw = (float) blur_rt->used_w / (float) MAX (1, blur_rt->width);
    *out_blur_rh = (float) blur_rt->used_h / (float) MAX (1, blur_rt->height);
    if (out_mid_tex) *out_mid_tex = mid_rt->texture;
    if (out_mid_rw) *out_mid_rw = (float) mid_rt->used_w / (float) MAX (1, mid_rt->width);
    if (out_mid_rh) *out_mid_rh = (float) mid_rt->used_h / (float) MAX (1, mid_rt->height);
    *out_sharp_tex = self->pyr.down[0].texture;
    *out_sharp_rw = (float) self->pyr.down[0].used_w / (float) MAX (1, self->pyr.down[0].width);
    *out_sharp_rh = (float) self->pyr.down[0].used_h / (float) MAX (1, self->pyr.down[0].height);
    if (out_wide_tex) *out_wide_tex = wide_rt->texture;
    if (out_wide_rw) *out_wide_rw = (float) wide_rt->used_w / (float) MAX (1, wide_rt->width);
    if (out_wide_rh) *out_wide_rh = (float) wide_rt->used_h / (float) MAX (1, wide_rt->height);
    *out_raw_x = self->pyr.last_raw_x;
    *out_raw_y = self->pyr.last_raw_y;
    *out_phys_w = self->pyr.last_phys_w;
    *out_phys_h = self->pyr.last_phys_h;
    if (out_pad_x) *out_pad_x = self->pad_off_x;
    if (out_pad_y) *out_pad_y = self->pad_off_y;
    if (out_source_fb) *out_source_fb = self->pyr.last_source_fb;
    if (out_cap_scale) *out_cap_scale = self->last_cap_scale;
    return TRUE;
}
