#include "xde-luma.h"
#include "xde-rust-ffi.h"

/**
 * xde_luma_sample_wallpaper:
 * @path_or_uri: File path or `file://` URI to wallpaper image
 * @strip_fraction: Fraction of top height to analyze (e.g. 0.03)
 * @prev_light: Previous light-background state for hysteresis
 * @out_luma: (out) (optional): Resulting mean BT.709 luminance in [0, 1] or -1 on error
 *
 * Returns: %TRUE if top strip should use dark ink (light background).
 */
gboolean
xde_luma_sample_wallpaper (const char *path_or_uri,
                           float       strip_fraction,
                           gboolean    prev_light,
                           float      *out_luma)
{
    XdeLumaResult r = xde_luma_sample_file (path_or_uri, strip_fraction, prev_light ? 1 : 0);
    if (out_luma)
        *out_luma = r.mean_luma;
    return r.is_light_bg != 0;
}

/**
 * xde_get_shader_decls:
 * @shader_id: Shader enum id (0..4)
 *
 * Returns: (transfer none): Naga-generated Cogl GLSL declarations.
 */
const char *
xde_get_shader_decls (int shader_id)
{
    return xde_shader_get_decls ((XdeShaderId) CLAMP (shader_id, 0, 4));
}

/**
 * xde_get_shader_body:
 * @shader_id: Shader enum id (0..4)
 *
 * Returns: (transfer none): Naga-generated Cogl GLSL fragment body.
 */
const char *
xde_get_shader_body (int shader_id)
{
    return xde_shader_get_body ((XdeShaderId) CLAMP (shader_id, 0, 4));
}
