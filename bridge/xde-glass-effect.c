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
    gboolean has_blur_override;
    float blur_radius_override;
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

    float lamp_k, lamp_j, target_x, target_y, target_width;
    float feather;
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

static float
compute_glass_shadow_pad (const XdeGlassEffect *self)
{
    if (self->clip_w >= 0.0f && self->clip_h >= 0.0f)
        return 0.0f;
    if (self->feather > 0.0f)
        return 0.0f;
    if (!self->corners_top && !self->corners_bottom)
        return 0.0f;
    if (self->opacity_factor <= 0.001f)
        return 0.0f;
    if (self->mat.shadow_alpha <= 0.001f)
        return 2.0f; /* Preserve exterior 1-physical-px hairline even without drop shadow (e.g. Launcher) */
    return MAX (2.0f, ceilf (self->mat.shadow_blur * 2.4f + fabsf (self->mat.shadow_y) + 6.0f));
}

static gboolean
xde_glass_effect_modify_paint_volume (ClutterEffect      *effect,
                                      ClutterPaintVolume *volume)
{
    XdeGlassEffect *self = XDE_GLASS_EFFECT (effect);
    float p = compute_glass_shadow_pad (self);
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
update_fused_uniforms (XdeGlassEffect *self, CoglPipeline *pipe,
                       float bw, float bh,
                       float eff_scale,
                       float blur_rw, float blur_rh,
                       float sharp_rw, float sharp_rh,
                       float wide_rw, float wide_rh,
                       float sub_ox, float sub_oy,
                       float sub_sx, float sub_sy,
                       float paint_opacity)
{
    const XdeGlassMaterialConfig *m = &self->mat;
    float sc = MAX (1.0f, eff_scale);
    /* Uniform coordinate space: ALL pixel metrics scaled consistently by live physical `sc` */
    float sw = bw * sc;
    float sh = bh * sc;

    xde_set_u1f (pipe, "feather", self->feather * sc);
    xde_set_u1f (pipe, "lamp_k", self->lamp_k);
    xde_set_u1f (pipe, "lamp_j", self->lamp_j);
    xde_set_u1f (pipe, "target_x", self->target_x);
    xde_set_u1f (pipe, "target_y", self->target_y);
    xde_set_u1f (pipe, "target_width", self->target_width);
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
    xde_set_u1f (pipe, "wide_region_w", wide_rw);
    xde_set_u1f (pipe, "wide_region_h", wide_rh);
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
    xde_set_u1f (pipe, "bevel_power", m->bevel_power);
    xde_set_u1f (pipe, "outer_lip", m->outer_lip);

    xde_set_u1f (pipe, "wide_bleed", m->wide_bleed);
    xde_set_u1f (pipe, "wide_dark_glow", m->wide_dark_glow);
    xde_set_u1f (pipe, "rim_ease", m->rim_ease);
    xde_set_u1f (pipe, "rim_glow_len", m->rim_glow_len);
    xde_set_u1f (pipe, "tint_max", m->tint_max);
    xde_set_u1f (pipe, "shadow_alpha", m->shadow_alpha);
    xde_set_u1f (pipe, "shadow_blur", m->shadow_blur * sc);
    xde_set_u1f (pipe, "shadow_y", m->shadow_y * sc);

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
    xde_set_u1f (pipe, "pad_a", 0.0f);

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
        CoglTexture *blur_tex = NULL, *mid_tex = NULL, *sharp_tex = NULL, *wide_tex = NULL;
        CoglFramebuffer *cap_source_fb = NULL;
        float cap_scale = 1.0f;
        float blur_rw = 1.0f, blur_rh = 1.0f, mid_rw = 1.0f, mid_rh = 1.0f;
        float sharp_rw = 1.0f, sharp_rh = 1.0f, wide_rw = 1.0f, wide_rh = 1.0f;
        int cap_rx = 0, cap_ry = 0, cap_pw = 1, cap_ph = 1, cap_pad_x = 0, cap_pad_y = 0;
        if (xde_backdrop_capture_peek_textures (self->shared_capture,
                                                &blur_tex, &blur_rw, &blur_rh,
                                                &mid_tex, &mid_rw, &mid_rh,
                                                &sharp_tex, &sharp_rw, &sharp_rh,
                                                &wide_tex, &wide_rw, &wide_rh,
                                                &cap_rx, &cap_ry, &cap_pw, &cap_ph,
                                                &cap_pad_x, &cap_pad_y,
                                                &cap_source_fb, &cap_scale)) {
            /* Zero-cost multi-mip pyramid reuse: CrystalClearLens circular buttons in
             * UltraClear / BalancedClear sample the silky ~5pt mid-blur mip (down[2] @ 2x,
             * down[1] @ 1x) instead of heavy 13.5pt frosted up[1], restoring 3D crystal
             * droplet refraction with zero extra FBOs and zero raw sharp_tex text ghosts. */
            gboolean use_mid_blur = (self->tier == XDE_MATERIAL_CRYSTAL_CLEAR_LENS) &&
                                    mid_tex != NULL &&
                                    self->clarity <= XDE_CLARITY_BALANCED_CLEAR &&
                                    (self->tint_amount < 0.0f || self->tint_amount < 0.68f);
            CoglTexture *chosen_blur_tex = use_mid_blur ? mid_tex : blur_tex;
            float chosen_blur_rw = use_mid_blur ? mid_rw : blur_rw;
            float chosen_blur_rh = use_mid_blur ? mid_rh : blur_rh;
            float sc = MAX (1.0f, self->scale_factor);
            float eff_sc = cap_scale > 0.0f ? cap_scale : sc;
            float sub_ox = (self->shared_off_x * eff_sc + (float) cap_pad_x) / (float) MAX (1, cap_pw);
            float sub_oy = (self->shared_off_y * eff_sc + (float) cap_pad_y) / (float) MAX (1, cap_ph);
            float sub_sx = (bw * eff_sc) / (float) MAX (1, cap_pw);
            float sub_sy = (bh * eff_sc) / (float) MAX (1, cap_ph);

            ClutterStageView *view = clutter_paint_context_get_stage_view (paint_context);
            XdeBlitGeometry my_geom;
            /* Only subtract `cap_rx/cap_ry` from `xde_compute_blit_geometry(source_fb, ...)` when
             * `source_fb` is the SAME framebuffer `XdeBackdropCapture` captured from! Inside an
             * offscreen effect (e.g. Control Center `ParticleMask` during open/close fade),
             * `source_fb` is a local offscreen FBO whose coordinates start at (0,0) instead of
             * stage pixels — projecting stage vertices into `view` keeps refraction live 1:1. */
            gboolean same_fb = (cap_source_fb != NULL && source_fb == cap_source_fb);
            if (self->clip_w >= 0 && self->clip_h >= 0) {
                /* The clone lives in a padded offscreen framebuffer. Preserve
                 * the stage-relative offset supplied by SharedBackdropGroup. */
                if (view) {
                    float ratio = clutter_stage_view_get_scale (view) / sc;
                    sub_ox = (self->shared_off_x * sc * ratio + (float) cap_pad_x) / (float) MAX (1, cap_pw);
                    sub_oy = (self->shared_off_y * sc * ratio + (float) cap_pad_y) / (float) MAX (1, cap_ph);
                    sub_sx = (bw * sc * ratio) / (float) MAX (1, cap_pw);
                    sub_sy = (bh * sc * ratio) / (float) MAX (1, cap_ph);
                }
            } else if (same_fb && xde_compute_blit_geometry (source_fb, bw, bh, &my_geom)) {
                sub_ox = (float) (my_geom.raw_x - cap_rx) / (float) MAX (1, cap_pw);
                sub_oy = (float) (my_geom.raw_y - cap_ry) / (float) MAX (1, cap_ph);
                sub_sx = (float) my_geom.phys_w / (float) MAX (1, cap_pw);
                sub_sy = (float) my_geom.phys_h / (float) MAX (1, cap_ph);
            } else if (view && clutter_stage_view_get_framebuffer (view) == cap_source_fb) {
                /* Inside an offscreen-redirected parent (e.g. Control Center particleFade open/close):
                 * project live stage-space actor vertices into the stage view's framebuffer pixels! */
                graphene_point3d_t verts[4];
                clutter_actor_get_abs_allocation_vertices (actor, verts);
                MtkRectangle vlayout;
                clutter_stage_view_get_layout (view, &vlayout);
                float vscale = clutter_stage_view_get_scale (view);
                if (vscale <= 0.0f) vscale = eff_sc;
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

            /* When painting into an ancestor ClutterOffscreenEffect FBO (e.g. ParticleMask),
             * the ancestor applies its opacity once when compositing the offscreen target;
             * keep child glass opacity at the actor's own opacity to avoid p^2 double-fade. */
            float tile_alpha = same_fb ? paint_alpha : ((float) clutter_actor_get_opacity (actor) / 255.0f);

            if (!self->output_pipe || self->pipe_ctx != ctx) {
                g_clear_object (&self->output_pipe);
                self->pipe_ctx = ctx;
                self->output_pipe = xde_make_pipe3 (ctx, chosen_blur_tex, sharp_tex, wide_tex,
                                                    XDE_SHADER_LIQUID_GLASS_FUSED, FALSE);
            } else {
                cogl_pipeline_set_layer_texture (self->output_pipe, 0, chosen_blur_tex);
                cogl_pipeline_set_layer_texture (self->output_pipe, 1, sharp_tex);
                cogl_pipeline_set_layer_texture (self->output_pipe, 2, wide_tex);
            }

            float uniform_scale = (view && clutter_stage_view_get_scale (view) >= 1.0f)
                ? clutter_stage_view_get_scale (view)
                : eff_sc;
            update_fused_uniforms (self, self->output_pipe, bw, bh, uniform_scale,
                                   chosen_blur_rw, chosen_blur_rh, sharp_rw, sharp_rh, wide_rw, wide_rh,
                                   sub_ox, sub_oy, sub_sx, sub_sy, tile_alpha);

            float spad = compute_glass_shadow_pad (self);
            ClutterActorBox draw_box = { -spad, -spad, bw + spad, bh + spad };
            float u1 = -spad / bw;
            float v1 = -spad / bh;
            float u2 = 1.0f + spad / bw;
            float v2 = 1.0f + spad / bh;
            ClutterPaintNode *out = clutter_pipeline_node_new (self->output_pipe);
            clutter_paint_node_add_texture_rectangle (out, &draw_box, u1, v1, u2, v2);
            clutter_paint_node_paint (out, paint_context);
            clutter_paint_node_unref (out);
        }
        emit_foreground (self, actor, paint_context);
        return;
    }

    /* Standalone hardware VRAM-to-VRAM cogl_framebuffer_blit + pure offscreen Kawase */
    ClutterStageView *view = clutter_paint_context_get_stage_view (paint_context);
    float vscale = (view && clutter_stage_view_get_scale (view) >= 1.0f)
        ? clutter_stage_view_get_scale (view)
        : 0.0f;
    float rscale = clutter_actor_get_resource_scale (actor);
    float phys_scale = vscale >= 1.0f ? vscale : MAX (MAX (1.0f, self->scale_factor), MAX (1.0f, rscale));
    gboolean use_pad = !(self->clip_w >= 0.0f && self->clip_h >= 0.0f) && self->feather <= 0.0f;
    int pad_px = use_pad ? (int) roundf (16.0f * phys_scale) : 0;

    XdeBlitGeometry geom;
    float sub_ox = 0.0f, sub_oy = 0.0f, sub_sx = 1.0f, sub_sy = 1.0f;
    if (!xde_compute_blit_geometry_padded (source_fb, bw, bh, pad_px, &geom,
                                           &sub_ox, &sub_oy, &sub_sx, &sub_sy, NULL, NULL)) {
        emit_foreground (self, actor, paint_context);
        return;
    }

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
    XdeFboTarget *wide_rt = xde_pyramid_wide_target (&self->pyr);
    if (!self->output_pipe || self->pipe_ctx != ctx) {
        g_clear_object (&self->output_pipe);
        self->pipe_ctx = ctx;
        self->output_pipe = xde_make_pipe3 (ctx, blur_rt->texture, self->pyr.down[0].texture, wide_rt->texture,
                                            XDE_SHADER_LIQUID_GLASS_FUSED, FALSE);
    } else {
        cogl_pipeline_set_layer_texture (self->output_pipe, 0, blur_rt->texture);
        cogl_pipeline_set_layer_texture (self->output_pipe, 1, self->pyr.down[0].texture);
        cogl_pipeline_set_layer_texture (self->output_pipe, 2, wide_rt->texture);
    }

    float blur_rw = (float) blur_rt->used_w / (float) MAX (1, blur_rt->width);
    float blur_rh = (float) blur_rt->used_h / (float) MAX (1, blur_rt->height);
    float sharp_rw = (float) self->pyr.down[0].used_w / (float) MAX (1, self->pyr.down[0].width);
    float sharp_rh = (float) self->pyr.down[0].used_h / (float) MAX (1, self->pyr.down[0].height);
    float wide_rw = (float) wide_rt->used_w / (float) MAX (1, wide_rt->width);
    float wide_rh = (float) wide_rt->used_h / (float) MAX (1, wide_rt->height);

    update_fused_uniforms (self, self->output_pipe, bw, bh, phys_scale,
                           blur_rw, blur_rh, sharp_rw, sharp_rh, wide_rw, wide_rh,
                           sub_ox, sub_oy, sub_sx, sub_sy, paint_alpha);

    float spad = compute_glass_shadow_pad (self);
    ClutterActorBox draw_box = { -spad, -spad, bw + spad, bh + spad };
    float u1 = -spad / bw;
    float v1 = -spad / bh;
    float u2 = 1.0f + spad / bw;
    float v2 = 1.0f + spad / bh;
    ClutterPaintNode *out = clutter_pipeline_node_new (self->output_pipe);
    clutter_paint_node_add_texture_rectangle (out, &draw_box, u1, v1, u2, v2);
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
    CLUTTER_EFFECT_CLASS (klass)->modify_paint_volume = xde_glass_effect_modify_paint_volume;
    CLUTTER_EFFECT_CLASS (klass)->paint = xde_glass_effect_paint;
}

static void
xde_glass_effect_init (XdeGlassEffect *self)
{
    self->tier = XDE_MATERIAL_FROSTED_LIQUID_GLASS;
    self->clarity = XDE_CLARITY_BALANCED_CLEAR;
    self->tint_amount = -1.0f;
    self->has_blur_override = FALSE;
    self->blur_radius_override = 0.0f;
    self->mat = xde_material_get_preset_with_clarity (
        (XdeMaterialTier) self->tier, (XdeGlassClarityMode) self->clarity);
    self->corner_radius = 14.0f;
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
    self->pyr.active_wide_passes = -1;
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
 * dark-backdrop floor tint (`tint`), bright-backdrop ceiling (`tint_max`),
 * blur radius multiplier, refraction gain, and spectral dispersion gain,
 * anchored at 0.35 = BalancedClear. */
static void
apply_continuous_tint_slider (XdeGlassEffect *self, float amount)
{
    XdeGlassMaterialConfig base = xde_material_get_preset_with_clarity (
        (XdeMaterialTier) self->tier, XDE_CLARITY_BALANCED_CLEAR);
    XdeGlassMaterialConfig clear_ref = xde_material_get_preset_with_clarity (
        (XdeMaterialTier) self->tier, XDE_CLARITY_ULTRA_CLEAR);
    XdeGlassMaterialConfig frost_ref = xde_material_get_preset_with_clarity (
        (XdeMaterialTier) self->tier, XDE_CLARITY_FROSTED);
    float dark_tint;
    float tint_max;
    float blur_r;
    float refr_strength;
    float disp_fringe;
    if (amount <= 0.35f) {
        float t = amount / 0.35f;
        dark_tint = clear_ref.tint + (base.tint - clear_ref.tint) * t;
        tint_max = clear_ref.tint_max + (base.tint_max - clear_ref.tint_max) * t;
        blur_r = clear_ref.blur_radius + (base.blur_radius - clear_ref.blur_radius) * t;
        refr_strength = clear_ref.strength + (base.strength - clear_ref.strength) * t;
        disp_fringe = clear_ref.rgb_fringing + (base.rgb_fringing - clear_ref.rgb_fringing) * t;
    } else {
        float t = (amount - 0.35f) / 0.65f;
        float high_tint = MIN (0.56f, frost_ref.tint + 0.08f);
        float high_max = MIN (0.82f, frost_ref.tint_max + 0.08f);
        float high_blur = MIN (64.0f, base.blur_radius * 1.85f);
        dark_tint = base.tint + (high_tint - base.tint) * t;
        tint_max = base.tint_max + (high_max - base.tint_max) * t;
        blur_r = base.blur_radius + (high_blur - base.blur_radius) * t;
        refr_strength = base.strength * (1.0f - 0.48f * t);
        disp_fringe = base.rgb_fringing * (1.0f - 0.48f * t);
    }

    self->mat.tint = dark_tint;
    self->mat.tint_max = CLAMP (tint_max, dark_tint, 0.82f);
    self->mat.tint_r = 0.13f;
    self->mat.tint_g = 0.14f;
    self->mat.tint_b = 0.16f;
    self->mat.tint_a = 1.0f;
    self->mat.strength = refr_strength;
    self->mat.rgb_fringing = disp_fringe;
    if (!self->has_blur_override)
        self->mat.blur_radius = CLAMP (blur_r, 1.2f, 64.0f);
}

static void
refresh_material (XdeGlassEffect *self)
{
    // Mode 3 is a compositor override, never pass it across the Rust enum ABI.
    self->mat = xde_material_get_preset_with_clarity (
        (XdeMaterialTier) self->tier, (XdeGlassClarityMode) MIN (self->clarity, 2));
    if (self->has_blur_override)
        self->mat.blur_radius = self->blur_radius_override;
    if (self->clarity == 3) {
        /* Opaque reduce-transparency fallback: the tint slider must not
         * override it back to translucent. */
        self->mat.tint = self->mat.tint_max = self->mat.tint_a = 1.0f;
        self->mat.tint_r = self->mat.tint_g = 0.16f;
        self->mat.tint_b = 0.17f;
        self->mat.strength = 0.0f;
        self->mat.rgb_fringing = 0.0f;
        self->mat.wide_bleed = 0.0f;
        self->mat.wide_dark_glow = 0.0f;
    } else if (self->tint_amount >= 0.0f) {
        apply_continuous_tint_slider (self, self->tint_amount);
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
    self->has_blur_override = TRUE;
    self->blur_radius_override = br;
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

void
xde_glass_effect_set_lamp_projection (XdeGlassEffect *self, float k, float j,
                                      float target_x, float target_y, float target_width)
{
    self->lamp_k = CLAMP (k, 0.f, 1.f);
    self->lamp_j = CLAMP (j, 0.f, 1.f);
    self->target_x = target_x;
    self->target_y = target_y;
    self->target_width = target_width;
    clutter_effect_queue_repaint (CLUTTER_EFFECT (self));
}

void
xde_glass_effect_set_feather (XdeGlassEffect *self, float width)
{
    self->feather = MAX (0.f, width);
    clutter_effect_queue_repaint (CLUTTER_EFFECT (self));
}
