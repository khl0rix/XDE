// XDE Liquid Glass v7 — Seamless Spotlight Metaball Shader (WGSL).
//
// Upgraded to v7 optical parity:
//   - 3-sampler pipeline (`blur_tex`, `sharp_tex`, `wide_tex`) with padded capture UV mapping
//   - Steep curved-bevel refraction (`bevel_power` + `outer_lip`) across pill, bubbles & liquid necks
//   - 7-tap continuous spectral prism dispersion (`exp(t * dispersion)`)
//   - Wide-area ambient color bleed + Rec.709 vibrancy + luminance-adaptive readability tint
//   - Backdrop-hue-tinted directional + diagonal specular rims & live metaball `erfc` Gaussian shadow

struct SpotlightParams {
    width: f32,
    height: f32,
    scale_factor: f32,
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

    // Main search pill rect (in physical px)
    pill_cx: f32,
    pill_cy: f32,
    pill_hw: f32,
    pill_hh: f32,

    // 4 detaching circular glass bubbles (cx, radius; cy = pill_cy)
    bubble_a_x: f32,
    bubble_a_r: f32,
    bubble_b_x: f32,
    bubble_b_r: f32,
    bubble_c_x: f32,
    bubble_c_r: f32,
    bubble_d_x: f32,
    bubble_d_r: f32,

    metaball_k: f32,
    active_idx: f32,
    strength: f32,
    carve_depth: f32,

    ior: f32,
    rgb_fringing: f32,
    caustic_strength: f32,
    specular_strength: f32,

    edge_shadow: f32,
    opacity_factor: f32,
    pointer_x: f32,
    pointer_active: f32,

    // v7 optical & shadow uniforms
    saturation_mul: f32,
    bevel_power: f32,
    outer_lip: f32,
    wide_bleed: f32,
    wide_dark_glow: f32,
    rim_ease: f32,
    rim_glow_len: f32,
    tint: f32,
    tint_max: f32,
    shadow_alpha: f32,
    shadow_blur: f32,
    shadow_y: f32,
};

@group(0) @binding(0) var blur_tex: texture_2d<f32>;
@group(0) @binding(1) var blur_samp: sampler;
@group(0) @binding(2) var sharp_tex: texture_2d<f32>;
@group(0) @binding(3) var sharp_samp: sampler;
@group(0) @binding(4) var wide_tex: texture_2d<f32>;
@group(0) @binding(5) var wide_samp: sampler;
@group(0) @binding(6) var<uniform> u: SpotlightParams;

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

fn sd_pill(p: vec2<f32>, c: vec2<f32>, half_sz: vec2<f32>) -> f32 {
    let r = min(half_sz.x, half_sz.y);
    let q = abs(p - c) - (half_sz - vec2<f32>(r));
    return length(max(q, vec2<f32>(0.0))) + min(max(q.x, q.y), 0.0) - r;
}

fn sd_circle(p: vec2<f32>, c: vec2<f32>, r: f32) -> f32 {
    if (r <= 0.5) {
        return 10000.0;
    }
    return length(p - c) - r;
}

fn smin(a: f32, b: f32, k: f32) -> f32 {
    if (k <= 0.01) {
        return min(a, b);
    }
    let h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
    return mix(b, a, h) - k * h * (1.0 - h);
}

fn scene_sdf(p: vec2<f32>) -> f32 {
    let d_pill = sd_pill(p, vec2<f32>(u.pill_cx, u.pill_cy), vec2<f32>(u.pill_hw, u.pill_hh));
    let k = max(u.metaball_k, 0.0);
    var d = d_pill;
    d = smin(d, sd_circle(p, vec2<f32>(u.bubble_a_x, u.pill_cy), u.bubble_a_r), k);
    d = smin(d, sd_circle(p, vec2<f32>(u.bubble_b_x, u.pill_cy), u.bubble_b_r), k * 0.92);
    d = smin(d, sd_circle(p, vec2<f32>(u.bubble_c_x, u.pill_cy), u.bubble_c_r), k * 0.85);
    d = smin(d, sd_circle(p, vec2<f32>(u.bubble_d_x, u.pill_cy), u.bubble_d_r), k * 0.78);
    return d;
}

fn to_backdrop_uv(local_uv: vec2<f32>) -> vec2<f32> {
    let sx = select(u.sub_scale_x, 1.0, u.sub_scale_x <= 0.0001);
    let sy = select(u.sub_scale_y, 1.0, u.sub_scale_y <= 0.0001);
    return vec2<f32>(u.sub_off_x, u.sub_off_y) + local_uv * vec2<f32>(sx, sy);
}

fn clamp_uv_region(uv: vec2<f32>, reg_w: f32, reg_h: f32) -> vec2<f32> {
    let sx = select(u.sub_scale_x, 1.0, u.sub_scale_x <= 0.0001);
    let sy = select(u.sub_scale_y, 1.0, u.sub_scale_y <= 0.0001);
    let pad = vec2<f32>(
        min(0.08, 0.75 * sx / max(u.width, 1.0)),
        min(0.08, 0.75 * sy / max(u.height, 1.0)),
    );
    return clamp(uv, pad, vec2<f32>(1.0) - pad) * vec2<f32>(reg_w, reg_h);
}

fn unpremul(s: vec4<f32>) -> vec4<f32> {
    let rgb = select(vec3<f32>(0.0), s.rgb / max(s.a, 0.0001), s.a > 0.0001);
    return vec4<f32>(rgb, s.a);
}

fn sample_backdrop(uv: vec2<f32>, bm: f32) -> vec4<f32> {
    let buv = to_backdrop_uv(uv);
    let m = clamp(bm, 0.0, 1.0);
    if (m >= 0.995) {
        return unpremul(textureSample(blur_tex, blur_samp, clamp_uv_region(buv, u.region_w, u.region_h)));
    }
    let sharp = unpremul(textureSample(sharp_tex, sharp_samp, clamp_uv_region(buv, u.sharp_region_w, u.sharp_region_h)));
    if (m <= 0.005) {
        return sharp;
    }
    let blurred = unpremul(textureSample(blur_tex, blur_samp, clamp_uv_region(buv, u.region_w, u.region_h)));
    return mix(sharp, blurred, m);
}

fn sample_wide(uv: vec2<f32>) -> vec4<f32> {
    let buv = to_backdrop_uv(uv);
    return unpremul(textureSample(wide_tex, wide_samp, clamp_uv_region(buv, u.wide_region_w, u.wide_region_h)));
}

fn sample_spectral_7tap(uv: vec2<f32>, disp_uv: vec2<f32>, disp_len_px: f32, dispersion: f32, base_blur: f32, scale: f32) -> vec3<f32> {
    if (dispersion <= 0.001 || disp_len_px < 0.75 * scale) {
        return sample_backdrop(uv + disp_uv, base_blur).rgb;
    }
    let spread_px = disp_len_px * dispersion;
    let prism_blur = clamp(base_blur + smoothstep(1.2 * scale, 9.0 * scale, spread_px) * 0.24, 0.0, 1.0);
    var sum_rgb = vec3<f32>(0.0);
    var sum_w = vec3<f32>(0.0);
    for (var i: i32 = 0; i < 7; i = i + 1) {
        let t = -1.5 + 0.5 * f32(i);
        let w = max(vec3<f32>(0.0), vec3<f32>(1.0) - abs(vec3<f32>(t) - vec3<f32>(-0.95, 0.0, 0.95)) / 1.25);
        let s = sample_backdrop(uv + disp_uv * exp(t * dispersion), prism_blur);
        sum_rgb += s.rgb * w;
        sum_w += w;
    }
    return sum_rgb / max(sum_w, vec3<f32>(0.0001));
}

fn eval_metaball_shadow(px: vec2<f32>, scale: f32) -> f32 {
    if (u.shadow_alpha <= 0.001) {
        return 0.0;
    }
    let sh_blur = max(u.shadow_blur, 1.0);
    let ds = scene_sdf(px - vec2<f32>(0.0, u.shadow_y));
    let sh_main = u.shadow_alpha * 0.5 * erfc_approx(ds * (INV_SQRT2 / sh_blur));
    let px_unit = mix(1.0, scale, 0.25);
    let ds_c = scene_sdf(px - vec2<f32>(0.0, 0.75 * px_unit));
    let sh_c = clamp(u.shadow_alpha * 0.92, 0.0, 0.30) * 0.5 * erfc_approx(ds_c * (INV_SQRT2 / max(1.15 * px_unit, 0.75)));
    return clamp(1.0 - (1.0 - sh_main) * (1.0 - sh_c), 0.0, 0.85);
}

fn eval_metaball_hair(sd: f32, dir: vec2<f32>, scale: f32, behind: f32) -> f32 {
    if (u.edge_shadow <= 0.001) {
        return 0.0;
    }
    let line_w = max(1.0, 0.5 * scale);
    let band = clamp(sd + 0.5, 0.0, 1.0) * clamp(line_w + 0.5 - sd, 0.0, 1.0);
    if (band <= 0.0001) {
        return 0.0;
    }
    let sides = (1.23 - 0.67 * behind) * pow(abs(dir.x), 1.4);
    return clamp(u.edge_shadow * sides * (0.5 * scale / line_w) * band, 0.0, 0.68);
}

@fragment
fn fs_main(@location(0) actor_uv: vec2<f32>) -> @location(0) vec4<f32> {
    let _abi_keep = (u.pointer_x + u.pointer_active + u.ior + u.carve_depth) * 0.0;
    let size = vec2<f32>(max(u.width, 1.0), max(u.height, 1.0));
    let px = actor_uv * size;
    let scale = max(u.scale_factor, 1.0);

    let sd = scene_sdf(px);
    let aa = 1.15;
    let alpha = 1.0 - smoothstep(-aa * 0.5, aa * 0.5, sd);
    let op = clamp(u.opacity_factor, 0.0, 1.0);
    let line_w = max(1.0, 0.5 * scale);

    if (alpha <= 0.001) {
        var hair: f32 = 0.0;
        if (u.edge_shadow > 0.001 && sd < line_w + 0.6) {
            let eps_e = 0.75 * scale;
            let gx_e = scene_sdf(px + vec2<f32>(eps_e, 0.0)) - scene_sdf(px - vec2<f32>(eps_e, 0.0));
            let gy_e = scene_sdf(px + vec2<f32>(0.0, eps_e)) - scene_sdf(px - vec2<f32>(0.0, eps_e));
            let dir_e = normalize(vec2<f32>(gx_e, gy_e) + vec2<f32>(0.00001, 0.0));
            let behind_e = luma709(sample_backdrop(actor_uv, 0.0).rgb);
            hair = eval_metaball_hair(sd, dir_e, scale, behind_e);
        }
        let sh = select(0.0, eval_metaball_shadow(px, scale), u.shadow_alpha > 0.001);
        let outside = (1.0 - (1.0 - hair) * (1.0 - sh)) * op;
        if (outside > 0.0005) {
            return vec4<f32>(0.0, 0.0, 0.0, outside);
        }
        return vec4<f32>(0.0);
    }

    let eps = 0.75 * scale;
    let gx = scene_sdf(px + vec2<f32>(eps, 0.0)) - scene_sdf(px - vec2<f32>(eps, 0.0));
    let gy = scene_sdf(px + vec2<f32>(0.0, eps)) - scene_sdf(px - vec2<f32>(0.0, eps));
    let dir = normalize(vec2<f32>(gx, gy) + vec2<f32>(0.00001, 0.0));

    let dist_in = max(0.0, -sd);
    let d_log = dist_in / scale;
    let bezel_w = clamp(15.5 * scale, 10.0 * scale, max(u.pill_hh * 0.82, 10.0 * scale));
    let t_edge = clamp(1.0 - dist_in / bezel_w, 0.0, 1.0);
    let bevel_pow = clamp(u.bevel_power, 1.5, 4.0);
    let reach_px = min(26.0 * scale, max(u.pill_hh * 0.86, 14.0 * scale)) * pow(t_edge, bevel_pow) * u.strength;
    let lip_px = u.outer_lip * scale * (1.0 - smoothstep(0.0, 2.5 * scale, dist_in)) * u.strength;

    let disp_px = dir * (lip_px - reach_px);
    let disp_uv = disp_px / size;
    let disp_len = length(disp_px);
    let grazing = pow(t_edge, 1.75);

    let eff_blur = clamp(u.blur_mix, 0.0, 1.0);
    let local_blur = eff_blur;
    let dispersion = clamp(u.rgb_fringing, 0.0, 0.25) * (0.25 + 0.75 * smoothstep(0.04, 0.65, grazing));

    let behind_rgb = sample_backdrop(actor_uv, 0.0).rgb;
    var rgb = sample_spectral_7tap(actor_uv, disp_uv, disp_len, dispersion, local_blur, scale);

    if (u.blur_mix < 0.0) {
        rgb = vec3<f32>(0.16, 0.16, 0.17);
    } else {
        // Wide ambient chroma bleed (difference-only so uniform backgrounds never overdrive)
        if (u.wide_bleed > 0.001 || u.wide_dark_glow > 0.001) {
            let ws = sample_wide(actor_uv);
            let wl = luma709(ws.rgb);
            let ll = luma709(rgb);
            let wh = ws.rgb - vec3<f32>(wl);
            let lh = rgb - vec3<f32>(ll);
            rgb = clamp(rgb + (wh - lh) * u.wide_bleed, vec3<f32>(0.0), vec3<f32>(1.0));
            if (u.wide_dark_glow > 0.001) {
                let dw = pow(max(1.0 - ll, 0.0), 6.0) * smoothstep(0.06, 0.35, wl);
                rgb = clamp(rgb + wh * (u.wide_dark_glow * dw), vec3<f32>(0.0), vec3<f32>(1.0));
            }
        }
        // Chroma-safe optical vibrance & smooth luminance-adaptive readability tint
        let lum_pre = luma709(rgb);
        let max_c = max(rgb.r, max(rgb.g, rgb.b));
        let min_c = min(rgb.r, min(rgb.g, rgb.b));
        let chroma = max_c - min_c;
        let eff_sat = 1.0 + (max(u.saturation_mul, 1.0) - 1.0) * (0.28 + 0.72 * clamp(1.0 - chroma * 1.35, 0.0, 1.0));
        rgb = clamp(mix(vec3<f32>(lum_pre), rgb, eff_sat), vec3<f32>(0.0), vec3<f32>(1.0));
        let against = smoothstep(0.30, 0.90, luma709(rgb));
        let eff_tint = mix(u.tint, max(u.tint, u.tint_max), against);
        rgb = mix(rgb, vec3<f32>(0.13, 0.14, 0.16), clamp(eff_tint, 0.0, 1.0));
    }

    var active_hit: f32 = 0.0;
    if (u.active_idx >= -0.2) {
        if (abs(u.active_idx - 0.0) < 0.25 && sd_circle(px, vec2<f32>(u.bubble_a_x, u.pill_cy), u.bubble_a_r) < 1.0) { active_hit = 1.0; }
        if (abs(u.active_idx - 1.0) < 0.25 && sd_circle(px, vec2<f32>(u.bubble_b_x, u.pill_cy), u.bubble_b_r) < 1.0) { active_hit = 1.0; }
        if (abs(u.active_idx - 2.0) < 0.25 && sd_circle(px, vec2<f32>(u.bubble_c_x, u.pill_cy), u.bubble_c_r) < 1.0) { active_hit = 1.0; }
        if (abs(u.active_idx - 3.0) < 0.25 && sd_circle(px, vec2<f32>(u.bubble_d_x, u.pill_cy), u.bubble_d_r) < 1.0) { active_hit = 1.0; }
    }
    if (active_hit > 0.5) {
        rgb = mix(rgb, vec3<f32>(0.08, 0.42, 0.88), 0.84);
    }

    // Caustic glow along lower curved wall
    let face = luma709(rgb);
    if (u.caustic_strength > 0.001 && u.blur_mix >= 0.0) {
        let c_band = (dist_in - 3.0 * scale) / max(2.2 * scale, 1.0);
        let c_light = exp(-c_band * c_band) * smoothstep(-0.25, 1.0, dir.y);
        rgb += (vec3<f32>(1.0) - rgb) * (u.caustic_strength * c_light * (0.20 + 0.80 * face));
    }

    // Yadokari + macOS 27 spatially-separated interior specular rim (zero interior dark collar!)
    let behind_luma = luma709(behind_rgb);
    if (u.specular_strength > 0.001) {
        let ny2 = dir.y * dir.y;
        let diag_tl = pow(max(dot(dir, vec2<f32>(-0.7071, -0.7071)), 0.0), 4.4);
        let diag_br = pow(max(dot(dir, vec2<f32>(0.7071, 0.7071)), 0.0), 4.8) * 0.86;
        let diag_peak = max(diag_tl, diag_br);
        let facing = clamp(0.14 + 0.30 * ny2 + 0.38 * smoothstep(0.94, 1.0, abs(dir.y)) + diag_peak * 0.46, 0.0, 1.05);
        let lobe = clamp(max(ny2 * 0.70, diag_peak), 0.0, 1.0);

        let in_line = 1.0 - smoothstep(0.85, 1.15, d_log);
        let ease_line = max(0.28, 1.0 - u.rim_ease * face);
        let line_val = mix(0.40, 0.104, clamp(d_log, 0.0, 1.0)) * in_line * ease_line;
        let glow_val = 0.152 * exp(-d_log / max(u.rim_glow_len, 0.6)) * (1.0 - in_line) * max(0.18, 1.0 - 0.70 * face);

        let rim_hue = clamp(rgb / max(face, 0.02), vec3<f32>(0.0), vec3<f32>(1.85));
        let rim_light = mix(vec3<f32>(1.0), rim_hue, 0.50);
        rgb = clamp(
            rgb + rim_light * (line_val * facing * u.specular_strength + glow_val * lobe * u.specular_strength),
            vec3<f32>(0.0),
            vec3<f32>(1.0),
        );

        let dir_hit = dot(dir, vec2<f32>(-0.7071, -0.7071)) * in_line;
        if (dir_hit > 0.0) {
            rgb = mix(rgb, vec3<f32>(1.0), clamp(0.18 * u.specular_strength * ease_line * dir_hit, 0.0, 0.30));
        }
    }

    rgb = clamp(rgb + vec3<f32>(ign_dither(px) * (1.2 / 255.0) + _abi_keep), vec3<f32>(0.0), vec3<f32>(1.0));
    let final_a = alpha * op;
    if (final_a < 0.999) {
        let hair = eval_metaball_hair(sd, dir, scale, behind_luma);
        let sh = select(0.0, eval_metaball_shadow(px, scale), u.shadow_alpha > 0.001);
        let outside = 1.0 - (1.0 - hair) * (1.0 - sh);
        let ext_a = (1.0 - final_a) * outside * op;
        return vec4<f32>(rgb * final_a, final_a + ext_a);
    }
    return vec4<f32>(rgb * final_a, final_a);
}
