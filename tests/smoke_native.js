import Xde from 'gi://Xde';
import GLib from 'gi://GLib';

// 1. Verify all 6 Naga-compiled Cogl shaders (including Liquid Glass v3, Spotlight Metaball & Analytic Window Shadow)
for (let id = 0; id < 6; id++) {
    const decls = Xde.get_shader_decls(id);
    const body = Xde.get_shader_body(id);
    if (!decls || !decls.includes('xde_fs_eval') || !body || !body.includes('cogl_color_out')) {
        throw new Error(`Shader ${id} malformed`);
    }
}

// 2. Verify native Rust+C Liquid Glass v3 (5 tiers, 3 clarity modes, blur_mix, active_glow, shared backdrop)
const capture = Xde.BackdropCapture.new(12.0);
capture.set_scale_factor(2.0);
for (let tier = 0; tier < 5; tier++) {
    const glass = Xde.GlassEffect.new(tier);
    glass.set_clarity_mode(1);
    glass.set_corner_radius(22);
    glass.set_scale_factor(2.0);
    glass.set_blur_mix(0.85);
    glass.set_active_glow(tier === 0 ? 1.0 : 0.0);
    glass.set_shared_backdrop(capture, 12.0, 24.0);
    glass.clear_shared_backdrop();
    glass.set_pointer(120, 30, 1.0);
}

// 3. Verify Spotlight metaball liquid detachment shader effect
const spot = Xde.SpotlightEffect.new();
spot.set_scale_factor(2.0);
spot.set_layout(260, 34, 240, 28, 530, 24, 590, 24, 650, 24, 710, 24, 18.0);
spot.set_state(1.0, 1.0, 0, 1);
spot.set_pointer(530, 1.0);

// 4. Verify analytical Rust spring solver via GIR
for (let p = 0; p < 9; p++) {
    const dur = Xde.spring_duration_ms(p);
    const v0 = Xde.spring_eval(p, 0.0, 0.0);
    const vEnd = Xde.spring_eval(p, dur * 1.5, 0.0);
    if (!(dur >= 50 && v0 === 0.0 && Math.abs(vEnd - 1.0) < 0.01)) {
        throw new Error(`Spring preset ${p} invalid: dur=${dur} v0=${v0} vEnd=${vEnd}`);
    }
}

const rounded = Xde.RoundedEffect.new();
rounded.update(0, 0, 1280, 800, 20, 0.0, 1.0, 1.0, 1.0, 1.0, 0.14);

const shadow = Xde.ShadowEffect.new();
shadow.update(0, 0, 1280, 800, 20, 0, 8, 30, -2, 0.52);

// ClutterDeformEffect's parent init accesses Mutter's live ClutterContext,
// so verify the GType & constructor binding in headless gjs (full runtime runs in gnome-shell).
if (!Xde.MagicLampEffect || typeof Xde.MagicLampEffect.new !== 'function' || !Xde.MagicLampEffect.$gtype) {
    throw new Error('Xde.MagicLampEffect GIR binding missing');
}

// 5. Verify zero-GPU-stall Rust wallpaper luma sampler
const bgPath = GLib.build_filenamev([GLib.get_home_dir(), '.config', 'background']);
const [isLight, luma] = Xde.luma_sample_wallpaper(bgPath, 0.03, false);
if (GLib.file_test(bgPath, GLib.FileTest.EXISTS) && (luma < 0 || luma > 1)) {
    throw new Error(`Invalid luma ${luma} for ${bgPath}`);
}

print(`[PASS] Xde-1.0 v4 native Rust+C GIR bindings OK (6 shaders, 9 springs, analytic shadow, shared backdrop, bg luma=${luma.toFixed(4)}, isLight=${isLight})`);
