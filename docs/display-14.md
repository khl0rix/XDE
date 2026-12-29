# XDE 14-Inch Display & Typography Guide

## Recommendation

Keep **2880 × 1800, 120 Hz, 200% integer scaling**, and optionally set text scaling to `0.94` for system-font UI. This guide is advisory only and does not modify any user display, font, or app configuration.

| Metric | MacBook Air M2 Reference | 14" OLED @ 200% | 14" OLED @ 166.7% |
| --- | ---: | ---: | ---: |
| Logical workspace | 1470 × 956 | 1440 × 900 | 1728 × 1080 |
| Active width | ~289.6 mm | 302 mm | 302 mm |
| Physical size per logical px | 0.197 mm | 0.210 mm | 0.175 mm |
| Physical control size | 100% | 106.5% | 88.7% |
| 13 px em box | 2.56 mm | 2.73 mm | 2.27 mm |

Active width estimates are derived from Apple specifications (13.6" diagonal) and panel EDID (~302 × 189 mm).

## Two Options

1. **Daily use:** Keep `200%` integer scaling and optionally set `text-scaling-factor` to `0.94` (`0.197 / 0.210`). If an app uses `10 pt`, the effective target is `~9.4 pt` (do not reduce both). Revert to `1.0` if body text feels small.
2. **Wide coding workspace:** Use `166.7%` fractional scaling (~44% larger workspace) with `1.10–1.125` text scaling. Check XWayland sharpness, screen sharing, and battery usage before committing globally.

## Typography Hierarchy

| Area | Target | Font |
| --- | --- | --- |
| Menu bar, title bars | 12–12.5 logical px | Inter Medium (CJK fallback: Noto Sans CJK SC Medium) |
| Secondary captions | 11–11.5 logical px | Regular |
| Control labels, lists | 12.5–13 logical px | Medium (Semibold when selected) |
| Reading & chat body | 14–16 logical px | Regular (line height 1.45–1.6 for CJK) |
| Editors & terminals | 13–14 logical px | Monospace (e.g., JetBrains Mono / Ubuntu Sans Mono) |

Keep Qt automatic scaling enabled (do not stack `QT_SCALE_FACTOR`). Leave browser and Electron zoom at `100%` unless adjusting an individual app.

## Reversible Trial

Run inside an XDE terminal:

```bash
DCONF_PROFILE=xde gsettings get org.gnome.desktop.interface text-scaling-factor
DCONF_PROFILE=xde gsettings set org.gnome.desktop.interface text-scaling-factor 0.94
```

Revert to default:

```bash
DCONF_PROFILE=xde gsettings set org.gnome.desktop.interface text-scaling-factor 1.0
```
