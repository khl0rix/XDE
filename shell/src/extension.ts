import { setAnimationSoftness, setReducedMotion } from './core/animationPolicy.js';
import GLib from 'gi://GLib';
import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { ConfigManager } from './core/config.js';
import { EventHub } from './core/eventHub.js';
import { LumaMonitor } from './core/lumaMonitor.js';
import { loadNativeXde } from './core/native.js';
import { PowerProfilesClient } from './core/powerProfiles.js';
import { GlassManager } from './compositor/glassManager.js';
import { OverviewSeamless } from './compositor/overviewSeamless.js';
import { SystemParity } from './compositor/systemParity.js';
import { WindowPolish } from './compositor/windowPolish.js';
import { WindowTiling } from './compositor/windowTiling.js';
import { AppIconsManager } from './ui/appIcons.js';
import { BluetoothGlassCard } from './ui/bluetoothCard.js';
import { MacOSControlCenter } from './ui/controlCenter.js';
import { XdeDesktopLayer } from './ui/desktopIcons.js';
import { XdeDock } from './ui/dock.js';
import { XdeLauncher } from './ui/launcher.js';
import { OptionalModules } from './ui/optional.js';
import { PanelPopovers } from './ui/panelPopovers.js';
import { XdeSpotlight } from './ui/spotlight.js';
import { TopBarManager } from './ui/topBar.js';
import { XdeSniTray } from './ui/traySni.js';

/**
 * XDE Core v4 — Baked macOS 27 Liquid Glass Desktop Runtime (`xde@core`).
 *
 * Single strict-typed, zero-polling, Rust + WGSL/Naga 30 + C GIR desktop runtime:
 * - Apple official C2-continuous outer-bevel Liquid Glass (uniform blur, zero midline shear/cut-line)
 * - 48px Dock with hover magnification, incremental FLIP reflow, fast click/preview picker & freestanding Trash
 * - Pure macOS top-bar menu & submenu motion + unified 0ms horizontal menu-bar scrubbing
 * - 1:1 `apple-polish` window animations (in-place 160ms fade-in, unmanaging 210ms blur-dissolve,
 *   340ms maximize morph, native Rust Magic Lamp) & strict GNOME feature/gesture suppressions.
 */
export default class XdeCoreExtension extends Extension {
    private _stopAppearance?: () => void;
    private _config: ConfigManager | null = null;
    private _hub: EventHub | null = null;
    private _power: PowerProfilesClient | null = null;
    private _glass: GlassManager | null = null;
    private _appIcons: AppIconsManager | null = null;
    private _launcher: XdeLauncher | null = null;
    private _spotlight: XdeSpotlight | null = null;
    private _controlCenter: MacOSControlCenter | null = null;
    private _popovers: PanelPopovers | null = null;
    private _bluetoothCard: BluetoothGlassCard | null = null;
    private _dock: XdeDock | null = null;
    private _luma: LumaMonitor | null = null;
    private _topBar: TopBarManager | null = null;
    private _windowPolish: WindowPolish | null = null;
    private _windowTiling: WindowTiling | null = null;
    private _overview: OverviewSeamless | null = null;
    private _systemParity: SystemParity | null = null;
    private _sniTray: XdeSniTray | null = null;
    private _desktop: XdeDesktopLayer | null = null;
    private _optional: OptionalModules | null = null;
    private _disposed = false;

    override enable(): void {
        this._disposed = false;
        this._bootstrap().catch((e: unknown) => {
            console.error(`[XDE] FATAL bootstrap error: ${e}\n${(e as any)?.stack ?? ''}`);
        });
    }

    private async _bootstrap(): Promise<void> {
        await loadNativeXde();
        if (this._disposed)
            return;

        const schemaDir = GLib.build_filenamev([(this as any).path ?? '', 'schemas']);
        this._config = new ConfigManager(schemaDir);
        this._config.syncIsolatedButtonLayout();
        this._config.syncIsolatedTitlebarAction();
        const syncAppearance = () => {
            const cfg = this._config!.current;
            setReducedMotion(cfg.reduceMotion);
            setAnimationSoftness(cfg.animationSoftness);
            this._config!.syncIsolatedTitlebarAction();
            if (cfg.compact) Main.uiGroup.add_style_class_name('xde-compact');
            else Main.uiGroup.remove_style_class_name('xde-compact');
        };
        syncAppearance();
        this._stopAppearance = this._config.onChange(syncAppearance);
        this._hub = new EventHub();
        this._power = new PowerProfilesClient();
        this._glass = new GlassManager(this._config);
        this._appIcons = new AppIconsManager(() => {
            this._dock?._rebuildItems();
            this._launcher?.refreshIcons();
            this._desktop?.refreshIcons();
            this._spotlight?.refreshIcons();
        });

        const closeAllOverlays = (
            except?: 'launcher' | 'spotlight' | 'cc' | 'popovers' | 'panelMenu',
            immediate = false,
        ) => {
            if (except !== 'launcher') this._launcher?.close();
            if (except !== 'spotlight') this._spotlight?.close();
            if (except !== 'cc') this._controlCenter?.close(immediate);
            if (except !== 'popovers') this._popovers?.closeAll(immediate);
            this._desktop?.closeMenu(true);
            if (except !== 'panelMenu') {
                try {
                    Main.panel?.menuManager?.activeMenu?.close?.(
                        immediate ? BoxPointer.PopupAnimation.NONE : BoxPointer.PopupAnimation.FULL,
                    );
                } catch { /* ignore */ }
            }
        };

        const handleTopBarScrub = (x: number, y: number, currentId: string): boolean =>
            this._topBar?.handleOverlayMotionScrub(x, y, currentId) ?? false;

        this._launcher = new XdeLauncher(this._glass, () => this._dock, () => closeAllOverlays('launcher', true));
        this._spotlight = new XdeSpotlight(
            this._config,
            this._glass,
            this._power,
            () => this._launcher?.open(),
            () => closeAllOverlays('spotlight', true),
        );
        this._controlCenter = new MacOSControlCenter(
            this._config,
            this._glass,
            this._power,
            (open) => this._topBar?.setControlCenterActive(open),
            (immediate) => closeAllOverlays('cc', Boolean(immediate)),
            handleTopBarScrub,
        );
        this._dock = new XdeDock(
            this._hub,
            this._config,
            this._glass,
            () => this._launcher?.toggle(),
            (win) => this._windowPolish?.getMinimizedSnapshot(win) ?? null,
            (this as any).path ?? '',
            () => this._controlCenter?.openWithEdit(),
        );
        this._luma = new LumaMonitor(this._hub);
        this._topBar = new TopBarManager(this._hub, this._glass, {
            extensionPath: (this as any).path,
            openSpotlight: () => this._spotlight?.toggle(),
            openAppsGrid: () => this._launcher?.toggle(),
            toggleControlCenter: () => this._controlCenter?.toggle(),
            openControlCenterImmediate: () => this._controlCenter?.open(true),
            isControlCenterOpen: () => Boolean(this._controlCenter?.isOpen),
            desktopFolder: () => this._desktop?.createFolder(),
            desktopOpen: () => this._desktop?.openSelection(),
            onMenuOpened: (immediate) => closeAllOverlays('panelMenu', Boolean(immediate)),
            isAnyCustomOverlayOpen: () => Boolean(this._popovers?.hasOpenOverlay),
            windowAction: (win: any, action: string) =>
                this._windowTiling?.handleMenuAction(win, action),
            windowMode: (win: any) => this._windowTiling?.modeOf(win) ?? 'normal',
            onThemeRefresh: () => {
                this._luma?._syncPanelState();
                this._topBar?.repaintPanelIcons();
                this._popovers?.repaintBatteryCanvas();
            },
        });
        this._popovers = new PanelPopovers(
            this._glass,
            this._power,
            (immediate) => closeAllOverlays('popovers', Boolean(immediate)),
            handleTopBarScrub,
            (target) => this._topBar?.registerScrubTarget(target),
        );
        this._luma.setThemeChangeHandler(() => {
            this._topBar?.repaintPanelIcons();
            this._popovers?.repaintBatteryCanvas();
        });
        this._bluetoothCard = new BluetoothGlassCard(this._config, this._glass);
        this._windowPolish = new WindowPolish(
            this._hub,
            this._config,
            this._glass,
            (win) => this._dock?.getIconBoundsForWindow(win) ?? null,
            frames => this._dock?.syncPopupOverlap(frames),
            () => this._dock?.stackingActor,
        );
        this._windowTiling = new WindowTiling(this._glass, this._config, this._windowPolish);
        this._overview = new OverviewSeamless(this._glass);
        this._systemParity = new SystemParity(this._glass);
        this._sniTray = new XdeSniTray(this._config, this._glass);
        this._desktop = new XdeDesktopLayer(this._hub, this._config, this._glass,
            paused => this._windowPolish?.setShadowsPaused(paused));
        this._optional = new OptionalModules(this._config);

        global.xdeCore = this;
        console.log('[XDE] XDE 27 shell initialized.');
    }

    override disable(): void {
        this._disposed = true;
        delete global.xdeCore;

        this._optional?.destroy(); this._optional = null;
        this._desktop?.destroy(); this._desktop = null;
        this._sniTray?.destroy(); this._sniTray = null;
        this._systemParity?.destroy(); this._systemParity = null;
        this._overview?.destroy(); this._overview = null;
        this._windowTiling?.destroy(); this._windowTiling = null;
        this._windowPolish?.destroy(); this._windowPolish = null;
        this._bluetoothCard?.destroy(); this._bluetoothCard = null;
        this._popovers?.destroy(); this._popovers = null;
        this._topBar?.destroy(); this._topBar = null;
        this._luma?.destroy(); this._luma = null;
        this._dock?.destroy(); this._dock = null;
        this._controlCenter?.destroy(); this._controlCenter = null;
        this._spotlight?.destroy(); this._spotlight = null;
        this._launcher?.destroy(); this._launcher = null;
        this._appIcons?.destroy(); this._appIcons = null;
        this._glass?.destroy(); this._glass = null;
        this._power?.destroy(); this._power = null;
        this._hub?.destroy(); this._hub = null;
        this._stopAppearance?.();
        this._stopAppearance = undefined;
        setReducedMotion(false);
        setAnimationSoftness(0.5);
        Main.uiGroup.remove_style_class_name('xde-compact');
        this._config?.destroy(); this._config = null;
    }
}
