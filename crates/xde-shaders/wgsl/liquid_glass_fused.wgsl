// XDE glass compositor. All geometric distances are in physical pixels.
// Dock and circular lenses share a carved profile. The Dock additionally
// models the narrow, absorbing sidewall measured in the reference frames.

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

    // Corner masks & dual-texture sampling regions
    corners_top: f32,
    corners_bottom: f32,
    region_w: f32,
    region_h: f32,
    sharp_region_w: f32,
    sharp_region_h: f32,
    sub_off_x: f32,
    sub_off_y: f32,
    sub_scale_x: f32,
    sub_scale_y: f32,
    blur_mix: f32,
    active_glow: f32,
    inactive_tint: f32,
    dock_lens: f32,

    // Colorless optical luminosity (neutral contrast/saturation, ZERO color dye)
    saturation_mul: f32,
    contrast: f32,
    contrast_center: f32,
    brightness_shift: f32,
    frost_shoulder: f32,
    grain_amount: f32,
    adaptive_frost: f32,
    carve_depth: f32,

    // Optical refraction & dispersion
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
    pad_refract_a: f32,
    pad_refract_b: f32,

    // Directional top-and-bottom white inner + black outer hairlines, edge glow & tint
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

    // Reserved pointer uniform slots (retained for C ABI; zero visual hover brightening)
    pointer_x: f32,
    pointer_y: f32,
    pointer_active: f32,
    pad_a: f32,
};

@group(0) @binding(0) var blur_tex: texture_2d<f32>;
@group(0) @binding(1) var blur_samp: sampler;
@group(0) @binding(2) var sharp_tex: texture_2d<f32>;
@group(0) @binding(3) var sharp_samp: sampler;
@group(0) @binding(4) var<uniform> u: GlassParams;

const DISPERSION_RATIO: f32 = 0.88;
const GLARE_TAPER_LEAD: f32 = 0.60;
const GLARE_TAPER_TAIL: f32 = 1.00;
const SPECULAR_FAR_SIDE: f32 = 0.66;
const SQUIRCLE_N: f32 = 3.09;
const HALF_PI: f32 = 1.5707963;

fn luma709(rgb: vec3<f32>) -> f32 {
    return dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
}

fn rgb_to_hsv(c: vec3<f32>) -> vec3<f32> {
    let k = vec4<f32>(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
    let p = mix(vec4<f32>(c.bg, k.wz), vec4<f32>(c.gb, k.xy), vec4<f32>(step(c.b, c.g)));
    let q = mix(vec4<f32>(p.xyw, c.r), vec4<f32>(c.r, p.yzx), vec4<f32>(step(p.x, c.r)));
    let d = q.x - min(q.w, q.y);
    let e = 1.0e-10;
    return vec3<f32>(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
}

fn hsv_to_rgb(c: vec3<f32>) -> vec3<f32> {
    let k = vec4<f32>(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
    let p = abs(fract(c.xxx + k.xyz) * 6.0 - k.www);
    return c.z * mix(k.xxx, clamp(p - k.xxx, vec3<f32>(0.0), vec3<f32>(1.0)), vec3<f32>(c.y));
}

fn ign_dither(px: vec2<f32>) -> f32 {
    return fract(52.9829189 * fract(dot(floor(px), vec2<f32>(0.06711056, 0.00583715)))) - 0.5;
}

fn to_backdrop_uv(local_actor_uv: vec2<f32>) -> vec2<f32> {
    let sx = select(u.sub_scale_x, 1.0, u.sub_scale_x <= 0.0001);
    let sy = select(u.sub_scale_y, 1.0, u.sub_scale_y <= 0.0001);
    return vec2<f32>(u.sub_off_x, u.sub_off_y) + local_actor_uv * vec2<f32>(sx, sy);
}

fn clamp_uv_region(uv: vec2<f32>, reg_w: f32, reg_h: f32) -> vec2<f32> {
    let pad = vec2<f32>(1.2 / max(u.width, 1.0), 1.2 / max(u.height, 1.0));
    let c = clamp(uv, pad, vec2<f32>(1.0) - pad);
    return c * vec2<f32>(reg_w, reg_h);
}

fn unpremul(s: vec4<f32>) -> vec4<f32> {
    let rgb = select(vec3<f32>(0.0), s.rgb / max(s.a, 0.0001), s.a > 0.0001);
    return vec4<f32>(rgb, s.a);
}

// Uniform dual-texture backdrop sample (`eff_blur` constant across the surface -> ZERO blur step seam).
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

fn backdrop_sample_uv(sample_uv: vec2<f32>, disp_px: vec2<f32>) -> vec2<f32> {
    let displaced = sample_uv + disp_px / vec2<f32>(max(u.width, 1.0), max(u.height, 1.0));
    // A global UV zoom moves the cap sample farther inward with every pinned app.
    let zoom = select(max(u.backdrop_zoom, 0.01), 1.0, u.dock_lens > 0.5);
    return vec2<f32>(0.5) + (displaced - vec2<f32>(0.5)) / zoom;
}

// 100% Colorless Neutral Optical Luminosity (ZERO slate-blue or grey dye!)
fn apply_fused_luminosity(rgb_in: vec3<f32>, px: vec2<f32>, local_luma: f32) -> vec3<f32> {
    var hsv = rgb_to_hsv(clamp(rgb_in, vec3<f32>(0.0), vec3<f32>(1.0)));
    let orig_v = hsv.z;
    let orig_chroma = orig_v * hsv.y;

    hsv.z = clamp((hsv.z - u.contrast_center) * u.contrast + u.contrast_center + u.brightness_shift, 0.0, 1.0);

    let lift_scale = min(1.0, orig_v / max(hsv.z, 0.0001));
    let dark_guard = smoothstep(0.012, 0.08, orig_chroma) * smoothstep(0.02, 0.12, orig_v);
    hsv.y = clamp(hsv.y * u.saturation_mul * lift_scale * dark_guard, 0.0, 1.0);

    // Purely neutral highlight compression on frosted menus/cards (0 on clear Dock)
    let shoulder_amt = clamp(u.frost_shoulder + u.adaptive_frost * smoothstep(0.68, 0.96, local_luma) * 0.16, 0.0, 0.35);
    if (shoulder_amt > 0.001) {
        let excess = max(hsv.z - 0.56, 0.0);
        let shoulder = excess / (1.0 + 2.4 * excess);
        hsv.z = clamp(hsv.z + shoulder_amt * (shoulder - excess), 0.0, 1.0);
    }

    // Smooth luminance rolloff, no extra texture reads or framebuffer passes.
    let excess_v = max(hsv.z - 0.28, 0.0);
    hsv.z -= u.adaptive_frost * (excess_v - excess_v / (1.0 + 6.0 * excess_v));

    if (u.grain_amount > 0.0005) {
        hsv.z = clamp(hsv.z + ign_dither(px) * u.grain_amount, 0.0, 1.0);
    }

    var rgb = hsv_to_rgb(hsv);

    if (u.active_glow > 0.001) {
        let g = clamp(u.active_glow, 0.0, 1.0);
        rgb = mix(rgb, vec3<f32>(0.95, 0.97, 1.0), g * 0.74);
    }

    return rgb;
}

fn glass_squircle_n(half_size: vec2<f32>, radius: f32) -> f32 {
    let scale = max(u.scale_factor, 1.0);
    // Window glass and foreground must share the same curve at every scale.
    if (u.clip_width >= 0.0 && u.clip_height >= 0.0) {
        return SQUIRCLE_N;
    }
    if (radius <= 16.5 * scale) {
        return 2.0;
    }
    let min_half = max(min(half_size.x, half_size.y), 1.0);
    if (radius >= min_half * 0.90) {
        return 2.0;
    }
    return SQUIRCLE_N;
}

struct EdgeInfo {
    distance: f32,
    alpha: f32,
    dir: vec2<f32>,
};

fn estimate_analytic_edge(px: vec2<f32>, half_size: vec2<f32>, radius: f32) -> EdgeInfo {
    let p = px - half_size;
    let min_half = max(min(half_size.x, half_size.y), 1.0);
    let r = min(radius, min_half);
    let core = max(half_size - vec2<f32>(r), vec2<f32>(0.0));
    let n = glass_squircle_n(half_size, radius);
    let q = abs(p) - half_size + vec2<f32>(r);
    let m = max(q, vec2<f32>(0.0));

    var signed_dist: f32 = 0.0;
    var dir = vec2<f32>(0.0, -1.0);

    if (n <= 2.05) {
        signed_dist = length(m) + min(max(q.x, q.y), 0.0) - r;
    } else if (m.x > 0.0 && m.y > 0.0) {
        let p_norm = pow(pow(m.x, n) + pow(m.y, n), 1.0 / n);
        let gx = pow(m.x / p_norm, n - 1.0);
        let gy = pow(m.y / p_norm, n - 1.0);
        let grad_len = max(length(vec2<f32>(gx, gy)), 0.5);
        signed_dist = (p_norm - r) / grad_len;
    } else {
        signed_dist = (m.x + m.y) + min(max(q.x, q.y), 0.0) - r;
    }

    let nearest_core = clamp(p, -core, core);
    let normal_delta = p - nearest_core;
    let normal_len = length(normal_delta);

    if (normal_len > 0.001) {
        let ad = abs(normal_delta);
        if (n > 2.05 && ad.x > 0.001 && ad.y > 0.001) {
            let grad = sign(normal_delta) * vec2<f32>(pow(ad.x, n - 1.0), pow(ad.y, n - 1.0));
            let gl = length(grad);
            dir = select(normal_delta / normal_len, grad / gl, gl > 0.0001);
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

    let aa = max(1.0, u.scale_factor * 0.75);
    let alpha = 1.0 - smoothstep(-aa * 0.5, aa * 0.5, signed_dist);

    var info: EdgeInfo;
    info.distance = max(0.0, -signed_dist);
    info.alpha = alpha;
    info.dir = dir;
    return info;
}

// Smooth C1-continuous outward normal matching the same rounded-box geometry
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

// Balanced 5-tap Cauchy spectral dispersion in display space (zero center tint shift)
fn sample_dispersed_5tap(
    sample_uv: vec2<f32>,
    disp_px: vec2<f32>,
    aberration_px: vec2<f32>,
    dispersion: f32,
    eff_blur: f32,
) -> vec4<f32> {
    let center = sample_glass_backdrop_mix(backdrop_sample_uv(sample_uv, disp_px), eff_blur);
    var base = center;
    if (base.a < 0.01) {
        base = sample_glass_backdrop_mix(sample_uv, eff_blur);
        if (base.a < 0.01) {
            return vec4<f32>(0.0);
        }
    }

    if (dispersion <= 0.001 || dot(aberration_px, aberration_px) <= 0.0004) {
        return base;
    }

    let s_r  = sample_glass_backdrop_mix(backdrop_sample_uv(sample_uv, disp_px + aberration_px), eff_blur);
    let s_oy = sample_glass_backdrop_mix(backdrop_sample_uv(sample_uv, disp_px + aberration_px * 0.5), eff_blur);
    let s_cy = sample_glass_backdrop_mix(backdrop_sample_uv(sample_uv, disp_px - aberration_px * 0.5), eff_blur);
    let s_b  = sample_glass_backdrop_mix(backdrop_sample_uv(sample_uv, disp_px - aberration_px), eff_blur);

    // Relative channel energy preserves the center color exactly at zero dispersion.
    let lr = max(s_r.rgb, vec3<f32>(0.0));
    let loy = max(s_oy.rgb, vec3<f32>(0.0));
    let lg = base.rgb;
    let lcy = s_cy.rgb;
    let lb = s_b.rgb;

    let spectrum = vec3<f32>(
        lr.r  * 0.56 + loy.r * 0.34 + lg.r  * 0.10,
        loy.g * 0.24 + lg.g  * 0.52 + lcy.g * 0.24,
        lg.b  * 0.10 + lcy.b * 0.34 + lb.b  * 0.56,
    );
    let coverage = min(min(s_r.a, s_b.a), min(s_oy.a, s_cy.a));
    let weight = smoothstep(0.02, 0.32, length(aberration_px)) * smoothstep(0.01, 0.95, coverage);
    return vec4<f32>(mix(base.rgb, spectrum, weight), base.a);
}

fn edge_glow_color(sample_uv: vec2<f32>, dir: vec2<f32>, band: f32, eff_blur: f32) -> vec4<f32> {
    var gathered = vec3<f32>(0.0);
    for (var i: i32 = 1; i <= 3; i = i + 1) {
        let inward = -dir * band * f32(i) * 0.55;
        gathered += sample_glass_backdrop_mix(backdrop_sample_uv(sample_uv, inward), eff_blur).rgb;
    }
    gathered /= 3.0;
    let max_c = max(gathered.r, max(gathered.g, gathered.b));
    let min_c = min(gathered.r, min(gathered.g, gathered.b));
    let chroma = max_c - min_c;
    let vivid = select(gathered, (gathered - vec3<f32>(min_c)) / chroma * max_c, chroma > 0.001);
    return vec4<f32>(vivid, smoothstep(0.06, 0.4, chroma));
}

// Razor-thin macOS white inner specular hairline (~1.0-1.45px * scale)
fn quartz_ring(dist: f32, scale: f32, width_scale: f32) -> f32 {
    let ring_w = clamp(1.30 * scale * max(0.66, u.fresnel_width), 0.85 * scale, 1.65 * scale) * width_scale;
    if (ring_w <= 0.001) {
        return 0.0;
    }
    let aa = max(0.85, scale * 0.72);
    let outer_cov = clamp(dist / aa + 0.5, 0.0, 1.0);
    let inner_cov = clamp((ring_w - dist) / aa + 0.5, 0.0, 1.0);
    let radial = clamp(dist / ring_w, 0.0, 1.0);
    return outer_cov * inner_cov * (1.0 - radial * 0.88);
}

fn quartz_highlight(dist: f32, scale: f32, taper: f32, h_strength: f32) -> f32 {
    var hl = quartz_ring(dist, scale, taper) * sqrt(max(taper, 0.0));
    hl = hl / max(1.0 + (1.0 - hl) * 1.25, 0.0001);
    return hl * max(h_strength, 0.0);
}

@fragment
fn fs_main(@location(0) actor_uv: vec2<f32>) -> @location(0) vec4<f32> {
    // Keep pointer uniform fields live for C ABI while strictly enforcing zero hover brightening
    let _abi_keep = (u.pointer_x + u.pointer_y + u.pointer_active + u.refraction_style) * 0.0;

    let actor_size = vec2<f32>(max(u.width, 1.0), max(u.height, 1.0));
    let actor_px = actor_uv * actor_size;
    let use_clip = u.clip_width >= 0.0 && u.clip_height >= 0.0;
    let b_origin = select(vec2<f32>(0.0), vec2<f32>(u.clip_left, u.clip_top), use_clip);
    let b_size = select(actor_size, vec2<f32>(u.clip_width, u.clip_height), use_clip);

    let glass_size = max(b_size, vec2<f32>(1.0));
    let glass_px = actor_px - b_origin;
    let half_size = glass_size * 0.5;
    let local_uv = glass_px / glass_size;

    let shortest_side = min(glass_size.x, glass_size.y);
    let r_clamped = clamp(u.corner_radius, 0.0, shortest_side * 0.5);
    var round_r = r_clamped;
    if ((glass_px.y < glass_size.y * 0.5 && u.corners_top < 0.5)
        || (glass_px.y >= glass_size.y * 0.5 && u.corners_bottom < 0.5)) {
        round_r = 0.0;
    }

    let edge = estimate_analytic_edge(glass_px, half_size, round_r);
    if (edge.alpha <= 0.0) {
        return vec4<f32>(0.0);
    }

    let scale = max(u.scale_factor, 1.0);
    let dist_from_side = edge.distance;
    let edge_opacity = edge.alpha;
    let dir = edge.dir;

    let bezel = max(1.0, min(u.edge_size, shortest_side * 0.45));
    var rim_radius = max(1.0, bezel * 0.36 * max(1.0, u.rim_width));
    rim_radius = min(rim_radius, shortest_side * 0.45);
    if (r_clamped > 0.0 && (u.corners_top >= 0.5 || u.corners_bottom >= 0.5)) {
        rim_radius = min(rim_radius, max(1.0, r_clamped));
    }
    let refraction_band = rim_radius;
    let lens_band = min(max(refraction_band, u.reach), shortest_side * 0.46);
    // The 54-point control buttons exceed the frosted material's reach.
    // Choose the lens from the shape too, independently of monitor scale.
    let compact_lens = shortest_side <= 64.0 * scale && r_clamped >= 0.46 * shortest_side;
    let full_area_lens = (compact_lens || u.reach >= shortest_side * 0.36) && u.strength > 0.001;
    let eff_blur = clamp(u.blur_mix, 0.0, 1.0);

    let glow_width = max(1.5 * scale, refraction_band * select(0.65, 1.05, full_area_lens));
    // Full-width backdrop strips have no physical rim. Window outlines belong
    // to the foreground mask, never to a second independently lit glass edge.
    let end_of_bevel = max(lens_band, glow_width) + 2.5 * scale;
    if (use_clip && u.inactive_tint >= 0.0) {
        let matte = vec3<f32>(u.inactive_tint);
        return vec4<f32>(matte * edge_opacity, edge_opacity);
    }
    let flat_surface = use_clip || (u.corners_top < 0.5 && u.corners_bottom < 0.5);
    if (flat_surface || (!full_area_lens && dist_from_side >= end_of_bevel)) {
        let src = sample_glass_backdrop_mix(actor_uv, 0.0);
        let flat = sample_glass_backdrop_mix(backdrop_sample_uv(actor_uv, vec2<f32>(0.0)), eff_blur);
        let local_luma = luma709(flat.rgb);
        var rgb = apply_fused_luminosity(flat.rgb, actor_px, local_luma);
        rgb = mix(rgb, vec3<f32>(u.tint_r, u.tint_g, u.tint_b), u.tint * u.tint_a);
        rgb *= 1.0 - smoothstep(0.25, 1.0, local_uv.y) * u.shadow * 0.18;
        let final_a = edge_opacity * mix(src.a, flat.a, u.opacity_factor);
        var out_rgb = mix(src.rgb, clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)), u.opacity_factor);
        out_rgb = clamp(out_rgb + vec3<f32>(ign_dither(actor_px) * (1.5 / 255.0) + _abi_keep), vec3<f32>(0.0), vec3<f32>(1.0));
        return vec4<f32>(out_rgb * final_a, final_a);
    }

    var disp_px = vec2<f32>(0.0);
    var grazing: f32 = 0.0;
    var bevel_dir = dir;

    if (full_area_lens) {
        // Unified C-infinity global convex stadium lens across 100% of the Dock / crystal pill:
        //   - Continuous global distortion right across the middle (zero dead flat zone)
        //   - Smoothly accelerates into bold curved edge refraction via pure analytic polynomial
        //   - Mathematically ZERO piecewise bevel-to-center crease & ZERO horizontal midline shear!
        let p_rel = glass_px - half_size;
        let r_cap = max(min(half_size.x, half_size.y), 1.0);
        let is_wide = half_size.x >= half_size.y;
        let straight_x = max(half_size.x - r_cap, 0.0);
        let straight_y = max(half_size.y - r_cap, 0.0);

        let k_s = r_cap * 0.36;
        var u_cap: f32 = 0.0;
        var v_cap: f32 = 0.0;
        if (is_wide) {
            let ex_x = abs(p_rel.x) - straight_x;
            let mag_x = 0.5 * (ex_x + sqrt(ex_x * ex_x + k_s * k_s));
            let zero_x = 0.5 * (-straight_x + sqrt(straight_x * straight_x + k_s * k_s));
            u_cap = sign(p_rel.x) * clamp((mag_x - zero_x) / max(r_cap - zero_x, 1.0), 0.0, 1.0);
            v_cap = clamp(p_rel.y / r_cap, -1.0, 1.0);
        } else {
            let ex_y = abs(p_rel.y) - straight_y;
            let mag_y = 0.5 * (ex_y + sqrt(ex_y * ex_y + k_s * k_s));
            let zero_y = 0.5 * (-straight_y + sqrt(straight_y * straight_y + k_s * k_s));
            u_cap = clamp(p_rel.x / r_cap, -1.0, 1.0);
            v_cap = sign(p_rel.y) * clamp((mag_y - zero_y) / max(r_cap - zero_y, 1.0), 0.0, 1.0);
        }

        let radial = length(vec2<f32>(u_cap, v_cap));
        // Concave center transitions into a rolled convex shoulder.
        // Snell refraction at the air/glass interface, projected onto the backdrop.
        let r = min(radial, 1.0);
        let r2 = r * r;
        let r4 = r2 * r2;
        // A hollow core bends rays outward. The opposing convex slope
        // takes over progressively and folds the scene back at the lip.
        let hollow = clamp(u.carve_depth, 0.0, 0.85) * (1.0 - r2);
        let slope = r * (0.52 * r2 + 3.20 * r4 * r2 - 0.92 * hollow);
        let sin_i = slope * inverseSqrt(1.0 + slope * slope);
        let sin_t = sin_i / max(1.001, u.ior);
        let cos_t = sqrt(max(0.0001, 1.0 - sin_t * sin_t));
        let optical_gain = (slope * cos_t - sin_t) /
            (max(0.001, cos_t + slope * sin_t) * max(r, 0.001));
        let u_body = (p_rel.x / max(half_size.x, 1.0)) * 0.14;
        let v_body = (p_rel.y / max(half_size.y, 1.0)) * 0.14;
        let lens_vec = select(
            vec2<f32>(u_cap, v_cap + v_body * (1.0 - abs(v_cap))),
            vec2<f32>(u_cap + u_body * (1.0 - abs(u_cap)), v_cap),
            is_wide,
        );
        disp_px = -lens_vec * optical_gain * (r_cap * 0.75) * u.strength;
        if (u.dock_lens > 0.5) {
            // Roll the end ray towards the actual continuous corner normal.
            // Blend only near the short ends, independent of the length of the Dock.
            let end = smoothstep(0.0, r_cap, abs(p_rel.x) - straight_x);
            let roll = exp(-dist_from_side / (0.20 * r_cap));
            let travel = r_cap * (0.13 + 0.25 * roll) * u.strength;
            disp_px = mix(disp_px, -dir * travel, end * roll);
        }
        grazing = r4;
        let l_len = length(lens_vec);
        bevel_dir = select(dir, lens_vec / max(l_len, 0.001), l_len > 0.001);
    } else {
        // Large frosted menus / popovers / IME / Launcher:
        // Single C2 quintic smootherstep meniscus curve (ZERO t=0.58 inflection kink, ZERO 8px crease!)
        bevel_dir = smooth_bevel_normal(glass_px, half_size, round_r, lens_band, dir);
        let s = clamp(1.0 - dist_from_side / max(lens_band, 1.0), 0.0, 1.0);
        let s2 = s * s;
        let s3 = s2 * s;
        // C2 quintic smootherstep: exact 0 value, 0 first deriv, 0 second deriv at interior boundary (s=0)
        let smooth_c2 = s3 * (10.0 - 15.0 * s + 6.0 * s2);
        let optical_curve = mix(s2 * (3.0 - 2.0 * s), smooth_c2, 0.65);
        disp_px = -bevel_dir * optical_curve * (lens_band * 0.54) * u.strength;
        grazing = s3;
    }

    let round_button = full_area_lens && max(glass_size.x, glass_size.y) < 1.2 * shortest_side && u.dock_lens < 0.5;
    if (round_button) {
        // Return the ray gradually near the perimeter for a curved reflection.
        let lip = 1.0 - smoothstep(0.0, 0.095 * shortest_side, dist_from_side);
        disp_px = mix(disp_px, -dir * shortest_side * 0.085, lip);
    }
    let dispersion = clamp(u.rgb_fringing, 0.0, 1.0) * DISPERSION_RATIO;
    let source_color = sample_glass_backdrop_mix(actor_uv, 0.0);
    // Limit colour separation to a small fraction of the button radius.
    let fringe = select(dispersion * 0.72, max(dispersion, 0.085), round_button);
    var aberration_px = disp_px * grazing * fringe;

    if (full_area_lens && glass_size.x > 2.2 * glass_size.y) {
        let ray_len = length(disp_px) + length(aberration_px);
        let limit_px = shortest_side * 0.44;
        let knee = limit_px * 0.74;
        let excess = max(0.0, ray_len - knee);
        let gain = min(1.0, (knee + excess / (1.0 + excess / max(limit_px - knee, 0.001))) / max(ray_len, 0.001));
        disp_px *= gain;
        aberration_px *= gain;
    }

    // Recover detail on grazing rays continuously, including on shared backdrop buttons.
    let rim_focus = smoothstep(0.0, 1.0, grazing) * select(0.28, 0.78, full_area_lens);
    let focus = select(rim_focus, 0.32 + 0.62 * smoothstep(0.015, 0.82, grazing), round_button);
    let bg_color = sample_dispersed_5tap(actor_uv, disp_px, aberration_px, dispersion, eff_blur * (1.0 - focus));
    let local_luma = luma709(bg_color.rgb);
    var out_rgb = apply_fused_luminosity(bg_color.rgb, actor_px, local_luma);
    out_rgb = mix(out_rgb, vec3<f32>(u.tint_r, u.tint_g, u.tint_b), u.tint * u.tint_a);

    // Directional Fresnel glare axis (fresnel_angle ≈ 1.5732 rad -> vertical TOP & BOTTOM edges,
    // matching original Blur my Shell `refraction.js`: `(0.14 + 90) * pi / 180`!)
    let glare_axis = vec2<f32>(cos(u.fresnel_angle), sin(u.fresnel_angle));
    let glare_dot = dot(glare_axis, dir);
    let glare_facing = abs(glare_dot);
    let glare_vert = abs(glare_axis.y) >= abs(glare_axis.x);
    let rim_p = abs(glass_px - half_size);
    let straight_half = max(half_size - vec2<f32>(round_r), vec2<f32>(0.0));
    let lit_p = select(rim_p.yx, rim_p, glare_vert);
    let lit_straight = select(straight_half.yx, straight_half, glare_vert);
    let lit_dir = select(abs(dir).yx, abs(dir), glare_vert);
    let rim_pos = round_r * atan2(lit_dir.x, max(lit_dir.y, 0.0001))
        + min(lit_p.x - lit_straight.x, 0.0)
        + max(lit_straight.y - lit_p.y, 0.0);

    let taper_r = max(round_r, 4.0);
    let glare_lead = min(GLARE_TAPER_LEAD * taper_r, lit_straight.x);
    let glare_tail = min(GLARE_TAPER_TAIL * taper_r, lit_straight.y);
    var glare_taper = 1.0 - smoothstep(-glare_lead, round_r * HALF_PI + glare_tail + 0.001, rim_pos);
    let off_axis = clamp((1.0 - max(abs(glare_axis.x), abs(glare_axis.y))) / 0.2928932, 0.0, 1.0);
    glare_taper = mix(glare_taper, glare_facing, off_axis);
    if (u.fresnel_two_sided < 0.5) {
        glare_taper *= 1.0 - smoothstep(-0.2, 0.1, glare_dot);
    }

    // Colorful backdrop light bounce along edge
    if (u.edge_glow > 0.001 && dist_from_side < glow_width) {
        let glow_band = 1.0 - smoothstep(0.0, glow_width, dist_from_side);
        let glow = edge_glow_color(actor_uv, bevel_dir, refraction_band, eff_blur);
        let glow_amt = glow_band * glow_band * glow.a * u.edge_glow * select(0.75, 0.90, full_area_lens);
        out_rgb = mix(out_rgb, clamp(glow.rgb * 1.15, vec3<f32>(0.0), vec3<f32>(1.0)), clamp(glow_amt, 0.0, 0.52));
    }

    // Authentic macOS directional TOP & BOTTOM razor-thin luminous white inner hairline
    // (tapers smoothly through the 4 corners down the left/right edges — NOT uniform all around!)
    let rim_dist = select(dist_from_side, dist_from_side - 0.45, u.edge_shadow > 0.001);
    var hl = quartz_highlight(rim_dist, sqrt(scale), glare_taper, u.gloss) * edge_opacity;
    hl *= mix(0.66, 1.0, luma709(out_rgb));
    hl = min(hl, 0.58);
    out_rgb = vec3<f32>(1.0) - (vec3<f32>(1.0) - out_rgb) * (1.0 - hl);
    out_rgb *= 1.0 - smoothstep(0.25, 1.0, local_uv.y) * u.shadow * 0.18;

    // Light concentrates along the rolled wall, strongest below a bright
    // backdrop. Use the already refracted sample, with no extra texture reads.
    if (full_area_lens && u.caustic_strength > 0.0) {
        let band = (dist_from_side - 0.052 * shortest_side) / max(scale, 0.034 * shortest_side);
        let light = exp(-band * band) * smoothstep(-0.3, 1.0, bevel_dir.y);
        let gain = u.caustic_strength * light * (0.18 + 0.82 * local_luma);
        out_rgb += (vec3<f32>(1.0) - out_rgb) * gain;
    }
    if (u.specular_strength > 0.001) {
        let side = mix(SPECULAR_FAR_SIDE, 1.0, smoothstep(-0.65, 0.65, -glare_dot));
        let core = quartz_ring(rim_dist, sqrt(scale), glare_taper) * sqrt(max(glare_taper, 0.0));
        // Continuous unified thin white specular inner rim across ALL 4 edges
        // (stronger on top/bottom via glare_taper, still crisp down both sides).
        let side_whisper = quartz_ring(rim_dist, sqrt(scale), 0.72) * 0.34;
        let wet_w = max(1.1 * scale, refraction_band * 0.10);
        let wet_mask = smoothstep(-0.35, 0.35, rim_dist);
        let wet_sheen = wet_mask * exp(-max(rim_dist, 0.0) / wet_w) * 0.13 * glare_taper * glare_taper;
        // Match both value and slope of the flat interior before the fast path.
        let taper = select(1.0 - smoothstep(0.25 * end_of_bevel, end_of_bevel, dist_from_side),
            1.0, full_area_lens);
        let roll = exp(-dist_from_side / max(1.0, 0.18 * shortest_side)) * taper;
        let soft_light = mix(0.006, 0.064, smoothstep(-0.8, 0.9, -bevel_dir.y));
        out_rgb += (vec3<f32>(1.0) - out_rgb) * soft_light * roll * u.specular_strength;
        let spec = clamp((max(core, side_whisper) + wet_sheen) * side * edge_opacity * u.specular_strength, 0.0, 0.90);
        out_rgb = vec3<f32>(1.0) - (vec3<f32>(1.0) - clamp(out_rgb, vec3<f32>(0.0), vec3<f32>(1.0))) * (1.0 - spec);
    }

    if (round_button) {
        let depth = dist_from_side / max(1.0, 0.052 * shortest_side);
        let bevel = depth * exp(1.0 - depth);
        let side = abs(dir.x);
        out_rgb *= 1.0 - bevel * (0.045 + 0.09 * side);
        out_rgb += (vec3<f32>(1.0) - out_rgb) * 0.065 * exp(-depth * 1.8) * (1.0 - side);
    }
    if (u.dock_lens > 0.5) {
        // At 2x the dark outline is one physical sample, not one logical point.
        // The vertical edge absorbs light while horizontal faces reflect it.
        let side = smoothstep(0.04, 0.96, abs(dir.x));
        let line = 1.0 - smoothstep(0.45, 1.45, dist_from_side);
        let shoulder = exp(-dist_from_side / max(1.0, 2.25 * scale));
        // The rolled inner wall attenuates the transmitted scene just beyond
        // the polished lip. Use distance to the curved contour, not UV bands.
        let wall = dist_from_side / (2.25 * scale);
        let trough = wall * wall * exp(2.0 - 2.0 * wall);
        let absorption = mix(0.28, 0.46, side) * line + 0.14 * side * trough;
        out_rgb *= 1.0 - absorption;
        let bounce = side * (1.0 - line) * shoulder * shoulder * 0.071;
        out_rgb += (vec3<f32>(1.0) - out_rgb) * bounce;
    } else if (u.edge_shadow > 0.001) {
        let outer_dark = 1.0 - smoothstep(0.55 * scale, 1.15 * scale, dist_from_side);
        let dark_dir_w = mix(0.68, 1.0, glare_taper);
        let dark_boost = mix(1.0, 1.45, smoothstep(0.45, 0.90, local_luma));
        out_rgb *= 1.0 - clamp(0.52 * u.edge_shadow * dark_boost * dark_dir_w, 0.0, 0.85) * outer_dark;
    }

    out_rgb = mix(source_color.rgb, clamp(out_rgb, vec3<f32>(0.0), vec3<f32>(1.0)), u.opacity_factor);
    out_rgb = clamp(out_rgb + vec3<f32>(ign_dither(actor_px) * (1.5 / 255.0) + _abi_keep), vec3<f32>(0.0), vec3<f32>(1.0));

    let final_opacity = edge_opacity * mix(source_color.a, bg_color.a, u.opacity_factor);
    return vec4<f32>(out_rgb * final_opacity, final_opacity);
}
