#include "xde-shadow-effect.h"
#include "xde-blit-common.h"

#include <math.h>

struct _XdeShadowEffect {
    ClutterEffect parent_instance;

    float bx1;
    float by1;
    float bx2;
    float by2;
    float radius;
    float offset_x;
    float offset_y;
    float blur;
    float spread;
    float opacity;
    float pad;
    gboolean has_params;

    CoglContext  *pipe_ctx;
    CoglTexture  *dummy_tex;
    CoglPipeline *pipe;
};

G_DEFINE_FINAL_TYPE (XdeShadowEffect, xde_shadow_effect, CLUTTER_TYPE_EFFECT)

static float
compute_shadow_pad (float blur, float ox, float oy, float spread)
{
    float sigma = MAX (0.75f, blur * 0.5f);
    return ceilf (sigma * 3.2f + fabsf (ox) + fabsf (oy) + MAX (0.0f, spread) + 12.0f);
}

static gboolean
ensure_shadow_pipeline (XdeShadowEffect *self, CoglContext *ctx)
{
    if (self->pipe && self->pipe_ctx == ctx)
        return TRUE;

    g_clear_object (&self->pipe);
    g_clear_object (&self->dummy_tex);
    self->pipe_ctx = ctx;

    /* 1x1 white pixel texture supplies guaranteed [0,1] cogl_tex_coord0_in UV without any FBO! */
    static const uint8_t white_px[4] = { 255, 255, 255, 255 };
    GError *err = NULL;
    self->dummy_tex = cogl_texture_2d_new_from_data (
        ctx, 1, 1, COGL_PIXEL_FORMAT_RGBA_8888_PRE, 4, white_px, &err);
    if (!self->dummy_tex) {
        g_clear_error (&err);
        return FALSE;
    }

    self->pipe = cogl_pipeline_new (ctx);
    cogl_pipeline_set_layer_texture (self->pipe, 0, self->dummy_tex);
    cogl_pipeline_set_layer_filters (self->pipe, 0,
                                     COGL_PIPELINE_FILTER_NEAREST,
                                     COGL_PIPELINE_FILTER_NEAREST);
    cogl_pipeline_add_snippet (self->pipe, xde_shared_snippet (XDE_SHADER_WINDOW_SHADOW));
    return TRUE;
}

static gboolean
xde_shadow_effect_modify_paint_volume (ClutterEffect      *effect,
                                       ClutterPaintVolume *volume)
{
    XdeShadowEffect *self = XDE_SHADOW_EFFECT (effect);
    if (!self->has_params || self->opacity <= 0.001f || self->pad <= 0.5f)
        return TRUE;

    graphene_point3d_t origin;
    clutter_paint_volume_get_origin (volume, &origin);
    float w = clutter_paint_volume_get_width (volume);
    float h = clutter_paint_volume_get_height (volume);

    float p = self->pad;
    origin.x -= p;
    origin.y -= p;
    clutter_paint_volume_set_origin (volume, &origin);
    clutter_paint_volume_set_width (volume, w + 2.0f * p);
    clutter_paint_volume_set_height (volume, h + 2.0f * p);
    return TRUE;
}

static void
xde_shadow_effect_paint (ClutterEffect           *effect,
                         ClutterPaintNode        *node G_GNUC_UNUSED,
                         ClutterPaintContext     *paint_context,
                         ClutterEffectPaintFlags  flags G_GNUC_UNUSED)
{
    XdeShadowEffect *self = XDE_SHADOW_EFFECT (effect);
    ClutterActor *actor = clutter_actor_meta_get_actor (CLUTTER_ACTOR_META (effect));
    if (!actor)
        return;

    if (!self->has_params || self->opacity <= 0.001f) {
        clutter_actor_continue_paint (actor, paint_context);
        return;
    }

    float bw = self->bx2 - self->bx1;
    float bh = self->by2 - self->by1;
    if (bw < 12.0f || bh < 12.0f) {
        clutter_actor_continue_paint (actor, paint_context);
        return;
    }

    CoglFramebuffer *fb = clutter_paint_context_get_framebuffer (paint_context);
    CoglContext *ctx = fb ? cogl_framebuffer_get_context (fb) : self->pipe_ctx;
    if (!ctx || !ensure_shadow_pipeline (self, ctx)) {
        clutter_actor_continue_paint (actor, paint_context);
        return;
    }

    float paint_alpha = (float) clutter_actor_get_paint_opacity (actor) / 255.0f;
    float eff_opacity = CLAMP (self->opacity * paint_alpha, 0.0f, 1.0f);
    if (eff_opacity > 0.001f) {
        float p = self->pad;
        float qx1 = self->bx1 - p;
        float qy1 = self->by1 - p;
        float qx2 = self->bx2 + p;
        float qy2 = self->by2 + p;
        float qw = qx2 - qx1;
        float qh = qy2 - qy1;

        float in_l = p;
        float in_t = p;
        float in_r = p + bw;
        float in_b = p + bh;

        float sh_l = in_l + self->offset_x - self->spread;
        float sh_t = in_t + self->offset_y - self->spread;
        float sh_r = MAX (sh_l + 2.0f, in_r + self->offset_x + self->spread);
        float sh_b = MAX (sh_t + 2.0f, in_b + self->offset_y + self->spread);
        float sh_r_corner = MAX (0.0f, self->radius + self->spread);
        float sigma = MAX (0.75f, self->blur * 0.5f);
        ClutterStageView *view = clutter_paint_context_get_stage_view (paint_context);
        float vscale = view ? clutter_stage_view_get_scale (view) : 0.0f;
        float rscale = clutter_actor_get_resource_scale (actor);
        float scale = vscale >= 1.0f ? vscale : (rscale >= 1.0f ? rscale : 1.0f);

        CoglPipeline *pipe = self->pipe;
        xde_set_u1f (pipe, "quad_w", qw);
        xde_set_u1f (pipe, "quad_h", qh);
        xde_set_u1f (pipe, "inner_left", in_l);
        xde_set_u1f (pipe, "inner_top", in_t);
        xde_set_u1f (pipe, "inner_right", in_r);
        xde_set_u1f (pipe, "inner_bottom", in_b);
        xde_set_u1f (pipe, "inner_radius", MAX (0.0f, self->radius));
        xde_set_u1f (pipe, "exponent", 3.09f);
        xde_set_u1f (pipe, "shadow_left", sh_l);
        xde_set_u1f (pipe, "shadow_top", sh_t);
        xde_set_u1f (pipe, "shadow_right", sh_r);
        xde_set_u1f (pipe, "shadow_bottom", sh_b);
        xde_set_u1f (pipe, "shadow_radius", sh_r_corner);
        xde_set_u1f (pipe, "shadow_sigma", sigma);
        xde_set_u1f (pipe, "shadow_opacity", eff_opacity);
        xde_set_u1f (pipe, "scale_factor", scale);

        CoglColor c;
        cogl_color_init_from_4f (&c, 1.0f, 1.0f, 1.0f, 1.0f);
        cogl_pipeline_set_color (pipe, &c);

        ClutterActorBox quad_box = { qx1, qy1, qx2, qy2 };
        ClutterPaintNode *out = clutter_pipeline_node_new (pipe);
        clutter_paint_node_add_texture_rectangle (out, &quad_box, 0.0f, 0.0f, 1.0f, 1.0f);
        clutter_paint_node_paint (out, paint_context);
        clutter_paint_node_unref (out);
    }

    clutter_actor_continue_paint (actor, paint_context);
}

static void
xde_shadow_effect_dispose (GObject *obj)
{
    XdeShadowEffect *self = XDE_SHADOW_EFFECT (obj);
    g_clear_object (&self->pipe);
    g_clear_object (&self->dummy_tex);
    self->pipe_ctx = NULL;
    G_OBJECT_CLASS (xde_shadow_effect_parent_class)->dispose (obj);
}

static void
xde_shadow_effect_class_init (XdeShadowEffectClass *klass)
{
    G_OBJECT_CLASS (klass)->dispose = xde_shadow_effect_dispose;
    CLUTTER_EFFECT_CLASS (klass)->modify_paint_volume = xde_shadow_effect_modify_paint_volume;
    CLUTTER_EFFECT_CLASS (klass)->paint = xde_shadow_effect_paint;
}

static void
xde_shadow_effect_init (XdeShadowEffect *self)
{
    self->radius = 14.0f;
    self->offset_x = 0.0f;
    self->offset_y = 8.0f;
    self->blur = 30.0f;
    self->spread = -2.0f;
    self->opacity = 0.52f;
    self->pad = compute_shadow_pad (30.0f, 0.0f, 8.0f, -2.0f);
    self->has_params = FALSE;
}

/**
 * xde_shadow_effect_new:
 *
 * Returns: (transfer none): A new #XdeShadowEffect.
 */
XdeShadowEffect *
xde_shadow_effect_new (void)
{
    return g_object_new (XDE_TYPE_SHADOW_EFFECT, NULL);
}

void
xde_shadow_effect_update (XdeShadowEffect *self,
                          float x1, float y1, float x2, float y2,
                          float radius,
                          float offset_x, float offset_y,
                          float blur, float spread, float opacity)
{
    g_return_if_fail (XDE_IS_SHADOW_EFFECT (self));
    float cl_op = CLAMP (opacity, 0.0f, 1.0f);
    float cl_blur = MAX (1.0f, blur);
    float cl_r = MAX (0.0f, radius);
    if (self->has_params &&
        fabsf (self->bx1 - x1) < 0.25f &&
        fabsf (self->by1 - y1) < 0.25f &&
        fabsf (self->bx2 - x2) < 0.25f &&
        fabsf (self->by2 - y2) < 0.25f &&
        fabsf (self->radius - cl_r) < 0.1f &&
        fabsf (self->offset_x - offset_x) < 0.1f &&
        fabsf (self->offset_y - offset_y) < 0.1f &&
        fabsf (self->blur - cl_blur) < 0.1f &&
        fabsf (self->spread - spread) < 0.1f &&
        fabsf (self->opacity - cl_op) < 0.005f) {
        return;
    }

    self->bx1 = x1;
    self->by1 = y1;
    self->bx2 = x2;
    self->by2 = y2;
    self->radius = cl_r;
    self->offset_x = offset_x;
    self->offset_y = offset_y;
    self->blur = cl_blur;
    self->spread = spread;
    self->opacity = cl_op;
    self->pad = compute_shadow_pad (cl_blur, offset_x, offset_y, spread);
    self->has_params = TRUE;

    ClutterActor *actor = clutter_actor_meta_get_actor (CLUTTER_ACTOR_META (self));
    if (actor != NULL)
        clutter_effect_queue_repaint (CLUTTER_EFFECT (self));
}
