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
        let step_uv = (to_center / to_len) * px_w * vec2<f32>(u.pixel_step_x, u.pixel_step_y);
        let inner_a = textureSample(src_tex, src_samp, clamp(uv + step_uv, vec2<f32>(0.0), vec2<f32>(1.0))).a;
        let content_cov = smoothstep(0.28, 0.62, min(color.a, inner_a));

        // Authentic macOS 27 Finder dual-layer window hairline (physical-pixel-anchored):
        //  1) Outermost 1 physical px dark hairline framing the window against dark, bright & overlapping surfaces.
        //  2) Inset 1-1.5 physical px subtle luminous inner catchlight on dark windows (subtle on light windows).
        let dist_phys = dist_in * scale;
        let px_unit = mix(1.0, scale, 0.25);
        let y = clamp((pos.y - b_min.y) / max(1.0, b_max.y - b_min.y), 0.0, 1.0);
        let luma = dot(color.rgb, vec3<f32>(0.2126, 0.7152, 0.0722)) / max(color.a, 0.001);
        let is_light = smoothstep(0.45, 0.85, luma);

        let dark_band = 1.0 - smoothstep(0.35, 1.15 * px_unit, dist_phys);
        let dark_w = dark_band * content_cov * mix(0.46, 0.20, is_light) * clamp(u.border_a * 2.4, 0.30, 0.56);
        var rim_rgb = mix(color.rgb, vec3<f32>(0.0), dark_w);

        let inner_d = dist_phys - 0.88 * px_unit;
        let light_band = smoothstep(-0.28, 0.35, inner_d) * (1.0 - smoothstep(0.65 * px_unit, 1.55 * px_unit, inner_d));
        let light_ink = vec3<f32>(u.border_r, u.border_g, u.border_b) * (1.0 - is_light);
        let light_w = light_band * content_cov * mix(1.0, 0.62, y) * (u.border_a * 0.78) * (1.0 - is_light * 0.72);
        rim_rgb = mix(rim_rgb, light_ink * color.a, light_w);
        out_color = vec4<f32>(rim_rgb, color.a);
    }

    return out_color * outer_cov;
}
