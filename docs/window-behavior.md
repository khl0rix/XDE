# Window Behavior (macOS 27 Semantics)

Full-screen and window tiling behavior are implemented in `shell/src/compositor/windowTiling.ts` with pure geometry helpers in `shell/src/compositor/windowState.ts`.

## Green Traffic-Light Button

- **Click:** Enters full screen in a dedicated Space (workspace); menu bar and Dock hide and slide out when the pointer hits the top or bottom edge.
- **Option (Alt) + Click:** Toggles **Fill** (fills the visible work area outside the menu bar and Dock, restoring the previous frame on second click).
- **Hover (~0.65 s) or long-press:** Opens the tiling panel (**Move & Resize** / **Fill & Arrange** / **Full Screen**). Holding Option morphs halves into quarters, Fill into Center, and flips arrangement sides.
- **Exit Full Screen:** Clicking the green button or choosing **Window → Exit Full Screen** restores the exact prior frame or tiled state.
- Control Center's Edit drawer can switch green-button click back to **Zoom** (legacy maximize semantics).

## Fill / Zoom / Center / Tiling

- **Fill** and **Zoom** fill the visible work area while retaining the `14px` unified corner radius and title bar.
- **Move & Resize:** Left/right/top/bottom halves and four quarters. **Fill & Arrange** arranges 2–4 windows together.
- Tiled windows include a `6px` margin by default (toggleable via `tile-margins` in Control Center).
- **Return to Previous Size** preserves original geometry across `tile → fill → restore` chains.

## Edge Drag Tiling

- Drag to left/right edge for halves, corners for quarters, or the top menu bar for Fill with a glass preview box.
- Holding Option expands trigger zones to the outer thirds.
- Dragging a tiled window away restores its pre-tiled size while tracking the cursor.

## Keyboard Shortcuts

Because PC keyboards lack a Globe/Fn key, macOS `Fn+Control` shortcuts map to `Ctrl+Alt`:

| Action | macOS | XDE |
| --- | --- | --- |
| Enter / exit Full Screen | `Control+Command+F` | `Ctrl+Super+F` |
| Left / Right / Top / Bottom half | `Fn+Control+Arrow` | `Ctrl+Alt+Arrow` |
| Two-window arrangement | `Fn+Control+Shift+Arrow` | `Ctrl+Alt+Shift+Arrow` |
| Fill | `Fn+Control+F` | `Ctrl+Alt+F` |
| Center | `Fn+Control+C` | `Ctrl+Alt+C` |
| Return to Previous Size | `Fn+Control+R` | `Ctrl+Alt+R` |
| Quarters | No default | `Ctrl+Alt+U / I / J / K` |

`Super+Arrow` remains bound as a fallback (Left/Right halves, Up Fill, Down restore). Built-in conflicting bindings are cleared by the XDE dconf defaults. `Esc` is never intercepted so in-app fullscreen overlays remain intact.

## Title-Bar Double-Click

Defaults to **Zoom**; configurable in Control Center (`zoom`, `fill`, `minimize`, or `none`) via `titlebar-double-click-action`, synced to Mutter's `action-double-click-titlebar`.

## Split View & Multi-Monitor

- **Full Screen → Left/Right of Screen** places one window in a half-screen full-height slot and lets you pick a second window for the other side. Because Mutter does not permit two simultaneously fullscreen-flagged windows, the menu bar remains visible during Split View.
- Full screen occupies only the window's monitor in a dedicated workspace; the Dock hides only when the primary monitor is full screen.
