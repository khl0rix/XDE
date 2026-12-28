#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ ${1:-} != --private ]]; then
    stage=$(mktemp -d)
    trap 'rm -rf "$stage"' EXIT
    export XDG_RUNTIME_DIR="$stage" XDG_CONFIG_HOME="$stage/config" XDG_DATA_HOME="$stage/data" XDG_CACHE_HOME="$stage/cache"
    export DCONF_PROFILE="$stage/profile" GSETTINGS_BACKEND=memory
    mkdir -p "$XDG_CONFIG_HOME" "$stage/Desktop" "$XDG_DATA_HOME"
    echo "user-db:$(basename "$stage")" > "$DCONF_PROFILE"
    echo "XDG_DESKTOP_DIR=\"$stage/Desktop\"" > "$XDG_CONFIG_HOME/user-dirs.dirs"
    touch "$stage/Desktop/Example.txt"
    cache="$XDG_CACHE_HOME/xde/app-icons"
    target/release/xde-icons --sources icons --dir "$cache"
    dbus-run-session -- bash tests/visual27.sh --private
    exit
fi
out="${XDE_SHOTS:-$PWD/build/verification-27}"
ext="$XDG_RUNTIME_DIR/gnome-shell/extensions/xde@core"
mkdir -p "$ext" "$out" "$XDG_RUNTIME_DIR/gnome-shell/modes"
cp -r shell/dist/extension.js shell/metadata.json themes/shell/{stylesheet.css,*.svg} shell/schemas assets "$ext/"
cp session/xde.json "$XDG_RUNTIME_DIR/gnome-shell/modes/"
export XDG_DATA_DIRS="$XDG_RUNTIME_DIR:/usr/local/share:/usr/share"
export GI_TYPELIB_PATH="$PWD/build:/usr/lib/x86_64-linux-gnu/mutter-18:/usr/lib/x86_64-linux-gnu/girepository-1.0"
export LD_LIBRARY_PATH="$PWD/build:/usr/lib/x86_64-linux-gnu/mutter-18"
export XDG_SESSION_TYPE=wayland GNOME_SHELL_SESSION_MODE=xde
unset DISPLAY WAYLAND_DISPLAY
gnome-shell --headless --wayland --no-x11 --virtual-monitor 1440x900@120 --mode=xde --unsafe-mode >"$out/shell.log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" || true' EXIT
probe() {
    gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell --method org.gnome.Shell.Eval "$1"
}
for i in {1..80}; do
    kill -0 "$pid"
    if probe 'Boolean(global.xdeCore?._dock)' 2>/dev/null | grep -q "'true'"; then break; fi
    sleep .25
done
run() {
    local result
    result=$(probe "(()=>{const c=global.xdeCore; $1;return true})()")
    if [[ $result != "(true, 'true')" ]]; then echo "$result"; exit 1; fi
}
shot() {
    sleep "${XDE_SHOT_DELAY:-0.65}"
    rm -f "$out/$1.png"
    gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell/Screenshot --method org.gnome.Shell.Screenshot.Screenshot false false "$out/$1.png"
    test -s "$out/$1.png"
}
run "if(!c._dock) throw Error('no XDE')"
sleep 1
shot desktop
run 'const m=c._topBar._createdButtons[2]; if(!m)throw Error("File menu"); m.menu.open()'
shot menu
run 'c._topBar._createdButtons.forEach(b=>b.menu?.close?.())' 
run 'c._launcher.open()'
shot apps
run 'const ids=c._launcher._navItems.map(x=>x.app.get_id()); if(!ids.length||new Set(ids).size!==ids.length)throw Error("duplicate apps"); c._launcher.close(false); c._controlCenter.open(true)'
shot control
run 'c._controlCenter.close(true); c._popovers.openNotificationCenter(true)'
shot notifications
run 'c._popovers._showWeek(1); c._popovers._showWeek(0)' 
run 'c._popovers.closeNotificationCenter(true); c._spotlight.open()'
shot search
run 'c._spotlight.close(); c._config.rawSettings.set_boolean("reduce-motion",true); c._config.rawSettings.set_boolean("reduce-transparency",true); c._config.rawSettings.set_string("visual-profile","compact"); c._launcher.open()'
shot opaque
run 'if(c._config.current.glassClarityMode!==3||!c._config.current.compact||!c._config.current.reduceMotion)throw Error("settings"); c._launcher.close(false)'
if [[ ${XDE_MATRIX:-0} == 1 ]]; then
    run 'c._config.rawSettings.set_string("visual-profile","standard"); c._config.rawSettings.set_boolean("reduce-transparency",false)'
    for bg in ${XDE_BACKGROUNDS:-black white blue dark light}; do
        uri=''; options=none
        case $bg in
            black) color='#000000';;
            white) color='#ffffff';;
            blue) color='#0056b7';;
            *) options=zoom; color='#202024'; uri="file://$PWD/wallpaper/xde-$bg.png";;
        esac
        run "const b=c._luma._bgSettings; b.set_string('picture-options','$options'); b.set_string('picture-uri','$uri');b.set_string('picture-uri-dark','$uri');b.set_string('primary-color','$color');b.set_string('color-shading-type','solid')"
        shot "$bg-desktop"
        for menu in 0 2 3 4; do
            run "c._topBar._createdButtons[$menu].menu.open()"
            shot "$bg-menu-$menu"
            run "c._topBar._createdButtons[$menu].menu.close()"
        done
        run 'c._launcher.open()'
        shot "$bg-apps"
        run 'c._launcher._moveSelection(2)'
        shot "$bg-selected"
        run 'c._launcher._viewMode="list"; c._launcher._populateContent()'
        shot "$bg-list"
        run 'c._launcher._query="no-such-xde-program";c._launcher._populateContent()'
        shot "$bg-empty"
        run 'c._launcher._query="";c._launcher._viewMode="grid"; c._launcher.close(false); c._controlCenter.open(true)'
        shot "$bg-control"
        run 'c._controlCenter.close(true); c._popovers.openNotificationCenter(true)'
        shot "$bg-week"
        run 'c._popovers._showWeek(1)'
        shot "$bg-next"
        run 'c._popovers.closeNotificationCenter(true); c._spotlight.open()'
        shot "$bg-search"
        for mode in apps actions; do
            run "c._spotlight._setMode('$mode')"
            shot "$bg-search-$mode"
        done
        run 'c._spotlight.close(); c._config.rawSettings.set_boolean("reduce-transparency",true); c._controlCenter.open(true)'
        shot "$bg-solid"
        run 'c._controlCenter.close(true); c._config.rawSettings.set_boolean("reduce-transparency",false)'
    done
fi
if grep -E 'JS ERROR|St-WARNING|FATAL bootstrap|Gjs-CRITICAL' "$out/shell.log"; then exit 1; fi
