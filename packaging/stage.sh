#!/bin/bash
set -euo pipefail
ROOT=$PWD
dest=${1:?}
[[ $dest == /* && $dest != / ]]
install -d "$dest"/{usr/local/{bin,libexec},usr/lib/systemd/user,usr/share/{gnome-shell/modes,glib-2.0/schemas,wayland-sessions,gnome-session/sessions}}
DESTDIR="$dest" meson install -C build --no-rebuild
install -m755 "$ROOT/target/release/xde-icons" "$dest/usr/local/bin/xde-icons"
install -m755 "$ROOT/target/release/xde-ctl" "$dest/usr/local/bin/xde-ctl"

EXT_DEST="$dest/usr/share/gnome-shell/extensions/xde@core"
mkdir -p "$EXT_DEST/schemas" "$EXT_DEST/assets/icons"
install -m644 "$ROOT/shell/dist/extension.js" "$EXT_DEST/extension.js"
install -m644 "$ROOT/shell/metadata.json" "$EXT_DEST/metadata.json"
install -m644 "$ROOT/themes/shell/stylesheet.css" "$EXT_DEST/stylesheet.css"
install -m644 "$ROOT/themes/shell/toggle-on.svg" "$EXT_DEST/toggle-on.svg"
install -m644 "$ROOT/themes/shell/toggle-off.svg" "$EXT_DEST/toggle-off.svg"
install -m644 "$ROOT/assets/icons/xde-symbolic.svg" "$EXT_DEST/assets/icons/"
install -m644 "$ROOT/assets/icons/trash-empty.svg" "$EXT_DEST/assets/icons/trash-empty.svg"
install -m644 "$ROOT/assets/icons/trash-full.svg" "$EXT_DEST/assets/icons/trash-full.svg"
install -m644 "$ROOT/shell/schemas/org.xde.desktop.gschema.xml" "$EXT_DEST/schemas/"
install -m644 "$ROOT/shell/schemas/gschemas.compiled" "$EXT_DEST/schemas/"
install -m644 "$ROOT/shell/schemas/org.xde.desktop.gschema.xml" "$dest/usr/share/glib-2.0/schemas/"
XDE_SHARE="$dest/usr/local/share/xde"
mkdir -p \
  "$XDE_SHARE/config/gtk-3.0" \
  "$XDE_SHARE/config/gtk-4.0" \
  "$XDE_SHARE/config/qt/colors" \
  "$XDE_SHARE/icons" \
  "$XDE_SHARE/applications" \
  "$XDE_SHARE/dbus-1/services" \
  "$dest/usr/local/libexec"

mkdir -p "$XDE_SHARE/backgrounds" "$XDE_SHARE/gnome-background-properties"
install -m644 "$ROOT"/wallpaper/xde-{dark,light}.png "$XDE_SHARE/backgrounds/"
install -m644 "$ROOT/wallpaper/xde.xml" "$XDE_SHARE/gnome-background-properties/"
cp -a "$ROOT/assets/icons/XDE" "$XDE_SHARE/icons/"
install -m644 "$ROOT/themes/gtk/gtk3-light.css" "$XDE_SHARE/config/gtk-3.0/light.css"
install -m644 "$ROOT/themes/gtk/gtk4-light.css" "$XDE_SHARE/config/gtk-4.0/light.css"
install -m644 "$ROOT/themes/gtk/gtk3-macos27.css" "$XDE_SHARE/config/gtk-3.0/gtk.css"
install -m644 "$ROOT/themes/gtk/gtk4-macos27.css" "$XDE_SHARE/config/gtk-4.0/gtk.css"
# Qt (qt5ct/qt6ct) colour schemes; xde-appearance-apply copies the active one
# into the session runtime dir and generates the qtct config pointing at it.
install -m644 "$ROOT/themes/qt/xde-dark.conf" "$XDE_SHARE/config/qt/colors/xde-dark.conf"
install -m644 "$ROOT/themes/qt/xde-light.conf" "$XDE_SHARE/config/qt/colors/xde-light.conf"
install -m644 "$ROOT/assets/icons/trash-empty.svg" "$XDE_SHARE/icons/trash-empty.svg"
install -m644 "$ROOT/assets/icons/trash-full.svg" "$XDE_SHARE/icons/trash-full.svg"

install -m755 "$ROOT/session/bin/xde-session-start" "$dest/usr/local/libexec/xde-session-start"
install -m755 "$ROOT/session/bin/xde-gtk-launch" "$dest/usr/local/libexec/xde-gtk-launch"
install -d "$XDE_SHARE/bin"
for app in nautilus gnome-control-center; do
    install -m755 "$ROOT/session/bin/xde-gtk-command" "$XDE_SHARE/bin/$app"
done
install -m755 "$ROOT/session/bin/xde-appearance-apply" "$dest/usr/local/libexec/xde-appearance-apply"
install -m755 "$ROOT/session/bin/xde-brave-launch" "$dest/usr/local/libexec/xde-brave-launch"

install -m644 "$ROOT/session/xde.desktop" "$dest/usr/share/wayland-sessions/xde.desktop"
install -m644 "$ROOT/session/xde.session" "$dest/usr/share/gnome-session/sessions/xde.session"
install -m644 "$ROOT/session/xde.json" "$dest/usr/share/gnome-shell/modes/xde.json"

mkdir -p "$dest/usr/lib/systemd/user/gnome-session@xde.target.d"
install -m644 "$ROOT/session/systemd/xde.session.conf" "$dest/usr/lib/systemd/user/gnome-session@xde.target.d/xde.session.conf"

mkdir -p "$dest/usr/lib/systemd/user/org.gnome.Shell@xde.service.d"
install -m644 "$ROOT/session/systemd/xde-env.conf" "$dest/usr/lib/systemd/user/org.gnome.Shell@xde.service.d/xde-env.conf"

mkdir -p "$dest/etc/dconf/profile" "$dest/etc/dconf/db/xde.d/locks"
install -m644 "$ROOT/session/dconf/profile/xde" "$dest/etc/dconf/profile/xde"
install -m644 "$ROOT/session/dconf/db/xde.d/00-xde-mode" "$dest/etc/dconf/db/xde.d/00-xde-mode"
install -m644 "$ROOT/session/dconf/db/xde.d/locks/00-xde-mode" "$dest/etc/dconf/db/xde.d/locks/00-xde-mode"
install -m755 session/bin/xde-refresh-icons "$dest/usr/local/libexec/"
install -m644 systemd/user/xde-icons.* "$dest/usr/lib/systemd/user/"
install -m644 icons/{preserved.json,launchpad.svg} "$XDE_SHARE/icons/"
install -d "$XDE_SHARE/icons/originals" "$dest/DEBIAN" "$dest/usr/share/doc/xde-desktop"
install -m644 icons/originals/*.png "$XDE_SHARE/icons/originals/"
install -m755 packaging/{postinst,postrm} "$dest/DEBIAN/"
install -m644 packaging/copyright "$dest/usr/share/doc/xde-desktop/"
sed "s/@VERSION@/$VERSION/" packaging/control >"$dest/DEBIAN/control"
