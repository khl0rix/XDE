import { cachedApplicationIcon } from './appIcons.js';
import Clutter from 'gi://Clutter';
import St from 'gi://St';

// Keep native bindings, timestamp, body and action buttons, while giving the
// card authentic macOS Notification Center structure: centered 36px squircle
// app icon on the left, bold title + right-aligned timestamp, crisp body text.
export function styleNotification(card: any): void {
    if (card.has_style_class_name('xde-notice')) return;
    card.add_style_class_name('xde-notice');
    const content = card.get_child?.();
    const header = content?.get_first_child?.();
    const icon = header?.get_first_child?.();
    if (!(icon instanceof St.Icon) || !icon.has_style_class_name('message-source-icon'))
        return;
    const source = card.notification?.source ?? card._notification?.source;
    const appIcon = cachedApplicationIcon(source?.app?.get_id?.() ?? source?.appId);
    if (appIcon) icon.gicon = appIcon;
    icon.icon_size = 34;
    icon.y_align = Clutter.ActorAlign.CENTER;

    header.add_style_class_name('xde-notice-header');
    header.remove_child(icon);
    const iconWrap = new St.Bin({
        style_class: 'xde-notice-icon-wrap',
        y_align: Clutter.ActorAlign.CENTER,
        x_align: Clutter.ActorAlign.CENTER,
        child: icon,
    });
    const row = new St.BoxLayout({
        x_expand: true,
        y_align: Clutter.ActorAlign.CENTER,
        style_class: 'xde-notice-row',
    });
    card.set_child(null);
    row.add_child(iconWrap);
    content.x_expand = true;
    content.add_style_class_name('xde-notice-content');
    row.add_child(content);
    card.set_child(row);
}
