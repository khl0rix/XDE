import { cachedApplicationIcon } from './appIcons.js';
import { animationsEnabled, getAnimationSoftness } from '../core/animationPolicy.js';
import { applySoftness, springSettleMs, springStep } from '../core/springTable.js';
import { cancelActorMotion, runSpringTimeline } from '../compositor/motion.js';
import { PointerDrag } from './pointerDrag.js';
import Clutter from 'gi://Clutter';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { isActorAlive, trackActor } from '../core/actorSafe.js';
import { ConfigManager, spawnManagedGtkArgv } from '../core/config.js';
import { EventHub } from '../core/eventHub.js';
import { GlassManager } from '../compositor/glassManager.js';
import { XdeGlassContextMenu } from './glassMenu.js';

type RevealState = 'idle' | 'pushing' | 'revealed' | 'restoring';

interface PushedWin {
    win: any;
    actor: any;
    baseTx: number;
    baseTy: number;
    targetTx: number;
    targetTy: number;
    /** Reveal spring velocity (px/s), carried across direction reversals. */
    vx: number;
    vy: number;
    destroyId: number;
    unmanageId: number;
}

interface DesktopTileRec {
    name: string;
    displayName: string;
    uri: string;
    file: any;
    mtime: number;
    size: number;
    thumbPath: string;
    tile: any;
    icon: any;
    label: any;
    thumbCancel: any | null;
}

/**
 * Built-in Zero-Blocking Clutter Desktop File Layer + Interruptible Per-Monitor Reveal Desktop.
 *
 * - Uses GNOME 50 native `Clutter.ClickGesture` for single-click, double-click, right-click,
 *   and blank-area click (zero deprecated `ev.get_click_count()` crashes, zero Clutter propagation errors!).
 * - Incremental desktop directory diffing with cancellable async thumbnail loading (never destroys
 *   the entire desktop grid on single file edits!).
 * - Interruptible, reversible Reveal Desktop state machine calculating per-window monitor vectors,
 *   pausing glass live_input during push-away to eliminate per-frame large FBO churn, and reliably
 *   restoring on second click, Esc, window focus, workspace change, or entering Overview.
 */
export class XdeDesktopLayer {
    private _config: ConfigManager;
    private _glass: GlassManager;
    private _layer: any = null;
    private _desktopDir: any;
    private _monitor: any = null;
    private _monitorId = 0;
    private _reloadId = 0;
    private _loadGen = 0;
    private _enumCancel: any = null;
    private _destroyed = false;
    private _unsubs: Array<() => void> = [];

    // Incremental desktop tiles keyed by filename
    private _tiles = new Map<string, DesktopTileRec>();
    private _orderedNames: string[] = [];
    private _drag = new PointerDrag();
    private _positions = new Map<string, [number, number]>();
    private _selectedName: string | null = null;

    // Interruptible, reversible Reveal Desktop FSM
    private _revealState: RevealState = 'idle';
    private _revealGen = 0;
    private _pushed: PushedWin[] = [];
    private _escStageId = 0;
    private _ctxMenu: XdeGlassContextMenu | null = null;

    constructor(hub: EventHub, config: ConfigManager, glass: GlassManager,
        private readonly _pauseShadows: (paused: boolean) => void) {
        this._config = config;
        this._glass = glass;

        const deskPath = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DESKTOP)
            ?? GLib.build_filenamev([GLib.get_home_dir(), 'Desktop']);
        this._desktopDir = Gio.File.new_for_path(deskPath);

        if (!this._config.current.enableDesktopIcons)
            return;

        const saved = config.rawSettings?.settings_schema.has_key('desktop-positions')
            ? config.rawSettings.get_value('desktop-positions').deep_unpack() : {};
        this._positions = new Map(Object.entries(saved));
        this._buildLayer();
        const layout = Main.layoutManager;
        const schedule = () => {
            this._reloadId = GLib.timeout_add(GLib.PRIORITY_LOW, 350, () => {
                this._reloadId = 0;
                this._watchDesktopDir();
                this._populateIconsAsync();
                return GLib.SOURCE_REMOVE;
            });
        };
        if (layout._startingUp) {
            const id = layout.connect('startup-complete', schedule);
            this._unsubs.push(() => layout.disconnect(id));
        } else {
            schedule();
        }

        this._unsubs.push(
            hub.on('monitors-changed', () => {
                this._layoutLayer();
                if (this._revealState !== 'idle')
                    this._restoreWindows(false);
            }),
            hub.on('overview-showing', () => {
                this._ctxMenu?.close(true);
                this._restoreWindows(false);
            }),
            hub.on('workspace-changed', () => {
                this._ctxMenu?.close(true);
                this._restoreWindows(false);
            }),
            hub.on('focus-window', (win: any) => {
                if (this._revealState !== 'idle' && win && !win.is_skip_taskbar?.())
                    this._restoreWindows(true);
            }),
        );
    }

    private _setRevealState(state: RevealState): void {
        this._revealState = state;
        this._pauseShadows(state !== 'idle');
    }

    public get revealState(): RevealState {
        return this._revealState;
    }

    public closeMenu(immediate = true): void {
        this._ctxMenu?.close(immediate);
    }

    private _isPointOnAnyTile(stageX: number, stageY: number): boolean {
        for (const rec of this._tiles.values()) {
            if (!isActorAlive(rec.tile) || !rec.tile.mapped) continue;
            const [tx, ty] = rec.tile.get_transformed_position();
            const [tw, th] = rec.tile.get_transformed_size();
            if (stageX >= tx && stageX <= tx + tw && stageY >= ty && stageY <= ty + th)
                return true;
        }
        return false;
    }

    private _buildLayer(): void {
        this._layer = new St.Widget({
            name: 'xde-desktop-layer',
            style_class: 'xde-desktop-layer',
            reactive: true,
        });
        trackActor(this._layer);

        // Blank-desktop primary click -> interruptible Reveal Desktop toggle
        const blankPrimary = new Clutter.ClickGesture({
            required_button: Clutter.BUTTON_PRIMARY,
            n_clicks_required: 1,
        } as any);
        blankPrimary.connect('recognize', () => {
            if (Main.overview.visible || Main.modalCount > 0) return;
            const [px, py] = global.get_pointer();
            if (this._drag.active || this._isPointOnAnyTile(px, py)) return;
            if (this._selectedName) {
                this._selectTile(null);
                return;
            }
            this._toggleRevealDesktop();
        });
        this._layer.add_action(blankPrimary);

        // Blank-desktop right-click -> Frosted Liquid Glass Desktop Context Menu
        const blankSecondary = new Clutter.ClickGesture({
            required_button: Clutter.BUTTON_SECONDARY,
        } as any);
        blankSecondary.connect('recognize', () => {
            if (Main.overview.visible || Main.modalCount > 0) return;
            const [px, py] = global.get_pointer();
            if (this._drag.active || this._isPointOnAnyTile(px, py)) return;
            this._selectTile(null);
            this._openDesktopContextMenu(px, py);
        });
        this._layer.add_action(blankSecondary);

        const backgrounds = Main.layoutManager._backgroundGroup;
        backgrounds.add_child(this._layer);
        const id = backgrounds.connect('child-added', (_group: any, child: any) => {
            if (child !== this._layer && this._layer?.get_parent() === backgrounds)
                backgrounds.set_child_above_sibling(this._layer, null);
        });
        this._unsubs.push(() => backgrounds.disconnect(id));
        this._layoutLayer();
    }

    private _layoutLayer(): void {
        if (!isActorAlive(this._layer)) return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon) return;
        this._layer.set_position(mon.x, mon.y);
        this._layer.set_size(mon.width, mon.height);
        this._positionChildren();
    }

    private _populateIconsAsync(): void {
        if (this._destroyed || !isActorAlive(this._layer))
            return;

        if (this._enumCancel) {
            try { this._enumCancel.cancel(); } catch { /* ignore */ }
        }
        const cancel = new Gio.Cancellable();
        this._enumCancel = cancel;
        const gen = ++this._loadGen;

        try {
            this._desktopDir.enumerate_children_async(
                'standard::name,standard::display-name,standard::type,standard::icon,standard::is-hidden,standard::size,time::modified,thumbnail::path',
                Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT_IDLE,
                cancel,
                (dir: any, res: any) => {
                    if (this._destroyed || gen !== this._loadGen || cancel.is_cancelled())
                        return;
                    let enumerator: any;
                    try {
                        enumerator = dir.enumerate_children_finish(res);
                    } catch {
                        return;
                    }
                    const collected: any[] = [];
                    const readBatch = () => {
                        if (this._destroyed || gen !== this._loadGen || cancel.is_cancelled()) {
                            try { enumerator.close_async(GLib.PRIORITY_DEFAULT_IDLE, null, null); } catch { /* ignore */ }
                            return;
                        }
                        enumerator.next_files_async(
                            32,
                            GLib.PRIORITY_DEFAULT_IDLE,
                            cancel,
                            (en: any, bres: any) => {
                                if (this._destroyed || gen !== this._loadGen || cancel.is_cancelled()) {
                                    try { en.close_async(GLib.PRIORITY_DEFAULT_IDLE, null, null); } catch { /* ignore */ }
                                    return;
                                }
                                let files: any[];
                                try {
                                    files = en.next_files_finish(bres) ?? [];
                                } catch {
                                    files = [];
                                }
                                if (files.length === 0) {
                                    try { en.close_async(GLib.PRIORITY_DEFAULT_IDLE, null, null); } catch { /* ignore */ }
                                    this._reconcileIcons(collected, gen);
                                    return;
                                }
                                for (const fi of files) {
                                    if (!fi.get_is_hidden())
                                        collected.push(fi);
                                }
                                readBatch();
                            },
                        );
                    };
                    readBatch();
                },
            );
        } catch {
            // desktop directory missing or inaccessible
        }
    }

    /**
     * Incremental desktop tile reconciliation: only creates new files, updates changed
     * files, and removes deleted files (ZERO full-grid teardown churn!).
     */
    private _reconcileIcons(infos: any[], gen: number): void {
        if (this._destroyed || gen !== this._loadGen || !isActorAlive(this._layer))
            return;

        infos.sort((a, b) => (a.get_display_name() || '').localeCompare(b.get_display_name() || ''));

        const seen = new Set<string>();
        const ordered: string[] = [];

        for (const fi of infos) {
            const name: string = fi.get_name();
            const displayName: string = fi.get_display_name() || name;
            const mtime = Number(fi.get_attribute_uint64?.('time::modified') ?? 0);
            const size = Number(fi.get_size?.() ?? 0);
            const thumbPath: string = String(fi.get_attribute_byte_string?.('thumbnail::path') ?? '');
            seen.add(name);
            ordered.push(name);

            const existing = this._tiles.get(name);
            if (existing) {
                const changed = existing.displayName !== displayName ||
                    existing.mtime !== mtime ||
                    existing.size !== size ||
                    existing.thumbPath !== thumbPath;
                if (changed) {
                    existing.displayName = displayName;
                    existing.mtime = mtime;
                    existing.size = size;
                    existing.thumbPath = thumbPath;
                    if (isActorAlive(existing.tile))
                        existing.label.text = displayName;
                    this._loadTileIconAsync(existing, fi.get_icon());
                }
                continue;
            }

            const rec = this._createTile(name, displayName, mtime, size, thumbPath, fi.get_icon());
            this._tiles.set(name, rec);
            this._layer.add_child(rec.tile);
        }

        // Remove only tiles for files that no longer exist
        for (const [name, rec] of [...this._tiles.entries()]) {
            if (!seen.has(name)) {
                this._tiles.delete(name);
                if (this._selectedName === name) this._selectedName = null;
                if (rec.thumbCancel) {
                    try { rec.thumbCancel.cancel(); } catch { /* ignore */ }
                    rec.thumbCancel = null;
                }
                if (isActorAlive(rec.tile))
                    rec.tile.destroy();
            }
        }

        this._orderedNames = ordered;
        this._positionChildren();
    }

    private _createTile(
        name: string,
        displayName: string,
        mtime: number,
        size: number,
        thumbPath: string,
        fallbackGIcon: any,
    ): DesktopTileRec {
        const childFile = this._desktopDir.get_child(name);
        const uri: string = childFile.get_uri();

        const tile = new St.Bin({
            style_class: 'xde-desktop-icon',
            reactive: true,
            width: 96,
        });
        trackActor(tile);

        const box = new St.BoxLayout({
            vertical: true,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'xde-desktop-icon-box',
        });

        const icon = new St.Icon({
            style_class: 'xde-desktop-file-image',
            gicon: fallbackGIcon,
            icon_size: 48,
            x_align: Clutter.ActorAlign.CENTER,
        });
        trackActor(icon);
        box.add_child(icon);

        const label = new St.Label({
            text: displayName,
            style_class: 'xde-desktop-icon-label',
            x_align: Clutter.ActorAlign.CENTER,
        });
        label.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
        label.clutter_text.line_wrap = false;
        label.clutter_text.single_line_mode = true;
        box.add_child(label);
        tile.set_child(box);

        let lastClick = -Infinity;
        tile.connect('captured-event', (_tile: any, ev: any) => {
            if (ev.type() !== Clutter.EventType.BUTTON_PRESS) return Clutter.EVENT_PROPAGATE;
            if (ev.get_button() !== Clutter.BUTTON_PRIMARY) return Clutter.EVENT_PROPAGATE;
            const [px, py] = ev.get_coords();
            const [tx, ty] = tile.get_transformed_position();
            const [ix, iy] = icon.get_transformed_position();
            this._drag.start(tile, ev, {
                anchor: [px - ix - (icon.width - 48) / 2, py - iy - (icon.height - 48) / 2],
                threshold: 4,
                click: () => {
                    const now = GLib.get_monotonic_time();
                    const open = this._selectedName === name && now - lastClick <= 350_000;
                    this._selectTile(name);
                    lastClick = open ? -Infinity : now;
                    if (open) Gio.AppInfo.launch_default_for_uri_async(uri, null, null, null);
                },
                begin: () => {
                    lastClick = -Infinity;
                    this._selectTile(name);
                    tile.opacity = 110;
                    return new St.Icon({ gicon: icon.gicon, icon_size: 48, width: 48, height: 48 });
                },
                finish: () => { if (isActorAlive(tile)) tile.opacity = 255; },
                drop: (x, y) => this._moveTile(name, tx + x - px, ty + y - py),
            });
            return Clutter.EVENT_STOP;
        });

        const rightClick = new Clutter.ClickGesture({
            required_button: Clutter.BUTTON_SECONDARY,
        } as any);
        rightClick.connect('recognize', () => {
            lastClick = -Infinity;
            if (Main.overview.visible || Main.modalCount > 0) return;
            this._selectTile(name);
            const [px, py] = global.get_pointer();
            this._openFileContextMenu(px, py, childFile, uri);
        });
        tile.add_action(rightClick);

        const rec: DesktopTileRec = {
            name,
            displayName,
            uri,
            file: childFile,
            mtime,
            size,
            thumbPath,
            tile,
            icon,
            label,
            thumbCancel: null,
        };
        this._loadTileIconAsync(rec, fallbackGIcon);
        return rec;
    }

    public refreshIcons(): void {
        for (const rec of this._tiles.values()) {
            if (!rec.name.endsWith('.desktop') || !isActorAlive(rec.icon)) continue;
            const icon = cachedApplicationIcon(rec.name);
            if (icon) rec.icon.gicon = icon;
        }
    }

    private _loadTileIconAsync(rec: DesktopTileRec, fallbackGIcon: any): void {
        if (rec.thumbCancel) {
            try { rec.thumbCancel.cancel(); } catch { /* ignore */ }
            rec.thumbCancel = null;
        }
        if (rec.name.endsWith('.desktop')) {
            const appIcon = cachedApplicationIcon(rec.name);
            if (appIcon && isActorAlive(rec.icon)) {
                rec.icon.gicon = appIcon;
                return;
            }
        }
        if (!rec.thumbPath) {
            if (isActorAlive(rec.icon)) rec.icon.gicon = fallbackGIcon;
            return;
        }
        const cancel = new Gio.Cancellable();
        rec.thumbCancel = cancel;
        const thumbFile = Gio.File.new_for_path(rec.thumbPath);
        const size = 48 * St.ThemeContext.get_for_stage(global.stage).scale_factor;
        rec.icon.gicon = fallbackGIcon;
        thumbFile.read_async(GLib.PRIORITY_LOW, cancel, (file: any, result: any) => {
            try {
                const stream = file.read_finish(result);
                GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(stream, size, size, true, cancel,
                    (_source: any, res: any) => {
                        try {
                            const pixbuf = GdkPixbuf.Pixbuf.new_from_stream_finish(res);
                            if (!this._destroyed && !cancel.is_cancelled() && isActorAlive(rec.icon))
                                rec.icon.gicon = pixbuf;
                        } catch { /* Missing or invalid thumbnail keeps the file icon. */ }
                        finally { stream.close_async(GLib.PRIORITY_LOW, null, null); }
                    });
            } catch { /* File disappeared or load cancelled. */ }
        });
    }

    private _selectTile(name: string | null): void {
        if (this._selectedName) {
            const prev = this._tiles.get(this._selectedName);
            if (prev && isActorAlive(prev.tile))
                prev.tile.remove_style_class_name('selected');
        }
        this._selectedName = name;
        if (name) {
            const cur = this._tiles.get(name);
            if (cur && isActorAlive(cur.tile))
                cur.tile.add_style_class_name('selected');
        }
    }

    private _grid() {
        const mon = Main.layoutManager.primaryMonitor;
        const rows = Math.max(1, Math.floor((mon.height - 130) / 98));
        const cols = Math.max(1, Math.floor((mon.width - 18) / 104));
        return { mon, rows, cols, right: mon.width - 122 };
    }

    private _moveTile(name: string, x: number, y: number): void {
        const { mon, rows, cols, right } = this._grid();
        const col = Math.max(0, Math.min(cols - 1, Math.round((right + mon.x - x) / 104)));
        const row = Math.max(0, Math.min(rows - 1, Math.round((y - mon.y - 44) / 98)));
        const old = this._positions.get(name);
        if (!old) return;
        for (const [other, pos] of this._positions) {
            if (pos[0] === col && pos[1] === row) this._positions.set(other, old);
        }
        this._positions.set(name, [col, row]);
        this._positionChildren();
        if (!this._config.rawSettings?.settings_schema.has_key('desktop-positions')) return;
        this._config.rawSettings.set_value('desktop-positions',
            new GLib.Variant('a{s(ii)}', Object.fromEntries(this._positions)));
    }

    private _positionChildren(): void {
        if (!isActorAlive(this._layer) || !Main.layoutManager.primaryMonitor) return;
        const { rows, cols, right } = this._grid();
        const occupied = new Set<number>();
        if (!this._orderedNames.length) return;
        for (const [name, [col, row]] of this._positions) {
            const slot = col * rows + row;
            if (!this._tiles.has(name) || col < 0 || row < 0 || col >= cols || row >= rows || occupied.has(slot))
                this._positions.delete(name);
            else occupied.add(slot);
        }
        let next = 0;
        for (const name of this._orderedNames) {
            const rec = this._tiles.get(name);
            if (!rec || !isActorAlive(rec.tile)) continue;
            if (!this._positions.has(name)) {
                while (occupied.has(next)) next++;
                this._positions.set(name, [Math.floor(next / rows), next % rows]);
                occupied.add(next++);
            }
            const [col, row] = this._positions.get(name)!;
            rec.tile.set_position(right - col * 104, 44 + row * 98);
        }
    }

    public openSelection(): void {
        const rec = this._selectedName ? this._tiles.get(this._selectedName) : null;
        if (rec) Gio.AppInfo.launch_default_for_uri_async(rec.uri, null, null, null);
        else spawnManagedGtkArgv(['nautilus', this._desktopDir.get_path() ?? GLib.get_home_dir()]);
    }

    public createFolder(): void {
        const tryMake = (idx: number) => {
            const name = idx === 0 ? 'Untitled Folder' : `Untitled Folder ${idx + 1}`;
            const dir = this._desktopDir.get_child(name);
            try {
                dir.make_directory_async(GLib.PRIORITY_DEFAULT, null, (f: any, res: any) => {
                    try {
                        f.make_directory_finish(res);
                    } catch (e: any) {
                        if (idx < 25 && e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS))
                            tryMake(idx + 1);
                    }
                });
            } catch { /* ignore */ }
        };
        tryMake(0);
    }

    private _disconnectEscKey(): void {
        if (this._escStageId && global.stage) {
            try { global.stage.disconnect(this._escStageId); } catch { /* ignore */ }
            this._escStageId = 0;
        }
    }

    private _connectEscKey(): void {
        if (this._escStageId || !global.stage) return;
        this._escStageId = global.stage.connect('captured-event', (_s: any, ev: any) => {
            if (this._revealState === 'idle') return Clutter.EVENT_PROPAGATE;
            if (ev.type?.() === Clutter.EventType.KEY_PRESS && ev.get_key_symbol?.() === Clutter.KEY_Escape) {
                this._restoreWindows(true);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    private _clearPushedSignals(p: PushedWin): void {
        if (p.destroyId && isActorAlive(p.actor)) {
            try { p.actor.disconnect(p.destroyId); } catch { /* ignore */ }
            p.destroyId = 0;
        }
        if (p.unmanageId && p.win) {
            try { p.win.disconnect(p.unmanageId); } catch { /* ignore */ }
            p.unmanageId = 0;
        }
    }

    /**
     * Interruptible, reversible per-monitor Reveal Desktop state machine:
     * - RevealDesktop spring (0.50/0.86, Softness-aware) integrated with
     *   springStep per window, so pushing while restoring (or the reverse)
     *   continues from the live translation AND velocity — no snap, no
     *   velocity discontinuity. One timeline on the desktop layer drives
     *   every pushed window; transform-only, no layout.
     * - Computes push vectors strictly against EACH window's own monitor.
     * - Pauses `live_input` on pushed windows' glass effects to avoid large per-frame FBO churn!
     */
    private _stopRevealMotion(actor: any): void {
        actor.remove_transition('translation-x');
        actor.remove_transition('translation-y');
    }

    private _finishReveal(returning: boolean, gen: number): void {
        if (gen !== this._revealGen)
            return;
        if (returning) {
            if (this._revealState !== 'restoring') return;
            for (const p of [...this._pushed]) {
                this._clearPushedSignals(p);
                if (!isActorAlive(p.actor)) continue;
                p.actor.translation_x = p.baseTx;
                p.actor.translation_y = p.baseTy;
                p.vx = 0;
                p.vy = 0;
                this._glass.setLiveInput(p.actor, true);
            }
            this._pushed = [];
            this._setRevealState('idle');
        } else {
            if (this._revealState !== 'pushing') return;
            for (const p of this._pushed) {
                if (!isActorAlive(p.actor)) continue;
                p.actor.translation_x = p.targetTx;
                p.actor.translation_y = p.targetTy;
                p.vx = 0;
                p.vy = 0;
            }
            this._revealState = 'revealed';
        }
    }

    private _runRevealSpring(returning: boolean, gen: number): void {
        // Take the actors over from any WindowOpen spring / FLIP ease so
        // two animations never write the same transform at once. Scale and
        // opacity reset to identity; translation is ours from here on.
        for (const p of this._pushed) {
            if (!isActorAlive(p.actor)) continue;
            cancelActorMotion(p.actor);
            this._stopRevealMotion(p.actor);
            p.actor.set({ scale_x: 1.0, scale_y: 1.0, opacity: 255 });
            p.actor.set_pivot_point(0, 0);
            if (!returning)
                this._glass.setLiveInput(p.actor, false);
        }
        if (!animationsEnabled() || !isActorAlive(this._layer)) {
            this._finishReveal(returning, gen);
            return;
        }
        // macOS-measured Reveal Desktop: snappy ~180ms push / ~200ms restore
        // critically-damped spring (interruptible with carried velocity).
        const revealParams = () => ({
            response: returning ? 0.175 : 0.155,
            zeta: applySoftness(0.95, getAnimationSoftness(), false),
        });
        const capMs = Math.round(springSettleMs(revealParams()) * 1.6) + 120;
        let lastElapsed = 0;
        let finished = false;
        let handle: { stop(): void } | null = null;
        const finish = () => {
            if (finished) return;
            finished = true;
            handle?.stop();
            this._finishReveal(returning, gen);
        };
        handle = runSpringTimeline(this._layer, capMs, elapsedMs => {
            if (finished || gen !== this._revealGen)
                return;
            const dt = Math.max(1, Math.min(100, elapsedMs - lastElapsed));
            lastElapsed = elapsedMs;
            const params = revealParams();
            let settled = true;
            for (const p of this._pushed) {
                if (!isActorAlive(p.actor)) continue;
                const goalX = returning ? p.baseTx : p.targetTx;
                const goalY = returning ? p.baseTy : p.targetTy;
                const sx = springStep(
                    { x: p.actor.translation_x, v: p.vx }, goalX, params, dt);
                const sy = springStep(
                    { x: p.actor.translation_y, v: p.vy }, goalY, params, dt);
                p.vx = sx.v;
                p.vy = sy.v;
                p.actor.translation_x = sx.x;
                p.actor.translation_y = sy.x;
                if (Math.hypot(goalX - sx.x, goalY - sy.x) > 0.6 ||
                    Math.hypot(sx.v, sy.v) > 8)
                    settled = false;
            }
            if (settled)
                finish();
        }, finish);
    }

    public _toggleRevealDesktop(): void {
        if (this._revealState === 'pushing' || this._revealState === 'revealed') {
            this._restoreWindows(true);
            return;
        }

        // Avoid any full-screen St inset shadow on this path. Its initial raster
        // blocks the compositor before the second animation frame.
        const ws = global.workspace_manager.get_active_workspace();
        const wins = (ws?.list_windows?.() ?? []).filter(
            (w: any) => !w.minimized && !w.is_skip_taskbar?.() && w.get_compositor_private?.(),
        );

        // If reversing mid-restore, reuse the tracked pushed list; the
        // spring velocities in each rec carry over, so windows swing back
        // out without a velocity snap.
        if (this._revealState === 'restoring' && this._pushed.length > 0) {
            const gen = ++this._revealGen;
            this._setRevealState('pushing');
            this._connectEscKey();
            this._runRevealSpring(false, gen);
            return;
        }

        if (wins.length === 0)
            return;

        const gen = ++this._revealGen;
        this._setRevealState('pushing');
        this._pushed = [];
        this._connectEscKey();

        let pending = 0;
        for (const win of wins) {
            const actor = win.get_compositor_private();
            if (!isActorAlive(actor)) continue;
            trackActor(actor);

            const mon = Main.layoutManager.monitors[win.get_monitor?.()] ?? Main.layoutManager.primaryMonitor;
            if (!mon) continue;

            const r = win.get_frame_rect();
            const midX = mon.x + mon.width * 0.5;
            const bottomBiasY = mon.y + mon.height * 0.68;
            const cx = r.x + r.width * 0.5;
            const cy = r.y + r.height * 0.5;

            let targetTx = actor.translation_x;
            let targetTy = actor.translation_y;
            if (cy > bottomBiasY && r.height < mon.height * 0.55) {
                targetTy = mon.y + mon.height - r.y + 20;
            } else {
                const goLeft = cx < midX;
                targetTx = goLeft ? -(r.x + r.width - mon.x - 16) : (mon.x + mon.width - r.x - 16);
            }

            const rec: PushedWin = {
                win,
                actor,
                baseTx: actor.translation_x,
                baseTy: actor.translation_y,
                targetTx,
                targetTy,
                vx: 0,
                vy: 0,
                destroyId: 0,
                unmanageId: 0,
            };
            const detachRec = () => {
                this._clearPushedSignals(rec);
                const idx = this._pushed.indexOf(rec);
                if (idx >= 0) this._pushed.splice(idx, 1);
                if (this._pushed.length === 0 && this._revealState !== 'idle') {
                    cancelActorMotion(this._layer);
                    this._setRevealState('idle');
                    this._disconnectEscKey();
                }
            };
            try { rec.destroyId = actor.connect('destroy', detachRec); } catch { /* ignore */ }
            try { rec.unmanageId = win.connect('unmanaged', detachRec); } catch { /* ignore */ }
            this._pushed.push(rec);
            pending++;
        }
        if (pending === 0) {
            this._setRevealState('idle');
            this._disconnectEscKey();
            return;
        }
        this._runRevealSpring(false, gen);
    }

    public _restoreWindows(animate: boolean): void {
        if (this._revealState === 'idle' && this._pushed.length === 0)
            return;

        const gen = ++this._revealGen;
        this._disconnectEscKey();

        if (!animate || !animationsEnabled()) {
            cancelActorMotion(this._layer);
            this._setRevealState('idle');
            for (const p of [...this._pushed]) {
                this._clearPushedSignals(p);
                if (!isActorAlive(p.actor)) continue;
                try {
                    this._stopRevealMotion(p.actor);
                    p.actor.translation_x = p.baseTx;
                    p.actor.translation_y = p.baseTy;
                    p.vx = 0;
                    p.vy = 0;
                    this._glass.setLiveInput(p.actor, true);
                } catch { /* ignore */ }
            }
            this._pushed = [];
            return;
        }

        this._revealState = 'restoring';
        if (!this._pushed.some(p => isActorAlive(p.actor))) {
            this._pushed = [];
            this._setRevealState('idle');
            return;
        }
        this._runRevealSpring(true, gen);
    }

    private _openFileContextMenu(x: number, y: number, file: any, uri: string): void {
        const path = file.get_path?.() ?? '';
        this._ctxMenu ??= new XdeGlassContextMenu(this._glass, 'xde-desktop-context-menu');
        this._ctxMenu.openAt(x, y, [
            {
                type: 'item',
                label: 'Open',
                onActivate: () => {
                    try { Gio.AppInfo.launch_default_for_uri_async(uri, null, null, null); } catch { /* ignore */ }
                },
            },
            {
                type: 'item',
                label: 'Show in Files',
                onActivate: () => { if (path) spawnManagedGtkArgv(['nautilus', '--select', path]); },
            },
            { type: 'separator' },
            {
                type: 'item',
                label: 'Move to Trash',
                destructive: true,
                onActivate: () => {
                    try { file.trash_async(GLib.PRIORITY_DEFAULT, null, null); } catch { /* ignore */ }
                },
            },
        ], 'cursor');
    }

    public _openDesktopContextMenu(x: number, y: number): void {
        const deskPath = this._desktopDir.get_path?.() ?? GLib.get_home_dir();
        this._ctxMenu ??= new XdeGlassContextMenu(this._glass, 'xde-desktop-context-menu');
        this._ctxMenu.openAt(x, y, [
            {
                type: 'item',
                label: 'New Folder',
                onActivate: () => this.createFolder(),
            },
            {
                type: 'item',
                label: 'Open Desktop in Files',
                onActivate: () => spawnManagedGtkArgv(['nautilus', deskPath]),
            },
            {
                type: 'item',
                label: 'Open Terminal Here',
                onActivate: () => spawnManagedGtkArgv(['ptyxis', '--new-window', '--working-directory', deskPath]),
            },
            { type: 'separator' },
            {
                type: 'item',
                label: 'Refresh Desktop',
                onActivate: () => this._populateIconsAsync(),
            },
            {
                type: 'item',
                label: 'Change Wallpaper…',
                onActivate: () => spawnManagedGtkArgv(['gnome-control-center', 'background']),
            },
        ], 'cursor');
    }

    private _watchDesktopDir(): void {
        try {
            this._monitor = this._desktopDir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._monitorId = this._monitor.connect('changed', () => {
                if (this._reloadId) GLib.source_remove(this._reloadId);
                this._reloadId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 220, () => {
                    this._reloadId = 0;
                    this._populateIconsAsync();
                    return GLib.SOURCE_REMOVE;
                });
            });
        } catch {
            this._monitor = null;
        }
    }

    public destroy(): void {
        this._drag.cancel();
        this._destroyed = true;
        this._loadGen++;
        if (this._enumCancel) {
            try { this._enumCancel.cancel(); } catch { /* ignore */ }
            this._enumCancel = null;
        }
        for (const rec of this._tiles.values()) {
            if (rec.thumbCancel) {
                try { rec.thumbCancel.cancel(); } catch { /* ignore */ }
                rec.thumbCancel = null;
            }
            if (isActorAlive(rec.tile)) rec.tile.destroy();
        }
        this._tiles.clear();
        this._orderedNames = [];
        this._restoreWindows(false);
        this._disconnectEscKey();
        this._ctxMenu?.destroy();
        this._ctxMenu = null;
        if (this._reloadId) {
            GLib.source_remove(this._reloadId);
            this._reloadId = 0;
        }
        if (this._monitor) {
            if (this._monitorId) this._monitor.disconnect(this._monitorId);
            this._monitor.cancel();
            this._monitor = null;
        }
        for (const u of this._unsubs) u();
        this._unsubs = [];
        if (isActorAlive(this._layer))
            this._layer.destroy();
        this._layer = null;
    }
}
