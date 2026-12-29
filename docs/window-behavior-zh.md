# 窗口行为（对标 macOS 27）

全屏与最大化行为按 macOS 15 起、27 沿用的窗口平铺模型实现
（`shell/src/compositor/windowTiling.ts` + 纯逻辑 `windowState.ts`）。

## 绿灯按钮

- 单击：进入全屏，窗口占独立 Space（专用工作区），菜单栏与 Dock 隐藏，
  指针移到顶边/底边滑出。
- Option（Alt）+ 单击：Fill 开关——填满菜单栏与 Dock 之外的可见区域，
  再按一次恢复之前尺寸。
- 悬停约 0.65 秒或长按：弹出平铺面板（Move & Resize / Fill & Arrange /
  Full Screen）；按住 Option 时面板原地变形（半屏→四角、Fill→Center、
  左右安排翻侧）。
- 全屏中单击绿灯或 Window > Exit Full Screen 退出，恢复进入前的
  排列（Fill/平铺/普通几何精确还原）。
- 控制中心 Edit 抽屉可把绿灯单击改回 Zoom（旧 GNOME 最大化语义）。

## Fill / Zoom / Center / 平铺

- Fill 与 Zoom 在 XDE 中同为填满可见区域（保留 14px 圆角与标题栏）；
  macOS 的 Zoom 是按应用内容定尺寸，Wayland 无此协议，无法逐应用实现。
- Move & Resize：左右/上下半屏、四角四分之一；Fill & Arrange 可一次
  排列 2–4 个窗口（Left & Right、Left & Quarters、Quarters 等）。
- 平铺窗口默认带 6px 间隙（macOS “Tiled windows have margins”），
  控制中心可关。
- Return to Previous Size 精确恢复平铺/Fill 前的位置与尺寸，
  tile→fill→restore 链不丢失原始几何。

## 拖拽

- 拖到左/右边缘：半屏；角落：四分之一；顶部菜单栏：Fill。松手落位，
  带玻璃预览框。
- 按住 Option 拖拽：在更宽的区域（外侧三分之一）就出现预览，
  这是 macOS 的加速平铺，不是绕过；想取消平铺，把窗口拖离边缘再松手。
- 从平铺状态拖走：窗口恢复平铺前尺寸并跟随光标。

## 快捷键

PC 键盘没有 Globe/Fn 键，macOS 的 Fn+Control 系映射为 Ctrl+Alt：

| 动作 | macOS | XDE |
| --- | --- | --- |
| 全屏进/出 | Control+Command+F | Ctrl+Super+F |
| 左/右/上/下半屏 | Fn+Control+方向键 | Ctrl+Alt+方向键 |
| 双窗安排 | Fn+Control+Shift+方向键 | Ctrl+Alt+Shift+方向键 |
| Fill | Fn+Control+F | Ctrl+Alt+F |
| Center | Fn+Control+C | Ctrl+Alt+C |
| Return to Previous Size | Fn+Control+R | Ctrl+Alt+R |
| 四角 | 无默认键 | Ctrl+Alt+U/I/J/K（XDE 扩展） |

Super+方向键保留为旧习惯入口（左/右半屏、上 Fill、下恢复）。
快捷键经 Mutter keybinding 注册（schema 键 `window-*-shortcut` 可改），
session 默认清除了冲突的内置绑定（toggle-tiled-left/right、
maximize/unmaximize、Ctrl+Alt 方向键切工作区）。
Esc 不是 macOS 的系统级全屏退出键，XDE 也不拦截：应用内 Esc
（视频层、游戏菜单）保持原样，退出全屏用绿灯、菜单或 Ctrl+Super+F。

## 标题栏双击

默认 Zoom，可在控制中心改为 Fill / Minimize / None
（`titlebar-double-click-action`，同步到 Mutter 的
`action-double-click-titlebar`）。

## Split View 与多显示器

- 绿灯面板 Full Screen > Left/Right of Screen 进入分屏：窗口占半屏
  全高，再从列表选第二个窗口占另一半。Mutter 不能让两个窗口同时带
  fullscreen 标志，因此分屏时菜单栏保持可见，这是与 macOS 的主要差异。
- 全屏只占所在显示器并进入专用工作区；Dock 只在主屏全屏时隐藏，
  副屏全屏不影响主屏 Dock 与菜单栏。GNOME 工作区横跨所有显示器，
  与 macOS “Displays have separate Spaces” 不完全等价。
