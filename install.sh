#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
case ${1:-} in
    --offline|--check|'') ;;
    *) echo "Usage: $0 [--offline|--check]" >&2; exit 2;;
esac
source /etc/os-release
[[ $ID == ubuntu && $VERSION_ID == 26.04 && $(dpkg --print-architecture) == amd64 ]] || { echo 'Requires Ubuntu Desktop 26.04 amd64'; exit 1; }
if [[ -f build-release.sh ]]; then
    if [[ -z ${1:-} ]]; then
        sudo apt-get update
        sudo apt-get install -y --no-install-recommends curl build-essential cargo rustc npm python3 meson ninja-build libmutter-18-dev gobject-introspection libgirepository-2.0-dev dpkg-dev libglib2.0-bin
        ./build-release.sh --online-only
    fi
    cd release/XDE
fi
sha256sum --check --quiet SHA256SUMS
args=(--no-remove --no-install-recommends)
repo=$(realpath -- repo)
xde=("$repo"/xde-desktop_*.deb)
[[ ${#xde[@]} == 1 && -f ${xde[0]} ]] || { echo 'Could not locate a unique XDE package archive' >&2; exit 1; }
packages=()
if [[ -n ${1:-} ]]; then
    apt_empty=$(mktemp -d)
    touch "$apt_empty/empty.list"
    trap 'unlink "$apt_empty/empty.list"; rmdir "$apt_empty"' EXIT
    args+=(-o Dir::Etc::sourcelist="$apt_empty/empty.list" -o Dir::Etc::sourceparts="$apt_empty" --no-download)
    for pkg in bubblewrap dconf-cli fonts-inter; do
        if [[ $(dpkg-query -W -f='${db:Status-Status}' "$pkg" 2>/dev/null || :) != installed ]]; then
            packages+=("$repo/${pkg}_"*.deb)
        fi
    done
fi
packages+=("${xde[0]}")
# Use APT only to validate the dependency graph offline. Its --no-download
# installation path can pass a bare archive name to dpkg on Ubuntu 26.04.
if [[ -n ${1:-} ]]; then
    echo 'Checking local package and dependencies...'
    if ! check=$(apt-get -s "${args[@]}" install "${packages[@]}"); then
        printf '%s\n' "$check" >&2
        exit 1
    fi
    dpkg --log=/dev/null --no-act --install "${packages[@]}"
    install_cmd=(dpkg --install)
else
    install_cmd=(apt-get -y "${args[@]}" install)
fi
if [[ ${1:-} == --check ]]; then exit 0; fi
if grep -Eq '^NoNewPrivs:[[:space:]]+1$' /proc/self/status; then
    echo "Run from a regular terminal. Press Alt+F2 and launch /usr/bin/ptyxis --standalone" >&2
    exit 1
fi
sudo bash manage.sh save
if ! sudo "${install_cmd[@]}" "${packages[@]}"; then
    sudo bash manage.sh rollback
    exit 1
fi
sudo bash manage.sh record "${xde[0]}"
systemctl --user daemon-reload || :
echo 'Log out and select XDE on the login screen.'
