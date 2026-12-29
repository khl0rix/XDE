# XDE 27

**English** | [简体中文](README.zh-CN.md)

A standalone Wayland desktop session for Ubuntu Desktop 26.04 amd64, GNOME Shell 50, and Mutter 18. Built around a single `xde@core` extension, a native Rust + C effects library, WGSL shaders, a strict TypeScript Shell layer, and XDE-scoped GTK/Qt styling — while leaving the stock Ubuntu login session untouched.

![XDE 27 Application Launcher in an isolated GNOME Shell test](docs/images/launcher.png)

**Status:** Preview. Verified with source builds, isolated Shell checks, and local Debian package preflight. Live login, upgrade, and rollback are still being tested across machines.

## Key Features

- **Unified Liquid Glass aesthetic:** Consistent `14px` corner radius across floating windows, menus, popovers, dialogs, widgets, and notifications, with a dual optical perimeter rim (thin white inner specular edge + thin dark outer hairline) in WGSL shaders.
- **Responsive, macOS-aligned motion:** In-place opacity pop-in/dissolve for windows, app menus, context menus, submenus, Control Center, and Launcher (no corner/edge zoom), classic double-hop Dock launch bounce (`18px -> 0 -> 9px -> 0`, `520ms`), preserved Notification Center slide-out, and Genie/Scale minimize effects.
- **Interactive Dock:** Drag either Dock divider vertically to resize icons live (`24–96px`), toggle hover magnification and peak zoom size, switch between minimizing windows into a **Dock Slot** or directly into the **App Icon**, toggle launch bounce, open-app indicators, Downloads stack, icon labels, and auto-hide.
- **Control Center & Settings:** Scrollable Edit drawer hosting Liquid Glass tint, Animation Softness, full **Dock** configuration, icon finish (`Default` / `Dark` / `Clear` / `Tinted`), window button side, title-bar double-click action, tiled window margins, and green-button behavior.
- **macOS-style Notification Center:** Date headline header, 2-column widget grid (Clock/Calendar, Weather, circular Cairo Battery ring), grouped notification cards with centered 36px squircle app icons, pill action buttons, and clean empty state.
- **Adaptive icons & session isolation:** `xde-icons.service` rebuilds `~/.cache/xde/app-icons` whenever applications change; isolated `DCONF_PROFILE=xde` and `bwrap`-mounted GTK3/4 CSS keep Ubuntu's session pristine.

## Offline Installation

Download the preview archive and `SHA256SUMS` from the repository Releases page and verify with `sha256sum --check SHA256SUMS`.

Extract `XDE-27-ubuntu26.04-amd64.tar.gz` on Ubuntu Desktop 26.04 amd64, enter the `XDE` directory, and run from a regular terminal with `sudo` access:

```bash
./install.sh --check
./install.sh --offline
```

The first command verifies checksums, validates offline dependencies, and runs a `dpkg` dry run. The second installs the local `.deb` via `dpkg` without invoking APT install hooks. Log out afterwards and choose **XDE** from the login screen gear menu. If your terminal inherits `NoNewPrivs`, press `Alt+F2` and launch `/usr/bin/ptyxis --standalone`.

The release bundle includes `xde-desktop`, Inter fonts, `bubblewrap`, `dconf-cli`, and a local APT index. Base GNOME, GDM, Yaru, and Mutter 18 come from Ubuntu Desktop.

## Build & Install from Source

```bash
./install.sh
```

Installs build dependencies via APT, compiles using `Cargo.lock` and `shell/package-lock.json`, packages a `.deb`, and installs it. When dependencies are already installed, run `./build-release.sh` (or `./build-release.sh --online-only` to skip bundling offline Ubuntu `.deb` dependencies) to generate `release/XDE`.

Requirements: `rustc`, `cargo`, `npm`, `meson`, `ninja`, `libmutter-18-dev`, `gobject-introspection`, `python3`, `dpkg-dev`, `curl`, and Ubuntu package indexes.

## Upgrade, Rollback & Uninstall

Re-run the installer to upgrade. Before taking over an existing manual install, XDE snapshots prior system files under `/var/backups/xde-desktop`.

- `./rollback.sh` restores the previous package (or the original snapshot on first install).
- `./uninstall.sh` removes `xde-desktop` and restores pre-install XDE files while preserving personal settings and shared dependencies.

Log out and back in after any package operation.

## Icons & Appearance

- `xde-icons.service` reads the active icon style (`default`, `dark`, `clear`, or `tinted`) on XDE login and application directory changes and rebuilds `~/.cache/xde/app-icons`.
- App icons use a unified contour and adaptive plate; file thumbnails and Trash keep their native semantics. Source icons live in `icons/originals`.
- GTK stylesheets apply only inside managed XDE launches. Ptyxis launches directly to preserve terminal privilege escalation.
- See [Visual Baseline & Testing](docs/visual-27.md), [Dock Operations](docs/dock-operations.md), [Window Behavior](docs/window-behavior.md), [14-Inch Display Tuning](docs/display-14.md), and [Qt / Electron Layer](session/QT-ELECTRON.md).

## Repository Layout

| Directory | Contents |
| --- | --- |
| `shell/src` | GNOME Shell entry, Dock, Launcher, Spotlight, Control Center, Notification Center, and window effects |
| `crates`, `bridge` | Rust native engine, WGSL shaders, adaptive icon generator, and C/GIR bridge |
| `themes`, `assets`, `icons`, `wallpaper` | Style templates, source icons, cursors, and wallpapers |
| `session`, `systemd` | GDM session, isolated dconf profile, Qt/Electron setup, and icon watcher units |
| `packaging`, `tests` | Debian packaging, snapshot/rollback helpers, and test suites |

## Verification

```bash
cargo test --workspace --locked
node --test tests/*.test.mjs
bash tests/gtk27.sh
bash tests/release.sh
XDE_MATRIX=1 bash tests/visual27.sh
```

Package tests require a built tree, `gjs`, and `python3-cairo`. Isolated GNOME Shell screenshot tests require a headless-capable GNOME 50 environment. Real login, GPU drivers, and hardware interactions should be verified on target hardware.

## License

XDE source code is licensed under [GPL-3.0-or-later](LICENSE). Application icons and trademarks belong to their respective owners; bundled Ubuntu packages retain their own licenses.
