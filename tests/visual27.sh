#!/usr/bin/env bash
# XDE visual screenshot matrix: boots an isolated headless GNOME Shell with
# the XDE extension (staged profile/runtime, memory gsettings) and captures
# one PNG per scene into ${XDE_SHOTS:-build/verification-27}.
#
# Scenes cover the round 1-4 surfaces: menus (App/File/Edit/View/Window/
# Help), launcher, Control Center (+ Edit drawer with Liquid Glass and
# Softness sliders), Notification Center (+ widgets), Spotlight, Dock
# Downloads Stack fan/grid, a real app window, the green-light long-press
# panel (normal + Option variant), a Qt sample window with the qtct colour
# scheme applied, the segmented OSD, the opaque/reduce-transparency profile
# and (last, best-effort) the lock screen.
#
# A failing or skipped scene never aborts the matrix: every scene is
# recorded as PASS/FAIL/SKIP, a summary is printed and written to
# $out/manifest.tsv, and the exit code is non-zero only if a scene FAILed
# or the shell log contains JS errors. SKIP means the scene's precondition
# is absent on this machine (no Qt sample binary, no app window, OSD/lock
# not reachable from Eval, ...), not that the surface is broken.
#
# Env knobs:
#   XDE_SHOTS        output directory (default build/verification-27)
#   XDE_SHOT_DELAY   settle delay before each shot, seconds (default 0.65)
#   XDE_ONLY         comma-separated scene names to run (default: all)
#   XDE_MATRIX=1     additionally run the per-background matrix
#   XDE_BACKGROUNDS  backgrounds for matrix mode
#                    (default "black white blue dark light")
#
# Companion checklist with per-shot macOS 27 checkpoints and expected
# geometry/colour values: docs/visual-baseline.md.
# NOTE: written on Ubuntu 24.04 without GNOME 50; not yet run on the
# target machine. Scene entry points use extension internals via
# org.gnome.Shell.Eval (unsafe-mode, isolated session only).
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ ${1:-} != --private ]]; then
    stage=$(mktemp -d)
    trap 'rm -rf "$stage"' EXIT
    export XDG_RUNTIME_DIR="$stage" XDG_CONFIG_HOME="$stage/config" XDG_DATA_HOME="$stage/data" XDG_CACHE_HOME="$stage/cache"
    export DCONF_PROFILE="$stage/profile" GSETTINGS_BACKEND=memory
    export XDE_STAGE="$stage"
    mkdir -p "$XDG_CONFIG_HOME" "$stage/Desktop" "$stage/Downloads" "$stage/home" "$XDG_DATA_HOME"
    echo "user-db:$(basename "$stage")" > "$DCONF_PROFILE"
    # Downloads must point inside the stage or the Dock Stack would read
    # (and screenshot) the developer's real ~/Downloads.
    {
        echo "XDG_DESKTOP_DIR=\"$stage/Desktop\""
        echo "XDG_DOWNLOAD_DIR=\"$stage/Downloads\""
    } > "$XDG_CONFIG_HOME/user-dirs.dirs"
    touch "$stage/Desktop/Example.txt"
    # Seed the Downloads Stack: 6 files => Automatic view resolves to fan
    # (<=10); the grid scene forces dock-stack-view=grid instead of
    # reseeding. Varied extensions/dates exercise icons and date sorting.
    i=0
    for f in Report.pdf Photo.png Archive.zip Song.mp3 Movie.mp4 Notes.txt; do
        i=$((i + 1))
        printf 'xde visual fixture %s\n' "$f" > "$stage/Downloads/$f"
        touch -d "2026-12-2$i 12:00" "$stage/Downloads/$f" 2>/dev/null || true
    done
    # Stage the qtct colour scheme the way xde-appearance-apply would lay
    # it out in a real session ($XDG_RUNTIME_DIR/xde/qt-config), so the Qt
    # sample scene can launch qt6ct/qt5ct against it via XDG_CONFIG_DIRS.
    qtconf="$stage/qt-config"
    mkdir -p "$qtconf/qt6ct" "$qtconf/qt5ct" "$qtconf/colors"
    cp themes/qt/xde-dark.conf "$qtconf/colors/xde-current.conf"
    for major in 5 6; do
        weight=50; [[ $major == 6 ]] && weight=400
        cat > "$qtconf/qt${major}ct/qt${major}ct.conf" <<EOF
[Appearance]
color_scheme_path=$qtconf/colors/xde-current.conf
custom_palette=true
icon_theme=Yaru
standard_dialogs=default
style=Fusion

[Fonts]
fixed="Monospace,10,-1,5,$weight,0,0,0,0,0"
general="Inter,10,-1,5,$weight,0,0,0,0,0"

[Interface]
buttonbox_layout=1
menus_have_icons=false
toolbutton_style=4
EOF
    done
    cache="$XDG_CACHE_HOME/xde/app-icons"
    target/release/xde-icons --sources icons --dir "$cache"
    dbus-run-session -- bash tests/visual27.sh --private
    exit
fi
out="${XDE_SHOTS:-$PWD/build/verification-27}"
stage="${XDE_STAGE:-$XDG_RUNTIME_DIR}"
ext="$XDG_RUNTIME_DIR/gnome-shell/extensions/xde@core"
mkdir -p "$ext" "$out" "$XDG_RUNTIME_DIR/gnome-shell/modes"
cp -r shell/dist/extension.js shell/metadata.json themes/shell/{stylesheet.css,*.svg} shell/schemas assets "$ext/"
cp session/xde.json "$XDG_RUNTIME_DIR/gnome-shell/modes/"
export XDG_DATA_DIRS="$XDG_RUNTIME_DIR:/usr/local/share:/usr/share"
export GI_TYPELIB_PATH="$PWD/build:/usr/lib/x86_64-linux-gnu/mutter-18:/usr/lib/x86_64-linux-gnu/girepository-1.0"
export LD_LIBRARY_PATH="$PWD/build:/usr/lib/x86_64-linux-gnu/mutter-18"
export XDG_SESSION_TYPE=wayland GNOME_SHELL_SESSION_MODE=xde
unset DISPLAY WAYLAND_DISPLAY
vmon="${XDE_VIRTUAL_MONITOR:-1440x900@120}"
vscale="${XDE_VIRTUAL_SCALE:-1.0}"
gnome-shell --headless --wayland --no-x11 --virtual-monitor "$vmon" --mode=xde --unsafe-mode >"$out/shell.log" 2>&1 &
pid=$!
app_pids=()
cleanup() {
    for p in "${app_pids[@]:-}"; do [[ -n $p ]] && kill "$p" 2>/dev/null || true; done
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
}
trap cleanup EXIT
probe() {
    gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell --method org.gnome.Shell.Eval "$1"
}
ready=0
for i in {1..80}; do
    if ! kill -0 "$pid" 2>/dev/null; then
        echo "gnome-shell exited during startup; see $out/shell.log" >&2
        tail -n 40 "$out/shell.log" >&2 || true
        exit 1
    fi
    if probe 'Boolean(global.xdeCore?._dock)' 2>/dev/null | grep -q "'true'"; then ready=1; break; fi
    sleep .25
done
if [[ $ready != 1 ]]; then
    echo "XDE dock did not appear within 20s; see $out/shell.log" >&2
    tail -n 40 "$out/shell.log" >&2 || true
    exit 1
fi
if [[ "$vscale" != "1.0" && "$vscale" != "1" ]]; then
    python3 - "$vscale" <<'PY' || echo "Warning: failed to set virtual scale $vscale" >&2
import subprocess, sys, re
target_scale = float(sys.argv[1])
st = subprocess.check_output([
    "gdbus", "call", "--session",
    "--dest", "org.gnome.Mutter.DisplayConfig",
    "--object-path", "/org/gnome/Mutter/DisplayConfig",
    "--method", "org.gnome.Mutter.DisplayConfig.GetCurrentState",
], text=True)
m_ser = re.search(r'\(uint32 (\d+),', st)
m_conn = re.search(r"\(\('([^']+)',", st)
m_mode = re.search(r"\('(\d+x\d+@[\d.]+)',", st)
if m_ser and m_conn and m_mode:
    ser, conn, mode = int(m_ser.group(1)), m_conn.group(1), m_mode.group(1)
    arg = f"[(0, 0, {target_scale}, uint32 0, true, [('{conn}', '{mode}', @a{{sv}} {{}})])]"
    subprocess.check_call([
        "gdbus", "call", "--session",
        "--dest", "org.gnome.Mutter.DisplayConfig",
        "--object-path", "/org/gnome/Mutter/DisplayConfig",
        "--method", "org.gnome.Mutter.DisplayConfig.ApplyMonitorsConfig",
        str(ser), "1", arg, "@a{sv} {}",
    ], stdout=subprocess.DEVNULL)
PY
    sleep 0.5
fi

# --- scene framework -------------------------------------------------------
# run '<js>' evaluates JS with `c` bound to global.xdeCore. The snippet may
# `return "SKIP:<reason>"` to skip the scene; throwing fails it.
# Return codes: 0 pass, 2 skip, 1 fail. Nothing here exits the script.
run() {
    local result
    result=$(probe "(()=>{const c=global.xdeCore; const r=(()=>{ $1 })(); return r===undefined?true:r})()" 2>&1) || {
        echo "  Eval call failed: $result"
        return 1
    }
    case $result in
        "(true, 'true')") return 0 ;;
        *"'SKIP:"*)
            echo "  ${result#*\'}" | sed "s/'.*//"
            return 2
            ;;
        *)
            echo "  Eval result: $result"
            return 1
            ;;
    esac
}
# wait_js '<boolean js expr>' [seconds]: poll until true.
wait_js() {
    local expr=$1 limit=${2:-10} waited=0
    while (( waited < limit * 4 )); do
        if probe "Boolean($expr)" 2>/dev/null | grep -q "'true'"; then return 0; fi
        sleep .25
        waited=$((waited + 1))
    done
    return 1
}
shot() {
    local name=$1 delay=${2:-${XDE_SHOT_DELAY:-0.65}}
    sleep "$delay"
    rm -f "$out/$name.png"
    gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell/Screenshot \
        --method org.gnome.Shell.Screenshot.Screenshot false false "$out/$name.png" >/dev/null 2>&1 || return 1
    test -s "$out/$name.png"
}
declare -a result_names=() result_status=()
scene() {
    local name=$1 fn=$2 rc=0
    shift 2
    if [[ -n ${XDE_ONLY:-} && ",$XDE_ONLY," != *",$name,"* ]]; then
        echo "SKIP $name (not in XDE_ONLY)"
        result_names+=("$name"); result_status+=("SKIP")
        return 0
    fi
    echo "== $name"
    "$fn" "$@" || rc=$?
    case $rc in
        0) echo "PASS $name"; result_status+=("PASS") ;;
        2) echo "SKIP $name"; result_status+=("SKIP") ;;
        *) echo "FAIL $name (rc=$rc)"; result_status+=("FAIL") ;;
    esac
    result_names+=("$name")
    return 0
}
# launch_app <logname> <env assignments...> -- <cmd...>
launch_app() {
    local logname=$1; shift
    local -a envs=()
    while [[ $1 != -- ]]; do envs+=("$1"); shift; done
    shift
    env HOME="$stage/home" WAYLAND_DISPLAY=wayland-0 "${envs[@]}" "$@" \
        >"$out/$logname.log" 2>&1 &
    app_pids+=($!)
    echo $!
}
window_count_js='(global.display.list_all_windows?global.display.list_all_windows().length:global.display.get_tab_list(0,null).length)'

# --- scenes ----------------------------------------------------------------
sc_desktop() {
    run 'if(!c._dock) throw Error("no XDE")' || return 1
    sleep 1
    shot desktop || return 1
    run 'c._desktop._selectTile("Example.txt")' || return 1
    shot desktop-selected || return 1
    run 'c._desktop._selectTile(null)'
}
# Menu buttons: 0 Apple, 1 App, 2 File, 3 Edit, 4 View, 5 Window, 6 Help
# (topBar.ts _createdButtons push order). $1=index $2=expected label $3=shot
menu_scene() {
    local idx=$1 label=$2 name=$3 rc=0
    run "const b=c._topBar._createdButtons[$idx]; if(!b) throw Error('no menu button $idx');
         const t=b.get_first_child?.()?.text; if(t && t!=='$label') throw Error('menu $idx label is '+t+', expected $label');
         b.menu.toggle(); if(!b.menu.isOpen || b.menu.isEmpty()) throw Error('menu did not open')" || return 1
    shot "$name" || rc=1
    run "c._topBar._createdButtons[$idx].menu.close()" || true
    return $rc
}
sc_menu_logo()   { menu_scene 0 "" menu-logo; }
sc_menu_app()    { menu_scene 1 Desktop menu-app; }
sc_menu_window() { menu_scene 5 Window menu-window; }
sc_menu()        { menu_scene 2 File menu; }
sc_menu_edit()   { menu_scene 3 Edit menu-edit; }
sc_menu_view()   { menu_scene 4 View menu-view; }
sc_menu_help()   { menu_scene 6 Help menu-help; }
sc_apps() {
    run 'c._launcher.open()' || return 1
    local rc=0
    shot apps || rc=1
    run 'const ids=c._launcher._navItems.map(x=>x.app.get_id());
         if(!ids.length||new Set(ids).size!==ids.length) throw Error("duplicate apps");
         const l=c._launcher;
         l.close(true); l.open()' || rc=1
    sleep .35
    run 'const l=c._launcher;
         if(!l._overlay.visible || l._overlay.opacity!==255 || l._card.scale_x!==1 ||
            l._scroll.get_effect("apps-focus")) throw Error("Apps failed to settle");
         l.close(true)' || rc=1
    sleep .3
    run 'const l=c._launcher;
         if(l._overlay.visible || l._scroll.get_effect("apps-focus"))
             throw Error("Apps failed to dismiss")' || rc=1
    return $rc
}
sc_control() {
    run 'c._controlCenter.open()' || return 1
    local rc=0
    shot control || rc=1
    run 'const cc=c._controlCenter;
         const [top,mid,lower,display,sound]=cc._content.get_children().filter(a=>a.visible && a!==cc._privacyPill);
         const [left,media]=top.get_children();
         const rect=(a,w,h)=>{if(a.width!==w||a.height!==h) throw Error("grid "+a.width+"x"+a.height)};
         rect(media,140,140); rect(left,140,140);
         for(const a of left.get_children()) rect(a,140,64);
         for(const row of [mid,lower]) for(const a of row.get_children())
             rect(a,
                  a.has_style_class_name("xde-cc-circle-btn")?64:140,64);
         rect(display,292,64); rect(sound,292,64);
         cc.close()' || rc=1
    sleep .07
    run 'c._controlCenter.open()' || rc=1
    sleep .35
    run 'const cc=c._controlCenter;
         if(cc._content.opacity!==255 || cc._content.get_effect("xde-particle-fade"))
             throw Error("control transition not settled");
         cc.close()' || rc=1
    sleep .3
    run 'if(c._controlCenter._overlay.visible) throw Error("control overlay stuck")' || rc=1
    return $rc
}
sc_particles() {
    local rc=0
    run 'c._controlCenter.open(true); c._controlCenter._reveal(0.58)' || return 1
    shot control-grain || rc=1
    run 'const cc=c._controlCenter;
         if(!cc._content.get_effect("xde-particle-fade")) throw Error("control mask missing");
         cc.close(true); c._launcher.open()' || return 1
    sleep .4
    run 'const l=c._launcher; l._overlay.opacity=148; l._reveal(0.58);
         if(!l._scroll.get_effect("xde-particle-fade")) throw Error("apps mask missing")' || return 1
    shot particles || rc=1
    run 'c._launcher.close(false)' || rc=1
    return $rc
}
sc_control_edit() {
    # Edit drawer holds the Liquid Glass tint slider and the Softness
    # slider; open it programmatically and assert both labels render.
    run 'const cc=c._controlCenter;
         if(!cc._editPanel) return "SKIP:control center edit drawer fields not found";
         cc.open(true); cc._editOpen=true; cc._editPanel.visible=true; cc._syncEditPills?.();
         const texts=[]; const walk=a=>{ if(!a) return; if(a.text) texts.push(a.text);
             (a.get_children?.()??[]).forEach(walk); };
         walk(cc._root);
         if(!texts.some(t=>t.includes("Liquid Glass"))) throw Error("no Liquid Glass slider label");
         if(!texts.some(t=>t.includes("Softness"))) throw Error("no Softness slider label")' || return $?
    local rc=0
    shot control-edit || rc=1
    run 'c._controlCenter.close(true)' || true
    return $rc
}
sc_notifications() {
    run 'c._popovers.openNotificationCenter(true)' || return 1
    local rc=0
    shot notifications || rc=1
    run 'c._popovers._showWeek(1); c._popovers._showWeek(0);
         c._popovers.closeNotificationCenter(true)' || true
    return $rc
}
sc_notifications_widgets() {
    run 'c._popovers.openNotificationCenter(true);
         c._popovers._ncRoot.get_last_child().get_first_child().emit("clicked",1);
         let cards=0; const walk=a=>{ if(!a) return;
             if(a.has_style_class_name?.("xde-widget-card")) cards++;
             (a.get_children?.()??[]).forEach(walk); };
         walk(c._popovers._ncRoot);
         if(cards<3) throw Error("expected >=3 widget cards, found "+cards)' || return 1
    local rc=0
    shot notifications-widgets || rc=1
    run 'c._popovers._ncRoot.get_last_child().get_first_child().emit("clicked",1)' || rc=1
    run 'c._popovers.closeNotificationCenter(true)' || true
    return $rc
}
sc_notifications_live() {
    run 'Main.notify("Calendar","Design review in 15 minutes");
         Main.notify("Files","Export complete")' || return 1
    sleep .4
    run 'c._popovers.openNotificationCenter(true)' || return 1
    local rc=0
    shot notifications-live || rc=1
    run 'c._popovers.closeNotificationCenter(true)' || rc=1
    return $rc
}
sc_input_sources() {
    # GNOME hides the indicator for a single source. Use the private
    # shell's in-memory settings backend, never the login session.
    run 'const {Gio,GLib}=imports.gi;
         if(GLib.getenv("GSETTINGS_BACKEND")!=="memory") return "SKIP:isolated settings required";
         const s=new Gio.Settings({schema_id:"org.gnome.desktop.input-sources"});
         s.set_value("sources",new GLib.Variant("a(ss)",[["xkb","us"],["xkb","fr"]]))' || return $?
    wait_js 'Main.panel.statusArea.keyboard?.visible' 5 || return 1
    run 'const kb=Main.panel.statusArea.keyboard;
         kb.menu.open();
         if(!Object.values(kb._menuItems).some(i=>i._ornamentIcon.icon_name==="ornament-check-symbolic"))
             throw Error("missing source checkmark")' || return 1
    local rc=0
    shot input-sources || rc=1
    run 'Main.panel.statusArea.keyboard.menu.close()' || rc=1
    return $rc
}
sc_ime() {
    run 'const p=c._systemParity._candidatePopupRef;
         if(!p) return "SKIP:IBus unavailable";
         const a=p._candidateArea;
         a.setOrientation(0);
         a.setCandidates([],["你好","拟好","你号","霓虹","你好啊"],0,true);
         a.updateButtons(false,0,1); a.show();
         p._setDummyCursorGeometry(530,390,2,22); p._updateVisibility()' || return $?
    local rc=0
    shot ime || rc=1
    run 'const p=c._systemParity._candidatePopupRef;
         const a=p._candidateArea;
         if(!p.mapped || !a.mapped) throw Error("candidate bar hidden");
         a.setCandidates([],["你好","拟好","你号"],1,true);
         p._setDummyCursorGeometry(1420,865,2,22); p._updateVisibility()' || rc=1
    shot ime-edge || rc=1
    run 'const p=c._systemParity._candidatePopupRef;
         const [x,y]=p.get_transformed_position();
         p._candidateArea.hide(); p._updateVisibility();
         if(x<0 || y<0 || x+p.width>1441 || y+p.height>901) throw Error("candidate overflow")' || rc=1
    return $rc
}
sc_search() {
    run 'c._spotlight.open()' || return 1
    local rc=0
    shot search || rc=1
    run 'c._spotlight.close()' || true
    return $rc
}
stack_scene() {
    local view=$1 name=$2 rc=0
    run "c._config.rawSettings.set_string('dock-stack-view','$view');
         if(!c._dock._entries.get('__stack__')) return 'SKIP:no Downloads stack entry in Dock';
         if(!c._dock._stackFiles?.length) return 'SKIP:Downloads stack files not loaded (seeded dir empty?)';
         c._dock._closeStack(true); c._dock._openStack();
         if(!c._dock._stackOpen) throw Error('stack did not open')" || return $?
    shot "$name" || rc=1
    run "c._dock._closeStack(true);
         c._config.rawSettings.set_string('dock-stack-view','automatic')" || true
    return $rc
}
sc_stack_fan()  { stack_scene automatic dock-stack-fan; }
sc_stack_grid() { stack_scene grid dock-stack-grid; }
sc_window_app() {
    local bin=""
    for b in gnome-text-editor gedit nautilus; do
        command -v "$b" >/dev/null 2>&1 && { bin=$b; break; }
    done
    if [[ -z $bin ]]; then
        echo "  SKIP:no sample app (gnome-text-editor/gedit/nautilus) on PATH"
        return 2
    fi
    if [[ ${XDE_LAMP_FIXTURE:-0} == 1 ]]; then
        mkdir -p "$XDG_CONFIG_HOME/gtk-4.0"
        echo '* { background-image: none; background-color: transparent; }' > "$XDG_CONFIG_HOME/gtk-4.0/gtk.css"
    fi
    if [[ ${XDE_GTK_FIXTURE:-0} == 1 ]]; then
        mkdir -p "$XDG_CONFIG_HOME/gtk-4.0"
        cp "themes/gtk/gtk4-${XDE_GTK_VARIANT:-macos27}.css" "$XDG_CONFIG_HOME/gtk-4.0/gtk.css"
    fi
    launch_app window-app -- "$bin" >/dev/null
    if ! wait_js "global.get_window_actors().some(a=>a.mapped && a.width>100 && a.meta_window?.get_window_type()===0)" 15; then
        echo "  $bin produced no window; see $out/window-app.log"
        return 1
    fi
    # Known geometry so the baseline checklist can measure corner radius
    # and traffic lights against fixed coordinates.
    run 'const wins=global.display.list_all_windows?global.display.list_all_windows()
             :global.display.get_tab_list(0,null);
         const w=wins.find(x=>x.get_window_type?.()===0)??wins[0];
         if(!w) return "SKIP:no normal window to photograph";
         try{w.move_resize_frame(false,240,140,960,620)}catch(e){}
         w.activate(global.get_current_time())' || return $?
    shot window-app || return 1
    if [[ ${XDE_GTK_FIXTURE:-0} == 1 && $bin == nautilus ]]; then
        # A Wayland client can still negotiate a different initial frame.
        local origin
        origin=$(probe '(()=>{const r=global.display.focus_window.get_frame_rect();return r.x+","+r.y})()') || return 1
        # Compare the top of the
        # sidebar with the fill below its old 4px gap, away from controls.
        python3 - "$out/window-app.png" "$origin" <<'PYEDGE' || return 1
from PIL import Image
import re, sys
x,y=map(int,re.search(r"(-?\d+),(-?\d+)",sys.argv[2]).groups())
im = Image.open(sys.argv[1]).convert("RGB").crop((x-10,y-10,x+100,y+50))
def delta(a,b):
    return max(abs(x-y) for x,y in zip(im.getpixel(a),im.getpixel(b)))
assert delta((70,5),(70,17)) > 15, "missing toolbar"
assert delta((70,12),(70,17)) <= 4, "inset stripe above sidebar"
assert delta((10,10),(8,8)) <= 10, "square corner"
PYEDGE
    fi
    return 0
}
sc_lamp() {
    run 'const w=global.display.focus_window;
         if(!w) return "SKIP:needs window-app";
         global._lampWindow=w; w.minimize()' || return $?
    local rc=0
    run 'const p=c._windowPolish, warp=[...p._activeLamps.values()][0];
         if(!warp?.glassEffect?.set_lamp_projection) return "missing live projection";
         warp.timeline.pause(); p._applyLampProgress(warp,0.48)' || rc=1
    if [[ ${XDE_LAMP_FIXTURE:-0} == 1 ]]; then
        run 'global._lampBar=new imports.gi.St.Widget({x:650,y:0,width:130,height:900,style:"background-color:#ff8800;"});
             global.window_group.add_child(global._lampBar); const p=c._windowPolish; p._applyLampProgress([...p._activeLamps.values()][0],.481)' || rc=1
    fi
    if [[ $rc == 0 ]]; then shot lamp || rc=1; fi
    if [[ ${XDE_LAMP_FIXTURE:-0} == 1 ]]; then
        run 'global._lampBar.x=760; global._lampBar.style="background-color:#40ef60;"; const p=c._windowPolish; p._applyLampProgress([...p._activeLamps.values()][0],.482)' || rc=1
        shot lamp-change || rc=1
        # A stage-aligned vertical stripe must stay straight inside the
        # narrowing window and follow both position and colour changes.
        python3 - "$out" <<'PYLAMP' || rc=1
from pathlib import Path
from PIL import Image
import sys
for name, left, channel in [('lamp', 650, 0), ('lamp-change', 760, 1)]:
    img = Image.open(Path(sys.argv[1]) / (name + '.png')).convert('RGB')
    for y in (240, 420, 470):
        for dx in (-30, 30, 90, 160):
            rgb = img.getpixel((left + dx, y))
            assert (rgb[channel] > rgb[2] + 60) == (0 < dx < 130), (name, dx, y, rgb)
PYLAMP
        run 'global._lampBar.destroy(); delete global._lampBar' || rc=1
    fi
    run 'const warp=[...c._windowPolish._activeLamps.values()][0];
         warp?.timeline.start()' || rc=1
    sleep .8
    run 'global._lampWindow.unminimize(); delete global._lampWindow' || rc=1
    wait_js 'global.xdeCore._windowPolish._activeLamps.size===0' 4 || rc=1
    return $rc
}
green_panel_scene() {
    local option=$1 name=$2 rc=0
    run "const wins=global.display.list_all_windows?global.display.list_all_windows()
             :global.display.get_tab_list(0,null);
         const w=global.display.focus_window??wins[0];
         if(!w) return 'SKIP:no app window for green-light panel (window-app scene prerequisite)';
         c._windowTiling.openGreenPanel(w,$option);
         if(!c._windowTiling._panel.isOpen) throw Error('green panel did not open')" || return $?
    shot "$name" || rc=1
    run 'c._windowTiling._panel.close(true)' || true
    return $rc
}
sc_green_panel()        { green_panel_scene false green-panel; }
sc_green_panel_option() { green_panel_scene true green-panel-option; }
sc_qt_sample() {
    local bin="" major=""
    if command -v qt6ct >/dev/null 2>&1; then bin=qt6ct; major=6;
    elif command -v qt5ct >/dev/null 2>&1; then bin=qt5ct; major=5; fi
    if [[ -z $bin ]]; then
        echo "  SKIP:qt6ct/qt5ct not installed; Qt palette sample unavailable"
        return 2
    fi
    local before
    before=$(probe "global.display.list_all_windows?global.display.list_all_windows().length:global.display.get_tab_list(0,null).length" 2>/dev/null | grep -oE '[0-9]+' | tail -1)
    launch_app qt-sample "QT_QPA_PLATFORMTHEME=qt${major}ct" \
        "XDG_CONFIG_DIRS=$stage/qt-config:/etc/xdg" -- "$bin" >/dev/null
    if ! wait_js "$window_count_js>${before:-0}" 15; then
        echo "  $bin produced no window; see $out/qt-sample.log"
        return 1
    fi
    run 'const wins=global.display.list_all_windows?global.display.list_all_windows()
             :global.display.get_tab_list(0,null);
         const w=wins[wins.length-1];
         try{w.move_resize_frame(false,340,120,760,660)}catch(e){}
         w.activate(global.get_current_time())' || true
    shot qt-sample
}
sc_osd() {
    # Segmented OSD (16 cells). Reserved scene: if the OSD manager is not
    # reachable from Eval on this build, record SKIP instead of failing.
    run 'let Main,Gio;
         try{ Main=imports.ui.main; Gio=imports.gi.Gio; }
         catch(e){ return "SKIP:imports.ui.main unavailable in Eval"; }
         if(!Main.osdWindowManager?.show) return "SKIP:no osdWindowManager.show";
         Main.osdWindowManager.show(0,
             Gio.Icon.new_for_string("audio-volume-high-symbolic"), "", 0.5, 1)' || return $?
    # OSD auto-hides; shoot fast, then let it expire before the next scene.
    local rc=0
    shot osd-segments 0.2 || rc=1
    sleep 2
    return $rc
}
sc_opaque() {
    run 'c._config.rawSettings.set_boolean("reduce-motion",true);
         c._config.rawSettings.set_boolean("reduce-transparency",true);
         c._config.rawSettings.set_string("visual-profile","compact");
         c._launcher.open()' || return 1
    local rc=0
    shot opaque || rc=1
    run 'if(c._config.current.glassClarityMode!==3||!c._config.current.compact
            ||!c._config.current.reduceMotion) throw Error("settings");
         c._launcher.close(false);
         c._config.rawSettings.set_string("visual-profile","standard");
         c._config.rawSettings.set_boolean("reduce-transparency",false);
         c._config.rawSettings.set_boolean("reduce-motion",false)' || rc=1
    return $rc
}
sc_lock() {
    # Best-effort and LAST: locking the isolated headless shell is safe,
    # but Eval/screenshot may be refused while locked. That is a SKIP
    # (verify manually per docs/visual-baseline.md), not a FAIL.
    run 'let Main;
         try{ Main=imports.ui.main; }
         catch(e){ return "SKIP:imports.ui.main unavailable in Eval"; }
         if(!Main.screenShield?.lock) return "SKIP:no screenShield.lock";
         Main.screenShield.lock(true)' || return $?
    sleep 1.5
    local rc=0
    if shot lock-screen 0.1; then
        rc=0
    else
        echo "  SKIP:screenshot unavailable while locked; lock engaged but not capturable headless"
        rc=2
    fi
    # Unlock so the shell can exit cleanly; ignore refusal (trap kills it).
    probe 'imports.ui.main.screenShield.deactivate(false)' >/dev/null 2>&1 || true
    sleep 0.5
    return $rc
}

scene desktop sc_desktop
scene menu-logo sc_menu_logo
scene menu-app sc_menu_app
scene menu-window sc_menu_window
scene menu sc_menu
scene menu-edit sc_menu_edit
scene menu-view sc_menu_view
scene menu-help sc_menu_help
scene apps sc_apps
scene control sc_control
scene control-edit sc_control_edit
scene particles sc_particles
scene notifications sc_notifications
scene notifications-widgets sc_notifications_widgets
scene notifications-live sc_notifications_live
scene input-sources sc_input_sources
scene ime sc_ime
scene search sc_search
scene dock-stack-fan sc_stack_fan
scene dock-stack-grid sc_stack_grid
scene window-app sc_window_app
scene lamp sc_lamp
scene green-panel sc_green_panel
scene green-panel-option sc_green_panel_option
scene qt-sample sc_qt_sample
scene osd-segments sc_osd
scene opaque sc_opaque

if [[ ${XDE_MATRIX:-0} == 1 ]]; then
    matrix_bg() {
        local bg=$1 uri='' options=none color='#202024' rc=0
        case $bg in
            black) color='#000000';;
            white) color='#ffffff';;
            blue) color='#0056b7';;
            *) options=zoom; uri="file://$PWD/wallpaper/xde-$bg.png";;
        esac
        try() { "$@" || rc=1; }
        try run "const b=c._luma._bgSettings; b.set_string('picture-options','$options');
                 b.set_string('picture-uri','$uri'); b.set_string('picture-uri-dark','$uri');
                 b.set_string('primary-color','$color'); b.set_string('color-shading-type','solid')"
        try shot "$bg-desktop"
        for menu in 0 1 2 3 4 5 6; do
            try run "c._topBar._createdButtons[$menu].menu.open()"
            try shot "$bg-menu-$menu"
            try run "c._topBar._createdButtons[$menu].menu.close()"
        done
        try run 'c._launcher.open()'
        try shot "$bg-apps"
        try run 'c._launcher._moveSelection(2)'
        try shot "$bg-selected"
        try run 'c._launcher._viewMode="list"; c._launcher._populateContent()'
        try shot "$bg-list"
        try run 'c._launcher._query="no-such-xde-program"; c._launcher._populateContent()'
        try shot "$bg-empty"
        try run 'c._launcher._query=""; c._launcher._viewMode="grid";
                 c._launcher.close(false); c._controlCenter.open(true)'
        try shot "$bg-control"
        try run 'c._controlCenter.close(true); c._popovers.openNotificationCenter(true)'
        try shot "$bg-week"
        try run 'c._popovers._showWeek(1)'
        try shot "$bg-next"
        try run 'c._popovers.closeNotificationCenter(true); c._spotlight.open()'
        try shot "$bg-search"
        for mode in apps actions; do
            try run "c._spotlight._setMode('$mode')"
            try shot "$bg-search-$mode"
        done
        try run 'c._spotlight.close();
                 c._config.rawSettings.set_boolean("reduce-transparency",true);
                 c._controlCenter.open(true)'
        try shot "$bg-solid"
        try run 'c._controlCenter.close(true);
                 c._config.rawSettings.set_boolean("reduce-transparency",false)'
        return $rc
    }
    for bg in ${XDE_BACKGROUNDS:-black white blue dark light}; do
        scene "matrix-$bg" matrix_bg "$bg"
    done
fi

scene lock-screen sc_lock

# --- summary ---------------------------------------------------------------
pass=0; fail=0; skip=0
manifest="$out/manifest.tsv"
: > "$manifest"
echo
echo "=== visual27 summary ($out) ==="
for i in "${!result_names[@]}"; do
    name=${result_names[$i]}; status=${result_status[$i]}
    file="-"; [[ -s $out/$name.png ]] && file="$name.png"
    [[ $name == matrix-* ]] && file="${name#matrix-}-*.png"
    printf '%-28s %-4s %s\n' "$name" "$status" "$file"
    printf '%s\t%s\t%s\n' "$name" "$status" "$file" >> "$manifest"
    case $status in
        PASS) pass=$((pass + 1)) ;;
        FAIL) fail=$((fail + 1)) ;;
        SKIP) skip=$((skip + 1)) ;;
    esac
done
echo "PASS=$pass FAIL=$fail SKIP=$skip  manifest=$manifest"
log_errors=0
if grep -E 'JS ERROR|St-WARNING|FATAL bootstrap|Gjs-CRITICAL' "$out/shell.log"; then
    echo "shell log contains errors (above); see $out/shell.log"
    log_errors=1
fi
if (( fail > 0 || log_errors > 0 )); then
    exit 1
fi
