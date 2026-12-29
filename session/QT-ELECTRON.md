# Qt / Electron Application Layer

Goal: Keep Qt and Electron apps aligned with XDE's light/dark mode, fonts, icons, and native Wayland scaling without writing to global `~/.config` or adding required dependencies.

## Qt (`qt5ct` / `qt6ct`)

- **Color schemes:** `themes/qt/xde-{dark,light}.conf`, extracted from XDE's GTK stylesheets and `themes/metrics.json` (including Qt ≥ 6.6 `Accent`). Installed to `/usr/local/share/xde/config/qt/colors/`.
- **Delivery:** `xde-appearance-apply` updates `$XDG_RUNTIME_DIR/xde/qt-config/colors/xde-current.conf` and `$XDG_RUNTIME_DIR/xde/qt-config/qt{5,6}ct/qt{5,6}ct.conf` in place (same inode) on every appearance change (`Fusion` style, `custom_palette=true`, session font and icon theme). `xde-session-start` prepends that directory to `XDG_CONFIG_DIRS`, so XDE applies only inside XDE sessions while any user `~/.config/qt{5,6}ct/qt{5,6}ct.conf` retains per-key priority.
- **Activation & fallback:** `xde-session-start` exports `QT_QPA_PLATFORMTHEME=qt5ct` only when a `qt5ct`/`qt6ct` binary or plugin is detected (`qt6ct` also answers to the `qt5ct` name). If neither is installed, Qt falls back cleanly to its default GTK/GNOME theme. A user-provided value is never overwritten.
- **Live switching:** In-place rewrites allow running `qtct`-aware apps to observe theme flips; other apps pick up the new palette on next launch.
- **Fonts:** `general` follows the session font (default `Inter 10`; weight `50` on Qt5, `400` on Qt6). CJK fallback resolves via fontconfig; `fixed` uses `Monospace`.

## Electron / Chromium

- **Light/dark following:** `xde-appearance-apply` toggles `color-scheme`, which `xdg-desktop-portal` exposes as `org.freedesktop.appearance color-scheme` for Chromium ≥ 114 and Electron `nativeTheme` (`themeSource=system`).
- **Wayland:** `xde-session-start` exports `ELECTRON_OZONE_PLATFORM_HINT=auto` (user overrides such as `=x11` win). Electron < 38 switches to native Wayland; Electron ≥ 38 defaults to Wayland automatically.
- **Limitation:** Client-side-drawn title bars and widgets inside Electron apps cannot be replaced with server-side traffic lights because Mutter does not implement `xdg-decoration`.

## Per-App Wrappers

Per-app desktop overrides and flag wrappers are intentionally avoided for the general layer (aside from the existing Brave launcher) because platform themes, portal color-scheme, and Ozone already cover Qt and Electron globally.

## On-Device Verification Checklist

1. With `qt5ct`/`qt6ct` installed, verify Qt5/Qt6 apps launch with `QT_QPA_PLATFORMTHEME=qt5ct` and XDE colors/fonts/icons; without them, verify the variable is unset.
2. Switch light/dark live and verify Qt apps reload (or pick up on relaunch) and Electron apps follow the portal color scheme under native Wayland.
3. Verify user-owned `~/.config/qt6ct/qt6ct.conf` takes precedence and stays untouched, and Ubuntu sessions remain unaffected.
4. Confirm prepending `$XDG_RUNTIME_DIR/xde/qt-config` to `XDG_CONFIG_DIRS` causes no autostart regressions.
