import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';
import { isActorAlive, SafeModalGrab, trackActor } from '../core/actorSafe.js';
import { ConfigManager, GreenButtonAction, IconStyleKey, MaterialTier, spawnManagedGtkApp, TitlebarDoubleClickAction, WindowControlsSide } from '../core/config.js';
import { PowerProfilesClient, PowerProfileId } from '../core/powerProfiles.js';
import { GlassManager, SharedBackdropGroup } from '../compositor/glassManager.js';
import { attachGel } from '../compositor/gel.js';
import { particleFade } from '../compositor/particleFade.js';
import { runSpringTimeline, cancelActorMotion } from '../compositor/motion.js';

const CELL = 64;
const GAP = 12;
const SPAN = 2 * CELL + GAP;
const CC_WIDTH = 2 * SPAN + GAP;

interface GlassSliderHandle {
    card: any;
    fill: any;
    thumb: any;
    track: any;
    setValue(v: number): void;
}

/**
 * macOS 27 Frameless Floating Liquid Glass Control Center.
 *
 * - Zero outer opaque container box: every capsule & circle floats directly over live open windows
 *   and wallpaper, sharing ONE `XdeBackdropCapture` (10x lower GPU work than per-tile clones).
 * - Exact 60fps 2-phase Liquid Blur-Morph appear & reverse optical evaporate disappear.
 * - Live Wi-Fi, Bluetooth, ROG Power Profile, MPRIS Now Playing, Appearance/NightLight/Focus/
 *   Screenshot circular crystal toggles, Display Brightness & Sound Volume glass sliders,
 *   and `Edit Controls` continuous Liquid Glass tint slider + Icon Finish switcher.
 */
export class MacOSControlCenter {
    private _config: ConfigManager;
    private _glass: GlassManager;
    private _power: PowerProfilesClient;
    private _onOpenState?: (open: boolean) => void;
    private _onBeforeOpen?: (immediate?: boolean) => void;
    private _onTopBarScrub?: (x: number, y: number, currentId: string) => boolean;

    private _overlay: any = null;
    private _root: any = null;
    private _content: any = null;
    private _sharedGroup: SharedBackdropGroup | null = null;
    private _grab = new SafeModalGrab();
    private _isOpen = false;
    private _animatingClose = false;

    // Live UI references
    private _privacyPill: any = null;
    private _privacyLabel: any = null;
    private _wifiSubtitle: any = null;
    private _wifiBadge: any = null;
    private _btSubtitle: any = null;
    private _btBadge: any = null;
    private _powerSubtitle: any = null;
    private _powerBadge: any = null;

    private _mediaTitle: any = null;
    private _mediaControls: any = null;
    private _mediaArtist: any = null;
    private _mediaArtIcon: any = null;
    private _mediaPlayIcon: any = null;
    private _activeMprisBus: string | null = null;

    private _darkFx: any = null;
    private _darkBtn: any = null;
    private _nightFx: any = null;
    private _nightBtn: any = null;
    private _focusFx: any = null;
    private _focusBtn: any = null;

    private _displaySlider: GlassSliderHandle | null = null;
    private _soundSlider: GlassSliderHandle | null = null;
    private _editPanel: any = null;
    private _editOpen = false;
    private _glassTintSlider: GlassSliderHandle | null = null;
    private _softnessSlider: GlassSliderHandle | null = null;
    private _dockSizeSlider: GlassSliderHandle | null = null;
    private _dockMagSizeSlider: GlassSliderHandle | null = null;
    private _dockMagButtons = new Map<boolean, any>();
    private _dockHideButtons = new Map<boolean, any>();
    private _dockMinEffectButtons = new Map<boolean, any>();
    private _dockMinSlotButtons = new Map<boolean, any>();
    private _dockBounceButtons = new Map<boolean, any>();
    private _dockIndicatorButtons = new Map<boolean, any>();
    private _dockStackButtons = new Map<boolean, any>();
    private _dockTooltipButtons = new Map<boolean, any>();
    private _iconButtons = new Map<IconStyleKey, any>();
    private _tintColorButtons = new Map<string, any>();
    private _tintColorRow: any = null;
    private _winBtnSideButtons = new Map<WindowControlsSide, any>();
    private _dblClickButtons = new Map<TitlebarDoubleClickAction, any>();
    private _tileMarginButtons = new Map<boolean, any>();
    private _greenBtnButtons = new Map<GreenButtonAction, any>();

    private _ifaceSettings: any = null;
    private _colorSettings: any = null;
    private _notifSettings: any = null;
    private _rfkill: any = null;
    private _focusBadge: any = null;
    private _cancel = new Gio.Cancellable();
    private _mixer: any = null;
    private _unsubs: Array<() => void> = [];
    private _signals: Array<{ obj: any; id: number }> = [];

    constructor(
        config: ConfigManager,
        glass: GlassManager,
        power: PowerProfilesClient,
        onOpenState?: (open: boolean) => void,
        onBeforeOpen?: (immediate?: boolean) => void,
        onTopBarScrub?: (x: number, y: number, currentId: string) => boolean,
    ) {
        this._config = config;
        this._glass = glass;
        this._power = power;
        this._onOpenState = onOpenState;
        this._onBeforeOpen = onBeforeOpen;
        this._onTopBarScrub = onTopBarScrub;

        try { this._ifaceSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.interface' }); } catch { /* ignore */ }
        try { this._colorSettings = new Gio.Settings({ schema_id: 'org.gnome.settings-daemon.plugins.color' }); } catch { /* ignore */ }
        try { this._notifSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.notifications' }); } catch { /* ignore */ }
        try { this._mixer = Volume.getMixerControl?.(); } catch { /* ignore */ }

        this._build();
        this._initRadios();
        for (const [settings, key] of [
            [this._ifaceSettings, 'color-scheme'],
            [this._colorSettings, 'night-light-enabled'],
            [this._notifSettings, 'show-banners'],
        ]) {
            this._watch(settings, `changed::${key}`, () => this._syncToggles());
        }
        this._watch(this._brightnessSlider(), 'notify::value', () => this._syncBrightness());
        this._watch(this._mixer, 'default-sink-changed', () => this._syncVolume());
        this._watch(this._mixer, 'stream-changed', () => {
            if (this._isOpen) this._syncVolume();
        });

        this._unsubs.push(
            this._power.onChange(() => { if (this._isOpen) this._syncState(); }),
            this._config.onChange(() => { this._syncEditPills(); }),
        );
    }

    private _watch(obj: any, signal: string, sync: () => void): void {
        if (obj) this._signals.push({ obj, id: obj.connect(signal, sync) });
    }

    private _brightnessSlider(): any {
        const qs = Main.panel?.statusArea?.quickSettings;
        return qs?._brightness?.quickSettingsItems?.[0]?.slider ??
            qs?._backlight?.quickSettingsItems?.[0]?.slider;
    }

    private _initRadios(): void {
        const sync = () => { if (this._isOpen) this._syncRadios(); };
        const qs = Main.panel?.statusArea?.quickSettings;
        this._watch(qs?._bluetooth?._client, 'notify::active', sync);
        this._watch(qs?._bluetooth?.quickSettingsItems?.[0], 'notify::checked', sync);
        this._watch(qs?._network?._wirelessToggle, 'notify::subtitle', sync);
        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SESSION, Gio.DBusProxyFlags.NONE, null,
            'org.gnome.SettingsDaemon.Rfkill', '/org/gnome/SettingsDaemon/Rfkill',
            'org.gnome.SettingsDaemon.Rfkill', this._cancel,
            (_src: any, res: any) => {
                try {
                    const proxy = Gio.DBusProxy.new_for_bus_finish(res);
                    if (this._cancel.is_cancelled()) return;
                    this._rfkill = proxy;
                    this._watch(proxy, 'g-properties-changed', sync);
                    sync();
                } catch { /* The native Bluetooth client also tracks airplane mode. */ }
            });
    }

    private _build(): void {
        this._overlay = new St.Widget({
            name: 'xde-cc-scrim',
            reactive: true,
            visible: false,
        });
        this._overlay.connect('button-press-event', (_a: any, ev: any) => {
            const [ex, ey] = ev.get_coords();
            const [rx, ry] = this._root.get_transformed_position();
            const [rw, rh] = this._root.get_transformed_size();
            if (ex < rx || ex > rx + rw || ey < ry || ey > ry + rh) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._overlay.connect('motion-event', (_a: any, ev: any) => {
            if (!this._isOpen || !this._onTopBarScrub) return Clutter.EVENT_PROPAGATE;
            const [ex, ey] = ev.get_coords();
            if (this._onTopBarScrub(ex, ey, 'cc'))
                return Clutter.EVENT_STOP;
            return Clutter.EVENT_PROPAGATE;
        });
        this._overlay.connect('key-press-event', (_a: any, ev: any) => {
            if (ev.get_key_symbol() === Clutter.KEY_Escape) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Frameless transparent root hosting SharedBackdropGroup + floating capsules
        this._root = new St.Widget({
            name: 'xde-cc-root',
            style_class: 'xde-cc-root',
            reactive: true,
            width: CC_WIDTH,
            layout_manager: new Clutter.BinLayout(),
        });

        this._content = new St.BoxLayout({
            vertical: true,
            style_class: 'xde-cc-content',
            width: CC_WIDTH,
            x_expand: true,
        });

        this._root.add_child(this._content);
        this._overlay.add_child(this._root);
        try { this._overlay.set_offscreen_redirect?.(0 as any); } catch { /* ignore */ }
        const captureAnchor = this._glass.addPanelSurround(this._overlay, this._root, this._content, 22);
        Main.uiGroup.add_child(this._overlay);
        trackActor(this._overlay);
        trackActor(this._root);
        trackActor(this._content);

        this._sharedGroup = this._glass.createSharedGroup(this._root, 13.5, captureAnchor);

        // 0. Privacy indicator pill (auto-shown when recording/mic active)
        this._privacyPill = new St.BoxLayout({
            style_class: 'xde-cc-privacy-pill',
            x_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._privacyPill.add_child(new St.Widget({ style_class: 'xde-cc-privacy-dot', y_align: Clutter.ActorAlign.CENTER }));
        this._privacyLabel = new St.Label({ text: 'Screen Recording', style_class: 'xde-cc-privacy-label', y_align: Clutter.ActorAlign.CENTER });
        this._privacyPill.add_child(this._privacyLabel);
        this._content.add_child(this._privacyPill);
        this._sharedGroup.attachCapsule(this._privacyPill, MaterialTier.CapsuleLiquidGlass, 14, false);

        // Two stacked pills and a square media tile share the same span.
        const topRow = new St.BoxLayout({ style_class: 'xde-cc-row', x_expand: true });
        const leftCol = new St.BoxLayout({ vertical: true, style_class: 'xde-cc-left-col', width: SPAN });

        const wifiTile = this._makeCapsulePill('network-wireless-symbolic', 'Wi-Fi', 'Connected', () => this._toggleWifi());
        this._wifiSubtitle = wifiTile.subtitle;
        this._wifiBadge = wifiTile.badge;
        leftCol.add_child(wifiTile.actor);

        const btTile = this._makeCapsulePill('bluetooth-active-symbolic', 'Bluetooth', 'On', () => this._toggleBluetooth());
        this._btSubtitle = btTile.subtitle;
        this._btBadge = btTile.badge;
        btTile.actor.connect('button-press-event', (_actor: any, event: any) => {
            if (event.get_button() !== Clutter.BUTTON_SECONDARY) return Clutter.EVENT_PROPAGATE;
            this.close(true);
            spawnManagedGtkApp('gnome-control-center bluetooth');
            return Clutter.EVENT_STOP;
        });
        leftCol.add_child(btTile.actor);

        const pwrTile = this._makeCapsulePill('power-profile-balanced-symbolic', 'Power', 'Balanced', () => {
            const order: PowerProfileId[] = ['power-saver', 'balanced', 'performance'];
            const idx = order.indexOf(this._power.activeProfile as PowerProfileId);
            this._power.setProfile(order[(idx + 1) % order.length]);
        });
        this._powerSubtitle = pwrTile.subtitle;
        this._powerBadge = pwrTile.badge;


        topRow.add_child(leftCol);

        // Right 2x2 Now Playing glass card
        const mediaCard = this._buildMediaCard();
        topRow.add_child(mediaCard);
        this._content.add_child(topRow);

        // Mirror the two-cell spans across the two shortcut rows.
        const midRow = new St.BoxLayout({ style_class: 'xde-cc-circle-row', x_expand: true });

        const darkCircle = this._makeCircleToggle('weather-clear-night-symbolic', 'Appearance', () => this._toggleDarkMode());
        this._darkBtn = darkCircle.btn;
        this._darkFx = darkCircle.fx;
        midRow.add_child(pwrTile.actor);

        const nightCircle = this._makeCircleToggle('night-light-symbolic', 'Night Light', () => this._toggleNightLight());
        this._nightBtn = nightCircle.btn;
        this._nightFx = nightCircle.fx;


        const shotCircle = this._makeCircleToggle('applets-screenshooter-symbolic', 'Screenshot', () => {
            this.close();
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 180, () => {
                Main.screenshotUI?.open?.();
                return GLib.SOURCE_REMOVE;
            });
        });
        midRow.add_child(shotCircle.btn);
        const display = this._makeCircleToggle('video-display-symbolic', 'Displays', () => {
            this.close();
            spawnManagedGtkApp('gnome-control-center display');
        });
        midRow.add_child(display.btn);
        this._content.add_child(midRow);

        const lowerRow = new St.BoxLayout({ style_class: 'xde-cc-circle-row', x_expand: true });
        lowerRow.add_child(darkCircle.btn);
        lowerRow.add_child(nightCircle.btn);

        // Focus (Do Not Disturb) pill beside the circles
        const focusBtn = new St.Button({
            style_class: 'xde-cc-focus-pill', width: SPAN, height: CELL,
            reactive: true,
            can_focus: true,
            x_expand: true,
        });
        const focusBox = new St.BoxLayout({ style_class: 'xde-cc-focus-inner', x_expand: true, x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.CENTER });
        const focusBadge = new St.Bin({
            style_class: 'xde-cc-icon-badge muted',
            child: new St.Icon({ icon_name: 'notifications-disabled-symbolic', icon_size: 16 }),
            y_align: Clutter.ActorAlign.CENTER,
        });
        const focusTxt = new St.BoxLayout({ vertical: true, y_align: Clutter.ActorAlign.CENTER });
        focusTxt.add_child(new St.Label({ text: 'Focus', style_class: 'xde-cc-pill-title' }));
        this._focusBadge = focusBadge;
        focusBox.add_child(focusBadge);
        focusBox.add_child(focusTxt);
        focusBtn.set_child(focusBox);
        focusBtn.connect('clicked', () => this._toggleFocus());
        this._focusBtn = focusBtn;
        lowerRow.add_child(focusBtn);
        this._focusFx = this._sharedGroup.attachCapsule(focusBtn, MaterialTier.CapsuleLiquidGlass, CELL / 2, true);

        this._content.add_child(lowerRow);

        // 3. Display Brightness & Sound Volume Liquid Glass sliders
        this._displaySlider = this._makeGlassSlider('Display', 'display-brightness-symbolic', (val) => {
            this._setBrightness(val);
        });
        this._content.add_child(this._displaySlider.card);

        this._soundSlider = this._makeGlassSlider('Sound', 'audio-volume-high-symbolic', (val) => {
            this._setVolume(val);
        });
        this._content.add_child(this._soundSlider.card);

        // 4. Collapsible Edit Controls drawer (instant Glass Clarity + Icon Finish switcher!)
        this._editPanel = this._buildEditControlsDrawer();
        this._content.add_child(this._editPanel);

        // 5. Bottom centered `Edit Controls` pill
        const editBtn = new St.Button({
            label: 'Edit Controls',
            style_class: 'xde-cc-edit-pill',
            x_align: Clutter.ActorAlign.CENTER,
            reactive: true,
        });
        editBtn.connect('clicked', () => {
            this._editOpen = !this._editOpen;
            this._editPanel.visible = this._editOpen;
            this._sharedGroup?.syncAll();
        });
        this._content.add_child(editBtn);
        this._sharedGroup.attachCapsule(editBtn, MaterialTier.CapsuleLiquidGlass, 18, true);
    }

    private _makeCapsulePill(iconName: string, title: string, sub: string, onClick: () => void) {
        const btn = new St.Button({
            style_class: 'xde-cc-capsule', width: SPAN, height: CELL,
            reactive: true,
            can_focus: true,
            x_expand: true,
        });
        const row = new St.BoxLayout({ style_class: 'xde-cc-capsule-inner', x_expand: true, x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.CENTER });
        const badge = new St.Bin({
            style_class: 'xde-cc-icon-badge active',
            child: new St.Icon({ icon_name: iconName, icon_size: 16 }),
            y_align: Clutter.ActorAlign.CENTER,
        });
        const txt = new St.BoxLayout({ vertical: true, y_align: Clutter.ActorAlign.CENTER, x_expand: true });
        const titleLbl = new St.Label({ text: title, style_class: 'xde-cc-pill-title' });
        const subLbl = new St.Label({ text: sub, style_class: 'xde-cc-pill-sub' });
        subLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        txt.add_child(titleLbl);
        txt.add_child(subLbl);
        row.add_child(badge);
        row.add_child(txt);
        btn.set_child(row);
        btn.connect('clicked', onClick);
        this._sharedGroup?.attachCapsule(btn, MaterialTier.CapsuleLiquidGlass, CELL / 2, true);
        return { actor: btn, subtitle: subLbl, badge };
    }

    private _makeCircleToggle(iconName: string, accessibleName: string, onClick: () => void) {
        const btn = new St.Button({
            style_class: 'xde-cc-circle-btn',
            accessible_name: accessibleName,
            reactive: true,
            can_focus: true,
            width: CELL,
            height: CELL,
        });
        btn.set_child(new St.Icon({
            icon_name: iconName,
            icon_size: 20,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        // Gel press deformation on the whole glass circle (transform-only,
        // layout untouched; the attached glass effect follows the actor).
        attachGel(btn);
        btn.connect('clicked', onClick);
        const fx = this._sharedGroup?.attachCapsule(btn, MaterialTier.CrystalClearLens, CELL / 2, true);
        return { btn, fx };
    }

    private _buildMediaCard(): any {
        const card = new St.BoxLayout({
            vertical: true,
            style_class: 'xde-cc-media-card',
            width: SPAN,
            height: SPAN,
            reactive: true,
        });

        const artRow = new St.BoxLayout({ style: 'spacing: 7px;', y_align: Clutter.ActorAlign.START });
        this._mediaArtIcon = new St.Icon({
            icon_name: 'audio-x-generic-symbolic',
            icon_size: 20,
            visible: false,
        });
        const artBox = new St.Bin({
            style_class: 'xde-cc-media-art',
            child: this._mediaArtIcon,
        });
        artRow.add_child(artBox);
        card.add_child(artRow);

        const spacer = new St.Widget({ y_expand: true });
        card.add_child(spacer);

        this._mediaTitle = new St.Label({ text: 'Not Playing', style_class: 'xde-cc-media-title' });
        this._mediaTitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._mediaArtist = new St.Label({ text: 'Music', style_class: 'xde-cc-media-artist' });
        this._mediaArtist.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const details = new St.BoxLayout({ vertical: true, x_expand: true, y_align: Clutter.ActorAlign.CENTER });
        details.add_child(this._mediaTitle);
        details.add_child(this._mediaArtist);
        card.add_child(details);
        this._mediaArtist.visible = false;

        const controls = new St.BoxLayout({ style_class: 'xde-cc-media-controls', x_align: Clutter.ActorAlign.CENTER });
        const mkCtrl = (iconName: string, method: string, iconSize: number) => {
            const b = new St.Button({ style_class: 'xde-cc-media-btn', reactive: true });
            const ic = new St.Icon({ icon_name: iconName, icon_size: iconSize });
            b.set_child(ic);
            b.connect('clicked', () => this._callMpris(method));
            return { b, ic };
        };
        const prev = mkCtrl('media-seek-backward-symbolic', 'Previous', 17);
        const play = mkCtrl('media-playback-start-symbolic', 'PlayPause', 22);
        const next = mkCtrl('media-seek-forward-symbolic', 'Next', 17);
        this._mediaPlayIcon = play.ic;
        controls.add_child(prev.b);
        controls.add_child(play.b);
        controls.add_child(next.b);
        controls.opacity = 112;
        this._mediaControls = controls;
        card.add_child(controls);

        this._sharedGroup?.attachCapsule(card, MaterialTier.CapsuleLiquidGlass, 34, true);
        return card;
    }

    private _makeGlassSlider(
        title: string,
        iconName: string,
        onChange: (val: number) => void,
        opts: { glass?: boolean; leftLabel?: string; rightLabel?: string } = {},
    ): GlassSliderHandle {
        const card = new St.BoxLayout({
            vertical: true,
            style_class: 'xde-cc-slider-card',
            x_expand: true,
            reactive: true,
        });
        card.add_child(new St.Label({ text: title, style_class: 'xde-cc-slider-title' }));

        const trackWrap = new St.Widget({
            style_class: 'xde-cc-slider-track',
            reactive: true,
            x_expand: true,
            height: 28,
            layout_manager: new Clutter.FixedLayout(),
        });

        // Keep the hit target tall while painting a narrow track.
        const fill = new St.Widget({
            style_class: 'xde-cc-slider-fill',
            x: 0,
            y: 0,
            width: 180,
            height: 28,
        });
        const icon = new St.Icon({
            icon_name: iconName,
            icon_size: 15,
            style_class: 'xde-cc-slider-icon',
            x: 9,
            y: 6,
        });
        const thumb = new St.Widget({
            style_class: 'xde-cc-slider-thumb',
            x: 154,
            y: 6,
            width: 16,
            height: 16,
            visible: false,
        });

        const rail = new St.Widget({ style_class: 'xde-cc-slider-rail', x: 0, y: 0, height: 28 });
        trackWrap.add_child(rail);
        trackWrap.add_child(fill);
        trackWrap.add_child(thumb);
        trackWrap.add_child(icon);
        const endIcon = new St.Icon({
            icon_name: title === 'Display' ? 'display-brightness-symbolic' : 'audio-volume-high-symbolic',
            icon_size: 16, y: 6, visible: opts.glass !== false,
        });
        trackWrap.add_child(endIcon);
        if (title === 'Sound') {
            const row = new St.BoxLayout({ style: 'spacing: 10px;', x_expand: true });
            row.add_child(trackWrap);
            const output = new St.Button({
                accessible_name: 'Sound output', style_class: 'xde-cc-audio-output',
                child: new St.Icon({ icon_name: 'audio-headphones-symbolic', icon_size: 14 }),
                width: 26, height: 26, y_align: Clutter.ActorAlign.CENTER,
                reactive: true, can_focus: true,
            });
            output.connect('clicked', () => {
                this.close();
                spawnManagedGtkApp('gnome-control-center sound');
            });
            row.add_child(output);
            card.add_child(row);
        } else {
            card.add_child(trackWrap);
        }
        const compact = opts.glass !== false;
        if (compact) {
            card.height = CELL;
            icon.icon_name = title === 'Display' ? 'display-brightness-symbolic' : 'audio-volume-low-symbolic';
            icon.icon_size = 12;
        }
        if (opts.leftLabel || opts.rightLabel) {
            const ends = new St.BoxLayout({ x_expand: true });
            ends.add_child(new St.Label({
                text: opts.leftLabel ?? '',
                style_class: 'xde-cc-edit-hint',
                x_expand: true,
                x_align: Clutter.ActorAlign.START,
            }));
            ends.add_child(new St.Label({
                text: opts.rightLabel ?? '',
                style_class: 'xde-cc-edit-hint',
                x_align: Clutter.ActorAlign.END,
            }));
            card.add_child(ends);
        }

        let value = 0.7;
        let dragging = false;

        const inset = compact ? 21 : 0;
        const paintSlider = () => {
            if (!trackWrap.mapped && !trackWrap.has_allocation?.())
                return;
            const w = Math.max(60, trackWrap.width || (CC_WIDTH - 28));
            const clamped = Math.max(0, Math.min(1, value));
            const width = Math.max(1, w - inset * 2);
            const height = compact ? 4 : 28;
            const y = (28 - height) / 2;
            rail.set_position(inset, y);
            rail.set_size(width, height);
            fill.set_position(inset, y);
            fill.set_size(Math.max(height, Math.round(width * clamped)), height);
            fill.visible = clamped > 0;
            icon.set_position(compact ? 0 : 9, compact ? 8 : 6);
            endIcon.x = w - 16;
            icon.set_style(!compact && clamped > 0.02
                ? 'color: rgba(20,22,26,0.88);' : 'color: white;');
            thumb.visible = false;
            if (this._root?.mapped) this._root.queue_redraw();
        };

        const updateFromX = (stageX: number) => {
            const [tx] = trackWrap.get_transformed_position();
            const w = Math.max(60, trackWrap.width || (CC_WIDTH - 28));
            value = Math.max(0, Math.min(1, (stageX - tx - inset) / Math.max(1, w - 2 * inset)));
            paintSlider();
            onChange(value);
        };

        trackWrap.connect('notify::width', paintSlider);
        trackWrap.connect('notify::mapped', paintSlider);
        trackWrap.connect('button-press-event', (_a: any, ev: any) => {
            dragging = true;
            const [ex] = ev.get_coords();
            updateFromX(ex);
            return Clutter.EVENT_STOP;
        });
        trackWrap.connect('motion-event', (_a: any, ev: any) => {
            if (!dragging) return Clutter.EVENT_PROPAGATE;
            const [ex] = ev.get_coords();
            updateFromX(ex);
            return Clutter.EVENT_STOP;
        });
        trackWrap.connect('button-release-event', () => {
            dragging = false;
            return Clutter.EVENT_STOP;
        });
        trackWrap.connect('scroll-event', (_a: any, ev: any) => {
            const dir = ev.get_scroll_direction();
            const step = dir === Clutter.ScrollDirection.UP ? 0.05 : dir === Clutter.ScrollDirection.DOWN ? -0.05 : 0;
            if (step !== 0) {
                value = Math.max(0, Math.min(1, value + step));
                paintSlider();
                onChange(value);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        if (opts.glass !== false) {
            this._sharedGroup?.attachCapsule(card, MaterialTier.CapsuleLiquidGlass, CELL / 2, true);
        } else {
            // Embedded in another glass card (Edit drawer): no nested capsule
            // background/padding of its own, just the track + labels.
            card.set_style('background-color: transparent; padding: 0;');
        }

        return {
            card,
            fill,
            thumb,
            track: trackWrap,
            setValue(v: number) {
                value = Math.max(0, Math.min(1, v));
                paintSlider();
            },
        };
    }

    private _buildEditControlsDrawer(): any {
        const wrapper = new St.BoxLayout({
            vertical: true,
            style_class: 'xde-cc-edit-drawer',
            visible: false,
            x_expand: true,
            reactive: true,
        });
        const scroll = new St.ScrollView({
            style_class: 'xde-cc-edit-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
        });
        const card = new St.BoxLayout({
            vertical: true,
            style_class: 'xde-cc-edit-inner',
            x_expand: true,
        });
        scroll.set_child(card);
        wrapper.add_child(scroll);

        const addToggleRow = (
            title: string,
            buttons: Map<boolean, any>,
            onLabel: string,
            offLabel: string,
            onPick: (val: boolean) => void,
        ) => {
            card.add_child(new St.Label({ text: title, style_class: 'xde-cc-slider-title' }));
            const row = new St.BoxLayout({ style_class: 'xde-cc-seg-row', x_expand: true });
            for (const [val, label] of [[true, onLabel], [false, offLabel]] as const) {
                const b = new St.Button({ label, style_class: 'xde-cc-seg-btn', x_expand: true, reactive: true });
                b.connect('clicked', () => onPick(val));
                row.add_child(b);
                buttons.set(val, b);
            }
            card.add_child(row);
        };

        // macOS 27 continuous Liquid Glass transparency slider
        this._glassTintSlider = this._makeGlassSlider(
            'Liquid Glass',
            'circle-half-full-symbolic',
            (val) => this._config.setGlassTint(Math.round(val * 100) / 100),
            { glass: false, leftLabel: 'Clear', rightLabel: 'Tinted' },
        );
        this._glassTintSlider.setValue(this._config.current.glassTint);
        card.add_child(this._glassTintSlider.card);

        // Animation Softness: rescales spring damping (firm <-> loose).
        this._softnessSlider = this._makeGlassSlider(
            'Softness',
            'weather-fog-symbolic',
            (val) => this._config.setAnimationSoftness(Math.round(val * 100) / 100),
            { glass: false, leftLabel: 'Firm', rightLabel: 'Soft' },
        );
        this._softnessSlider.setValue(this._config.current.animationSoftness);
        card.add_child(this._softnessSlider.card);

        // ---- Desktop & Dock (macOS-style Dock configuration) ----
        card.add_child(new St.Label({ text: 'Dock', style_class: 'xde-cc-section-header' }));

        this._dockSizeSlider = this._makeGlassSlider(
            'Dock Size',
            'zoom-fit-best-symbolic',
            (val) => this._config.setDockIconSize(24 + val * (96 - 24)),
            { glass: false, leftLabel: 'Small', rightLabel: 'Large' },
        );
        this._dockSizeSlider.setValue((this._config.current.dockIconSize - 24) / (96 - 24));
        card.add_child(this._dockSizeSlider.card);

        addToggleRow('Hover Magnification', this._dockMagButtons, 'On', 'Off',
            (v) => this._config.setDockMagnification(v));

        this._dockMagSizeSlider = this._makeGlassSlider(
            'Magnification Size',
            'zoom-in-symbolic',
            (val) => this._config.setDockMagnificationSize(36 + val * (128 - 36)),
            { glass: false, leftLabel: 'Subtle', rightLabel: 'Max' },
        );
        this._dockMagSizeSlider.setValue((this._config.current.dockMagnificationSize - 36) / (128 - 36));
        card.add_child(this._dockMagSizeSlider.card);

        addToggleRow('Auto-Hide Dock', this._dockHideButtons, 'On', 'Off',
            (v) => this._config.setDockIntellihide(v));
        addToggleRow('Minimize Effect', this._dockMinEffectButtons, 'Genie', 'Scale',
            (v) => this._config.setEnableMagicLamp(v));
        addToggleRow('Minimize Windows Into', this._dockMinSlotButtons, 'Dock Slot', 'App Icon',
            (v) => this._config.setDockMinimizeToSlot(v));
        addToggleRow('Animate Opening Apps', this._dockBounceButtons, 'On', 'Off',
            (v) => this._config.setDockAnimateOpening(v));
        addToggleRow('Open App Indicators', this._dockIndicatorButtons, 'On', 'Off',
            (v) => this._config.setDockShowIndicators(v));
        addToggleRow('Downloads Stack', this._dockStackButtons, 'On', 'Off',
            (v) => this._config.setDockDownloadsStack(v));
        addToggleRow('Dock Icon Labels', this._dockTooltipButtons, 'On', 'Off',
            (v) => this._config.setDockShowTooltips(v));

        card.add_child(new St.Label({ text: 'App Icon Style', style_class: 'xde-cc-slider-title' }));
        const iRow = new St.BoxLayout({ style_class: 'xde-cc-seg-row', x_expand: true });
        const restartIcons = () => {
            try {
                GLib.spawn_command_line_async('systemctl --user restart xde-icons.service');
            } catch (e) { console.warn('XDE icon update failed', e); }
        };
        for (const [key, label] of [['default', 'Default'], ['dark', 'Dark'], ['clear', 'Clear'], ['tinted', 'Tinted']] as const) {
            const b = new St.Button({ label, style_class: 'xde-cc-seg-btn', x_expand: true, reactive: true });
            b.connect('clicked', () => {
                this._config.setIconStyle(key);
                restartIcons();
            });
            iRow.add_child(b);
            this._iconButtons.set(key, b);
        }
        card.add_child(iRow);

        // macOS tinted icons take a single colour: by default the system
        // accent colour, or a fixed colour picked here ('' = follow accent).
        // Only shown while the tinted style is active.
        this._tintColorRow = new St.BoxLayout({ style_class: 'xde-cc-seg-row', x_expand: true });
        const accentBtn = new St.Button({
            label: 'Accent', style_class: 'xde-cc-seg-btn', x_expand: true, reactive: true,
        });
        accentBtn.connect('clicked', () => {
            this._config.setIconTintColor('');
            restartIcons();
        });
        this._tintColorRow.add_child(accentBtn);
        this._tintColorButtons.set('', accentBtn);
        for (const hex of ['#0a84ff', '#bf5af2', '#ff375f', '#ff9f0a', '#ffd60a', '#30d158', '#64d2ff', '#98989f']) {
            const sw = new St.Button({
                style_class: 'xde-cc-seg-btn', reactive: true, width: 26, height: 26,
                accessible_name: `Tint colour ${hex}`,
            });
            sw.set_style(`background-color: ${hex}; border-radius: 13px;`);
            sw.connect('clicked', () => {
                this._config.setIconTintColor(hex);
                restartIcons();
            });
            this._tintColorRow.add_child(sw);
            this._tintColorButtons.set(hex, sw);
        }
        card.add_child(this._tintColorRow);

        card.add_child(new St.Label({ text: 'Window Buttons', style_class: 'xde-cc-slider-title' }));
        const wRow = new St.BoxLayout({ style_class: 'xde-cc-seg-row', x_expand: true });
        for (const [key, label] of [['left', 'Left'], ['right', 'Right']] as const) {
            const b = new St.Button({ label, style_class: 'xde-cc-seg-btn', x_expand: true, reactive: true });
            b.connect('clicked', () => this._config.setWindowControlsSide(key));
            wRow.add_child(b);
            this._winBtnSideButtons.set(key, b);
        }
        card.add_child(wRow);

        // macOS Desktop & Dock > Windows: title-bar double-click action,
        // tiled-window margins, and the green traffic-light action.
        card.add_child(new St.Label({ text: 'Title Bar Double-Click', style_class: 'xde-cc-slider-title' }));
        const dRow = new St.BoxLayout({ style_class: 'xde-cc-seg-row', x_expand: true });
        for (const [key, label] of [['zoom', 'Zoom'], ['fill', 'Fill'], ['minimize', 'Minimize'], ['none', 'None']] as const) {
            const b = new St.Button({ label, style_class: 'xde-cc-seg-btn', x_expand: true, reactive: true });
            b.connect('clicked', () => this._config.setTitlebarDoubleClickAction(key));
            dRow.add_child(b);
            this._dblClickButtons.set(key, b);
        }
        card.add_child(dRow);

        addToggleRow('Tiled Window Margins', this._tileMarginButtons, 'On', 'Off',
            (v) => this._config.setTileMargins(v));

        card.add_child(new St.Label({ text: 'Green Button Click', style_class: 'xde-cc-slider-title' }));
        const gRow = new St.BoxLayout({ style_class: 'xde-cc-seg-row', x_expand: true });
        for (const [key, label] of [['fullscreen', 'Full Screen'], ['zoom', 'Zoom']] as const) {
            const b = new St.Button({ label, style_class: 'xde-cc-seg-btn', x_expand: true, reactive: true });
            b.connect('clicked', () => this._config.setGreenButtonAction(key));
            gRow.add_child(b);
            this._greenBtnButtons.set(key, b);
        }
        card.add_child(gRow);

        for (const [label, panel] of [['Audio devices', 'sound'], ['System settings', 'system']]) {
            const button = new St.Button({ label, style_class: 'xde-cc-seg-btn', reactive: true });
            button.connect('clicked', () => {
                this.close();
                spawnManagedGtkApp('gnome-control-center ' + panel);
            });
            card.add_child(button);
        }

        const hint = new St.Label({
            text: 'Tip: Drag a Dock divider up/down to resize the Dock. Restart open apps if window buttons do not move.',
            style_class: 'xde-cc-edit-hint',
        });
        hint.clutter_text.line_wrap = true;
        card.add_child(hint);

        this._sharedGroup?.attachCapsule(wrapper, MaterialTier.CapsuleLiquidGlass, 22, true);
        this._syncEditPills();
        return wrapper;
    }

    private _syncEditPills(): void {
        const c = this._config.current;
        this._glassTintSlider?.setValue(c.glassTint);
        this._softnessSlider?.setValue(c.animationSoftness);
        this._dockSizeSlider?.setValue((c.dockIconSize - 24) / (96 - 24));
        this._dockMagSizeSlider?.setValue((c.dockMagnificationSize - 36) / (128 - 36));
        if (this._dockMagSizeSlider && isActorAlive(this._dockMagSizeSlider.card))
            this._dockMagSizeSlider.card.visible = c.dockMagnification;
        const syncBool = (map: Map<boolean, any>, val: boolean) => {
            for (const [k, b] of map) {
                if (k === val) b.add_style_class_name('active');
                else b.remove_style_class_name('active');
            }
        };
        syncBool(this._dockMagButtons, c.dockMagnification);
        syncBool(this._dockHideButtons, c.dockIntellihide);
        syncBool(this._dockMinEffectButtons, c.enableMagicLamp);
        syncBool(this._dockMinSlotButtons, c.dockMinimizeToSlot);
        syncBool(this._dockBounceButtons, c.dockAnimateOpening);
        syncBool(this._dockIndicatorButtons, c.dockShowIndicators);
        syncBool(this._dockStackButtons, c.dockDownloadsStack);
        syncBool(this._dockTooltipButtons, c.dockShowTooltips);
        for (const [k, b] of this._iconButtons) {
            if (k === c.iconStyle) b.add_style_class_name('active');
            else b.remove_style_class_name('active');
        }
        if (isActorAlive(this._tintColorRow))
            this._tintColorRow.visible = c.iconStyle === 'tinted';
        for (const [k, b] of this._tintColorButtons) {
            const active = k === c.iconTintColor;
            if (active) b.add_style_class_name('active');
            else b.remove_style_class_name('active');
            // Swatches carry their colour inline, which would hide the
            // .active background; mark selection with a ring instead.
            if (k !== '' && isActorAlive(b)) {
                b.set_style(`background-color: ${k}; border-radius: 13px;` +
                    `border: 2px solid ${active ? 'rgba(255,255,255,0.95)' : 'rgba(255,255,255,0.25)'};`);
            }
        }
        for (const [k, b] of this._winBtnSideButtons) {
            if (k === c.windowControlsSide) b.add_style_class_name('active');
            else b.remove_style_class_name('active');
        }
        for (const [k, b] of this._dblClickButtons) {
            if (k === c.titlebarDoubleClickAction) b.add_style_class_name('active');
            else b.remove_style_class_name('active');
        }
        syncBool(this._tileMarginButtons, c.tileMargins);
        for (const [k, b] of this._greenBtnButtons) {
            if (k === c.greenButtonAction) b.add_style_class_name('active');
            else b.remove_style_class_name('active');
        }
    }

    private _toggleWifi(client = Main.panel?.statusArea?.quickSettings?._network?._client): void {
        if (client) client.wireless_enabled = !client.wireless_enabled;
        else spawnManagedGtkApp('gnome-control-center wifi');
    }

    private _toggleBluetooth(bt = Main.panel?.statusArea?.quickSettings?._bluetooth): void {
        if (bt?._client?.toggleActive) {
            bt._client.toggleActive();
            return;
        }
        const airplane = this._rfkill?.get_cached_property('BluetoothAirplaneMode');
        if (airplane) {
            this._rfkill.call('org.freedesktop.DBus.Properties.Set',
                new GLib.Variant('(ssv)', ['org.gnome.SettingsDaemon.Rfkill',
                    'BluetoothAirplaneMode', new GLib.Variant('b', !airplane.unpack())]),
                Gio.DBusCallFlags.NONE, 2000, this._cancel, (proxy: any, res: any) => {
                    try { proxy.call_finish(res); }
                    catch (err) { console.warn(`[XDE] Bluetooth toggle failed: ${err}`); }
                });
        } else {
            const toggle = bt?.quickSettingsItems?.[0];
            if (toggle) toggle.emit('clicked', Clutter.BUTTON_PRIMARY);
            else spawnManagedGtkApp('gnome-control-center bluetooth');
        }
    }

    private _toggleDarkMode(): void {
        if (!this._ifaceSettings) return;
        const cur = this._ifaceSettings.get_string('color-scheme');
        const next = cur === 'prefer-dark' ? 'default' : 'prefer-dark';
        this._ifaceSettings.set_string('color-scheme', next);
        this._syncToggles();
    }

    private _toggleNightLight(): void {
        if (!this._colorSettings) return;
        const cur = this._colorSettings.get_boolean('night-light-enabled');
        this._colorSettings.set_boolean('night-light-enabled', !cur);
        this._syncToggles();
    }

    private _toggleFocus(): void {
        if (!this._notifSettings) return;
        const showBanners = this._notifSettings.get_boolean('show-banners');
        this._notifSettings.set_boolean('show-banners', !showBanners);
        this._syncToggles();
    }

    private _setBrightness(val: number, slider = this._brightnessSlider()): void {
        if (slider) slider.value = Math.max(0, Math.min(1, val));
    }

    private _setVolume(val: number): void {
        try {
            const sink = this._mixer?.get_default_sink?.();
            if (sink) {
                const maxVol = this._mixer.get_vol_max_norm();
                sink.volume = Math.round(maxVol * Math.max(0, Math.min(1, val)));
                if (sink.is_muted !== (val <= 0.005)) sink.change_is_muted(val <= 0.005);
                sink.push_volume();
            }
        } catch { /* ignore */ }
    }

    private _syncBrightness(): void {
        const slider = this._brightnessSlider();
        if (slider) this._displaySlider?.setValue(slider.value);
    }

    private _syncVolume(): void {
        try {
            const sink = this._mixer?.get_default_sink?.();
            if (sink && this._mixer) {
                const maxVol = Math.max(1, this._mixer.get_vol_max_norm());
                const v = sink.is_muted ? 0 : sink.volume / maxVol;
                this._soundSlider?.setValue(v);
            }
        } catch { /* ignore */ }
    }

    private _syncToggles(): void {
        const isDark = this._ifaceSettings?.get_string('color-scheme') === 'prefer-dark';
        const isNight = Boolean(this._colorSettings?.get_boolean('night-light-enabled'));
        const isDnd = this._notifSettings ? !this._notifSettings.get_boolean('show-banners') : false;

        const applyActive = (btn: any, fx: any, active: boolean) => {
            if (!btn) return;
            if (active) btn.add_style_class_name('active');
            else btn.remove_style_class_name('active');
            fx?.set_active_glow?.(active ? 1.0 : 0.0);
        };

        // Keep Appearance circle as sleek translucent dark glass in Dark Mode (matching macOS 27),
        // only illuminating bright white active glow on Light Mode / Night Light / Focus when active.
        applyActive(this._darkBtn, this._darkFx, false);
        if (this._darkBtn)
            this._darkBtn.accessible_name = isDark ? 'Appearance: Dark' : 'Appearance: Light';
        applyActive(this._nightBtn, this._nightFx, isNight);
        applyActive(this._focusBtn, this._focusFx, isDnd);
        this._focusBadge.style_class = isDnd ? 'xde-cc-icon-badge active' : 'xde-cc-icon-badge muted';
        this._focusBtn.accessible_name = isDnd ? 'Focus, Do Not Disturb' : 'Focus, Off';
    }

    private _syncMpris(): void {
        try {
            Gio.DBus.session.call(
                'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
                'ListNames', null, null, Gio.DBusCallFlags.NONE, 500, null,
                (conn: any, res: any) => {
                    try {
                        const [names] = conn.call_finish(res).deep_unpack() as [string[]];
                        const player = names.find(n => n.startsWith('org.mpris.MediaPlayer2.'));
                        this._activeMprisBus = player ?? null;
                        if (isActorAlive(this._mediaControls)) this._mediaControls.opacity = player ? 255 : 112;
                        if (isActorAlive(this._mediaArtIcon)) this._mediaArtIcon.visible = Boolean(player);
                        if (!player) {
                            if (this._mediaTitle) this._mediaTitle.text = 'Not Playing';
                            if (this._mediaArtist) this._mediaArtist.visible = false;
                            if (this._mediaPlayIcon) this._mediaPlayIcon.icon_name = 'media-playback-start-symbolic';
                            return;
                        }
                        conn.call(
                            player, '/org/mpris/MediaPlayer2', 'org.freedesktop.DBus.Properties',
                            'GetAll', new GLib.Variant('(s)', ['org.mpris.MediaPlayer2.Player']),
                            null, Gio.DBusCallFlags.NONE, 500, null,
                            (c2: any, r2: any) => {
                                try {
                                    const [props] = c2.call_finish(r2).deep_unpack();
                                    const meta = props?.Metadata?.deep_unpack?.() ?? {};
                                    const status = props?.PlaybackStatus?.deep_unpack?.() ?? 'Stopped';
                                    const title = meta['xesam:title']?.deep_unpack?.() || 'Playing';
                                    const artists = meta['xesam:artist']?.deep_unpack?.();
                                    const artist = Array.isArray(artists) ? artists.join(', ') : (artists || 'Media');
                                    if (this._mediaTitle) this._mediaTitle.text = String(title);
                                    if (this._mediaArtist) this._mediaArtist.set({ text: String(artist), visible: true });
                                    if (this._mediaPlayIcon) {
                                        this._mediaPlayIcon.icon_name = status === 'Playing'
                                            ? 'media-playback-pause-symbolic'
                                            : 'media-playback-start-symbolic';
                                    }
                                } catch { /* ignore */ }
                            },
                        );
                    } catch { /* ignore */ }
                },
            );
        } catch { /* ignore */ }
    }

    private _callMpris(method: string): void {
        if (!this._activeMprisBus) return;
        try {
            Gio.DBus.session.call(
                this._activeMprisBus, '/org/mpris/MediaPlayer2', 'org.mpris.MediaPlayer2.Player',
                method, null, null, Gio.DBusCallFlags.NONE, 500, null, () => this._syncMpris(),
            );
        } catch { /* ignore */ }
    }

    private _syncRadios(): void {
        const qs = Main.panel?.statusArea?.quickSettings;
        const wifiToggle = qs?._network?._wirelessToggle;
        if (this._wifiSubtitle) {
            const on = Boolean(qs?._network?._client?.wireless_enabled);
            const wifi = qs?._network?._client?.get_devices?.().find((dev: any) => dev.get_active_access_point);
            const bytes = wifi?.get_active_access_point()?.get_ssid()?.get_data();
            const ssid = bytes ? new TextDecoder().decode(bytes) : '';
            this._wifiSubtitle.text = on ? (ssid || wifiToggle?.subtitle || 'On') : 'Off';
            this._wifiBadge.style_class = on ? 'xde-cc-icon-badge active' : 'xde-cc-icon-badge muted';
        }
        const btToggle = qs?._bluetooth?.quickSettingsItems?.[0];
        if (this._btSubtitle) {
            const airplane = this._rfkill?.get_cached_property('BluetoothAirplaneMode');
            const on = qs?._bluetooth?._client?.active ?? (airplane ? !airplane.unpack() : !!btToggle?.checked);
            this._btSubtitle.text = on ? (btToggle?.subtitle || 'On') : 'Off';
            this._btBadge.style_class = on ? 'xde-cc-icon-badge active' : 'xde-cc-icon-badge muted';
        }
    }

    private _syncState(): void {
        const qs = Main.panel?.statusArea?.quickSettings;
        this._syncRadios();
        if (this._powerSubtitle) {
            const p = this._power.activeProfile;
            this._powerSubtitle.text = p === 'performance' ? 'Performance' : p === 'power-saver' ? 'Low Power' : 'Balanced';
            if (p === 'performance') this._powerBadge?.add_style_class_name('active');
            else this._powerBadge?.remove_style_class_name('active');
        }

        // Privacy indicator (screen cast / mic)
        const remote = qs?._remoteAccess?.visible || qs?._screenSharing?.visible;
        if (this._privacyPill) {
            this._privacyPill.visible = Boolean(remote);
            if (this._privacyLabel && remote) this._privacyLabel.text = 'Screen Sharing Active';
        }

        this._syncToggles();
        this._syncBrightness();
        this._syncVolume();
        this._syncMpris();
        this._syncEditPills();
    }

    public get isOpen(): boolean {
        return this._isOpen;
    }

    private _reveal(p: number): void {
        this._content.opacity = Math.round(255 * p);
        particleFade(this._content, p);
    }

    private _fade(opening: boolean, done: () => void): void {
        const content = this._content;
        const start = content.opacity / 255;
        const end = opening ? 1 : 0;
        runSpringTimeline(content, (opening ? 190 : 165) * Math.abs(end - start), (_, t) => {
            const p = start + (end - start) * (t * t * (3 - 2 * t));
            this._reveal(p);
        }, done);
    }

    public open(immediate = false): void {
        if (this._isOpen || !this._overlay || !this._root) return;
        this._onBeforeOpen?.(immediate);
        this._animatingClose = false;
        const client = Main.panel?.statusArea?.quickSettings?._network?._client;
        if (client && !this._signals.some(s => s.obj === client)) {
            const sync = () => { if (this._isOpen) this._syncRadios(); };
            this._watch(client, 'notify::wireless-enabled', sync);
            this._watch(client, 'notify::active-connections', sync);
        }
        this._isOpen = true;
        this._onOpenState?.(true);

        const mon = Main.layoutManager.primaryMonitor;
        if (mon) {
            this._overlay.set_position(mon.x, mon.y);
            this._overlay.set_size(mon.width, mon.height);
            const panelH = Main.panel?.height || 28;
            const rootX = Math.max(8, mon.width - CC_WIDTH - 14);
            this._root.set_position(rootX, panelH + 8);
            const available = mon.height - panelH - 8 - 20;
            this._editPanel.get_first_child().set_style(
                'max-height: ' + Math.max(80, Math.min(440, available - 560)) + 'px;');
        }

        this._syncState();
        this._overlay.reactive = true;
        if (!this._overlay.visible && !immediate) this._content.opacity = 0;
        this._overlay.visible = true;
        this._sharedGroup?.syncAll();
        this._grab.acquire(this._overlay, Shell.ActionMode.POPUP);

        if (immediate) {
            cancelActorMotion(this._content);
            particleFade(this._content, 1);
            this._content.set({ translation_y: 0, scale_x: 1.0, scale_y: 1.0, opacity: 255 });
            for (const fx of (this._sharedGroup?.effects ?? [])) {
                fx?.set_blur_mix?.(1.0);
                fx?.set_opacity_factor?.(1.0);
            }
            this._sharedGroup?.syncAll();
            return;
        }

        this._fade(true, () => {
            this._sharedGroup?.syncAll();
        });
    }

    public close(immediate = false): void {
        if (!this._isOpen && !this._animatingClose) {
            this._grab.release();
            return;
        }
        if (!isActorAlive(this._overlay)) {
            this._grab.release();
            return;
        }
        this._isOpen = false;
        this._onOpenState?.(false);
        this._grab.release();
        this._overlay.reactive = false;

        if (immediate) {
            this._animatingClose = false;
            cancelActorMotion(this._content);
            particleFade(this._content, 1);
            try { this._content.remove_effect_by_name?.('xde-motion-blur'); } catch { /* ignore */ }
            this._content.set({ translation_y: 0, scale_x: 1.0, scale_y: 1.0, opacity: 255 });
            this._overlay.visible = false;
            this._editOpen = false;
            if (this._editPanel) this._editPanel.visible = false;
            return;
        }

        if (this._animatingClose) return;
        this._animatingClose = true;
        this._fade(false, () => {
            this._animatingClose = false;
            if (!this._isOpen && isActorAlive(this._overlay)) {
                this._overlay.visible = false;
                this._editOpen = false;
                if (this._editPanel) this._editPanel.visible = false;
            }
        });
    }

    public openWithEdit(): void {
        if (!this._isOpen)
            this.open(false);
        this._editOpen = true;
        if (isActorAlive(this._editPanel)) {
            this._editPanel.visible = true;
            this._syncEditPills();
            this._sharedGroup?.syncAll();
        }
    }

    public toggle(): void {
        if (this._isOpen) this.close();
        else this.open();
    }

    public destroy(): void {
        this._cancel.cancel();
        cancelActorMotion(this._content);
        this._grab.release();
        for (const u of this._unsubs) u();
        this._unsubs = [];
        for (const { obj, id } of this._signals) {
            try { obj.disconnect(id); } catch { /* ignore */ }
        }
        this._signals = [];
        this._sharedGroup?.destroy();
        this._sharedGroup = null;
        if (this._overlay) {
            this._overlay.destroy();
            this._overlay = null;
        }
    }
}
