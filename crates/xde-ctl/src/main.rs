//! XDE Control, Diagnostics & Performance Benchmark CLI (`xde-ctl`).
//!
//! Uses `zbus` (pure Rust D-Bus, zero subprocess forks) and direct `/proc` telemetry.

use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use xde_core_native::luma::sample_wallpaper_top_strip;
use xde_shaders::{ShaderId, get_shader};

#[derive(Parser)]
#[command(name = "xde-ctl", about = "XDE desktop telemetry, D-Bus control, and diagnostics")]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Measure live desktop memory, idle CPU%, process count, and enabled extensions
    Bench {
        /// Idle CPU sampling window in seconds
        #[arg(long, default_value_t = 5)]
        seconds: u64,
    },
    /// Verify XDE native libraries, shaders, icons, portal, and session files
    Doctor,
    /// Query or switch power profile directly over system D-Bus (zero powerprofilesctl fork)
    Power {
        /// Action: get | set | cycle
        #[arg(default_value = "get")]
        action: String,
        /// Profile name when action=set (power-saver | balanced | performance)
        profile: Option<String>,
    },
    /// Sample top-strip BT.709 luminance of a wallpaper image in pure Rust
    Luma {
        /// Path to wallpaper image (defaults to ~/.config/background)
        path: Option<PathBuf>,
    },
}

fn read_proc_ticks(pid: u32) -> Option<u64> {
    let content = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let rest = content.rsplit_once(')')?.1;
    let fields: Vec<&str> = rest.split_whitespace().collect();
    let utime: u64 = fields.get(11)?.parse().ok()?;
    let stime: u64 = fields.get(12)?.parse().ok()?;
    Some(utime + stime)
}

fn read_proc_rss_kb(pid: u32) -> u64 {
    let Ok(status) = fs::read_to_string(format!("/proc/{pid}/status")) else {
        return 0;
    };
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            if let Some(kb) = rest.split_whitespace().next().and_then(|v| v.parse::<u64>().ok()) {
                return kb;
            }
        }
    }
    0
}

fn read_proc_uid(pid: u32) -> Option<u32> {
    let status = fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("Uid:") {
            return rest.split_whitespace().next()?.parse().ok();
        }
    }
    None
}

fn cmd_bench(seconds: u64) -> Result<()> {
    let uid = unsafe { libc::getuid() };
    let clk = unsafe { libc::sysconf(libc::_SC_CLK_TCK) }.max(1) as f64;
    let desktop_prefixes = [
        "gnome-shell",
        "gjs",
        "mutter-x11-fram",
        "Xwayland",
        "evolution-",
        "gnome-shell-cal",
        "snapd-desktop-i",
        "gsd-",
        "xdg-desktop-por",
    ];

    let mut gs_pid: Option<u32> = None;
    let mut rows: Vec<(f64, u32, String)> = Vec::new();
    let mut total_kb = 0u64;

    for ent in fs::read_dir("/proc")?.flatten() {
        let Ok(pid) = ent.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        if read_proc_uid(pid) != Some(uid) {
            continue;
        }
        let comm = fs::read_to_string(format!("/proc/{pid}/comm"))
            .unwrap_or_default()
            .trim()
            .to_string();
        if comm == "gnome-shell" && gs_pid.is_none() {
            gs_pid = Some(pid);
        }
        if desktop_prefixes.iter().any(|p| comm.starts_with(p)) {
            let rss = read_proc_rss_kb(pid);
            total_kb += rss;
            rows.push((rss as f64 / 1024.0, pid, comm));
        }
    }
    rows.sort_by(|a, b| b.0.total_cmp(&a.0));

    let (gs_rss_mb, gs_cpu_pct) = if let Some(pid) = gs_pid {
        let c0 = read_proc_ticks(pid).unwrap_or(0);
        let t0 = Instant::now();
        thread::sleep(Duration::from_secs(seconds.max(1)));
        let c1 = read_proc_ticks(pid).unwrap_or(c0);
        let dt = t0.elapsed().as_secs_f64();
        let cpu = ((c1.saturating_sub(c0) as f64) / clk) / dt * 100.0;
        (read_proc_rss_kb(pid) as f64 / 1024.0, cpu)
    } else {
        (0.0, 0.0)
    };

    let ext_out = Command::new("gnome-extensions")
        .args(["list", "--enabled"])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default();
    let ext_count = ext_out.lines().filter(|l| !l.trim().is_empty()).count();

    println!("=== XDE Live Desktop Benchmark ({seconds}s window) ===");
    println!("Session Desktop       : {}", env::var("XDG_CURRENT_DESKTOP").unwrap_or_else(|_| "unknown".into()));
    println!("gnome-shell RSS       : {gs_rss_mb:.1} MB (baseline: 388.7 MB)");
    println!("gnome-shell Idle CPU  : {gs_cpu_pct:.2}% (baseline: 7.20%)");
    println!("Desktop Processes     : {} procs / {:.1} MB (baseline: 32 procs / 1313.2 MB)", rows.len(), total_kb as f64 / 1024.0);
    println!("Enabled Extensions    : {ext_count} (baseline: 16)");
    println!("Top 10 Desktop Procs  :");
    for (mb, pid, comm) in rows.iter().take(10) {
        println!("  {mb:6.1} MB  PID {pid:6}  {comm}");
    }
    Ok(())
}

fn cmd_doctor() -> Result<()> {
    println!("=== XDE System Doctor ===");
    for id in [
        ShaderId::KawaseDown,
        ShaderId::KawaseUp,
        ShaderId::LiquidGlassFused,
        ShaderId::RoundedWindow,
        ShaderId::SpotlightLiquid,
    ] {
        let s = get_shader(id);
        println!(
            "[OK] Shader {id:?}: {} GLSL decl bytes, {} SPIR-V words",
            s.declarations.len(),
            s.spv_words
        );
    }

    let checks = [
        ("XDE Wayland Session", Path::new("/usr/share/wayland-sessions/xde.desktop")),
        ("XDE Shell Mode", Path::new("/usr/share/gnome-shell/modes/xde.json")),
        ("XDE Native Typelib", Path::new("/usr/local/lib/xde/girepository-1.0/Xde-1.0.typelib")),
        ("Ubuntu Fallback Session", Path::new("/usr/share/wayland-sessions/ubuntu.desktop")),
    ];
    for (label, p) in checks {
        let status = if p.exists() { "OK" } else { "PENDING" };
        println!("[{status:7}] {label}: {}", p.display());
    }

    let home = PathBuf::from(env::var("HOME").unwrap_or_default());
    let bg = home.join(".config/background");
    if bg.exists() {
        let t0 = Instant::now();
        let luma = sample_wallpaper_top_strip(&bg, 0.03, false);
        println!(
            "[OK] Wallpaper Luma: {:.3} ({}) in {:.2}ms",
            luma.mean_luma,
            if luma.is_light_bg != 0 { "light" } else { "dark" },
            t0.elapsed().as_secs_f64() * 1000.0
        );
    }
    Ok(())
}

fn cmd_power(action: &str, profile: Option<&str>) -> Result<()> {
    let conn = zbus::blocking::Connection::system().context("connect system D-Bus")?;
    let proxy = zbus::blocking::Proxy::new(
        &conn,
        "net.hadess.PowerProfiles",
        "/net/hadess/PowerProfiles",
        "net.hadess.PowerProfiles",
    )?;
    let current: String = proxy.get_property("ActiveProfile")?;
    match action {
        "get" => println!("{current}"),
        "set" => {
            let target = profile.context("missing profile name")?;
            proxy.set_property("ActiveProfile", target)?;
            println!("{target}");
        }
        "cycle" => {
            let next = match current.as_str() {
                "power-saver" => "balanced",
                "balanced" => "performance",
                _ => "power-saver",
            };
            proxy.set_property("ActiveProfile", next)?;
            println!("{next}");
        }
        other => anyhow::bail!("unknown action '{other}' (expected get|set|cycle)"),
    }
    Ok(())
}

fn cmd_luma(path: Option<PathBuf>) -> Result<()> {
    let home = PathBuf::from(env::var("HOME").context("HOME not set")?);
    let target = path.unwrap_or_else(|| home.join(".config/background"));
    let t0 = Instant::now();
    let res = sample_wallpaper_top_strip(&target, 0.03, false);
    let us = t0.elapsed().as_micros();
    println!(
        "path={} luma={:.4} light_bg={} elapsed_us={us}",
        target.display(),
        res.mean_luma,
        res.is_light_bg != 0
    );
    Ok(())
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    match cli.cmd {
        Cmd::Bench { seconds } => cmd_bench(seconds),
        Cmd::Doctor => cmd_doctor(),
        Cmd::Power { action, profile } => cmd_power(&action, profile.as_deref()),
        Cmd::Luma { path } => cmd_luma(path),
    }
}
