import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { isActorAlive, SafeModalGrab, trackActor } from '../core/actorSafe.js';
import { MaterialTier } from '../core/config.js';
import { GlassManager } from '../compositor/glassManager.js';
import { animateMenuPopClose, animateMenuPopOpen, cancelActorMotion } from '../compositor/motion.js';

export type GlassMenuEntry =
    | { type: 'separator' }
    | { type: 'header'; label: string }
    | {
        type: 'submenu';
        label: string;
        shortcut?: string;
        disabled?: boolean;
        children: GlassMenuEntry[];
        onAboutToShow?: () => Promise<GlassMenuEntry[] | null> | GlassMenuEntry[] | null;
    }
    | {
        type: 'item';
        label: string;
        checked?: boolean;
        radio?: boolean;
        disabled?: boolean;
        destructive?: boolean;
        shortcut?: string;
        onActivate: () => void;
    };

export type GlassMenuPlacement = 'cursor' | 'above-anchor' | 'below-anchor';

/**
 * Zero-Leak Native Frosted Liquid Glass Context Menu (`XdeGlassContextMenu`) with Submenus.
 *
 * - Completely bypasses GNOME's `PopupMenuManager` + `BoxPointer` teardown race.
 * - Renders authentic colorless Frosted Liquid Glass with TOP & BOTTOM white+black hairlines.
 * - Supports nested macOS side-opening submenus (used by SNI/DBusMenu apps like Bowel & Dock).
 * - Immediately releases modal grab & cancels active animations on close/destroy -> ZERO freezes!
 */
export class XdeGlassContextMenu {
    private _glass: GlassManager;
    private _overlay: any = null;
    private _card: any = null;
    private _effect: any = null;
    private _subCard: any = null;
    private _subEffect: any = null;
    private _subOpen = false;
    private _subHoverTimerId = 0;
    private _grab = new SafeModalGrab();
    private _isOpen = false;
    /** Anchor-relative MenuPop pivot from the last openAt placement. */
    private _menuPivot: [number, number] = [0.5, 0];
    private _onCloseCb: (() => void) | null = null;
    private _monBounds = { x: 0, y: 0, width: 1440, height: 900 };

    constructor(glass: GlassManager, name = 'xde-glass-context-menu') {
        this._glass = glass;

        this._overlay = new St.Widget({
            name: `${name}-scrim`,
            reactive: false,
            visible: false,
        });
        trackActor(this._overlay);

        this._card = new St.BoxLayout({
            name,
            vertical: true,
            style_class: 'xde-glass-menu',
            reactive: true,
        });
        trackActor(this._card);

        this._subCard = new St.BoxLayout({
            name: `${name}-sub`,
            vertical: true,
            style_class: 'xde-glass-menu xde-glass-submenu',
            reactive: true,
            visible: false,
        });
        trackActor(this._subCard);

        this._overlay.add_child(this._card);
        this._overlay.add_child(this._subCard);
        Main.uiGroup.add_child(this._overlay);

        this._effect = this._glass.attach(this._card, {
            tier: MaterialTier.FrostedLiquidGlass,
            cornerRadius: 14,
            interactivePointer: false,
        });
        this._subEffect = this._glass.attach(this._subCard, {
            tier: MaterialTier.FrostedLiquidGlass,
            cornerRadius: 14,
            interactivePointer: false,
        });

        this._overlay.connect('button-press-event', (_a: any, ev: any) => {
            if (!this._isOpen || !isActorAlive(this._card))
                return Clutter.EVENT_PROPAGATE;
            const [ex, ey] = ev.get_coords();
            if (this._pointInsideActor(this._card, ex, ey))
                return Clutter.EVENT_PROPAGATE;
            if (this._subOpen && this._pointInsideActor(this._subCard, ex, ey))
                return Clutter.EVENT_PROPAGATE;
            this.close(false);
            return Clutter.EVENT_STOP;
        });

        this._overlay.connect('key-press-event', (_a: any, ev: any) => {
            if (!this._isOpen)
                return Clutter.EVENT_PROPAGATE;
            if (ev.get_key_symbol() === Clutter.KEY_Escape) {
                this.close(false);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    private _pointInsideActor(actor: any, x: number, y: number): boolean {
        if (!isActorAlive(actor) || !actor.visible) return false;
        const [ax, ay] = actor.get_transformed_position();
        const [aw, ah] = actor.get_transformed_size();
        return x >= ax && x <= ax + aw && y >= ay && y <= ay + ah;
    }

    public get isOpen(): boolean {
        return this._isOpen;
    }

    private _cancelSubTimer(): void {
        if (this._subHoverTimerId) {
            GLib.source_remove(this._subHoverTimerId);
            this._subHoverTimerId = 0;
        }
    }

    private _closeSubmenu(): void {
        this._cancelSubTimer();
        this._subOpen = false;
        if (isActorAlive(this._subCard)) {
            cancelActorMotion(this._subCard);
            this._subCard.visible = false;
            this._subCard.destroy_all_children();
        }
    }

    private _populateCard(targetCard: any, entries: GlassMenuEntry[], allowSubmenu: boolean): void {
        targetCard.destroy_all_children();
        const mon = this._monBounds;
        const maxMenuH = Math.max(240, mon.height - (Main.panel?.height || 28) - 48);
        const needsScroll = entries.length > 18;
        let container: any = targetCard;
        if (needsScroll) {
            const scroll = new St.ScrollView({
                hscrollbar_policy: St.PolicyType.NEVER,
                vscrollbar_policy: St.PolicyType.AUTOMATIC,
                overlay_scrollbars: true,
                x_expand: true,
            });
            scroll.style = `max-height: ${maxMenuH}px;`;
            container = new St.BoxLayout({ vertical: true, x_expand: true });
            scroll.set_child(container);
            targetCard.add_child(scroll);
        }
        const hasCheckCol = entries.some(e => e.type === 'item' && (e.checked !== undefined || e.radio));

        for (const entry of entries) {
            if (entry.type === 'separator') {
                container.add_child(new St.Widget({ style_class: 'xde-glass-menu-sep' }));
                continue;
            }
            if (entry.type === 'header') {
                const hdr = new St.Label({
                    text: entry.label,
                    style_class: 'xde-glass-menu-header',
                    x_align: Clutter.ActorAlign.START,
                });
                hdr.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                container.add_child(hdr);
                continue;
            }
            if (entry.type === 'submenu') {
                const btn = new St.Button({
                    style_class: entry.disabled ? 'xde-glass-menu-item disabled' : 'xde-glass-menu-item',
                    reactive: !entry.disabled,
                    track_hover: true,
                    can_focus: !entry.disabled,
                    x_expand: true,
                });
                const row = new St.BoxLayout({ style_class: 'xde-glass-menu-row', x_expand: true });
                if (hasCheckCol) {
                    row.add_child(new St.Label({
                        text: ' ',
                        style_class: 'xde-glass-menu-check',
                        y_align: Clutter.ActorAlign.CENTER,
                    }));
                }
                const lbl = new St.Label({
                    text: entry.label,
                    style_class: 'xde-glass-menu-label',
                    x_expand: true,
                    x_align: Clutter.ActorAlign.START,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                row.add_child(lbl);
                if (entry.shortcut) {
                    row.add_child(new St.Label({
                        text: entry.shortcut,
                        style_class: 'xde-glass-menu-shortcut',
                        y_align: Clutter.ActorAlign.CENTER,
                    }));
                }
                row.add_child(new St.Label({
                    text: '›',
                    style_class: 'xde-glass-menu-shortcut',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                btn.set_child(row);

                if (!entry.disabled && allowSubmenu) {
                    const openSub = () => {
                        if (!this._isOpen || !isActorAlive(btn)) return;
                        const renderChildren = (kids: GlassMenuEntry[]) => {
                            if (!this._isOpen || !isActorAlive(btn)) return;
                            this._openSubmenuForRow(btn, kids);
                        };
                        if (entry.onAboutToShow) {
                            Promise.resolve(entry.onAboutToShow())
                                .then(updated => renderChildren(updated && updated.length > 0 ? updated : entry.children))
                                .catch(() => renderChildren(entry.children));
                        } else {
                            renderChildren(entry.children);
                        }
                    };
                    btn.connect('enter-event', () => {
                        this._cancelSubTimer();
                        this._subHoverTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => {
                            this._subHoverTimerId = 0;
                            openSub();
                            return GLib.SOURCE_REMOVE;
                        });
                        return Clutter.EVENT_PROPAGATE;
                    });
                    btn.connect('button-press-event', (_b: any, ev: any) => {
                        if (ev.get_button() !== Clutter.BUTTON_PRIMARY) return Clutter.EVENT_PROPAGATE;
                        this._cancelSubTimer();
                        openSub();
                        return Clutter.EVENT_STOP;
                    });
                }
                container.add_child(btn);
                continue;
            }

            const cls = [
                'xde-glass-menu-item',
                entry.disabled ? 'disabled' : '',
                entry.destructive ? 'destructive' : '',
            ].filter(Boolean).join(' ');

            const btn = new St.Button({
                style_class: cls,
                reactive: !entry.disabled,
                track_hover: true,
                can_focus: !entry.disabled,
                x_expand: true,
            });
            const row = new St.BoxLayout({ style_class: 'xde-glass-menu-row', x_expand: true });

            if (hasCheckCol) {
                const glyph = entry.checked ? (entry.radio ? '●' : '✓') : ' ';
                row.add_child(new St.Label({
                    text: glyph,
                    style_class: 'xde-glass-menu-check',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }

            const lbl = new St.Label({
                text: entry.label,
                style_class: 'xde-glass-menu-label',
                x_expand: true,
                x_align: Clutter.ActorAlign.START,
                y_align: Clutter.ActorAlign.CENTER,
            });
            lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            row.add_child(lbl);

            if (entry.shortcut) {
                row.add_child(new St.Label({
                    text: entry.shortcut,
                    style_class: 'xde-glass-menu-shortcut',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }

            btn.set_child(row);
            if (allowSubmenu) {
                btn.connect('enter-event', () => {
                    this._cancelSubTimer();
                    if (this._subOpen) {
                        this._subHoverTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 140, () => {
                            this._subHoverTimerId = 0;
                            if (!this._subCard?.hover)
                                this._closeSubmenu();
                            return GLib.SOURCE_REMOVE;
                        });
                    }
                    return Clutter.EVENT_PROPAGATE;
                });
            }
            if (!entry.disabled) {
                btn.connect('button-press-event', (_b: any, ev: any) => {
                    if (ev.get_button() !== Clutter.BUTTON_PRIMARY)
                        return Clutter.EVENT_PROPAGATE;
                    this.close(true);
                    try { entry.onActivate(); } catch { /* ignore */ }
                    return Clutter.EVENT_STOP;
                });
            }
            container.add_child(btn);
        }
    }

    private _openSubmenuForRow(rowBtn: any, children: GlassMenuEntry[]): void {
        if (!isActorAlive(this._subCard) || !isActorAlive(this._card) || children.length === 0)
            return;

        this._populateCard(this._subCard, children, false);
        const [, natW] = this._subCard.get_preferred_width(-1);
        const subW = Math.max(168, Math.min(276, Math.ceil(natW)));
        this._subCard.width = subW;
        const [, natH] = this._subCard.get_preferred_height(subW);
        const subH = Math.max(34, Math.ceil(natH));

        const [cx] = this._card.get_transformed_position();
        const [cw] = this._card.get_transformed_size();
        const [, ry] = rowBtn.get_transformed_position();
        const mon = this._monBounds;
        const topPad = (Main.panel?.height || 28) + 6;

        let sx = Math.round(cx + cw + 4);
        if (sx + subW > mon.x + mon.width - 8)
            sx = Math.round(cx - subW - 4);
        sx = Math.max(mon.x + 8, Math.min(mon.x + mon.width - subW - 8, sx));
        const sy = Math.max(mon.y + topPad, Math.min(mon.y + mon.height - subH - 8, Math.round(ry - 5)));

        this._subCard.set_position(sx - mon.x, sy - mon.y);
        this._subCard.visible = true;
        this._subOpen = true;
        this._subEffect?.invalidate_cache?.();
        // MenuPop from the parent-menu edge: pivot on the side facing the
        // parent card (left when opening rightward, right when flipped).
        animateMenuPopOpen(this._subCard, this._subEffect,
            { pivot: [sx >= cx ? 0 : 1, 0.5] });
    }

    public openAt(
        anchorX: number,
        anchorY: number,
        entries: GlassMenuEntry[],
        placement: GlassMenuPlacement = 'cursor',
        onClose?: () => void,
    ): void {
        if (!isActorAlive(this._overlay) || !isActorAlive(this._card))
            return;

        // Reopening mid-close (or while open) continues the MenuPop from
        // the card's live opacity/scale instead of snapping back to the
        // closed state; close(true) below would reset both.
        const reopen = isActorAlive(this._overlay) && this._overlay.visible
            ? { startOpacity: this._card.opacity, startScale: this._card.scale_x }
            : {};
        this.close(true);
        this._onCloseCb = onClose ?? null;
        this._populateCard(this._card, entries, true);

        const mon = Main.layoutManager.currentMonitor ?? Main.layoutManager.primaryMonitor;
        if (mon) {
            this._monBounds = { x: mon.x, y: mon.y, width: mon.width, height: mon.height };
            this._overlay.set_position(mon.x, mon.y);
            this._overlay.set_size(mon.width, mon.height);
            const [, natW] = this._card.get_preferred_width(-1);
            const cardW = Math.max(186, Math.min(284, Math.ceil(natW)));
            this._card.width = cardW;
            const [, natH] = this._card.get_preferred_height(cardW);
            const cardH = Math.max(36, Math.ceil(natH));
            const topPad = (Main.panel?.height || 28) + 6;

            let px: number;
            let py: number;
            if (placement === 'above-anchor') {
                px = Math.round(anchorX - cardW * 0.5);
                py = Math.round(anchorY - cardH - 10);
            } else if (placement === 'below-anchor') {
                px = Math.round(anchorX - cardW * 0.5);
                py = Math.round(anchorY + 6);
            } else {
                px = Math.round(anchorX + 2);
                py = Math.round(anchorY + 2);
                if (px + cardW > mon.x + mon.width - 10)
                    px = Math.round(anchorX - cardW - 2);
                if (py + cardH > mon.y + mon.height - 10)
                    py = Math.round(anchorY - cardH - 2);
            }

            px = Math.max(mon.x + 8, Math.min(mon.x + mon.width - cardW - 8, px));
            py = Math.max(mon.y + topPad, Math.min(mon.y + mon.height - cardH - 8, py));
            this._card.set_position(px - mon.x, py - mon.y);
            // MenuPop grows out of the anchor point: pivot is the anchor
            // expressed in card fractions (clamped to the card edge).
            const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
            this._menuPivot = [
                clamp01((anchorX - px) / Math.max(1, cardW)),
                clamp01((anchorY - py) / Math.max(1, cardH)),
            ];
        }

        this._isOpen = true;
        this._overlay.reactive = true;
        this._overlay.visible = true;
        this._card.reactive = true;
        Main.uiGroup.set_child_above_sibling(this._overlay, null);
        this._grab.acquire(this._overlay, Shell.ActionMode.POPUP);
        this._effect?.invalidate_cache?.();
        animateMenuPopOpen(this._card, this._effect,
            { pivot: this._menuPivot, ...reopen });
    }

    public updateEntries(entries: GlassMenuEntry[]): void {
        if (!this._isOpen || !isActorAlive(this._card)) return;
        this._closeSubmenu();
        this._populateCard(this._card, entries, true);
    }

    public close(immediate = false): void {
        this._closeSubmenu();
        if (!this._isOpen) {
            this._grab.release();
            if (immediate && isActorAlive(this._overlay)) {
                this._overlay.reactive = false;
                this._overlay.visible = false;
            }
            return;
        }
        this._isOpen = false;
        this._grab.release();
        const cb = this._onCloseCb;
        this._onCloseCb = null;

        if (isActorAlive(this._overlay))
            this._overlay.reactive = false;

        if (immediate || !isActorAlive(this._card)) {
            if (isActorAlive(this._card)) {
                cancelActorMotion(this._card);
                this._card.opacity = 255;
            }
            this._effect?.set_blur_mix?.(1.0);
            this._effect?.set_opacity_factor?.(1.0);
            if (isActorAlive(this._overlay))
                this._overlay.visible = false;
            cb?.();
            return;
        }

        // The dissolve tail must not eat clicks meant for what's beneath.
        if (isActorAlive(this._card))
            this._card.reactive = false;
        animateMenuPopClose(this._card, this._effect, () => {
            if (!this._isOpen && isActorAlive(this._overlay))
                this._overlay.visible = false;
            cb?.();
        }, { pivot: this._menuPivot });
    }

    public destroy(): void {
        this.close(true);
        if (isActorAlive(this._subCard)) {
            cancelActorMotion(this._subCard);
            this._glass.detach(this._subCard);
        }
        if (isActorAlive(this._card)) {
            cancelActorMotion(this._card);
            this._glass.detach(this._card);
        }
        if (isActorAlive(this._overlay))
            this._overlay.destroy();
        this._overlay = null;
        this._card = null;
        this._effect = null;
        this._subCard = null;
        this._subEffect = null;
    }
}
