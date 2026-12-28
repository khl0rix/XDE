#!/bin/bash
set -euo pipefail
base=/var/backups/xde-desktop
install -d -m700 "$base"
case "$1" in
    save)
        if [[ ! -f "$base/original.tar" ]]; then
            paths=()
            for f in /usr/local/{bin/xde-{icons,ctl},lib/xde,libexec/xde-{session-start,refresh-icons,gtk-launch,brave-launch},share/{xde,gir-1.0/Xde-1.0.gir}} \
                /usr/share/{gnome-shell/{extensions/xde@core,modes/xde.json},wayland-sessions/xde.desktop,gnome-session/sessions/xde.session,glib-2.0/schemas/org.xde.desktop.gschema.xml} \
                /usr/lib/systemd/user/{gnome-session@xde.target.d,org.gnome.Shell@xde.service.d,xde-icons.path,xde-icons.service} \
                /etc/dconf/{profile/xde,db/xde,db/xde.d}; do
                if [[ -e $f ]]; then paths+=("${f#/}"); fi
            done
            tar -C / -cf "$base/new.tar" --files-from=/dev/null "${paths[@]}"
            mv "$base/new.tar" "$base/original.tar"
        fi
        if [[ -f "$base/current.deb" ]]; then cp "$base/current.deb" "$base/previous.deb"; fi
        ;;
    record) install -m600 "$2" "$base/current.deb";;
    rollback|uninstall)
        [[ -f "$base/original.tar" ]] || { echo 'No XDE snapshot'; exit 1; }
        if [[ $1 == rollback && -f "$base/previous.deb" ]]; then
            dpkg -i "$base/previous.deb"
            mv "$base/previous.deb" "$base/current.deb"
        else
            if dpkg-query -W xde-desktop >/dev/null 2>&1; then
                dpkg --purge xde-desktop
            fi
            tar -C / -xf "$base/original.tar"
            glib-compile-schemas /usr/share/glib-2.0/schemas
            dconf update
            mv "$base" "$(mktemp -d /var/backups/xde-history-XXXXXXXX)/snapshot"
        fi
        ;;
    *) exit 2;;
esac
