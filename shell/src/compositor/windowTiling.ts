import { settle } from "./timing.js";
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { isActorAlive, trackActor } from '../core/actorSafe.js';
import { MaterialTier } from '../core/config.js';
import { GlassManager } from './glassManager.js';

export type TileZone =
    | 'left'
    | 'right'
    | 'maximize'
    | 'top-left'
    | 'top-right'
    | 'bottom-left'
    | 'bottom-right';

interface Rect {
    x: number;
    y: number;
    width: number;
    height: number;
}

const EDGE_THRESHOLD_PX = 14;
const CORNER_BAND_PX = 110;
const TILE_GAP_PX = 6;

/**
 * Native Liquid Glass Window Tiling (`tiling-assistant@ubuntu.com` baked core parity):
 *
 * - Drag any normal resizable window to left/right/top screen edges or any of the 4 corners to
 *   preview with a smooth Capsule Liquid Glass overlay (`xde-tile-preview`) and snap on release.
 * - Keyboard shortcuts (`Super+Left`, `Super+Right`, `Super+Up`, `Super+Down`) tile half-screen,
 *   maximize, or restore pre-tile geometry cleanly with zero permanent polling overhead.
 */
export class WindowTiling {
    private _glass: GlassManager;
    private _preview: any = null;
    private _signals: Array<{ obj: any; id: number }> = [];
    private _preTileRects = new WeakMap<any, Rect>();

    private _dragWin: any = null;
    private _dragTimerId = 0;
    private _activeZone: TileZone | null = null;
    private _activeMonIdx = -1;

    constructor(glass: GlassManager) {
        this._glass = glass;
        this._buildPreview();
        this._bindDisplayEvents();
        this._bindKeyboardShortcuts();
    }

    private _buildPreview(): void {
        this._preview = new St.Widget({
            style_class: 'xde-tile-preview',
            reactive: false,
            visible: false,
            opacity: 0,
        });
        trackActor(this._preview);
        Main.layoutManager.uiGroup.add_child(this._preview);
        this._glass.attach(this._preview, {
            tier: MaterialTier.CapsuleLiquidGlass,
            cornerRadius: 18,
            interactivePointer: false,
        });
    }

    private _workArea(monIdx: number): Rect | null {
        try {
            const ws = global.workspace_manager?.get_active_workspace?.();
            const wa = ws?.get_work_area_for_monitor?.(monIdx);
            if (wa && wa.width > 100 && wa.height > 100)
                return { x: wa.x, y: wa.y, width: wa.width, height: wa.height };
        } catch { /* fallback */ }
        const mon = Main.layoutManager.monitors?.[monIdx] ?? Main.layoutManager.primaryMonitor;
        if (!mon) return null;
        const panelH = Math.max(28, Main.panel?.height || 28);
        return { x: mon.x, y: mon.y + panelH, width: mon.width, height: Math.max(100, mon.height - panelH) };
    }

    private _zoneRect(monIdx: number, zone: TileZone): Rect | null {
        const wa = this._workArea(monIdx);
        if (!wa) return null;
        const g = TILE_GAP_PX;
        const halfW = Math.floor((wa.width - g * 3) / 2);
        const halfH = Math.floor((wa.height - g * 3) / 2);
        const fullW = wa.width - g * 2;
        const fullH = wa.height - g * 2;
        switch (zone) {
            case 'maximize':
                return { x: wa.x + g, y: wa.y + g, width: fullW, height: fullH };
            case 'left':
                return { x: wa.x + g, y: wa.y + g, width: halfW, height: fullH };
            case 'right':
                return { x: wa.x + g * 2 + halfW, y: wa.y + g, width: wa.width - g * 3 - halfW, height: fullH };
            case 'top-left':
                return { x: wa.x + g, y: wa.y + g, width: halfW, height: halfH };
            case 'top-right':
                return { x: wa.x + g * 2 + halfW, y: wa.y + g, width: wa.width - g * 3 - halfW, height: halfH };
            case 'bottom-left':
                return { x: wa.x + g, y: wa.y + g * 2 + halfH, width: halfW, height: wa.height - g * 3 - halfH };
            case 'bottom-right':
                return {
                    x: wa.x + g * 2 + halfW,
                    y: wa.y + g * 2 + halfH,
                    width: wa.width - g * 3 - halfW,
                    height: wa.height - g * 3 - halfH,
                };
        }
    }

    private _detectZone(px: number, py: number): { monIdx: number; zone: TileZone | null } {
        const monitors: any[] = Main.layoutManager.monitors ?? [];
        let monIdx = Main.layoutManager.primaryIndex ?? 0;
        let mon = monitors[monIdx] ?? Main.layoutManager.primaryMonitor;
        for (let i = 0; i < monitors.length; i++) {
            const m = monitors[i];
            if (px >= m.x && px < m.x + m.width && py >= m.y && py < m.y + m.height) {
                monIdx = i;
                mon = m;
                break;
            }
        }
        if (!mon) return { monIdx, zone: null };

        const nearLeft = px <= mon.x + EDGE_THRESHOLD_PX;
        const nearRight = px >= mon.x + mon.width - EDGE_THRESHOLD_PX;
        const nearTop = py <= mon.y + Math.max(EDGE_THRESHOLD_PX, (Main.panel?.height || 28) + 4);
        const nearCornerTop = py <= mon.y + CORNER_BAND_PX;
        const nearCornerBottom = py >= mon.y + mon.height - CORNER_BAND_PX;

        if (nearLeft) {
            if (nearCornerTop) return { monIdx, zone: 'top-left' };
            if (nearCornerBottom) return { monIdx, zone: 'bottom-left' };
            return { monIdx, zone: 'left' };
        }
        if (nearRight) {
            if (nearCornerTop) return { monIdx, zone: 'top-right' };
            if (nearCornerBottom) return { monIdx, zone: 'bottom-right' };
            return { monIdx, zone: 'right' };
        }
        if (nearTop && py <= mon.y + EDGE_THRESHOLD_PX) {
            return { monIdx, zone: 'maximize' };
        }
        return { monIdx, zone: null };
    }

    private _showPreview(monIdx: number, zone: TileZone): void {
        if (!isActorAlive(this._preview)) return;
        const rect = this._zoneRect(monIdx, zone);
        if (!rect) return;

        const alreadyShowing = this._preview.visible && this._preview.opacity > 10;
        this._preview.remove_all_transitions();
        try { Main.layoutManager.uiGroup.set_child_above_sibling(this._preview, global.window_group); } catch { /* ignore */ }

        if (!alreadyShowing) {
            this._preview.set_position(rect.x + 12, rect.y + 12);
            this._preview.set_size(Math.max(40, rect.width - 24), Math.max(40, rect.height - 24));
            this._preview.opacity = 0;
            this._preview.visible = true;
        }
        this._preview.ease({
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
            opacity: 255,
            duration: 150,
            mode: settle,
        });
    }

    private _hidePreview(immediate = false): void {
        if (!isActorAlive(this._preview)) return;
        this._preview.remove_all_transitions();
        if (immediate || !this._preview.visible) {
            this._preview.opacity = 0;
            this._preview.visible = false;
            return;
        }
        this._preview.ease({
            opacity: 0,
            duration: 120,
            mode: settle,
            onComplete: () => {
                if (isActorAlive(this._preview) && !this._activeZone)
                    this._preview.visible = false;
            },
        });
    }

    public tileWindow(win: any, zone: TileZone, monIdx?: number): boolean {
        if (!win || win.get_window_type?.() !== Meta.WindowType.NORMAL || !win.allows_resize?.())
            return false;

        const targetMon = monIdx ?? win.get_monitor?.() ?? Main.layoutManager.primaryIndex ?? 0;
        const isMax = Boolean(win.maximized_horizontally && win.maximized_vertically);
        if (!this._preTileRects.has(win) && !isMax) {
            const f = win.get_frame_rect?.();
            if (f && f.width > 60 && f.height > 60)
                this._preTileRects.set(win, { x: f.x, y: f.y, width: f.width, height: f.height });
        }

        if (zone === 'maximize') {
            try { win.maximize(); } catch { /* ignore */ }
            return true;
        }

        const rect = this._zoneRect(targetMon, zone);
        if (!rect) return false;
        try {
            if (win.maximized_horizontally || win.maximized_vertically)
                win.unmaximize();
            win.move_resize_frame(true, rect.x, rect.y, rect.width, rect.height);
            return true;
        } catch {
            return false;
        }
    }

    public restoreWindow(win: any): boolean {
        if (!win) return false;
        try {
            if (win.maximized_horizontally || win.maximized_vertically) {
                win.unmaximize();
                return true;
            }
            const prev = this._preTileRects.get(win);
            if (prev) {
                this._preTileRects.delete(win);
                win.move_resize_frame(true, prev.x, prev.y, prev.width, prev.height);
                return true;
            }
        } catch { /* ignore */ }
        return false;
    }

    private _stopDragWatch(): void {
        if (this._dragTimerId) {
            GLib.source_remove(this._dragTimerId);
            this._dragTimerId = 0;
        }
        this._dragWin = null;
        this._activeZone = null;
        this._activeMonIdx = -1;
        this._hidePreview();
    }

    private _bindDisplayEvents(): void {
        const display = global.display;
        if (!display?.connect) return;

        const beginId = display.connect('grab-op-begin', (_d: any, win: any, op: number) => {
            if (op !== Meta.GrabOp.MOVING || !win || win.get_window_type?.() !== Meta.WindowType.NORMAL || !win.allows_resize?.())
                return;
            this._stopDragWatch();
            this._dragWin = win;
            // Lightweight drag-only edge watcher (0% CPU when not dragging!)
            this._dragTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 28, () => {
                if (!this._dragWin || Main.overview.visible) {
                    this._stopDragWatch();
                    return GLib.SOURCE_REMOVE;
                }
                const [px, py] = global.get_pointer();
                const { monIdx, zone } = this._detectZone(px, py);
                if (zone !== this._activeZone || monIdx !== this._activeMonIdx) {
                    this._activeZone = zone;
                    this._activeMonIdx = monIdx;
                    if (zone) this._showPreview(monIdx, zone);
                    else this._hidePreview();
                }
                return GLib.SOURCE_CONTINUE;
            });
        });

        const endId = display.connect('grab-op-end', (_d: any, win: any, op: number) => {
            if (op !== Meta.GrabOp.MOVING) return;
            const targetWin = win ?? this._dragWin;
            const zone = this._activeZone;
            const monIdx = this._activeMonIdx;
            this._stopDragWatch();
            if (targetWin && zone) {
                GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                    this.tileWindow(targetWin, zone, monIdx >= 0 ? monIdx : undefined);
                    return GLib.SOURCE_REMOVE;
                });
            }
        });

        this._signals.push({ obj: display, id: beginId }, { obj: display, id: endId });
    }

    private _bindKeyboardShortcuts(): void {
        if (!global.stage?.connect) return;
        const id = global.stage.connect('captured-event', (_s: any, ev: any) => {
            if (ev.type?.() !== Clutter.EventType.KEY_PRESS)
                return Clutter.EVENT_PROPAGATE;
            if (Main.overview.visible || Main.modalCount > 0)
                return Clutter.EVENT_PROPAGATE;

            const state = ev.get_state?.() ?? 0;
            const hasSuper = (state & Clutter.ModifierType.SUPER_MASK) !== 0 ||
                (state & Clutter.ModifierType.MOD4_MASK) !== 0;
            if (!hasSuper)
                return Clutter.EVENT_PROPAGATE;
            // Ignore when Alt or Shift is also held (let workspace / screenshot shortcuts pass through)
            if ((state & (Clutter.ModifierType.MOD1_MASK | Clutter.ModifierType.SHIFT_MASK | Clutter.ModifierType.CONTROL_MASK)) !== 0)
                return Clutter.EVENT_PROPAGATE;

            const win = global.display?.focus_window;
            if (!win || win.get_window_type?.() !== Meta.WindowType.NORMAL)
                return Clutter.EVENT_PROPAGATE;

            const sym = ev.get_key_symbol?.();
            if (sym === Clutter.KEY_Left) {
                this.tileWindow(win, 'left');
                return Clutter.EVENT_STOP;
            }
            if (sym === Clutter.KEY_Right) {
                this.tileWindow(win, 'right');
                return Clutter.EVENT_STOP;
            }
            if (sym === Clutter.KEY_Up) {
                this.tileWindow(win, 'maximize');
                return Clutter.EVENT_STOP;
            }
            if (sym === Clutter.KEY_Down) {
                this.restoreWindow(win);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._signals.push({ obj: global.stage, id });
    }

    public destroy(): void {
        this._stopDragWatch();
        for (const { obj, id } of this._signals) {
            if (isActorAlive(obj)) {
                try { obj.disconnect(id); } catch { /* ignore */ }
            }
        }
        this._signals = [];
        if (isActorAlive(this._preview)) {
            this._glass.detach(this._preview);
            try { this._preview.destroy(); } catch { /* ignore */ }
        }
        this._preview = null;
    }
}
