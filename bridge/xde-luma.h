#pragma once

#include <glib.h>

G_BEGIN_DECLS

gboolean xde_luma_sample_wallpaper (const char *path_or_uri,
                                    float       strip_fraction,
                                    gboolean    prev_light,
                                    float      *out_luma);

const char *xde_get_shader_decls (int shader_id);
const char *xde_get_shader_body (int shader_id);

G_END_DECLS
