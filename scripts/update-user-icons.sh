#!/bin/bash
# Preview the current build in the XDE cache and refresh pre-package XDE sessions.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH" DCONF_PROFILE=xde
cargo build --locked --release -p xde-icons
style=$(gsettings get org.xde.desktop icon-style 2>/dev/null | tr -d "'" || :)
renderer=(target/release/xde-icons --style "${style:-default}" --sources icons)
"${renderer[@]}" --dir "${XDG_CACHE_HOME:-$HOME/.cache}/xde/app-icons"
legacy="${XDG_DATA_HOME:-$HOME/.local/share}/macos-app-icons"
if [[ -f "$legacy/index.json" && ! -x /usr/local/libexec/xde-refresh-icons ]]; then
    backup="${XDG_STATE_HOME:-$HOME/.local/state}/xde/icon-backups"
    mkdir -p "$backup"
    snapshot=$(mktemp -d "$backup/preview.XXXXXXXX")
    cp -a "$legacy" "$snapshot/cache"
    echo "Snapshot $snapshot"
    "${renderer[@]}" --dir "$legacy"
    cp -L "$legacy/xde-fallback.png" "$legacy/.fallback-$$"
    mv -T "$legacy/.fallback-$$" "$legacy/fallback-gear.png"
    {
        echo '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="256" height="256">'
        printf '<image width="256" height="256" xlink:href="data:image/png;base64,'
        base64 -w0 "$legacy/xde-launcher.png"
        echo '"/></svg>'
    } >"$legacy/.launchpad-$$"
    mv -T "$legacy/.launchpad-$$" "$legacy/launchpad.svg"
fi
