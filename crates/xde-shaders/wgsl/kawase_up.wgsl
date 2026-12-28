// XDE Liquid Glass v2 — Dual Kawase Upsample (WGSL)
// Validated & transpiled by Naga 30 at build time to both Cogl GLSL and SPIR-V.

struct KawaseUpParams {
    halfpixel_x: f32,
    halfpixel_y: f32,
    level_blend: f32,
    _pad_a: f32,
    src_w: f32,
    src_h: f32,
    src_min_x: f32,
    src_min_y: f32,
    src_max_x: f32,
    src_max_y: f32,
    orig_w: f32,
    orig_h: f32,
    orig_min_x: f32,
    orig_min_y: f32,
    orig_max_x: f32,
    orig_max_y: f32,
};

@group(0) @binding(0) var src_tex: texture_2d<f32>;
@group(0) @binding(1) var src_samp: sampler;
@group(0) @binding(2) var orig_tex: texture_2d<f32>;
@group(0) @binding(3) var orig_samp: sampler;
@group(0) @binding(4) var<uniform> u: KawaseUpParams;

fn sample_src(uv: vec2<f32>) -> vec4<f32> {
    let clamped = clamp(uv, vec2<f32>(u.src_min_x, u.src_min_y), vec2<f32>(u.src_max_x, u.src_max_y));
    return textureSample(src_tex, src_samp, clamped);
}

fn sample_orig(uv: vec2<f32>) -> vec4<f32> {
    let clamped = clamp(uv, vec2<f32>(u.orig_min_x, u.orig_min_y), vec2<f32>(u.orig_max_x, u.orig_max_y));
    return textureSample(orig_tex, orig_samp, clamped);
}

@fragment
fn fs_main(@location(0) in_uv: vec2<f32>) -> @location(0) vec4<f32> {
    let uv = in_uv * vec2<f32>(u.src_w, u.src_h);
    let hp = vec2<f32>(u.halfpixel_x, u.halfpixel_y);

    var sum = sample_src(uv - hp);
    sum += sample_src(uv + hp);
    sum += sample_src(uv + vec2<f32>(hp.x, -hp.y));
    sum += sample_src(uv - vec2<f32>(hp.x, -hp.y));
    var color = sum * 0.25;

    if (u.level_blend < 0.999) {
        let orig = sample_orig(in_uv * vec2<f32>(u.orig_w, u.orig_h));
        color = mix(orig, color, u.level_blend);
    }
    return color;
}
