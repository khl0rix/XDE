/**
 * Pure macOS-style lock-screen morph logic (no GI imports, unit-testable).
 *
 * The actor surgery lives in systemParity.ts; everything here is plain
 * numbers/strings so tests/lock-widgets-panel.test.mjs can cover it in node.
 */

/** Final wallpaper blur once the lock screen has settled (Shell.BlurEffect). */
export const LOCK_BLUR_RADIUS = 42;
/** Wallpaper brightness once settled (1 = untouched). */
export const LOCK_BLUR_BRIGHTNESS = 0.72;
/** Blur/dim fade-in duration when the shield engages. */
export const LOCK_BLUR_FADE_MS = 650;
/** Distance from the bottom edge to the Sleep/Restart/Shut Down row. */
export const LOCK_POWER_ROW_BOTTOM = 44;
/** Two-step confirm window for Restart/Shut Down from the lock screen. */
export const LOCK_POWER_ARM_MS = 3000;

export function clamp01(v: number): number {
    if (!Number.isFinite(v))
        return 0;
    return Math.max(0, Math.min(1, v));
}

export function easeOutCubic(t: number): number {
    const x = clamp01(t);
    return 1 - Math.pow(1 - x, 3);
}

/**
 * Wallpaper blur state at fade progress `t` (0 = sharp desktop wallpaper,
 * 1 = settled lock screen). macOS keeps the wallpaper recognisable and only
 * softens/dims it, so radius eases in while brightness drops part-way.
 */
export function lockBlurAt(t: number): { radius: number; brightness: number } {
    const e = easeOutCubic(t);
    return {
        radius: LOCK_BLUR_RADIUS * e,
        brightness: 1 - (1 - LOCK_BLUR_BRIGHTNESS) * e,
    };
}

/** Big lock clock size for a monitor height (macOS: ~1/10 of screen height). */
export function lockClockFontSize(monitorHeight: number): number {
    if (!Number.isFinite(monitorHeight) || monitorHeight <= 0)
        return 96;
    return Math.max(64, Math.min(128, Math.round(monitorHeight * 0.105)));
}

export type LockActorRole =
    | 'clock'
    | 'date'
    | 'notifications'
    | 'authPrompt'
    | 'avatar'
    | 'userName'
    | 'passwordEntry'
    | 'cancelButton'
    | 'loginButton'
    | 'hint';

/**
 * Classifies a GNOME UnlockDialog/AuthPrompt actor by its style classes.
 * GNOME 46–50 class names, with older/alternate spellings included; unknown
 * actors return null and are left untouched. Order matters: the password
 * entry also carries generic prompt classes, the avatar sits inside the
 * user-list item, etc.
 */
export function classifyLockActor(styleClasses: readonly string[]): LockActorRole | null {
    const has = (name: string) => styleClasses.includes(name);
    if (has('unlock-dialog-clock'))
        return 'clock';
    if (has('unlock-dialog-date'))
        return 'date';
    if (has('login-dialog-prompt-entry') || has('unlock-dialog-prompt-entry'))
        return 'passwordEntry';
    if (has('user-icon') || has('login-dialog-user-icon'))
        return 'avatar';
    if (has('user-widget-label') || has('login-dialog-user-name'))
        return 'userName';
    if (has('unlock-dialog-notifications-container') ||
        has('unlock-dialog-notification-source'))
        return 'notifications';
    if (has('login-dialog-button') && has('cancel-button'))
        return 'cancelButton';
    if (has('login-dialog-button'))
        return 'loginButton';
    if (has('login-dialog-message-hint') || has('login-dialog-message-warning'))
        return 'hint';
    if (has('login-dialog-prompt-box') || has('unlock-dialog-prompt-box') ||
        has('login-dialog-user-list-item'))
        return 'authPrompt';
    return null;
}

/** Style class XDE adds to an actor of each role (CSS lives in stylesheet.css). */
export const LOCK_ROLE_CLASS: Record<LockActorRole, string> = {
    clock: 'xde-lock-clock',
    date: 'xde-lock-date',
    notifications: 'xde-lock-notifications',
    authPrompt: 'xde-lock-auth',
    avatar: 'xde-lock-avatar',
    userName: 'xde-lock-username',
    passwordEntry: 'xde-lock-entry',
    cancelButton: 'xde-lock-cancel',
    loginButton: 'xde-lock-login',
    hint: 'xde-lock-hint',
};

export interface LockPowerAction {
    readonly id: 'sleep' | 'restart' | 'shutdown';
    readonly label: string;
    readonly iconName: string;
    /** Restart/Shut Down need a second click while locked (no invisible
     *  end-session confirmation dialog under the shield); Sleep is instant. */
    readonly needsConfirm: boolean;
}

export const LOCK_POWER_ACTIONS: readonly LockPowerAction[] = [
    { id: 'sleep', label: 'Sleep', iconName: 'weather-clear-night-symbolic', needsConfirm: false },
    { id: 'restart', label: 'Restart', iconName: 'view-refresh-symbolic', needsConfirm: true },
    { id: 'shutdown', label: 'Shut Down', iconName: 'system-shutdown-symbolic', needsConfirm: true },
];

/** Top-left position of the power row: centred, LOCK_POWER_ROW_BOTTOM from bottom. */
export function lockPowerRowPosition(
    dialogWidth: number,
    dialogHeight: number,
    rowWidth: number,
    rowHeight: number,
): { x: number; y: number } {
    return {
        x: Math.max(0, Math.round((dialogWidth - rowWidth) / 2)),
        y: Math.max(0, Math.round(dialogHeight - rowHeight - LOCK_POWER_ROW_BOTTOM)),
    };
}
