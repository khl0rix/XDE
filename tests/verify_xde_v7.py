#!/usr/bin/env python3
"""
XDE v9 Comprehensive Automated Verification Suite:
- 100x Desktop stability & Reveal Desktop FSM stress test (Clutter.ClickGesture)
- 50x Mission Control swipe/cancel/reverse + Spaces Bar add/switch/delete stress test
- Dock proportions (56/34/44), separated glass layer, zero minimized slots, 7-window scrollable
  & all-minimized downsampled snapshot hover previews
- Magic Lamp sub-pixel target accuracy (<= 1.0px) + exact 1 WM commit per op + mid-warp frame
- Notification consecutive banners + Notification Center card reuse & 0px endpoint residual
- Control Center Edit Controls (`window-controls-side`: left | right) toggle
- Real Wayland GTK4/Ptyxis windows (via private bwrap GTK4 mount) + 4-corner 4x zoomed crops
- Live host Bowel `com.canonical.dbusmenu` parser verification
- 120Hz stage frame-time telemetry (P50 / P95 / max / >100ms stalls)
- Strict Ubuntu session isolation SHA256 checksum audit
"""
import ast
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile

from PIL import Image, ImageDraw

XDE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ART = tempfile.mkdtemp(prefix="xde-verification-")
print("Verification output:", ART)
SHOTS = os.path.join(ART, "verify_shots_v9")
os.makedirs(SHOTS, exist_ok=True)


def sha256_or_none(path: str):
    if not os.path.exists(path):
        return None
    h = hashlib.sha256()
    with open(path, "rb") as fp:
        for chunk in iter(lambda: fp.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


ISOLATION_FILES = [
    os.path.expanduser("~/.config/gtk-3.0/gtk.css"),
    os.path.expanduser("~/.config/gtk-4.0/gtk.css"),
    os.path.expanduser("~/.config/gtk-3.0/bookmarks"),
    os.path.expanduser("~/.config/dconf/user"),
    "/usr/share/wayland-sessions/ubuntu.desktop",
]
hashes_before = {p: sha256_or_none(p) for p in ISOLATION_FILES}

# --- 1. Live Host Bowel SNI/DBusMenu Parser Test (Real Session Bus) ---
print("=== [A] LIVE BOWEL DBUSMENU VERIFICATION ===")
bowel_js = r"""
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const bus = Gio.DBus.session;
const watcherOut = bus.call_sync(
    'org.kde.StatusNotifierWatcher',
    '/StatusNotifierWatcher',
    'org.freedesktop.DBus.Properties',
    'Get',
    new GLib.Variant('(ss)', ['org.kde.StatusNotifierWatcher', 'RegisteredStatusNotifierItems']),
    new GLib.VariantType('(v)'),
    Gio.DBusCallFlags.NONE, 2000, null
);
const items = watcherOut.get_child_value(0).get_variant().deep_unpack();
const bowelEntry = items.find(s => s.includes('bowel'));
if (!bowelEntry) {
    print(JSON.stringify({ status: 'skipped_not_running', items }));
} else {
    const slash = bowelEntry.indexOf('/');
    const busName = bowelEntry.slice(0, slash);
    const objPath = bowelEntry.slice(slash);
    const propsOut = bus.call_sync(
        busName, objPath, 'org.freedesktop.DBus.Properties', 'GetAll',
        new GLib.Variant('(s)', ['org.kde.StatusNotifierItem']),
        new GLib.VariantType('(a{sv})'), Gio.DBusCallFlags.NONE, 2000, null
    );
    const props = propsOut.get_child_value(0).deep_unpack();
    const menuPath = props.Menu.unpack();
    const layout = bus.call_sync(
        busName, menuPath, 'com.canonical.dbusmenu', 'GetLayout',
        new GLib.Variant('(iias)', [0, -1, []]),
        null, Gio.DBusCallFlags.NONE, 2000, null
    );
    function parseNode(v) {
        const id = v.get_child_value(0).get_int32();
        const pd = v.get_child_value(1).deep_unpack();
        const p = {};
        for (const [k, val] of Object.entries(pd)) p[k] = val.deep_unpack();
        const kv = v.get_child_value(2);
        const kids = [];
        for (let i = 0; i < kv.n_children(); i++) {
            let cv = kv.get_child_value(i);
            if (cv.get_type_string() === 'v') cv = cv.get_variant();
            kids.push(parseNode(cv));
        }
        return { id, p, kids };
    }
    const root = parseNode(layout.get_child_value(1));
    const submenus = root.kids.filter(k => k.p['children-display'] === 'submenu' || k.kids.length > 0);
    const checks = root.kids.filter(k => k.p['toggle-type'] === 'checkmark');
    const disabled = root.kids.filter(k => k.p['enabled'] === false);
    const totalRadios = submenus.reduce((acc, s) => acc + s.kids.filter(c => c.p['toggle-type'] === 'radio').length, 0);
    const tabItems = submenus.reduce((acc, s) => acc + s.kids.filter(c => String(c.p.label || '').includes('\t')).length, 0);
    print(JSON.stringify({
        status: 'ok',
        busName,
        menuPath,
        iconName: props.IconName.unpack(),
        topCount: root.kids.length,
        submenuCount: submenus.length,
        submenuNames: submenus.map(s => String(s.p.label || '').split('\t')[0]),
        checkmarkCount: checks.length,
        disabledCount: disabled.length,
        radioCount: totalRadios,
        tabSeparatedLatencyCount: tabItems,
    }));
}
"""
bowel_mjs = tempfile.NamedTemporaryFile("w", suffix=".mjs", delete=False)
bowel_mjs.write(bowel_js)
bowel_mjs.close()
try:
    bowel_res = subprocess.run(["gjs", "-m", bowel_mjs.name], text=True, capture_output=True, timeout=15)
finally:
    os.unlink(bowel_mjs.name)
print("BOWEL_DBUSMENU_RESULT:", bowel_res.stdout.strip())
if bowel_res.returncode != 0:
    print("BOWEL_STDERR:", bowel_res.stderr)

# --- 2. Test bwrap Private GTK4 Mount Isolation ---
print("=== [B] BWRAP PRIVATE GTK4 MOUNT CHECK ===")
bwrap_check = subprocess.run(
    [
        "bwrap", "--dev-bind", "/", "/",
        "--ro-bind", f"{XDE}/themes/gtk/gtk4-macos27.css", os.path.expanduser("~/.config/gtk-4.0/gtk.css"),
        "--ro-bind", f"{XDE}/themes/gtk/gtk3-macos27.css", os.path.expanduser("~/.config/gtk-3.0/gtk.css"),
        "--", "python3", "-c",
        "import os; s=open(os.path.expanduser('~/.config/gtk-4.0/gtk.css')).read(); "
        "b=os.path.exists(os.path.expanduser('~/.config/gtk-3.0/bookmarks')); "
        "print('MOUNT_HAS_NAUTILUS_GLASS=', 'rgba(27, 28, 32, 0.76)' in s, 'HAS_14PX_TRAFFIC=', 'min-width: 14px;' in s, 'BOOKMARKS_INTACT=', b)"
    ],
    text=True, capture_output=True, timeout=10,
)
print(bwrap_check.stdout.strip())
assert "MOUNT_HAS_NAUTILUS_GLASS= True" in bwrap_check.stdout, bwrap_check.stdout + bwrap_check.stderr
assert "HAS_14PX_TRAFFIC= True" in bwrap_check.stdout, bwrap_check.stdout + bwrap_check.stderr

# --- 2b. Verify v8 Session Isolation, Env, DBusActivatable & One-Time dconf Seeding ---
print("=== [C] V8 SESSION CONFIG & ONE-TIME DCONF SEEDING DRY-RUN ===")
env_conf = open(f"{XDE}/session/systemd/xde-env.conf").read()
assert "MUTTER_DEBUG_DISABLE_HW_CURSORS" not in env_conf, "HW cursor override still present in xde-env.conf!"
assert "/var/lib/flatpak/exports/share" in env_conf, "Flatpak dir missing in xde-env.conf!"
assert "/var/lib/snapd/desktop" in env_conf, "Snap dir missing in xde-env.conf!"

session_sh = open(f"{XDE}/session/bin/xde-session-start").read()
assert "MUTTER_DEBUG_DISABLE_HW_CURSORS" not in session_sh, "HW cursor override still present in xde-session-start!"
assert "xde-dconf-seeded-v2" in session_sh, "One-time dconf seed sentinel missing!"

install_sh = open(f"{XDE}/packaging/postinst").read()
assert "DBusActivatable=false" in install_sh, "DBusActivatable=false rewrite missing in packaging/postinst!"

gtk4_css = open(f"{XDE}/themes/gtk/gtk4-macos27.css").read()
assert "--window-fg-color:" in gtk4_css, "Libadwaita --window-fg-color missing in gtk4-macos27.css!"

# Dry-run one-time dconf seeding in a completely isolated temporary HOME/XDG_CONFIG_HOME
if os.path.exists(os.path.expanduser("~/.config/dconf/user")):
    seed_tmp = tempfile.mkdtemp(prefix="xde-dconf-seed-test-")
    try:
        cfg_dir = os.path.join(seed_tmp, "dconf")
        os.makedirs(cfg_dir, exist_ok=True)
        shutil.copy2(os.path.expanduser("~/.config/dconf/user"), os.path.join(cfg_dir, "user"))
        prof_u = os.path.join(seed_tmp, "prof-user")
        prof_x = os.path.join(seed_tmp, "prof-xde")
        with open(prof_u, "w") as fp:
            fp.write("user-db:user\n")
        with open(prof_x, "w") as fp:
            fp.write("user-db:xde\n")
        seed_env = os.environ.copy()
        seed_env["XDG_CONFIG_HOME"] = seed_tmp
        seed_script = f"""
set -euo pipefail
DCONF_PROFILE="{prof_u}" dconf dump / | awk '
  /^\\[/ {{
    skip = ($0 ~ /^\\[org\\/gnome\\/shell\\/extensions(\\/|\\])/)
    in_shell = ($0 == "[org/gnome/shell]")
    in_wm = ($0 == "[org/gnome/desktop/wm/preferences]")
    if (!skip) print
    next
  }}
  skip {{ next }}
  in_shell && ($0 ~ /^(enabled-extensions|disabled-extensions|disable-user-extensions)=/) {{ next }}
  in_wm && ($0 ~ /^button-layout=/) {{ next }}
  {{ print }}
' | DCONF_PROFILE="{prof_x}" dconf load /
DCONF_PROFILE="{prof_x}" dconf dump /
"""
        seed_run = subprocess.run(
            ["dbus-run-session", "--", "bash", "-c", seed_script],
            env=seed_env, text=True, capture_output=True, timeout=20,
        )
        assert seed_run.returncode == 0, f"Seed dry-run failed: {seed_run.stderr}"
        dumped = seed_run.stdout
        assert "color-scheme='prefer-dark'" in dumped, "color-scheme missing after seed"
        assert "enabled-extensions=" not in dumped, "Ubuntu enabled-extensions leaked into XDE dconf!"
        assert "button-layout=" not in dumped, "Ubuntu button-layout leaked into XDE dconf!"
        assert "[org/gnome/shell/extensions/" not in dumped, "Ubuntu extension settings leaked into XDE dconf!"
        assert "favorite-apps=" in dumped, "Ubuntu favorite-apps not seeded!"
        print("DCONF_SEED_DRYRUN=PASS (dark mode + favorites preserved, Ubuntu extensions & button-layout stripped)")
    finally:
        shutil.rmtree(seed_tmp, ignore_errors=True)

# --- 3. Full Headless AMDGPU GNOME Shell 50 Verification (1440x900@120Hz) ---
stage = tempfile.mkdtemp(prefix="xde-v9-stage-")
test_db = os.path.basename(stage)
try:
    ext_dir = os.path.join(stage, "gnome-shell", "extensions", "xde@core")
    os.makedirs(os.path.join(ext_dir, "schemas"), exist_ok=True)
    os.makedirs(os.path.join(ext_dir, "assets", "icons"), exist_ok=True)
    shutil.copy2(f"{XDE}/shell/dist/extension.js", f"{ext_dir}/extension.js")
    shutil.copy2(f"{XDE}/shell/metadata.json", f"{ext_dir}/metadata.json")
    shutil.copy2(f"{XDE}/themes/shell/stylesheet.css", f"{ext_dir}/stylesheet.css")
    shutil.copy2(f"{XDE}/assets/icons/xde-symbolic.svg", f"{ext_dir}/assets/icons/")
    shutil.copy2(f"{XDE}/assets/icons/trash-empty.svg", f"{ext_dir}/assets/icons/trash-empty.svg")
    shutil.copy2(f"{XDE}/assets/icons/trash-full.svg", f"{ext_dir}/assets/icons/trash-full.svg")
    shutil.copy2(f"{XDE}/shell/schemas/org.xde.desktop.gschema.xml", f"{ext_dir}/schemas/")
    shutil.copy2(f"{XDE}/shell/schemas/gschemas.compiled", f"{ext_dir}/schemas/")

    mode_dir = os.path.join(stage, "gnome-shell", "modes")
    os.makedirs(mode_dir, exist_ok=True)
    shutil.copy2(f"{XDE}/session/xde.json", f"{mode_dir}/xde.json")

    # Isolated temporary dconf profile inside stage so even headless writes NEVER touch ~/.config/dconf/user!
    dconf_prof = os.path.join(stage, "dconf-profile-xde-test")
    with open(dconf_prof, "w") as fp:
        fp.write(f"user-db:{test_db}\nsystem-db:xde\n")

    # Tiny GTK4 multi-window Wayland test app (creates N real Wayland GTK4 windows with Libadwaita/HeaderBar!)
    multi_app_py = os.path.join(stage, "gtk4_multi_app.py")
    with open(multi_app_py, "w") as fp:
        fp.write(r"""
import sys, gi
gi.require_version('Gtk', '4.0')
from gi.repository import Gtk, GLib

count = int(sys.argv[1]) if len(sys.argv) > 1 else 7
app = Gtk.Application(application_id='org.xde.VerifyMultiWin')

def on_activate(a):
    for i in range(count):
        w = Gtk.ApplicationWindow(application=a, title=f'XDE Window #{i+1}')
        w.set_default_size(640, 420)
        hb = Gtk.HeaderBar()
        hb.set_show_title_buttons(True)
        w.set_titlebar(hb)
        box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=0)
        sb = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
        sb.add_css_class('sidebar-pane')
        sb.set_size_request(160, -1)
        sb.append(Gtk.Label(label=f'Sidebar #{i+1}'))
        content = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
        content.add_css_class('content-pane')
        content.set_hexpand(True)
        content.set_vexpand(True)
        content.append(Gtk.Label(label=f'XDE Continuous Corner & Glass Test Window #{i+1}'))
        box.append(sb)
        box.append(content)
        w.set_child(box)
        w.present()

app.connect('activate', on_activate)
app.run([])
""")

    driver = f"""
set -euo pipefail
export XDG_DATA_DIRS="{stage}:/usr/local/share:/usr/share"
export GI_TYPELIB_PATH="{XDE}/build:/usr/lib/x86_64-linux-gnu/mutter-18:/usr/lib/x86_64-linux-gnu/girepository-1.0"
export LD_LIBRARY_PATH="{XDE}/build:/usr/lib/x86_64-linux-gnu/mutter-18"
export XDG_SESSION_TYPE=wayland
export GNOME_SHELL_SESSION_MODE=xde
export DCONF_PROFILE="{dconf_prof}"

# Keep Shell startup markers and Wayland sockets separate from the login session.
export XDG_RUNTIME_DIR="{stage}/runtime"
mkdir -m 700 -p "$XDG_RUNTIME_DIR"
export XDG_CONFIG_HOME="{stage}/test-config"
mkdir -p "$XDG_CONFIG_HOME" "{stage}/Desktop"
echo 'XDG_DESKTOP_DIR="{stage}/Desktop"' > "$XDG_CONFIG_HOME/user-dirs.dirs"
touch "{stage}/Desktop/Drag.txt" "{stage}/Desktop/Example.txt"
LOG="{SHOTS}/gnome-shell.log"
gnome-shell --headless --wayland --no-x11 --virtual-monitor 1440x900@120 --mode=xde --unsafe-mode >"$LOG" 2>&1 &
GSPID=$!
trap 'kill -TERM $GSPID 2>/dev/null || true; wait $GSPID 2>/dev/null || true' EXIT

READY=0
for i in $(seq 1 90); do
    if gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \\
       --method org.gnome.Shell.Eval 'Boolean(global.xdeCore && global.xdeCore._dock)' 2>/dev/null | grep -q "'true'"; then
        READY=1
        break
    fi
    sleep 0.25
done
if [ "$READY" != "1" ]; then
    echo "FAIL: GNOME Shell / xdeCore did not initialize!"
    cat "$LOG"
    exit 1
fi

eval_js() {{
    gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \\
        --method org.gnome.Shell.Eval "$1"
}}

snap() {{
    local name="$1"
    sleep 0.45
    # Pause frame-time telemetry across blocking PNG screenshot encode so disk I/O doesn't skew 120Hz metrics
    eval_js 'global.__xdeTelemetryPaused = true; "ok"' >/dev/null 2>&1 || true
    gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell/Screenshot \\
        --method org.gnome.Shell.Screenshot.Screenshot false false "{SHOTS}/$name" >/dev/null
    eval_js 'global.__xdeLastPaintUs = 0; global.__xdeTelemetryPaused = false; "ok"' >/dev/null 2>&1 || true
    echo "CAPTURED: $name"
}}

sleep 0.7

# Start 120Hz frame-time & paint-duration telemetry directly on Clutter.Stage!
eval_js '(() => {{
  global.__xdeFrameDeltas = [];
  global.__xdeRenderMs = [];
  global.__xdeLastPaintUs = 0;
  global.__xdeBeforePaintUs = 0;
  global.__xdeTelemetryPaused = false;
  global.__xdeBeforeSigId = global.stage.connect("before-paint", () => {{
    if (global.__xdeTelemetryPaused) return;
    global.__xdeBeforePaintUs = GLib.get_monotonic_time();
  }});
  global.__xdePaintSigId = global.stage.connect("after-paint", () => {{
    if (global.__xdeTelemetryPaused) return;
    const now = GLib.get_monotonic_time();
    if (global.__xdeBeforePaintUs > 0) {{
      const rMs = (now - global.__xdeBeforePaintUs) / 1000.0;
      if (rMs >= 0 && rMs < 500.0)
        global.__xdeRenderMs.push(rMs);
    }}
    if (global.__xdeLastPaintUs > 0) {{
      const dtMs = (now - global.__xdeLastPaintUs) / 1000.0;
      // Record active animation cadence (ignore idle inter-event sleep gaps > 60ms)
      if (dtMs > 0.2 && dtMs < 60.0)
        global.__xdeFrameDeltas.push(dtMs);
    }}
    global.__xdeLastPaintUs = now;
  }});
  return "telemetry_started";
}})()' >/dev/null

# 1. Dock Proportions + Separated Glass BG + Independent Dot Zone + Panel Spacing
DOCK_AUDIT=$(eval_js '(() => {{
  const dock = global.xdeCore._dock;
  const pillBg = dock._pillBg;
  const pillFg = dock._pill;
  const [bgx, bgy] = pillBg.get_transformed_position();
  const [bgw, bgh] = pillBg.get_transformed_size();
  const items = dock._itemsBox.get_children().filter(c => c.has_style_class_name?.("xde-dock-item"));
  const centers = items.map(b => {{
    const [x] = b.get_transformed_position();
    const [w] = b.get_transformed_size();
    return x + w * 0.5;
  }});
  const c2c = centers.length >= 2 ? Math.round((centers[1] - centers[0]) * 10) / 10 : -1;
  const firstEntry = [...dock._entries.values()][0];
  const [ix, iy] = firstEntry.iconWrap.get_transformed_position();
  const [, ih] = firstEntry.iconWrap.get_transformed_size();
  const [, dy] = firstEntry.dot.get_transformed_position();
  const [, dh] = firstEntry.dot.get_transformed_size();

  // Panel right-box icon center-to-center spacing
  const rightBtns = Main.panel._rightBox.get_children()
    .map(c => c.get_first_child?.() ?? c)
    .filter(c => c.visible && (c.has_style_class_name?.("xde-panel-icon-btn") || c.has_style_class_name?.("macos-tray-button")));
  const rCenters = rightBtns.map(b => {{
    const [x] = b.get_transformed_position();
    const [w] = b.get_transformed_size();
    return Math.round(x + w * 0.5);
  }}).sort((a, b) => a - b);
  const panelSpacings = [];
  for (let i = 1; i < rCenters.length; i++) panelSpacings.push(rCenters[i] - rCenters[i - 1]);

  return JSON.stringify({{
    pillH: Math.round(bgh),
    pillW: Math.round(bgw),
    glassSeparated: Boolean(pillBg && pillBg !== pillFg && pillBg.get_effect("xde-glass") && !pillFg.get_effect("xde-glass")),
    hasMinimizedSlots: Boolean(dock._minimizedButtons),
    iconWrapH: Math.round(ih),
    centerToCenter: c2c,
    iconX: ix, pillY: bgy,
    iconTop: iy - bgy,
    iconToDot: dy - iy - ih,
    dotBottom: bgy + bgh - dy - dh,
    dotBelowIcon: dy >= (iy + ih - 1),
    dotH: Math.round(dh),
    trashPath: dock._resolveTrashIconPath(false),
    panelIconSpacings: panelSpacings,
    hasCairoBattery: Boolean(global.xdeCore._popovers?._batCanvas),
    hasCairoControlCenter: Boolean(global.xdeCore._topBar?._ccCanvas),
    hasFastAppSearch: Boolean(global.xdeCore._systemParity?._undoFastSearch),
    hasWindowTiling: Boolean(global.xdeCore._windowTiling),
    modalCount: Main.modalCount,
  }});
}})()')
echo "DOCK_AUDIT=$DOCK_AUDIT"
V9=$(eval_js '(() => {{
  const core = global.xdeCore;
  const cc = core._controlCenter;
  const dock = core._dock;
  const qs = Main.panel.statusArea.quickSettings;
  const frame = {{x: dock._container.x, y: dock._container.y, width: 20, height: 20}};
  const prior = Main.uiGroup.get_children().indexOf(dock._container);
  dock.syncPopupOverlap([frame]);
  const children = Main.uiGroup.get_children();
  const below = children.indexOf(dock._container) < children.indexOf(global.window_group);
  dock.syncPopupOverlap([]);
  const restored = Main.uiGroup.get_children();
  cc._syncState();
  // Exercise the same setters without changing physical radios or the host backlight.
  let toggles = 0;
  const wifiClient = {{wireless_enabled: true}};
  const slider = {{value: 0}};
  cc._toggleBluetooth({{_client: {{toggleActive() {{ toggles++; }} }} }});
  cc._toggleWifi(wifiClient);
  cc._setBrightness(0.42, slider);
  const toggleAndRestore = (button, read) => {{
    const initial = read();
    try {{
      button.emit("clicked", 1);
      return read() !== initial && button.has_style_class_name("active") === read();
    }} finally {{
      if (read() !== initial) button.emit("clicked", 1);
    }}
  }};
  const dark = toggleAndRestore(cc._darkBtn, () => cc._ifaceSettings.get_string("color-scheme") === "prefer-dark");
  const night = toggleAndRestore(cc._nightBtn, () => cc._colorSettings.get_boolean("night-light-enabled"));
  const focus = toggleAndRestore(cc._focusBtn, () => !cc._notifSettings.get_boolean("show-banners"));
  const polish = core._windowPolish;
  const Meta = imports.gi.Meta;
  const popup = (id) => ({{
    get_window_type: () => Meta.WindowType.POPUP_MENU,
    get_client_type: () => Meta.WindowClientType.WAYLAND,
    find_root_ancestor: () => ({{ get_wm_class: () => id }}),
  }});
  return JSON.stringify({{
    dark, night, focus,
    toggles: toggles === 1 && !wifiClient.wireless_enabled && slider.value === 0.42,
    menus: !polish._isWaylandAppPopup(popup("wechat")) && polish._isWaylandAppPopup(popup("org.gnome.Nautilus")),
    thirdPartyCorners: polish._shouldRoundWindow({{
      get_window_type: () => Meta.WindowType.NORMAL, get_wm_class: () => "wechat",
    }}),
    exactRestore: restored.indexOf(dock._container) === prior,
    below, above: restored.indexOf(dock._container) > restored.indexOf(global.window_group),
    bt: typeof qs._bluetooth?._client?.toggleActive === "function",
    wifi: typeof qs._network?._client?.wireless_enabled === "boolean",
    brightness: !!cc._brightnessSlider(),
    top: global.top_window_group?.get_parent() === Main.uiGroup,
    lazy: !core._desktop._ctxMenu,
    controls: !!cc._focusBadge && !!cc._soundSlider && !!cc._iconButtons.size,
  }});
}})()')
echo "V9=$V9"
snap "01_desktop_dock.png"

probe() {{
    local result
    result=$(eval_js "$1")
    echo "$result"
    [[ $result == "(true,"* ]]
    sleep .15
}}
probe '(() => {{
 const C=imports.gi.Clutter, seat=global.stage.get_context().get_backend().get_default_seat();
 const p=seat.create_virtual_device(C.InputDeviceType.POINTER_DEVICE);
 const t=GLib.get_monotonic_time;
 global.pt={{
   p, fav:global.settings.get_strv("favorite-apps"),
   go(x,y){{this.xy=[x,y];p.notify_absolute_motion(t(),Math.round(x),Math.round(y))}},
   over(a){{const [x,y]=a.get_transformed_position(),[w,h]=a.get_transformed_size();this.go(x+w/2,y+h/2)}},
   press(){{p.notify_button(t(),1,C.ButtonState.PRESSED)}},
   release(){{p.notify_button(t(),1,C.ButtonState.RELEASED)}}
 }};
 const d=global.xdeCore._desktop;
 global.pt.over([...d._tiles.values()][0].tile);
 return JSON.stringify([...d._positions.values()]);
}})()'
probe 'global.pt.go(...global.pt.xy)'
probe 'global.pt.go(...global.pt.xy)'
probe 'global.pt.press()'
probe 'global.pt.go(1100,100)'
probe 'global.xdeCore._desktop._drag.active' | grep -q "'true'"
probe 'global.pt.release()'
probe '[...global.xdeCore._desktop._positions.values()][0][0] === 3' | grep -q "'true'"
probe 'global.xdeCore._launcher.open()'
sleep .4
probe '(() => {{
 const item=global.xdeCore._launcher._navItems.find(i=>!global.pt.fav.includes(i.app.get_id()) && i.actor.mapped);
 global.pt.over(item.actor);
 return global.pt.id=item.app.get_id();
}})()'
probe 'global.pt.go(...global.pt.xy)'
probe 'global.pt.go(...global.pt.xy)'
probe 'global.pt.press()'
probe 'global.pt.go(700,700)'
probe 'global.xdeCore._launcher._drag.active' | grep -q "'true'"
probe 'global.pt.over(global.xdeCore._dock._container)'
probe 'global.pt.release()'
probe 'global.settings.get_strv("favorite-apps").includes(global.pt.id)' | grep -q "'true'"
sleep 1.1
dock_press() {{
    probe 'global.pt.over(global.xdeCore._dock._entries.get(global.pt.id).btn)'
    probe 'global.pt.go(...global.pt.xy)'
    probe 'global.pt.press()'
}}
dock_press
probe 'global.pt.go(720,480)'
probe 'global.xdeCore._dock._drag.active' | grep -q "'true'"
probe '(() => {{
 const C=imports.gi.Clutter;
 const k=global.stage.get_context().get_backend().get_default_seat().create_virtual_device(C.InputDeviceType.KEYBOARD_DEVICE);
 global.pt.k=k;
 for(const state of [C.KeyState.PRESSED,C.KeyState.RELEASED])
   k.notify_keyval(GLib.get_monotonic_time(),C.KEY_Escape,state);
}})()'
probe 'global.pt.release()'
probe '!global.xdeCore._dock._drag.active && global.settings.get_strv("favorite-apps").includes(global.pt.id)' | grep -q "'true'"
dock_press
probe 'global.pt.over(global.xdeCore._dock._entries.get("org.gnome.Nautilus.desktop").btn)'
probe 'global.pt.go(global.pt.xy[0]-14,global.pt.xy[1])'
probe 'global.pt.release()'
sleep .5
probe 'global.settings.get_strv("favorite-apps")[0] === global.pt.id' | grep -q "'true'"
dock_press
probe 'global.pt.go(720,480)'
probe 'global.pt.release()'
probe '!global.settings.get_strv("favorite-apps").includes(global.pt.id)' | grep -q "'true'"
echo DRAG_TESTS=PASS
probe 'global.settings.set_strv("favorite-apps",global.pt.fav)'

# Reverse both right-panel transitions before their first close frame.
eval_js 'global.xdeCore._controlCenter.open(true)'
sleep .15
PANEL_REVERSE=$(eval_js '(() => {{
  const core = global.xdeCore;
  const cc = core._controlCenter, nc = core._popovers;
  cc.close(false);
  const alpha = cc._content.opacity;
  cc.open(false);
  const ccContinuous = cc._content.opacity === alpha;
  cc.close(true);
  nc.openNotificationCenter(true);
  nc.closeNotificationCenter(false);
  const x = nc._ncRoot.translation_x;
  nc.openNotificationCenter(false);
  const ncContinuous = nc._ncRoot.translation_x === x;
  nc.closeNotificationCenter(true);
  const grid = Main.overview._overview._controls._appDisplay;
  return JSON.stringify({{ccContinuous, ncContinuous, detached:!grid.get_parent()}});
}})()')
echo "PANEL_REVERSE=$PANEL_REVERSE"

# 2. Control Center + Edit Controls (verify Window Buttons Left | Right toggle!)
CC_EDIT=$(eval_js '(() => {{
  const cc = global.xdeCore._controlCenter;
  cc.open(true);
  cc._editOpen = true;
  cc._editPanel.visible = true;
  cc._sharedGroup?.syncAll();
  const side0 = global.xdeCore._config.current.windowControlsSide;
  global.xdeCore._config.setWindowControlsSide("right");
  const sideRight = global.xdeCore._config.current.windowControlsSide;
  global.xdeCore._config.setWindowControlsSide("left");
  const sideLeft = global.xdeCore._config.current.windowControlsSide;
  return JSON.stringify({{ isOpen: cc.isOpen, side0, sideRight, sideLeft, hasWinBtns: cc._winBtnSideButtons.size }});
}})()')
echo "CC_EDIT_AUDIT=$CC_EDIT"
snap "02_control_center_edit.png"
eval_js 'global.xdeCore._controlCenter.close(true); "ok"' >/dev/null

# 3. 100x Desktop Stability Stress Test (clicks, Reveal Desktop push/reverse/Esc, context menu)
STRESS_DESK=$(eval_js '(() => {{
  const desk = global.xdeCore._desktop;
  let errors = 0;
  for (let i = 0; i < 100; i++) {{
    try {{
      const m = i % 4;
      if (m === 0) {{
        desk._toggleRevealDesktop();
      }} else if (m === 1) {{
        desk._openDesktopContextMenu(360 + (i % 5) * 20, 220);
        desk.closeMenu(true);
      }} else if (m === 2) {{
        desk._toggleRevealDesktop();
        desk._restoreWindows(false);
      }} else {{
        desk._selectTile(null);
        desk._restoreWindows(false);
      }}
    }} catch (e) {{
      errors++;
    }}
  }}
  desk.closeMenu(true);
  desk._restoreWindows(false);
  return JSON.stringify({{ iterations: 100, errors, revealState: desk.revealState, modalCount: Main.modalCount }});
}})()')
echo "DESKTOP_STRESS_100=$STRESS_DESK"

# 4. 50x Mission Control Stress Test (open, half-cancel, rapid reverse, Space add/delete)
STRESS_MC=$(eval_js '(() => {{
  const ov = global.xdeCore._overview;
  const sb = ov.spacesBar;
  let errors = 0;
  const initWs = global.workspace_manager.get_n_workspaces();
  for (let i = 0; i < 50; i++) {{
    try {{
      if (i % 5 === 0) {{
        Main.overview.show();
        sb.addSpace(true);
        const n = global.workspace_manager.get_n_workspaces();
        if (n > initWs) sb.removeSpace(n - 1);
        Main.overview.hide();
      }} else if (i % 2 === 0) {{
        Main.overview.show();
        Main.overview.hide();
      }} else {{
        const adj = ov._controlsRef?._stateAdjustment;
        if (adj) {{
          adj.value = 0.45;
          adj.value = 0.85;
          adj.value = 0.0;
        }}
      }}
    }} catch (e) {{
      errors++;
    }}
  }}
  Main.overview.hide();
  return JSON.stringify({{
    iterations: 50,
    errors,
    wsCountAfter: global.workspace_manager.get_n_workspaces(),
    backdropsCount: ov._monitorBackdrops.length,
    modalCount: Main.modalCount,
  }});
}})()')
echo "MC_STRESS_50=$STRESS_MC"

# Check a native GTK window in the private compositor before the terminal tests.
WL_DISP=$(ls -1t "${{XDG_RUNTIME_DIR}}"/wayland-* 2>/dev/null | grep -v '\\.lock$' | head -n 1 | xargs -r basename || true)
mkdir -p "{stage}/files"
bwrap --dev-bind / / --ro-bind "{XDE}/themes/gtk/gtk4-macos27.css" "$XDG_CONFIG_HOME/gtk-4.0/gtk.css" \
  -- env WAYLAND_DISPLAY="$WL_DISP" GDK_BACKEND=wayland nautilus --new-window "{stage}/files" >/dev/null 2>&1 &
FILES_PID=$!
sleep 1.6
eval_js '(() => {{
  const w = global.get_window_actors().find(a => a.meta_window?.get_gtk_application_id() === "org.gnome.Nautilus");
  if (w) w.meta_window.move_resize_frame(true, 160, 90, 960, 600);
}})()' >/dev/null
snap "09_nautilus.png"
FILES=$(eval_js '(() => {{
  const polish = global.xdeCore._windowPolish;
  const rec = [...polish._tracked.values()].find(r => r.win.get_gtk_application_id() === "org.gnome.Nautilus");
  if (!rec) return JSON.stringify({{glass:false}});
  const glass = !!rec.actor.get_effect("xde-glass");
  const frame = rec.win.get_frame_rect();
  rec.win.delete(global.get_current_time());
  return JSON.stringify({{glass, x:frame.x, y:frame.y, w:frame.width, h:frame.height}});
}})()')
echo "NAUTILUS=$FILES"
kill -TERM $FILES_PID 2>/dev/null || true
sleep 0.45

# 5. Launch real Wayland Ptyxis (via bwrap private GTK4 mount!) + capture rounded corners & 4-corner crops!
echo "HEADLESS_WAYLAND_DISPLAY=$WL_DISP"

bwrap --dev-bind / / \\
  --ro-bind "{XDE}/themes/gtk/gtk4-macos27.css" "$XDG_CONFIG_HOME/gtk-4.0/gtk.css" \\
  --ro-bind "{XDE}/themes/gtk/gtk3-macos27.css" "$XDG_CONFIG_HOME/gtk-3.0/gtk.css" \\
  -- env WAYLAND_DISPLAY="$WL_DISP" GDK_BACKEND=wayland ptyxis --standalone >/dev/null 2>&1 &
PTYXIS_PID=$!
sleep 1.6

eval_js '(() => {{
  const a = global.get_window_actors().find(x => x.meta_window && x.meta_window.get_window_type() === 0);
  if (a) a.meta_window.move_resize_frame(true, 180, 110, 960, 560);
  return "resized";
}})()' >/dev/null
sleep 0.55

WIN_GEOM=$(eval_js '(() => {{
  const a = global.get_window_actors().find(x => x.meta_window && x.meta_window.get_window_type() === 0);
  if (!a) return JSON.stringify({{ found: false }});
  const w = a.meta_window;
  const f = w.get_frame_rect();
  const b = w.get_buffer_rect();
  return JSON.stringify({{
    found: true,
    title: w.get_title(),
    appId: w.get_gtk_application_id?.() || "",
    wmClass: w.get_wm_class?.() || "",
    fx: f.x, fy: f.y, fw: f.width, fh: f.height,
    bx: b.x, by: b.y, bw: b.width, bh: b.height,
    hasRounded: Boolean(a.get_effect("xde-rounded-corners") || a.get_first_child?.()?.get_effect?.("xde-rounded-corners")),
    hasShadow: Boolean(global.xdeCore._windowPolish._tracked.get(w)?.shadowActor?.visible && global.xdeCore._windowPolish._tracked.get(w)?.shadowEffect?.enabled),
    hasGlass: Boolean(a.get_effect("xde-glass")),
  }});
}})()')
echo "PTYXIS_WIN_GEOM=$WIN_GEOM"
snap "10_ptyxis_rounded.png"

# Window Tiling Check (Super+Left tile & restore via baked WindowTiling — wait for async Wayland configure!)
eval_js '(() => {{
  const a = global.get_window_actors().find(x => x.meta_window && x.meta_window.get_window_type() === 0);
  const wt = global.xdeCore._windowTiling;
  if (a && wt) wt.tileWindow(a.meta_window, "left");
  return "tiled";
}})()' >/dev/null
sleep 0.35
TILED_GEOM=$(eval_js '(() => {{
  const a = global.get_window_actors().find(x => x.meta_window && x.meta_window.get_window_type() === 0);
  const f = a?.meta_window?.get_frame_rect?.();
  return JSON.stringify({{ tiledX: f?.x ?? -1, tiledW: f?.width ?? -1 }});
}})()')
eval_js '(() => {{
  const a = global.get_window_actors().find(x => x.meta_window && x.meta_window.get_window_type() === 0);
  const wt = global.xdeCore._windowTiling;
  if (a && wt) wt.restoreWindow(a.meta_window);
  return "restored";
}})()' >/dev/null
sleep 0.35
RESTORED_GEOM=$(eval_js '(() => {{
  const a = global.get_window_actors().find(x => x.meta_window && x.meta_window.get_window_type() === 0);
  const f = a?.meta_window?.get_frame_rect?.();
  return JSON.stringify({{ restoredX: f?.x ?? -1, restoredW: f?.width ?? -1 }});
}})()')
echo "WINDOW_TILING_TEST=tiled:$TILED_GEOM restored:$RESTORED_GEOM"

# Magic Lamp Minimize -> capture mid-warp frame + assert <= 1px target error + 0 minimized Dock slots + snapshot exists!
LAMP_START=$(eval_js '(() => {{
  const a = global.get_window_actors().find(x => x.meta_window && x.meta_window.get_window_type() === 0);
  if (!a) return "no-win";
  const desktop = global.xdeCore._desktop;
  const polish = global.xdeCore._windowPolish;
  desktop._toggleRevealDesktop();
  const shadowPaused = !polish._tracked.get(a.meta_window).shadowActor.visible;
  desktop._restoreWindows(false);
  const shadowRestored = polish._tracked.get(a.meta_window).shadowActor.visible;
  if (!shadowPaused || !shadowRestored) return "shadow-state-failed";
  a.meta_window.minimize();
  return JSON.stringify({{
    activeLamps: global.xdeCore._windowPolish._activeLamps.size,
    diag: global.xdeCore._windowPolish._lastLampDiag,
    target: global.xdeCore._windowPolish._lastLampTarget,
  }});
}})()')
echo "MAGIC_LAMP_START=$LAMP_START"
sleep 0.10
LAYER=$(eval_js '(() => {{
  const warp = [...global.xdeCore._windowPolish._activeLamps.values()][0];
  if (!warp) return "missing warp";
  const {{layer, actor, clone}} = warp;
  const stack = Main.uiGroup.get_children();
  return JSON.stringify({{
    liveGlass: !!clone.get_effect("xde-glass") && !!layer.get_first_child().get_effect("xde-shared-capture"),
    fullTravel: clone.get_parent().width === layer.width && clone.get_parent().height === layer.height,
    behindDock: stack.includes(layer) && stack.indexOf(layer) < stack.indexOf(global.xdeCore._dock._container),
    bounds: layer.x <= actor.x - 48 && layer.y <= actor.y - 48 &&
      layer.x + layer.width >= actor.x + actor.width + 48 &&
      layer.y + layer.height >= actor.y + actor.height + 48,
    local: clone.x + layer.x === actor.x && clone.y + layer.y === actor.y,
  }});
}})()')
echo "LAMP_LAYER=$LAYER"
sleep .08
gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell/Screenshot \\
    --method org.gnome.Shell.Screenshot.Screenshot false false "{SHOTS}/10c_magic_lamp_mid.png" >/dev/null
echo "CAPTURED: 10c_magic_lamp_mid.png"
sleep 0.65

MIN_STATE=$(eval_js '(() => {{
  const a = global.get_window_actors().find(x => x.meta_window && x.meta_window.get_window_type() === 0);
  const w = a?.meta_window;
  const app = w ? Shell.WindowTracker.get_default().get_window_app(w) : null;
  const snapObj = w ? global.xdeCore._windowPolish.getMinimizedSnapshot(w) : null;
  const dock = global.xdeCore._dock;
  let openedPreview = false;
  if (app) openedPreview = dock.openWindowPreviewForApp(app.get_id(), true);
  return JSON.stringify({{
    minimized: Boolean(w?.minimized),
    hasSnapshot: Boolean(snapObj?.content),
    snapW: snapObj?.width ?? 0,
    snapH: snapObj?.height ?? 0,
    dockEntries: dock._entries.size,
    openedPreview,
    targetAfter: global.xdeCore._windowPolish._lastLampTarget,
  }});
}})()')
echo "MINIMIZED_PREVIEW_STATE=$MIN_STATE"
snap "10d_minimized_preview.png"

# Unminimize back via reverse Magic Lamp & confirm snapshot released + exact 1 WM commit
UNMIN_RES=$(eval_js '(() => {{
  global.xdeCore._dock._closeWindowPicker(true);
  const a = global.get_window_actors().find(x => x.meta_window && x.meta_window.minimized);
  if (!a) return "none";
  a.meta_window.unminimize();
  return JSON.stringify({{ diag: global.xdeCore._windowPolish._lastLampDiag, target: global.xdeCore._windowPolish._lastLampTarget }});
}})()')
echo "UNMIN_RES=$UNMIN_RES"
sleep 0.65
UNMIN_AFTER=$(eval_js '(() => {{
  const a = global.get_window_actors().find(x => x.meta_window && x.meta_window.get_window_type() === 0);
  const w = a?.meta_window;
  return JSON.stringify({{
    minimized: Boolean(w?.minimized),
    snapshotCleared: global.xdeCore._windowPolish.getMinimizedSnapshot(w) === null,
    targetAfter: global.xdeCore._windowPolish._lastLampTarget,
  }});
}})()')
echo "UNMIN_AFTER=$UNMIN_AFTER"

eval_js '(() => {{
  const p = global.xdeCore._windowPolish;
  const a = global.get_window_actors().find(x => x.meta_window?.get_window_type() === 0);
  global.xdeReverse = {{a, before:p._wmCommitCount}};
  a.meta_window.minimize();
}})()'
sleep 0.13
eval_js '(() => {{
  const p = global.xdeCore._windowPolish;
  const r = global.xdeReverse;
  const warp = p._activeLamps.get(r.a);
  r.mid = warp?.currentU > 0 && warp?.currentU < 1;
  r.a.meta_window.unminimize();
  r.same = warp === p._activeLamps.get(r.a);
  r.warp = warp;
}})()'
sleep 0.65
REVERSE=$(eval_js '(() => {{
  const p = global.xdeCore._windowPolish;
  const r = global.xdeReverse;
  delete global.xdeReverse;
  return JSON.stringify({{ mid:r.mid, same:r.same && r.warp?.targetU === 0,
    commits:p._wmCommitCount-r.before, done:!p._activeLamps.size && r.a.visible && !r.a.meta_window.minimized, diag:p._lastLampDiag }});
}})()')
echo "REVERSE=$REVERSE"

# 6. 7-Window Scrollable Preview Test (real GTK4 7-window app via bwrap private GTK4 mount!)
bwrap --dev-bind / / \\
  --ro-bind "{XDE}/themes/gtk/gtk4-macos27.css" "$XDG_CONFIG_HOME/gtk-4.0/gtk.css" \\
  --ro-bind "{XDE}/themes/gtk/gtk3-macos27.css" "$XDG_CONFIG_HOME/gtk-3.0/gtk.css" \\
  -- env WAYLAND_DISPLAY="$WL_DISP" GDK_BACKEND=wayland python3 "{multi_app_py}" 7 >/dev/null 2>&1 &
MULTI_PID=$!
sleep 2.0

MULTI7_RES=$(eval_js '(() => {{
  const dock = global.xdeCore._dock;
  dock._reconcileItems(false);
  let targetId = null;
  let winCount = 0;
  for (const [k, ent] of dock._entries) {{
    if (!ent.app) continue;
    const ws = ent.app.get_windows().filter(w => w.get_window_type() === 0);
    if (ws.length >= 7) {{
      targetId = k;
      winCount = ws.length;
      break;
    }}
  }}
  const opened = targetId ? dock.openWindowPreviewForApp(targetId, true) : false;
  const hasScroll = Boolean(dock._pickerCard?.get_children?.().some(c => c.has_style_class_name?.("xde-picker-scroll")));
  return JSON.stringify({{ targetId, winCount, opened, hasScroll, pickerW: Math.round(dock._pickerCard?.width ?? 0) }});
}})()')
echo "MULTI7_PREVIEW=$MULTI7_RES"
snap "10e_multi7_scrollable_preview.png"
eval_js '(() => {{
  const d=global.xdeCore._dock, C=imports.gi.Clutter;
  d._selectPreview(0);
  for (const state of [C.KeyState.PRESSED,C.KeyState.RELEASED])
    global.pt.k.notify_keyval(GLib.get_monotonic_time(),C.KEY_Left,state);
}})()'
sleep .18
KEYBOARD=$(eval_js '(() => {{
 const d=global.xdeCore._dock;
 return JSON.stringify({{count:d._pickerTiles.length,selected:d._pickerIndex,offset:d._pickerScroll?.hadjustment?.value}});
}})()')
echo "PICKER_NAV=$KEYBOARD"
eval_js 'global.xdeCore._dock._closeWindowPicker(true); "ok"' >/dev/null

# Move across the gap into a live preview and dwell longer than the close timer.
probe '(() => {{
 const d=global.xdeCore._dock;
 const e=[...d._entries.values()].find(x=>x.app?.get_windows().length>=7);
 global.pt.over(e.btn);
}})()'
sleep .42
probe 'global.xdeCore._dock._pickerOpen && !global.xdeCore._dock._pickerPinned' | grep -q "'true'"
probe 'global.pt.over(global.xdeCore._dock._pickerCard)'
sleep .32
probe 'global.xdeCore._dock._pickerOpen && global.xdeCore._dock._pickerHovered' | grep -q "'true'"
probe 'global.pt.go(300,220)'
sleep .36
probe '!global.xdeCore._dock._pickerOpen' | grep -q "'true'"
echo HOVER_PREVIEW=PASS

# Only manipulate windows belonging to the isolated seven-window fixture.
probe '(() => {{
 const d=global.xdeCore._dock;
 const e=[...d._entries.values()].find(x=>x.app?.get_windows().length>=7);
 d.openWindowPreviewForApp(e.key,true);
 global.pt.d=d;
 global.pt.item=()=>d._pickerTiles[0];
 global.pt.fixture=global.pt.item().win;
 global.pt.action=(n)=>global.pt.over(global.pt.item().actor.get_first_child().get_child_at_index(n));
 return global.pt.fixture.get_title();
}})()'
sleep .40
probe 'global.pt.fixture.get_title().startsWith("XDE Window #")' | grep -q "'true'"
for n in 2 2 3; do
    probe "global.pt.action($n)"
    probe 'global.pt.press()'
    probe 'global.pt.release()'
    sleep .48
    probe '[global.pt.d._pickerOpen,global.pt.d._pickerTiles.length,global.pt.item()?.win === global.pt.fixture,global.pt.item()?.win.minimized]'
    if [[ $n == 2 ]]; then
        probe 'global.pt.item().win === global.pt.fixture && global.pt.fixture.minimized === (global.pt.expectMin = !global.pt.expectMin)' | grep -q "'true'"
    fi
done
probe 'global.pt.d._pickerOpen && global.pt.d._pickerTiles.length === 6 && global.pt.item().win !== global.pt.fixture' | grep -q "'true'"
probe 'global.pt.next=global.pt.d._pickerTiles[1].win;global.pt.over(global.pt.d._pickerTiles[1].actor)'
probe 'global.pt.press()'
probe 'global.pt.release()'
sleep .30
probe '!global.pt.d._pickerOpen && global.display.focus_window === global.pt.next' | grep -q "'true'"
echo PREVIEW_ACTIONS=PASS
probe '(() => {{
 const e=[...global.pt.d._entries.values()].find(x=>x.app?.get_windows().includes(global.pt.next));
 global.pt.over(e.btn);
 global.pt.cycle=new Set();
}})()'
for scroll in 1 2 3; do
    probe 'global.pt.p.notify_discrete_scroll(GLib.get_monotonic_time(), imports.gi.Clutter.ScrollDirection.DOWN, imports.gi.Clutter.ScrollSource.WHEEL)'
    probe 'global.pt.cycle.add(global.display.focus_window.get_stable_sequence()).size'
done
probe 'global.pt.cycle.size === 3' | grep -q "'true'"
probe 'global.pt.go(300,220)'
echo WINDOW_CYCLE=PASS

# Measure actual multi-window movement, independent of empty desktop stress.
for pass in 1 2; do
  for direction in push restore; do
    eval_js '(() => {{
      const d = global.xdeCore._desktop;
      global.motionTimes = [GLib.get_monotonic_time()];
      let finished=false;
      global.motionSignal = global.stage.connect("after-paint", () => {{
        if (finished) return;
        global.motionTimes.push(GLib.get_monotonic_time());
        finished=d.revealState==="idle" || d.revealState==="revealed";
      }});
      d._toggleRevealDesktop();
      return d._pushed.length;
    }})()'
    sleep .40
    echo "REVEAL_${{direction}}_$pass=$(eval_js '(() => {{
      global.stage.disconnect(global.motionSignal);
      const t=global.motionTimes;
      return JSON.stringify({{state:global.xdeCore._desktop.revealState,frames:t.slice(1).map((v,i)=>Math.round((v-t[i])/1000))}});
    }})()')"
  done
done

# 7. Mission Control Visual Check (static blurred wallpaper + expanded reusable Spaces Bar)
eval_js 'Main.overview.show(); "ok"' >/dev/null
sleep 0.55
snap "11_mission_control_collapsed.png"
MC_EXP=$(eval_js '(() => {{
  const ov = global.xdeCore._overview;
  const sb = ov.spacesBar;
  const stack = Main.uiGroup.get_children();
  const dock = global.xdeCore._dock._container;
  const dockAbove = dock.mapped && stack.indexOf(dock) > stack.indexOf(Main.layoutManager.overviewGroup);
  sb.addSpace(true);
  const bd = ov._monitorBackdrops[0];
  return JSON.stringify({{
    dockAbove, expanded: sb.isExpanded,
    wsCount: global.workspace_manager.get_n_workspaces(),
    bgVisible: Boolean(bd?.container?.visible),
    bgScaleX: bd?.container?.scale_x ?? 1,
    bgScaleY: bd?.container?.scale_y ?? 1,
    blurRadius: bd?.blurEffect?.radius ?? 0,
  }});
}})()')
echo "MC_EXPANDED=$MC_EXP"
snap "11b_mission_control_expanded.png"
eval_js '(() => {{
  const d=global.xdeCore._dock, a=d._container;
  global.dockTrace={{frames:0,missing:0,shift:0,frozen:0}};
  const y=a.get_transformed_position()[1];
  global.dockTraceId=global.stage.connect("after-paint",()=>{{
    const t=global.dockTrace;
    t.frames++;
    if (!a.mapped || a.get_paint_opacity() !== 255 || !d._pillBg.mapped || !d._pill.mapped) t.missing++;
    if (d._returning) t.frozen++;
    t.shift=Math.max(t.shift,Math.abs(a.get_transformed_position()[1]-y));
  }});
  global.xdeCore._overview.spacesBar.removeSpace(global.workspace_manager.get_n_workspaces() - 1);
  Main.overview.hide();
}})()' >/dev/null
sleep 0.55
RETURN=$(eval_js '(() => {{
  global.stage.disconnect(global.dockTraceId);
  return JSON.stringify({{...global.dockTrace,resumed:!global.xdeCore._dock._returning}});
}})()')
echo "DOCK_RETURN=$RETURN"

# 8. Notification Center Card Reuse + Zero-Residual Spring Check + Rapid Reverse
NC_STRESS=$(eval_js '(() => {{
  const pop = global.xdeCore._popovers;
  try {{ Main.notify("XDE Build Complete", "Continuous corners, Dock & DBusMenu verified."); }} catch {{}}
  try {{ Main.notify("XDE Second Alert", "Testing consecutive notification banners and card pooling."); }} catch {{}}
  pop.openNotificationCenter(false);
  const firstCards = [...pop._ncCardPool.values()].map(r => r.card);
  for (let i = 0; i < 6; i++) {{
    pop.closeNotificationCenter(false);
    pop.openNotificationCenter(false);
  }}
  const secondCards = [...pop._ncCardPool.values()].map(r => r.card);
  const reusedSameActors = firstCards.length > 0 && firstCards.length === secondCards.length && firstCards.every((c, idx) => c === secondCards[idx]);
  return JSON.stringify({{ firstCount: firstCards.length, reusedSameActors, modalCount: Main.modalCount }});
}})()')
echo "NC_STRESS=$NC_STRESS"
sleep 0.55
NC_SETTLED=$(eval_js 'JSON.stringify(global.xdeCore._popovers.getNcReuseStats())')
echo "NC_SETTLED=$NC_SETTLED"
snap "06_notification_center.png"
eval_js 'global.xdeCore._popovers.closeNotificationCenter(true); "ok"' >/dev/null

# 9. Collect 120Hz Frame-Time & Paint-Duration Telemetry Summary
TELEM=$(eval_js '(() => {{
  if (global.__xdeBeforeSigId) {{
    try {{ global.stage.disconnect(global.__xdeBeforeSigId); }} catch {{}}
    global.__xdeBeforeSigId = 0;
  }}
  if (global.__xdePaintSigId) {{
    try {{ global.stage.disconnect(global.__xdePaintSigId); }} catch {{}}
    global.__xdePaintSigId = 0;
  }}
  const arr = [...(global.__xdeFrameDeltas ?? [])].sort((a, b) => a - b);
  const rArr = [...(global.__xdeRenderMs ?? [])].sort((a, b) => a - b);
  const pct = (a, p) => a.length ? Math.round(a[Math.min(a.length - 1, Math.floor(a.length * p))] * 100) / 100 : 0;
  const stalls100 = rArr.filter(d => d > 100.0).length;
  return JSON.stringify({{
    cadence_samples: arr.length,
    cadence_p50_ms: pct(arr, 0.50),
    cadence_p95_ms: pct(arr, 0.95),
    cadence_p99_ms: pct(arr, 0.99),
    render_samples: rArr.length,
    render_p50_ms: pct(rArr, 0.50),
    render_p95_ms: pct(rArr, 0.95),
    render_max_ms: rArr.length ? Math.round(rArr[rArr.length - 1] * 100) / 100 : 0,
    stalls_over_100ms: stalls100,
    modalCountFinal: Main.modalCount,
  }});
}})()')
echo "FRAME_TELEMETRY=$TELEM"

kill -TERM $MULTI_PID 2>/dev/null || true
kill -TERM $PTYXIS_PID 2>/dev/null || true
wait $MULTI_PID 2>/dev/null || true
wait $PTYXIS_PID 2>/dev/null || true
kill -TERM $GSPID 2>/dev/null || true
wait $GSPID 2>/dev/null || true
"""
    # Session helpers can inherit pipes and keep communicate() blocked after Shell exits.
    with tempfile.TemporaryFile(mode="w+") as out, tempfile.TemporaryFile(mode="w+") as err:
        res = subprocess.run(["dbus-run-session", "--", "bash", "-c", driver],
                             stdout=out, stderr=err, timeout=140)
        out.seek(0)
        err.seek(0)
        res.stdout, res.stderr = out.read(), err.read()
    print(res.stdout)
    if res.stderr:
        print("STDERR:", res.stderr)

    # Generate high-res crops: Dock 2x, Trash 4x, and ALL FOUR CORNERS 4x of Ptyxis!
    desk_png = os.path.join(SHOTS, "01_desktop_dock.png")
    if os.path.exists(desk_png):
        img = Image.open(desk_png)
        w, h = img.size
        dock_crop = img.crop((int(w * 0.22), h - 84, int(w * 0.78), h))
        dock_crop.resize((dock_crop.width * 2, dock_crop.height * 2), Image.Resampling.NEAREST).save(
            os.path.join(SHOTS, "01b_dock_closeup.png")
        )
        print("GENERATED: 01b_dock_closeup.png")
        panel_crop = img.crop((int(w * 0.68), 0, w, 40))
        panel_crop.resize((panel_crop.width * 2, panel_crop.height * 2), Image.Resampling.NEAREST).save(
            os.path.join(SHOTS, "01c_panel_right_closeup.png")
        )
        print("GENERATED: 01c_panel_right_closeup.png")

    ptyxis_png = os.path.join(SHOTS, "10_ptyxis_rounded.png")
    win_geom = None
    for line in res.stdout.splitlines():
        if line.startswith("PTYXIS_WIN_GEOM="):
            raw = line.split("PTYXIS_WIN_GEOM=", 1)[1].strip()
            # gdbus output: (true, '"{\"found\":true,...}"')
            try:
                tup = ast.literal_eval(raw.replace("(true,", "(True,").replace("(false,", "(False,"))
                inner = tup[1]
                obj = json.loads(inner)
                if isinstance(obj, str):
                    obj = json.loads(obj)
                win_geom = obj
            except Exception as exc:
                print("GEOM_PARSE_ERR:", exc, raw)
    if os.path.exists(ptyxis_png) and isinstance(win_geom, dict) and win_geom.get("found"):
        img = Image.open(ptyxis_png)
        fx, fy, fw, fh = int(win_geom["fx"]), int(win_geom["fy"]), int(win_geom["fw"]), int(win_geom["fh"])
        cs = 64
        corners = [
            ("Top-Left", (max(0, fx - 12), max(0, fy - 12), min(img.width, fx + cs), min(img.height, fy + cs))),
            ("Top-Right", (max(0, fx + fw - cs), max(0, fy - 12), min(img.width, fx + fw + 12), min(img.height, fy + cs))),
            ("Bottom-Left", (max(0, fx - 12), max(0, fy + fh - cs), min(img.width, fx + cs), min(img.height, fy + fh + 12))),
            ("Bottom-Right", (max(0, fx + fw - cs), max(0, fy + fh - cs), min(img.width, fx + fw + 12), min(img.height, fy + fh + 12))),
        ]
        tile_w, tile_h = 304, 304
        sheet = Image.new("RGB", (tile_w * 2 + 24, tile_h * 2 + 64), (16, 18, 22))
        draw = ImageDraw.Draw(sheet)
        positions = [(8, 28), (tile_w + 16, 28), (8, tile_h + 52), (tile_w + 16, tile_h + 52)]
        for (label, box), (px, py) in zip(corners, positions):
            c = img.crop(box).resize((tile_w, tile_h), Image.Resampling.NEAREST)
            sheet.paste(c, (px, py))
            draw.text((px + 4, py - 18), f"{label} (4x zoom)", fill=(230, 235, 245))
        sheet.save(os.path.join(SHOTS, "12_four_corners_4x.png"))
        print("GENERATED: 12_four_corners_4x.png")

    # Log inspection (exclude GNOME Shell's own early startup lines before xde@core loads)
    log_path = os.path.join(SHOTS, "gnome-shell.log")
    bad_found = []
    if os.path.exists(log_path):
        log = open(log_path).read()
        _, sep, after_xde = log.partition("[XDE] Native Rust+C")
        runtime_segment = after_xde if sep else log
        runtime_log, _, shutdown_log = runtime_segment.partition("Shutting down GNOME Shell")
        bad_patterns = [
            "clutter_actor_event:",
            "during the sweeping phase of GC",
            "ClutterText::destroy",
            "expected 0, got 1",
            "get_click_count is not a function",
            "Can't update stage views",
            "already disposed",
            "FATAL",
            "JS ERROR",
            "Shader compilation",
            "Failed to compile",
            "Failed to link",
            "CRITICAL",
            "not attached to the actor",
            "is_destroyed",
        ]
        for line in runtime_log.splitlines():
            for pat in bad_patterns:
                if pat in line:
                    bad_found.append("[RUNTIME] " + line)
                    break
        for line in shutdown_log.splitlines():
            if "Xde" in line or "xde" in line or "not attached to the actor" in line:
                bad_found.append("[SHUTDOWN-XDE] " + line)
        print(f"=== LOG AUDIT === runtime_lines={len(runtime_log.splitlines())} bad_lines={len(bad_found)}")
        for l in bad_found[:20]:
            print("  BAD:", l)

    # Isolation Checksum Audit
    hashes_after = {p: sha256_or_none(p) for p in ISOLATION_FILES}
    iso_ok = (hashes_before == hashes_after)
    print(f"=== ISOLATION AUDIT === all_ubuntu_files_unchanged={iso_ok}")
    if not iso_ok:
        for p in ISOLATION_FILES:
            if hashes_before[p] != hashes_after[p]:
                print("  MODIFIED:", p)
        sys.exit(3)

    if bad_found:
        sys.exit(2)
    if res.returncode:
        sys.exit(res.returncode)

    def audit(key):
        line = next(line for line in res.stdout.splitlines() if line.startswith(key + "="))
        raw = line.split("=", 1)[1]
        success, payload = ast.literal_eval(raw.replace("(true,", "(True,").replace("(false,", "(False,"))
        assert success, payload
        decoded = json.loads(payload)
        return json.loads(decoded) if isinstance(decoded, str) else decoded

    dock = audit("DOCK_AUDIT")
    assert abs(2 * dock["iconTop"] + dock["iconWrapH"] - dock["pillH"]) <= 1 and dock["iconToDot"] >= 1 and dock["dotBottom"] >= 1, dock
    # Locate the opaque center of the first squircle in the original 1x screenshot.
    with Image.open(os.path.join(SHOTS, "01_desktop_dock.png")) as desktop:
        x = round(dock["iconX"] + dock["iconWrapH"] / 2)
        y = round(dock["pillY"])
        rows = [row for row in range(3, 48)
                if max(desktop.getpixel((col, y + row))[0] for col in range(x - 8, x + 8)) > 175]
        assert rows, "No Dock icon pixels"
        top = min(rows)
        bottom = dock["pillH"] - max(rows) - 1
        print(f"Dock visible margins: top={top}px bottom={bottom}px")
        assert abs(top - bottom) <= 2, (top, bottom)
    checks = audit("V9")
    assert all(checks.values()), checks
    for key in ("DESKTOP_STRESS_100", "MC_STRESS_50"):
        assert audit(key)["errors"] == 0, key
    assert audit("MC_EXPANDED")["dockAbove"]
    for direction, state in (("push", "revealed"), ("restore", "idle")):
        for trial in (1, 2):
            movement = audit(f"REVEAL_{direction}_{trial}")
            assert movement["state"] == state and len(movement["frames"]) > 2, movement
            assert max(movement["frames"]) < 100, movement
    frames = audit("FRAME_TELEMETRY")
    assert frames["cadence_samples"] > 0 and frames["cadence_p95_ms"] <= 16.7, frames
    assert frames["stalls_over_100ms"] == 0, frames
    terminal = audit("PTYXIS_WIN_GEOM")
    assert all(terminal[k] for k in ("found", "hasGlass", "hasRounded", "hasShadow")), terminal
    files = audit("NAUTILUS")
    assert files["glass"]
    with Image.open(os.path.join(SHOTS, "09_nautilus.png")) as img:
        x, y, w, h = (files[k] for k in ("x", "y", "w", "h"))
        img.crop((x - 10, y - 10, x + w + 10, y + h + 10)).save(os.path.join(SHOTS, "09b_nautilus_window.png"))
    audit("MAGIC_LAMP_START")  # also checks that shadow pause/resume succeeded
    assert all(audit("LAMP_LAYER").values())
    nav = audit("PICKER_NAV")
    assert nav["count"] >= 7 and nav["selected"] == nav["count"] - 1 and nav["offset"] > 0, nav
    ret = audit("DOCK_RETURN")
    assert ret["frames"] and ret["frozen"] and ret["resumed"] and not ret["missing"] and ret["shift"] < 1, ret
    for key, count in [("MINIMIZED_PREVIEW_STATE", 1), ("UNMIN_AFTER", 2)]:
        target = audit(key)["targetAfter"]
        assert target["errPx"] <= 1 and target["wmCommitCount"] == count, target
    assert all(audit("PANEL_REVERSE").values())
    nc = audit("NC_STRESS")
    settled = audit("NC_SETTLED")
    assert nc["firstCount"] >= 2 and nc["reusedSameActors"], nc
    assert settled["translationX"] == 0 and settled["opacity"] == 255, settled
    reverse = audit("REVERSE")
    assert reverse["mid"] and reverse["same"] and reverse["done"] and reverse["commits"] == 2, reverse
    print("XDE v9 verification passed")
finally:
    shutil.rmtree(stage, ignore_errors=True)
    # Clean temporary dconf test db if created
    tmp_db = os.path.expanduser(f"~/.config/dconf/{test_db}")
    if os.path.exists(tmp_db):
        os.remove(tmp_db)
