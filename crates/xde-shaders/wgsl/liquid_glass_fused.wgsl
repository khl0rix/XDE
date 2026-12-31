// XDE Liquid Glass v7 — Unified Curved-Bevel + Carved-Center Optical Glass Compositor (WGSL).
//
// Optical architecture:
//   - 3-sampler Dual-Kawase backdrop pipeline: `blur_tex` (layer 0), `sharp_tex` (layer 1),
//     `wide_tex` (layer 2, deep Kawase level for wide-area ambient chroma bleed).
//   - Unified steep power-law curved-bevel refraction (`reach`, `bevel_power`, `outer_lip`)
//     across all rounded cards/capsules/menus/sliders, plus carved-center + rolled-lip lens
//     optics on circular crystal buttons and Dock.
//   - 7-tap continuous spectral prism dispersion (`exp(t * dispersion)`) along refracting edges
//     with exact zero color cast in flat interiors (1-tap fast path).
//   - Rec.709 optical vibrancy + wide ambient hue bleed + luminance-adaptive readability tint.
//   - Backdrop-hue-tinted directional + diagonal corner specular rims with exponential inner
//     bevel glow and background-luma-adaptive sub-pixel edge definition.
//   - Single-pass exterior analytic `erfc` Gaussian drop shadow (zero interior bleed, zero FBO).

struct GlassParams {
    // Actor & clip geometry
    width: f32,
    height: f32,
    clip_left: f32,
    clip_top: f32,
    clip_width: f32,
    clip_height: f32,
    scale_factor: f32,
    corner_radius: f32,

    // Corner masks & tri-texture sampling regions
    corners_top: f32,
    corners_bottom: f32,
    region_w: f32,
    region_h: f32,
    sharp_region_w: f32,
    sharp_region_h: f32,
    wide_region_w: f32,
    wide_region_h: f32,
    sub_off_x: f32,
    sub_off_y: f32,
    sub_scale_x: f32,
    sub_scale_y: f32,
    blur_mix: f32,
    active_glow: f32,
    inactive_tint: f32,
    dock_lens: f32,

    // Optical color, vibrancy & readability
    saturation_mul: f32,
    contrast: f32,
    contrast_center: f32,
    brightness_shift: f32,
    frost_shoulder: f32,
    grain_amount: f32,
    adaptive_frost: f32,
    carve_depth: f32,

    // Optical refraction & spectral dispersion
    strength: f32,
    refraction_style: f32,
    edge_size: f32,
    rim_width: f32,
    reach: f32,
    falloff: f32,
    rgb_fringing: f32,
    backdrop_zoom: f32,
    ior: f32,
    caustic_strength: f32,
    bevel_power: f32,
    outer_lip: f32,

    // Wide ambient bleed, specular lighting, adaptive tint & analytic drop shadow
    wide_bleed: f32,
    wide_dark_glow: f32,
    rim_ease: f32,
    rim_glow_len: f32,
    tint_max: f32,
    shadow_alpha: f32,
    shadow_blur: f32,
    shadow_y: f32,
    gloss: f32,
    specular_strength: f32,
    fresnel_angle: f32,
    fresnel_width: f32,
    fresnel_two_sided: f32,
    edge_shadow: f32,
    edge_glow: f32,
    shadow: f32,
    tint: f32,
    tint_r: f32,
    tint_g: f32,
    tint_b: f32,
    tint_a: f32,
    opacity_factor: f32,

    // Reserved pointer uniform slots & Magic Lamp / surround feather
    pointer_x: f32,
    pointer_y: f32,
    pointer_active: f32,
    pad_a: f32,
    feather: f32,
    lamp_k: f32,
    lamp_j: f32,
    target_x: f32,
    target_y: f32,
    target_width: f32,
};

@group(0) @binding(0) var blur_tex: texture_2d<f32>;
@group(0) @binding(1) var blur_samp: sampler;
@group(0) @binding(2) var sharp_tex: texture_2d<f32>;
@group(0) @binding(3) var sharp_samp: sampler;
@group(0) @binding(4) var wide_tex: texture_2d<f32>;
@group(0) @binding(5) var wide_samp: sampler;
@group(0) @binding(6) var<uniform> u: GlassParams;

const SQUIRCLE_N: f32 = 3.09;
const INV_SQRT2: f32 = 0.70710678;

fn luma709(rgb: vec3<f32>) -> f32 {
    return dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
}

fn ign_dither(px: vec2<f32>) -> f32 {
    return fract(52.9829189 * fract(dot(floor(px), vec2<f32>(0.06711056, 0.00583715)))) - 0.5;
}

fn erfc_approx(x: f32) -> f32 {
    let x2 = x * x;
    let t = exp(-x2 * (1.27324 + 0.147 * x2) / (1.0 + 0.147 * x2));
    return 1.0 - sign(x) * sqrt(max(1.0 - t, 0.0));
}

fn to_backdrop_uv(local_actor_uv: vec2<f32>) -> vec2<f32> {
    let sx = select(u.sub_scale_x, 1.0, u.sub_scale_x <= 0.0001);
    let sy = select(u.sub_scale_y, 1.0, u.sub_scale_y <= 0.0001);
    return vec2<f32>(u.sub_off_x, u.sub_off_y) + local_actor_uv * vec2<f32>(sx, sy);
}

// Clamp inside the captured texture using exact 1-physical-pixel safety margin in capture space.
fn clamp_uv_region(uv: vec2<f32>, reg_w: f32, reg_h: f32) -> vec2<f32> {
    let sx = select(u.sub_scale_x, 1.0, u.sub_scale_x <= 0.0001);
    let sy = select(u.sub_scale_y, 1.0, u.sub_scale_y <= 0.0001);
    let pad = vec2<f32>(
        min(0.08, 0.75 * sx / max(u.width, 1.0)),
        min(0.08, 0.75 * sy / max(u.height, 1.0)),
    );
    let c = clamp(uv, pad, vec2<f32>(1.0) - pad);
    return c * vec2<f32>(reg_w, reg_h);
}

fn unpremul(s: vec4<f32>) -> vec4<f32> {
    let rgb = select(vec3<f32>(0.0), s.rgb / max(s.a, 0.0001), s.a > 0.0001);
    return vec4<f32>(rgb, s.a);
}

fn sample_glass_backdrop_mix(actor_uv: vec2<f32>, eff_blur: f32) -> vec4<f32> {
    let buv = to_backdrop_uv(actor_uv);
    let bm = clamp(eff_blur, 0.0, 1.0);
    if (bm >= 0.995) {
        return unpremul(textureSample(blur_tex, blur_samp, clamp_uv_region(buv, u.region_w, u.region_h)));
    }
    let sharp = unpremul(textureSample(sharp_tex, sharp_samp, clamp_uv_region(buv, u.sharp_region_w, u.sharp_region_h)));
    if (bm <= 0.005) {
        return sharp;
    }
    let blurred = unpremul(textureSample(blur_tex, blur_samp, clamp_uv_region(buv, u.region_w, u.region_h)));
    return mix(sharp, blurred, bm);
}

fn sample_wide_backdrop(actor_uv: vec2<f32>) -> vec4<f32> {
    let buv = to_backdrop_uv(actor_uv);
    return unpremul(textureSample(wide_tex, wide_samp, clamp_uv_region(buv, u.wide_region_w, u.wide_region_h)));
}

fn backdrop_sample_uv(sample_uv: vec2<f32>, disp_px: vec2<f32>) -> vec2<f32> {
    let displaced = sample_uv + disp_px / vec2<f32>(max(u.width, 1.0), max(u.height, 1.0));
    let zoom = select(max(u.backdrop_zoom, 0.01), 1.0, u.dock_lens > 0.5);
    return vec2<f32>(0.5) + (displaced - vec2<f32>(0.5)) / zoom;
}

fn glass_squircle_n(half_size: vec2<f32>, radius: f32) -> f32 {
    if (u.clip_width >= 0.0 && u.clip_height >= 0.0) {
        return SQUIRCLE_N;
    }
    let min_half = max(min(half_size.x, half_size.y), 1.0);
    if (radius >= min_half * 0.90) {
        return 2.0;
    }
    return SQUIRCLE_N;
}

fn glass_effective_radius(half_size: vec2<f32>, radius: f32, n: f32) -> f32 {
    let min_half = max(min(half_size.x, half_size.y), 1.0);
    let r_nom = clamp(radius, 0.0, min_half);
    if (n <= 2.05) {
        return r_nom;
    }
    // Apple continuous corner curve (p=3.09) matches nominal circular radius R at 45 deg
    // when semi-axis is 1.44 * R; taper smoothly to 1.0x near full capsules/circles.
    let ratio = r_nom / min_half;
    let span_mul = mix(1.44, 1.0, smoothstep(0.68, 0.90, ratio));
    return min(r_nom * span_mul, min_half);
}

fn sd_squircle(px: vec2<f32>, half_size: vec2<f32>, radius: f32) -> f32 {
    let p = px - half_size;
    let n = glass_squircle_n(half_size, radius);
    let r = glass_effective_radius(half_size, radius, n);
    let q = abs(p) - half_size + vec2<f32>(r);
    let m = max(q, vec2<f32>(0.0));

    if (n <= 2.05) {
        return length(m) + min(max(q.x, q.y), 0.0) - r;
    }
    if (m.x > 0.0 && m.y > 0.0) {
        let p_norm = pow(pow(m.x, n) + pow(m.y, n), 1.0 / n);
        let gx = pow(m.x / p_norm, n - 1.0);
        let gy = pow(m.y / p_norm, n - 1.0);
        let grad_len = length(vec2<f32>(gx, gy));
        let denom = mix(1.0, grad_len, smoothstep(0.0, 0.45, p_norm / max(r, 1.0e-4)));
        return (p_norm - r) / max(denom, 0.1);
    }
    return (m.x + m.y) + min(max(q.x, q.y), 0.0) - r;
}

struct EdgeInfo {
    signed_dist: f32,
    distance: f32,
    alpha: f32,
    dir: vec2<f32>,
};

fn estimate_analytic_edge(px: vec2<f32>, half_size: vec2<f32>, radius: f32) -> EdgeInfo {
    let p = px - half_size;
    let n = glass_squircle_n(half_size, radius);
    let r = glass_effective_radius(half_size, radius, n);
    let core = max(half_size - vec2<f32>(r), vec2<f32>(0.0));
    let signed_dist = sd_squircle(px, half_size, radius);

    var dir = vec2<f32>(0.0, -1.0);
    let nearest_core = clamp(p, -core, core);
    let normal_delta = p - nearest_core;
    let normal_len = length(normal_delta);

    if (normal_len > 0.001) {
        let ad = abs(normal_delta);
        if (n > 2.05 && ad.x > 0.001 && ad.y > 0.001) {
            let grad = sign(normal_delta) * vec2<f32>(pow(ad.x, n - 1.0), pow(ad.y, n - 1.0));
            let grad_len = length(grad);
            dir = select(normal_delta / normal_len, grad / grad_len, grad_len > 0.0001);
        } else {
            dir = normal_delta / normal_len;
        }
    } else {
        let d_l = px.x;
        let d_r = half_size.x * 2.0 - px.x;
        let d_t = px.y;
        let d_b = half_size.y * 2.0 - px.y;
        let dm = min(min(d_l, d_r), min(d_t, d_b));
        let dx = select(select(0.0, 1.0, d_r <= d_l && d_r == dm), -1.0, d_l < d_r && d_l == dm);
        let dy = select(select(0.0, 1.0, d_b <= d_t && d_b == dm), -1.0, d_t < d_b && d_t == dm);
        dir = vec2<f32>(dx, dy);
    }

    // Smooth analytical antialiasing (~1.15 physical px, zero stairstepping across 1x/1.5x/2x/3x).
    let aa = 1.15;
    let alpha = 1.0 - smoothstep(-aa * 0.5, aa * 0.5, signed_dist);

    var info: EdgeInfo;
    info.signed_dist = signed_dist;
    info.distance = max(0.0, -signed_dist);
    info.alpha = alpha;
    info.dir = dir;
    return info;
}

// Yadokari strictly-exterior 1-physical-px hairline (dist > 0, composited strictly in `1 - cov`).
// Never paints inside the glass contour so interior specular highlights remain 100% pure & anti-aliased.
fn eval_exterior_hair(
    signed_dist: f32,
    dir: vec2<f32>,
    glass_px: vec2<f32>,
    half_size: vec2<f32>,
    round_r: f32,
    scale: f32,
    behind: f32,
    is_even: f32,
    outline: f32,
) -> f32 {
    if (outline <= 0.001) {
        return 0.0;
    }
    let line_w = max(1.0, 0.5 * scale);
    let band = clamp(signed_dist + 0.5, 0.0, 1.0) * clamp(line_w + 0.5 - signed_dist, 0.0, 1.0);
    if (band <= 0.0001) {
        return 0.0;
    }
    let p_y = abs(glass_px.y - half_size.y);
    let straight = half_size.y - 0.78 * round_r;
    let side_pos = select(1.0, clamp(p_y / straight, 0.0, 1.0), straight > 1.0);
    // Dome/lens surfaces (even=0): zero dark ring on bright 12:00/6:00 specular arcs,
    // delicate adaptive framing on unlit 3:00/9:00 flanks (0.56x on bright white, 1.23x on dark).
    let sides = (1.23 - 0.67 * behind) * pow(abs(dir.x), 1.4) * mix(1.0, 0.45, side_pos);
    // Frosted panels (even=1): uniform 360-deg precision 1px exterior framing, softened on white.
    let even_w = mix(1.0, 0.52, smoothstep(0.45, 0.92, behind));
    return clamp(outline * mix(sides, even_w, is_even) * (0.5 * scale / line_w) * band, 0.0, 0.72);
}

// Smooth C1-continuous outward normal matching rounded-box geometry even when bevel > corner radius.
fn smooth_bevel_normal(px: vec2<f32>, half_size: vec2<f32>, round_r: f32, bezel_w: f32, edge_dir: vec2<f32>) -> vec2<f32> {
    let min_half = max(min(half_size.x, half_size.y), 1.0);
    if (round_r >= bezel_w * 1.02) {
        return edge_dir;
    }
    let r_eff = min(max(round_r, bezel_w * 1.02), min_half * 0.98);
    let core = max(half_size - vec2<f32>(r_eff), vec2<f32>(0.0));
    let p = px - half_size;
    let delta = p - clamp(p, -core, core);
    let len = length(delta);
    if (len > 0.001) {
        return delta / len;
    }
    return edge_dir;
}

// 7-tap continuous spectral prism dispersion with exponential wavelength spacing.
// Exact zero color shift on uniform colors and 1-tap fast path in flat interiors.
fn sample_spectral_7tap(
    sample_uv: vec2<f32>,
    disp_px: vec2<f32>,
    dispersion: f32,
    base_blur: f32,
    scale: f32,
) -> vec4<f32> {
    let disp_len = length(disp_px);
    if (dispersion <= 0.001 || disp_len < 0.75 * scale) {
        let base = sample_glass_backdrop_mix(backdrop_sample_uv(sample_uv, disp_px), base_blur);
        if (base.a < 0.01) {
            return sample_glass_backdrop_mix(sample_uv, base_blur);
        }
        return base;
    }

    // Subtle blur coupling with chromatic spread turns sharp 1px high-contrast edges
    // into a continuous silky spectrum instead of discrete stepped RGB ghosts.
    let spread_px = disp_len * dispersion;
    let prism_blur = clamp(base_blur + smoothstep(1.2 * scale, 9.0 * scale, spread_px) * 0.24, 0.0, 1.0);

    var sum_rgb = vec3<f32>(0.0);
    var sum_w = vec3<f32>(0.0);
    var alpha_acc: f32 = 0.0;
    var alpha_w: f32 = 0.0;

    for (var i: i32 = 0; i < 7; i = i + 1) {
        let t = -1.5 + 0.5 * f32(i);
        let w = max(vec3<f32>(0.0), vec3<f32>(1.0) - abs(vec3<f32>(t) - vec3<f32>(-0.95, 0.0, 0.95)) / 1.25);
        let off = disp_px * exp(t * dispersion);
        let s = sample_glass_backdrop_mix(backdrop_sample_uv(sample_uv, off), prism_blur);
        sum_rgb += s.rgb * w;
        sum_w += w;
        alpha_acc += s.a * w.g;
        alpha_w += w.g;
    }

    let rgb = sum_rgb / max(sum_w, vec3<f32>(0.0001));
    let a = alpha_acc / max(alpha_w, 0.0001);
    if (a < 0.01) {
        return sample_glass_backdrop_mix(sample_uv, base_blur);
    }
    return vec4<f32>(rgb, a);
}

// Clean Rec.709 optical color pipeline: adjacent wide-area chroma bleed (zero self-boost on
// uniform colors), soft-clamped optical vibrance, and smooth luminance-adaptive glass tint.
fn apply_optical_color(
    rgb_in: vec3<f32>,
    actor_uv: vec2<f32>,
    actor_px: vec2<f32>,
    local_uv: vec2<f32>,
) -> vec3<f32> {
    var col = clamp(rgb_in, vec3<f32>(0.0), vec3<f32>(1.0));

    // Wide-area ambient chroma bleed: only bleed *differences* between surrounding wide chroma
    // and local chroma (`wide_hue - local_hue`), so uniform solid wallpapers NEVER shift neon,
    // while nearby bright/colored accents (album art, blue highlights) glow softly into dark glass.
    if (u.wide_bleed > 0.001 || u.wide_dark_glow > 0.001) {
        let wide_s = sample_wide_backdrop(actor_uv);
        let wide_luma = luma709(wide_s.rgb);
        let local_luma = luma709(col);
        let wide_hue = wide_s.rgb - vec3<f32>(wide_luma);
        let local_hue = col - vec3<f32>(local_luma);
        let bleed_diff = wide_hue - local_hue;
        if (u.wide_bleed > 0.001) {
            col = clamp(col + bleed_diff * u.wide_bleed, vec3<f32>(0.0), vec3<f32>(1.0));
        }
        if (u.wide_dark_glow > 0.001) {
            // Only illuminate genuine dark glass (`luma < 0.16`) from brighter colorful surroundings
            let dark_w = pow(max(1.0 - local_luma, 0.0), 6.0) * smoothstep(0.06, 0.35, wide_luma);
            col = clamp(col + wide_hue * (u.wide_dark_glow * dark_w), vec3<f32>(0.0), vec3<f32>(1.0));
        }
    }

    // Chroma-safe optical vibrance: boosts muted/midtone backdrop colors without clipping primaries
    let lum_pre = luma709(col);
    let max_c = max(col.r, max(col.g, col.b));
    let min_c = min(col.r, min(col.g, col.b));
    let chroma = max_c - min_c;
    let eff_sat = 1.0 + (u.saturation_mul - 1.0) * (0.28 + 0.72 * clamp(1.0 - chroma * 1.35, 0.0, 1.0));
    col = clamp(mix(vec3<f32>(lum_pre), col, eff_sat), vec3<f32>(0.0), vec3<f32>(1.0));
    col = clamp(
        (col - vec3<f32>(u.contrast_center)) * u.contrast
            + vec3<f32>(u.contrast_center + u.brightness_shift),
        vec3<f32>(0.0),
        vec3<f32>(1.0),
    );

    // Gentle highlight shoulder on frosted menus only
    if (u.frost_shoulder > 0.001) {
        let lum_s = luma709(col);
        let excess = max(lum_s - 0.62, 0.0);
        let compressed = excess / (1.0 + 1.8 * excess);
        let delta = u.frost_shoulder * (compressed - excess);
        col = clamp(col + vec3<f32>(delta), vec3<f32>(0.0), vec3<f32>(1.0));
    }

    // Smooth luminance-adaptive readability tint (sleek crystal glass on dark, luminous silver-smoke on white)
    let lum_adapt = luma709(col);
    let against = smoothstep(0.30, 0.90, lum_adapt) * clamp(u.adaptive_frost, 0.0, 1.0);
    let eff_tint = mix(u.tint, max(u.tint, u.tint_max), against);
    col = mix(col, vec3<f32>(u.tint_r, u.tint_g, u.tint_b), clamp(eff_tint * u.tint_a, 0.0, 1.0));

    if (u.shadow > 0.001) {
        col *= 1.0 - smoothstep(0.25, 1.0, local_uv.y) * u.shadow * 0.14;
    }

    if (u.grain_amount > 0.0005) {
        col = clamp(col + vec3<f32>(ign_dither(actor_px) * u.grain_amount), vec3<f32>(0.0), vec3<f32>(1.0));
    }

    if (u.active_glow > 0.001) {
        let g = clamp(u.active_glow, 0.0, 1.0);
        col = mix(col, vec3<f32>(0.95, 0.97, 1.0), g * 0.78);
    }

    return col;
}

fn eval_exterior_shadow(glass_px: vec2<f32>, half_size: vec2<f32>, round_r: f32, scale: f32) -> f32 {
    if (u.shadow_alpha <= 0.001) {
        return 0.0;
    }
    let sh_blur = max(u.shadow_blur, 1.0);
    let ds = sd_squircle(glass_px - vec2<f32>(0.0, u.shadow_y), half_size, round_r);
    let sh_main = u.shadow_alpha * 0.5 * erfc_approx(ds * (INV_SQRT2 / sh_blur));
    // Physical-pixel-anchored whisper contact micro-shadow (no thick outer black collar)
    let px_unit = mix(1.0, scale, 0.25);
    let ds_contact = sd_squircle(glass_px - vec2<f32>(0.0, 0.75 * px_unit), half_size, round_r);
    let sh_contact = clamp(u.shadow_alpha * 0.92, 0.0, 0.30) * 0.5 * erfc_approx(ds_contact * (INV_SQRT2 / max(1.15 * px_unit, 0.75)));
    return clamp(1.0 - (1.0 - sh_main) * (1.0 - sh_contact), 0.0, 0.85);
}

// Forward map from source window to stage for Magic Lamp minimize projection.
fn lamp_position(uv: vec2<f32>) -> vec2<f32> {
    let k = u.lamp_k;
    let j = u.lamp_j;
    let height = max(1.0 + (u.target_y - 1.0) * k, 1.0 / max(u.clip_height, 1.0));
    let v = uv.y * (1.0 - j);
    let neck = j + k * v;
    let target_x = u.target_x + uv.x * u.target_width;
    let bend = sin(6.2831853 * (1.0 - j - v) + 3.14159265) * k / 7.0;
    return vec2<f32>(mix(uv.x, target_x, neck - bend), height * (j + v));
}

@fragment
fn fs_main(@location(0) actor_uv: vec2<f32>) -> @location(0) vec4<f32> {
    // Keep legacy uniform slots live for C ABI & Naga reflection parity
    let _abi_keep = (
        u.pointer_x + u.pointer_y + u.pointer_active + u.pad_a
        + u.refraction_style + u.rim_width + u.falloff
        + u.fresnel_angle + u.fresnel_width + u.fresnel_two_sided
        + u.edge_glow + u.ior
    ) * 0.0;

    let actor_size = vec2<f32>(max(u.width, 1.0), max(u.height, 1.0));
    let actor_px = actor_uv * actor_size;
    if (u.feather > 0.0) {
        let extent = actor_size * 0.5;
        let pad = u.feather;
        let q = abs(actor_px - extent) - max(extent - vec2<f32>(pad * 1.08), vec2<f32>(0.0));
        let d = length(max(q, vec2<f32>(0.0))) + min(max(q.x, q.y), 0.0);
        let weight = 1.0 - smoothstep(pad * 0.12, pad * 1.075, d);
        let sample = sample_glass_backdrop_mix(actor_uv, 1.0);
        let top_fade = smoothstep(pad * 0.94, pad * 1.075, actor_px.y);
        let alpha = sample.a * weight * top_fade * 0.985;
        return vec4<f32>(sample.rgb * alpha, alpha);
    }

    let use_clip = u.clip_width >= 0.0 && u.clip_height >= 0.0;
    let b_origin = select(vec2<f32>(0.0), vec2<f32>(u.clip_left, u.clip_top), use_clip);
    let b_size = select(actor_size, vec2<f32>(u.clip_width, u.clip_height), use_clip);

    let glass_size = max(b_size, vec2<f32>(1.0));
    let glass_px = actor_px - b_origin;
    let half_size = glass_size * 0.5;
    let local_uv = glass_px / glass_size;

    let shortest_side = min(glass_size.x, glass_size.y);
    let longest_side = max(glass_size.x, glass_size.y);
    let r_clamped = clamp(u.corner_radius, 0.0, shortest_side * 0.5);
    var round_r = r_clamped;
    if ((glass_px.y < glass_size.y * 0.5 && u.corners_top < 0.5)
        || (glass_px.y >= glass_size.y * 0.5 && u.corners_bottom < 0.5)) {
        round_r = 0.0;
    }

    let scale = max(u.scale_factor, 1.0);
    let edge = estimate_analytic_edge(glass_px, half_size, round_r);

    let rounded_shell = !use_clip && (u.corners_top >= 0.5 || u.corners_bottom >= 0.5);
    let allow_shadow = rounded_shell && u.shadow_alpha > 0.001;
    let is_frosted_panel = 1.0 - smoothstep(0.22, 0.36, u.carve_depth);
    let is_even = select(is_frosted_panel, 0.0, u.dock_lens > 0.5);
    let hair_outline = select(u.edge_shadow, max(u.edge_shadow, 0.34), u.dock_lens > 0.5);
    let line_w = max(1.0, 0.5 * scale);

    // Strictly exterior zone (cov <= 0.001): composite exterior 1-physical-px hairline + Gaussian drop shadow
    // (0 extra backdrop reads outside the tiny 1.5px hair band!).
    if (edge.alpha <= 0.001) {
        var hair: f32 = 0.0;
        if (rounded_shell && hair_outline > 0.001 && edge.signed_dist < line_w + 0.6) {
            let bg_s = sample_glass_backdrop_mix(actor_uv, 0.0);
            let behind_ext = luma709(bg_s.rgb);
            hair = eval_exterior_hair(
                edge.signed_dist, edge.dir, glass_px, half_size, round_r,
                scale, behind_ext, is_even, hair_outline,
            );
        }
        let sh = select(0.0, eval_exterior_shadow(glass_px, half_size, round_r, scale), allow_shadow);
        let outside = 1.0 - (1.0 - hair) * (1.0 - sh);
        let out_a = outside * u.opacity_factor;
        if (out_a > 0.0005) {
            return vec4<f32>(0.0, 0.0, 0.0, out_a);
        }
        return vec4<f32>(0.0);
    }

    let dist_from_side = edge.distance;
    let edge_opacity = edge.alpha;
    let dir = edge.dir;
    let eff_blur = clamp(u.blur_mix, 0.0, 1.0);

    if (use_clip && u.inactive_tint >= 0.0) {
        let matte = vec3<f32>(u.inactive_tint);
        return vec4<f32>(matte * edge_opacity, edge_opacity);
    }

    // Flat window glass or cornerless backdrop strips: undistorted crisp optical surface
    let flat_surface = use_clip || (u.corners_top < 0.5 && u.corners_bottom < 0.5);
    if (flat_surface) {
        var stage_uv = actor_uv;
        if (use_clip && u.target_width > 0.0) {
            stage_uv = (b_origin + lamp_position(local_uv) * glass_size) / actor_size;
        }
        let src = sample_glass_backdrop_mix(stage_uv, 0.0);
        let flat = sample_glass_backdrop_mix(backdrop_sample_uv(stage_uv, vec2<f32>(0.0)), eff_blur);
        let rgb = apply_optical_color(flat.rgb, stage_uv, actor_px, local_uv);
        let final_a = edge_opacity * mix(src.a, flat.a, u.opacity_factor);
        var out_rgb = mix(src.rgb, rgb, u.opacity_factor);
        out_rgb = clamp(out_rgb + vec3<f32>(ign_dither(actor_px) * (1.2 / 255.0) + _abi_keep), vec3<f32>(0.0), vec3<f32>(1.0));
        return vec4<f32>(out_rgb * final_a, final_a);
    }

    // Classify optical archetype:
    //  - `round_button`: circular crystal toggle buttons (e.g. 64x64 CC circles)
    //  - `dock_lens`: Dock floating stadium crystal lens
    //  - Default: unified curved-bevel rounded cards / capsules / sliders / menus / IME
    let round_button = u.dock_lens < 0.5
        && longest_side <= shortest_side * 1.16
        && r_clamped >= 0.44 * shortest_side
        && u.strength > 0.001;
    let carved_lens = (round_button || u.dock_lens > 0.5) && u.strength > 0.001;

    let bevel_band = clamp(u.edge_size, 4.0 * scale, shortest_side * 0.47);
    let bevel_pow = clamp(u.bevel_power, 1.5, 4.0);
    let rim_glow_extent = max(bevel_band, u.rim_glow_len * scale * 5.0) + 2.5 * scale;

    // Fast path for flat interiors of larger cards/menus/sliders (1 texture tap, zero rim overhead)
    if (!carved_lens && dist_from_side >= rim_glow_extent) {
        let src = sample_glass_backdrop_mix(actor_uv, 0.0);
        let flat = sample_glass_backdrop_mix(backdrop_sample_uv(actor_uv, vec2<f32>(0.0)), eff_blur);
        let rgb = apply_optical_color(flat.rgb, actor_uv, actor_px, local_uv);
        let final_a = edge_opacity * mix(src.a, flat.a, u.opacity_factor);
        var out_rgb = mix(src.rgb, rgb, u.opacity_factor);
        out_rgb = clamp(out_rgb + vec3<f32>(ign_dither(actor_px) * (1.2 / 255.0) + _abi_keep), vec3<f32>(0.0), vec3<f32>(1.0));
        return vec4<f32>(out_rgb * final_a, final_a);
    }

    var disp_px = vec2<f32>(0.0);
    var grazing: f32 = 0.0;
    var bevel_dir = dir;

    if (round_button) {
        // Circular crystal lens: carved concave center smoothly transitioning into steep
        // curved-edge inward refraction + subtle outer rolled lip (Curved edge + Carved center).
        let p_rel = glass_px - half_size;
        let r_cap = max(shortest_side * 0.5, 1.0);
        let radial = clamp(length(p_rel) / r_cap, 0.0, 1.0);
        let r2 = radial * radial;
        let rad_dir = select(dir, p_rel / max(length(p_rel), 0.001), length(p_rel) > 0.001);
        bevel_dir = rad_dir;

        // Carved center gently diverges interior rays (0 at center and 0 at perimeter)
        let carve_mag = clamp(u.carve_depth, 0.0, 0.85) * radial * (1.0 - r2) * (r_cap * 0.15) * u.strength;

        // Curved bevel smoothly bends background around the circular rim without hard pinching
        let t_edge = clamp(1.0 - dist_from_side / max(bevel_band, 1.0), 0.0, 1.0);
        let reach_max = min(u.reach, r_cap * 0.86);
        let reach_px = reach_max * pow(t_edge, bevel_pow) * u.strength;

        // Narrow rolled outer lip catches outside perimeter color seamlessly
        let lip_px = u.outer_lip * scale * (1.0 - smoothstep(0.0, 2.8 * scale, dist_from_side)) * u.strength;

        disp_px = rad_dir * (carve_mag + lip_px - reach_px);
        grazing = pow(t_edge, 1.65);
    } else if (u.dock_lens > 0.5 && u.strength > 0.001) {
        // Dock stadium crystal lens: subtle carved interior + bold curved top/bottom & end-cap bevel
        let p_rel = glass_px - half_size;
        let r_cap = max(min(half_size.x, half_size.y), 1.0);
        let straight_x = max(half_size.x - r_cap, 0.0);
        let k_s = r_cap * 0.36;
        let ex_x = abs(p_rel.x) - straight_x;
        let mag_x = 0.5 * (ex_x + sqrt(ex_x * ex_x + k_s * k_s));
        let zero_x = 0.5 * (-straight_x + sqrt(straight_x * straight_x + k_s * k_s));
        let u_cap = sign(p_rel.x) * clamp((mag_x - zero_x) / max(r_cap - zero_x, 1.0), 0.0, 1.0);
        let v_cap = clamp(p_rel.y / r_cap, -1.0, 1.0);
        let lens_vec = vec2<f32>(u_cap, v_cap);
        let radial = clamp(length(lens_vec), 0.0, 1.0);
        let r2 = radial * radial;
        let lens_dir = select(dir, lens_vec / max(radial, 0.001), radial > 0.001);
        bevel_dir = smooth_bevel_normal(glass_px, half_size, round_r, bevel_band, dir);

        // Gentle vertical/radial carved-center sculpting across the Dock pill
        let carve_disp = lens_dir * (clamp(u.carve_depth, 0.0, 0.85) * radial * (1.0 - r2) * (r_cap * 0.16) * u.strength);

        // Steep curved bevel along top, bottom, and rounded end caps
        let t_edge = clamp(1.0 - dist_from_side / max(bevel_band, 1.0), 0.0, 1.0);
        let reach_max = min(u.reach, r_cap * 1.08);
        let reach_px = reach_max * pow(t_edge, bevel_pow) * u.strength;
        let lip_px = u.outer_lip * scale * (1.0 - smoothstep(0.0, 2.6 * scale, dist_from_side)) * u.strength;

        disp_px = carve_disp + bevel_dir * (lip_px - reach_px);
        grazing = pow(t_edge, 1.70);
    } else if (u.strength > 0.001) {
        // Unified curved-bevel dome refraction for capsules, media cards, sliders, menus, popovers, IME
        bevel_dir = smooth_bevel_normal(glass_px, half_size, round_r, bevel_band, dir);
        let t_edge = clamp(1.0 - dist_from_side / max(bevel_band, 1.0), 0.0, 1.0);
        let reach_max = min(u.reach, shortest_side * 0.48);
        let reach_px = reach_max * pow(t_edge, bevel_pow) * u.strength;
        let lip_px = u.outer_lip * scale * (1.0 - smoothstep(0.0, 2.5 * scale, dist_from_side)) * u.strength;
        disp_px = bevel_dir * (lip_px - reach_px);
        grazing = pow(t_edge, 1.80);
    }

    // Soft-knee displacement safety clamp so narrow surfaces never fold across their opposite rim
    let disp_len = length(disp_px);
    let max_disp = shortest_side * 0.52;
    if (disp_len > max_disp * 0.80) {
        let knee = max_disp * 0.80;
        let ex = disp_len - knee;
        let clamped_len = knee + ex / (1.0 + ex / max(max_disp - knee, 0.001));
        disp_px *= clamped_len / max(disp_len, 0.001);
    }

    // Authentic macOS 27 optical pipeline: always refract the smoothly blurred backdrop (`eff_blur`)
    // rather than mixing raw unblurred `sharp_tex` back over `blur_tex` inside the bevel (which
    // creates double-exposure sharp text ghosts and stepped chromatic bands along high-contrast edges).
    let local_blur = eff_blur;

    // 7-tap continuous spectral dispersion along refracting edges (purely on blurred backdrop)
    let dispersion = clamp(u.rgb_fringing, 0.0, 0.25) * (0.25 + 0.75 * smoothstep(0.04, 0.65, grazing));
    let source_color = sample_glass_backdrop_mix(actor_uv, 0.0);
    let bg_color = sample_spectral_7tap(actor_uv, disp_px, dispersion, local_blur, scale);

    var out_rgb = apply_optical_color(bg_color.rgb, actor_uv, actor_px, local_uv);

    // Rolled crystal wall shading & internal caustic arc on curved lenses
    let d_log = dist_from_side / scale;
    let face = luma709(out_rgb);
    let behind = luma709(source_color.rgb);

    if (carved_lens && u.caustic_strength > 0.001) {
        // Broad luminous lower-dome caustic belly matching real macOS 27 3D water-droplet glass
        let c_off = select(0.065, 0.14, round_button);
        let c_wid = select(0.042, 0.088, round_button);
        let c_band = (dist_from_side - c_off * shortest_side) / max(scale, c_wid * shortest_side);
        let c_light = exp(-c_band * c_band) * smoothstep(-0.20, 1.0, bevel_dir.y);
        let c_gain = u.caustic_strength * c_light * (0.24 + 0.76 * face);
        out_rgb += (vec3<f32>(1.0) - out_rgb) * c_gain;
    }

    if (round_button) {
        // Smooth 3D convex bevel valley right inside the bright outer rim (matches macOS 27 194->156->44->72->37 profile)
        let depth_n = d_log / 4.2;
        let ring_trough = depth_n * exp(1.0 - depth_n);
        let side_w = 0.45 + 0.55 * abs(dir.x);
        out_rgb *= 1.0 - ring_trough * 0.13 * side_w;
    } else if (u.dock_lens > 0.5) {
        // Subtle rolled sidewall attenuation at Dock ends
        let side = smoothstep(0.08, 0.94, abs(dir.x));
        let wall = d_log / 2.25;
        let trough = wall * wall * exp(2.0 - 2.0 * wall);
        out_rgb *= 1.0 - (0.10 * side * trough);
    }

    // Yadokari + macOS 27 spatially-separated interior specular rim:
    //  - Pure luminous `inLine` (d_log in [0..1pt]) starting cleanly right at the outermost glass pixel `d=0`
    //    with ZERO interior dark band (eliminating dark pixel ringing & 2D sticker outline!), seamlessly
    //    handing off to exponential inner bevel `glow` (`0.152 * exp(-d / rim_glow_len)`).
    //  - 50% refracted backdrop-hue tinting (`mix(1.0, hue, 0.50)`) + Yadokari `sidePos` flank fade.
    //  - Strictly-exterior 1-physical-px `hair` lives ONLY in `(1 - cov)` outside the contour below.
    if (u.specular_strength > 0.001) {
        let ny2 = dir.y * dir.y;
        let nx2 = dir.x * dir.x;
        let p_y = abs(glass_px.y - half_size.y);
        let straight = half_size.y - 0.78 * round_r;
        let side_pos = select(1.0, clamp(p_y / straight, 0.0, 1.0), straight > 1.0);

        let diag_tl = pow(max(dot(dir, vec2<f32>(-0.7071, -0.7071)), 0.0), 4.4);
        let diag_br = pow(max(dot(dir, vec2<f32>(0.7071, 0.7071)), 0.0), 4.8) * 0.86;
        let diag_peak = max(diag_tl, diag_br);

        var facing: f32 = 0.0;
        var lobe: f32 = 0.0;
        if (round_button) {
            // Circular crystal dome: bright 10:30 TL & 4:30 BR specular arcs + overhead/bottom lobes,
            // gracefully fading to ~0.07 along 3:00/9:00 flanks (where exterior `hair` softly frames the edge).
            let arc_tl = pow(max(dot(dir, vec2<f32>(-0.55, -0.835)), 0.0), 3.6);
            let arc_br = pow(max(dot(dir, vec2<f32>(0.55, 0.835)), 0.0), 4.0) * 0.78;
            let vert = pow(abs(dir.y), 2.4) * 0.44;
            let peak = max(vert, max(arc_tl * 0.96, arc_br));
            facing = clamp(0.07 + peak, 0.0, 1.06);
            lobe = clamp(max(vert, max(arc_tl, arc_br)), 0.0, 1.0);
        } else if (u.dock_lens > 0.5) {
            let ambient = 0.14 * mix(1.0, pow(side_pos, 1.5), nx2);
            facing = clamp(ambient + 0.34 * ny2 + 0.42 * smoothstep(0.92, 1.0, abs(dir.y)) + diag_peak * 0.42, 0.0, 1.05);
            lobe = clamp(max(ny2 * 0.82, diag_peak), 0.0, 1.0);
        } else {
            // Capsules/cards (is_even=0): Yadokari `sidePos` fade lets straight flanks breathe softly while
            // corners and top/bottom gleam. Frosted menus/popovers/NC (is_even=1): refined 360-deg precision rim.
            let ambient = 0.20 * mix(1.0, pow(side_pos, 1.5), nx2);
            let dome_face = ambient + 0.28 * ny2 + 0.36 * smoothstep(0.94, 1.0, abs(dir.y)) + diag_peak * 0.46;
            let even_face = 0.34 + 0.38 * ny2 + diag_peak * 0.44;
            facing = clamp(mix(dome_face, even_face, is_even), 0.0, 1.04);
            lobe = clamp(max(ny2 * mix(0.65, 0.45, is_even), diag_peak), 0.0, 1.0);
        }

        let in_line = 1.0 - smoothstep(0.85, 1.15, d_log);
        let ease_line = max(0.28, 1.0 - u.rim_ease * face);
        let line_val = mix(0.40, 0.104, clamp(d_log, 0.0, 1.0)) * in_line * ease_line;
        let glow_len = max(u.rim_glow_len, 0.6);
        let glow_val = 0.152 * exp(-d_log / glow_len) * (1.0 - in_line) * max(0.18, 1.0 - 0.70 * face);

        let wall_roll = exp(-d_log / max(2.2, 0.16 * (shortest_side / scale)))
            * (1.0 - smoothstep(0.25 * rim_glow_extent, rim_glow_extent, dist_from_side));
        let soft_light = mix(0.004, 0.024, smoothstep(-0.8, 0.9, -bevel_dir.y)) * wall_roll;

        let rim_hue = clamp(out_rgb / max(face, 0.02), vec3<f32>(0.0), vec3<f32>(1.85));
        let rim_light = mix(vec3<f32>(1.0), rim_hue, 0.50);
        let rim_gain = (0.76 + 0.30 * u.gloss) * u.specular_strength;
        out_rgb = clamp(
            out_rgb + rim_light * (line_val * facing * rim_gain + (glow_val * lobe + soft_light) * u.specular_strength),
            vec3<f32>(0.0),
            vec3<f32>(1.0),
        );

        // Yadokari subtle directional rim catchlight along top-left key light axis
        let dir_hit = dot(dir, vec2<f32>(-0.7071, -0.7071)) * in_line;
        if (dir_hit > 0.0) {
            let key_amt = select(0.16, 0.24, round_button) * u.specular_strength * ease_line * dir_hit;
            out_rgb = mix(out_rgb, vec3<f32>(1.0), clamp(key_amt, 0.0, 0.32));
        }
    }

    out_rgb = mix(source_color.rgb, clamp(out_rgb, vec3<f32>(0.0), vec3<f32>(1.0)), u.opacity_factor);
    out_rgb = clamp(out_rgb + vec3<f32>(ign_dither(actor_px) * (1.2 / 255.0) + _abi_keep), vec3<f32>(0.0), vec3<f32>(1.0));

    let final_opacity = edge_opacity * mix(source_color.a, bg_color.a, u.opacity_factor);
    if (rounded_shell && final_opacity < 0.999) {
        let hair = eval_exterior_hair(
            edge.signed_dist, edge.dir, glass_px, half_size, round_r,
            scale, behind, is_even, hair_outline,
        );
        let sh = select(0.0, eval_exterior_shadow(glass_px, half_size, round_r, scale), allow_shadow);
        let outside = 1.0 - (1.0 - hair) * (1.0 - sh);
        let ext_a = (1.0 - final_opacity) * outside * u.opacity_factor;
        return vec4<f32>(out_rgb * final_opacity, final_opacity + ext_a);
    }
    return vec4<f32>(out_rgb * final_opacity, final_opacity);
}
