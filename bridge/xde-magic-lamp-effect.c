#include "xde-magic-lamp-effect.h"
#include "xde-rust-ffi.h"

struct _XdeMagicLampEffect {
    ClutterDeformEffect parent_instance;
    XdeMagicLampState state;
    gboolean configured;
};

G_DEFINE_FINAL_TYPE (XdeMagicLampEffect, xde_magic_lamp_effect, CLUTTER_TYPE_DEFORM_EFFECT)

static void
xde_magic_lamp_effect_deform_vertex (ClutterDeformEffect  *effect,
                                     gfloat                width,
                                     gfloat                height,
                                     ClutterTextureVertex *vertex)
{
    XdeMagicLampEffect *self = XDE_MAGIC_LAMP_EFFECT (effect);
    if (!self->configured)
        return;

    /* Render into the full travel surface. Map its texture coordinates back
     * to the source frame, keeping all mesh rows inside the paint volume. */
    const XdeMagicLampState *s = &self->state;
    if (s->mon_w <= 0 || s->mon_h <= 0) return;
    const float u = vertex->tx, v = vertex->ty;
    XdeVertex2D out = xde_magic_lamp_deform (s, s->win_w, s->win_h, u, v);
    vertex->tx = (s->win_x + u * s->win_w) / s->mon_w;
    vertex->ty = (s->win_y + v * s->win_h) / s->mon_h;
    vertex->x = (s->win_x + out.x) * width / s->mon_w;
    vertex->y = (s->win_y + out.y) * height / s->mon_h;
}

static void
xde_magic_lamp_effect_set_actor (ClutterActorMeta *meta,
                                 ClutterActor     *actor)
{
    CLUTTER_ACTOR_META_CLASS (xde_magic_lamp_effect_parent_class)->set_actor (meta, actor);
    if (actor != NULL)
        clutter_deform_effect_set_n_tiles (CLUTTER_DEFORM_EFFECT (meta), 24, 72);
}

static void
xde_magic_lamp_effect_class_init (XdeMagicLampEffectClass *klass)
{
    CLUTTER_ACTOR_META_CLASS (klass)->set_actor = xde_magic_lamp_effect_set_actor;
    CLUTTER_DEFORM_EFFECT_CLASS (klass)->deform_vertex = xde_magic_lamp_effect_deform_vertex;
}

static void
xde_magic_lamp_effect_init (XdeMagicLampEffect *self)
{
    self->state.side = XDE_DOCK_SIDE_BOTTOM;
    self->configured = FALSE;
}

/**
 * xde_magic_lamp_effect_new:
 *
 * Returns: (transfer none): A new #XdeMagicLampEffect.
 */
XdeMagicLampEffect *
xde_magic_lamp_effect_new (void)
{
    return g_object_new (XDE_TYPE_MAGIC_LAMP_EFFECT, NULL);
}

void
xde_magic_lamp_effect_configure (XdeMagicLampEffect *self,
                                 int side, gboolean sine_mode,
                                 float win_x, float win_y, float win_w, float win_h,
                                 float icon_x, float icon_y, float icon_w, float icon_h,
                                 float mon_w, float mon_h)
{
    g_return_if_fail (XDE_IS_MAGIC_LAMP_EFFECT (self));
    self->state.side = (XdeDockSide) CLAMP (side, 0, 3);
    self->state.sine_mode = sine_mode ? 1 : 0;
    self->state.win_x = win_x;
    self->state.win_y = win_y;
    self->state.win_w = win_w;
    self->state.win_h = win_h;
    self->state.icon_x = icon_x;
    self->state.icon_y = icon_y;
    self->state.icon_w = icon_w;
    self->state.icon_h = icon_h;
    self->state.mon_w = mon_w;
    self->state.mon_h = mon_h;
    self->configured = TRUE;
    if (clutter_actor_meta_get_actor (CLUTTER_ACTOR_META (self)) != NULL)
        clutter_deform_effect_invalidate (CLUTTER_DEFORM_EFFECT (self));
}

void
xde_magic_lamp_effect_set_progress (XdeMagicLampEffect *self, float k, float j)
{
    g_return_if_fail (XDE_IS_MAGIC_LAMP_EFFECT (self));
    self->state.k = k;
    self->state.j = j;
    if (clutter_actor_meta_get_actor (CLUTTER_ACTOR_META (self)) != NULL)
        clutter_deform_effect_invalidate (CLUTTER_DEFORM_EFFECT (self));
}
