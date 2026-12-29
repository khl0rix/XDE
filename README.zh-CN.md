# XDE 27

[English](README.md) | **简体中文**

面向 Ubuntu Desktop 26.04 amd64、GNOME Shell 50 和 Mutter 18 的独立 Wayland 登录会话。基于单一 `xde@core` 扩展、Rust 与 C 原生效果库、WGSL 着色器、严格 TypeScript Shell 层，以及仅供 XDE 会话使用的 GTK/Qt 样式，保留原生 Ubuntu 登录选项不受影响。

![XDE 27 应用启动器（隔离 GNOME Shell 测试截图）](docs/images/launcher.png)

**当前状态**：预览版。已通过源码构建、隔离 Shell 校验与本地包预检；实际登录、升级与回滚仍需在更多实机环境继续验证。

## 主要特性

- **统一液态玻璃视觉**：窗口、菜单、弹窗、对话框、小组件与通知统一 `14px` 圆角，在 WGSL 着色器中统一绘制双层光学边缘（内层细白高光边 + 外层细黑阴影线）。
- **贴近 macOS 的动效节奏**：窗口、App 菜单、右键菜单、子菜单、控制中心与启动器统一为原地纯透明度弹出/淡出（无角落/侧面缩放）并略微加速；Dock 弹跳恢复经典双跳（`18px → 0 → 9px → 0`，`520ms`）；保留通知中心滑出动画，支持 Genie / Scale 最小化效果。
- **可交互 Dock**：上下拖动 Dock 分割栏即可实时缩放图标大小（`24–96px`）；支持开关悬停放大与调节放大峰值、切换窗口最小化到 **Dock 预览槽** 或直接收回到 **App 图标**、开关启动弹跳、运行指示点、Downloads 堆叠、图标标签与自动隐藏。
- **控制中心与设置**：Edit 抽屉采用可滚动布局，集中提供液态玻璃透明度、动画柔和度、完整 **Dock** 设置区、图标风格（`Default` / `Dark` / `Clear` / `Tinted`）、窗口按钮位置、标题栏双击动作、平铺间隙与绿灯行为。
- **macOS 风格通知中心**：顶部改为星期+大号日期标题，保留双列小组件（时钟/月历、天气、圆形 Cairo 电量环），重构通知卡片（左侧居中 36px 图标容器、标题与时间行、胶囊操作与关闭按钮）及空状态。
- **自适应图标与会话隔离**：`xde-icons.service` 在登录及应用目录变动时自动重建 `~/.cache/xde/app-icons`；独立 `DCONF_PROFILE=xde` 与 `bwrap` 私有挂载 GTK3/4 CSS，不影响 Ubuntu 会话。

## 离线安装

从 GitHub 仓库的 Releases 页面下载预览版压缩包与 `SHA256SUMS`，在下载目录执行 `sha256sum --check SHA256SUMS` 校验。

在 Ubuntu Desktop 26.04 amd64 上解压 `XDE-27-ubuntu26.04-amd64.tar.gz`，进入 `XDE` 目录，在有 `sudo` 权限的普通终端执行：

```bash
./install.sh --check
./install.sh --offline
```

第一条校验文件、检查离线依赖并试运行 `dpkg`；第二条按绝对路径用 `dpkg` 安装本地包（不调用 APT 钩子）。完成后注销，在登录界面齿轮菜单选择 **XDE**。若终端继承了 `NoNewPrivs`，按 `Alt+F2` 启动 `/usr/bin/ptyxis --standalone`。

发行包内含 `xde-desktop`、Inter 字体、`bubblewrap`、`dconf-cli` 和本地 APT 索引；基础 GNOME、GDM、Yaru 和 Mutter 18 由 Ubuntu Desktop 提供。

## 从源码构建与安装

```bash
./install.sh
```

在线入口会通过 APT 安装构建依赖，按 `Cargo.lock` 与 `shell/package-lock.json` 编译并打包安装。若构建依赖已就绪，可执行 `./build-release.sh`（或 `./build-release.sh --online-only` 跳过拉取离线 Ubuntu 依赖包）生成 `release/XDE`。

构建依赖：`rustc`、`cargo`、`npm`、`meson`、`ninja`、`libmutter-18-dev`、`gobject-introspection`、`python3`、`dpkg-dev`、`curl` 以及 Ubuntu 软件源索引。

## 升级、回滚与卸载

再次运行安装脚本即可升级。首次接管旧安装前，脚本会将原有 XDE 系统文件快照保存在 `/var/backups/xde-desktop`。

- `./rollback.sh`：恢复上一版本软件包（首次安装则恢复原始快照）。
- `./uninstall.sh`：卸载 `xde-desktop` 并还原安装前文件，保留个人配置和共享依赖。

操作完成后注销并重新登录即可生效。

## 图标与外观

- XDE 登录及应用目录变化时，`xde-icons.service` 读取当前图标风格（`default`、`dark`、`clear` 或 `tinted`）并重建 `~/.cache/xde/app-icons`。
- 应用图标采用统一轮廓与自适应底板；文件缩略图与废纸篓保留原有语义；源图标位于 `icons/originals`。
- GTK 样式仅应用于 XDE 受管启动项；Ptyxis 直接启动以保留终端提权能力。
- 参阅英文技术文档：[视觉基线与测试](docs/visual-27.md)、[Dock 操作](docs/dock-operations.md)、[窗口行为](docs/window-behavior.md)、[14 英寸显示方案](docs/display-14.md)、[Qt / Electron 应用层](session/QT-ELECTRON.md)。

## 源码导航

| 目录 | 内容 |
| --- | --- |
| `shell/src` | GNOME Shell 入口、Dock、启动器、Spotlight、控制中心、通知中心与窗口效果 |
| `crates`、`bridge` | Rust 原生引擎、WGSL 着色器、自适应图标生成器与 C/GIR 桥接 |
| `themes`、`assets`、`icons`、`wallpaper` | 样式模板、源图标、光标与壁纸 |
| `session`、`systemd` | GDM 会话、独立 dconf 配置、Qt/Electron 适配与图标监听 |
| `packaging`、`tests` | Debian 打包、快照回滚与测试脚本 |

## 验证

```bash
cargo test --workspace --locked
node --test tests/*.test.mjs
bash tests/gtk27.sh
bash tests/release.sh
XDE_MATRIX=1 bash tests/visual27.sh
```

发行包测试需要已构建的源码、`gjs` 与 `python3-cairo`；隔离 Shell 截图测试需要支持 headless 的 GNOME 50 环境。实际登录、显卡驱动与硬件交互需在目标机验证。

## 许可

XDE 代码按 [GPL-3.0-or-later](LICENSE) 发布。应用图标和商标归各自权利人所有，随附 Ubuntu 软件包适用各自许可证。
