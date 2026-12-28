// XDE Liquid Glass v2 — Dual Kawase Downsample (WGSL)
// Validated & transpiled by Naga 30 at build time to both Cogl GLSL and SPIR-V.

struct KawaseDownParams {
    halfpixel_x: f32,
    halfpixel_y: f32,
    region_w: f32,
    region_h: f32,
    clamp_min_x: f32,
    clamp_min_y: f32,
    clamp_max_x: f32,
    clamp_max_y: f32,
};

@group(0) @binding(0) var src_tex: texture_2d<f32>;
@group(0) @binding(1) var src_samp: sampler;
@group(0) @binding(2) var<uniform> u: KawaseDownParams;

fn sample_clamped(uv: vec2<f32>) -> vec4<f32> {
    let clamped = clamp(uv, vec2<f32>(u.clamp_min_x, u.clamp_min_y), vec2<f32>(u.clamp_max_x, u.clamp_max_y));
    return textureSample(src_tex, src_samp, clamped);
}

@fragment
fn fs_main(@location(0) in_uv: vec2<f32>) -> @location(0) vec4<f32> {
    let uv = in_uv * vec2<f32>(u.region_w, u.region_h);
    let hp = vec2<f32>(u.halfpixel_x, u.halfpixel_y) * 2.0;

    var sum = sample_clamped(uv) * 4.0;
    sum += sample_clamped(uv - hp);
    sum += sample_clamped(uv + hp);
    sum += sample_clamped(uv + vec2<f32>(hp.x, -hp.y));
    sum += sample_clamped(uv - vec2<f32>(hp.x, -hp.y));
    return sum * 0.125;
}
