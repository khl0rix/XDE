// One antialiased mask, with a highlight weighted by existing surface coverage.
struct RoundedWindowParams {
    bounds_left: f32,
    bounds_top: f32,
    bounds_right: f32,
    bounds_bottom: f32,
    clip_radius: f32,
    border_width: f32,
    exponent: f32,
    pixel_step_x: f32,
    pixel_step_y: f32,
    border_r: f32,
    border_g: f32,
    border_b: f32,
    border_a: f32,
    scale_factor: f32,
    pad_b: f32,
    pad_c: f32,
};

@group(0) @binding(0) var src_tex: texture_2d<f32>;
@group(0) @binding(1) var src_samp: sampler;
@group(0) @binding(2) var<uniform> u: RoundedWindowParams;

fn continuous_rounded_sdf(pos: vec2<f32>, b_min: vec2<f32>, b_max: vec2<f32>, radius: f32, exp_n: f32) -> f32 {
    let half_size = max((b_max - b_min) * 0.5, vec2<f32>(0.5));
    let center = (b_min + b_max) * 0.5;
    let r = clamp(radius, 0.0, min(half_size.x, half_size.y));
    let p = abs(pos - center) - half_size + vec2<f32>(r);
    let m = max(p, vec2<f32>(0.0));
    if (r <= 0.001 || exp_n <= 2.05) {
        return length(m) + min(max(p.x, p.y), 0.0) - r;
    }
    if (m.x > 0.0 && m.y > 0.0) {
        let p_norm = pow(pow(m.x, exp_n) + pow(m.y, exp_n), 1.0 / exp_n);
        let gx = pow(m.x / p_norm, exp_n - 1.0);
        let gy = pow(m.y / p_norm, exp_n - 1.0);
        let grad_len = max(length(vec2<f32>(gx, gy)), 0.5);
        return (p_norm - r) / grad_len;
    }
    return (m.x + m.y) + min(max(p.x, p.y), 0.0) - r;
}

@fragment
fn fs_main(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
    let scale = max(u.scale_factor, 1.0);
    let px_w = 1.0 / scale; // Exact 1 physical pixel in logical actor units
    let pos = uv / max(vec2<f32>(u.pixel_step_x, u.pixel_step_y), vec2<f32>(1.0e-6));
    let b_min = vec2<f32>(u.bounds_left, u.bounds_top);
    let b_max = vec2<f32>(u.bounds_right, u.bounds_bottom);

    let outer_d = continuous_rounded_sdf(pos, b_min, b_max, u.clip_radius, u.exponent);
    let outer_cov = 1.0 - smoothstep(-px_w * 0.5, px_w * 0.5, outer_d);
    if (outer_cov <= 0.0001) {
        return vec4<f32>(0.0);
    }

    let color = textureSample(src_tex, src_samp, uv);
    var out_color = color;

    if (u.border_width > 0.01 && u.border_a > 0.001) {
        // Distance strictly inward from the single unified continuous outer contour!
        // Also gate by local surface opacity (current pixel + 1px inward toward window center)
        // so Electron/Chromium transparent outer padding NEVER gets a floating hairline in mid-air,
        // while real translucent GTK glass & opaque windows keep 100% unbroken uniform borders.
        let dist_in = -outer_d;
        let center = (b_min + b_max) * 0.5;
        let to_center = center - pos;
        let to_len = max(length(to_center), 1.0e-4);
        let step_uv = (to_center / to_len) * vec2<f32>(u.pixel_step_x, u.pixel_step_y);
        let inner_a = textureSample(src_tex, src_samp, clamp(uv + step_uv, vec2<f32>(0.0), vec2<f32>(1.0))).a;
        let content_cov = smoothstep(0.28, 0.62, min(color.a, inner_a));

        // Unified dual optical perimeter rim inside the single alpha silhouette:
        //   1) outer 1px dark hairline (fine black shadow rim)
        //   2) inner 1px luminous white specular hairline (brighter toward top)
        let side = clamp((pos.y - b_min.y) / max(1.0, b_max.y - b_min.y), 0.0, 1.0);
        let outer_dark_band = 1.0 - smoothstep(0.35, 1.15, dist_in / px_w);
        let inner_white_band = smoothstep(0.65, 1.25, dist_in / px_w)
            * (1.0 - smoothstep(1.65, 2.35, dist_in / px_w));
        let light = mix(1.0, 0.48, side);
        let ink = vec3<f32>(u.border_r, u.border_g, u.border_b);
        let dark_w = clamp(u.border_width * u.border_a * 0.95 * outer_dark_band * content_cov, 0.0, 0.48);
        let white_w = clamp(u.border_width * u.border_a * light * inner_white_band * content_cov, 0.0, 0.48);
        var rim_rgb = mix(color.rgb, vec3<f32>(0.0), dark_w);
        rim_rgb = mix(rim_rgb, ink * color.a, white_w);
        out_color = vec4<f32>(rim_rgb, color.a);
    }

    return out_color * outer_cov;
}
