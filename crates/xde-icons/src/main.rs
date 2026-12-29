//! XDE adaptive application icons. All finishes share the same continuous silhouette.
mod plate;
use plate::render as render_squircle_icon;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::env;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Instant;

use anyhow::{Context, Result};
use clap::Parser;
use image::imageops::FilterType;
use image::{Rgba, RgbaImage};
use rayon::prelude::*;
use sha2::{Digest, Sha256};

const ALGO_VERSION: &str = "v12-xde-adaptive-plate";
const CANVAS: u32 = 256;
const MARGIN: u32 = 7;
const BOX_SIZE: u32 = CANVAS - 2 * MARGIN; // 242
const SQUIRCLE_CX: f32 = CANVAS as f32 / 2.0;
const SQUIRCLE_CY: f32 = CANVAS as f32 / 2.0;
const SQUIRCLE_HALF: f32 = 117.5;
// XDE tuning inspired by One UI: bowed sides with continuous corners.
const SQUIRCLE_EXP: f32 = 2.72;

const THEME_ORDER: &[&str] = &[
    "Yaru-blue-dark",
    "Yaru",
    "hicolor",
    "Adwaita",
    "Papirus",
    "Papirus-Dark",
    "HighContrast",
];

const SIZE_DIRS: &[&str] = &[
    "scalable/apps",
    "512x512/apps",
    "256x256/apps",
    "128x128/apps",
    "96x96/apps",
    "64x64/apps",
    "48x48/apps",
    "scalable/status",
    "256x256/status",
    "scalable/devices",
    "256x256/devices",
    "scalable/categories",
    "256x256/categories",
    "128x128/categories",
];

const EXTS: &[&str] = &["svg", "png", "webp"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IconStyle {
    Default,
    Dark,
    Clear,
    Tinted,
}

impl IconStyle {
    fn from_str(s: &str) -> Self {
        match s.to_ascii_lowercase().as_str() {
            "dark" => Self::Dark,
            "clear" => Self::Clear,
            "tinted" => Self::Tinted,
            _ => Self::Default,
        }
    }
    fn as_str(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::Dark => "dark",
            Self::Clear => "clear",
            Self::Tinted => "tinted",
        }
    }
}

/// Tinted-style colour (linear-ish sRGB 0..1), set once from `--tint-color`
/// before any rendering. Defaults to the XDE accent blue (#0a74df, matching
/// themes/metrics.json) when the caller passes nothing usable.
static TINT_COLOR: OnceLock<[f32; 3]> = OnceLock::new();

fn tint_color() -> [f32; 3] {
    *TINT_COLOR.get_or_init(|| [0x0a as f32 / 255.0, 0x74 as f32 / 255.0, 0xdf as f32 / 255.0])
}

/// Accepts `#rgb`, `#rrggbb`, a GNOME accent-colour name (what
/// `org.gnome.desktop.interface accent-color` reports) or a macOS tint name.
fn parse_tint_color(raw: &str) -> Option<[f32; 3]> {
    let named = match raw.trim().to_ascii_lowercase().as_str() {
        "blue" => Some(0x3584e4),
        "teal" => Some(0x2190a4),
        "green" => Some(0x3a944a),
        "yellow" => Some(0xc88800),
        "orange" => Some(0xed5b00),
        "red" => Some(0xe62d42),
        "pink" => Some(0xd56199),
        "purple" | "indigo" => Some(0x9141ac),
        "slate" | "gray" | "grey" => Some(0x6f8396),
        "mint" => Some(0x00c7be),
        "cyan" => Some(0x64d2ff),
        "brown" => Some(0xa2845e),
        _ => None,
    };
    let hex = match named {
        Some(v) => v,
        None => {
            let digits = raw.trim().strip_prefix('#')?;
            let expanded;
            let digits = if digits.len() == 3 {
                expanded = digits.chars().flat_map(|c| [c, c]).collect::<String>();
                &expanded
            } else {
                digits
            };
            if digits.len() != 6 {
                return None;
            }
            u32::from_str_radix(digits, 16).ok()?
        }
    };
    Some([
        ((hex >> 16) & 0xff) as f32 / 255.0,
        ((hex >> 8) & 0xff) as f32 / 255.0,
        (hex & 0xff) as f32 / 255.0,
    ])
}

#[derive(Parser, Debug)]
#[command(
    name = "xde-icons",
    about = "Parallel Rust macOS 27 Carved-Glass squircle icon builder"
)]
struct Cli {
    /// Icon cache directory (defaults to $MACOS_ICON_DIR or ~/.cache/xde/app-icons)
    #[arg(long)]
    dir: Option<PathBuf>,

    /// Optional read-only source directory for a packaged icon set.
    #[arg(long)]
    sources: Option<PathBuf>,

    /// Icon finish style: default | dark | clear | tinted
    #[arg(long, default_value = "default")]
    style: String,

    /// Tinted-style colour: #rrggbb or an accent name (blue, teal, …).
    /// Empty/unparseable falls back to the XDE accent blue.
    #[arg(long, default_value = "")]
    tint_color: String,

    /// Force re-rendering all icons even if hashes match
    #[arg(long)]
    force: bool,

    /// Prune unreferenced .png cache files not in index.json
    #[arg(long)]
    prune_orphans: bool,
}

#[derive(Clone, Copy)]
struct LutEntry {
    x: u32,
    y: u32,
    cov: u8,
    rim_ring: f32,
    meniscus: f32,
    groove: f32,
    outer_dark: f32,
    dome_mul: f32,
    dome_sheen: f32,
    rx: f32,
    ry: f32,
}

#[inline]
fn smoothstep(e0: f32, e1: f32, x: f32) -> f32 {
    let t = ((x - e0) / (e1 - e0).max(1e-6)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

#[inline]
fn superellipse_sdf(px: f32, py: f32) -> (f32, f32, f32) {
    let dx = px - SQUIRCLE_CX;
    let dy = py - SQUIRCLE_CY;
    let ax = dx.abs() / SQUIRCLE_HALF;
    let ay = dy.abs() / SQUIRCLE_HALF;
    if ax < 1e-6 && ay < 1e-6 {
        return (SQUIRCLE_HALF, 0.0, -1.0);
    }
    let f = (ax.powf(SQUIRCLE_EXP) + ay.powf(SQUIRCLE_EXP)).powf(1.0 / SQUIRCLE_EXP);
    let gu = if ax > 1e-7 {
        (ax / f).powf(SQUIRCLE_EXP - 1.0)
    } else {
        0.0
    };
    let gv = if ay > 1e-7 {
        (ay / f).powf(SQUIRCLE_EXP - 1.0)
    } else {
        0.0
    };
    let glen = gu.hypot(gv).max(1e-6);
    let d = (1.0 - f) / glen * SQUIRCLE_HALF;
    let nx = (gu / glen).copysign(dx);
    let ny = (gv / glen).copysign(dy);
    (d, nx, ny)
}

fn optics_lut() -> &'static [LutEntry] {
    static LUT: OnceLock<Vec<LutEntry>> = OnceLock::new();
    LUT.get_or_init(|| {
        let sub4 = [-0.375f32, -0.125, 0.125, 0.375];
        let sub2 = [-0.25f32, 0.25];
        let (l1x, l1y) = (-0.56f32, -0.828f32);
        let (l2x, l2y) = (0.56f32, 0.828f32);
        let inv_half = 1.0 / SQUIRCLE_HALF;

        (0..CANVAS)
            .into_par_iter()
            .flat_map_iter(|y| {
                let ny_u = (y as f32 + 0.5 - SQUIRCLE_CY) * inv_half;
                let vert_t = ((ny_u + 1.0) * 0.5).clamp(0.0, 1.0);
                let dome_mul = 1.0 + 0.048 * (1.0 - vert_t).powf(1.6) - 0.068 * vert_t.powf(1.45);
                let sheen_v = 1.0 - smoothstep(0.22, 0.90, vert_t);
                let dy_s = (ny_u + 0.54) * 1.15;
                let dy_s2 = dy_s * dy_s;

                let mut row = Vec::with_capacity(CANVAS as usize);
                for x in 0..CANVAS {
                    let (dc, nxc, nyc) = superellipse_sdf(x as f32 + 0.5, y as f32 + 0.5);
                    let cov: u8 = if dc < -1.5 {
                        0
                    } else if dc >= 1.5 {
                        255
                    } else {
                        let mut hits = 0u32;
                        for oy in sub4 {
                            for ox in sub4 {
                                let (ds, _, _) =
                                    superellipse_sdf(x as f32 + 0.5 + ox, y as f32 + 0.5 + oy);
                                if ds >= 0.0 {
                                    hits += 1;
                                }
                            }
                        }
                        ((hits as f32) * 255.0 / 16.0).round() as u8
                    };
                    if cov == 0 {
                        continue;
                    }

                    let (rim_ring, meniscus, groove, outer_dark) = if dc < 44.0 {
                        let mut rim_acc = 0.0f32;
                        let mut men_acc = 0.0f32;
                        let mut grv_acc = 0.0f32;
                        let mut od_acc = 0.0f32;
                        let samples: &[f32] = if dc < 20.0 { &sub2 } else { &[0.0] };
                        for &oy in samples {
                            for &ox in samples {
                                let (mut d, nx, ny) = if ox == 0.0 && oy == 0.0 {
                                    (dc, nxc, nyc)
                                } else {
                                    superellipse_sdf(x as f32 + 0.5 + ox, y as f32 + 0.5 + oy)
                                };
                                if d < 0.0 {
                                    d = 0.0;
                                }
                                let k1 = (nx * l1x + ny * l1y).max(0.0);
                                let k2 = (nx * l2x + ny * l2y).max(0.0);
                                let k_top = (-ny).max(0.0);
                                let k_bot = ny.max(0.0);

                                let spec_dir = (0.09
                                    + 0.62 * k1.powf(1.75)
                                    + 0.24 * k_top.powf(2.2)
                                    + 0.44 * k2.powf(1.9)
                                    + 0.14 * k_bot.powf(2.4))
                                .min(1.0);

                                let ring_in = smoothstep(0.0, 0.85, d);
                                let ring_out = 1.0 - smoothstep(2.4, 5.8, d);
                                rim_acc += ring_in * ring_out * spec_dir;

                                let men_taper = 1.0 - smoothstep(26.0, 44.0, d);
                                men_acc += ((-(d - 0.6).max(0.0) / 13.5).exp()
                                    * smoothstep(0.0, 1.2, d)
                                    * men_taper
                                    * (0.06
                                        + 0.94
                                            * (0.72 * k1.powf(1.6)
                                                + 0.42 * k2.powf(1.8)
                                                + 0.16 * k_top.powf(2.0))))
                                .min(1.0);

                                grv_acc += smoothstep(4.0, 7.5, d)
                                    * (1.0 - smoothstep(9.0, 17.0, d))
                                    * (0.25 + 0.75 * (ny * 0.75 + nx * 0.35).max(0.0));
                                od_acc += 1.0 - smoothstep(0.35, 1.7, d);
                            }
                        }
                        let inv_n = 1.0 / ((samples.len() * samples.len()) as f32);
                        (
                            rim_acc * inv_n,
                            men_acc * inv_n,
                            grv_acc * inv_n,
                            od_acc * inv_n,
                        )
                    } else {
                        (0.0, 0.0, 0.0, 0.0)
                    };

                    let nx_u = (x as f32 + 0.5 - SQUIRCLE_CX) * inv_half;
                    let dx_s = (nx_u + 0.38) * 0.85;
                    let dome_sheen = (-(dx_s * dx_s + dy_s2) * 2.0).exp() * 0.08 * sheen_v;
                    let refract_amt = (1.0 - smoothstep(0.8, 13.5, dc.max(0.0))) * 2.4;
                    let rx = (x as f32 - nxc * refract_amt).clamp(0.0, CANVAS as f32 - 1.001);
                    let ry = (y as f32 - nyc * refract_amt).clamp(0.0, CANVAS as f32 - 1.001);

                    row.push(LutEntry {
                        x,
                        y,
                        cov,
                        rim_ring,
                        meniscus,
                        groove,
                        outer_dark,
                        dome_mul,
                        dome_sheen,
                        rx,
                        ry,
                    });
                }
                row
            })
            .collect()
    })
}

#[inline]
fn bilinear_sample(img: &RgbaImage, fx: f32, fy: f32) -> [f32; 4] {
    let x0 = (fx as u32).min(CANVAS - 2);
    let y0 = (fy as u32).min(CANVAS - 2);
    let tx = fx - x0 as f32;
    let ty = fy - y0 as f32;
    let c00 = img.get_pixel(x0, y0).0;
    let c10 = img.get_pixel(x0 + 1, y0).0;
    let c01 = img.get_pixel(x0, y0 + 1).0;
    let c11 = img.get_pixel(x0 + 1, y0 + 1).0;
    let w00 = (1.0 - tx) * (1.0 - ty);
    let w10 = tx * (1.0 - ty);
    let w01 = (1.0 - tx) * ty;
    let w11 = tx * ty;
    [
        c00[0] as f32 * w00 + c10[0] as f32 * w10 + c01[0] as f32 * w01 + c11[0] as f32 * w11,
        c00[1] as f32 * w00 + c10[1] as f32 * w10 + c01[1] as f32 * w01 + c11[1] as f32 * w11,
        c00[2] as f32 * w00 + c10[2] as f32 * w10 + c01[2] as f32 * w01 + c11[2] as f32 * w11,
        c00[3] as f32 * w00 + c10[3] as f32 * w10 + c01[3] as f32 * w01 + c11[3] as f32 * w11,
    ]
}

fn apply_liquid_glass_optics(src: &RgbaImage, style: IconStyle) -> RgbaImage {
    let resized;
    let input = if src.dimensions() == (CANVAS, CANVAS) {
        src
    } else {
        resized = image::imageops::resize(src, CANVAS, CANVAS, FilterType::Lanczos3);
        &resized
    };

    let mut out = RgbaImage::from_pixel(CANVAS, CANVAS, Rgba([0, 0, 0, 0]));
    for e in optics_lut() {
        let p0 = input.get_pixel(e.x, e.y).0;
        let (r, g, b) = if (e.rx - e.x as f32).abs() > 1e-4 || (e.ry - e.y as f32).abs() > 1e-4 {
            let s = bilinear_sample(input, e.rx, e.ry);
            if s[3] > 220.0 && p0[3] > 200 {
                (
                    p0[0] as f32 * 0.48 + s[0] * 0.52,
                    p0[1] as f32 * 0.48 + s[1] * 0.52,
                    p0[2] as f32 * 0.48 + s[2] * 0.52,
                )
            } else if s[3] > 220.0 {
                (s[0], s[1], s[2])
            } else {
                (p0[0] as f32, p0[1] as f32, p0[2] as f32)
            }
        } else {
            (p0[0] as f32, p0[1] as f32, p0[2] as f32)
        };

        let mut rf = r / 255.0;
        let mut gf = g / 255.0;
        let mut bf = b / 255.0;
        let lum = 0.2126 * rf + 0.7152 * gf + 0.0722 * bf;

        // macOS 27 Dark / Clear Liquid Glass icon finish transformations
        match style {
            IconStyle::Default => {}
            IconStyle::Dark => {
                // A continuous tone curve preserves bright logos and saturated brand
                // colours. Adaptive background polarity is chosen before compositing.
                let shade = 0.74 + 0.22 * lum;
                rf *= shade;
                gf *= shade;
                bf = (bf * shade + 0.012).min(1.);
            }
            IconStyle::Clear => {
                let mono = (lum * 0.78 + 0.20).clamp(0.14, 0.96);
                rf = mono * 0.94 + rf * 0.06;
                gf = mono * 0.97 + gf * 0.03;
                bf = (mono * 1.03 + bf * 0.04).min(1.0);
            }
            IconStyle::Tinted => {
                // macOS tinted icons: one hue, luminance carried by a
                // three-stop duotone (dark tint -> vivid tint -> pale tint)
                // so glyph/background polarity and highlight layers survive
                // on a flattened source icon. The vivid stop is normalised
                // to full strength so pale accents still read as colour.
                let tint = tint_color();
                let peak = tint[0].max(tint[1]).max(tint[2]).max(0.05);
                let vivid = [
                    (tint[0] / peak * 0.92).min(1.0),
                    (tint[1] / peak * 0.92).min(1.0),
                    (tint[2] / peak * 0.92).min(1.0),
                ];
                let dark = [vivid[0] * 0.16 + 0.015, vivid[1] * 0.16 + 0.015, vivid[2] * 0.16 + 0.02];
                let pale = [
                    vivid[0] * 0.32 + 0.68,
                    vivid[1] * 0.32 + 0.68,
                    vivid[2] * 0.32 + 0.68,
                ];
                let t = lum.powf(0.82);
                let (lo, hi, k) = if t < 0.55 {
                    (dark, vivid, t / 0.55)
                } else {
                    (vivid, pale, (t - 0.55) / 0.45)
                };
                rf = lo[0] + (hi[0] - lo[0]) * k;
                gf = lo[1] + (hi[1] - lo[1]) * k;
                bf = lo[2] + (hi[2] - lo[2]) * k;
            }
        }

        let dm = if lum > 0.82 {
            1.0 - (1.0 - e.dome_mul.min(1.0)) * 0.65
        } else {
            e.dome_mul
        };
        rf = (rf * dm).clamp(0.0, 1.0);
        gf = (gf * dm).clamp(0.0, 1.0);
        bf = (bf * dm).clamp(0.0, 1.0);

        if e.dome_sheen > 0.001 {
            let sh = e.dome_sheen * (0.55 + 0.45 * (1.0 - lum));
            rf = 1.0 - (1.0 - rf) * (1.0 - sh);
            gf = 1.0 - (1.0 - gf) * (1.0 - sh);
            bf = 1.0 - (1.0 - bf) * (1.0 - sh);
        }

        if e.groove > 0.001 && lum > 0.68 {
            let g_amt = e.groove * 0.032 * ((lum - 0.68) / 0.32);
            rf *= 1.0 - g_amt;
            gf *= 1.0 - g_amt;
            bf *= 1.0 - g_amt * 0.85;
        }

        let maxc = rf.max(gf).max(bf);
        let minc = rf.min(gf).min(bf);
        let sat = (maxc - minc) / (maxc + 1e-4);
        let (tr, tg, tb) = if sat > 0.12 && maxc > 0.12 {
            (
                (rf / maxc).min(1.0) * 0.38 + 0.62,
                (gf / maxc).min(1.0) * 0.38 + 0.62,
                (bf / maxc).min(1.0) * 0.38 + 0.62,
            )
        } else {
            (0.96, 0.98, 1.0)
        };

        // Yadokari "Windows 11, but glass" crisp carved-edge bevel + subtle prismatic rim accent
        let rim_strength = match style {
            IconStyle::Clear => 0.84,
            IconStyle::Tinted => 0.72,
            IconStyle::Dark => {
                if lum < 0.28 {
                    0.78
                } else {
                    0.72
                }
            }
            IconStyle::Default => {
                if lum < 0.28 {
                    0.72
                } else if lum < 0.80 {
                    0.78
                } else {
                    0.56
                }
            }
        };
        let men_strength = match style {
            IconStyle::Clear => 0.26,
            IconStyle::Tinted => 0.20,
            _ => {
                if lum < 0.28 {
                    0.18
                } else if lum < 0.80 {
                    0.22
                } else {
                    0.11
                }
            }
        };

        let spec = (e.rim_ring * rim_strength + e.meniscus * men_strength).min(0.95);
        if spec > 0.001 {
            // Subtle grazing chromatic prism whisper on steep squircle corners
            let corner_phase = (e.x as f32 * 0.032) - (e.y as f32 * 0.028);
            let pr = 0.96 + 0.04 * corner_phase.cos();
            let pg = 0.97 + 0.03 * (corner_phase + 2.094).cos();
            let pb = 0.99 + 0.04 * (corner_phase + 4.188).cos();
            rf = 1.0 - (1.0 - rf) * (1.0 - (tr * pr).min(1.0) * spec);
            gf = 1.0 - (1.0 - gf) * (1.0 - (tg * pg).min(1.0) * spec);
            bf = 1.0 - (1.0 - bf) * (1.0 - (tb * pb).min(1.0) * spec);
        }

        if e.outer_dark > 0.001 && lum > 0.42 {
            let dark_amt = e.outer_dark * 0.22 * ((lum - 0.42) / 0.58);
            rf *= 1.0 - dark_amt;
            gf *= 1.0 - dark_amt;
            bf *= 1.0 - dark_amt;
        }

        out.put_pixel(
            e.x,
            e.y,
            Rgba([
                (rf.clamp(0.0, 1.0) * 255.0).round() as u8,
                (gf.clamp(0.0, 1.0) * 255.0).round() as u8,
                (bf.clamp(0.0, 1.0) * 255.0).round() as u8,
                e.cov,
            ]),
        );
    }
    out
}

fn load_rgba_image(path: &Path, target: u32) -> Option<RgbaImage> {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    if ext == "svg" {
        let bytes = fs::read(path).ok()?;
        render_svg(&bytes, target)
    } else {
        image::open(path).ok().map(|im| im.to_rgba8())
    }
}

fn render_svg(bytes: &[u8], target: u32) -> Option<RgbaImage> {
    let mut opt = usvg::Options::default();
    if bytes.windows(5).any(|s| s == b"<text") {
        static FONTS: OnceLock<std::sync::Arc<usvg::fontdb::Database>> = OnceLock::new();
        opt.fontdb = FONTS
            .get_or_init(|| {
                let mut db = usvg::fontdb::Database::new();
                db.load_system_fonts();
                db.set_sans_serif_family("DejaVu Sans");
                std::sync::Arc::new(db)
            })
            .clone();
        opt.font_family = "DejaVu Sans".into();
    }
    let tree = usvg::Tree::from_data(bytes, &opt).ok()?;
    let sz = tree.size();
    if sz.width() <= 0.0 || sz.height() <= 0.0 {
        return None;
    }
    let scale = (target as f32 / sz.width().max(sz.height())).min(16.0);
    let w = (sz.width() * scale).ceil().max(1.0) as u32;
    let h = (sz.height() * scale).ceil().max(1.0) as u32;
    let mut pixmap = tiny_skia::Pixmap::new(w, h)?;
    let tf = tiny_skia::Transform::from_scale(scale, scale);
    resvg::render(&tree, tf, &mut pixmap.as_mut());
    // tiny-skia outputs premultiplied RGBA; unpremultiply into RgbaImage
    let mut rgba = RgbaImage::new(w, h);
    for (dst, chunk) in rgba
        .as_mut()
        .chunks_exact_mut(4)
        .zip(pixmap.data().chunks_exact(4))
    {
        let a = chunk[3];
        if a == 0 {
            dst.copy_from_slice(&[0, 0, 0, 0]);
        } else if a == 255 {
            dst.copy_from_slice(chunk);
        } else {
            let inv = 255.0 / (a as f32);
            dst[0] = ((chunk[0] as f32) * inv).min(255.0).round() as u8;
            dst[1] = ((chunk[1] as f32) * inv).min(255.0).round() as u8;
            dst[2] = ((chunk[2] as f32) * inv).min(255.0).round() as u8;
            dst[3] = a;
        }
    }
    Some(rgba)
}

fn save_atomic(img: &RgbaImage, path: &Path) -> Result<()> {
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    img.save_with_format(&tmp, image::ImageFormat::Png)?;
    fs::rename(tmp, path)?;
    Ok(())
}

fn trim_by_alpha(img: &RgbaImage, threshold: u8) -> RgbaImage {
    let (w, h) = img.dimensions();
    let (mut min_x, mut min_y, mut max_x, mut max_y) = (w, h, 0u32, 0u32);
    for y in 0..h {
        for x in 0..w {
            if img.get_pixel(x, y).0[3] >= threshold {
                min_x = min_x.min(x);
                min_y = min_y.min(y);
                max_x = max_x.max(x);
                max_y = max_y.max(y);
            }
        }
    }
    if min_x > max_x || min_y > max_y {
        return img.clone();
    }
    image::imageops::crop_imm(img, min_x, min_y, max_x - min_x + 1, max_y - min_y + 1).to_image()
}

fn opaque_coverage(img: &RgbaImage, alpha_min: u8) -> f32 {
    // Sampling after downscaling erodes partially covered rounded edges.
    img.pixels().filter(|p| p[3] >= alpha_min).count() as f32
        / (img.width() as f32 * img.height() as f32).max(1.)
}

fn detect_full_bleed(solid: &RgbaImage) -> bool {
    let (w, h) = solid.dimensions();
    if w < 16 || h < 16 {
        return false;
    }
    let aspect = (w.max(h) as f32) / (w.min(h).max(1) as f32);
    if aspect > 1.16 {
        return false;
    }
    let ix = ((w as f32 * 0.10) as u32).max(1);
    let iy = ((h as f32 * 0.10) as u32).max(1);
    let corners = [
        solid.get_pixel(ix, iy).0[3],
        solid.get_pixel(w - 1 - ix, iy).0[3],
        solid.get_pixel(ix, h - 1 - iy).0[3],
        solid.get_pixel(w - 1 - ix, h - 1 - iy).0[3],
    ];
    if corners.iter().all(|&a| a >= 190) {
        return true;
    }
    opaque_coverage(solid, 190) >= 0.87
}

fn is_circular_icon(solid: &RgbaImage) -> bool {
    let (w, h) = solid.dimensions();
    if w < 24 || h < 24 {
        return false;
    }
    let aspect = (w.max(h) as f32) / (w.min(h).max(1) as f32);
    if aspect > 1.12 {
        return false;
    }
    let cov = opaque_coverage(solid, 190);
    if !(0.64..=0.86).contains(&cov) {
        return false;
    }
    let (cx, cy) = (w as f32 * 0.5, h as f32 * 0.5);
    let (rx, ry) = (w as f32 * 0.45, h as f32 * 0.45);
    let mut ring = 0u32;
    for k in 0..24 {
        let ang = std::f32::consts::TAU * (k as f32) / 24.0;
        let px = (cx + rx * ang.cos()).round().clamp(0.0, (w - 1) as f32) as u32;
        let py = (cy + ry * ang.sin()).round().clamp(0.0, (h - 1) as f32) as u32;
        if solid.get_pixel(px, py).0[3] >= 210 {
            ring += 1;
        }
    }
    ring >= 22
}

fn ensure_macos27_system_assets(icon_dir: &Path, style: IconStyle) {
    // 1. Authentic macOS 27 two-slider Control Center symbolic icon for top bar
    let cc_svg = icon_dir.join("control-center-symbolic.svg");
    if !cc_svg.is_file() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">
  <rect x="1.5" y="2.2" width="13" height="5" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.35"/>
  <circle cx="5" cy="4.7" r="1.8" fill="currentColor"/>
  <rect x="1.5" y="8.8" width="13" height="5" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.35"/>
  <circle cx="11" cy="11.3" r="1.8" fill="currentColor"/>
</svg>
"##;
        let _ = fs::write(&cc_svg, svg);
    }

    // 2. Freestanding macOS translucent glass/wire-mesh Trash silhouettes (empty & full).
    //    NO squircle mask and NO dark background tile — matches authentic macOS Dock Trash!
    let trash_empty = icon_dir.join("trash-empty.png");
    let trash_full = icon_dir.join("trash-full.png");
    let render_freestanding_svg = |svg_str: &str, out: &Path| {
        let opt = usvg::Options::default();
        if let Ok(tree) = usvg::Tree::from_data(svg_str.as_bytes(), &opt) {
            let mut pm = match tiny_skia::Pixmap::new(256, 256) {
                Some(p) => p,
                None => return,
            };
            resvg::render(&tree, tiny_skia::Transform::identity(), &mut pm.as_mut());
            let mut rgba = RgbaImage::new(256, 256);
            for (dst, chunk) in rgba
                .as_mut()
                .chunks_exact_mut(4)
                .zip(pm.data().chunks_exact(4))
            {
                let a = chunk[3];
                if a == 0 {
                    dst.copy_from_slice(&[0, 0, 0, 0]);
                } else if a == 255 {
                    dst.copy_from_slice(chunk);
                } else {
                    let inv = 255.0 / (a as f32);
                    dst[0] = ((chunk[0] as f32) * inv).min(255.0).round() as u8;
                    dst[1] = ((chunk[1] as f32) * inv).min(255.0).round() as u8;
                    dst[2] = ((chunk[2] as f32) * inv).min(255.0).round() as u8;
                    dst[3] = a;
                }
            }
            let _ = rgba.save(out);
        }
    };

    let (body_hi, body_mid, body_lo, rim_hi, rim_lo, rib_col): (
        String, String, String, String, String, String,
    ) = match style {
        IconStyle::Dark => (
            "#d5deec".into(), "#8f9bb0".into(), "#556074".into(),
            "#eef4ff".into(), "#6e7a8e".into(), "#cfd8e8".into(),
        ),
        IconStyle::Clear => (
            "#ffffff".into(), "#d8e3f2".into(), "#9eb0c8".into(),
            "#ffffff".into(), "#b8c7dc".into(), "#ffffff".into(),
        ),
        IconStyle::Tinted => {
            // Glass bin in shades of the tint colour, pale at the highlights.
            let t = tint_color();
            let mix = |k: f32| {
                format!(
                    "#{:02x}{:02x}{:02x}",
                    ((t[0] * k + (1.0 - k)) * 255.0).round() as u8,
                    ((t[1] * k + (1.0 - k)) * 255.0).round() as u8,
                    ((t[2] * k + (1.0 - k)) * 255.0).round() as u8,
                )
            };
            (mix(0.25), mix(0.55), mix(0.85), mix(0.12), mix(0.65), mix(0.30))
        }
        IconStyle::Default => (
            "#f2f6fc".into(), "#c2ccd9".into(), "#7d889a".into(),
            "#ffffff".into(), "#98a4b6".into(), "#eef3fa".into(),
        ),
    };

    let empty_svg = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">
  <defs>
    <radialGradient id="baseShadow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#000000" stop-opacity="0.38"/>
      <stop offset="72%" stop-color="#000000" stop-opacity="0.14"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="innerWall" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#2c3340" stop-opacity="0.62"/>
      <stop offset="55%" stop-color="#4e5869" stop-opacity="0.46"/>
      <stop offset="100%" stop-color="#242934" stop-opacity="0.68"/>
    </linearGradient>
    <linearGradient id="glassBody" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="{body_lo}" stop-opacity="0.72"/>
      <stop offset="18%" stop-color="{body_hi}" stop-opacity="0.88"/>
      <stop offset="46%" stop-color="{body_mid}" stop-opacity="0.58"/>
      <stop offset="78%" stop-color="{body_hi}" stop-opacity="0.80"/>
      <stop offset="100%" stop-color="{body_lo}" stop-opacity="0.76"/>
    </linearGradient>
    <linearGradient id="rimGrad" x1="0" y1="0" x2="1" y2="0.4">
      <stop offset="0%" stop-color="{rim_hi}" stop-opacity="0.96"/>
      <stop offset="50%" stop-color="{rim_lo}" stop-opacity="0.88"/>
      <stop offset="100%" stop-color="{rim_hi}" stop-opacity="0.94"/>
    </linearGradient>
    <linearGradient id="bottomRim" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="{body_lo}" stop-opacity="0.88"/>
      <stop offset="50%" stop-color="{body_hi}" stop-opacity="0.92"/>
      <stop offset="100%" stop-color="{body_lo}" stop-opacity="0.88"/>
    </linearGradient>
    <clipPath id="binClip">
      <path d="M52 54 A76 16 0 0 0 204 54 L184 214 C182 224 158 232 128 232 C98 232 74 224 72 214 Z"/>
    </clipPath>
    <clipPath id="innerClip">
      <path d="M52 54 A76 16 0 0 1 204 54 L184 214 C182 224 158 232 128 232 C98 232 74 224 72 214 Z"/>
    </clipPath>
  </defs>
  <ellipse cx="128" cy="232" rx="64" ry="12" fill="url(#baseShadow)"/>
  <path d="M52 54 A76 16 0 0 1 204 54 L184 214 C182 224 158 232 128 232 C98 232 74 224 72 214 Z" fill="url(#innerWall)"/>
  <g clip-path="url(#innerClip)" stroke="{rib_col}" stroke-opacity="0.30" stroke-width="2.2" fill="none">
    <line x1="66" y1="42" x2="82" y2="226"/>
    <line x1="88" y1="40" x2="99" y2="230"/>
    <line x1="112" y1="38" x2="117" y2="232"/>
    <line x1="144" y1="38" x2="139" y2="232"/>
    <line x1="168" y1="40" x2="157" y2="230"/>
    <line x1="190" y1="42" x2="174" y2="226"/>
    <path d="M54 90 Q128 106 202 90"/>
    <path d="M58 128 Q128 144 198 128"/>
    <path d="M64 166 Q128 182 192 166"/>
    <path d="M69 200 Q128 214 187 200"/>
  </g>
  <path d="M52 54 A76 16 0 0 0 204 54 L184 214 C182 224 158 232 128 232 C98 232 74 224 72 214 Z" fill="url(#glassBody)" stroke="#ffffff" stroke-opacity="0.52" stroke-width="2.0"/>
  <g clip-path="url(#binClip)" stroke="#ffffff" stroke-opacity="0.52" stroke-width="2.4" stroke-linecap="round">
    <line x1="76" y1="70" x2="90" y2="214"/>
    <line x1="102" y1="74" x2="110" y2="219"/>
    <line x1="128" y1="76" x2="128" y2="221"/>
    <line x1="154" y1="74" x2="146" y2="219"/>
    <line x1="180" y1="70" x2="166" y2="214"/>
  </g>
  <path d="M72 210 C75 221 98 228 128 228 C158 228 181 221 184 210 L183 216 C180 226 157 233 128 233 C99 233 76 226 73 216 Z" fill="url(#bottomRim)"/>
  <ellipse cx="128" cy="54" rx="76" ry="16" fill="none" stroke="url(#rimGrad)" stroke-width="6.5"/>
  <ellipse cx="128" cy="54" rx="73" ry="13.5" fill="none" stroke="#ffffff" stroke-opacity="0.78" stroke-width="1.6"/>
</svg>"##
    );

    let full_svg = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">
  <defs>
    <radialGradient id="baseShadow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#000000" stop-opacity="0.38"/>
      <stop offset="72%" stop-color="#000000" stop-opacity="0.14"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="innerWall" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#2c3340" stop-opacity="0.62"/>
      <stop offset="55%" stop-color="#4e5869" stop-opacity="0.46"/>
      <stop offset="100%" stop-color="#242934" stop-opacity="0.68"/>
    </linearGradient>
    <linearGradient id="glassBody" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="{body_lo}" stop-opacity="0.66"/>
      <stop offset="18%" stop-color="{body_hi}" stop-opacity="0.82"/>
      <stop offset="46%" stop-color="{body_mid}" stop-opacity="0.50"/>
      <stop offset="78%" stop-color="{body_hi}" stop-opacity="0.74"/>
      <stop offset="100%" stop-color="{body_lo}" stop-opacity="0.70"/>
    </linearGradient>
    <linearGradient id="paperA" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#ffffff"/>
      <stop offset="100%" stop-color="#cfd7e4"/>
    </linearGradient>
    <linearGradient id="paperB" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#f7f9fc"/>
      <stop offset="100%" stop-color="#bcc6d6"/>
    </linearGradient>
    <linearGradient id="rimGrad" x1="0" y1="0" x2="1" y2="0.4">
      <stop offset="0%" stop-color="{rim_hi}" stop-opacity="0.96"/>
      <stop offset="50%" stop-color="{rim_lo}" stop-opacity="0.88"/>
      <stop offset="100%" stop-color="{rim_hi}" stop-opacity="0.94"/>
    </linearGradient>
    <linearGradient id="bottomRim" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="{body_lo}" stop-opacity="0.88"/>
      <stop offset="50%" stop-color="{body_hi}" stop-opacity="0.92"/>
      <stop offset="100%" stop-color="{body_lo}" stop-opacity="0.88"/>
    </linearGradient>
    <clipPath id="binClip">
      <path d="M52 54 A76 16 0 0 0 204 54 L184 214 C182 224 158 232 128 232 C98 232 74 224 72 214 Z"/>
    </clipPath>
  </defs>
  <ellipse cx="128" cy="232" rx="64" ry="12" fill="url(#baseShadow)"/>
  <path d="M52 54 A76 16 0 0 1 204 54 L184 214 C182 224 158 232 128 232 C98 232 74 224 72 214 Z" fill="url(#innerWall)"/>
  <path d="M52 54 A76 16 0 0 1 204 54" fill="none" stroke="url(#rimGrad)" stroke-width="5.0" stroke-opacity="0.72"/>
  <g clip-path="url(#binClip)">
    <path d="M74 118 L112 96 L146 124 L180 108 L174 214 L84 214 Z" fill="url(#paperB)" fill-opacity="0.86"/>
    <path d="M68 78 L118 66 L158 92 L192 78 L184 152 L74 148 Z" fill="url(#paperA)" fill-opacity="0.92"/>
    <line x1="92" y1="112" x2="132" y2="150" stroke="#9aa5b8" stroke-opacity="0.45" stroke-width="2.5"/>
    <line x1="158" y1="106" x2="122" y2="178" stroke="#9aa5b8" stroke-opacity="0.42" stroke-width="2.5"/>
  </g>
  <path d="M72 56 L88 30 L122 40 L144 22 L176 38 L188 56 L172 68 L84 68 Z" fill="url(#paperA)" stroke="#d6deea" stroke-width="2"/>
  <path d="M96 60 L114 36 L148 44 L164 62 Z" fill="url(#paperB)" stroke="#ffffff" stroke-opacity="0.7" stroke-width="1.5"/>
  <path d="M52 54 A76 16 0 0 0 204 54 L184 214 C182 224 158 232 128 232 C98 232 74 224 72 214 Z" fill="url(#glassBody)" stroke="#ffffff" stroke-opacity="0.52" stroke-width="2.0"/>
  <g clip-path="url(#binClip)" stroke="{rib_col}" stroke-opacity="0.34" stroke-width="2.2" fill="none">
    <path d="M54 90 Q128 106 202 90"/>
    <path d="M58 128 Q128 144 198 128"/>
    <path d="M64 166 Q128 182 192 166"/>
    <path d="M69 200 Q128 214 187 200"/>
  </g>
  <g clip-path="url(#binClip)" stroke="#ffffff" stroke-opacity="0.52" stroke-width="2.4" stroke-linecap="round">
    <line x1="76" y1="70" x2="90" y2="214"/>
    <line x1="102" y1="74" x2="110" y2="219"/>
    <line x1="128" y1="76" x2="128" y2="221"/>
    <line x1="154" y1="74" x2="146" y2="219"/>
    <line x1="180" y1="70" x2="166" y2="214"/>
  </g>
  <path d="M72 210 C75 221 98 228 128 228 C158 228 181 221 184 210 L183 216 C180 226 157 233 128 233 C99 233 76 226 73 216 Z" fill="url(#bottomRim)"/>
  <path d="M52 54 A76 16 0 0 0 204 54" fill="none" stroke="url(#rimGrad)" stroke-width="6.5"/>
  <path d="M55 54 A73 13.5 0 0 0 201 54" fill="none" stroke="#ffffff" stroke-opacity="0.80" stroke-width="1.6"/>
</svg>"##
    );

    render_freestanding_svg(&empty_svg, &trash_empty);
    render_freestanding_svg(&full_svg, &trash_full);
}

fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    hex::encode(hasher.finalize())
}

struct DesktopEntry {
    id: String,
    icon: String,
}

fn collect_visible_desktop_entries(home: &Path) -> Vec<DesktopEntry> {
    // Priority order matches XDG Base Directory spec (user overrides system)
    let dirs = [
        env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".local/share"))
            .join("applications"),
        home.join(".local/share/flatpak/exports/share/applications"),
        PathBuf::from("/var/lib/flatpak/exports/share/applications"),
        PathBuf::from("/usr/local/share/applications"),
        PathBuf::from("/usr/share/applications"),
        PathBuf::from("/var/lib/snapd/desktop/applications"),
    ];

    let mut seen: HashMap<String, Option<String>> = HashMap::new();
    for dir in dirs {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        for ent in rd.flatten() {
            let path = ent.path();
            if path.extension().and_then(|s| s.to_str()) != Some("desktop") {
                continue;
            }
            let Some(id) = path.file_name().and_then(|s| s.to_str()).map(String::from) else {
                continue;
            };
            if seen.contains_key(&id) {
                continue;
            }
            let Ok(text) = fs::read_to_string(&path) else {
                seen.insert(id, None);
                continue;
            };
            let mut in_main = false;
            let mut hidden = false;
            let mut no_display = false;
            let mut is_app = false;
            let mut icon = String::new();
            for line in text.lines() {
                let t = line.trim();
                if t.starts_with('[') {
                    in_main = t == "[Desktop Entry]";
                    continue;
                }
                if !in_main || t.is_empty() || t.starts_with('#') {
                    continue;
                }
                if let Some((k, v)) = t.split_once('=') {
                    match k.trim() {
                        "Type" => is_app = v.trim() == "Application",
                        "Hidden" => hidden = v.trim().eq_ignore_ascii_case("true"),
                        "NoDisplay" => no_display = v.trim().eq_ignore_ascii_case("true"),
                        "Icon" => icon = v.trim().to_string(),
                        _ => {}
                    }
                }
            }
            if is_app && !hidden && !no_display {
                seen.insert(id, Some(icon));
            } else {
                seen.insert(id, None);
            }
        }
    }

    let mut entries: Vec<DesktopEntry> = seen
        .into_iter()
        .filter_map(|(id, icon)| icon.map(|icon| DesktopEntry { id, icon }))
        .collect();
    entries.sort_by(|a, b| a.id.cmp(&b.id));
    entries
}

fn resolve_icon_path(icon_name: &str, home: &Path) -> Option<PathBuf> {
    let icon_name = match icon_name {
        "mini.xterm" => "utilities-terminal",
        "ibus-setup" => "input-keyboard",
        _ => icon_name,
    };
    if icon_name.is_empty() {
        return None;
    }
    let p = Path::new(icon_name);
    if p.is_absolute() && p.is_file() {
        return Some(p.to_path_buf());
    }

    let pixmap_dirs = [
        PathBuf::from("/usr/share/pixmaps"),
        PathBuf::from("/usr/local/share/pixmaps"),
        home.join(".local/share/pixmaps"),
    ];
    let stem = p
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| EXTS.contains(&e.to_ascii_lowercase().as_str()))
        .and_then(|_| p.file_stem().and_then(|s| s.to_str()))
        .unwrap_or(icon_name);

    let roots = [
        env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".local/share"))
            .join("icons"),
        home.join(".icons"),
        PathBuf::from("/usr/local/share/icons"),
        PathBuf::from("/usr/share/icons"),
        PathBuf::from("/var/lib/flatpak/exports/share/icons"),
        home.join(".local/share/flatpak/exports/share/icons"),
    ];

    for root in &roots {
        if !root.is_dir() {
            continue;
        }
        for theme in THEME_ORDER {
            let tdir = root.join(theme);
            if !tdir.is_dir() {
                continue;
            }
            for sdir in SIZE_DIRS {
                let base = tdir.join(sdir);
                if !base.is_dir() {
                    continue;
                }
                for ext in EXTS {
                    let cand = base.join(format!("{stem}.{ext}"));
                    if cand.is_file() {
                        return Some(cand);
                    }
                }
            }
        }
    }
    for d in &pixmap_dirs {
        if !d.is_dir() {
            continue;
        }
        for ext in EXTS {
            let cand = d.join(format!("{stem}.{ext}"));
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    None
}

fn main() -> Result<()> {
    let start = Instant::now();
    let cli = Cli::parse();
    let home = PathBuf::from(env::var("HOME").context("HOME not set")?);
    let icon_dir = cli
        .dir
        .or_else(|| env::var_os("MACOS_ICON_DIR").map(PathBuf::from))
        .unwrap_or_else(|| {
            env::var_os("XDG_CACHE_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".cache"))
                .join("xde/app-icons")
        });
    let sources = cli.sources.as_ref().unwrap_or(&icon_dir);
    let originals_dir = sources.join("originals");
    let index_path = icon_dir.join("index.json");
    let preserved_path = sources.join("preserved.json");

    let style = IconStyle::from_str(&cli.style);
    if let Some(rgb) = parse_tint_color(&cli.tint_color) {
        let _ = TINT_COLOR.set(rgb);
    }
    // The tint colour is part of the cache key: switching colour must not
    // keep serving icons rendered in the previous one.
    let style_tag = if style == IconStyle::Tinted {
        let t = tint_color();
        format!(
            "tinted-{:02x}{:02x}{:02x}",
            (t[0] * 255.0).round() as u8,
            (t[1] * 255.0).round() as u8,
            (t[2] * 255.0).round() as u8,
        )
    } else {
        style.as_str().to_string()
    };
    let style_tag = style_tag.as_str();
    fs::create_dir_all(&icon_dir)?;
    ensure_macos27_system_assets(&icon_dir, style);

    let fallback_name = format!(
        "{}.png",
        sha256_hex(&format!("{ALGO_VERSION}:{style_tag}:generic"))
    );
    let fallback_path = icon_dir.join(&fallback_name);
    if cli.force || !fallback_path.is_file() {
        save_atomic(&plate::fallback(style), &fallback_path)?;
    }
    let launch_name = format!(
        "{}.png",
        sha256_hex(&format!("{ALGO_VERSION}:{style_tag}:launcher"))
    );
    let launch_path = icon_dir.join(&launch_name);
    if cli.force || !launch_path.is_file() {
        let raw = render_svg(include_bytes!("../../../icons/launchpad.svg"), 512)
            .context("invalid launcher icon")?;
        let (launcher, _) = render_squircle_icon(&raw, style);
        save_atomic(&launcher, &launch_path)?;
    }
    let aliases = icon_dir.join("by-id");
    fs::create_dir_all(&aliases)?;
    let link = |dir: &Path, id: &str, target: &str| -> Result<()> {
        if !id.is_empty() && !id.contains('/') && id.len() <= 255 && id != "." && id != ".." {
            let dst = dir.join(id);
            if fs::read_link(&dst).ok().as_deref() != Some(Path::new(target)) {
                let tmp = dir.join(format!(".link-{}", std::process::id()));
                if tmp.is_symlink() {
                    fs::remove_file(&tmp)?;
                }
                std::os::unix::fs::symlink(target, &tmp)?;
                fs::rename(tmp, dst)?;
            }
        }
        Ok(())
    };
    link(&icon_dir, "xde-fallback.png", &fallback_name)?;
    link(&icon_dir, "xde-launcher.png", &launch_name)?;

    let preserved: HashSet<String> = fs::read_to_string(&preserved_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        .unwrap_or_default()
        .into_iter()
        .collect();

    let entries = collect_visible_desktop_entries(&home);
    enum JobOutcome {
        Kept(String, String),
        Updated(String, String),
        Skipped,
    }

    let outcomes: Vec<JobOutcome> = entries
        .par_iter()
        .map(|entry| {
            if preserved.contains(&entry.id) {
                let orig = originals_dir.join(format!("{}.png", entry.id));
                if orig.is_file() {
                    if let Ok(meta) = fs::metadata(&orig) {
                        let mtime_ns =
                            (meta.mtime() as i128) * 1_000_000_000 + (meta.mtime_nsec() as i128);
                        let key = format!(
                            "{ALGO_VERSION}:{style_tag}:preserved:{}:{mtime_ns}",
                            entry.id
                        );
                        let out_name = format!("{}.png", sha256_hex(&key));
                        let out_path = icon_dir.join(&out_name);
                        if !cli.force && out_path.is_file() {
                            return JobOutcome::Kept(entry.id.clone(), out_name);
                        }
                        if let Some(src) = load_rgba_image(&orig, 512) {
                            let (rendered, _) = plate::render_app(&src, style, &entry.id);
                            if save_atomic(&rendered, &out_path).is_ok() {
                                return JobOutcome::Updated(entry.id.clone(), out_name);
                            }
                        }
                    }
                }
            }

            let Some(icon_path) = resolve_icon_path(&entry.icon, &home) else {
                return JobOutcome::Skipped;
            };
            let Ok(meta) = fs::metadata(&icon_path) else {
                return JobOutcome::Skipped;
            };
            let mtime_ns = (meta.mtime() as i128) * 1_000_000_000 + (meta.mtime_nsec() as i128);
            let key = format!(
                "{ALGO_VERSION}:{style_tag}:{}:{}:{mtime_ns}",
                entry.id,
                icon_path.display()
            );
            let out_name = format!("{}.png", sha256_hex(&key));
            let out_path = icon_dir.join(&out_name);

            if !cli.force && out_path.is_file() {
                return JobOutcome::Kept(entry.id.clone(), out_name);
            }

            let Some(src) = load_rgba_image(&icon_path, 512) else {
                return JobOutcome::Skipped;
            };
            let (rendered, _mode) = plate::render_app(&src, style, &entry.id);
            if save_atomic(&rendered, &out_path).is_ok() {
                JobOutcome::Updated(entry.id.clone(), out_name)
            } else {
                JobOutcome::Skipped
            }
        })
        .collect();

    let mut new_index = BTreeMap::new();
    let mut kept = 0usize;
    let mut updated = 0usize;
    for outcome in outcomes {
        match outcome {
            JobOutcome::Kept(id, file) => {
                new_index.insert(id, file);
                kept += 1;
            }
            JobOutcome::Updated(id, file) => {
                new_index.insert(id, file);
                updated += 1;
            }
            JobOutcome::Skipped => {}
        }
    }
    for entry in &entries {
        new_index
            .entry(entry.id.clone())
            .or_insert_with(|| fallback_name.clone());
    }
    for (id, name) in &new_index {
        if name.len() == 68
            && name.ends_with(".png")
            && name.as_bytes()[..64].iter().all(u8::is_ascii_hexdigit)
        {
            link(&aliases, id, &format!("../{name}"))?;
        }
    }
    // Atomic write index.json only if changed
    let serialized = format!("{}\n", serde_json::to_string_pretty(&new_index)?);
    let current = fs::read_to_string(&index_path).unwrap_or_default();
    if serialized != current {
        let tmp = icon_dir.join(format!(".index.json.{}.tmp", std::process::id()));
        fs::write(&tmp, serialized)?;
        fs::rename(&tmp, &index_path)?;
    }

    let mut pruned = 0usize;
    if cli.prune_orphans {
        // Only remove aliases created by this renderer. Other files in the cache
        // can belong to the user or a legacy icon pack.
        for entry in fs::read_dir(&aliases)?.flatten() {
            let id = entry.file_name();
            let Some(name) = id.to_str() else {
                continue;
            };
            if !name.ends_with(".desktop") || new_index.contains_key(name) {
                continue;
            }
            let Ok(target) = fs::read_link(entry.path()) else {
                continue;
            };
            if target.parent() == Some(Path::new(".."))
                && target
                    .file_name()
                    .and_then(|f| f.to_str())
                    .and_then(|s| s.strip_suffix(".png"))
                    .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            {
                fs::remove_file(entry.path())?;
            }
        }
        let referenced: HashSet<&str> = new_index.values().map(String::as_str).collect();
        if let Ok(rd) = fs::read_dir(&icon_dir) {
            for ent in rd.flatten() {
                let p = ent.path();
                if let Some(name) = p.file_name().and_then(|s| s.to_str()) {
                    if name.len() == 68
                        && name.ends_with(".png")
                        && name.as_bytes()[..64].iter().all(u8::is_ascii_hexdigit)
                        && name != fallback_name
                        && name != launch_name
                        && !referenced.contains(name)
                    {
                        if fs::remove_file(&p).is_ok() {
                            pruned += 1;
                        }
                    }
                }
            }
        }
    }

    let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
    println!(
        "xde-icons ({ALGO_VERSION}/{style_tag}): kept={kept}, updated={updated}, total={}, pruned={pruned}, elapsed={elapsed_ms:.1}ms",
        new_index.len()
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transparent_sources_use_fallback() {
        let (img, mode) = render_squircle_icon(&RgbaImage::new(128, 128), IconStyle::Default);
        assert_eq!(mode, "fallback");
        assert_eq!(img, plate::fallback(IconStyle::Default));
    }
    #[test]
    fn already_plated_icons_do_not_get_a_second_tile() {
        let src = load_rgba_image(
            Path::new(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../icons/originals/chatgpt.desktop.png"
            )),
            512,
        )
        .unwrap();
        assert_eq!(
            render_squircle_icon(&src, IconStyle::Default).1,
            "full-bleed"
        );
    }
    #[test]
    fn launcher_is_full_bleed_and_settings_uses_neutral_gray() {
        let raw = render_svg(include_bytes!("../../../icons/launchpad.svg"), 512).unwrap();
        assert!(raw.pixels().all(|p| p[3] == 255));
        let (launcher, mode) = render_squircle_icon(&raw, IconStyle::Default);
        assert_eq!(mode, "full-bleed");
        assert!(launcher.get_pixel(128, 24)[0] > 200);
        let gear = RgbaImage::from_pixel(90, 48, Rgba([255; 4]));
        let (icon, _) = plate::render_app(&gear, IconStyle::Default, "org.gnome.Settings.desktop");
        let gray = icon.get_pixel(128, 40);
        assert!((110..180).contains(&gray[0]) && gray[0].abs_diff(gray[2]) < 5);
    }

    #[test]
    fn white_mark_survives_dark_finish() {
        let mark = RgbaImage::from_pixel(90, 48, Rgba([255, 255, 255, 255]));
        let (icon, _) = render_squircle_icon(&mark, IconStyle::Dark);
        assert!(icon.get_pixel(128, 128)[0] > 195);
        assert!(icon.get_pixel(128, 40)[0] < 95);
    }

    #[test]
    fn common_mask_and_contrast() {
        let reference = plate::fallback(IconStyle::Default);
        for (w, h, bright, mode) in [
            (100, 100, true, "circle-plate"),
            (170, 60, true, "plate-dark"),
            (30, 80, false, "plate-light"),
        ] {
            let val = if bright { 255 } else { 0 };
            let src = RgbaImage::from_fn(w, h, |x, y| {
                let a = if w == h && (x as f32 - 49.5).hypot(y as f32 - 49.5) > 49.5 {
                    0
                } else {
                    255
                };
                Rgba([val, val, val, a])
            });
            let (out, kind) = render_squircle_icon(&src, IconStyle::Default);
            assert_eq!(kind, mode);
            assert!(
                out.pixels()
                    .zip(reference.pixels())
                    .all(|(p, q)| p[3] == q[3])
            );
            assert_eq!(out.get_pixel(128, 24)[0] < 128, bright);
        }
    }

    #[test]
    fn tinted_is_a_monochrome_duotone() {
        // Saturated red source, default (blue) tint: centre must come out
        // blue-dominant, and a white mark stays brighter than a black one.
        let red = RgbaImage::from_pixel(64, 64, Rgba([230, 30, 30, 255]));
        let (out, _) = render_squircle_icon(&red, IconStyle::Tinted);
        let c = out.get_pixel(128, 128).0;
        assert!(c[2] > c[0] && c[2] > c[1], "tinted centre {c:?} not blue-dominant");
        let white = RgbaImage::from_pixel(64, 64, Rgba([255, 255, 255, 255]));
        let black = RgbaImage::from_pixel(64, 64, Rgba([0, 0, 0, 255]));
        let w = render_squircle_icon(&white, IconStyle::Tinted).0;
        let b = render_squircle_icon(&black, IconStyle::Tinted).0;
        assert!(w.get_pixel(128, 128)[2] > b.get_pixel(128, 128)[2] + 80);
        assert_eq!(parse_tint_color("#0a84ff"), Some([10.0 / 255.0, 132.0 / 255.0, 1.0]));
        assert!(parse_tint_color("blue").is_some());
        assert!(parse_tint_color("").is_none());
        assert!(parse_tint_color("#xyz").is_none());
    }

    #[test]
    fn optics_lut_renders_clean_squircle() {
        let src = RgbaImage::from_pixel(64, 64, Rgba([20, 120, 240, 255]));
        for style in [IconStyle::Default, IconStyle::Dark, IconStyle::Clear, IconStyle::Tinted] {
            let (out, mode) = render_squircle_icon(&src, style);
            assert_eq!(mode, "full-bleed");
            assert_eq!(out.dimensions(), (256, 256));
            assert_eq!(out.get_pixel(0, 0).0[3], 0);
            assert_eq!(out.get_pixel(128, 128).0[3], 255);
        }
    }
}
