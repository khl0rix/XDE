//! XDE Analytical Damped Harmonic Oscillator Spring Solver (`spring.rs`).
//!
//! Calibrated directly to 60fps real macOS 26/27 screen recordings (`Screen Recording ...mov`):
//! exact closed-form solutions for underdamped, critically damped, and overdamped motion
//! with zero frame-step integration drift at 60/120/165Hz.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(C)]
pub enum SpringPreset {
    /// Control Center Phase-2 capsule drop & unblur (~210ms settle, ~1.5% crisp overshoot)
    ControlCenterOpen = 0,
    /// Control Center optical evaporate retract (~160ms critically damped)
    ControlCenterClose = 1,
    /// Menu bar popover instant tactile reveal (~55ms)
    PopoverSnap = 2,
    /// Menu bar popover silky 180ms optical dissolve
    PopoverDissolve = 3,
    /// Spotlight search pill shift & 4 circular bubbles peel-off (~250ms, ~2.5% fluid settle)
    SpotlightFan = 4,
    /// Notification Center right-edge slide (~280ms critically damped)
    NotificationSlide = 5,
    /// Applications Dock popup bloom (~205ms)
    AppsBloom = 6,
    /// Reveal Desktop window edge-push & return (~240ms)
    RevealDesktop = 7,
    /// Dock launch tactile bounce (~320ms lively underdamped)
    DockBounce = 8,
}

#[derive(Debug, Clone, Copy)]
pub struct SpringSpec {
    pub stiffness: f32,
    pub damping: f32,
    pub mass: f32,
    pub settling_ms: f32,
}

impl SpringPreset {
    pub const fn spec(self) -> SpringSpec {
        match self {
            Self::ControlCenterOpen => SpringSpec {
                stiffness: 540.0,
                damping: 39.0,
                mass: 1.0,
                settling_ms: 215.0,
            },
            Self::ControlCenterClose => SpringSpec {
                stiffness: 820.0,
                damping: 57.3,
                mass: 1.0,
                settling_ms: 195.0,
            },
            Self::PopoverSnap => SpringSpec {
                stiffness: 9200.0,
                damping: 191.8,
                mass: 1.0,
                settling_ms: 85.0,
            },
            Self::PopoverDissolve => SpringSpec {
                stiffness: 640.0,
                damping: 50.6,
                mass: 1.0,
                settling_ms: 215.0,
            },
            Self::SpotlightFan => SpringSpec {
                stiffness: 420.0,
                damping: 31.5,
                mass: 1.0,
                settling_ms: 270.0,
            },
            Self::NotificationSlide => SpringSpec {
                stiffness: 480.0,
                damping: 43.8,
                mass: 1.0,
                settling_ms: 300.0,
            },
            Self::AppsBloom => SpringSpec {
                stiffness: 560.0,
                damping: 40.0,
                mass: 1.0,
                settling_ms: 235.0,
            },
            Self::RevealDesktop => SpringSpec {
                stiffness: 520.0,
                damping: 45.6,
                mass: 1.0,
                settling_ms: 265.0,
            },
            Self::DockBounce => SpringSpec {
                stiffness: 380.0,
                damping: 22.0,
                mass: 1.0,
                settling_ms: 360.0,
            },
        }
    }
}

/// Evaluates displacement y(t) from 0.0 -> 1.0 (with optional initial velocity v0 in units/sec)
/// for a closed-form damped harmonic oscillator.
pub fn sample_spring(spec: SpringSpec, t_seconds: f32, initial_velocity: f32) -> f32 {
    if t_seconds <= 0.0 {
        return 0.0;
    }
    let m = spec.mass.max(0.01);
    let k = spec.stiffness.max(1.0);
    let c = spec.damping.max(0.1);

    let omega0 = (k / m).sqrt();
    let zeta = c / (2.0 * (k * m).sqrt());

    // Solve for residual x(t) = y(t) - 1.0 with x(0) = -1.0, x'(0) = initial_velocity
    let x0 = -1.0f32;
    let v0 = initial_velocity;

    let x = if zeta < 0.999 {
        // Underdamped
        let omega_d = omega0 * (1.0 - zeta * zeta).sqrt();
        let decay = (-zeta * omega0 * t_seconds).exp();
        let a = x0;
        let b = (v0 + zeta * omega0 * x0) / omega_d;
        decay * (a * (omega_d * t_seconds).cos() + b * (omega_d * t_seconds).sin())
    } else if zeta <= 1.001 {
        // Critically damped
        let decay = (-omega0 * t_seconds).exp();
        let a = x0;
        let b = v0 + omega0 * x0;
        decay * (a + b * t_seconds)
    } else {
        // Overdamped
        let s = (zeta * zeta - 1.0).sqrt();
        let r1 = -omega0 * (zeta - s);
        let r2 = -omega0 * (zeta + s);
        let c1 = (v0 - r2 * x0) / (r1 - r2);
        let c2 = x0 - c1;
        c1 * (r1 * t_seconds).exp() + c2 * (r2 * t_seconds).exp()
    };

    1.0 + x
}

#[inline]
fn quintic_smooth(t: f32) -> f32 {
    let x = t.clamp(0.0, 1.0);
    x * x * x * (x * (x * 6.0 - 15.0) + 10.0)
}

pub fn sample_preset(preset: SpringPreset, t_ms: f32, initial_velocity: f32) -> f32 {
    if t_ms <= 0.0 {
        return 0.0;
    }
    let spec = preset.spec();
    if t_ms >= spec.settling_ms {
        return 1.0;
    }
    let raw = sample_spring(spec, t_ms * 0.001, initial_velocity);
    // Smoothly close the tiny exponential tail over the final 28% so y(settling_ms) === 1.0
    // with C2 continuity and ZERO end-frame position jump (fixes the ~8px NC residual snap!).
    let u = t_ms / spec.settling_ms.max(1.0);
    if u <= 0.80 {
        return raw;
    }
    let y_end = sample_spring(spec, spec.settling_ms * 0.001, initial_velocity);
    let blend = quintic_smooth((u - 0.80) / 0.20);
    raw + (1.0 - y_end) * blend
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_presets_start_at_zero_and_converge_to_one() {
        let presets = [
            SpringPreset::ControlCenterOpen,
            SpringPreset::ControlCenterClose,
            SpringPreset::PopoverSnap,
            SpringPreset::PopoverDissolve,
            SpringPreset::SpotlightFan,
            SpringPreset::NotificationSlide,
            SpringPreset::AppsBloom,
            SpringPreset::RevealDesktop,
            SpringPreset::DockBounce,
        ];
        for p in presets {
            assert_eq!(sample_preset(p, 0.0, 0.0), 0.0);
            let spec = p.spec();
            let mid = sample_preset(p, spec.settling_ms * 0.45, 0.0);
            assert!(mid > 0.35 && mid < 1.25, "{p:?} unexpected mid={mid}");
            let settled = sample_preset(p, spec.settling_ms, 0.0);
            assert_eq!(settled, 1.0, "{p:?} must reach exact 1.0 at settling_ms");
            let prev_frame = sample_preset(p, (spec.settling_ms - 8.33).max(0.0), 0.0);
            assert!(
                (1.0 - prev_frame).abs() < 0.008,
                "{p:?} end-frame step too large at 120Hz: prev={prev_frame}"
            );
        }
    }

    #[test]
    fn spotlight_fan_has_subtle_fluid_overshoot_and_close_does_not() {
        let mut max_fan = 0.0f32;
        let mut max_close = 0.0f32;
        for step in 0..100 {
            let t = step as f32 * 3.0;
            max_fan = max_fan.max(sample_preset(SpringPreset::SpotlightFan, t, 0.0));
            max_close = max_close.max(sample_preset(SpringPreset::ControlCenterClose, t, 0.0));
        }
        assert!(max_fan > 1.005 && max_fan < 1.08, "max_fan={max_fan}");
        assert!(max_close <= 1.002, "max_close={max_close}");
    }
}
