#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
root=$(mktemp -d "$PWD/build/test-release.XXXXXX")
tar -C "$root" -xzf release/XDE-27-ubuntu26.04-amd64.tar.gz
(cd / && bash -x "$root/XDE/install.sh" --check 2>"$root/preflight.log")
grep -F -- "dpkg --log=/dev/null --no-act --install $root/XDE/repo/xde-desktop_" "$root/preflight.log"
grep -F -- 'install_cmd=(dpkg --install)' "$root/preflight.log"
repo="$root/XDE/repo"
# Use a private dpkg status snapshot with all additional XDE dependencies absent.
awk -v RS='' -v ORS='\n\n' '!/^Package: (bubblewrap|dconf-cli|fonts-inter|xde-desktop)\n/' /var/lib/dpkg/status >"$root/status"
mkdir "$root/empty"
touch "$root/empty.list"
apt-get -s --fix-broken --no-download --no-remove -o Dir::State::status="$root/status" \
    -o Dir::Etc::sourcelist="$root/empty.list" -o Dir::Etc::sourceparts="$root/empty" install "$repo"/*.deb
dpkg-deb -R "$repo"/xde-desktop_*.deb "$root/pkg"
pkg="$root/pkg"
lib="$pkg/usr/local/lib/xde"
mutter=/usr/lib/x86_64-linux-gnu/mutter-18
GI_TYPELIB_PATH="$lib/girepository-1.0:$mutter" LD_LIBRARY_PATH="$lib:$mutter" gjs -m tests/smoke_native.js
for script in "$pkg"/{DEBIAN/post*,usr/local/libexec/xde-*}; do bash -n "$script"; done
for f in "$pkg"/usr/lib/systemd/user/xde-icons.service; do
    test -x "$pkg$(sed -n 's/^ExecStart=//p' "$f")"
done
cmp "$pkg/usr/share/gnome-shell/extensions/xde@core/extension.js" shell/dist/extension.js
cmp "$pkg/usr/share/gnome-shell/extensions/xde@core/stylesheet.css" themes/shell/stylesheet.css
export XDG_DATA_HOME="$root/data" XDG_CACHE_HOME="$root/cache"
apps="$XDG_DATA_HOME/applications"
mkdir -p "$apps"
render() {
    "$pkg/usr/local/bin/xde-icons" --sources "$pkg/usr/local/share/xde/icons" --prune-orphans --style "$1"
}
cache="$XDG_CACHE_HOME/xde/app-icons"
printf '[Desktop Entry]\nType=Application\nName=Test\nIcon=missing-xde-test\nExec=true\n' >"$apps/xde-test.desktop"
render default
test "$cache/by-id/xde-test.desktop" -ef "$cache/xde-fallback.png"
sed -i 's|missing-xde-test|utilities-terminal|' "$apps/xde-test.desktop"
render default
test ! "$cache/by-id/xde-test.desktop" -ef "$cache/xde-fallback.png"
unlink "$apps/xde-test.desktop"
for style in default dark clear; do
    render "$style"
    test ! -L "$cache/by-id/xde-test.desktop"
    python3 tests/icons27.py "$cache"
done
