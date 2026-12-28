# XDE 27 视觉基线

采用 [macOS 27 Golden Gate](https://www.apple.com/os/macos/) 的设计方向和 XDE 自有标识。本地 M2 录屏用于几何参考。录屏版本未经确认，现有对照数据不能证明像素级一致性。

## 共享资源

- `themes/metrics.json` 统一字体、字号、间距、强调色、窗口半径倍率和部分动效时间。修改后用 `python3 scripts/render-theme.py` 生成 XDE 会话的样式和 TypeScript 常量。
- 手写 Shell 和 GTK 基础规则保留在生成标记以上。新增规则位于 `themes/*.css.in`。浅色 GTK 样式使用相同的交通灯、间距和文件布局，视觉细节仍需逐应用复核。
- `wallpaper/xde-dark.png` 和 `wallpaper/xde-light.png` 为原创壁纸。XDE 会话安装后可在背景设置里选择 XDE Glass，不强制覆盖已有壁纸。

## XDE 会话

使用项目根目录的 ./install.sh 安装，./rollback.sh 回滚。重新登录后生效。

新增配置在 org.xde.desktop 中。通过 XDE 会话的 DCONF_PROFILE=xde 使用。

| 键 | 含义 |
| --- | --- |
| appearance-mode | system、light、dark，供新启动的托管 GTK 应用读取 |
| visual-profile | standard、compact，改变部分顶栏、通知和搜索区域间距 |
| reduce-motion | 减少自研 Shell 动画，仍尊重系统动画开关 |
| reduce-transparency | 对通用玻璃和搜索框使用实色替代 |

File 菜单使用应用导出的桌面快捷动作及窗口操作。尚未实现所有应用内部菜单的完整导出。Ptyxis 保留直接启动路径，以免私有挂载影响终端子进程权限。

## 验证

```bash
bash tests/gtk27.sh
(cd shell && npm run check)
glib-compile-schemas --strict shell/schemas
cargo test --locked --workspace
cargo build --locked --release --workspace
meson compile -C build
python3 tests/verify_xde_v7.py
XDE_MATRIX=1 bash tests/visual27.sh
```

最后两项在隔离的 GNOME Shell 中运行，使用调试接口，不能对登录会话开启 unsafe-mode。截图集保存在 `build/verification-27`。五种背景各覆盖桌面、四个菜单、四种应用列表状态、控制中心、两种周历、三种搜索状态和低透明度控制中心，另有七张基础场景。截图数量只代表覆盖范围。尚未完成逐项 macOS 27 参考图的像素误差或文字对比度验收。

