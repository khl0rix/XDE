# XDE 27

面向 Ubuntu Desktop 26.04 amd64、GNOME Shell 50 和 Mutter 18 的独立 Wayland 登录会话。使用单一扩展 xde@core，Rust 与 C 原生效果库、WGSL 着色器、TypeScript Shell，以及仅供 XDE 使用的 GTK 样式。保留 Ubuntu 登录选项。

![XDE 27 应用启动器，隔离 GNOME Shell 测试截图](docs/images/launcher.png)

**当前状态**　预览版。已验证源码构建、隔离 Shell 和本地包预检。尚未在全新系统上完成登录、升级及回滚验证。

## 离线安装

从 GitHub 仓库的 Releases 页面下载预览版安装包及 SHA256SUMS。可在下载目录用 `sha256sum --check SHA256SUMS` 校验压缩包。

在已安装 Ubuntu Desktop 的电脑上解压 XDE-27-ubuntu26.04-amd64.tar.gz，进入 XDE 目录。从有 sudo 权限的普通终端执行以下命令。

```bash
./install.sh --check
./install.sh --offline
```

第一条校验文件、检查离线依赖并用 dpkg 试运行。第二条通过 dpkg 按绝对路径安装本地包，不调用 APT 的安装钩子。完成后注销，在登录界面的齿轮菜单选择 XDE。终端若继承 NoNewPrivs，可按 Alt+F2 启动 /usr/bin/ptyxis --standalone。

发行包内含 xde-desktop、Inter 字体、bubblewrap、dconf-cli 和本地 APT 索引。基础 GNOME 桌面、GDM、Yaru、Mutter 18 及其系统依赖由 Ubuntu Desktop 提供。精简系统需先补齐桌面环境。包内 SHA256SUMS 用于校验完整性，请从可信来源取得压缩包。

## 从源码安装和构建

```bash
./install.sh
```

在线入口通过 APT 安装构建依赖，按 Cargo.lock 和 shell/package-lock.json 构建，再安装 Debian 包。构建环境已有依赖时，执行 ./build-release.sh 生成 release/XDE 和离线压缩包。需要 rustc、cargo、npm、Meson、Ninja、Mutter 18 开发包、GObject Introspection、Python 3、dpkg-dev、curl 和 Ubuntu 软件源索引。离线安装无需编译工具。

## 升级与恢复

再次运行安装命令升级。首次接管旧安装前，脚本将原有 XDE 系统文件保存在 /var/backups/xde-desktop。./rollback.sh 恢复前一个包，首次安装时恢复原有文件。./uninstall.sh 移除发行包并还原首次安装前的 XDE，保留个人配置和共享依赖。请通过脚本安装以建立恢复点。操作完成后重新登录。

## 图标与外观

- XDE 登录时和应用目录变化时，xde-icons.service 读取当前图标风格并重建 ~/.cache/xde/app-icons。控制中心可选择默认、深色或透明风格。新安装的 AppImage 需要桌面入口。
- 应用图标使用统一轮廓和自适应底色，文件缩略图与废纸篓保留原有语义。图标原图位于 icons/originals，生成缓存无需纳入项目。
- GTK 主题应用于受管启动项。Ptyxis 直接启动以保留终端提权能力。现有用户偏好保存在独立的 XDE dconf 配置中。
- 参阅 [外观与测试](docs/visual-27-zh.md) 和 [Dock 操作](docs/dock-operations-zh.md)。

## 源码导航

| 目录 | 内容 |
| --- | --- |
| `shell/src` | GNOME Shell 入口、Dock、启动器、控制中心和窗口效果 |
| `crates`、`bridge` | Rust 原生引擎、着色器、图标生成器和 C 接口 |
| `themes`、`assets`、`icons`、`wallpaper` | 样式模板、源图标、光标与壁纸 |
| `session`、`systemd` | GDM 会话、独立 dconf 配置和图标监听 |
| `packaging`、`tests` | Debian 打包、安装恢复与验证脚本 |

## 验证

```bash
cargo test --workspace --locked
bash tests/gtk27.sh
bash tests/release.sh
XDE_MATRIX=1 bash tests/visual27.sh
```

发行包测试需要已构建的源码、gjs 及 python3-cairo。隔离的 GNOME Shell 截图测试需要支持虚拟显示的 GNOME 50 环境。实际登录、显卡驱动和硬件交互仍需在目标机验证。

## 许可

XDE 代码按 [GPL-3.0-or-later](LICENSE) 发布。应用图标和商标归各自权利人所有，随附 Ubuntu 软件包适用各自许可证。
