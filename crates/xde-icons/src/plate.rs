//! Optical sizing and adaptive backplates. The common mask is applied once, after compositing.
use super::*;

/// Use the visible boundary to choose a contrast polarity. Faint drop shadows
/// must not turn a white glyph into a dark one, or inflate its bounding box.
fn palette(img: &RgbaImage) -> ([f32; 3], bool) {
    let mut color = [0.; 3];
    let mut mass = 0.;
    let mut edge = 0.;
    let mut light = 0.;
    for (x, y, p) in img.enumerate_pixels() {
        if p[3] < 100 {
            continue;
        }
        let rgb = [p[0] as f32, p[1] as f32, p[2] as f32];
        let l = (rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722) / 255.;
        let chroma = rgb[0].max(rgb[1]).max(rgb[2]) - rgb[0].min(rgb[1]).min(rgb[2]);
        let weight = 0.1 + chroma / 255.;
        mass += weight;
        for c in 0..3 {
            color[c] += weight * rgb[c];
        }
        if x == 0
            || y == 0
            || x + 1 == img.width()
            || y + 1 == img.height()
            || [(x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)]
                .iter()
                .any(|&(a, b)| img.get_pixel(a, b)[3] < 100)
        {
            light += l;
            edge += 1.;
        }
    }
    (color.map(|v| v / mass.max(1.)), light > edge * 0.53)
}

pub(super) fn render(src: &RgbaImage, style: IconStyle) -> (RgbaImage, &'static str) {
    render_app(src, style, "")
}

pub(super) fn render_app(src: &RgbaImage, style: IconStyle, id: &str) -> (RgbaImage, &'static str) {
    if !src.pixels().any(|p| p[3] >= 56) {
        return (fallback(style), "fallback");
    }
    let solid = trim_by_alpha(src, 120);
    let full = detect_full_bleed(&solid) && opaque_coverage(&solid, 160) > 0.86;
    let glyph = if full { solid } else { trim_by_alpha(src, 56) };
    let (tint, dark) = palette(&glyph);
    let settings = matches!(id, "org.gnome.Settings.desktop" | "gnome-control-center.desktop");
    let mut canvas = RgbaImage::from_fn(CANVAS, CANVAS, |_, y| {
        let t = y as f32 / CANVAS as f32;
        let mut px = [255; 4];
        for i in 0..3 {
            let v = if settings {
                // A neutral graphite plate keeps the silver gear legible.
                154. - t * 48.
            } else if dark {
                31. - t * 13. + tint[i] * 0.085
            } else {
                229. - t * 14. + tint[i] * 0.103
            };
            px[i] = v.round() as u8;
        }
        Rgba(px)
    });
    let circle = !full && is_circular_icon(&glyph);
    let (w, h) = glyph.dimensions();
    let density = opaque_coverage(&glyph, 128);
    let span = if full {
        BOX_SIZE as f32
    } else if circle {
        184.
    } else {
        (198. - density * 39.).clamp(168., 193.)
    };
    let scale = span / (w.max(h).max(1) as f32);
    let (nw, nh) = if full {
        (BOX_SIZE, BOX_SIZE)
    } else {
        (
            ((w as f32 * scale).round() as u32).max(1),
            ((h as f32 * scale).round() as u32).max(1),
        )
    };
    // Filter premultiplied channels to keep hidden RGB out of the edge fringe.
    let mut glyph = glyph;
    for p in glyph.pixels_mut() {
        for c in 0..3 {
            p[c] = ((p[c] as u16 * p[3] as u16 + 127) / 255) as u8;
        }
    }
    let fitted = image::imageops::resize(&glyph, nw, nh, FilterType::Lanczos3);
    let (mut mx, mut my, mut weight) = (0., 0., 0.);
    for (x, y, p) in fitted.enumerate_pixels() {
        let a = p[3] as f32 / 255.;
        mx += a * x as f32;
        my += a * y as f32;
        weight += a;
    }
    let center = |n: u32, m: f32| {
        let correction = if full || circle || weight == 0. {
            0.
        } else {
            (((n - 1) as f32 * 0.5 - m / weight) * 0.35).clamp(-6., 6.)
        };
        ((CANVAS - n) as f32 * 0.5 + correction).round() as u32
    };
    let (ox, oy) = (center(nw, mx), center(nh, my));
    for (x, y, p) in fitted.enumerate_pixels() {
        let dst = canvas.get_pixel_mut(ox + x, oy + y);
        // Extend a pre-rounded tile's edge under the common mask. Otherwise
        // its transparent corners expose a second, contrasting backplate.
        if full && p[3] < 250 {
            for step in 1..=32 {
                let ix = (x * (32 - step) + nw / 2 * step) / 32;
                let iy = (y * (32 - step) + nh / 2 * step) / 32;
                let sample = fitted.get_pixel(ix, iy);
                if sample[3] >= 250 {
                    dst.0[..3].copy_from_slice(&sample.0[..3]);
                    break;
                }
            }
        }
        for c in 0..3 {
            dst[c] = p[c]
                .min(p[3])
                .saturating_add(((dst[c] as u16 * (255 - p[3]) as u16 + 127) / 255) as u8);
        }
    }
    let mode = if full {
        "full-bleed"
    } else if circle {
        "circle-plate"
    } else if dark {
        "plate-dark"
    } else {
        "plate-light"
    };
    (apply_liquid_glass_optics(&canvas, style), mode)
}

/// A neutral four-tile application mark for missing or undecodable sources.
pub(super) fn fallback(style: IconStyle) -> RgbaImage {
    let base = RgbaImage::from_fn(CANVAS, CANVAS, |x, y| {
        let q = |v: u32| ((v as f32 - 127.5).abs() - 39.).abs();
        let d = (q(x) - 19.).max(0.).hypot((q(y) - 19.).max(0.));
        if d < 13. {
            Rgba([245, 249, 255, 255])
        } else {
            Rgba([54, 112, 208 - (y / 5) as u8, 255])
        }
    });
    apply_liquid_glass_optics(&base, style)
}
