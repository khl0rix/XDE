import { animationsEnabled, getAnimationSoftness } from '../core/animationPolicy.js';
import { styleNotification } from '../ui/notificationCard.js';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import { AppIcon } from 'resource:///org/gnome/shell/ui/appDisplay.js';
import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as IBusManager from 'resource:///org/gnome/shell/misc/ibusManager.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';
import { isActorAlive, trackActor } from '../core/actorSafe.js';
import {
    LOCK_BLUR_FADE_MS,
    LOCK_POWER_ACTIONS,
    LOCK_POWER_ARM_MS,
    LOCK_ROLE_CLASS,
    classifyLockActor,
    lockBlurAt,
    lockClockFontSize,
    lockPowerRowPosition,
} from './lockScreenLogic.js';
import {
    OSD_SEGMENT_COUNT,
    OSD_SEGMENT_WIDTH,
    osdIconIsMuted,
    osdSegmentFills,
} from './osdLogic.js';
import { MaterialTier } from '../core/config.js';
import { springParamsFor, springSettleMs, springValue } from '../core/springTable.js';
import { GlassManager } from './glassManager.js';
import { animateNotificationSlideOut, cancelActorMotion, runSpringTimeline } from './motion.js';

interface OverlayGlassRule {
    readonly styleClass: string;
    readonly tier: MaterialTier;
    readonly cornerRadius: number;
}

const SYSTEM_OVERLAY_GLASS_RULES: readonly OverlayGlassRule[] = [
    { styleClass: 'switcher-list', tier: MaterialTier.FrostedLiquidGlass, cornerRadius: 16 },
    { styleClass: 'workspace-switcher', tier: MaterialTier.CapsuleLiquidGlass, cornerRadius: 15 },
    { styleClass: 'modal-dialog', tier: MaterialTier.FrostedLiquidGlass, cornerRadius: 16 },
    { styleClass: 'prompt-dialog', tier: MaterialTier.FrostedLiquidGlass, cornerRadius: 16 },
    { styleClass: 'run-dialog', tier: MaterialTier.FrostedLiquidGlass, cornerRadius: 15 },
    { styleClass: 'notification-banner', tier: MaterialTier.FrostedLiquidGlass, cornerRadius: 20 },
    { styleClass: 'screenshot-ui-panel', tier: MaterialTier.CapsuleLiquidGlass, cornerRadius: 16 },
    { styleClass: 'resize-popup', tier: MaterialTier.CapsuleLiquidGlass, cornerRadius: 14 },
];

const FAST_SEARCH_MAX_PENDING_MS = 750;

/**
 * 1:1 Baked System Behavior & Overlay Glass Parity Module:
 *
 * 1. IBus Rime Candidate Bar: Frosted Liquid Glass + XWayland/Electron 2x coord fix + Rime trim.
 * 2. Label-Free Glass OSD: Capsule Liquid Glass pill with a macOS 16-segment
 *    level bar (self-drawn cells replacing GNOME's continuous BarLevel).
 * 3. macOS Right-Edge Notification Toast: Frosted Liquid Glass banner + right-edge slide-in/dissolve.
 * 4. Universal System Overlays (`blur-my-shell` popup + screenshot + lockscreen 1:1 parity):
 *    Alt+Tab `.switcher-list`, `.workspace-switcher`, `.modal-dialog`/`.prompt-dialog`/`.run-dialog`,
 *    `.notification-banner`, `.screenshot-ui-panel`, `.resize-popup`, and Lockscreen atmospheric blur.
 * 5. Instant Enter-to-Launch Overview Search (`fast-app-search@local` 1:1 parity).
 */
export class SystemParity {
    private _glass: GlassManager;

    // Candidate popup patch refs
    private _candidatePopupRef: any = null;
    private _origSetDummyCursorGeometry: any = null;
    private _origCandidateUpdateVis: any = null;
    private _candidateFocusWinId = 0;
    private _candidateSignals: Array<{ actor: any; id: number }> = [];

    // OSD slider patch refs
    private _origOsdShowWindow: any = null;
    private _glassOsdBoxes = new Set<any>();
    // Per-OsdWindow segment bar state, keyed by the stock OsdWindow actor.
    private _osdSegments = new Map<any, { box: any; fills: any[] }>();

    // MessageTray toast patch refs
    private _origUpdateShowing: any = null;
    private _origHideNotification: any = null;
    private _prevBannerAlignment: number | undefined = undefined;

    // System overlay & lockscreen glass tracking
    private _overlayGlassActors = new Set<any>();
    private _overlaySignals: Array<{ obj: any; id: number }> = [];
    private _lockBlurActors = new Set<any>();
    private _lockSignals: Array<{ obj: any; id: number }> = [];
    // macOS lock-screen morph state (overlay row + blur fade + dialog refs)
    private _lockDialog: any = null;
    private _lockPowerRow: any = null;
    private _lockFadeId = 0;
    private _lockArmId = 0;
    private _lockMorphSignals: Array<{ obj: any; id: number }> = [];

    // FastAppSearch parity teardown
    private _undoFastSearch: (() => void) | null = null;

    constructor(glass: GlassManager) {
        this._glass = glass;
        this._patchCandidatePopup();
        this._patchOsdSliders();
        this._patchMessageTray();
        this._installSystemOverlayGlass();
        this._installLockscreenGlass();
        this._installFastAppSearch();
    }

    private _patchCandidatePopup(): void {
        try {
            const popup = IBusManager.getIBusManager?.()?._candidatePopup;
            if (!popup) return;
            this._candidatePopupRef = popup;
            trackActor(popup);
            let popupAlive = true;
            this._candidateSignals.push({
                actor: popup,
                id: popup.connect('destroy', () => {
                    popupAlive = false;
                    popup.__xdeDestroyed = true;
                }),
            });

            // Attach genuine Frosted Liquid Glass directly to IBus Candidate Popup bin!
            // Disable BoxPointer's OffscreenRedirect.ALWAYS so XdeGlassEffect blits the live stage.
            const candBin = popup.bin;
            if (isActorAlive(candBin)) {
                try { popup.set_offscreen_redirect?.(0 as any); } catch { /* ignore */ }
                try { popup._border?.hide?.(); } catch { /* ignore */ }
                popup.add_style_class_name?.('xde-glass-boxpointer');
                candBin.add_style_class_name?.('xde-glass-surface');
                candBin.get_child?.()?.add_style_class_name?.('xde-glass-surface');
                this._glass.attach(candBin, {
                    tier: MaterialTier.FrostedLiquidGlass,
                    cornerRadius: 16,
                    interactivePointer: false,
                });
            }

            if (typeof popup._setDummyCursorGeometry === 'function' && !this._origSetDummyCursorGeometry) {
                this._origSetDummyCursorGeometry = popup._setDummyCursorGeometry;
                const origSetGeom = this._origSetDummyCursorGeometry;
                popup._setDummyCursorGeometry = function (x: number, y: number, w: number, h: number) {
                    if (!popupAlive || String(this).includes('FINALIZED'))
                        return;
                    let nx = Number.isFinite(x) ? x : 0;
                    let ny = Number.isFinite(y) ? y : 0;
                    let nw = Number.isFinite(w) ? Math.max(0, w) : 0;
                    let nh = Number.isFinite(h) ? Math.max(0, h) : 0;
                    try {
                        const stageFocus = global.stage?.key_focus;
                        const shellHasFocus = Boolean(
                            stageFocus &&
                            stageFocus !== global.stage &&
                            !(stageFocus instanceof Meta.WindowActor),
                        );
                        const focusWin = global.display?.focus_window;
                        const rect = !shellHasFocus ? focusWin?.get_frame_rect?.() : null;
                        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
                        const invalidOrigin = nx <= 2 && ny <= 2 && nw <= 2 && nh <= 2;

                        if (rect && rect.width > 0 && rect.height > 0) {
                            const pad = 28;
                            const inRect = (px: number, py: number) =>
                                px >= rect.x - pad && px <= rect.x + rect.width + pad &&
                                py >= rect.y - pad && py <= rect.y + rect.height + pad;

                            if (invalidOrigin || !inRect(nx, ny)) {
                                if (!invalidOrigin && scale > 1 && inRect(nx / scale, ny / scale)) {
                                    nx /= scale;
                                    ny /= scale;
                                    nw /= scale;
                                    nh /= scale;
                                } else {
                                    const [ptrX, ptrY] = global.get_pointer();
                                    if (inRect(ptrX, ptrY)) {
                                        nx = ptrX;
                                        ny = ptrY;
                                        nw = Math.max(1, Math.min(nw || 1, 24));
                                        nh = Math.max(16, Math.min(nh || 20, 28));
                                    } else {
                                        nx = rect.x + Math.round(rect.width * 0.45);
                                        ny = rect.y + Math.max(48, rect.height - 72);
                                        nw = 1;
                                        nh = 20;
                                    }
                                }
                            }
                        }

                        const monIdx = focusWin && !shellHasFocus
                            ? focusWin.get_monitor()
                            : Main.layoutManager.primaryIndex;
                        const mon = Main.layoutManager.monitors?.[monIdx] ?? Main.layoutManager.primaryMonitor;
                        if (mon && mon.width > 0 && mon.height > 0) {
                            nx = Math.max(mon.x + 8, Math.min(nx, mon.x + mon.width - 16));
                            ny = Math.max(mon.y + 8, Math.min(ny, mon.y + mon.height - 16));
                        }
                    } catch {
                        // fall through to original coords
                    }
                    origSetGeom.call(this, nx, ny, nw, nh);
                };
            }

            let pending = false;
            const trimReading = () => {
                if (!popupAlive || String(popup).includes('FINALIZED')) return;
                if (!popup._candidateArea?.visible) return;
                if (popup._preeditText?.visible)
                    popup._preeditText.hide();
                if (pending || !popup._auxText) return;
                pending = true;
                Promise.resolve().then(() => {
                    pending = false;
                    if (!popupAlive || this._candidatePopupRef !== popup || !popup._candidateArea?.visible)
                        return;
                    const aux = popup._auxText;
                    const text = (aux?.text ?? '').trim().normalize('NFD');
                    if (aux?.visible && (!text || /^[a-z][a-z0-5'’ ˄˅^‸⌃·\u0300-\u036f]*$/iu.test(text)))
                        aux.hide();
                }).catch(() => {});
            };

            if (typeof popup._updateVisibility === 'function' && !this._origCandidateUpdateVis) {
                const origVis = popup._updateVisibility;
                this._origCandidateUpdateVis = origVis;
                popup._updateVisibility = function (...args: any[]) {
                    if (!popupAlive || String(this).includes('FINALIZED'))
                        return;
                    trimReading();
                    return origVis.apply(this, args);
                };
            }
            if (popup._auxText) {
                this._candidateSignals.push({
                    actor: popup._auxText,
                    id: popup._auxText.connect('notify::text', trimReading),
                });
            }

            let lastFocusWin = global.display?.focus_window ?? null;
            this._candidateFocusWinId = global.display.connect('notify::focus-window', () => {
                if (!popupAlive) return;
                const cur = global.display?.focus_window ?? null;
                if (cur !== lastFocusWin) {
                    lastFocusWin = cur;
                    const stageFocus = global.stage?.key_focus;
                    const shellHasFocus = Boolean(
                        stageFocus &&
                        stageFocus !== global.stage &&
                        !(stageFocus instanceof Meta.WindowActor),
                    );
                    try {
                        if (!shellHasFocus && popup.visible)
                            popup.close(BoxPointer.PopupAnimation.NONE);
                    } catch {
                        popupAlive = false;
                    }
                }
            });

            const area = popup._candidateArea;
            if (area) {
                area.y_align = Clutter.ActorAlign.CENTER;
                if (area._buttonBox) area._buttonBox.y_align = Clutter.ActorAlign.CENTER;
                for (const box of (area._candidateBoxes ?? [])) {
                    box.y_align = Clutter.ActorAlign.CENTER;
                    if (box._indexLabel) box._indexLabel.y_align = Clutter.ActorAlign.CENTER;
                    if (box._candidateLabel) box._candidateLabel.y_align = Clutter.ActorAlign.CENTER;
                }
            }
        } catch {
            // ignore if IBusManager unavailable
        }
    }

    /**
     * Build (once per stock OsdWindow) the macOS 16-segment bar and slot it
     * where the BarLevel sits, inside the same vbox. Returns null when the
     * stock actor tree is not the expected shape, in which case the caller
     * leaves the BarLevel visible as the fallback.
     */
    private _ensureOsdSegments(osd: any): { box: any; fills: any[] } | null {
        const existing = this._osdSegments.get(osd);
        if (existing && isActorAlive(existing.box))
            return existing;
        const levelActor = osd?._level;
        const parent = levelActor?.get_parent?.();
        if (!levelActor || !parent || typeof parent.insert_child_at_index !== 'function')
            return null;
        try {
            const box = new St.BoxLayout({
                style_class: 'xde-osd-segments',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const fills: any[] = [];
            for (let i = 0; i < OSD_SEGMENT_COUNT; i++) {
                const cell = new St.Bin({
                    style_class: 'xde-osd-segment',
                    y_align: Clutter.ActorAlign.CENTER,
                });
                const fill = new St.Widget({
                    style_class: 'xde-osd-segment-fill',
                    x_align: Clutter.ActorAlign.START,
                });
                cell.set_child(fill);
                // Bin may stretch/centre its child by default; the partial
                // fill must grow from the cell's left edge at fixed width.
                cell.x_align = Clutter.ActorAlign.START;
                box.add_child(cell);
                fills.push(fill);
            }
            const siblings = parent.get_children?.() ?? [];
            parent.insert_child_at_index(box, siblings.indexOf(levelActor) + 1);
            const state = { box, fills };
            this._osdSegments.set(osd, state);
            box.connect?.('destroy', () => {
                if (this._osdSegments.get(osd) === state)
                    this._osdSegments.delete(osd);
            });
            return state;
        } catch {
            return null;
        }
    }

    /**
     * Paint the segment cells for one OSD update. Instant by design: no
     * transitions on the cells, so reduce-motion never delays the readout
     * and held-key repeats track 1:1. Returns false if segments are
     * unavailable and the BarLevel should stay visible instead.
     */
    private _updateOsdSegments(osd: any, level: any, maxLevel: any, muted: boolean): boolean {
        const state = this._ensureOsdSegments(osd);
        if (!state)
            return false;
        const fills = osdSegmentFills(level, maxLevel, muted);
        state.box.visible = true;
        for (let i = 0; i < state.fills.length; i++) {
            const fill = state.fills[i];
            const fraction = fills[i] ?? 0;
            fill.visible = fraction > 0;
            if (fraction > 0)
                fill.width = Math.max(1, Math.round(OSD_SEGMENT_WIDTH * fraction));
        }
        return true;
    }

    private _hideOsdSegments(osd: any): void {
        const state = this._osdSegments.get(osd);
        if (state && isActorAlive(state.box))
            state.box.visible = false;
    }

    private _patchOsdSliders(): void {
        const mgr = Main.osdWindowManager;
        if (!mgr || this._origOsdShowWindow) return;

        this._origOsdShowWindow = mgr._showOsdWindow;
        const origShow = this._origOsdShowWindow;
        const glass = this._glass;
        const glassBoxes = this._glassOsdBoxes;
        const parity = this;

        mgr._showOsdWindow = function (monitorIndex: number, icon: any, label: any, level: any, maxLevel: any) {
            const hasLevel = level !== undefined && level !== null;
            const cleanLabel = hasLevel ? null : label;
            const ret = origShow.call(this, monitorIndex, icon, cleanLabel, level, maxLevel);
            try {
                const osd = this._osdWindows?.[monitorIndex];
                if (osd) {
                    const hbox = osd._hbox;
                    if (hbox && !glassBoxes.has(hbox)) {
                        glassBoxes.add(hbox);
                        glass.attach(hbox, {
                            tier: MaterialTier.CapsuleLiquidGlass,
                            // 52px-tall capsule (CSS .osd-window), radius = h/2.
                            cornerRadius: 26,
                            interactivePointer: false,
                        });
                    }
                    hbox?.add_style_class_name?.('xde-osd');
                    osd._level?.add_style_class_name?.('xde-osd-level');
                    // macOS HUD entrance: short rise + fade, no bounce. The
                    // shell animates the outer actor's opacity; we animate the
                    // inner box so the two never fight over one property.
                    if (hbox && animationsEnabled() && typeof hbox.ease === 'function') {
                        try {
                            hbox.remove_all_transitions?.();
                            hbox.translation_y = 10;
                            hbox.opacity = 0;
                            hbox.ease({
                                translation_y: 0,
                                opacity: 255,
                                duration: 220,
                                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                            });
                        } catch { /* ignore */ }
                    } else if (hbox) {
                        hbox.translation_y = 0;
                        hbox.opacity = 255;
                    }
                    if (hasLevel) {
                        hbox?.add_style_class_name?.('macos-osd-slider-only');
                        if (osd._label) osd._label.visible = false;
                        if (osd._icon) {
                            osd._icon.y_align = Clutter.ActorAlign.CENTER;
                            osd._icon.y_expand = false;
                        }
                        if (osd._vbox) {
                            osd._vbox.y_align = Clutter.ActorAlign.CENTER;
                            osd._vbox.x_expand = true;
                        }
                        // macOS 16-segment bar replaces the continuous
                        // BarLevel; muted empties the cells (the slashed
                        // speaker icon comes from GNOME) and dims the pill.
                        // No percentage label, matching the macOS HUD.
                        const muted = osdIconIsMuted(icon);
                        if (muted)
                            hbox?.add_style_class_name?.('xde-osd-muted');
                        else
                            hbox?.remove_style_class_name?.('xde-osd-muted');
                        if (parity._updateOsdSegments(osd, level, maxLevel, muted)) {
                            if (osd._level) osd._level.visible = false;
                        } else if (osd._level) {
                            // Unexpected actor tree: keep the styled
                            // BarLevel as the fallback readout.
                            osd._level.visible = true;
                            osd._level.y_align = Clutter.ActorAlign.CENTER;
                            osd._level.x_expand = true;
                        }
                    } else {
                        hbox?.remove_style_class_name?.('macos-osd-slider-only');
                        hbox?.remove_style_class_name?.('xde-osd-muted');
                        parity._hideOsdSegments(osd);
                        if (osd._icon) osd._icon.y_expand = true;
                    }
                }
            } catch {
                // ignore
            }
            return ret;
        };
    }

    private _patchMessageTray(): void {
        const tray = Main.messageTray;
        if (!tray || this._origUpdateShowing) return;

        this._prevBannerAlignment = tray.bannerAlignment;
        tray.bannerAlignment = Clutter.ActorAlign.END;

        this._origUpdateShowing = tray._updateShowingNotification;
        this._origHideNotification = tray._hideNotification;

        const prepareBanner = (banner: any) => {
            if (!isActorAlive(banner) || !(banner instanceof St.Widget)) return;
            styleNotification(banner);
            if (!this._glass.getEffect(banner)) {
                banner.add_style_class_name('xde-native-banner');
                this._glass.attach(banner, {
                    tier: MaterialTier.FrostedLiquidGlass,
                    cornerRadius: 20, interactivePointer: false,
                });
                this._overlayGlassActors.add(banner);
                banner.connect('destroy', () => this._overlayGlassActors.delete(banner));
            }
            banner.queue_redraw();
        };
        tray._updateShowingNotification = function () {
            prepareBanner(this._banner ?? this._bannerBin?.child);
            this._notification.acknowledged = true;
            this._notification.playSound();

            // If Notification Center is already open, suppress floating toast visually without
            // destroying the notification so it stays listed in Notification Center!
            if ((global as any).xdeCore?._popovers?._ncOpen) {
                const bin = this._bannerBin;
                cancelActorMotion(bin);
                bin.remove_all_transitions();
                bin.opacity = 0;
                bin.visible = false;
                this._notificationState = MessageTray.State.SHOWN;
                this._showNotificationCompleted?.();
                return;
            }
            if (this._bannerBin)
                this._bannerBin.visible = true;

            if (
                this._notification.urgency === MessageTray.Urgency.CRITICAL ||
                this._notification.source.policy.forceExpanded
            ) {
                this._expandBanner(false);
            }

            const bin = this._bannerBin;
            cancelActorMotion(bin);
            bin.remove_all_transitions();
            try { bin.remove_effect_by_name?.('exit-blur'); } catch { /* ignore */ }

            const width = Math.max(
                this._banner?.get_preferred_width?.(-1)?.[1] ?? 320,
                bin.get_preferred_width?.(-1)?.[1] ?? 320,
            );
            const fullSlideX = Math.max(372, width + 16);
            const wasHidden = this._notificationState === MessageTray.State.HIDDEN || bin.opacity < 8;
            const startX = wasHidden
                ? fullSlideX
                : Math.max(0, Math.min(fullSlideX, Number.isFinite(bin.translation_x) ? bin.translation_x : 0));
            const startScale = wasHidden ? 1.0 : (Number.isFinite(bin.scale_x) ? bin.scale_x : 1.0);
            const startY = wasHidden ? 0 : (Number.isFinite(bin.translation_y) ? bin.translation_y : 0);
            const startOp = wasHidden ? 0 : bin.opacity;

            this._notificationState = MessageTray.State.SHOWING;
            bin.y = 0;
            bin.translation_x = startX;
            bin.translation_y = startY;
            bin.set_scale(startScale, startScale);
            bin.opacity = startOp;

            const baseDur = springSettleMs(
                springParamsFor('NotificationSlide', getAnimationSoftness()));
            const frac = wasHidden ? 1.0 : Math.max(0.32, startX / Math.max(1, fullSlideX));
            const dur = Math.max(110, Math.round(baseDur * Math.pow(frac, 0.72)));

            runSpringTimeline(
                bin,
                dur,
                (_elapsedMs, progress) => {
                    if (!isActorAlive(bin)) return;
                    if ((global as any).xdeCore?._popovers?._ncOpen) {
                        cancelActorMotion(bin);
                        bin.opacity = 0;
                        bin.visible = false;
                        return;
                    }
                    const s = springValue(
                        springParamsFor('NotificationSlide', getAnimationSoftness()),
                        progress * baseDur);
                    bin.translation_x = startX * (1 - s);
                    bin.translation_y = startY * (1 - s);
                    const sc = startScale + (1.0 - startScale) * s;
                    bin.set_scale(sc, sc);
                    bin.opacity = Math.round(startOp + (255 - startOp) * Math.min(1, progress * 3.0));
                },
                () => {
                    if (isActorAlive(bin)) {
                        bin.translation_x = 0;
                        bin.translation_y = 0;
                        bin.set_scale(1, 1);
                        bin.opacity = 255;
                    }
                    if (this._notificationState === MessageTray.State.SHOWING) {
                        this._notificationState = MessageTray.State.SHOWN;
                        this._showNotificationCompleted();
                        this._updateState();
                    }
                },
            );
        };

        tray._hideNotification = function (animate: boolean) {
            this._notificationFocusGrabber.ungrabFocus();
            this._banner.disconnectObject(this);
            this._resetNotificationLeftTimeout();

            const bin = this._bannerBin;
            cancelActorMotion(bin);
            bin.remove_all_transitions();

            this._notificationState = MessageTray.State.HIDING;
            const complete = () => {
                if (isActorAlive(bin)) {
                    try { bin.remove_effect_by_name?.('exit-blur'); } catch { /* ignore */ }
                    bin.opacity = 0;
                    bin.scale_x = 1.0;
                    bin.scale_y = 1.0;
                    bin.translation_x = 0;
                    bin.translation_y = 0;
                }
                if (this._notificationState === MessageTray.State.HIDING) {
                    this._notificationState = MessageTray.State.HIDDEN;
                    this._hideNotificationCompleted();
                    this._updateState();
                }
            };

            if (animate && animationsEnabled() && bin.mapped) {
                animateNotificationSlideOut(bin, Math.max(372, bin.width + 16), complete);
            } else {
                complete();
            }
        };
    }

    /**
     * Universal System Overlay Liquid Glass (`blur-my-shell` popup + screenshot 1:1 baked parity):
     * Automatically attaches native `XdeGlassEffect` to Alt+Tab `.switcher-list`, `.workspace-switcher`,
     * `.modal-dialog`/`.prompt-dialog`/`.run-dialog`, `.notification-banner`, `.screenshot-ui-panel`,
     * and `.resize-popup` so CSS `background-color: transparent` surfaces always render crisp Liquid Glass.
     */
    private _installSystemOverlayGlass(): void {
        const tryAttachActor = (actor: any) => {
            if (!(actor instanceof St.Widget) || !isActorAlive(actor))
                return;
            if (this._overlayGlassActors.has(actor))
                return;

            for (const rule of SYSTEM_OVERLAY_GLASS_RULES) {
                if (actor.has_style_class_name?.(rule.styleClass)) {
                    trackActor(actor);
                    actor.add_style_class_name('xde-glass-surface');
                    actor.add_style_class_name('bms-popup-blurred');
                    this._glass.attach(actor, {
                        tier: rule.tier,
                        cornerRadius: rule.cornerRadius,
                        interactivePointer: false,
                    });
                    this._overlayGlassActors.add(actor);
                    const did = actor.connect('destroy', () => {
                        this._overlayGlassActors.delete(actor);
                    });
                    this._overlaySignals.push({ obj: actor, id: did });
                    return;
                }
            }
        };

        const scanSubtree = (root: any, depth = 0) => {
            // This synchronous walk borrows live children. Tracking every leaf
            // would attach destroy handlers to St.Entry's temporary ClutterText.
            if (!root || depth > 5 || root instanceof Clutter.Text)
                return;
            tryAttachActor(root);
            if (typeof root.get_children === 'function') {
                for (const c of root.get_children())
                    scanSubtree(c, depth + 1);
            }
        };

        const watchContainer = (container: any, maxDepth = 4) => {
            if (!isActorAlive(container))
                return;
            scanSubtree(container, 0);
            try {
                const id = container.connect('child-added', (_p: any, child: any) => {
                    scanSubtree(child, 0);
                    // SwitcherPopup / ModalDialog sometimes populate `.switcher-list` / `.modal-dialog` on next tick
                    if (maxDepth > 0 && !(child instanceof Clutter.Text) && isActorAlive(child)) {
                        try {
                            const cid = child.connect('child-added', (_cp: any, grand: any) => {
                                scanSubtree(grand, 1);
                            });
                            this._overlaySignals.push({ obj: child, id: cid });
                        } catch { /* ignore */ }
                    }
                });
                this._overlaySignals.push({ obj: container, id });
            } catch { /* ignore */ }
        };

        watchContainer(Main.layoutManager?.modalDialogGroup, 3);
        watchContainer(Main.screenshotUI, 3);
        watchContainer(Main.messageTray?._bannerBin, 2);
        watchContainer(Main.uiGroup, 2);
    }

    /**
     * macOS lock-screen morph on GNOME's UnlockDialog.
     *
     * Lifecycle: shell/metadata.json declares session-modes ["xde",
     * "unlock-dialog"], so the extension stays enabled across lock/unlock
     * (no disable/enable cycle) and this code runs while locked. The shield
     * dialog lives in the screen-shield group above the panel/Dock, so the
     * desktop actors staying alive underneath are never visible or clickable.
     * Do NOT branch extension bootstrap on the session mode: if the shell
     * ever started in unlock-dialog and we skipped building the desktop,
     * nothing would re-run enable() on unlock and the desktop would be gone.
     *
     * Morph = defensive actor discovery (style-class classification, see
     * lockScreenLogic.ts) + XDE style classes + a bottom Sleep/Restart/
     * Shut Down row + wallpaper blur that fades in. Every step is guarded:
     * if GNOME renames an internal, that piece simply stays stock instead of
     * breaking unlock. GDM is a separate shell process/session and is not
     * touched here (the extension is not loaded there at all).
     */
    private _installLockscreenGlass(): void {
        const shield = Main.screenShield;
        if (!shield?.connect)
            return;

        try {
            const id = shield.connect('notify::locked', () => {
                if (shield.locked) {
                    GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                        this._applyLockMorph();
                        return GLib.SOURCE_REMOVE;
                    });
                } else {
                    this._teardownLockMorph();
                }
            });
            this._lockSignals.push({ obj: shield, id });
        } catch { /* ignore */ }

        // Shell restarted / extension re-enabled while already locked.
        if (shield.locked) {
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._applyLockMorph();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    private _applyLockMorph(): void {
        const shield = Main.screenShield;
        const dialog = shield?._dialog;
        if (!shield?.locked || !isActorAlive(dialog))
            return;
        this._lockDialog = dialog;
        trackActor(dialog);
        try { dialog.add_style_class_name?.('xde-lock'); } catch { /* ignore */ }

        this._fadeInLockBlur(dialog);
        this._restyleLockActors(dialog);
        this._installLockPowerRow(dialog);
    }

    /** Wallpaper blur/dim eases in over LOCK_BLUR_FADE_MS instead of snapping. */
    private _fadeInLockBlur(dialog: any): void {
        try {
            const bgGroup = dialog?._backgroundGroup ?? dialog?._background;
            if (!isActorAlive(bgGroup))
                return;
            trackActor(bgGroup);
            let effect = bgGroup.get_effect?.('xde-lock-blur');
            if (!effect) {
                effect = new Shell.BlurEffect({
                    mode: Shell.BlurMode.ACTOR,
                    radius: 0,
                    brightness: 1,
                });
                bgGroup.add_effect_with_name('xde-lock-blur', effect);
            }
            if (!this._lockBlurActors.has(bgGroup)) {
                this._lockBlurActors.add(bgGroup);
                const did = bgGroup.connect('destroy', () => {
                    this._lockBlurActors.delete(bgGroup);
                });
                this._lockSignals.push({ obj: bgGroup, id: did });
            }

            if (this._lockFadeId) {
                GLib.source_remove(this._lockFadeId);
                this._lockFadeId = 0;
            }
            const settled = lockBlurAt(1);
            if (!animationsEnabled()) {
                effect.radius = settled.radius;
                effect.brightness = settled.brightness;
                return;
            }
            const startUs = GLib.get_monotonic_time();
            effect.radius = 0;
            effect.brightness = 1;
            this._lockFadeId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
                if (!isActorAlive(bgGroup)) {
                    this._lockFadeId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                const elapsedMs = (GLib.get_monotonic_time() - startUs) / 1000;
                const state = lockBlurAt(elapsedMs / LOCK_BLUR_FADE_MS);
                try {
                    effect.radius = state.radius;
                    effect.brightness = state.brightness;
                } catch { /* effect gone */ }
                if (elapsedMs >= LOCK_BLUR_FADE_MS) {
                    this._lockFadeId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                return GLib.SOURCE_CONTINUE;
            });
        } catch { /* ignore */ }
    }

    /**
     * Tags UnlockDialog/AuthPrompt actors with xde-lock-* classes for CSS,
     * sizes the big clock to the monitor, and puts the date above the clock
     * (macOS order; GNOME stacks clock over date).
     */
    private _restyleLockActors(dialog: any): void {
        const monH = Main.layoutManager?.primaryMonitor?.height ?? 1080;
        const clockPx = lockClockFontSize(monH);
        let clock: any = null;
        let date: any = null;

        const walk = (actor: any, depth: number): void => {
            if (!isActorAlive(actor) || depth > 7 || actor instanceof Clutter.Text)
                return;
            try {
                const classes: string[] = actor.get_style_class_name?.()?.split(/\s+/).filter(Boolean) ?? [];
                const role = classifyLockActor(classes);
                if (role) {
                    actor.add_style_class_name?.(LOCK_ROLE_CLASS[role]);
                    if (role === 'clock') {
                        clock = actor;
                        actor.set_style?.(`font-size: ${clockPx}px;`);
                        if (actor.clutter_text)
                            actor.clutter_text.x_align = Clutter.ActorAlign.CENTER;
                    } else if (role === 'date') {
                        date = actor;
                        if (actor.clutter_text)
                            actor.clutter_text.x_align = Clutter.ActorAlign.CENTER;
                    } else if (role === 'avatar') {
                        // Circular 72px avatar (CSS also enforces the shape).
                        if (typeof actor.set_size === 'function')
                            actor.set_size(72, 72);
                    } else if (role === 'passwordEntry') {
                        actor.x_align = Clutter.ActorAlign.CENTER;
                    }
                }
            } catch { /* keep walking */ }
            for (const child of (actor.get_children?.() ?? []))
                walk(child, depth + 1);
        };
        walk(dialog, 0);

        try {
            const parent = clock?.get_parent?.();
            if (parent && date && date.get_parent?.() === parent) {
                const children = parent.get_children();
                if (children.indexOf(date) > children.indexOf(clock))
                    parent.set_child_at_index(date, children.indexOf(clock));
            }
        } catch { /* order stays GNOME's */ }
    }

    /**
     * Bottom-centre Sleep / Restart / Shut Down row (macOS lock screen).
     * Restart/Shut Down are two-step ("Click again…") because the stock
     * end-session confirmation dialog would open under the shield and be
     * unreachable while locked; the second click goes through SystemActions,
     * falling back to logind if that is unavailable in unlock-dialog mode.
     */
    private _installLockPowerRow(dialog: any): void {
        if (isActorAlive(this._lockPowerRow) && this._lockPowerRow.get_parent?.() === dialog)
            return;
        this._removeLockPowerRow();

        const row = new St.BoxLayout({
            style_class: 'xde-lock-power-row',
            reactive: true,
            // If the dialog uses a BinLayout these place the row bottom-centre
            // (with the CSS margin-bottom); _installLockPowerRow also sets an
            // explicit position for fixed-layout dialogs.
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.END,
        });
        trackActor(row);

        let armedId: string | null = null;
        const disarm = () => {
            armedId = null;
            if (this._lockArmId) {
                GLib.source_remove(this._lockArmId);
                this._lockArmId = 0;
            }
            for (const btn of row.get_children?.() ?? []) {
                btn.remove_style_class_name?.('armed');
                const lbl = btn._xdeLockLabel;
                if (lbl && btn._xdeLockAction)
                    lbl.text = btn._xdeLockAction.label;
            }
        };

        for (const action of LOCK_POWER_ACTIONS) {
            const btn = new St.Button({
                style_class: 'xde-lock-power-btn',
                reactive: true,
                can_focus: false, // never steal focus from the password entry
                accessible_name: action.label,
            });
            const col = new St.BoxLayout({ vertical: true, style_class: 'xde-lock-power-col' });
            col.add_child(new St.Bin({
                style_class: 'xde-lock-power-icon-bin',
                x_align: Clutter.ActorAlign.CENTER,
                child: new St.Icon({
                    icon_name: action.iconName,
                    icon_size: 20,
                    style_class: 'xde-lock-power-icon',
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                }),
            }));
            const label = new St.Label({
                text: action.label,
                style_class: 'xde-lock-power-label',
                x_align: Clutter.ActorAlign.CENTER,
            });
            col.add_child(label);
            btn.set_child(col);
            btn._xdeLockLabel = label;
            btn._xdeLockAction = action;
            btn.connect('clicked', () => {
                if (action.needsConfirm && armedId !== action.id) {
                    disarm();
                    armedId = action.id;
                    btn.add_style_class_name('armed');
                    label.text = `Click again to ${action.label.toLowerCase()}`;
                    this._lockArmId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LOCK_POWER_ARM_MS, () => {
                        this._lockArmId = 0;
                        disarm();
                        return GLib.SOURCE_REMOVE;
                    });
                    return;
                }
                disarm();
                this._runLockPowerAction(action.id);
            });
            row.add_child(btn);
        }

        dialog.add_child(row);
        this._lockPowerRow = row;

        const place = () => {
            if (!isActorAlive(row) || !isActorAlive(dialog))
                return;
            const [, natW] = row.get_preferred_width?.(-1) ?? [0, 300];
            const [, natH] = row.get_preferred_height?.(-1) ?? [0, 76];
            const w = row.width > 0 ? row.width : natW;
            const h = row.height > 0 ? row.height : natH;
            const pos = lockPowerRowPosition(dialog.width, dialog.height, w, h);
            row.set_position(pos.x, pos.y);
        };
        try {
            const id = dialog.connect('notify::allocation', place);
            this._lockMorphSignals.push({ obj: dialog, id });
        } catch { /* ignore */ }
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            place();
            if (isActorAlive(row) && animationsEnabled() && typeof row.ease === 'function') {
                row.opacity = 0;
                row.ease({
                    opacity: 255,
                    duration: 400,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                });
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    private _runLockPowerAction(id: 'sleep' | 'restart' | 'shutdown'): void {
        try {
            const actions = SystemActions.getDefault();
            if (id === 'sleep' && actions?.activateSuspend) {
                actions.activateSuspend();
                return;
            }
            if (id === 'restart' && actions?.activateRestart) {
                actions.activateRestart();
                return;
            }
            if (id === 'shutdown' && actions?.activatePowerOff) {
                actions.activatePowerOff();
                return;
            }
            throw new Error('SystemActions unavailable');
        } catch {
            // logind fallback: non-interactive (false), polkit decides for
            // the active local session. Async so a denial never blocks unlock.
            const method = id === 'sleep' ? 'Suspend' : id === 'restart' ? 'Reboot' : 'PowerOff';
            Gio.DBus.system.call(
                'org.freedesktop.login1',
                '/org/freedesktop/login1',
                'org.freedesktop.login1.Manager',
                method,
                new GLib.Variant('(b)', [false]),
                null,
                Gio.DBusCallFlags.NONE,
                -1,
                null,
                (_conn: any, res: any) => {
                    try {
                        Gio.DBus.system.call_finish(res);
                    } catch (e) {
                        console.warn(`[XDE] lock power action ${id} denied: ${e}`);
                    }
                },
            );
        }
    }

    private _removeLockPowerRow(): void {
        if (this._lockArmId) {
            GLib.source_remove(this._lockArmId);
            this._lockArmId = 0;
        }
        if (isActorAlive(this._lockPowerRow)) {
            try { this._lockPowerRow.destroy(); } catch { /* ignore */ }
        }
        this._lockPowerRow = null;
    }

    private _teardownLockMorph(): void {
        if (this._lockFadeId) {
            GLib.source_remove(this._lockFadeId);
            this._lockFadeId = 0;
        }
        this._removeLockPowerRow();
        for (const { obj, id } of this._lockMorphSignals) {
            if (isActorAlive(obj)) {
                try { obj.disconnect(id); } catch { /* ignore */ }
            }
        }
        this._lockMorphSignals = [];
        if (isActorAlive(this._lockDialog)) {
            try { this._lockDialog.remove_style_class_name?.('xde-lock'); } catch { /* ignore */ }
        }
        this._lockDialog = null;
    }

    /**
     * Instant Enter-to-Launch Overview Search (`fast-app-search@local` 1:1 baked parity):
     * Typing in GNOME Overview and hitting Enter immediately queues & launches the top result
     * without waiting for the 150ms search debounce (`Ctrl+Enter` opens a new window).
     */
    private _installFastAppSearch(): void {
        const view = Main.overview?.searchController?._searchResults;
        if (!view?._providers?.some?.((p: any) => p.id === 'applications') ||
            typeof view._updateResults !== 'function' ||
            typeof view._doSearch !== 'function' ||
            typeof view.activateDefault !== 'function') {
            return;
        }

        const completed = new Map<any, any>();
        for (const provider of view._providers) {
            if (!provider.searchInProgress && provider.display?._terms === view.terms)
                completed.set(provider, view.terms);
        }

        let pending: { terms: any; timeout: number; openNewWindow: boolean } | null = null;
        let active = true;

        const cancel = () => {
            if (pending?.timeout)
                GLib.source_remove(pending.timeout);
            pending = null;
        };

        const getFreshSelection = (terms: any) => {
            for (const provider of view._providers) {
                const display = provider.display;
                if (completed.get(provider) !== terms || display?._terms !== terms)
                    return { ready: false, result: null };
                const result = display.visible ? display.getFirstResult() : null;
                if (result)
                    return { ready: true, result };
            }
            return { ready: true, result: null };
        };

        const tryActivate = () => {
            if (!pending) return;
            if (view.terms !== pending.terms || !Main.overview.visibleTarget) {
                cancel();
                return;
            }
            const { ready, result } = getFreshSelection(pending.terms);
            if (!ready) return;
            const openNew = pending.openNewWindow;
            cancel();
            if (result instanceof AppIcon && openNew)
                result.activate(Clutter.BUTTON_MIDDLE);
            else
                result?.activate?.();
        };

        const origUpdate = view._updateResults;
        const origActivate = view.activateDefault;
        const origReset = view._reset;

        view._updateResults = async function (provider: any, terms: any, results: any) {
            await origUpdate.call(this, provider, terms, results);
            if (!active || this.terms !== terms) return;
            completed.set(provider, terms);
            tryActivate();
        };

        view.activateDefault = function (...args: any[]) {
            const terms = this.terms;
            if (!terms?.length || !Main.overview.visibleTarget)
                return origActivate.apply(this, args);
            if (pending?.terms === terms)
                return undefined;

            const queued = this._searchTimeoutId > 0;
            if (!queued) {
                const { ready, result } = getFreshSelection(terms);
                if (ready) {
                    if (result === this._defaultResult)
                        return origActivate.apply(this, args);
                    return result?.activate?.();
                }
            }

            cancel();
            const modifiers = Clutter.get_current_event()?.get_state?.() ?? 0;
            const openNewWindow = (modifiers & Clutter.ModifierType.CONTROL_MASK) !== 0;
            const entry = { terms, timeout: 0, openNewWindow };
            entry.timeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FAST_SEARCH_MAX_PENDING_MS, () => {
                entry.timeout = 0;
                if (pending === entry) cancel();
                return GLib.SOURCE_REMOVE;
            });
            pending = entry;
            if (queued)
                this._doSearch();
            return undefined;
        };

        if (typeof origReset === 'function') {
            view._reset = function (...args: any[]) {
                cancel();
                completed.clear();
                return origReset.apply(this, args);
            };
        }

        const changedId = view.connect('terms-changed', () => {
            if (pending && pending.terms !== view.terms) cancel();
            completed.clear();
        });
        const hidingId = Main.overview.connect('hiding', cancel);

        this._undoFastSearch = () => {
            active = false;
            cancel();
            completed.clear();
            try { view.disconnect(changedId); } catch { /* ignore */ }
            try { Main.overview.disconnect(hidingId); } catch { /* ignore */ }
            view._updateResults = origUpdate;
            view.activateDefault = origActivate;
            if (typeof origReset === 'function')
                view._reset = origReset;
        };
    }

    public destroy(): void {
        // Restore FastAppSearch
        this._undoFastSearch?.();
        this._undoFastSearch = null;

        // Restore lock screen (power row, fade timer, morph classes)
        this._teardownLockMorph();
        for (const { obj, id } of this._lockSignals) {
            if (isActorAlive(obj)) {
                try { obj.disconnect(id); } catch { /* ignore */ }
            }
        }
        this._lockSignals = [];
        for (const a of this._lockBlurActors) {
            if (isActorAlive(a)) {
                try { a.remove_effect_by_name?.('xde-lock-blur'); } catch { /* ignore */ }
            }
        }
        this._lockBlurActors.clear();

        // Restore System Overlay Glass
        for (const { obj, id } of this._overlaySignals) {
            if (isActorAlive(obj)) {
                try { obj.disconnect(id); } catch { /* ignore */ }
            }
        }
        this._overlaySignals = [];
        for (const a of this._overlayGlassActors) {
            if (isActorAlive(a)) {
                this._glass.detach(a);
                try { a.remove_style_class_name?.('bms-popup-blurred'); } catch { /* ignore */ }
            }
        }
        this._overlayGlassActors.clear();

        // Restore Candidate Popup
        if (this._candidateFocusWinId) {
            try { global.display.disconnect(this._candidateFocusWinId); } catch { /* ignore */ }
            this._candidateFocusWinId = 0;
        }
        if (this._candidatePopupRef) {
            if (this._origSetDummyCursorGeometry) {
                this._candidatePopupRef._setDummyCursorGeometry = this._origSetDummyCursorGeometry;
                this._origSetDummyCursorGeometry = null;
            }
            if (this._origCandidateUpdateVis) {
                this._candidatePopupRef._updateVisibility = this._origCandidateUpdateVis;
                this._origCandidateUpdateVis = null;
            }
            this._candidatePopupRef = null;
        }
        for (const { actor, id } of this._candidateSignals) {
            try { actor.disconnect(id); } catch { /* ignore */ }
        }
        this._candidateSignals = [];

        // Restore OSD sliders
        if (this._origOsdShowWindow && Main.osdWindowManager) {
            Main.osdWindowManager._showOsdWindow = this._origOsdShowWindow;
            this._origOsdShowWindow = null;
        }
        for (const hbox of this._glassOsdBoxes) {
            if (isActorAlive(hbox)) {
                try {
                    hbox.remove_all_transitions?.();
                    hbox.translation_y = 0;
                    hbox.opacity = 255;
                    hbox.remove_style_class_name?.('xde-osd');
                    hbox.remove_style_class_name?.('macos-osd-slider-only');
                    hbox.remove_style_class_name?.('xde-osd-muted');
                } catch { /* ignore */ }
            }
            this._glass.detach(hbox);
        }
        this._glassOsdBoxes.clear();
        // Remove segment bars and hand the readout back to the BarLevel.
        for (const [osd, state] of this._osdSegments) {
            try {
                if (isActorAlive(state.box)) {
                    state.box.get_parent?.()?.remove_child?.(state.box);
                    state.box.destroy?.();
                }
                if (isActorAlive(osd?._level))
                    osd._level.visible = true;
            } catch { /* ignore */ }
        }
        this._osdSegments.clear();

        // Restore MessageTray
        const tray = Main.messageTray;
        if (tray) {
            if (this._origUpdateShowing) {
                tray._updateShowingNotification = this._origUpdateShowing;
                this._origUpdateShowing = null;
            }
            if (this._origHideNotification) {
                tray._hideNotification = this._origHideNotification;
                this._origHideNotification = null;
            }
            if (this._prevBannerAlignment !== undefined) {
                tray.bannerAlignment = this._prevBannerAlignment;
                this._prevBannerAlignment = undefined;
            }
            if (tray._bannerBin) {
                cancelActorMotion(tray._bannerBin);
                try { tray._bannerBin.remove_effect_by_name?.('exit-blur'); } catch { /* ignore */ }
                tray._bannerBin.remove_all_transitions();
                tray._bannerBin.translation_x = 0;
                tray._bannerBin.translation_y = 0;
                tray._bannerBin.scale_x = 1.0;
                tray._bannerBin.scale_y = 1.0;
            }
        }
    }
}
