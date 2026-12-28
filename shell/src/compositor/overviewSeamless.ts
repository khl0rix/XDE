import { settle } from "./timing.js";
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js';
import * as Background from 'resource:///org/gnome/shell/ui/background.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { ControlsState } from 'resource:///org/gnome/shell/ui/overviewControls.js';
import * as WindowPreview from 'resource:///org/gnome/shell/ui/windowPreview.js';
import { Workspace, WorkspaceBackground } from 'resource:///org/gnome/shell/ui/workspace.js';
import { isActorAlive, trackActor } from '../core/actorSafe.js';
import { GlassManager } from './glassManager.js';
import { MacOSSpacesBar, SPACES_BAR_COLLAPSED_H, SPACES_BAR_EXPANDED_H } from '../ui/spacesBar.js';

const TARGET_SLOW_DOWN_FACTOR = 0.82;
const OVERVIEW_WALLPAPER_BLUR_RADIUS = 18;
const DOCK_RESERVE_BOTTOM = 110;

interface MonitorStaticBackdrop {
    monitorIndex: number;
    container: any;
    bgManager: any;
    blurEffect: any;
    changedId: number;
}

/**
 * Zero-background replacement for GNOME's shrinking/moving `WorkspaceBackground`.
 * Keeps every monitor's desktop wallpaper 100% static full-screen on our independent
 * per-monitor `BackgroundManager` layers while Exposé windows spread out cleanly.
 */
const TransparentWorkspaceBackground = GObject.registerClass(
class XdeTransparentWorkspaceBackground extends WorkspaceBackground {
    _init(monitorIndex: number, stateAdjustment: any): void {
        super._init(monitorIndex, stateAdjustment);
        this.visible = false;
        this.opacity = 0;
    }

    vfunc_allocate(box: any): void {
        (this as any).set_allocation(box);
    }

    _updateBorderRadius(): void {
        // Never draw rounded workspace background cards
    }

    _updateRoundedClipBounds(): void {
        // Never crop wallpaper to workarea
    }
});

// Preserve the screen order of windows while fitting uneven aspect ratios into rows.
function spreadWindows(windows: any[], box: any): any[][] {
    if (!windows.length) return [];
    const width = box.get_width() - 56;
    const height = box.get_height() - 20;
    const centerX = (w: any) => w.boundingBox.x + w.boundingBox.width / 2;
    const centerY = (w: any) => w.boundingBox.y + w.boundingBox.height / 2;
    const sorted = [...windows].sort((a, b) => centerY(a) - centerY(b));
    let best: any[][] = [];
    let bestScore = 0;
    const gap = Math.min(26, width / (windows.length * 3), height / (windows.length * 2));
    for (let rows = 1; rows <= Math.min(windows.length, Math.ceil(Math.sqrt(windows.length) * 2)); rows++) {
        const rowHeight = (height - (rows - 1) * (gap + 18)) / rows;
        if (rowHeight <= 0) break;
        let score = 0;
        const slots = [];
        for (let i = 0; i < rows; i++) {
            const row = sorted.slice(Math.round(i * sorted.length / rows), Math.round((i + 1) * sorted.length / rows));
            row.sort((a, b) => centerX(a) - centerX(b));
            const sizes = row.map(w => {
                const rect = w.boundingBox;
                const scale = Math.min(1, rowHeight / Math.max(1, rect.height));
                return { w, width: rect.width * scale, height: rect.height * scale };
            });
            const total = sizes.reduce((sum, item) => sum + item.width, 0);
            const available = width - gap * (row.length - 1);
            const scale = Math.min(1, available / Math.max(1, total));
            let x = box.x1 + 28 + (available - total * scale) / 2;
            for (const item of sizes) {
                const h = item.height * scale;
                const w = item.width * scale;
                const y = box.y1 + 10 + i * (rowHeight + gap + 18) + (rowHeight - h) / 2;
                slots.push([Math.round(x), Math.round(y), w, h, item.w]);
                score += Math.sqrt(w * h);
                x += w + gap;
            }
        }
        if (score > bestScore) {
            bestScore = score;
            best = slots;
        }
    }
    return best;
}

function patchWorkspace(workspace: any): void {
    const layout = workspace._container.layout_manager;
    const stockSlots = layout._getWindowSlots;
    layout._getWindowSlots = function (box: any) {
        const slots = spreadWindows(this._sortedWindows, box);
        return slots.length ? slots : stockSlots.call(this, box);
    };
    Object.defineProperty(layout, '_workarea', {
        configurable: true,
        get() {
            const monitor = Main.layoutManager.monitors[this._monitorIndex];
            if (!monitor)
                return Main.layoutManager.getWorkAreaForMonitor(this._monitorIndex);
            if (this._xdeMonitor !== monitor) {
                this._xdeMonitor = monitor;
                this._xdeRect = new Mtk.Rectangle({
                    x: monitor.x,
                    y: monitor.y,
                    width: monitor.width,
                    height: monitor.height,
                });
            }
            return this._xdeRect;
        },
        set() {},
    });

    const stock = workspace._background;
    if (stock) {
        const noopBg = new TransparentWorkspaceBackground(workspace.monitorIndex, layout.stateAdjustment);
        workspace.replace_child(stock, noopBg);
        stock.destroy();
        workspace._background = noopBg;
    }
}

/**
 * macOS Tahoe Mission Control Runtime (`OverviewSeamless` v3):
 *
 * - Per-monitor independent static wallpaper layer reusing GNOME's native `BackgroundManager`:
 *   new wallpapers load asynchronously before swapping; previous valid wallpaper is always preserved.
 * - Wallpaper stays 100% at original monitor position & scale (`scale = 1.0`) — ONLY blur changes
 *   with unified gesture progress `stateAdjustment.value` (`0 -> 1`).
 * - Single unified progress drives workspaces, reusable Top Spaces Bar, `#panel`, Dock, and static
 *   backdrops cleanly across rapid reverse swipes, mid-way cancels, and consecutive switches.
 * - Actively invalidates glass backdrop caches on Overview show/hide so the very first desktop frame
 *   after exiting Overview always has complete valid background & glass sampling.
 */
export class OverviewSeamless {
    private _glass: GlassManager;
    private _prevSlowDown: number;
    private _spacesBar: MacOSSpacesBar | null = null;
    private _backdropGroup: any = null;
    private _monitorBackdrops: MonitorStaticBackdrop[] = [];
    private _stateAdjId = 0;
    private _monitorsChangedId = 0;
    private _overviewHiddenId = 0;
    private _overviewShowingId = 0;
    private _wasActive = false;

    private _origWorkspaceInit: any = null;
    private _origComputeBox: any = null;
    private _controlsLayout: any = null;
    private _origFolderIn: any = null;
    private _origFolderOut: any = null;

    // 3-finger gesture cap & stock Overview chrome suppression
    private _controlsRef: any = null;
    private _origGestureBegin: any = null;
    private _origGestureProgress: any = null;
    private _origGestureEnd: any = null;
    private _origDashShowAppsVisible: boolean | null = null;
    private _origOverviewDashVisible: boolean | null = null;
    private _restoreGrid: (() => void) | null = null;
    private _origSearchVisible: boolean | null = null;
    private _origThumbBoxVisible: boolean | null = null;
    private _origUpdateThumbBox: any = null;

    // Window preview icon fade
    private _origUpdateIconScale: any = null;

    // Suppress startup Overview
    private _startupSignalId = 0;
    private _startupHideTimerId = 0;

    constructor(glass: GlassManager) {
        this._glass = glass;
        const stSettings = St.Settings.get();
        this._prevSlowDown = stSettings.slow_down_factor;
        stSettings.slow_down_factor = TARGET_SLOW_DOWN_FACTOR;

        this._buildPerMonitorStaticBackdrops();
        this._spacesBar = new MacOSSpacesBar(
            glass,
            (monIdx: number) => this.getSharpBackgroundActor(monIdx),
        );

        this._patchStaticMissionControl();
        this._patchOverviewGesturesAndSuppressChrome();
        this._patchOverviewWindowIcons();
        this._patchFolderAnimations();
        this._connectOverviewProgressSync();
        this._suppressStartupOverview();
    }

    public get spacesBar(): MacOSSpacesBar | null {
        return this._spacesBar;
    }

    /** Backwards-compatible accessor for automated tests (primary monitor static backdrop actor). */
    public get _staticBackdrop(): any | null {
        const primaryIdx = Main.layoutManager?.primaryIndex ?? 0;
        const entry = this._monitorBackdrops.find(b => b.monitorIndex === primaryIdx) ?? this._monitorBackdrops[0];
        return entry?.container ?? null;
    }

    /** Returns the sharp, unblurred native `Meta.BackgroundActor` for Space thumbnails. */
    public getSharpBackgroundActor(monitorIndex: number): any | null {
        const entry = this._monitorBackdrops.find(b => b.monitorIndex === monitorIndex) ?? this._monitorBackdrops[0];
        const actor = entry?.bgManager?.backgroundActor;
        if (isActorAlive(actor))
            return actor;
        return Main.layoutManager?._backgroundGroup?.get_child_at_index?.(monitorIndex)
            ?? Main.layoutManager?._backgroundGroup?.get_first_child?.()
            ?? null;
    }

    private _clearPerMonitorBackdrops(): void {
        for (const b of this._monitorBackdrops) {
            if (b.changedId && b.bgManager) {
                try { b.bgManager.disconnect(b.changedId); } catch { /* ignore */ }
            }
            try { b.bgManager?.destroy?.(); } catch { /* ignore */ }
            if (isActorAlive(b.container)) {
                try { b.container.destroy(); } catch { /* ignore */ }
            }
        }
        this._monitorBackdrops = [];
    }

    private _buildPerMonitorStaticBackdrops(): void {
        const ovGroup = Main.layoutManager?.overviewGroup;
        if (!isActorAlive(ovGroup))
            return;

        if (!isActorAlive(this._backdropGroup)) {
            this._backdropGroup = new Clutter.Actor({
                name: 'xde-mc-static-backdrops',
                reactive: false,
                visible: false,
            });
            trackActor(this._backdropGroup);
            ovGroup.insert_child_at_index(this._backdropGroup, 0);
            ovGroup.add_style_class_name?.('xde-macos-mission-control');
        }

        this._clearPerMonitorBackdrops();
        const monitors = Main.layoutManager?.monitors ?? [];
        for (let i = 0; i < monitors.length; i++) {
            const mon = monitors[i];
            const container = new St.Widget({
                name: `xde-mc-backdrop-${i}`,
                x: mon.x,
                y: mon.y,
                width: mon.width,
                height: mon.height,
                reactive: false,
                clip_to_allocation: true,
                layout_manager: new Clutter.BinLayout(),
            });
            trackActor(container);

            let bgManager: any = null;
            try {
                bgManager = new (Background as any).BackgroundManager({
                    container,
                    monitorIndex: i,
                    vignette: false,
                    controlPosition: false,
                });
            } catch {
                bgManager = null;
            }

            const blurEffect = new Shell.BlurEffect({
                mode: Shell.BlurMode.ACTOR,
                radius: 0,
                brightness: 1.0,
            });
            blurEffect.enabled = false;
            container.add_effect_with_name('xde-mc-bg-blur', blurEffect);
            this._backdropGroup.add_child(container);

            let changedId = 0;
            if (bgManager?.connect) {
                changedId = bgManager.connect('changed', () => {
                    // Refresh sharp wallpaper source in Spaces Bar thumbnails once new wallpaper loads
                    this._spacesBar?.refreshWallpaperSources();
                });
            }

            this._monitorBackdrops.push({
                monitorIndex: i,
                container,
                bgManager,
                blurEffect,
                changedId,
            });
        }
    }

    private _patchStaticMissionControl(): void {
        const controlsLayout = Main.overview?._overview?.controls?.layout_manager;
        if (controlsLayout && typeof controlsLayout._computeWorkspacesBoxForState === 'function') {
            this._controlsLayout = controlsLayout;
            const orig = controlsLayout._computeWorkspacesBoxForState;
            this._origComputeBox = orig;
            controlsLayout._computeWorkspacesBoxForState = function (state: number, ...args: any[]) {
                const box = orig.call(this, state, ...args);
                const monitor = Main.layoutManager?.primaryMonitor;
                if (!monitor) return box;

                if (state === ControlsState.HIDDEN) {
                    box.set_origin(0, 0);
                    box.set_size(monitor.width, monitor.height);
                } else if (state === ControlsState.WINDOW_PICKER) {
                    const topInset = Math.min(SPACES_BAR_EXPANDED_H + 12, Math.max(SPACES_BAR_COLLAPSED_H, monitor.height * 0.19));
                    const botInset = DOCK_RESERVE_BOTTOM;
                    box.set_origin(0, topInset);
                    box.set_size(monitor.width, Math.max(200, monitor.height - topInset - botInset));
                }
                return box;
            };
        }

        if (Workspace?.prototype?._init) {
            const origInit = Workspace.prototype._init;
            this._origWorkspaceInit = origInit;
            Workspace.prototype._init = function (metaWorkspace: any, monitorIndex: number, overviewAdjustment: any) {
                origInit.call(this, metaWorkspace, monitorIndex, overviewAdjustment);
                patchWorkspace(this);
            };
        }

        const overviewActor = Main.overview?._overview;
        overviewActor?.add_style_class_name?.('xde-macos-mission-control');
    }

    private _connectOverviewProgressSync(): void {
        const controls = Main.overview?._overview?.controls;
        const adj = controls?._stateAdjustment;
        if (!adj) return;

        if (Main.layoutManager) {
            this._monitorsChangedId = Main.layoutManager.connect('monitors-changed', () => {
                this._buildPerMonitorStaticBackdrops();
                this._glass.invalidateAllCaches();
            });
        }
        if (Main.overview) {
            this._overviewShowingId = Main.overview.connect('showing', () => {
                this._glass.invalidateAllCaches();
            });
            this._overviewHiddenId = Main.overview.connect('hidden', () => {
                // Guarantee first desktop frame after Overview closes has fresh, valid glass sampling!
                if (isActorAlive(this._backdropGroup))
                    this._backdropGroup.visible = false;
                for (const b of this._monitorBackdrops) {
                    b.blurEffect.radius = 0;
                    b.blurEffect.brightness = 1.0;
                    b.blurEffect.enabled = false;
                }
                const panelBox = Main.layoutManager?.panelBox;
                if (isActorAlive(panelBox) && !Main.layoutManager?.primaryMonitor?.inFullscreen) {
                    panelBox.opacity = 255;
                    panelBox.reactive = true;
                }
                this._spacesBar?.setOverviewProgress(0);
                this._glass.invalidateAllCaches();
            });
        }

        const sync = () => {
            const raw = Math.max(0, Math.min(1, Number(adj.value) || 0));
            const active = raw > 0.004;

            if (isActorAlive(this._backdropGroup)) {
                this._backdropGroup.visible = active;
                const smooth = raw * raw * (3 - 2 * raw);
                const radius = active ? Math.round(OVERVIEW_WALLPAPER_BLUR_RADIUS * smooth) : 0;
                const brightness = active ? (1.0 - 0.05 * smooth) : 1.0;
                for (const b of this._monitorBackdrops) {
                    b.blurEffect.enabled = active && radius > 0;
                    b.blurEffect.radius = radius;
                    b.blurEffect.brightness = brightness;
                }
            }

            // Cross-fade top menu bar seamlessly in sync with the exact same gesture progress
            const panelBox = Main.layoutManager?.panelBox;
            if (isActorAlive(panelBox)) {
                if (active) {
                    panelBox.opacity = Math.round(255 * Math.max(0, 1 - raw * 1.6));
                    panelBox.reactive = false;
                } else if (!Main.layoutManager?.primaryMonitor?.inFullscreen) {
                    panelBox.opacity = 255;
                    panelBox.reactive = true;
                }
            }

            this._spacesBar?.setOverviewProgress(raw);

            if (this._wasActive !== active) {
                this._wasActive = active;
                this._glass.invalidateAllCaches();
            }
        };

        this._stateAdjId = adj.connect('notify::value', sync);
        sync();
    }

    private _patchOverviewGesturesAndSuppressChrome(): void {
        const controls = Main.overview?._overview?.controls;
        if (controls && !this._origGestureBegin) {
            this._controlsRef = controls;
            this._origGestureBegin = controls.gestureBegin;
            this._origGestureProgress = controls.gestureProgress;
            this._origGestureEnd = controls.gestureEnd;

            const origBegin = this._origGestureBegin;
            const origProgress = this._origGestureProgress;
            const origEnd = this._origGestureEnd;

            controls.gestureBegin = function (tracker: any) {
                const proxyTracker = {
                    confirmSwipe(distance: number, points: number[], currentProgress: number, cancelProgress: number) {
                        const cappedPoints = Array.isArray(points)
                            ? points.filter(p => p <= 1)
                            : [0, 1];
                        if (cappedPoints.length < 2) {
                            cappedPoints.length = 0;
                            cappedPoints.push(0, 1);
                        }
                        return tracker.confirmSwipe(
                            distance,
                            cappedPoints,
                            Math.min(currentProgress, 1),
                            Math.min(cancelProgress, 1),
                        );
                    },
                };
                return origBegin.call(this, proxyTracker);
            };

            controls.gestureProgress = function (progress: number) {
                return origProgress.call(this, Math.max(0, Math.min(progress, 1)));
            };

            controls.gestureEnd = function (target: number, duration: number, onComplete: any) {
                const end = Math.max(0, Math.min(target, 1));
                const distance = Math.abs(end - this._stateAdjustment.value);
                const remaining = Math.min(duration, 85 + 235 * distance);
                return origEnd.call(this, end, remaining, onComplete);
            };

            // The XDE launcher owns the app grid. Keep Shell's controller
            // references intact for teardown, but remove its grid from layout.
            const grid = controls._appDisplay;
            if (grid?.get_parent?.() === controls && controls._updateAppDisplayVisibility) {
                const index = controls.get_children().indexOf(grid);
                const update = controls._updateAppDisplayVisibility;
                controls._updateAppDisplayVisibility = () => {};
                grid.hide();
                controls.remove_child(grid);
                const destroyId = controls.connect('destroy', () => {
                    this._restoreGrid = null;
                    grid.destroy();
                });
                this._restoreGrid = () => {
                    controls.disconnect(destroyId);
                    controls._updateAppDisplayVisibility = update;
                    if (!grid.get_parent()) controls.insert_child_at_index(grid, index);
                    update.call(controls);
                };
            }

            if (controls._searchEntryBin) {
                this._origSearchVisible = Boolean(controls._searchEntryBin.visible);
                controls._searchEntryBin.hide();
            }

            if (controls._thumbnailsBox) {
                this._origThumbBoxVisible = Boolean(controls._thumbnailsBox.visible);
                controls._thumbnailsBox.hide();
            }
            if (typeof controls._updateThumbnailsBox === 'function') {
                this._origUpdateThumbBox = controls._updateThumbnailsBox;
                controls._updateThumbnailsBox = function () {
                    this._thumbnailsBox?.hide?.();
                };
            }
        }

        const overviewDash = Main.overview?.dash;
        if (overviewDash) {
            this._origOverviewDashVisible = Boolean(overviewDash.visible);
            overviewDash.hide();
            if (overviewDash._showAppsIcon) {
                this._origDashShowAppsVisible = Boolean(overviewDash._showAppsIcon.visible);
                overviewDash._showAppsIcon.hide();
            }
        }
    }

    private _patchOverviewWindowIcons(): void {
        const proto = WindowPreview.WindowPreview?.prototype;
        if (!proto || !proto._updateIconScale || this._origUpdateIconScale)
            return;
        this._origUpdateIconScale = proto._updateIconScale;
        proto._updateIconScale = function () {
            const { currentState, initialState, finalState } =
                this._overviewAdjustment.getStateTransitionParams();
            const visible =
                initialState === ControlsState.WINDOW_PICKER ||
                finalState === ControlsState.WINDOW_PICKER;
            const raw = visible
                ? 1 - Math.abs(ControlsState.WINDOW_PICKER - currentState)
                : 0;
            const t = Math.max(0, Math.min(1, (raw - 0.70) / 0.30));
            const smooth = t * t * (3 - 2 * t);
            this.clip_to_allocation = false;
            this._icon.set({
                scale_x: 0.38 + 0.18 * smooth,
                scale_y: 0.38 + 0.18 * smooth,
                opacity: Math.round(255 * smooth),
            });
        };
    }

    private _suppressStartupOverview(): void {
        try {
            if (Main.layoutManager?._startingUp) {
                if (Main.sessionMode && typeof Main.sessionMode.hasOverview === 'boolean') {
                    const lm = Main.layoutManager;
                    this._startupSignalId = lm.connect('startup-complete', () => {
                        if (this._startupSignalId) {
                            try { lm.disconnect(this._startupSignalId); } catch { /* ignore */ }
                            this._startupSignalId = 0;
                        }
                        if (Main.overview?.visible)
                            Main.overview.hide();
                    });
                }
                this._startupHideTimerId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    this._startupHideTimerId = 0;
                    if (Main.overview?.visible)
                        Main.overview.hide();
                    return GLib.SOURCE_REMOVE;
                });
            }
        } catch {
            // ignore
        }
    }

    private _patchFolderAnimations(): void {
        const proto = AppDisplay.AppFolderDialog?.prototype;
        if (!proto)
            return;
        this._origFolderIn = proto._zoomAndFadeIn;
        this._origFolderOut = proto._zoomAndFadeOut;

        proto._zoomAndFadeIn = function () {
            const [sx, sy] = this._source.get_transformed_position();
            const [dx, dy] = this.child.get_transformed_position();
            const cw = Math.max(1, this.child.width);
            const ch = Math.max(1, this.child.height);
            this.child.remove_all_transitions();
            this.child.set_pivot_point(0.5, 0.5);
            this.child.set({
                translation_x: (sx + this._source.width * 0.5) - (dx + cw * 0.5),
                translation_y: (sy + this._source.height * 0.5) - (dy + ch * 0.5),
                scale_x: Math.max(0.15, this._source.width / cw),
                scale_y: Math.max(0.15, this._source.height / ch),
                opacity: 0,
            });
            this.ease({
                background_color: new Cogl.Color({ red: 0, green: 0, blue: 0, alpha: 0 }),
                duration: 300,
                mode: settle,
            });
            this.child.ease({ opacity: 255, duration: 200, mode: settle });
            this.child.ease({
                translation_x: 0,
                translation_y: 0,
                scale_x: 1,
                scale_y: 1,
                duration: 300,
                mode: settle,
            });
            this._needsZoomAndFade = false;
        };

        proto._zoomAndFadeOut = function () {
            if (!this._isOpen)
                return;
            if (!this._source?.mapped) {
                this.hide();
                return;
            }
            const [sx, sy] = this._source.get_transformed_position();
            const [dx, dy] = this.child.get_transformed_position();
            const cw = Math.max(1, this.child.width);
            const ch = Math.max(1, this.child.height);
            this.child.remove_all_transitions();
            this.child.set_pivot_point(0.5, 0.5);
            this.child.ease({ opacity: 0, delay: 40, duration: 200, mode: settle });
            this.child.ease({
                translation_x: (sx + this._source.width * 0.5) - (dx + cw * 0.5),
                translation_y: (sy + this._source.height * 0.5) - (dy + ch * 0.5),
                scale_x: Math.max(0.15, this._source.width / cw),
                scale_y: Math.max(0.15, this._source.height / ch),
                duration: 260,
                mode: settle,
                onComplete: () => {
                    this.child.set({ translation_x: 0, translation_y: 0, scale_x: 1, scale_y: 1, opacity: 255 });
                    this.hide();
                    this._popdownCallbacks?.forEach((fn: () => void) => fn());
                    this._popdownCallbacks = [];
                },
            });
            this._needsZoomAndFade = false;
        };
    }

    public destroy(): void {
        St.Settings.get().slow_down_factor = this._prevSlowDown;

        if (this._stateAdjId) {
            const adj = Main.overview?._overview?.controls?._stateAdjustment;
            if (adj) {
                try { adj.disconnect(this._stateAdjId); } catch { /* ignore */ }
            }
            this._stateAdjId = 0;
        }
        if (this._overviewShowingId && Main.overview) {
            try { Main.overview.disconnect(this._overviewShowingId); } catch { /* ignore */ }
            this._overviewShowingId = 0;
        }
        if (this._overviewHiddenId && Main.overview) {
            try { Main.overview.disconnect(this._overviewHiddenId); } catch { /* ignore */ }
            this._overviewHiddenId = 0;
        }
        if (this._monitorsChangedId && Main.layoutManager) {
            try { Main.layoutManager.disconnect(this._monitorsChangedId); } catch { /* ignore */ }
            this._monitorsChangedId = 0;
        }

        this._clearPerMonitorBackdrops();
        if (isActorAlive(this._backdropGroup))
            this._backdropGroup.destroy();
        this._backdropGroup = null;
        Main.layoutManager?.overviewGroup?.remove_style_class_name?.('xde-macos-mission-control');

        const panelBox = Main.layoutManager?.panelBox;
        if (isActorAlive(panelBox)) {
            panelBox.opacity = 255;
            panelBox.reactive = true;
        }
        Main.overview?._overview?.remove_style_class_name?.('xde-macos-mission-control');

        this._spacesBar?.destroy();
        this._spacesBar = null;

        if (this._startupSignalId && Main.layoutManager) {
            try { Main.layoutManager.disconnect(this._startupSignalId); } catch { /* ignore */ }
            this._startupSignalId = 0;
        }
        if (this._startupHideTimerId) {
            try { GLib.source_remove(this._startupHideTimerId); } catch { /* ignore */ }
            this._startupHideTimerId = 0;
        }
        this._restoreGrid?.();
        this._restoreGrid = null;
        if (this._controlsRef) {
            if (this._origGestureBegin) this._controlsRef.gestureBegin = this._origGestureBegin;
            if (this._origGestureProgress) this._controlsRef.gestureProgress = this._origGestureProgress;
            if (this._origGestureEnd) this._controlsRef.gestureEnd = this._origGestureEnd;
            if (this._origUpdateThumbBox) this._controlsRef._updateThumbnailsBox = this._origUpdateThumbBox;
            if (this._origSearchVisible !== null && this._controlsRef._searchEntryBin)
                this._controlsRef._searchEntryBin.visible = this._origSearchVisible;
            if (this._origThumbBoxVisible !== null && this._controlsRef._thumbnailsBox)
                this._controlsRef._thumbnailsBox.visible = this._origThumbBoxVisible;
            this._controlsRef = null;
            this._origGestureBegin = null;
            this._origGestureProgress = null;
            this._origGestureEnd = null;
            this._origUpdateThumbBox = null;
        }
        if (this._origOverviewDashVisible !== null && Main.overview?.dash) {
            Main.overview.dash.visible = this._origOverviewDashVisible;
            this._origOverviewDashVisible = null;
        }
        if (this._origDashShowAppsVisible !== null && Main.overview?.dash?._showAppsIcon) {
            Main.overview.dash._showAppsIcon.visible = this._origDashShowAppsVisible;
            this._origDashShowAppsVisible = null;
        }
        if (this._origUpdateIconScale && WindowPreview.WindowPreview?.prototype) {
            WindowPreview.WindowPreview.prototype._updateIconScale = this._origUpdateIconScale;
            this._origUpdateIconScale = null;
        }
        if (this._controlsLayout && this._origComputeBox) {
            this._controlsLayout._computeWorkspacesBoxForState = this._origComputeBox;
            this._controlsLayout = null;
            this._origComputeBox = null;
        }
        if (this._origWorkspaceInit && Workspace?.prototype) {
            Workspace.prototype._init = this._origWorkspaceInit;
            this._origWorkspaceInit = null;
        }
        const proto = AppDisplay.AppFolderDialog?.prototype;
        if (proto) {
            if (this._origFolderIn) proto._zoomAndFadeIn = this._origFolderIn;
            if (this._origFolderOut) proto._zoomAndFadeOut = this._origFolderOut;
        }
    }
}
