/**
 * Pure macOS menu-bar right-side ordering (no GI imports, unit-testable).
 *
 * macOS right-to-left: Clock / Control Center / Spotlight / Siri / Battery /
 * Wi-Fi / Bluetooth / (input menu) / third-party menu extras. Ranks below are
 * left-to-right, so the clock has the highest rank and third-party icons the
 * lowest. Unknown roles (tray/SNI/appindicator and anything a future module
 * adds) sort with the third-party group, keeping their relative order.
 */
export const PANEL_ROLE_RANK: Readonly<Record<string, number>> = {
    activities: 0,
    quickSettings: 5, // hidden by XDE, kept leftmost so it never displaces icons
    keyboard: 30, // input menu (Pinyin/A)
    'xde-bluetooth': 40,
    bluetooth: 40,
    'xde-wifi-popover': 50,
    'xde-battery-popover': 60,
    'xde-siri': 65, // reserved slot; no Siri button exists yet
    'xde-spotlight': 70,
    'xde-control-center-btn': 80,
    dateMenu: 90, // clock, far right
};

export const PANEL_UNKNOWN_RANK = 10;

export function panelRoleRank(role: string | null | undefined): number {
    if (!role)
        return PANEL_UNKNOWN_RANK;
    const rank = PANEL_ROLE_RANK[role];
    return rank === undefined ? PANEL_UNKNOWN_RANK : rank;
}

/** Stable left-to-right sort of panel roles by macOS rank. */
export function sortPanelRoles(roles: readonly string[]): string[] {
    return roles
        .map((role, index) => ({ role, index, rank: panelRoleRank(role) }))
        .sort((a, b) => (a.rank - b.rank) || (a.index - b.index))
        .map(entry => entry.role);
}
