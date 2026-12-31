// XDE Analytic Gaussian Window Drop Shadow (WGSL)
// Baked 1:1 from `rounded-window-corners@fxgn` (`clip_shadow.frag`, Evan Wallace closed-form
// separable Gaussian integral) + upgraded with recording-fitted squircle (`p = 3.09`) hollow
// interior cutout so translucent glass windows NEVER get darkened inside!
// Runs directly as a zero-FBO ClutterPipelineNode behind MetaWindowActor (0 extra VRAM).

struct WindowShadowParams {
    quad_w: f32,
    quad_h: f32,
    inner_left: f32,
    inner_top: f32,
    inner_right: f32,
    inner_bottom: f32,
    inner_radius: f32,
    exponent: f32,
    shadow_left: f32,
    shadow_top: f32,
    shadow_right: f32,
    shadow_bottom: f32,
    shadow_radius: f32,
    shadow_sigma: f32,
    shadow_opacity: f32,
    scale_factor: f32,
};

@group(0) @binding(0) var<uniform> u: WindowShadowParams;

fn erf2(x: vec2<f32>) -> vec2<f32> {
    let s = sign(x);
    let a = abs(x);
    var t = 1.0 + (0.278393 + (0.230389 + 0.078108 * (a * a)) * a) * a;
    t = t * t;
    return s - s / (t * t);
}

fn rounded_box_shadow_x(x: f32, y: f32, sigma: f32, corner: f32, half_size: vec2<f32>) -> f32 {
    let delta = min(half_size.y - corner - abs(y), 0.0);
    let curved = half_size.x - corner + sqrt(max(0.0, corner * corner - delta * delta));
    let integral = 0.5 + 0.5 * erf2((vec2<f32>(x) + vec2<f32>(-curved, curved)) * (0.70710678 / sigma));
    return integral.y - integral.x;
}

fn rounded_box_shadow(r_min: vec2<f32>, r_max: vec2<f32>, pt: vec2<f32>, sigma: f32, corner: f32) -> f32 {
    let center = 0.5 * (r_min + r_max);
    let half_size = max(0.5 * (r_max - r_min), vec2<f32>(0.5));
    let r = clamp(corner, 0.0, max(0.0, min(half_size.x, half_size.y) - 0.01));
    let p = pt - center;

    let low = p.y - half_size.y;
    let high = p.y + half_size.y;
    let start_y = clamp(-3.5 * sigma, low, high);
    let end_y = clamp(3.5 * sigma, low, high);
    let span = end_y - start_y;
    if (span <= 0.0001) {
        return 0.0;
    }

    let step_sz = span / 6.0;
    var y = start_y + step_sz * 0.5;
    var val = 0.0;
    let inv_norm = 0.39894228 / sigma;
    let inv_two_sigma_sq = -0.5 / (sigma * sigma);

    for (var i = 0; i < 6; i = i + 1) {
        let weight = exp(y * y * inv_two_sigma_sq) * inv_norm;
        val = val + rounded_box_shadow_x(p.x, p.y - y, sigma, r, half_size) * weight * step_sz;
        y = y + step_sz;
    }
    return clamp(val, 0.0, 1.0);
}

fn continuous_inner_sdf(pos: vec2<f32>, b_min: vec2<f32>, b_max: vec2<f32>, radius: f32, exp_n: f32) -> f32 {
    let half_size = max((b_max - b_min) * 0.5, vec2<f32>(0.5));
    let center = (b_min + b_max) * 0.5;
    let continuous_mul = select(1.0, 1.44, exp_n > 2.05);
    let r = clamp(radius * continuous_mul, 0.0, min(half_size.x, half_size.y));
    let p = abs(pos - center) - half_size + vec2<f32>(r);
    let m = max(p, vec2<f32>(0.0));
    if (r <= 0.001 || exp_n <= 2.05) {
        return length(m) + min(max(p.x, p.y), 0.0) - r;
    }
    if (m.x > 0.0 && m.y > 0.0) {
        let p_norm = pow(pow(m.x, exp_n) + pow(m.y, exp_n), 1.0 / exp_n);
        let gx = pow(m.x / p_norm, exp_n - 1.0);
        let gy = pow(m.y / p_norm, exp_n - 1.0);
        let grad_len = length(vec2<f32>(gx, gy));
        let denom = mix(1.0, grad_len, smoothstep(0.0, 0.45, p_norm / max(r, 1.0e-4)));
        return (p_norm - r) / max(denom, 0.1);
    }
    return (m.x + m.y) + min(max(p.x, p.y), 0.0) - r;
}

@fragment
fn fs_main(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
    if (u.shadow_opacity <= 0.001) {
        return vec4<f32>(0.0);
    }
    let scale = max(u.scale_factor, 1.0);
    let px_w = 1.0 / scale;
    let p = uv * vec2<f32>(u.quad_w, u.quad_h);

    let in_min = vec2<f32>(u.inner_left, u.inner_top);
    let in_max = vec2<f32>(u.inner_right, u.inner_bottom);
    let d_inner = continuous_inner_sdf(p, in_min, in_max, u.inner_radius, u.exponent);

    // Strictly hollow interior cutout matching Apple continuous squircle (zero bleed inside glass!)
    let outside_mask = smoothstep(-px_w * 0.45, px_w * 0.55, d_inner);
    if (outside_mask <= 0.0001) {
        return vec4<f32>(0.0);
    }

    let sigma = max(u.shadow_sigma, 0.75);
    let sh_min = vec2<f32>(u.shadow_left, u.shadow_top);
    let sh_max = vec2<f32>(u.shadow_right, u.shadow_bottom);
    let main_shadow = rounded_box_shadow(sh_min, sh_max, p, sigma, u.shadow_radius);

    // Subtle macOS elevation contact rim right under the window perimeter
    let contact_shadow = rounded_box_shadow(
        in_min + vec2<f32>(0.0, 1.0),
        in_max + vec2<f32>(0.0, 1.0),
        p,
        2.2,
        u.inner_radius * 1.06,
    ) * 0.14;

    // Smooth outer safety feather over outermost 8px of the shadow quad so blur never hard-clips
    let edge_dist = min(min(p.x, u.quad_w - p.x), min(p.y, u.quad_h - p.y));
    let outer_feather = smoothstep(0.0, 8.0, edge_dist);

    // Clean 1-physical-px exterior dark framing line strictly outside the continuous contour
    // (Yadokari `overWindow` & macOS 27 Finder parity: crisp separation on both dark & white surfaces).
    let line_w = max(px_w, 0.5);
    let hair_cov = (1.0 - smoothstep(0.0, line_w * 1.15, d_inner)) * outside_mask;
    let hair_alpha = hair_cov * clamp(0.18 + u.shadow_opacity * 0.92, 0.18, 0.44) * outer_feather;

    let sh_alpha = clamp((main_shadow + contact_shadow * (1.0 - main_shadow)) * u.shadow_opacity, 0.0, 1.0)
                 * outside_mask * outer_feather;
    let alpha = 1.0 - (1.0 - sh_alpha) * (1.0 - hair_alpha);

    return vec4<f32>(0.0, 0.0, 0.0, alpha);
}
