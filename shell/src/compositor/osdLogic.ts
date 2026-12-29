/**
 * Pure macOS-style OSD segment logic (no GI imports, unit-testable).
 *
 * The actor surgery lives in systemParity.ts; everything here is plain
 * numbers/strings so tests/osd-segments.test.mjs can cover it in node.
 *
 * macOS volume/brightness HUDs have used a 16-segment bar for two decades
 * (the volume keys step in sixteenths) and the current Liquid Glass pill
 * keeps the same 16 segments, so XDE renders 16 cells instead of GNOME's
 * continuous BarLevel fill.
 */

/** Number of segment cells in the OSD bar (macOS: 16). */
export const OSD_SEGMENT_COUNT = 16;
/** Cell geometry in CSS px; 16 cells + 15 gaps = 158px, which fits the
 * 232px glass capsule next to the 22px icon (158 + 22 + 12 spacing +
 * 36 padding = 228). Keep in sync with .xde-osd-segment in stylesheet.css. */
export const OSD_SEGMENT_WIDTH = 8;
export const OSD_SEGMENT_HEIGHT = 12;
export const OSD_SEGMENT_GAP = 2;

/**
 * Normalised level fraction in [0, 1] from the raw (level, maxLevel) pair
 * GNOME passes to OsdWindowManager._showOsdWindow. maxLevel defaults to 1
 * upstream; a missing/non-positive maxLevel is treated as 1, and levels
 * above max (e.g. over-amplified volume) clamp to full, as on macOS where
 * the bar simply saturates. Non-finite input reads as 0.
 */
export function osdLevelFraction(level: unknown, maxLevel: unknown): number {
    const value = typeof level === 'number' ? level : Number(level);
    if (!Number.isFinite(value) || value <= 0)
        return 0;
    const max = typeof maxLevel === 'number' ? maxLevel : Number(maxLevel);
    const denom = Number.isFinite(max) && max > 0 ? max : 1;
    return Math.min(1, value / denom);
}

/**
 * Per-cell fill fractions (length OSD_SEGMENT_COUNT, each in [0, 1]).
 * Whole cells fill left to right; a fractional remainder partially fills
 * the next cell, mirroring macOS quarter-step volume (Option+Shift), where
 * the boundary segment shows the sub-step instead of rounding away.
 * Muted forces an empty bar regardless of the stored level (macOS shows
 * the slashed speaker over empty segments), as does a 0 level.
 */
export function osdSegmentFills(level: unknown, maxLevel: unknown, muted = false): number[] {
    const filled = muted ? 0 : osdLevelFraction(level, maxLevel) * OSD_SEGMENT_COUNT;
    const fills: number[] = [];
    for (let i = 0; i < OSD_SEGMENT_COUNT; i++)
        fills.push(Math.max(0, Math.min(1, filled - i)));
    return fills;
}

/** Number of fully-lit cells (partial boundary cell not counted). */
export function osdFullSegmentCount(level: unknown, maxLevel: unknown, muted = false): number {
    return osdSegmentFills(level, maxLevel, muted).filter(f => f >= 1).length;
}

/**
 * Whether the OSD icon denotes a muted output. GNOME passes a Gio.Icon;
 * its string form carries the themed name (e.g. "audio-volume-muted-symbolic").
 * Only the muted name counts — a plain 0 level is empty but not "muted".
 */
export function osdIconIsMuted(icon: unknown): boolean {
    if (!icon)
        return false;
    let text = '';
    try {
        const anyIcon = icon as any;
        text = typeof anyIcon.to_string === 'function' ? String(anyIcon.to_string()) : String(icon);
        const names = anyIcon.get_names?.();
        if (Array.isArray(names))
            text += ` ${names.join(' ')}`;
    } catch {
        return false;
    }
    return /muted/i.test(text);
}
