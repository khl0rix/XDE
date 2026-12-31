#include "xde-rounded-effect.h"
#include "xde-rust-ffi.h"

#include <cogl/cogl.h>
#include <graphene.h>
#include <math.h>

struct _XdeRoundedEffect {
    ClutterOffscreenEffect parent_instance;

    XdeRoundedUniforms u;
    float req_x1;
    float req_y1;
    float req_x2;
    float req_y2;
    float req_radius;
    float req_smoothing;
    float req_border_width;
    float last_aw;
    float last_ah;
    float border_r;
    float border_g;
    float border_b;
    float border_a;
    float last_scale;
    /* Exact affine mapping from actor-local logical coordinates to offscreen FBO texture UVs,
     * derived from the exact paint_volume origin & offscreen texture size Mutter's
     * ClutterOffscreenEffect uses (eliminates +6px FBO padding / asymmetric origin shift). */
    float uv_origin_x;
    float uv_origin_y;
    float uv_step_x;
    float uv_step_y;
    gboolean has_uv_map;
    gboolean has_params;
    gboolean dirty;
};

G_DEFINE_FINAL_TYPE (XdeRoundedEffect, xde_rounded_effect, CLUTTER_TYPE_OFFSCREEN_EFFECT)

static GQuark
rounded_snippet_quark (void)
{
    static GQuark q = 0;
    if (G_UNLIKELY (q == 0))
        q = g_quark_from_static_string ("xde-rounded-snippet-v2");
    return q;
}

static CoglSnippet *
get_rounded_snippet (void)
{
    static CoglSnippet *snippet = NULL;
    if (!snippet) {
        snippet = cogl_snippet_new (
            COGL_SNIPPET_HOOK_FRAGMENT,
            xde_shader_get_decls (XDE_SHADER_ROUNDED_WINDOW),
            NULL);
        cogl_snippet_set_replace (snippet, xde_shader_get_body (XDE_SHADER_ROUNDED_WINDOW));
    }
    return snippet;
}

static inline void
set_u1f (CoglPipeline *pipe, const char *name, float val)
{
    int loc = cogl_pipeline_get_uniform_location (pipe, name);
    if (loc >= 0)
        cogl_pipeline_set_uniform_1f (pipe, loc, val);
}

static void
xde_rounded_effect_sync_uv_map (XdeRoundedEffect       *self,
                                ClutterOffscreenEffect *effect,
                                ClutterActor           *actor)
{
    CoglTexture *tex = clutter_offscreen_effect_get_texture (effect);
    if (!tex || !actor)
        return;

    float tex_w = (float) MAX (1, (int) cogl_texture_get_width (tex));
    float tex_h = (float) MAX (1, (int) cogl_texture_get_height (tex));
    float rscale = clutter_actor_get_resource_scale (actor);
    float fbo_scale = MAX (1.0f, ceilf (rscale));

    ClutterActorBox raw_box = {
        0.0f, 0.0f,
        clutter_actor_get_width (actor),
        clutter_actor_get_height (actor)
    };
    const ClutterPaintVolume *pv = clutter_actor_get_paint_volume (actor);
    if (pv) {
        graphene_point3d_t orig;
        clutter_paint_volume_get_origin (pv, &orig);
        float pw = clutter_paint_volume_get_width (pv);
        float ph = clutter_paint_volume_get_height (pv);
        if (pw > 0.5f && ph > 0.5f) {
            raw_box.x1 = orig.x;
            raw_box.y1 = orig.y;
            raw_box.x2 = orig.x + pw;
            raw_box.y2 = orig.y + ph;
        }
    }

    /* Mutter 18 ClutterOffscreenEffect enlarges the actor-local paint box via
     * x2 = ceilf(x2 + 0.75), x1 = x2 - trunc(w + 0.5) - 3 (+2px TL, +1px BR = +3 logical px).
     * Cross-check against the live offscreen texture size so we stay 0.00px exact on
     * Mutter 18 and gracefully fall back if another Mutter version uses tight pixel clamping. */
    float bw = raw_box.x2 - raw_box.x1;
    float bh = raw_box.y2 - raw_box.y1;
    float rw = (float) (int) (bw >= 0.0f ? (bw + 0.5f) : (bw - 0.5f));
    float rh = (float) (int) (bh >= 0.0f ? (bh + 0.5f) : (bh - 0.5f));
    float ex2 = ceilf (raw_box.x2 + 0.75f);
    float ey2 = ceilf (raw_box.y2 + 0.75f);
    float ex1 = ex2 - rw - 3.0f;
    float ey1 = ey2 - rh - 3.0f;

    float off_x = 0.0f;
    float off_y = 0.0f;
    if (fabsf (ceilf ((ex2 - ex1) * fbo_scale) - tex_w) <= 1.5f &&
        fabsf (ceilf ((ey2 - ey1) * fbo_scale) - tex_h) <= 1.5f) {
        off_x = (float) (int) ex1;
        off_y = (float) (int) ey1;
    } else {
        ClutterActorBox clamped = raw_box;
        clutter_actor_box_clamp_to_pixel (&clamped);
        off_x = (float) (int) clamped.x1;
        off_y = (float) (int) clamped.y1;
    }

    /* Actor-local (x, y) renders into FBO texel ((x - off_x) * fbo_scale, (y - off_y) * fbo_scale).
     * Therefore u(x) = uv_origin_x + x * uv_step_x, and x(u) = (u - uv_origin_x) / uv_step_x. */
    float u0 = (-off_x * fbo_scale) / tex_w;
    float v0 = (-off_y * fbo_scale) / tex_h;
    float du = fbo_scale / tex_w;
    float dv = fbo_scale / tex_h;

    if (!self->has_uv_map ||
        fabsf (self->uv_origin_x - u0) > 1e-6f ||
        fabsf (self->uv_origin_y - v0) > 1e-6f ||
        fabsf (self->uv_step_x - du) > 1e-7f ||
        fabsf (self->uv_step_y - dv) > 1e-7f) {
        self->uv_origin_x = u0;
        self->uv_origin_y = v0;
        self->uv_step_x = du;
        self->uv_step_y = dv;
        self->has_uv_map = TRUE;
        self->dirty = TRUE;
    }
}

static void
xde_rounded_effect_paint_target (ClutterOffscreenEffect *effect,
                                 ClutterPaintNode       *node,
                                 ClutterPaintContext    *paint_context)
{
    XdeRoundedEffect *self = XDE_ROUNDED_EFFECT (effect);
    CoglPipeline *pipe = clutter_offscreen_effect_get_pipeline (effect);
    if (!pipe)
        return;

    /* Use GObject qdata instead of a raw pointer cache: when ClutterOffscreenEffect
     * reallocates its offscreen FBO/pipeline on window resize, malloc/GSlice frequently
     * reuses the exact same heap address for the fresh CoglPipeline! */
    GQuark q = rounded_snippet_quark ();
    if (!g_object_get_qdata (G_OBJECT (pipe), q)) {
        cogl_pipeline_add_snippet (pipe, get_rounded_snippet ());
        g_object_set_qdata (G_OBJECT (pipe), q, GINT_TO_POINTER (1));
        self->dirty = TRUE;
    }

    /* Live actor size + physical stage-view scale sync for crisp HiDPI & fractional-scale AA! */
    ClutterActor *actor = clutter_actor_meta_get_actor (CLUTTER_ACTOR_META (effect));
    ClutterStageView *view = clutter_paint_context_get_stage_view (paint_context);
    float scale = 1.0f;
    if (view) {
        float vs = clutter_stage_view_get_scale (view);
        if (vs >= 1.0f)
            scale = vs;
    }
    if (scale <= 1.001f && actor) {
        float rs = clutter_actor_get_resource_scale (actor);
        if (rs >= 1.0f)
            scale = rs;
    }
    if (fabsf (scale - self->last_scale) > 0.01f) {
        self->last_scale = scale;
        self->dirty = TRUE;
    }
    if (actor && self->has_params) {
        float aw = clutter_actor_get_width (actor);
        float ah = clutter_actor_get_height (actor);
        if (aw > 0.5f && ah > 0.5f &&
            (fabsf (aw - self->last_aw) > 0.25f || fabsf (ah - self->last_ah) > 0.25f)) {
            float sx = self->last_aw > 0.5f ? (aw / self->last_aw) : 1.0f;
            float sy = self->last_ah > 0.5f ? (ah / self->last_ah) : 1.0f;
            float x1 = CLAMP (self->req_x1 * sx, 0.0f, aw);
            float y1 = CLAMP (self->req_y1 * sy, 0.0f, ah);
            float x2 = CLAMP (self->req_x2 * sx, 0.0f, aw);
            float y2 = CLAMP (self->req_y2 * sy, 0.0f, ah);
            if (x2 <= x1 + 1.0f) { x1 = 0.0f; x2 = aw; }
            if (y2 <= y1 + 1.0f) { y1 = 0.0f; y2 = ah; }
            /* Store bounds in the same coordinate system as last_aw/last_ah.
             * Otherwise the second consecutive resize scales stale bounds. */
            self->req_x1 = x1;
            self->req_y1 = y1;
            self->req_x2 = x2;
            self->req_y2 = y2;
            self->last_aw = aw;
            self->last_ah = ah;
            self->u = xde_rounded_compute (aw, ah, x1, y1, x2, y2,
                                           self->req_radius, self->req_smoothing, self->req_border_width);
            self->dirty = TRUE;
        }
    }

    if (actor)
        xde_rounded_effect_sync_uv_map (self, effect, actor);

    if (self->dirty) {
        float step_x = self->has_uv_map ? self->uv_step_x : self->u.pixel_step_x;
        float step_y = self->has_uv_map ? self->uv_step_y : self->u.pixel_step_y;
        float orig_x = self->has_uv_map ? self->uv_origin_x : 0.0f;
        float orig_y = self->has_uv_map ? self->uv_origin_y : 0.0f;
        set_u1f (pipe, "bounds_left", self->u.bounds_x1);
        set_u1f (pipe, "bounds_top", self->u.bounds_y1);
        set_u1f (pipe, "bounds_right", self->u.bounds_x2);
        set_u1f (pipe, "bounds_bottom", self->u.bounds_y2);
        set_u1f (pipe, "clip_radius", self->u.clip_radius);
        set_u1f (pipe, "border_width", self->u.border_width);
        set_u1f (pipe, "exponent", self->u.exponent);
        set_u1f (pipe, "pixel_step_x", step_x);
        set_u1f (pipe, "pixel_step_y", step_y);
        set_u1f (pipe, "border_r", self->border_r);
        set_u1f (pipe, "border_g", self->border_g);
        set_u1f (pipe, "border_b", self->border_b);
        set_u1f (pipe, "border_a", self->border_a);
        set_u1f (pipe, "scale_factor", MAX (1.0f, self->last_scale));
        set_u1f (pipe, "uv_origin_x", orig_x);
        set_u1f (pipe, "uv_origin_y", orig_y);
        self->dirty = FALSE;
    }

    CLUTTER_OFFSCREEN_EFFECT_CLASS (xde_rounded_effect_parent_class)->paint_target (
        effect, node, paint_context);
}

static void
xde_rounded_effect_set_actor (ClutterActorMeta *meta,
                              ClutterActor     *actor)
{
    XdeRoundedEffect *self = XDE_ROUNDED_EFFECT (meta);
    self->last_aw = 0.0f;
    self->last_ah = 0.0f;
    self->uv_origin_x = 0.0f;
    self->uv_origin_y = 0.0f;
    self->uv_step_x = 0.0f;
    self->uv_step_y = 0.0f;
    self->has_uv_map = FALSE;
    self->dirty = TRUE;
    CLUTTER_ACTOR_META_CLASS (xde_rounded_effect_parent_class)->set_actor (meta, actor);
}

static void
xde_rounded_effect_class_init (XdeRoundedEffectClass *klass)
{
    CLUTTER_ACTOR_META_CLASS (klass)->set_actor = xde_rounded_effect_set_actor;
    CLUTTER_OFFSCREEN_EFFECT_CLASS (klass)->paint_target = xde_rounded_effect_paint_target;
}

static void
xde_rounded_effect_init (XdeRoundedEffect *self)
{
    self->border_r = 1.0f;
    self->border_g = 1.0f;
    self->border_b = 1.0f;
    self->border_a = 0.14f;
    self->last_scale = 1.0f;
    self->uv_origin_x = 0.0f;
    self->uv_origin_y = 0.0f;
    self->uv_step_x = 0.0f;
    self->uv_step_y = 0.0f;
    self->has_uv_map = FALSE;
    self->has_params = FALSE;
    self->last_aw = 0.0f;
    self->last_ah = 0.0f;
    self->dirty = TRUE;
}

/**
 * xde_rounded_effect_new:
 *
 * Returns: (transfer none): A new #XdeRoundedEffect.
 */
XdeRoundedEffect *
xde_rounded_effect_new (void)
{
    return g_object_new (XDE_TYPE_ROUNDED_EFFECT, NULL);
}

void
xde_rounded_effect_update (XdeRoundedEffect *self,
                           float x1, float y1, float x2, float y2,
                           float radius, float smoothing, float border_width,
                           float border_r, float border_g, float border_b, float border_a)
{
    g_return_if_fail (XDE_IS_ROUNDED_EFFECT (self));
    ClutterActor *actor = clutter_actor_meta_get_actor (CLUTTER_ACTOR_META (self));
    float aw = actor ? clutter_actor_get_width (actor) : 0.0f;
    float ah = actor ? clutter_actor_get_height (actor) : 0.0f;
    float eff_w = aw > 0.5f ? aw : MAX (1.0f, x2 - x1);
    float eff_h = ah > 0.5f ? ah : MAX (1.0f, y2 - y1);

    if (self->has_params &&
        fabsf (self->req_x1 - x1) < 0.25f &&
        fabsf (self->req_y1 - y1) < 0.25f &&
        fabsf (self->req_x2 - x2) < 0.25f &&
        fabsf (self->req_y2 - y2) < 0.25f &&
        fabsf (self->req_radius - radius) < 0.1f &&
        fabsf (self->req_smoothing - smoothing) < 1e-3f &&
        fabsf (self->req_border_width - border_width) < 0.05f &&
        fabsf (self->border_r - border_r) < 1e-3f &&
        fabsf (self->border_g - border_g) < 1e-3f &&
        fabsf (self->border_b - border_b) < 1e-3f &&
        fabsf (self->border_a - border_a) < 1e-3f &&
        fabsf (self->last_aw - aw) < 0.25f &&
        fabsf (self->last_ah - ah) < 0.25f) {
        return;
    }

    self->req_x1 = x1;
    self->req_y1 = y1;
    self->req_x2 = x2;
    self->req_y2 = y2;
    self->req_radius = radius;
    self->req_smoothing = smoothing;
    self->req_border_width = border_width;
    self->last_aw = aw;
    self->last_ah = ah;
    self->has_params = TRUE;

    float cx1 = CLAMP (x1, 0.0f, eff_w);
    float cy1 = CLAMP (y1, 0.0f, eff_h);
    float cx2 = CLAMP (x2, 0.0f, eff_w);
    float cy2 = CLAMP (y2, 0.0f, eff_h);
    if (cx2 <= cx1 + 1.0f) { cx1 = 0.0f; cx2 = eff_w; }
    if (cy2 <= cy1 + 1.0f) { cy1 = 0.0f; cy2 = eff_h; }

    self->u = xde_rounded_compute (eff_w, eff_h, cx1, cy1, cx2, cy2, radius, smoothing, border_width);
    self->border_r = border_r;
    self->border_g = border_g;
    self->border_b = border_b;
    self->border_a = border_a;
    self->dirty = TRUE;
    if (actor != NULL)
        clutter_effect_queue_repaint (CLUTTER_EFFECT (self));
}
