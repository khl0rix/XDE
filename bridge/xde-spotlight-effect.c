#include "xde-spotlight-effect.h"
#include "xde-blit-common.h"

struct _XdeSpotlightEffect {
    ClutterEffect parent_instance;

    XdeGlassMaterialConfig mat;
    int clarity;
    float scale_factor;
    float blur_mix;
    float opacity_factor;
    int active_idx;

    float pill_cx, pill_cy, pill_hw, pill_hh;
    float b_x[4];
    float b_r[4];
    float metaball_k;

    float pointer_x;
    float pointer_active;

    XdeKawasePyramid pyr;
    CoglContext *pipe_ctx;
    CoglPipeline *output_pipe;
};

G_DEFINE_FINAL_TYPE (XdeSpotlightEffect, xde_spotlight_effect, CLUTTER_TYPE_EFFECT)

static void
xde_spotlight_effect_paint_node (ClutterEffect           *effect,
                                 ClutterPaintNode        *node,
                                 ClutterPaintContext     *paint_context,
                                 ClutterEffectPaintFlags  flags G_GNUC_UNUSED)
{
    XdeSpotlightEffect *self = XDE_SPOTLIGHT_EFFECT (effect);
    ClutterActor *actor = clutter_actor_meta_get_actor (CLUTTER_ACTOR_META (effect));
    if (!actor)
        return;

    ClutterActorBox box;
    clutter_actor_get_allocation_box (actor, &box);
    float bw = box.x2 - box.x1;
    float bh = box.y2 - box.y1;

    CoglFramebuffer *source_fb = clutter_paint_context_get_framebuffer (paint_context);
    CoglContext *ctx = source_fb ? cogl_framebuffer_get_context (source_fb) : self->pipe_ctx;

    if (source_fb && ctx && bw > 1.0f && bh > 1.0f && self->opacity_factor > 0.001f) {
        XdeBlitGeometry geom;
        if (xde_compute_blit_geometry (source_fb, bw, bh, &geom)) {
            float rscale = clutter_actor_get_resource_scale (actor);
            if (rscale <= 0.0f) rscale = 1.0f;
            XdeKawaseConfig kcfg = xde_kawase_compute (self->mat.blur_radius * self->scale_factor * rscale);
            if (xde_pyramid_ensure (&self->pyr, ctx, geom.phys_w, geom.phys_h, kcfg.passes) &&
                xde_pyramid_capture_and_blur (&self->pyr, source_fb, paint_context,
                                              &geom, kcfg.passes, kcfg.blend)) {
                XdeFboTarget *blur_rt = xde_pyramid_blurred_target (&self->pyr);
                if (!self->output_pipe || self->pipe_ctx != ctx) {
                    g_clear_object (&self->output_pipe);
                    self->pipe_ctx = ctx;
                    self->output_pipe = xde_make_pipe (ctx, blur_rt->texture, self->pyr.down[0].texture,
                                                       XDE_SHADER_SPOTLIGHT_LIQUID, FALSE);
                } else {
                    cogl_pipeline_set_layer_texture (self->output_pipe, 0, blur_rt->texture);
                    cogl_pipeline_set_layer_texture (self->output_pipe, 1, self->pyr.down[0].texture);
                }

                float sc = MAX (1.0f, self->scale_factor);
                CoglPipeline *op = self->output_pipe;
                xde_set_u1f (op, "width", bw * sc);
                xde_set_u1f (op, "height", bh * sc);
                xde_set_u1f (op, "scale_factor", sc);
                xde_set_u1f (op, "region_w", (float) blur_rt->used_w / (float) MAX (1, blur_rt->width));
                xde_set_u1f (op, "region_h", (float) blur_rt->used_h / (float) MAX (1, blur_rt->height));
                xde_set_u1f (op, "sharp_region_w", (float) self->pyr.down[0].used_w / (float) MAX (1, self->pyr.down[0].width));
                xde_set_u1f (op, "sharp_region_h", (float) self->pyr.down[0].used_h / (float) MAX (1, self->pyr.down[0].height));
                xde_set_u1f (op, "blur_mix", self->blur_mix);

                xde_set_u1f (op, "pill_cx", self->pill_cx);
                xde_set_u1f (op, "pill_cy", self->pill_cy);
                xde_set_u1f (op, "pill_hw", self->pill_hw);
                xde_set_u1f (op, "pill_hh", self->pill_hh);
                xde_set_u1f (op, "bubble_a_x", self->b_x[0]);
                xde_set_u1f (op, "bubble_a_r", self->b_r[0]);
                xde_set_u1f (op, "bubble_b_x", self->b_x[1]);
                xde_set_u1f (op, "bubble_b_r", self->b_r[1]);
                xde_set_u1f (op, "bubble_c_x", self->b_x[2]);
                xde_set_u1f (op, "bubble_c_r", self->b_r[2]);
                xde_set_u1f (op, "bubble_d_x", self->b_x[3]);
                xde_set_u1f (op, "bubble_d_r", self->b_r[3]);
                xde_set_u1f (op, "metaball_k", self->metaball_k);
                xde_set_u1f (op, "active_idx", (float) self->active_idx);

                xde_set_u1f (op, "strength", self->mat.strength);
                xde_set_u1f (op, "carve_depth", self->mat.carve_depth);
                xde_set_u1f (op, "ior", self->mat.ior);
                xde_set_u1f (op, "rgb_fringing", self->mat.rgb_fringing);
                xde_set_u1f (op, "caustic_strength", self->mat.caustic_strength);
                xde_set_u1f (op, "specular_strength", self->mat.specular_strength);
                xde_set_u1f (op, "edge_shadow", self->mat.edge_shadow);
                xde_set_u1f (op, "opacity_factor", self->opacity_factor);
                xde_set_u1f (op, "pointer_x", self->pointer_x);
                xde_set_u1f (op, "pointer_active", self->pointer_active);

                float pa = (float) clutter_actor_get_paint_opacity (actor) / 255.0f;
                CoglColor c;
                cogl_color_init_from_4f (&c, pa, pa, pa, pa);
                cogl_pipeline_set_color (op, &c);

                ClutterActorBox local_box = { 0.0f, 0.0f, bw, bh };
                ClutterPaintNode *out = clutter_pipeline_node_new (op);
                clutter_paint_node_add_texture_rectangle (out, &local_box, 0.0f, 0.0f, 1.0f, 1.0f);
                clutter_paint_node_add_child (node, out);
                clutter_paint_node_unref (out);
            }
        }
    }

    /* Paint Spotlight search input & 4 circular icon buttons cleanly ON TOP */
    ClutterPaintNode *an = clutter_actor_node_new (actor, -1);
    clutter_paint_node_add_child (node, an);
    clutter_paint_node_unref (an);
}

static void
xde_spotlight_effect_dispose (GObject *obj)
{
    XdeSpotlightEffect *self = XDE_SPOTLIGHT_EFFECT (obj);
    g_clear_object (&self->output_pipe);
    xde_pyramid_release (&self->pyr);
    G_OBJECT_CLASS (xde_spotlight_effect_parent_class)->dispose (obj);
}

static void
xde_spotlight_effect_class_init (XdeSpotlightEffectClass *klass)
{
    G_OBJECT_CLASS (klass)->dispose = xde_spotlight_effect_dispose;
    CLUTTER_EFFECT_CLASS (klass)->paint_node = xde_spotlight_effect_paint_node;
}

static void
xde_spotlight_effect_init (XdeSpotlightEffect *self)
{
    self->clarity = XDE_CLARITY_BALANCED_CLEAR;
    self->mat = xde_material_get_preset_with_clarity (
        XDE_MATERIAL_CAPSULE_LIQUID_GLASS, (XdeGlassClarityMode) self->clarity);
    self->scale_factor = 1.0f;
    self->blur_mix = 1.0f;
    self->opacity_factor = 1.0f;
    self->active_idx = -1;
    self->pyr.active_passes = -1;
}

static inline void
sp_queue (XdeSpotlightEffect *self)
{
    if (clutter_actor_meta_get_actor (CLUTTER_ACTOR_META (self)) != NULL)
        clutter_effect_queue_repaint (CLUTTER_EFFECT (self));
}

/**
 * xde_spotlight_effect_new:
 *
 * Returns: (transfer none): A new #XdeSpotlightEffect.
 */
XdeSpotlightEffect *
xde_spotlight_effect_new (void)
{
    return g_object_new (XDE_TYPE_SPOTLIGHT_EFFECT, NULL);
}

void
xde_spotlight_effect_set_layout (XdeSpotlightEffect *self,
                                 float pill_cx, float pill_cy,
                                 float pill_hw, float pill_hh,
                                 float b0_x, float b0_r,
                                 float b1_x, float b1_r,
                                 float b2_x, float b2_r,
                                 float b3_x, float b3_r,
                                 float metaball_k)
{
    g_return_if_fail (XDE_IS_SPOTLIGHT_EFFECT (self));
    self->pill_cx = pill_cx;
    self->pill_cy = pill_cy;
    self->pill_hw = pill_hw;
    self->pill_hh = pill_hh;
    self->b_x[0] = b0_x; self->b_r[0] = b0_r;
    self->b_x[1] = b1_x; self->b_r[1] = b1_r;
    self->b_x[2] = b2_x; self->b_r[2] = b2_r;
    self->b_x[3] = b3_x; self->b_r[3] = b3_r;
    self->metaball_k = MAX (0.0f, metaball_k);
    sp_queue (self);
}

void
xde_spotlight_effect_set_state (XdeSpotlightEffect *self,
                                float blur_mix,
                                float opacity_factor,
                                int   active_idx,
                                int   clarity_mode)
{
    g_return_if_fail (XDE_IS_SPOTLIGHT_EFFECT (self));
    self->blur_mix = clarity_mode == 3 ? -1.0f : CLAMP (blur_mix, 0.0f, 1.0f);
    self->opacity_factor = CLAMP (opacity_factor, 0.0f, 1.0f);
    self->active_idx = active_idx;
    int cm = CLAMP (clarity_mode, 0, 2);
    if (self->clarity != cm) {
        self->clarity = cm;
        self->mat = xde_material_get_preset_with_clarity (
            XDE_MATERIAL_CAPSULE_LIQUID_GLASS, (XdeGlassClarityMode) cm);
    }
    sp_queue (self);
}

void
xde_spotlight_effect_set_pointer (XdeSpotlightEffect *self, float pointer_x, float active)
{
    g_return_if_fail (XDE_IS_SPOTLIGHT_EFFECT (self));
    self->pointer_x = pointer_x;
    self->pointer_active = CLAMP (active, 0.0f, 1.0f);
    sp_queue (self);
}

void
xde_spotlight_effect_set_scale_factor (XdeSpotlightEffect *self, float scale)
{
    g_return_if_fail (XDE_IS_SPOTLIGHT_EFFECT (self));
    self->scale_factor = MAX (1.0f, scale);
    sp_queue (self);
}
