# XDE 视觉对照验收清单（macOS 27 baseline）

用途：在目标机（Ubuntu 26.04 / GNOME Shell 50 / Mutter 18）一键跑完截图矩阵，
然后逐张对照本清单打勾，把「像不像 macOS 27」变成可回归的几何/颜色/内容检查。
每项数值都标注出处文件；数值与代码不一致时以代码为准并回头改本清单。
静态截图验不了动画手感（弹簧、Gel、Dock 放大曲线），那部分在文末单列手动项。

## 怎么跑

前置：已完成正常构建（`target/release/xde-icons` 与 `build/` 下的 typelib/原生库存在，
脚本会直接用它们；缺了会在启动阶段报错并打印 shell.log 尾部）。

```bash
cd <XDE 仓库>
bash tests/visual27.sh                 # 全部场景，约 19 张图
XDE_ONLY=menu-edit,dock-stack-fan bash tests/visual27.sh   # 只重跑某几张
XDE_MATRIX=1 bash tests/visual27.sh    # 追加 5 种背景 × 全表面矩阵
```

- 输出目录默认 `build/verification-27/`（`XDE_SHOTS` 可改）：每场景一张
  `<scene>.png`，另有 `manifest.tsv`（场景 / PASS·FAIL·SKIP / 文件名）、
  `shell.log`，以及样例应用日志 `window-app.log` / `qt-sample.log`。
- 脚本在隔离的 headless Shell 里跑（临时 profile、memory gsettings、
  临时 Desktop/Downloads），不动你的真实会话和文件；失败场景不中断全矩阵，
  汇总在最后打印，任一 FAIL 或 shell.log 有 JS 错误时退出码非零。
- SKIP 不是失败：表示本机缺前置（没装 qt6ct、没有样例应用、锁屏在 headless
  下截不到图等），原因写在汇总上方对应场景处。SKIP 的场景按文末手动项补验。

### ⚠️ 旧 profile 覆盖新默认：先 reset 三个键

截图脚本用的是全新隔离 profile，天然是新默认，不受影响。但你在**真实会话**
里对照看时，如果 profile 里写过旧值，新默认不会生效（dconf 已有值优先于
schema 默认）。对照前先在真实会话执行：

```bash
dconf reset /org/xde/desktop/window-corner-radius   # 旧 20 → 新默认 14
dconf reset /org/xde/desktop/dock-icon-size         # 旧 36 → 新默认 48
dconf reset /org/xde/desktop/dock-magnification     # 旧 false → 新默认 true
```

（出处：`shell/schemas/org.xde.desktop.gschema.xml` 三键默认值 14 / 48 / true。）
已种子过的旧安装另需 reset 一次壁纸与光标键才吃到新默认：
`org.gnome.desktop.background picture-uri{,-dark}`、
`org.gnome.desktop.interface cursor-theme/cursor-size`（见 IMPROVEMENTS 第三批第 8/10 项）。

## 通用数值速查（多张图共用）

| 项 | 期望值 | 出处 |
|---|---|---|
| 菜单栏高 / 字号 | 28px / 13px | `themes/shell/stylesheet.css` `#panel` |
| 窗口圆角 | 14px 全窗口统一（不再 ×1.15） | schema `window-corner-radius=14`；`themes/metrics.json` cornerScale 1.0 |
| 红绿灯 | 直径 14px、中心距 23px、#ff5f57/#febc2e/#28c840、玻璃高光 | `themes/gtk/gtk4-macos27.css` 红绿灯段 |
| Dock 图标 / 药丸高 / slot / 药丸半径 / 分隔线高 / 指示点区 | 48 / 70 / 56 / 22 / 52 / 14 px | `shell/src/ui/dock.ts` `_metrics()` |
| Dock 放大 | 默认开，峰值 1.7×（48→81.6px），影响半径 2.5 slot | schema `dock-magnification=true`；`dock.ts` 放大实现 |
| 玻璃 tint（默认） | 滑杆 0.35 → preset tint 0.19（Dock 减半 0.095）；Frosted 0.34；UltraClear 0；tint 色中性深灰 0.16/0.16/0.17 | `crates/xde-core-native/src/materials.rs`；schema `glass-tint=0.35` |
| tint 滑杆映射 | 0→0、0.35→0.18、1→0.55（分段线性，Dock 减半） | `bridge/xde-glass-effect.c` `tint_amount_to_strength` |
| 玻璃 blur 五档 | Dock 2.2 / Capsule 8 / 面板 16 / 26 / 28；tint 联动倍率 0→0.45×、0.35→1.0×、1→1.9× | `materials.rs`；`shell/src/compositor/glassManager.ts` `glassTintBlurMultiplier` |
| 字体层级 | Inter，正文 13 / caption 12 / small 11 px | `themes/metrics.json` |
| 菜单 / 控件圆角 | 菜单 16px、popover 14px、控件 8px、工具栏按钮 7px | `themes/metrics.json`；GTK CSS |
| 侧边栏（贴边） | 深 `rgba(25,27,34,0.66)` / 浅 `rgba(233,235,239,0.84)`，方角贴边、右侧 1px 分隔线 | `themes/gtk/gtk{3,4}-macos27.css` 及浅色版 |
| 工具栏栏面 | 深 `rgba(32,34,41,0.82)` / 浅 `rgba(246,246,248,0.96)`，明确一条栏 | 同上 |
| 控制中心宽 / 胶囊滑杆高 | 344px / 28px 全高轨道、填充边缘即把手、图标内嵌左侧 9px | `shell/src/ui/controlCenter.ts` `CC_WIDTH`、滑杆几何 |
| 通知中心小组件 | 卡圆角 22px；中号高 136（跨 2 列）、小号高 106；时钟 44px/600、日期 12px/600 | `shell/src/ui/widgetLogic.ts`；`themes/shell/stylesheet.css` `.xde-widget-*` |
| 玻璃菜单（绿灯面板/右键） | 圆角 14px、内边距 5px、最小宽 184px；组标题 11px/600；项圆角 8px、hover `#0a84ff` 90% | `themes/shell/stylesheet.css` `.xde-glass-menu*` |
| OSD | 胶囊高 52px、圆角 999、底距 96px、图标 22px；16 段刻度，每段 8×12px、间距 2px、圆角 2.5px | `shell/src/compositor/osdLogic.ts`；stylesheet `.osd-window`/`.xde-osd-segment*` |
| 锁屏 | 时钟 `clamp(64, 屏高×0.105, 128)`px/700（900px 高虚拟屏 → 95px）、日期 20px/600 在时钟上方；头像 72×72 圆；密码框 264×36 玻璃胶囊；电源行 48px 圆钮、底距 44px；壁纸模糊 radius 42、brightness 0.72 | `shell/src/compositor/lockScreenLogic.ts`；`systemParity.ts` 锁屏 morph |
| Stack fan / grid | fan 图标 56px、弧线间距 64px、旋转上限 −34°、上限 10 项；grid 玻璃卡 4 列 | `shell/src/ui/dockStacks.ts` |
| Qt 配色（深） | Window `#1c1d21`、Base `#1b1c20`、Highlight `#3f638b`、Accent/Link `#0a84ff`、Text `#ededed` | `themes/qt/xde-dark.conf`（浅色见 `xde-light.conf`） |

## 逐图检查

### desktop.png — 桌面基线
- [ ] 菜单栏 28px、无边框，左起 Apple 菜单 / 应用名（粗体）/ File / Edit / View / Window / Help，右端状态图标顺序合理、时钟 13px
- [ ] Dock 药丸高 70px、半径 22px，图标 48px、中心距 56px，运行指示点在独立 14px 区
- [ ] Dock 右侧顺序：分隔线 →（最小化槽位，如有）→ Downloads Stack（前 3 文件叠放预览）→ 废纸篓
- [ ] 玻璃在当前壁纸上可读：默认 tint 0.19 下 Dock 图标不发灰、指示点可辨
- [ ] 桌面图标层与壁纸无残影/错位；菜单栏墨色随壁纸亮度自适应

### menu.png — File 菜单（无焦点应用时为 Finder 式）
- [ ] 纯文字无菜单项图标（27 方向），快捷键右对齐 ⌘⇧⌥⌃ 标注
- [ ] 无焦点应用时：New Window 可用，其余文件项灰显，不出现桌面快捷动作填充
- [ ] 菜单圆角/玻璃与通用数值表一致，打开无尺寸跳动

### menu-edit.png / menu-view.png / menu-help.png — 补全菜单
- [ ] Edit：Undo/Redo/Cut/Copy/Paste/Select All/Find… 齐全；无焦点窗口时全灰显（有焦点时可转发快捷键）
- [ ] View：Zoom In ⌘+ / Zoom Out ⌘- / Actual Size ⌘0 / Toggle Full Screen ⌃⌘F（带勾选态）
- [ ] Help：`<App> Help` 与 About 条目存在，无帮助目标时灰显而非假装可用
- [ ] 三个菜单与 File 同宽同风格，scrub 横移切换不跳尺寸（静态图看对齐，手感手动验）

### apps.png — 启动器
- [ ] 分类丸 + 常用行 + A–Z 网格，图标 squircle 化、无重复应用（脚本已断言 id 唯一）
- [ ] 搜索框为胶囊；网格间距/图标尺寸与 Dock 48px 量级协调

### control.png — 控制中心
- [ ] 宽 344px；左 Wi-Fi/蓝牙/电源胶囊、右 Now Playing、圆形 toggle、Focus 胶囊
- [ ] 亮度/音量为 28px 全高胶囊滑杆，填充圆角边缘即把手、图标内嵌左侧
- [ ] 各胶囊玻璃 tint 一致（共享 backdrop），无一块明显更透/更灰

### control-edit.png — 控制中心 Edit 抽屉
- [ ] Liquid Glass 连续滑杆在位，两端标注 Clear / Tinted，位置在默认 0.35 附近
- [ ] Softness 滑杆在 Liquid Glass 下方，两端 Firm / Soft，默认居中 0.5（schema `animation-softness=0.5`）
- [ ] 图标风格切换含 Tinted 档与颜色行（Accent + 色板）
- [ ] 抽屉展开后控制中心不溢出屏幕、不遮 Dock

### notifications.png — 通知中心
- [ ] 右缘近全高列，周历条玻璃圆角 20px，今日高亮
- [ ] 通知卡无边框浮动玻璃、按应用分组（无通知时为空态，不报错）

### notifications-widgets.png — 通知中心小组件
- [ ] 三卡在位（脚本断言 ≥3 张 `.xde-widget-card`）：中号时钟/日历跨 2 列高 136，天气、电池/系统小号高 106
- [ ] 时钟 44px/600 + 日期，右迷你月历周一首列、今日蓝圆 `#0a84ff`
- [ ] 天气卡有本地数据或明确占位（无 GWeather/城市时占位，不空白不崩）
- [ ] 电池卡百分比与系统一致（无电池时显示 uptime + AC）
- [ ] 卡圆角 22px、间距 10px，玻璃与周历条同组

### search.png — Spotlight
- [ ] 搜索丸 + 模式气泡（Apps/Files/Actions/Clipboard），结果卡玻璃化
- [ ] 玻璃 tint 与控制中心同档（注意：Spotlight 不跟随 tint 滑杆连续变化，只跟最近档——已知差异）

### dock-stack-fan.png — Downloads Stack 扇形
- [ ] 6 个种子文件扇形展开：图标 56px + 标签丸，弧线间距约 64px、旋转渐进至约 −34°
- [ ] 扇出锚点对准 Dock 的 Stack 图标，Dock 放大冻结、不漂移
- [ ] 标签不重叠截断，文件图标按类型正确

### dock-stack-grid.png — Downloads Stack 网格
- [ ] 玻璃卡 4 列 tile，卡圆角/玻璃与菜单一致
- [ ] 排序为日期（默认 `dock-stack-sort=date-added`），文件名可读

### window-app.png — 真实应用窗口（960×620 @ 240,140）
- [ ] 窗口四角 14px 统一圆角，阴影与圆角对齐、无双重裁剪
- [ ] 红绿灯 14px/中心距 23px，玻璃高光（左上亮斑 + 上亮下暗），非活动时变灰
- [ ] 工具栏为统一栏面（深 `rgba(32,34,41,0.82)`），按钮 7px 圆角矩形而非胶囊群
- [ ] 若应用有侧边栏：贴边着色面、方角、右侧 1px 分隔线，图标无单色染色（symbolic 字形本身仍单色属已知限制）
- [ ] 标题/正文字号层级 13/12/11，Inter 渲染无缺字

### green-panel.png — 绿灯长按面板
- [ ] 面板锚在绿灯下方，玻璃菜单样式（圆角 14、最小宽 184）
- [ ] 三组齐全：Move & Resize（Left/Right/Top/Bottom）、Fill & Arrange（Fill、Left & Right、Left & Quarters、Quarters）、Full Screen（Entire Screen ⌃⌘F、Left/Right of Screen）
- [ ] 组标题 11px/600 灰字，项 hover 蓝 `#0a84ff`

### green-panel-option.png — 绿灯面板 Option 变形
- [ ] Move & Resize 变四角（Top Left/Right、Bottom Left/Right）
- [ ] Fill 变 Center，Arrange 变 Right & Left / Right & Quarters
- [ ] 面板位置/宽度与普通版一致，无跳动

### qt-sample.png — Qt 配色样例（qt6ct/qt5ct 窗口）
- [ ] 窗口底色 `#1c1d21`、文本 `#ededed`、选中/高亮 `#3f638b`、强调 `#0a84ff`（深色方案）
- [ ] Fusion 样式、字体 Inter 10、图标主题跟随 session 设置
- [ ] 与 GTK 窗口并排看色温一致；装饰仍为系统/Qt 自绘（无红绿灯属平台限制，不算失败）
- [ ] SKIP 时手动验：装 qt6ct 后在真实 XDE 会话打开任一 Qt 应用核对上表数值

### osd-segments.png — OSD 分段刻度
- [ ] 底部居中玻璃胶囊高 52px、圆角 999、底距约 96px（Dock 上方）
- [ ] 16 段刻度：音量 0.5 时亮 8 段、暗 8 段（段 8×12px、间距 2px、圆角 2.5px，暗段白 26%）
- [ ] 图标 22px 在左，无文字标签
- [ ] SKIP 时手动验：真实会话按音量键看分段填充与静音态（全暗 + 图标变淡）

### opaque.png — 降低透明度 + 紧凑档
- [ ] 玻璃变实色（reduce-transparency Opaque），文字对比度充足
- [ ] 紧凑 profile 几何收紧但布局不破；reduce-motion 下无动画残留帧

### lock-screen.png — 锁屏形态
- [ ] 大时钟居中（900px 高 → 约 95px/700），日期 20px/600 在时钟**上方**
- [ ] 头像 72×72 圆形、用户名 17px/600、密码框 264×36 玻璃胶囊
- [ ] 底部睡眠/重启/关机行：48px 玻璃圆钮 + 标签，底距 44px
- [ ] 壁纸模糊（radius 42、brightness 0.72）均匀，无未模糊条带
- [ ] SKIP（headless 截不到）时手动验：真实会话锁屏逐项核对，并确认解锁后形态清理干净、再次锁屏仍在
- [ ] GDM 登录界面仍是 Ubuntu 的——已知做不到，不算失败

### matrix-*.png — 背景矩阵（XDE_MATRIX=1）
- [ ] black/white/blue 纯色与 dark/light 壁纸下，菜单（0–6 全七个）、启动器、控制中心、通知中心、Spotlight 玻璃都可读
- [ ] 白底下玻璃不洗白文字，黑底下不高光过曝；菜单栏墨色随背景翻转
- [ ] `*-solid`（reduce-transparency）各背景下为实色

## 失败时记录什么

回报问题时附上，缺了很难定位：

1. `manifest.tsv` 全文 + 失败场景名与状态（PASS/FAIL/SKIP），SKIP 附原因行。
2. `shell.log` 中对应时段的报错（脚本已 grep `JS ERROR|St-WARNING|FATAL bootstrap|Gjs-CRITICAL`）。
3. 失败场景的 PNG（有则附；没有说明文件缺失），以及 `window-app.log` / `qt-sample.log`（样例应用场景）。
4. 版本与环境：`gnome-shell --version`、Mutter 版本、显示缩放（100%/125%/…）、GPU/驱动。
5. 三个默认键的实际值：`dconf read /org/xde/desktop/window-corner-radius`（及 dock 两键），
   确认不是旧 profile 覆盖（见上文 reset）。
6. 单场景复现命令：`XDE_ONLY=<scene> bash tests/visual27.sh` 是否稳定复现。
7. 与 macOS 27 的差异描述尽量量化：期望 px/颜色 vs 实际 px/颜色（截图上量），不要只写「感觉不对」。

## 静态图验不了、需手动过的项

- [ ] Dock 放大手感：指针跟踪、邻居挤压平滑、tooltip 跟随、预览/右键时冻结恢复；放大图标不被上层窗口遮挡
- [ ] Gel 果冻形变五应用点（Dock 图标/CC 圆形 toggle/菜单栏两图标/启动器图标/绿灯）按住拉伸、松手回弹不卡住
- [ ] Softness 三档（0 / 0.5 / 1）下通知滑入、Spotlight 扇出、Gel 回弹；s=1 通知过冲是否过头；关闭类动画不回弹
- [ ] tint 滑杆拖动连续生效、两端观感、Dock 图标不发灰、reduce-transparency 时滑杆无效
- [ ] 菜单 scrub、Edit 快捷键转发（浏览器/编辑器/Nautilus/终端）、help URI 跳转
- [ ] 深浅即时切换：运行中 GTK/Qt/Electron 应用是否跟随；壁纸双版联动；自定义壁纸不被覆盖
- [ ] 绿灯单击全屏 / Option+单击 Fill / 长按面板三条路径；全屏 Space 与菜单栏/Dock 滑出时机
- [ ] reduce-motion 下 Gel 不形变、弹簧直达终点
