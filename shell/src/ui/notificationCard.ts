import { cachedApplicationIcon } from './appIcons.js';
import St from 'gi://St';

// Keep the native header, body, bindings and action buttons. Move only the
// source icon so it stays centered beside the whole notification.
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
    const row = new St.BoxLayout({ x_expand: true, style_class: 'xde-notice-row' });
    header.remove_child(icon);
    card.set_child(null);
    row.add_child(icon);
    row.add_child(content);
    card.set_child(row);
}
