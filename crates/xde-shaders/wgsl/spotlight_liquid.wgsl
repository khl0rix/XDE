// XDE Liquid Glass v6 — Colorless Seamless Spotlight Metaball Shader (WGSL)
//
// 100% colorless transparent refractive glass with C2 smooth bevel refraction (zero crease),
// directional TOP & BOTTOM razor-thin white inner + black outer hairlines, and zero hover brightening.

struct SpotlightParams {
    width: f32,
    height: f32,
    scale_factor: f32,
    region_w: f32,
    region_h: f32,
    sharp_region_w: f32,
    sharp_region_h: f32,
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
};

@group(0) @binding(0) var blur_tex: texture_2d<f32>;
@group(0) @binding(1) var blur_samp: sampler;
@group(0) @binding(2) var sharp_tex: texture_2d<f32>;
@group(0) @binding(3) var sharp_samp: sampler;
@group(0) @binding(4) var<uniform> u: SpotlightParams;

fn luma709(rgb: vec3<f32>) -> f32 {
    return dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
}

fn ign_dither(px: vec2<f32>) -> f32 {
    return fract(52.9829189 * fract(dot(floor(px), vec2<f32>(0.06711056, 0.00583715)))) - 0.5;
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

fn unpremul(s: vec4<f32>) -> vec4<f32> {
    let rgb = select(vec3<f32>(0.0), s.rgb / max(s.a, 0.0001), s.a > 0.0001);
    return vec4<f32>(rgb, s.a);
}

fn sample_backdrop(uv: vec2<f32>, bm: f32) -> vec4<f32> {
    let pad = vec2<f32>(1.2 / max(u.width, 1.0), 1.2 / max(u.height, 1.0));
    let c = clamp(uv, pad, vec2<f32>(1.0) - pad);
    let m = clamp(bm, 0.0, 1.0);
    if (m >= 0.995) {
        return unpremul(textureSample(blur_tex, blur_samp, c * vec2<f32>(u.region_w, u.region_h)));
    }
    let sharp = unpremul(textureSample(sharp_tex, sharp_samp, c * vec2<f32>(u.sharp_region_w, u.sharp_region_h)));
    if (m <= 0.005) {
        return sharp;
    }
    let blurred = unpremul(textureSample(blur_tex, blur_samp, c * vec2<f32>(u.region_w, u.region_h)));
    return mix(sharp, blurred, m);
}

@fragment
fn fs_main(@location(0) actor_uv: vec2<f32>) -> @location(0) vec4<f32> {
    let _abi_keep = (u.pointer_x + u.pointer_active + u.ior + u.caustic_strength + u.carve_depth) * 0.0;
    let size = vec2<f32>(max(u.width, 1.0), max(u.height, 1.0));
    let px = actor_uv * size;
    let scale = max(u.scale_factor, 1.0);

    let sd = scene_sdf(px);
    let aa = max(1.0, scale * 0.75);
    let alpha = 1.0 - smoothstep(-aa * 0.5, aa * 0.5, sd);
    if (alpha <= 0.001) {
        return vec4<f32>(0.0);
    }

    let eps = 0.75 * scale;
    let gx = scene_sdf(px + vec2<f32>(eps, 0.0)) - scene_sdf(px - vec2<f32>(eps, 0.0));
    let gy = scene_sdf(px + vec2<f32>(0.0, eps)) - scene_sdf(px - vec2<f32>(0.0, eps));
    let dir = normalize(vec2<f32>(gx, gy) + vec2<f32>(0.00001, 0.0));

    let dist_in = max(0.0, -sd);
    let bezel_w = max(12.0 * scale, u.pill_hh * 0.96);
    let s = clamp(1.0 - dist_in / bezel_w, 0.0, 1.0);
    let s2 = s * s;
    let s3 = s2 * s;
    let smooth_c2 = s3 * (10.0 - 15.0 * s + 6.0 * s2);
    let curve = mix(s2 * (3.0 - 2.0 * s), smooth_c2, 0.55);

    let disp_px = -dir * curve * (bezel_w * 0.50) * u.strength;
    let disp_uv = disp_px / size;
    let eff_blur = clamp(u.blur_mix, 0.0, 1.0);

    let aber_uv = disp_uv * s3 * clamp(u.rgb_fringing, 0.0, 1.0) * 0.85;
    let c_g = sample_backdrop(actor_uv + disp_uv, eff_blur);
    let c_r = sample_backdrop(actor_uv + disp_uv + aber_uv, eff_blur);
    let c_b = sample_backdrop(actor_uv + disp_uv - aber_uv, eff_blur);
    var rgb = vec3<f32>(c_r.r, c_g.g, c_b.b);

    // 100% Colorless neutral optical lift (ZERO blue/grey paint wash)
    let lum = luma709(rgb);
    rgb = clamp((rgb - vec3<f32>(0.5)) * 0.90 + vec3<f32>(0.53), vec3<f32>(0.0), vec3<f32>(1.0));

    // Keep white search text legible on light wallpapers. A negative mix
    // requests a neutral solid fill without changing the uniform layout.
    let peak = max(max(rgb.r, rgb.g), rgb.b);
    let excess = max(peak - 0.24, 0.0);
    rgb *= 1.0 - (excess - excess / (1.0 + 6.0 * excess)) / max(peak, 0.001);
    if (u.blur_mix < 0.0) { rgb = vec3<f32>(0.16, 0.16, 0.17); }

    var active_hit: f32 = 0.0;
    if (u.active_idx >= -0.2) {
        if (abs(u.active_idx - 0.0) < 0.25 && sd_circle(px, vec2<f32>(u.bubble_a_x, u.pill_cy), u.bubble_a_r) < 1.0) { active_hit = 1.0; }
        if (abs(u.active_idx - 1.0) < 0.25 && sd_circle(px, vec2<f32>(u.bubble_b_x, u.pill_cy), u.bubble_b_r) < 1.0) { active_hit = 1.0; }
        if (abs(u.active_idx - 2.0) < 0.25 && sd_circle(px, vec2<f32>(u.bubble_c_x, u.pill_cy), u.bubble_c_r) < 1.0) { active_hit = 1.0; }
        if (abs(u.active_idx - 3.0) < 0.25 && sd_circle(px, vec2<f32>(u.bubble_d_x, u.pill_cy), u.bubble_d_r) < 1.0) { active_hit = 1.0; }
    }
    if (active_hit > 0.5) {
        rgb = mix(rgb, vec3<f32>(0.08, 0.40, 0.84), 0.84);
    }

    // Directional TOP & BOTTOM razor-thin white inner rim strictly inside TOP & BOTTOM 1px dark outer edge
    let vert_taper = smoothstep(0.18, 0.88, abs(dir.y));
    let top_bias = select(0.68, 1.0, dir.y < 0.0);
    let rim_d = max(0.0, dist_in - 0.85 * scale);
    let ring_w = 1.30 * scale * mix(0.45, 1.0, vert_taper);
    let ring_aa = max(0.85, scale * 0.72);
    let ring = clamp(rim_d / ring_aa + 0.5, 0.0, 1.0)
        * clamp((ring_w - rim_d) / ring_aa + 0.5, 0.0, 1.0)
        * (1.0 - clamp(rim_d / max(ring_w, 0.01), 0.0, 1.0) * 0.86);
    let spec = ring * mix(0.08, 1.0, vert_taper) * top_bias * u.specular_strength;
    rgb = vec3<f32>(1.0) - (vec3<f32>(1.0) - clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0))) * (1.0 - clamp(spec, 0.0, 0.90));

    if (u.edge_shadow > 0.001) {
        let od = 1.0 - smoothstep(0.55 * scale, 1.15 * scale, dist_in);
        let dark_boost = mix(1.0, 1.45, smoothstep(0.45, 0.90, lum));
        let dark_dir_w = mix(0.22, 1.0, vert_taper);
        rgb *= 1.0 - clamp(u.edge_shadow * dark_boost * dark_dir_w, 0.0, 0.85) * od;
    }

    rgb = clamp(rgb + vec3<f32>(ign_dither(px) * (1.5 / 255.0) + _abi_keep), vec3<f32>(0.0), vec3<f32>(1.0));
    let final_a = alpha * clamp(u.opacity_factor, 0.0, 1.0);
    return vec4<f32>(rgb * final_a, final_a);
}
