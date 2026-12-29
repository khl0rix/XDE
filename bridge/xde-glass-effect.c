#include "xde-glass-effect.h"
#include "xde-blit-common.h"

struct _XdeGlassEffect {
    ClutterEffect parent_instance;

    XdeGlassMaterialConfig mat;
    int tier;
    int clarity;
    /* Continuous tint slider override (macOS 27 Appearance > Liquid Glass):
     * -1 = unset, use the preset tint from preset_with_clarity; 0..1 = user amount. */
    float tint_amount;
    float corner_radius;
    gboolean corners_top;
    gboolean corners_bottom;
    float blur_mix;
    float active_glow;
    float inactive_tint;
    gboolean snapshot_mode;
    float opacity_factor;
    float scale_factor;
    gboolean paint_foreground;

    float clip_x;
    float clip_y;
    float clip_w;
    float clip_h;

    XdeBackdropCapture *shared_capture;
    float shared_off_x;
    float shared_off_y;

    float pointer_x;
    float pointer_y;
    float pointer_active;
    gboolean live_input;

    XdeKawasePyramid pyr;
    CoglContext *pipe_ctx;
    CoglPipeline *output_pipe;
};

G_DEFINE_FINAL_TYPE (XdeGlassEffect, xde_glass_effect, CLUTTER_TYPE_EFFECT)

static void
update_fused_uniforms (XdeGlassEffect *self, CoglPipeline *pipe,
                       float bw, float bh,
                       float blur_rw, float blur_rh,
                       float sharp_rw, float sharp_rh,
                       float sub_ox, float sub_oy,
                       float sub_sx, float sub_sy,
                       float paint_opacity)
{
    const XdeGlassMaterialConfig *m = &self->mat;
    float sc = MAX (1.0f, self->scale_factor);
    /* Uniform coordinate space: ALL pixel metrics scaled consistently by `sc` */
    float sw = bw * sc;
    float sh = bh * sc;

    xde_set_u1f (pipe, "width", sw);
    xde_set_u1f (pipe, "height", sh);
    xde_set_u1f (pipe, "clip_left", self->clip_x * sc);
    xde_set_u1f (pipe, "clip_top", self->clip_y * sc);
    xde_set_u1f (pipe, "clip_width", self->clip_w >= 0.0f ? self->clip_w * sc : -1.0f);
    xde_set_u1f (pipe, "clip_height", self->clip_h >= 0.0f ? self->clip_h * sc : -1.0f);
    xde_set_u1f (pipe, "scale_factor", sc);
    xde_set_u1f (pipe, "corner_radius", self->corner_radius * sc);
    xde_set_u1f (pipe, "corners_top", self->corners_top ? 1.0f : 0.0f);
    xde_set_u1f (pipe, "corners_bottom", self->corners_bottom ? 1.0f : 0.0f);
    xde_set_u1f (pipe, "region_w", blur_rw);
    xde_set_u1f (pipe, "region_h", blur_rh);
    xde_set_u1f (pipe, "sharp_region_w", sharp_rw);
    xde_set_u1f (pipe, "sharp_region_h", sharp_rh);
    xde_set_u1f (pipe, "sub_off_x", sub_ox);
    xde_set_u1f (pipe, "sub_off_y", sub_oy);
    xde_set_u1f (pipe, "sub_scale_x", sub_sx);
    xde_set_u1f (pipe, "sub_scale_y", sub_sy);
    xde_set_u1f (pipe, "blur_mix", self->blur_mix);
    xde_set_u1f (pipe, "active_glow", self->active_glow);
    xde_set_u1f (pipe, "inactive_tint", self->inactive_tint);
    /* Dock is the standalone lens whose foreground icons are a separate actor. */
    xde_set_u1f (pipe, "dock_lens", !self->paint_foreground && self->tier == XDE_MATERIAL_CRYSTAL_CLEAR_LENS ? 1.0f : 0.0f);

    xde_set_u1f (pipe, "saturation_mul", m->saturation_mul);
    xde_set_u1f (pipe, "contrast", m->contrast);
    xde_set_u1f (pipe, "contrast_center", m->contrast_center);
    xde_set_u1f (pipe, "brightness_shift", m->brightness_shift);
    xde_set_u1f (pipe, "frost_shoulder", m->frost_shoulder);
    xde_set_u1f (pipe, "grain_amount", m->grain_amount);
    xde_set_u1f (pipe, "adaptive_frost", m->adaptive_frost);
    xde_set_u1f (pipe, "carve_depth", m->carve_depth);

    xde_set_u1f (pipe, "strength", m->strength);
    xde_set_u1f (pipe, "refraction_style", m->refraction_style);
    xde_set_u1f (pipe, "edge_size", m->edge_size * sc);
    xde_set_u1f (pipe, "rim_width", m->rim_width);
    xde_set_u1f (pipe, "reach", m->reach * sc);
    xde_set_u1f (pipe, "falloff", m->falloff);
    xde_set_u1f (pipe, "rgb_fringing", m->rgb_fringing);
    xde_set_u1f (pipe, "backdrop_zoom", m->backdrop_zoom);
    xde_set_u1f (pipe, "ior", m->ior);
    xde_set_u1f (pipe, "caustic_strength", m->caustic_strength);

    xde_set_u1f (pipe, "gloss", m->gloss);
    xde_set_u1f (pipe, "specular_strength", m->specular_strength);
    xde_set_u1f (pipe, "fresnel_angle", m->fresnel_angle);
    xde_set_u1f (pipe, "fresnel_width", m->fresnel_width);
    xde_set_u1f (pipe, "fresnel_two_sided", m->fresnel_two_sided);
    xde_set_u1f (pipe, "edge_shadow", m->edge_shadow);
    xde_set_u1f (pipe, "edge_glow", m->edge_glow);
    xde_set_u1f (pipe, "shadow", m->shadow);
    xde_set_u1f (pipe, "tint", m->tint);
    xde_set_u1f (pipe, "tint_r", m->tint_r);
    xde_set_u1f (pipe, "tint_g", m->tint_g);
    xde_set_u1f (pipe, "tint_b", m->tint_b);
    xde_set_u1f (pipe, "tint_a", m->tint_a);
    xde_set_u1f (pipe, "opacity_factor", self->opacity_factor);

    xde_set_u1f (pipe, "pointer_x", self->pointer_x * sc);
    xde_set_u1f (pipe, "pointer_y", self->pointer_y * sc);
    xde_set_u1f (pipe, "pointer_active", self->pointer_active);

    CoglColor paint_color;
    cogl_color_init_from_4f (&paint_color, paint_opacity, paint_opacity, paint_opacity, paint_opacity);
    cogl_pipeline_set_color (pipe, &paint_color);
}

static void
emit_foreground (XdeGlassEffect *self, ClutterActor *actor, ClutterPaintContext *paint_context)
{
    if (!self->paint_foreground)
        return;
    /* Chain cleanly into subsequent ClutterEffects on `actor` (e.g. XdeRoundedEffect)
     * and then paint the actor + all its Wayland subsurfaces on top of the glass backdrop! */
    clutter_actor_continue_paint (actor, paint_context);
}

static void
xde_glass_effect_paint (ClutterEffect           *effect,
                        ClutterPaintNode        *node G_GNUC_UNUSED,
                        ClutterPaintContext     *paint_context,
                        ClutterEffectPaintFlags  flags G_GNUC_UNUSED)
{
    XdeGlassEffect *self = XDE_GLASS_EFFECT (effect);
    ClutterActor *actor = clutter_actor_meta_get_actor (CLUTTER_ACTOR_META (effect));
    if (!actor)
        return;

    ClutterActorBox box;
    clutter_actor_get_allocation_box (actor, &box);
    float bw = box.x2 - box.x1;
    float bh = box.y2 - box.y1;
    if (bw <= 0.5f || bh <= 0.5f) {
        emit_foreground (self, actor, paint_context);
        return;
    }

    CoglFramebuffer *source_fb = clutter_paint_context_get_framebuffer (paint_context);
    CoglContext *ctx = source_fb ? cogl_framebuffer_get_context (source_fb) : self->pipe_ctx;
    if (!ctx || !source_fb || (!self->snapshot_mode && self->opacity_factor <= 0.001f)) {
        emit_foreground (self, actor, paint_context);
        return;
    }

    ClutterActorBox local_box = { 0.0f, 0.0f, bw, bh };
    float paint_alpha = (float) clutter_actor_get_paint_opacity (actor) / 255.0f;

    /* paint_to_content has a blank target. Preserve the stage textures and UVs,
     * even when Mutter has already transferred focus to another window. */
    if (self->snapshot_mode) {
        if (self->output_pipe && self->pipe_ctx == ctx) {
            CoglPipeline *copy = cogl_pipeline_copy (self->output_pipe);
            xde_set_u1f (copy, "inactive_tint", -1.0f);
            ClutterPaintNode *snapshot = clutter_pipeline_node_new (copy);
            clutter_paint_node_add_texture_rectangle (snapshot, &local_box, 0, 0, 1, 1);
            clutter_paint_node_paint (snapshot, paint_context);
            clutter_paint_node_unref (snapshot);
            g_object_unref (copy);
        }
        emit_foreground (self, actor, paint_context);
        return;
    }

    /* Fast path: sample directly from parent's shared XdeBackdropCapture (0 extra blits, 0 extra FBOs!) */
    if (self->shared_capture) {
        CoglTexture *blur_tex = NULL, *sharp_tex = NULL;
        float blur_rw = 1.0f, blur_rh = 1.0f, sharp_rw = 1.0f, sharp_rh = 1.0f;
        int cap_rx = 0, cap_ry = 0, cap_pw = 1, cap_ph = 1;
        if (xde_backdrop_capture_peek_textures (self->shared_capture,
                                                &blur_tex, &blur_rw, &blur_rh,
                                                &sharp_tex, &sharp_rw, &sharp_rh,
                                                &cap_rx, &cap_ry, &cap_pw, &cap_ph)) {
            float sc = MAX (1.0f, self->scale_factor);
            float sub_ox = (self->shared_off_x * sc) / (float) MAX (1, cap_pw);
            float sub_oy = (self->shared_off_y * sc) / (float) MAX (1, cap_ph);
            float sub_sx = (bw * sc) / (float) MAX (1, cap_pw);
            float sub_sy = (bh * sc) / (float) MAX (1, cap_ph);

            ClutterStageView *view = clutter_paint_context_get_stage_view (paint_context);
            XdeBlitGeometry my_geom;
            /* The screenshot target may differ from the stage view. Both the
             * parent and the child must use the same framebuffer coordinates. */
            if (self->clip_w >= 0 && self->clip_h >= 0) {
                /* Warp captures are source-sized siblings on the stage. The
                 * foreground is inside a different, padded framebuffer. */
                sub_ox = sub_oy = 0.0f;
                sub_sx = sub_sy = 1.0f;
            } else if (xde_compute_blit_geometry (source_fb, bw, bh, &my_geom)) {
                sub_ox = (float) (my_geom.raw_x - cap_rx) / (float) MAX (1, cap_pw);
                sub_oy = (float) (my_geom.raw_y - cap_ry) / (float) MAX (1, cap_ph);
                sub_sx = (float) my_geom.phys_w / (float) MAX (1, cap_pw);
                sub_sy = (float) my_geom.phys_h / (float) MAX (1, cap_ph);
            } else if (view) {
                /* Inside an offscreen-redirected parent (e.g. Control Center blur-morph open):
                 * project stage-space actor vertices into view framebuffer pixel coordinates! */
                graphene_point3d_t verts[4];
                clutter_actor_get_abs_allocation_vertices (actor, verts);
                MtkRectangle vlayout;
                clutter_stage_view_get_layout (view, &vlayout);
                float vscale = clutter_stage_view_get_scale (view);
                if (vscale <= 0.0f) vscale = sc;
                float min_x = verts[0].x, max_x = verts[0].x;
                float min_y = verts[0].y, max_y = verts[0].y;
                for (int i = 1; i < 4; i++) {
                    if (verts[i].x < min_x) min_x = verts[i].x;
                    if (verts[i].x > max_x) max_x = verts[i].x;
                    if (verts[i].y < min_y) min_y = verts[i].y;
                    if (verts[i].y > max_y) max_y = verts[i].y;
                }
                float px0 = (min_x - (float) vlayout.x) * vscale;
                float py0 = (min_y - (float) vlayout.y) * vscale;
                float pw_f = MAX (1.0f, (max_x - min_x) * vscale);
                float ph_f = MAX (1.0f, (max_y - min_y) * vscale);
                sub_ox = (px0 - (float) cap_rx) / (float) MAX (1, cap_pw);
                sub_oy = (py0 - (float) cap_ry) / (float) MAX (1, cap_ph);
                sub_sx = pw_f / (float) MAX (1, cap_pw);
                sub_sy = ph_f / (float) MAX (1, cap_ph);
            }

            if (!self->output_pipe || self->pipe_ctx != ctx) {
                g_clear_object (&self->output_pipe);
                self->pipe_ctx = ctx;
                self->output_pipe = xde_make_pipe (ctx, blur_tex, sharp_tex,
                                                   XDE_SHADER_LIQUID_GLASS_FUSED, FALSE);
            } else {
                cogl_pipeline_set_layer_texture (self->output_pipe, 0, blur_tex);
                cogl_pipeline_set_layer_texture (self->output_pipe, 1, sharp_tex);
            }

            update_fused_uniforms (self, self->output_pipe, bw, bh,
                                   blur_rw, blur_rh, sharp_rw, sharp_rh,
                                   sub_ox, sub_oy, sub_sx, sub_sy, paint_alpha);

            ClutterPaintNode *out = clutter_pipeline_node_new (self->output_pipe);
            clutter_paint_node_add_texture_rectangle (out, &local_box, 0.0f, 0.0f, 1.0f, 1.0f);
            clutter_paint_node_paint (out, paint_context);
            clutter_paint_node_unref (out);
        }
        emit_foreground (self, actor, paint_context);
        return;
    }

    /* Standalone hardware VRAM-to-VRAM cogl_framebuffer_blit + pure offscreen Kawase */
    XdeBlitGeometry geom;
    if (!xde_compute_blit_geometry (source_fb, bw, bh, &geom)) {
        emit_foreground (self, actor, paint_context);
        return;
    }

    float rscale = clutter_actor_get_resource_scale (actor);
    float phys_scale = MAX (MAX (1.0f, self->scale_factor), MAX (1.0f, rscale));
    XdeKawaseConfig kcfg = xde_kawase_compute (self->mat.blur_radius * phys_scale);

    /* When live_input is paused (e.g. during Reveal Desktop push-away), reuse valid cached pyramid
     * without reallocating FBOs or re-blitting until geometry/surface changes. */
    gboolean reuse_frozen = (!self->live_input || self->inactive_tint >= 0.0f) &&
                            self->pyr.have_capture &&
                            self->pyr.down[0].texture != NULL &&
                            /* Fractional translations change floor/ceil coverage by one pixel. */
                            ABS (self->pyr.last_phys_w - geom.phys_w) <= 1 &&
                            ABS (self->pyr.last_phys_h - geom.phys_h) <= 1;

    if (!reuse_frozen) {
        if (!xde_pyramid_ensure (&self->pyr, ctx, geom.phys_w, geom.phys_h, kcfg.passes) ||
            !xde_pyramid_capture_and_blur (&self->pyr, source_fb, paint_context, &geom, kcfg.passes, kcfg.blend)) {
            emit_foreground (self, actor, paint_context);
            return;
        }
    }

    XdeFboTarget *blur_rt = xde_pyramid_blurred_target (&self->pyr);
    if (!self->output_pipe || self->pipe_ctx != ctx) {
        g_clear_object (&self->output_pipe);
        self->pipe_ctx = ctx;
        self->output_pipe = xde_make_pipe (ctx, blur_rt->texture, self->pyr.down[0].texture,
                                           XDE_SHADER_LIQUID_GLASS_FUSED, FALSE);
    } else {
        cogl_pipeline_set_layer_texture (self->output_pipe, 0, blur_rt->texture);
        cogl_pipeline_set_layer_texture (self->output_pipe, 1, self->pyr.down[0].texture);
    }

    float blur_rw = (float) blur_rt->used_w / (float) MAX (1, blur_rt->width);
    float blur_rh = (float) blur_rt->used_h / (float) MAX (1, blur_rt->height);
    float sharp_rw = (float) self->pyr.down[0].used_w / (float) MAX (1, self->pyr.down[0].width);
    float sharp_rh = (float) self->pyr.down[0].used_h / (float) MAX (1, self->pyr.down[0].height);

    update_fused_uniforms (self, self->output_pipe, bw, bh,
                           blur_rw, blur_rh, sharp_rw, sharp_rh,
                           0.0f, 0.0f, 1.0f, 1.0f, paint_alpha);

    ClutterPaintNode *out = clutter_pipeline_node_new (self->output_pipe);
    clutter_paint_node_add_texture_rectangle (out, &local_box, 0.0f, 0.0f, 1.0f, 1.0f);
    clutter_paint_node_paint (out, paint_context);
    clutter_paint_node_unref (out);

    emit_foreground (self, actor, paint_context);
}

static void
xde_glass_effect_dispose (GObject *obj)
{
    XdeGlassEffect *self = XDE_GLASS_EFFECT (obj);
    g_clear_object (&self->shared_capture);
    g_clear_object (&self->output_pipe);
    xde_pyramid_release (&self->pyr);
    G_OBJECT_CLASS (xde_glass_effect_parent_class)->dispose (obj);
}

static void
xde_glass_effect_class_init (XdeGlassEffectClass *klass)
{
    G_OBJECT_CLASS (klass)->dispose = xde_glass_effect_dispose;
    CLUTTER_EFFECT_CLASS (klass)->paint = xde_glass_effect_paint;
}

static void
xde_glass_effect_init (XdeGlassEffect *self)
{
    self->tier = XDE_MATERIAL_FROSTED_LIQUID_GLASS;
    self->clarity = XDE_CLARITY_BALANCED_CLEAR;
    self->tint_amount = -1.0f;
    self->mat = xde_material_get_preset_with_clarity (
        (XdeMaterialTier) self->tier, (XdeGlassClarityMode) self->clarity);
    self->corner_radius = 20.0f;
    self->corners_top = TRUE;
    self->corners_bottom = TRUE;
    self->blur_mix = 1.0f;
    self->active_glow = 0.0f;
    self->opacity_factor = 1.0f;
    self->inactive_tint = -1.0f;
    self->scale_factor = 1.0f;
    self->paint_foreground = TRUE;
    self->clip_x = 0.0f;
    self->clip_y = 0.0f;
    self->clip_w = -1.0f;
    self->clip_h = -1.0f;
    self->live_input = TRUE;
    self->pyr.active_passes = -1;
}

static inline void
safe_queue_repaint (XdeGlassEffect *self)
{
    if (clutter_actor_meta_get_actor (CLUTTER_ACTOR_META (self)) != NULL)
        clutter_effect_queue_repaint (CLUTTER_EFFECT (self));
}

/**
 * xde_glass_effect_new:
 * @tier: Material tier (0..4)
 *
 * Returns: (transfer none): A new #XdeGlassEffect.
 */
XdeGlassEffect *
xde_glass_effect_new (int tier)
{
    XdeGlassEffect *self = g_object_new (XDE_TYPE_GLASS_EFFECT, NULL);
    xde_glass_effect_set_tier (self, tier);
    return self;
}

/* Map the continuous slider amount (0..1, ultra-clear .. fully tinted) to the
 * shader tint mix factor. Piecewise linear through the macOS 27 default point:
 * 0 -> 0 (tint-free), 0.35 -> ~0.18 (close to the BalancedClear preset tint),
 * 1 -> 0.55 (strong tint, still translucent). The Dock lens tier takes half,
 * matching the tier scaling in Rust preset_with_clarity. */
static float
tint_amount_to_strength (XdeGlassEffect *self, float amount)
{
    float strength;
    if (amount <= 0.35f)
        strength = (amount / 0.35f) * 0.18f;
    else
        strength = 0.18f + ((amount - 0.35f) / 0.65f) * (0.55f - 0.18f);
    if (self->tier == XDE_MATERIAL_CRYSTAL_CLEAR_LENS)
        strength *= 0.5f;
    return strength;
}

static void
refresh_material (XdeGlassEffect *self)
{
    // Mode 3 is a compositor override, never pass it across the Rust enum ABI.
    self->mat = xde_material_get_preset_with_clarity (
        (XdeMaterialTier) self->tier, (XdeGlassClarityMode) MIN (self->clarity, 2));
    if (self->clarity == 3) {
        /* Opaque reduce-transparency fallback: the tint slider must not
         * override it back to translucent. */
        self->mat.tint = self->mat.tint_a = 1.0f;
        self->mat.tint_r = self->mat.tint_g = 0.16f;
        self->mat.tint_b = 0.17f;
        self->mat.strength = 0.0f;
    } else if (self->tint_amount >= 0.0f) {
        self->mat.tint = tint_amount_to_strength (self, self->tint_amount);
        self->mat.tint_r = self->mat.tint_g = 0.16f;
        self->mat.tint_b = 0.17f;
        self->mat.tint_a = 1.0f;
    }
}

void
xde_glass_effect_set_tier (XdeGlassEffect *self, int tier)
{
    g_return_if_fail (XDE_IS_GLASS_EFFECT (self));
    self->tier = CLAMP (tier, 0, 4);
    refresh_material (self);
    self->pyr.have_capture = FALSE;
    safe_queue_repaint (self);
}

void
xde_glass_effect_set_clarity_mode (XdeGlassEffect *self, int clarity)
{
    g_return_if_fail (XDE_IS_GLASS_EFFECT (self));
    int c = CLAMP (clarity, 0, 3);
    if (self->clarity == c)
        return;
    self->clarity = c;
    refresh_material (self);
    self->pyr.have_capture = FALSE;
    safe_queue_repaint (self);
}

/**
 * xde_glass_effect_set_tint_amount:
 * @self: A #XdeGlassEffect
 * @amount: Continuous tint amount, 0 (ultra-clear) .. 1 (fully tinted);
 *   a negative value clears the override and returns to the preset tint
 *
 * Overrides the preset readability tint with the user's continuous slider
 * value (macOS 27 Appearance > Liquid Glass). Has no effect while the
 * opaque reduce-transparency clarity mode (3) is active.
 */
void
xde_glass_effect_set_tint_amount (XdeGlassEffect *self, float amount)
{
    g_return_if_fail (XDE_IS_GLASS_EFFECT (self));
    float a = amount < 0.0f ? -1.0f : CLAMP (amount, 0.0f, 1.0f);
    if (fabsf (self->tint_amount - a) < 1e-3f)
        return;
    self->tint_amount = a;
    refresh_material (self);
    safe_queue_repaint (self);
}

void
xde_glass_effect_set_corner_radius (XdeGlassEffect *self, float radius)
{
    g_return_if_fail (XDE_IS_GLASS_EFFECT (self));
    if (fabsf (self->corner_radius - radius) < 1e-3f)
        return;
    self->corner_radius = MAX (0.0f, radius);
    safe_queue_repaint (self);
}

void
xde_glass_effect_set_corners (XdeGlassEffect *self, gboolean top, gboolean bottom)
{
    g_return_if_fail (XDE_IS_GLASS_EFFECT (self));
    gboolean nt = top ? TRUE : FALSE;
    gboolean nb = bottom ? TRUE : FALSE;
    if (self->corners_top == nt && self->corners_bottom == nb)
        return;
    self->corners_top = nt;
    self->corners_bottom = nb;
    safe_queue_repaint (self);
}

void
xde_glass_effect_set_blur_radius (XdeGlassEffect *self, float radius)
{
    g_return_if_fail (XDE_IS_GLASS_EFFECT (self));
    float br = CLAMP (radius, 0.0f, 120.0f);
    if (fabsf (self->mat.blur_radius - br) < 1e-3f)
        return;
    self->mat.blur_radius = br;
    self->pyr.have_capture = FALSE;
    safe_queue_repaint (self);
}

void
xde_glass_effect_set_blur_mix (XdeGlassEffect *self, float blur_mix)
{
    g_return_if_fail (XDE_IS_GLASS_EFFECT (self));
    float bm = CLAMP (blur_mix, 0.0f, 1.0f);
    if (fabsf (self->blur_mix - bm) < 1e-3f)
        return;
    self->blur_mix = bm;
    safe_queue_repaint (self);
}

void
xde_glass_effect_set_active_glow (XdeGlassEffect *self, float active_glow)
{
    g_return_if_fail (XDE_IS_GLASS_EFFECT (self));
    float ag = CLAMP (active_glow, 0.0f, 1.0f);
    if (fabsf (self->active_glow - ag) < 1e-3f)
        return;
    self->active_glow = ag;
    safe_queue_repaint (self);
}

void
xde_glass_effect_set_opacity_factor (XdeGlassEffect *self, float opacity_factor)
{
    g_return_if_fail (XDE_IS_GLASS_EFFECT (self));
    float op = CLAMP (opacity_factor, 0.0f, 1.0f);
    if (fabsf (self->opacity_factor - op) < 1e-3f)
        return;
    self->opacity_factor = op;
    safe_queue_repaint (self);
}

void
xde_glass_effect_set_paint_foreground (XdeGlassEffect *self, gboolean paint_foreground)
{
    g_return_if_fail (XDE_IS_GLASS_EFFECT (self));
    gboolean pf = paint_foreground ? TRUE : FALSE;
    if (self->paint_foreground == pf)
        return;
    self->paint_foreground = pf;
    safe_queue_repaint (self);
}

void
xde_glass_effect_set_clip_rect (XdeGlassEffect *self, float x, float y, float width, float height)
{
    g_return_if_fail (XDE_IS_GLASS_EFFECT (self));
    if (fabsf (self->clip_x - x) < 0.25f &&
        fabsf (self->clip_y - y) < 0.25f &&
        fabsf (self->clip_w - width) < 0.25f &&
        fabsf (self->clip_h - height) < 0.25f)
        return;
    self->clip_x = x;
    self->clip_y = y;
    self->clip_w = width;
    self->clip_h = height;
    safe_queue_repaint (self);
}

void
xde_glass_effect_clear_clip_rect (XdeGlassEffect *self)
{
    g_return_if_fail (XDE_IS_GLASS_EFFECT (self));
    self->clip_w = -1.0f;
    self->clip_h = -1.0f;
    safe_queue_repaint (self);
}

void
xde_glass_effect_set_shared_backdrop (XdeGlassEffect     *self,
                                      XdeBackdropCapture *capture,
                                      float               offset_x,
                                      float               offset_y)
{
    g_return_if_fail (XDE_IS_GLASS_EFFECT (self));
    if (self->shared_capture == capture &&
        fabsf (self->shared_off_x - offset_x) < 0.25f &&
        fabsf (self->shared_off_y - offset_y) < 0.25f)
        return;
    if (self->shared_capture != capture) {
        g_clear_object (&self->shared_capture);
        self->shared_capture = capture ? g_object_ref (capture) : NULL;
        xde_pyramid_release (&self->pyr);
    }
    self->shared_off_x = offset_x;
    self->shared_off_y = offset_y;
    safe_queue_repaint (self);
}

void
xde_glass_effect_clear_shared_backdrop (XdeGlassEffect *self)
{
    g_return_if_fail (XDE_IS_GLASS_EFFECT (self));
    g_clear_object (&self->shared_capture);
    self->shared_off_x = 0.0f;
    self->shared_off_y = 0.0f;
    safe_queue_repaint (self);
}

void
xde_glass_effect_set_pointer (XdeGlassEffect *self, float x, float y, float active)
{
    g_return_if_fail (XDE_IS_GLASS_EFFECT (self));
    if (fabsf (self->pointer_x - x) < 0.25f &&
        fabsf (self->pointer_y - y) < 0.25f &&
        fabsf (self->pointer_active - active) < 1e-3f)
        return;
    self->pointer_x = x;
    self->pointer_y = y;
    self->pointer_active = CLAMP (active, 0.0f, 1.0f);
    safe_queue_repaint (self);
}

void
xde_glass_effect_set_scale_factor (XdeGlassEffect *self, float scale)
{
    g_return_if_fail (XDE_IS_GLASS_EFFECT (self));
    float sc = MAX (1.0f, scale);
    if (fabsf (self->scale_factor - sc) < 1e-3f)
        return;
    self->scale_factor = sc;
    safe_queue_repaint (self);
}

void
xde_glass_effect_set_live_input (XdeGlassEffect *self, gboolean live)
{
    g_return_if_fail (XDE_IS_GLASS_EFFECT (self));
    self->live_input = live;
}

void
xde_glass_effect_invalidate_cache (XdeGlassEffect *self)
{
    g_return_if_fail (XDE_IS_GLASS_EFFECT (self));
    xde_pyramid_invalidate (&self->pyr);
    safe_queue_repaint (self);
}

void
xde_glass_effect_set_inactive_tint (XdeGlassEffect *self, float tint)
{
    g_return_if_fail (XDE_IS_GLASS_EFFECT (self));
    tint = CLAMP (tint, -1.0f, 1.0f);
    if (self->inactive_tint == tint) return;
    self->inactive_tint = tint;
    if (tint < 0.0f) xde_pyramid_invalidate (&self->pyr);
    safe_queue_repaint (self);
}

void
xde_glass_effect_set_snapshot_mode (XdeGlassEffect *self, gboolean snapshot)
{
    g_return_if_fail (XDE_IS_GLASS_EFFECT (self));
    self->snapshot_mode = snapshot;
}
