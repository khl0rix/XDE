/**
 * Pure logic for Dock Stacks (macOS folder stacks in the Dock's right
 * section): sorting, view resolution and fan/grid geometry.
 *
 * No GI imports on purpose — this module is unit-tested headlessly
 * (tests/dock-stacks.test.mjs bundles it with esbuild, like windowState).
 * The actor work lives in dock.ts.
 */

export type StackSortKey = 'date-added' | 'date-modified' | 'date-created' | 'name' | 'kind';
export type StackViewKey = 'automatic' | 'fan' | 'grid' | 'list';
export type StackDisplayKey = 'stack' | 'folder';
export type ResolvedStackView = 'fan' | 'grid' | 'list';

export interface StackFileLike {
    name: string;
    displayName: string;
    isDir: boolean;
    /** Unix seconds; 0 when unknown. */
    mtime: number;
    /** Creation / birth time, unix seconds; 0 when the fs does not report it. */
    ctime: number;
    size: number;
    /** Content type (e.g. image/png) or '' — the macOS "Kind" sort key. */
    kind: string;
}

export const STACK_SORT_KEYS: readonly StackSortKey[] = [
    'date-added', 'date-modified', 'date-created', 'name', 'kind',
];
export const STACK_VIEW_KEYS: readonly StackViewKey[] = ['automatic', 'fan', 'grid', 'list'];

/** macOS fan stacks show at most ten items before the fan gets unwieldy. */
export const FAN_MAX_ITEMS = 10;
/** Automatic view: fan up to this many items, grid beyond it. */
export const AUTOMATIC_FAN_LIMIT = 10;

function byName(a: StackFileLike, b: StackFileLike): number {
    return a.displayName.localeCompare(b.displayName, undefined, { numeric: true, sensitivity: 'base' });
}

/**
 * macOS stack ordering. Date sorts are newest-first (the Downloads default
 * is Date Added, most recent on top / at the front of the fan); Name and
 * Kind are ascending. Ties always fall back to name so the order is stable
 * across reloads. "Date Added" uses creation time when the filesystem
 * reports it and modification time otherwise (there is no birth-time
 * guarantee on Linux filesystems).
 */
export function sortStackFiles<T extends StackFileLike>(files: readonly T[], sort: StackSortKey): T[] {
    const out = [...files];
    switch (sort) {
        case 'name':
            out.sort(byName);
            break;
        case 'kind':
            out.sort((a, b) => {
                // Folders first within a kind group, like Finder's Kind sort.
                if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
                const k = a.kind.localeCompare(b.kind);
                return k !== 0 ? k : byName(a, b);
            });
            break;
        case 'date-modified':
            out.sort((a, b) => (b.mtime - a.mtime) || byName(a, b));
            break;
        case 'date-created':
            out.sort((a, b) => ((b.ctime || b.mtime) - (a.ctime || a.mtime)) || byName(a, b));
            break;
        case 'date-added':
        default:
            out.sort((a, b) => ((b.ctime || b.mtime) - (a.ctime || a.mtime)) || (b.mtime - a.mtime) || byName(a, b));
            break;
    }
    return out;
}

/** The files whose icons layer into the stack's Dock icon preview. */
export function stackPreviewFiles<T extends StackFileLike>(
    files: readonly T[], sort: StackSortKey, max = 3,
): T[] {
    return sortStackFiles(files, sort).slice(0, Math.max(0, max));
}

export function resolveStackView(view: StackViewKey, count: number): ResolvedStackView {
    if (view === 'fan' || view === 'grid' || view === 'list')
        return view;
    // Automatic (macOS): fan for a handful of items, grid when there are
    // too many to fan; an empty stack gets the grid card's empty state.
    return count > 0 && count <= AUTOMATIC_FAN_LIMIT ? 'fan' : 'grid';
}

export interface FanItemLayout {
    /** Icon centre, stage coordinates. */
    x: number;
    y: number;
    /** Icon rotation in degrees (negative = leaning left, macOS fan style). */
    rotation: number;
}

/**
 * Fan geometry: items rise from the stack icon along a leftward arc.
 * Item 0 (most recent) sits closest to the Dock; each next item is one
 * `gap` higher, drifts further left (ease-out curve, so the top of the
 * fan bends most) and rotates a little more. `maxRise` caps the total
 * height (short screens squeeze the gap instead of running off the top).
 */
export function fanLayout(
    count: number,
    anchorX: number,
    anchorY: number,
    opts: { gap?: number; maxRise?: number; drift?: number } = {},
): FanItemLayout[] {
    const n = Math.max(0, Math.min(count, FAN_MAX_ITEMS));
    if (n === 0)
        return [];
    const gapWanted = opts.gap ?? 64;
    const maxRise = opts.maxRise ?? Number.POSITIVE_INFINITY;
    const gap = Math.max(34, Math.min(gapWanted, maxRise / n));
    const drift = opts.drift ?? 96;
    const out: FanItemLayout[] = [];
    for (let i = 0; i < n; i++) {
        const t = n === 1 ? 0 : i / (n - 1);
        // Ease-out arc: x drift accelerates towards the top of the fan.
        const bend = 1 - Math.pow(1 - t, 1.6);
        out.push({
            x: anchorX - drift * bend - i * 2,
            y: anchorY - gap * (i + 1),
            rotation: -34 * bend || 0,
        });
    }
    return out;
}

export interface GridLayout {
    cols: number;
    rows: number;
    width: number;
    height: number;
    positions: { x: number; y: number }[];
}

/** Grid geometry for the stack popover card (tile origins, card-local). */
export function gridLayout(
    count: number,
    opts: { cols?: number; tileW?: number; tileH?: number; gap?: number; pad?: number } = {},
): GridLayout {
    const cols = Math.max(1, opts.cols ?? 4);
    const tileW = opts.tileW ?? 88;
    const tileH = opts.tileH ?? 100;
    const gap = opts.gap ?? 6;
    const pad = opts.pad ?? 14;
    const rows = Math.max(1, Math.ceil(Math.max(0, count) / cols));
    const positions: { x: number; y: number }[] = [];
    for (let i = 0; i < count; i++) {
        const col = i % cols;
        const row = Math.floor(i / cols);
        positions.push({ x: pad + col * (tileW + gap), y: pad + row * (tileH + gap) });
    }
    return {
        cols,
        rows,
        width: pad * 2 + cols * tileW + (cols - 1) * gap,
        height: pad * 2 + rows * tileH + (rows - 1) * gap,
        positions,
    };
}

/** Human date for list view / tooltips: today → time, else short date. */
export function stackDateLabel(unixSeconds: number, nowSeconds: number): string {
    if (!unixSeconds)
        return '';
    const d = new Date(unixSeconds * 1000);
    const now = new Date(nowSeconds * 1000);
    const sameDay = d.getFullYear() === now.getFullYear() &&
        d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    if (sameDay)
        return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    if (d.getFullYear() === now.getFullYear())
        return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}
