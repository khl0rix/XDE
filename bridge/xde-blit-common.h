#pragma once

#include <clutter/clutter.h>
#include <cogl/cogl.h>
#include <graphene.h>
#include <math.h>
#include "xde-rust-ffi.h"

#define XDE_KAWASE_MAX_PASSES 6

typedef struct {
    CoglTexture   *texture;
    CoglOffscreen *framebuffer;
    int width;
    int height;
    int used_w;
    int used_h;
} XdeFboTarget;

typedef struct {
    int raw_x;
    int raw_y;
    int src_x;
    int src_y;
    int dst_x;
    int dst_y;
    int copy_w;
    int copy_h;
    int phys_w;
    int phys_h;
} XdeBlitGeometry;

typedef struct {
    CoglContext *ctx;
    int cap_w;
    int cap_h;
    int active_passes;
    int active_wide_passes;
    float active_blend;

    /* Previous capture identity & rect to guarantee zero stale/corrupt VRAM reuse */
    gboolean have_capture;
    CoglFramebuffer *last_source_fb;
    ClutterStageView *last_stage_view;
    int last_fb_w;
    int last_fb_h;
    float last_view_scale;
    int last_raw_x;
    int last_raw_y;
    int last_phys_w;
    int last_phys_h;
    int last_src_x;
    int last_src_y;
    int last_copy_w;
    int last_copy_h;

    XdeFboTarget down[XDE_KAWASE_MAX_PASSES + 1];
    XdeFboTarget up[XDE_KAWASE_MAX_PASSES + 1];
    CoglPipeline *down_pipe[XDE_KAWASE_MAX_PASSES + 1];
    CoglPipeline *up_pipe[XDE_KAWASE_MAX_PASSES + 1];
} XdeKawasePyramid;

static inline CoglSnippet *
xde_shared_snippet (XdeShaderId id)
{
    static CoglSnippet *cache[6] = { NULL, NULL, NULL, NULL, NULL, NULL };
    int idx = (int) id;
    if (idx < 0 || idx >= 6)
        return NULL;
    if (!cache[idx]) {
        cache[idx] = cogl_snippet_new (COGL_SNIPPET_HOOK_FRAGMENT,
                                       xde_shader_get_decls (id), NULL);
        cogl_snippet_set_replace (cache[idx], xde_shader_get_body (id));
    }
    return cache[idx];
}

static inline void
xde_set_u1f (CoglPipeline *pipe, const char *name, float val)
{
    int loc = cogl_pipeline_get_uniform_location (pipe, name);
    if (loc >= 0)
        cogl_pipeline_set_uniform_1f (pipe, loc, val);
}

static inline void
xde_fbo_clear_target (XdeFboTarget *rt)
{
    g_clear_object (&rt->framebuffer);
    g_clear_object (&rt->texture);
    rt->width = rt->height = rt->used_w = rt->used_h = 0;
}

static inline void
xde_pyramid_invalidate (XdeKawasePyramid *pyr)
{
    pyr->have_capture = FALSE;
    pyr->last_source_fb = NULL;
    pyr->last_stage_view = NULL;
    pyr->last_fb_w = 0;
    pyr->last_fb_h = 0;
    pyr->last_view_scale = 0.0f;
    pyr->last_raw_x = 0;
    pyr->last_raw_y = 0;
    pyr->last_phys_w = 0;
    pyr->last_phys_h = 0;
    pyr->last_src_x = 0;
    pyr->last_src_y = 0;
    pyr->last_copy_w = 0;
    pyr->last_copy_h = 0;
}

static inline void
xde_pyramid_release (XdeKawasePyramid *pyr)
{
    for (int i = 0; i <= XDE_KAWASE_MAX_PASSES; i++) {
        xde_fbo_clear_target (&pyr->down[i]);
        xde_fbo_clear_target (&pyr->up[i]);
        g_clear_object (&pyr->down_pipe[i]);
        g_clear_object (&pyr->up_pipe[i]);
    }
    pyr->cap_w = 0;
    pyr->cap_h = 0;
    pyr->active_passes = -1;
    pyr->active_wide_passes = -1;
    xde_pyramid_invalidate (pyr);
}

static inline gboolean
xde_fbo_alloc (CoglContext *ctx, XdeFboTarget *rt, int w, int h)
{
    xde_fbo_clear_target (rt);
    w = MAX (1, w);
    h = MAX (1, h);

    CoglTexture *tex = COGL_TEXTURE (cogl_texture_2d_new_with_size (ctx, w, h));
    if (!tex)
        return FALSE;

    GError *err = NULL;
    if (!cogl_texture_allocate (tex, &err)) {
        g_clear_error (&err);
        g_object_unref (tex);
        return FALSE;
    }

    CoglOffscreen *fb = cogl_offscreen_new_with_texture (tex);
    if (!fb || !cogl_framebuffer_allocate (COGL_FRAMEBUFFER (fb), &err)) {
        g_clear_error (&err);
        g_clear_object (&fb);
        g_object_unref (tex);
        return FALSE;
    }

    graphene_matrix_t ident;
    graphene_matrix_init_identity (&ident);
    cogl_framebuffer_set_modelview_matrix (COGL_FRAMEBUFFER (fb), &ident);
    cogl_framebuffer_clear4f (COGL_FRAMEBUFFER (fb), COGL_BUFFER_BIT_COLOR, 0.0f, 0.0f, 0.0f, 0.0f);

    rt->texture = tex;
    rt->framebuffer = fb;
    rt->width = w;
    rt->height = h;
    rt->used_w = w;
    rt->used_h = h;
    return TRUE;
}

static inline CoglPipeline *
xde_make_pipe3 (CoglContext *ctx, CoglTexture *t0, CoglTexture *t1, CoglTexture *t2, XdeShaderId sid, gboolean disable_blend)
{
    CoglPipeline *pipe = cogl_pipeline_new (ctx);
    cogl_pipeline_set_layer_texture (pipe, 0, t0);
    cogl_pipeline_set_layer_filters (pipe, 0, COGL_PIPELINE_FILTER_LINEAR, COGL_PIPELINE_FILTER_LINEAR);
    cogl_pipeline_set_layer_wrap_mode (pipe, 0, COGL_PIPELINE_WRAP_MODE_CLAMP_TO_EDGE);
    if (t1) {
        cogl_pipeline_set_layer_texture (pipe, 1, t1);
        cogl_pipeline_set_layer_filters (pipe, 1, COGL_PIPELINE_FILTER_LINEAR, COGL_PIPELINE_FILTER_LINEAR);
        cogl_pipeline_set_layer_wrap_mode (pipe, 1, COGL_PIPELINE_WRAP_MODE_CLAMP_TO_EDGE);
    }
    if (t2) {
        cogl_pipeline_set_layer_texture (pipe, 2, t2);
        cogl_pipeline_set_layer_filters (pipe, 2, COGL_PIPELINE_FILTER_LINEAR, COGL_PIPELINE_FILTER_LINEAR);
        cogl_pipeline_set_layer_wrap_mode (pipe, 2, COGL_PIPELINE_WRAP_MODE_CLAMP_TO_EDGE);
    }
    if (disable_blend)
        cogl_pipeline_set_blend (pipe, "RGBA = ADD(SRC_COLOR, 0)", NULL);
    cogl_pipeline_add_snippet (pipe, xde_shared_snippet (sid));
    return pipe;
}

static inline CoglPipeline *
xde_make_pipe (CoglContext *ctx, CoglTexture *t0, CoglTexture *t1, XdeShaderId sid, gboolean disable_blend)
{
    return xde_make_pipe3 (ctx, t0, t1, NULL, sid, disable_blend);
}

/**
 * Computes the exact physical pixel rectangle of an actor's local box (0..bw, 0..bh)
 * inside the currently painting CoglFramebuffer using its live ModelView * Projection matrix.
 */
static inline gboolean
xde_compute_blit_geometry (CoglFramebuffer *source_fb,
                           float            bw,
                           float            bh,
                           XdeBlitGeometry *out)
{
    if (!source_fb || bw <= 0.5f || bh <= 0.5f)
        return FALSE;

    graphene_matrix_t mv, proj, mvp;
    cogl_framebuffer_get_modelview_matrix (source_fb, &mv);
    cogl_framebuffer_get_projection_matrix (source_fb, &proj);
    graphene_matrix_multiply (&mv, &proj, &mvp);

    float m[16];
    graphene_matrix_to_float (&mvp, m);

    float vp_x = cogl_framebuffer_get_viewport_x (source_fb);
    float vp_y = cogl_framebuffer_get_viewport_y (source_fb);
    float vp_w = cogl_framebuffer_get_viewport_width (source_fb);
    float vp_h = cogl_framebuffer_get_viewport_height (source_fb);

    const float corners[4][2] = { { 0.0f, 0.0f }, { bw, 0.0f }, { 0.0f, bh }, { bw, bh } };
    float min_x = 1e9f, min_y = 1e9f, max_x = -1e9f, max_y = -1e9f;

    for (int i = 0; i < 4; i++) {
        float x = corners[i][0];
        float y = corners[i][1];
        float w = x * m[3] + y * m[7] + m[15];
        if (!isfinite (w) || fabsf (w) < 1e-6f)
            return FALSE;
        float px = vp_x + ((x * m[0] + y * m[4] + m[12]) / w + 1.0f) * vp_w * 0.5f;
        float py = vp_y + (1.0f - (x * m[1] + y * m[5] + m[13]) / w) * vp_h * 0.5f;
        if (!isfinite (px) || !isfinite (py))
            return FALSE;
        if (px < min_x) min_x = px;
        if (px > max_x) max_x = px;
        if (py < min_y) min_y = py;
        if (py > max_y) max_y = py;
    }

    const float eps = 1.0f / 1024.0f;
    int raw_x = (int) floorf (min_x + eps);
    int raw_y = (int) floorf (min_y + eps);
    int phys_w = MAX (1, (int) ceilf (max_x - eps) - raw_x);
    int phys_h = MAX (1, (int) ceilf (max_y - eps) - raw_y);

    int fb_w = cogl_framebuffer_get_width (source_fb);
    int fb_h = cogl_framebuffer_get_height (source_fb);
    int src_x = CLAMP (raw_x, 0, fb_w);
    int src_y = CLAMP (raw_y, 0, fb_h);
    int dst_x = src_x - raw_x;
    int dst_y = src_y - raw_y;
    int copy_w = MAX (0, MIN (phys_w - dst_x, fb_w - src_x));
    int copy_h = MAX (0, MIN (phys_h - dst_y, fb_h - src_y));

    if (copy_w <= 0 || copy_h <= 0)
        return FALSE;

    out->raw_x = raw_x;
    out->raw_y = raw_y;
    out->src_x = src_x;
    out->src_y = src_y;
    out->dst_x = dst_x;
    out->dst_y = dst_y;
    out->copy_w = copy_w;
    out->copy_h = copy_h;
    out->phys_w = phys_w;
    out->phys_h = phys_h;
    return TRUE;
}

/**
 * Expands the actor's blit rectangle by `pad_px` on all 4 sides (clamped strictly
 * inside `[0, fb_w] x [0, fb_h]` so zero black borders ever enter Kawase blur or
 * outer-lip refraction) and returns the exact sub-rect UV mapping for the actor.
 */
static inline gboolean
xde_compute_blit_geometry_padded (CoglFramebuffer *source_fb,
                                  float            bw,
                                  float            bh,
                                  int              pad_px,
                                  XdeBlitGeometry *out,
                                  float           *out_sub_ox,
                                  float           *out_sub_oy,
                                  float           *out_sub_sx,
                                  float           *out_sub_sy,
                                  int             *out_pad_x,
                                  int             *out_pad_y)
{
    XdeBlitGeometry orig;
    if (!xde_compute_blit_geometry (source_fb, bw, bh, &orig))
        return FALSE;

    if (pad_px <= 0) {
        *out = orig;
        if (out_sub_ox) *out_sub_ox = 0.0f;
        if (out_sub_oy) *out_sub_oy = 0.0f;
        if (out_sub_sx) *out_sub_sx = 1.0f;
        if (out_sub_sy) *out_sub_sy = 1.0f;
        if (out_pad_x) *out_pad_x = 0;
        if (out_pad_y) *out_pad_y = 0;
        return TRUE;
    }

    int fb_w = cogl_framebuffer_get_width (source_fb);
    int fb_h = cogl_framebuffer_get_height (source_fb);
    int ext_x0 = CLAMP (orig.raw_x - pad_px, 0, fb_w);
    int ext_y0 = CLAMP (orig.raw_y - pad_px, 0, fb_h);
    int ext_x1 = CLAMP (orig.raw_x + orig.phys_w + pad_px, 0, fb_w);
    int ext_y1 = CLAMP (orig.raw_y + orig.phys_h + pad_px, 0, fb_h);
    int cap_w = ext_x1 - ext_x0;
    int cap_h = ext_y1 - ext_y0;
    if (cap_w <= 0 || cap_h <= 0)
        return FALSE;

    out->raw_x = ext_x0;
    out->raw_y = ext_y0;
    out->src_x = ext_x0;
    out->src_y = ext_y0;
    out->dst_x = 0;
    out->dst_y = 0;
    out->copy_w = cap_w;
    out->copy_h = cap_h;
    out->phys_w = cap_w;
    out->phys_h = cap_h;

    if (out_sub_ox) *out_sub_ox = (float) (orig.raw_x - ext_x0) / (float) cap_w;
    if (out_sub_oy) *out_sub_oy = (float) (orig.raw_y - ext_y0) / (float) cap_h;
    if (out_sub_sx) *out_sub_sx = (float) orig.phys_w / (float) cap_w;
    if (out_sub_sy) *out_sub_sy = (float) orig.phys_h / (float) cap_h;
    if (out_pad_x) *out_pad_x = orig.raw_x - ext_x0;
    if (out_pad_y) *out_pad_y = orig.raw_y - ext_y0;
    return TRUE;
}

static inline int
xde_compute_wide_passes (int phys_w, int phys_h, int blur_passes)
{
    int min_dim = MIN (phys_w, phys_h);
    int target = min_dim >= 96 ? 4 : (min_dim >= 32 ? 3 : 2);
    return CLAMP (MAX (blur_passes, target), 0, XDE_KAWASE_MAX_PASSES);
}

static inline gboolean
xde_pyramid_ensure (XdeKawasePyramid *pyr,
                    CoglContext      *ctx,
                    int               phys_w,
                    int               phys_h,
                    int               passes)
{
    passes = CLAMP (passes, 0, XDE_KAWASE_MAX_PASSES);
    int wide_passes = xde_compute_wide_passes (phys_w, phys_h, passes);
    int want_w = xde_fbo_aligned_capacity (phys_w, pyr->cap_w);
    int want_h = xde_fbo_aligned_capacity (phys_h, pyr->cap_h);

    if (pyr->ctx != ctx || want_w != pyr->cap_w || want_h != pyr->cap_h || !pyr->down[0].texture) {
        xde_pyramid_release (pyr);
        pyr->ctx = ctx;
        pyr->cap_w = want_w;
        pyr->cap_h = want_h;
        if (!xde_fbo_alloc (ctx, &pyr->down[0], want_w, want_h))
            return FALSE;
    }

    for (int lvl = 1; lvl <= wide_passes; lvl++) {
        int lw = xde_kawase_level_size (want_w, lvl);
        int lh = xde_kawase_level_size (want_h, lvl);
        if (!pyr->down[lvl].texture) {
            if (!xde_fbo_alloc (ctx, &pyr->down[lvl], lw, lh))
                return FALSE;
            pyr->down_pipe[lvl] = xde_make_pipe (ctx, pyr->down[lvl - 1].texture, NULL,
                                                 XDE_SHADER_KAWASE_DOWN, TRUE);
        }
        if (lvl < passes && !pyr->up[lvl].texture) {
            if (!xde_fbo_alloc (ctx, &pyr->up[lvl], lw, lh))
                return FALSE;
            pyr->up_pipe[lvl] = xde_make_pipe (ctx, pyr->down[lvl + 1].texture, pyr->down[lvl].texture,
                                               XDE_SHADER_KAWASE_UP, TRUE);
        }
    }

    for (int lvl = 0; lvl <= wide_passes; lvl++) {
        int uw = xde_kawase_level_size (phys_w, lvl);
        int uh = xde_kawase_level_size (phys_h, lvl);
        pyr->down[lvl].used_w = MIN (uw, pyr->down[lvl].width);
        pyr->down[lvl].used_h = MIN (uh, pyr->down[lvl].height);
        cogl_framebuffer_set_viewport (COGL_FRAMEBUFFER (pyr->down[lvl].framebuffer),
                                       0, 0, pyr->down[lvl].used_w, pyr->down[lvl].used_h);
        if (lvl >= 1 && lvl < passes && pyr->up[lvl].framebuffer) {
            pyr->up[lvl].used_w = MIN (uw, pyr->up[lvl].width);
            pyr->up[lvl].used_h = MIN (uh, pyr->up[lvl].height);
            cogl_framebuffer_set_viewport (COGL_FRAMEBUFFER (pyr->up[lvl].framebuffer),
                                           0, 0, pyr->up[lvl].used_w, pyr->up[lvl].used_h);
        }
    }

    return TRUE;
}

/**
 * Hardware VRAM-to-VRAM backdrop capture via `cogl_framebuffer_blit` (respecting Mutter's
 * partial redraw clip when cached capture geometry matches) + pure offscreen Kawase blur.
 * Never adds intermediate ClutterLayerNodes to the main screen paint tree!
 */
static inline gboolean
xde_pyramid_capture_and_blur (XdeKawasePyramid      *pyr,
                              CoglFramebuffer       *source_fb,
                              ClutterPaintContext   *paint_context,
                              const XdeBlitGeometry *geom,
                              int                    passes,
                              float                  blend)
{
    passes = CLAMP (passes, 0, XDE_KAWASE_MAX_PASSES);
    int wide_passes = xde_compute_wide_passes (geom->phys_w, geom->phys_h, passes);

    ClutterStageView *view = clutter_paint_context_get_stage_view (paint_context);
    int fb_w = cogl_framebuffer_get_width (source_fb);
    int fb_h = cogl_framebuffer_get_height (source_fb);
    float vscale = view ? clutter_stage_view_get_scale (view) : 1.0f;
    if (vscale <= 0.0f) vscale = 1.0f;

    /* Strict cache identity: framebuffer, stage view, viewport size, scale, transform & sample rect */
    gboolean same_surface = pyr->have_capture &&
                            pyr->last_source_fb == source_fb &&
                            pyr->last_stage_view == view &&
                            pyr->last_fb_w == fb_w &&
                            pyr->last_fb_h == fb_h &&
                            fabsf (pyr->last_view_scale - vscale) < 1e-3f &&
                            pyr->last_raw_x == geom->raw_x &&
                            pyr->last_raw_y == geom->raw_y &&
                            pyr->last_phys_w == geom->phys_w &&
                            pyr->last_phys_h == geom->phys_h &&
                            pyr->last_src_x == geom->src_x &&
                            pyr->last_src_y == geom->src_y &&
                            pyr->last_copy_w == geom->copy_w &&
                            pyr->last_copy_h == geom->copy_h;

    const MtkRegion *clip = clutter_paint_context_get_redraw_clip (paint_context);
    gboolean partial_ok = FALSE;

    if (same_surface && clip && view && clutter_stage_view_get_framebuffer (view) == source_fb) {
        MtkRectangle vlayout;
        clutter_stage_view_get_layout (view, &vlayout);
        int n = mtk_region_num_rectangles (clip);
        int blits = 0;
        gboolean all_ok = TRUE;
        for (int i = 0; i < n; i++) {
            MtkRectangle r = mtk_region_get_rectangle (clip, i);
            int rx0 = (int) floorf ((float) (r.x - vlayout.x) * vscale);
            int ry0 = (int) floorf ((float) (r.y - vlayout.y) * vscale);
            int rx1 = (int) ceilf ((float) (r.x + r.width - vlayout.x) * vscale);
            int ry1 = (int) ceilf ((float) (r.y + r.height - vlayout.y) * vscale);

            int ix0 = MAX (rx0, geom->src_x);
            int iy0 = MAX (ry0, geom->src_y);
            int ix1 = MIN (rx1, geom->src_x + geom->copy_w);
            int iy1 = MIN (ry1, geom->src_y + geom->copy_h);
            int bw_i = ix1 - ix0;
            int bh_i = iy1 - iy0;
            if (bw_i > 0 && bh_i > 0) {
                int dx_i = geom->dst_x + (ix0 - geom->src_x);
                int dy_i = geom->dst_y + (iy0 - geom->src_y);
                if (dx_i < 0 || dy_i < 0 ||
                    dx_i + bw_i > pyr->down[0].width ||
                    dy_i + bh_i > pyr->down[0].height ||
                    ix0 < 0 || iy0 < 0 ||
                    ix0 + bw_i > fb_w || iy0 + bh_i > fb_h) {
                    all_ok = FALSE;
                    break;
                }
                GError *err = NULL;
                gboolean ok = cogl_framebuffer_blit (source_fb,
                                                     COGL_FRAMEBUFFER (pyr->down[0].framebuffer),
                                                     ix0, iy0, dx_i, dy_i, bw_i, bh_i,
                                                     &err);
                g_clear_error (&err);
                if (!ok) {
                    all_ok = FALSE;
                    break;
                }
                blits++;
            }
        }
        /* Valid partial update ONLY if all intersecting blits succeeded (or clip was strictly outside) */
        /* No intersection means that the backing pixels are unchanged. Never
         * copy the composited overlay back into the refraction source. */
        if (all_ok && n > 0 && blits == 0 &&
            pyr->active_passes == passes &&
            pyr->active_wide_passes == wide_passes &&
            fabsf (pyr->active_blend - blend) <= 1e-4f)
            return TRUE;
        if (all_ok && blits > 0)
            partial_ok = TRUE;
        else if (!all_ok)
            same_surface = FALSE;
    }

    if (!same_surface || !partial_ok) {
        if (!same_surface ||
            geom->dst_x > 0 || geom->dst_y > 0 ||
            geom->copy_w < geom->phys_w || geom->copy_h < geom->phys_h) {
            cogl_framebuffer_clear4f (COGL_FRAMEBUFFER (pyr->down[0].framebuffer),
                                      COGL_BUFFER_BIT_COLOR, 0.0f, 0.0f, 0.0f, 0.0f);
        }
        if (geom->dst_x < 0 || geom->dst_y < 0 ||
            geom->dst_x + geom->copy_w > pyr->down[0].width ||
            geom->dst_y + geom->copy_h > pyr->down[0].height) {
            xde_pyramid_invalidate (pyr);
            return FALSE;
        }
        GError *err = NULL;
        if (!cogl_framebuffer_blit (source_fb,
                                    COGL_FRAMEBUFFER (pyr->down[0].framebuffer),
                                    geom->src_x, geom->src_y,
                                    geom->dst_x, geom->dst_y,
                                    geom->copy_w, geom->copy_h,
                                    &err)) {
            g_clear_error (&err);
            xde_pyramid_invalidate (pyr);
            return FALSE;
        }
    }

    pyr->have_capture = TRUE;
    pyr->last_source_fb = source_fb;
    pyr->last_stage_view = view;
    pyr->last_fb_w = fb_w;
    pyr->last_fb_h = fb_h;
    pyr->last_view_scale = vscale;
    pyr->last_raw_x = geom->raw_x;
    pyr->last_raw_y = geom->raw_y;
    pyr->last_phys_w = geom->phys_w;
    pyr->last_phys_h = geom->phys_h;
    pyr->last_src_x = geom->src_x;
    pyr->last_src_y = geom->src_y;
    pyr->last_copy_w = geom->copy_w;
    pyr->last_copy_h = geom->copy_h;

    if (pyr->active_passes != passes || pyr->active_wide_passes != wide_passes || fabsf (pyr->active_blend - blend) > 1e-4f) {
        for (int lvl = passes - 1; lvl >= 1; lvl--) {
            XdeFboTarget *src = (lvl == passes - 1) ? &pyr->down[lvl + 1] : &pyr->up[lvl + 1];
            cogl_pipeline_set_layer_texture (pyr->up_pipe[lvl], 0, src->texture);
            cogl_pipeline_set_layer_texture (pyr->up_pipe[lvl], 1, pyr->down[lvl].texture);
        }
        pyr->active_passes = passes;
        pyr->active_wide_passes = wide_passes;
        pyr->active_blend = blend;
    }

    /* Pure offscreen Kawase downsample pyramid (extended to wide_passes for ambient color bleed) */
    for (int lvl = 1; lvl <= wide_passes; lvl++) {
        XdeFboTarget *src = &pyr->down[lvl - 1];
        XdeFboTarget *dst = &pyr->down[lvl];
        CoglPipeline *p = pyr->down_pipe[lvl];
        float rw = (float) src->used_w / (float) MAX (1, src->width);
        float rh = (float) src->used_h / (float) MAX (1, src->height);
        float hpx = 0.5f / (float) MAX (1, src->width);
        float hpy = 0.5f / (float) MAX (1, src->height);
        xde_set_u1f (p, "halfpixel_x", hpx);
        xde_set_u1f (p, "halfpixel_y", hpy);
        xde_set_u1f (p, "region_w", rw);
        xde_set_u1f (p, "region_h", rh);
        xde_set_u1f (p, "clamp_min_x", hpx);
        xde_set_u1f (p, "clamp_min_y", hpy);
        xde_set_u1f (p, "clamp_max_x", MAX (hpx, rw - hpx));
        xde_set_u1f (p, "clamp_max_y", MAX (hpy, rh - hpy));

        CoglFramebuffer *dfb = COGL_FRAMEBUFFER (dst->framebuffer);
        cogl_framebuffer_orthographic (dfb, 0.0f, 0.0f, (float) dst->used_w, (float) dst->used_h, -1.0f, 1.0f);
        cogl_framebuffer_draw_textured_rectangle (dfb, p,
                                                  0.0f, 0.0f, (float) dst->used_w, (float) dst->used_h,
                                                  0.0f, 0.0f, 1.0f, 1.0f);
    }

    /* Pure offscreen Kawase upsample pyramid */
    for (int lvl = passes - 1; lvl >= 1; lvl--) {
        XdeFboTarget *src = (lvl == passes - 1) ? &pyr->down[lvl + 1] : &pyr->up[lvl + 1];
        XdeFboTarget *orig = &pyr->down[lvl];
        XdeFboTarget *dst = &pyr->up[lvl];
        CoglPipeline *p = pyr->up_pipe[lvl];
        float sw = (float) src->used_w / (float) MAX (1, src->width);
        float sh = (float) src->used_h / (float) MAX (1, src->height);
        float shpx = 0.5f / (float) MAX (1, src->width);
        float shpy = 0.5f / (float) MAX (1, src->height);
        float ow = (float) orig->used_w / (float) MAX (1, orig->width);
        float oh = (float) orig->used_h / (float) MAX (1, orig->height);
        float ohpx = 0.5f / (float) MAX (1, orig->width);
        float ohpy = 0.5f / (float) MAX (1, orig->height);

        xde_set_u1f (p, "halfpixel_x", shpx);
        xde_set_u1f (p, "halfpixel_y", shpy);
        xde_set_u1f (p, "level_blend", (lvl == passes - 1) ? blend : 1.0f);
        xde_set_u1f (p, "src_w", sw);
        xde_set_u1f (p, "src_h", sh);
        xde_set_u1f (p, "src_min_x", shpx);
        xde_set_u1f (p, "src_min_y", shpy);
        xde_set_u1f (p, "src_max_x", MAX (shpx, sw - shpx));
        xde_set_u1f (p, "src_max_y", MAX (shpy, sh - shpy));
        xde_set_u1f (p, "orig_w", ow);
        xde_set_u1f (p, "orig_h", oh);
        xde_set_u1f (p, "orig_min_x", ohpx);
        xde_set_u1f (p, "orig_min_y", ohpy);
        xde_set_u1f (p, "orig_max_x", MAX (ohpx, ow - ohpx));
        xde_set_u1f (p, "orig_max_y", MAX (ohpy, oh - ohpy));

        CoglFramebuffer *dfb = COGL_FRAMEBUFFER (dst->framebuffer);
        cogl_framebuffer_orthographic (dfb, 0.0f, 0.0f, (float) dst->used_w, (float) dst->used_h, -1.0f, 1.0f);
        cogl_framebuffer_draw_textured_rectangle (dfb, p,
                                                  0.0f, 0.0f, (float) dst->used_w, (float) dst->used_h,
                                                  0.0f, 0.0f, 1.0f, 1.0f);
    }

    return TRUE;
}

static inline XdeFboTarget *
xde_pyramid_blurred_target (XdeKawasePyramid *pyr)
{
    if (pyr->active_passes >= 2 && pyr->up[1].texture)
        return &pyr->up[1];
    if (pyr->active_passes == 1 && pyr->down[1].texture)
        return &pyr->down[1];
    return &pyr->down[0];
}

static inline XdeFboTarget *
xde_pyramid_wide_target (XdeKawasePyramid *pyr)
{
    int wp = CLAMP (pyr->active_wide_passes, 0, XDE_KAWASE_MAX_PASSES);
    while (wp > 0 && !pyr->down[wp].texture)
        wp--;
    return &pyr->down[wp];
}
