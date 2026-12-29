# Qt / Electron 应用层收编（通用层）

目标：Qt 与 Electron 应用在 XDE 会话里跟随深/浅色、字体、图标与 Wayland，
且不写用户全局 `~/.config`、不加新依赖。逐应用 wrapper 不做（见末尾评估）。

## Qt（qt5ct / qt6ct）

- 配色：`themes/qt/xde-{dark,light}.conf`，由 GTK 深/浅 CSS 与
  `themes/metrics.json` 提取（窗口/基底/文本/选中/链接/禁用/inactive 全
  QPalette 角色，含 Qt≥6.6 的 Accent；文件头注明每个值的来源）。打包到
  `/usr/local/share/xde/config/qt/colors/`。
- 下发：`xde-appearance-apply` 每次 apply（含深浅翻转）把当前配色原地复制到
  `$XDG_RUNTIME_DIR/xde/qt-config/colors/xde-current.conf`，并原地重写
  `qt-config/qt{5,6}ct/qt{5,6}ct.conf`（Fusion 风格、`custom_palette=true`、
  字体取 session 的 `font-name`、图标取 session 的 `icon-theme`、Mac 按钮
  布局、无菜单图标）。`xde-session-start` 把 `qt-config` 前置到
  `XDG_CONFIG_DIRS`；qt5ct/qt6ct 经 QSettings 读配置，回退链是
  `~/.config/qt{5,6}ct/` 优先、其后各 `XDG_CONFIG_DIRS` 条目（发行版
  `/etc/xdg/qt{5,6}ct/*.conf` 用的就是这条链）。因此：
  - 只在 XDE 会话生效，`~/.config` 一字不写；
  - 用户自有 `~/.config/qt{5,6}ct/qt{5,6}ct.conf` 逐键优先（尊重其选择，
    代价是该用户 Qt 配色不再跟随 XDE 深浅翻转，直到删掉自有键）。
- 启用与降级：`xde-session-start` 检测到 qt6ct/qt5ct（二进制或
  platformthemes 插件）才导出 `QT_QPA_PLATFORMTHEME=qt5ct`，并同步进
  systemd/dbus 激活环境；用户预设值不覆盖。单值 `qt5ct` 同时覆盖两代：
  qt6ct 插件也应答 `qt5ct` 名，qt5ct 只应答 `qt5ct`；缺哪代插件哪代回退。
  两者都没装时不设该变量——指向不存在的 platform theme 只会让 Qt 警告并
  回退默认主题，还会遮掉本可跟随 session 字体/图标/深浅的 GTK 默认主题；
  不设时 Qt 走 GNOME 默认（gtk3 平台主题读 gsettings），是可接受的降级，
  装上 qt6ct 后下次登录自动收编。`xde-env.conf`（Shell 服务 drop-in）只放
  静态安全的 `XDG_CONFIG_DIRS` 与 Electron 变量，故意不放
  `QT_QPA_PLATFORMTHEME`，以免绕过登录时检测。
- 深浅翻转：watcher 已监听 appearance-mode/color-scheme，翻转时配色副本与
  两份 qtct.conf 同 inode 原地重写。qtct 在运行中的应用监听其配置文件，
  应能热重载调色板/字体；不重载的应用下次启动生效（需实机确认，见下）。
- 字体：`general` 为 session 字体（默认 Inter 10），Qt5/Qt6 字重字段分别
  50/400；CJK 经 fontconfig 回退 Noto Sans CJK SC（QFont 只能写一个家族）。
  `fixed` 为 Monospace，与 dconf `monospace-font-name` 一致。

## Electron / Chromium

- 深浅跟随：已有机制即够——applier 翻 `color-scheme`，xdg-desktop-portal
  Settings（`org.freedesktop.appearance color-scheme`）随之报告，
  Chromium≥114 与 Electron `nativeTheme`（`themeSource=system` 时）据此
  切深浅并触发 `prefers-color-scheme`。没有有效的 Electron 深色环境变量；
  `--force-dark-mode` 是逐应用 flag 且会钉死深色、破坏浅色，不下发；
  `--enable-features=UseSystemTheme` 不是 Chromium 的真实 feature，不写。
  门户 accent-color 同理已有（默认 blue，与 XDE accent 一致，用户改过则
  尊重用户值，Qt 调色板仍为 XDE 蓝）。
- Wayland：session 导出 `ELECTRON_OZONE_PLATFORM_HINT=auto`（用户预设
  优先，如 `=x11` 救某个坏应用）。Electron<38 据此走原生 Wayland；
  ≥38 已移除该变量并在 Wayland 会话默认原生 Wayland，设置无害。
  原生 Wayland 带来正确缩放/IME，以及应用允许时的系统装饰。
- 做不到：自绘标题栏/控件的 Electron 应用（多数）外观由应用自己决定，
  通用层改不了；Mutter 不支持 xdg-decoration 服务端装饰，Qt Wayland
  自绘装饰、Electron 客户区装饰都无法由 session 环境统一成红绿灯。
  这类应用只能靠其自身主题设置跟随深浅（上条门户机制）。

## 逐应用 wrapper 评估（不做）

给每个 Electron/Qt 应用写 desktop 覆盖 + flag wrapper（如 Brave 已有特例）
需要维护应用清单、解析各自 Exec、区分 deb/snap/flatpak 变体，清单外应用
仍漏网，且与「通用层」目标重复。Qt 已由 platform theme 通用覆盖，
Electron 已由门户 + ozone 通用覆盖；wrapper 只留给 Brave 这类已有特例。

## 需实机验证（Ubuntu 26.04 / GNOME 50，装 qt6ct 后）

1. Qt6 应用（如 qBittorrent/OBS）与 Qt5 应用（如 VLC）启动即 XDE 配色/
   Inter/图标；`QT_QPA_PLATFORMTHEME` 在其进程环境中为 `qt5ct`；
   未装 qtct 时变量不存在且应用正常启动。
2. 运行中切深浅：Qt 应用是否热重载（qtct 配置监听），还是需重启；
   Electron 应用（VS Code/Discord 等）是否随门户切深浅、是否原生 Wayland
   （`xlsclients` 不应出现，缩放/IME 正常）。
3. 用户自有 `~/.config/qt6ct/qt6ct.conf` 存在时其键优先、且文件未被改；
   Ubuntu 会话下 Qt 应用不受 XDE 配置影响。
4. `XDG_CONFIG_DIRS` 前置对其他读该变量的应用无副作用（autostart 等）。
