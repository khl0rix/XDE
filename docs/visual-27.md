# XDE 27 Visual Baseline & Testing

Follows the macOS 27 Liquid Glass design direction with native XDE branding and geometry tuned against reference captures.

## Shared Assets

- `themes/metrics.json` unifies fonts, type scale, spacing, accent color, unified surface radius (`14px`), and feedback timing. Run `python3 scripts/render-theme.py` after edits to regenerate Shell CSS, GTK CSS, and `shell/src/core/metrics.ts`.
- Hand-written base rules stay above the generated marker; shared rules live in `themes/*.css.in`.
- `wallpaper/xde-dark.png` and `wallpaper/xde-light.png` provide the original XDE Glass wallpaper pair without overwriting user-selected wallpapers.

## XDE Session Settings

Install with `./install.sh` and roll back with `./rollback.sh`. Changes apply after logging out and back into XDE.

Settings live under `org.xde.desktop` (isolated via `DCONF_PROFILE=xde`):

| Key | Purpose |
| --- | --- |
| `appearance-mode` | `system`, `light`, or `dark` for managed GTK/Qt apps |
| `visual-profile` | `standard` or `compact` spacing |
| `reduce-motion` | Reduces custom Shell animations alongside system animation toggle |
| `reduce-transparency` | Uses solid neutral surfaces instead of translucent glass |
| `dock-icon-size` | Dock icon size (`24–96px`, also draggable via Dock dividers) |
| `dock-magnification` / `dock-magnification-size` | Toggle hover magnification and peak size (`36–128px`) |
| `dock-minimize-to-slot` | Minimize windows to a Dock preview slot (`true`) or straight into the app icon (`false`) |
| `dock-animate-opening` | Classic double-hop launch bounce (`18px -> 0 -> 9px -> 0`, `520ms`) |
| `dock-show-indicators` | Toggle running-app indicator dots |
| `dock-show-tooltips` | Toggle hover app-name labels |

## Verification

```bash
bash tests/gtk27.sh
(cd shell && npm run check)
glib-compile-schemas --strict shell/schemas
cargo test --locked --workspace
node --test tests/*.test.mjs
cargo build --locked --release --workspace
meson compile -C build
python3 tests/verify_xde_v7.py
XDE_MATRIX=1 bash tests/visual27.sh
```

The last two commands run inside an isolated headless GNOME Shell instance using debug interfaces (unsafe mode is never enabled on a live session). Screenshots are written to `build/verification-27`.
