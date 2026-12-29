#include "xde-backdrop-capture.h"
#include "xde-blit-common.h"

struct _XdeBackdropCapture {
    ClutterEffect parent_instance;

    float blur_radius;
    float scale_factor;
    gboolean live_input;
    XdeKawasePyramid pyr;
};

G_DEFINE_FINAL_TYPE (XdeBackdropCapture, xde_backdrop_capture, CLUTTER_TYPE_EFFECT)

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
        XdeBlitGeometry geom;
        if (xde_compute_blit_geometry (source_fb, bw, bh, &geom)) {
            /* Frozen input (set_live_input FALSE, e.g. overview transitions):
             * reuse the last pyramid instead of re-blitting + re-blurring on
             * every paint. Mirrors the standalone glass effect's reuse_frozen
             * condition. NOTE: not compiled on the dev machine (no Mutter
             * headers); verify on the GNOME 50 target. */
            gboolean reuse_frozen = !self->live_input &&
                                    self->pyr.have_capture &&
                                    self->pyr.down[0].texture != NULL &&
                                    ABS (self->pyr.last_phys_w - geom.phys_w) <= 1 &&
                                    ABS (self->pyr.last_phys_h - geom.phys_h) <= 1;
            if (!reuse_frozen) {
                float rscale = clutter_actor_get_resource_scale (actor);
                float phys_scale = MAX (MAX (1.0f, self->scale_factor), MAX (1.0f, rscale));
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
    CLUTTER_EFFECT_CLASS (klass)->paint_node = xde_backdrop_capture_paint_node;
}

static void
xde_backdrop_capture_init (XdeBackdropCapture *self)
{
    self->blur_radius = 12.0f;
    self->scale_factor = 1.0f;
    self->live_input = TRUE;
    self->pyr.active_passes = -1;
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
xde_backdrop_capture_peek_textures (XdeBackdropCapture *self,
                                    CoglTexture       **out_blur_tex,
                                    float              *out_blur_rw,
                                    float              *out_blur_rh,
                                    CoglTexture       **out_sharp_tex,
                                    float              *out_sharp_rw,
                                    float              *out_sharp_rh,
                                    int                *out_raw_x,
                                    int                *out_raw_y,
                                    int                *out_phys_w,
                                    int                *out_phys_h)
{
    if (!self || !self->pyr.have_capture || !self->pyr.down[0].texture ||
        self->pyr.last_phys_w <= 1 || self->pyr.last_phys_h <= 1)
        return FALSE;

    XdeFboTarget *blur_rt = xde_pyramid_blurred_target (&self->pyr);
    *out_blur_tex = blur_rt->texture;
    *out_blur_rw = (float) blur_rt->used_w / (float) MAX (1, blur_rt->width);
    *out_blur_rh = (float) blur_rt->used_h / (float) MAX (1, blur_rt->height);
    *out_sharp_tex = self->pyr.down[0].texture;
    *out_sharp_rw = (float) self->pyr.down[0].used_w / (float) MAX (1, self->pyr.down[0].width);
    *out_sharp_rh = (float) self->pyr.down[0].used_h / (float) MAX (1, self->pyr.down[0].height);
    *out_raw_x = self->pyr.last_raw_x;
    *out_raw_y = self->pyr.last_raw_y;
    *out_phys_w = self->pyr.last_phys_w;
    *out_phys_h = self->pyr.last_phys_h;
    return TRUE;
}
