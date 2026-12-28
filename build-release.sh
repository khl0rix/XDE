#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
export LC_ALL=C PATH="$HOME/.cargo/bin:$PATH"
export VERSION=${VERSION:-27.0.$(date -u +%Y%m%d%H%M%S)}
[[ $(dpkg --print-architecture) == amd64 ]]
python3 scripts/render-theme.py
glib-compile-schemas --strict shell/schemas
(cd shell && npm ci --prefer-offline --no-audit --no-fund && npm run check)
cargo build --workspace --locked --release
if [[ -f build/meson-private/coredata.dat ]]; then
    meson setup --reconfigure build --prefix=/usr/local --buildtype=release
else
    meson setup build --prefix=/usr/local --buildtype=release
fi
meson compile -C build
work=$(mktemp -d "$PWD/build/release.XXXXXXXX")
out="$work/XDE"
mkdir -p "$out/repo"
bash packaging/stage.sh "$work/root"
dpkg-deb --root-owner-group --build "$work/root" "$out/repo/xde-desktop_${VERSION}_amd64.deb"
if [[ ${1:-} != --online-only ]]; then
    mkdir -p build/deps
    python3 packaging/dependencies.py "$out/repo"
fi
cp install.sh uninstall.sh rollback.sh README.md packaging/copyright "$out/"
mkdir -p "$out/docs/images"
cp docs/images/launcher.png "$out/docs/images/"
cp docs/{visual-27-zh,dock-operations-zh}.md "$out/docs/"
cp LICENSE "$out/"
cp packaging/manage.sh "$out/"
echo "$VERSION" >"$out/VERSION"
(cd "$out/repo" && dpkg-scanpackages . /dev/null >Packages && gzip -kc Packages >Packages.gz)
(cd "$out" && sha256sum *.sh README.md LICENSE docs/*.md docs/images/*.png copyright VERSION repo/* >SHA256SUMS)
mkdir -p release
if [[ -d release/XDE ]]; then mv release/XDE "$work/previous"; fi
mv "$out" release/XDE
if [[ ${1:-} != --online-only ]]; then
    tar -C release -czf release/XDE-27-ubuntu26.04-amd64.tar.gz XDE
fi
