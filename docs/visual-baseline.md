# XDE Visual Verification Checklist (macOS 27 Baseline)

Run the screenshot matrix on the target machine (Ubuntu 26.04 / GNOME Shell 50 / Mutter 18) and check geometry, colors, and content against this baseline. When a value disagrees with code, treat code as the source of truth and update this document. Motion feel (springs, Gel, Dock zoom curve, double-hop bounce) must be checked interactively (see the manual section at the end).

## How to Run

Prerequisites: completed build (`target/release/xde-icons` and typelib/library under `build/`).

```bash
cd <XDE repo>
bash tests/visual27.sh                                 # full matrix (~19 screenshots)
XDE_ONLY=menu-edit,dock-stack-fan bash tests/visual27.sh   # selected scenes
XDE_MATRIX=1 bash tests/visual27.sh                    # add 5 backgrounds x full surface matrix
```

- Output defaults to `build/verification-27/` (override with `XDE_SHOTS`), containing `<scene>.png`, `manifest.tsv`, `shell.log`, and sample app logs.
- Runs in an isolated headless Shell with temporary `dconf`, Desktop, and Downloads — never touches your real session. Exit code is non-zero on any `FAIL` or JS error in `shell.log`.
- `SKIP` means a prerequisite is absent on the machine (for example `qt6ct` or headless lock-screen capture).

### Resetting Stale Profile Overrides

The script uses a fresh profile, but in an existing session stale user keys override new schema defaults:

```bash
dconf reset /org/xde/desktop/window-corner-radius   # old 20 -> default 14
dconf reset /org/xde/desktop/dock-icon-size         # old 36 -> default 48
dconf reset /org/xde/desktop/dock-magnification     # old false -> default true
```

## Reference Values

| Item | Expected Value | Source |
| --- | --- | --- |
| Menu bar height / font size | 26–28px / 13px | `themes/metrics.json`, `themes/shell/stylesheet.css` |
| Unified surface corner radius | 14px across windows, menus, popovers, dialogs, widgets, and cards | `themes/metrics.json`, `themes/shell.css.in`, `shell/schemas/org.xde.desktop.gschema.xml` |
| Perimeter glass rim | Dual optical edge: 1px outer dark hairline + 1px inner white specular rim | `crates/xde-shaders/wgsl/rounded_window.wgsl`, `liquid_glass_fused.wgsl`, `spotlight_liquid.wgsl` |
| Traffic lights | 14px diameter, 23px pitch, `#ff5f57` / `#febc2e` / `#28c840` with glass highlight | `themes/gtk/gtk4-macos27.css` |
| Dock defaults | 48px icon, 70px pill height, 56px slot pitch, 22px pill radius, 52px divider, 14px dot zone | `shell/src/ui/dock.ts` `_metrics()` |
| Dock magnification | Enabled by default; configurable peak size (`36–128px`, default `82px`) | `shell/schemas/org.xde.desktop.gschema.xml`, `dock.ts` |
| Dock launch bounce | Classic double-hop (`18px -> 0 -> 9px -> 0`, `520ms`), toggleable via `dock-animate-opening` | `dock.ts` `_launchBounce()` |
| Glass tint default | Slider `0.35` -> preset tint `0.19` (Dock halved `0.095`); neutral dark grey `0.16/0.16/0.17` | `crates/xde-core-native/src/materials.rs` |
| Font hierarchy | Inter: body `13px`, caption `12px`, small `11px` | `themes/metrics.json` |
| Control Center | 344px wide, 28px capsule sliders, scrollable Edit & Dock settings drawer | `shell/src/ui/controlCenter.ts` |
| Notification Center | Date headline header, 2-column widgets (Clock/Calendar, Weather, circular Battery ring), grouped macOS cards | `shell/src/ui/panelPopovers.ts`, `shell/src/ui/notificationCard.ts` |
| OSD | 52px pill capsule, 16 discrete segments (`8×12px`, `2px` gap) | `shell/src/compositor/osdLogic.ts` |
| Lock screen | Centered clock, date above clock, 72px avatar, 264×36 password pill, bottom power buttons, blur radius 42 | `shell/src/compositor/lockScreenLogic.ts` |
| Qt dark palette | Window `#1c1d21`, Base `#1b1c20`, Highlight `#3f638b`, Accent/Link `#0a84ff`, Text `#ededed` | `themes/qt/xde-dark.conf` |

## Per-Scene Checks

- **desktop.png:** Borderless top bar, centered Dock with divider handles, Downloads stack, Trash, legible glass over wallpaper.
- **menu.png / menu-edit.png / menu-view.png / menu-help.png:** Text-only menus with right-aligned macOS glyphs (`⌘⇧⌥⌃`), unified `14px` corners, dual hairline rim, smooth horizontal scrubbing.
- **apps.png:** Category pills, favorites row, A–Z squircle grid, capsule search bar.
- **control.png / control-edit.png:** Consistent shared backdrop glass, `Liquid Glass` and `Softness` sliders, full scrollable **Dock** section (`Dock Size`, `Hover Magnification`, `Magnification Size`, `Auto-Hide Dock`, `Minimize Effect`, `Minimize Windows Into`, `Animate Opening Apps`, `Open App Indicators`, `Downloads Stack`, `Dock Icon Labels`), icon finish & window controls.
- **notifications.png / notifications-widgets.png:** Weekday + date headline, `Clear All` pill, Clock/Calendar widget, Weather widget, circular Battery ring widget, empty state bell icon or grouped cards with 36px icons.
- **search.png:** Centered Spotlight pill + detaching category bubbles + unified `14px` glass results card.
- **dock-stack-fan.png / dock-stack-grid.png:** Fan arc (`56px` icons, up to 10 items) and 4-column grid card anchored cleanly to the Stack icon.
- **window-app.png:** `14px` continuous corners, dual perimeter rim, matching analytic drop shadow, 14px glass traffic lights, clean sidebar/toolbar contrast.
- **green-panel.png / green-panel-option.png:** Move & Resize / Fill & Arrange / Full Screen sections; morphs to quarters/Center when holding Option.
- **qt-sample.png / osd-segments.png / opaque.png / lock-screen.png:** Verify matching palette, 16-segment HUD, opaque reduce-transparency fallback, and lock-screen layout.

## What to Include When Reporting a Failure

1. Full `manifest.tsv` with failing/skipped scenes and reasons.
2. Relevant `shell.log` errors (`JS ERROR|St-WARNING|FATAL bootstrap|Gjs-CRITICAL`).
3. Scene PNG and app logs (`window-app.log` / `qt-sample.log`).
4. `gnome-shell --version`, Mutter version, display scale, GPU/driver.
5. Current values of `window-corner-radius`, `dock-icon-size`, and `dock-magnification`.
6. Single-scene reproduction command: `XDE_ONLY=<scene> bash tests/visual27.sh`.

## Manual Checks (Cannot Be Verified by Static Screenshots)

- In-place pure-opacity pop-in/dissolve speed for windows, app menus, context menus, submenus, Control Center, and Launcher (no corner/edge scaling).
- Dock double-hop bounce (`520ms`, `18px -> 0 -> 9px -> 0`) and Dock icon close animation (shrinks in place, never jumps to the rightmost slot).
- Dragging Dock dividers vertically (`NS_RESIZE` cursor) resizes icons live (`24–96px`) and persists across restarts.
- Switching `Minimize Windows Into` between **Dock Slot** and **App Icon** changes both slot visibility and Genie/Scale target.
- Hover magnification on/off and peak size slider; Gel press deformation; Notification Center slide-out animation; live light/dark switching across GTK/Qt/Electron.
