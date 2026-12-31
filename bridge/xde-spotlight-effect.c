#include "xde-spotlight-effect.h"
#include "xde-blit-common.h"

struct _XdeSpotlightEffect {
    ClutterEffect parent_instance;

    XdeGlassMaterialConfig mat;
    int clarity;
    float tint_amount;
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

static float
compute_spotlight_shadow_pad (const XdeSpotlightEffect *self)
{
    if (self->opacity_factor <= 0.001f)
        return 0.0f;
    if (self->mat.shadow_alpha <= 0.001f)
        return 2.0f;
    return MAX (2.0f, ceilf (self->mat.shadow_blur * 2.4f + fabsf (self->mat.shadow_y) + 6.0f));
}

static gboolean
xde_spotlight_effect_modify_paint_volume (ClutterEffect      *effect,
                                          ClutterPaintVolume *volume)
{
    XdeSpotlightEffect *self = XDE_SPOTLIGHT_EFFECT (effect);
    float p = compute_spotlight_shadow_pad (self);
    if (p <= 0.5f)
        return TRUE;

    graphene_point3d_t origin;
    clutter_paint_volume_get_origin (volume, &origin);
    float w = clutter_paint_volume_get_width (volume);
    float h = clutter_paint_volume_get_height (volume);

    origin.x -= p;
    origin.y -= p;
    clutter_paint_volume_set_origin (volume, &origin);
    clutter_paint_volume_set_width (volume, w + 2.0f * p);
    clutter_paint_volume_set_height (volume, h + 2.0f * p);
    return TRUE;
}

static void
spotlight_refresh_material (XdeSpotlightEffect *self)
{
    self->mat = xde_material_get_preset_with_clarity (
        XDE_MATERIAL_CAPSULE_LIQUID_GLASS, (XdeGlassClarityMode) MIN (self->clarity, 2));
    if (self->tint_amount >= 0.0f) {
        XdeGlassMaterialConfig base = xde_material_get_preset_with_clarity (
            XDE_MATERIAL_CAPSULE_LIQUID_GLASS, XDE_CLARITY_BALANCED_CLEAR);
        XdeGlassMaterialConfig clear_ref = xde_material_get_preset_with_clarity (
            XDE_MATERIAL_CAPSULE_LIQUID_GLASS, XDE_CLARITY_ULTRA_CLEAR);
        XdeGlassMaterialConfig frost_ref = xde_material_get_preset_with_clarity (
            XDE_MATERIAL_CAPSULE_LIQUID_GLASS, XDE_CLARITY_FROSTED);
        float a = self->tint_amount;
        if (a <= 0.35f) {
            float t = a / 0.35f;
            self->mat.tint = clear_ref.tint + (base.tint - clear_ref.tint) * t;
            self->mat.tint_max = clear_ref.tint_max + (base.tint_max - clear_ref.tint_max) * t;
            self->mat.blur_radius = clear_ref.blur_radius + (base.blur_radius - clear_ref.blur_radius) * t;
            self->mat.strength = clear_ref.strength + (base.strength - clear_ref.strength) * t;
            self->mat.rgb_fringing = clear_ref.rgb_fringing + (base.rgb_fringing - clear_ref.rgb_fringing) * t;
        } else {
            float t = (a - 0.35f) / 0.65f;
            float high_tint = MIN (0.54f, frost_ref.tint + 0.08f);
            float high_max = MIN (0.80f, frost_ref.tint_max + 0.08f);
            self->mat.tint = base.tint + (high_tint - base.tint) * t;
            self->mat.tint_max = CLAMP (base.tint_max + (high_max - base.tint_max) * t, self->mat.tint, 0.80f);
            self->mat.blur_radius = CLAMP (base.blur_radius * (1.0f + 0.85f * t), 1.2f, 64.0f);
            self->mat.strength = base.strength * (1.0f - 0.48f * t);
            self->mat.rgb_fringing = base.rgb_fringing * (1.0f - 0.48f * t);
        }
    }
}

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
        ClutterStageView *view = clutter_paint_context_get_stage_view (paint_context);
        float vscale = (view && clutter_stage_view_get_scale (view) >= 1.0f)
            ? clutter_stage_view_get_scale (view)
            : 0.0f;
        float rscale = clutter_actor_get_resource_scale (actor);
        float phys_scale = vscale >= 1.0f ? vscale : MAX (MAX (1.0f, self->scale_factor), MAX (1.0f, rscale));
        int pad_px = (int) roundf (16.0f * phys_scale);
        XdeBlitGeometry geom;
        float sub_ox = 0.0f, sub_oy = 0.0f, sub_sx = 1.0f, sub_sy = 1.0f;
        if (xde_compute_blit_geometry_padded (source_fb, bw, bh, pad_px, &geom,
                                              &sub_ox, &sub_oy, &sub_sx, &sub_sy, NULL, NULL)) {
            XdeKawaseConfig kcfg = xde_kawase_compute (self->mat.blur_radius * phys_scale);
            if (xde_pyramid_ensure (&self->pyr, ctx, geom.phys_w, geom.phys_h, kcfg.passes) &&
                xde_pyramid_capture_and_blur (&self->pyr, source_fb, paint_context,
                                              &geom, kcfg.passes, kcfg.blend)) {
                XdeFboTarget *blur_rt = xde_pyramid_blurred_target (&self->pyr);
                XdeFboTarget *wide_rt = xde_pyramid_wide_target (&self->pyr);
                if (!self->output_pipe || self->pipe_ctx != ctx) {
                    g_clear_object (&self->output_pipe);
                    self->pipe_ctx = ctx;
                    self->output_pipe = xde_make_pipe3 (ctx, blur_rt->texture, self->pyr.down[0].texture, wide_rt->texture,
                                                        XDE_SHADER_SPOTLIGHT_LIQUID, FALSE);
                } else {
                    cogl_pipeline_set_layer_texture (self->output_pipe, 0, blur_rt->texture);
                    cogl_pipeline_set_layer_texture (self->output_pipe, 1, self->pyr.down[0].texture);
                    cogl_pipeline_set_layer_texture (self->output_pipe, 2, wide_rt->texture);
                }

                float sc = phys_scale;
                float geom_ratio = sc / MAX (1.0f, self->scale_factor);
                CoglPipeline *op = self->output_pipe;
                xde_set_u1f (op, "width", bw * sc);
                xde_set_u1f (op, "height", bh * sc);
                xde_set_u1f (op, "scale_factor", sc);
                xde_set_u1f (op, "region_w", (float) blur_rt->used_w / (float) MAX (1, blur_rt->width));
                xde_set_u1f (op, "region_h", (float) blur_rt->used_h / (float) MAX (1, blur_rt->height));
                xde_set_u1f (op, "sharp_region_w", (float) self->pyr.down[0].used_w / (float) MAX (1, self->pyr.down[0].width));
                xde_set_u1f (op, "sharp_region_h", (float) self->pyr.down[0].used_h / (float) MAX (1, self->pyr.down[0].height));
                xde_set_u1f (op, "wide_region_w", (float) wide_rt->used_w / (float) MAX (1, wide_rt->width));
                xde_set_u1f (op, "wide_region_h", (float) wide_rt->used_h / (float) MAX (1, wide_rt->height));
                xde_set_u1f (op, "sub_off_x", sub_ox);
                xde_set_u1f (op, "sub_off_y", sub_oy);
                xde_set_u1f (op, "sub_scale_x", sub_sx);
                xde_set_u1f (op, "sub_scale_y", sub_sy);
                xde_set_u1f (op, "blur_mix", self->blur_mix);

                xde_set_u1f (op, "pill_cx", self->pill_cx * geom_ratio);
                xde_set_u1f (op, "pill_cy", self->pill_cy * geom_ratio);
                xde_set_u1f (op, "pill_hw", self->pill_hw * geom_ratio);
                xde_set_u1f (op, "pill_hh", self->pill_hh * geom_ratio);
                xde_set_u1f (op, "bubble_a_x", self->b_x[0] * geom_ratio);
                xde_set_u1f (op, "bubble_a_r", self->b_r[0] * geom_ratio);
                xde_set_u1f (op, "bubble_b_x", self->b_x[1] * geom_ratio);
                xde_set_u1f (op, "bubble_b_r", self->b_r[1] * geom_ratio);
                xde_set_u1f (op, "bubble_c_x", self->b_x[2] * geom_ratio);
                xde_set_u1f (op, "bubble_c_r", self->b_r[2] * geom_ratio);
                xde_set_u1f (op, "bubble_d_x", self->b_x[3] * geom_ratio);
                xde_set_u1f (op, "bubble_d_r", self->b_r[3] * geom_ratio);
                xde_set_u1f (op, "metaball_k", self->metaball_k * geom_ratio);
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

                xde_set_u1f (op, "saturation_mul", self->mat.saturation_mul);
                xde_set_u1f (op, "bevel_power", self->mat.bevel_power);
                xde_set_u1f (op, "outer_lip", self->mat.outer_lip);
                xde_set_u1f (op, "wide_bleed", self->mat.wide_bleed);
                xde_set_u1f (op, "wide_dark_glow", self->mat.wide_dark_glow);
                xde_set_u1f (op, "rim_ease", self->mat.rim_ease);
                xde_set_u1f (op, "rim_glow_len", self->mat.rim_glow_len);
                xde_set_u1f (op, "tint", self->mat.tint);
                xde_set_u1f (op, "tint_max", self->mat.tint_max);
                xde_set_u1f (op, "shadow_alpha", self->mat.shadow_alpha);
                xde_set_u1f (op, "shadow_blur", self->mat.shadow_blur * sc);
                xde_set_u1f (op, "shadow_y", self->mat.shadow_y * sc);

                float pa = (float) clutter_actor_get_paint_opacity (actor) / 255.0f;
                CoglColor c;
                cogl_color_init_from_4f (&c, pa, pa, pa, pa);
                cogl_pipeline_set_color (op, &c);

                float spad = compute_spotlight_shadow_pad (self);
                ClutterActorBox draw_box = { -spad, -spad, bw + spad, bh + spad };
                float u1 = -spad / bw;
                float v1 = -spad / bh;
                float u2 = 1.0f + spad / bw;
                float v2 = 1.0f + spad / bh;
                ClutterPaintNode *out = clutter_pipeline_node_new (op);
                clutter_paint_node_add_texture_rectangle (out, &draw_box, u1, v1, u2, v2);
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
    CLUTTER_EFFECT_CLASS (klass)->modify_paint_volume = xde_spotlight_effect_modify_paint_volume;
    CLUTTER_EFFECT_CLASS (klass)->paint_node = xde_spotlight_effect_paint_node;
}

static void
xde_spotlight_effect_init (XdeSpotlightEffect *self)
{
    self->clarity = XDE_CLARITY_BALANCED_CLEAR;
    self->tint_amount = -1.0f;
    self->mat = xde_material_get_preset_with_clarity (
        XDE_MATERIAL_CAPSULE_LIQUID_GLASS, (XdeGlassClarityMode) self->clarity);
    self->scale_factor = 1.0f;
    self->blur_mix = 1.0f;
    self->opacity_factor = 1.0f;
    self->active_idx = -1;
    self->pyr.active_passes = -1;
    self->pyr.active_wide_passes = -1;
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
        spotlight_refresh_material (self);
    }
    sp_queue (self);
}

void
xde_spotlight_effect_set_tint_amount (XdeSpotlightEffect *self, float amount)
{
    g_return_if_fail (XDE_IS_SPOTLIGHT_EFFECT (self));
    float a = amount < 0.0f ? -1.0f : CLAMP (amount, 0.0f, 1.0f);
    if (fabsf (self->tint_amount - a) < 1e-3f)
        return;
    self->tint_amount = a;
    spotlight_refresh_material (self);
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
