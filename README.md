# 云端翻译 · Cloud Translate

一个赛博科技蓝风格的跨平台桌面应用骨架，按「翻译工作台 + 应用中心」的组织方式搭建。基于 Electron，界面使用原生 HTML / CSS / JavaScript，无需前端构建步骤；打包流程可直接产出 Windows 安装包。

![概览（赛博深色）](preview/01-home-dark.png)

## 功能概览

- **赛博视觉体系**：科技蓝霓虹配色、背景网格与扫描线、卡片四角 HUD 标记、发光边框、等宽 HUD 标签
- **无边框窗口 + 自定义标题栏**：最小化 / 最大化 / 关闭通过 IPC 控制，支持拖拽与双击最大化
- **五个页面**：概览、应用中心、组件、设置、关于
- **快速翻译工作区**：源/目标语言切换、字数统计、译文输出、复制（当前为演示结果，接入真实引擎只需替换 `translate()`）
- **应用中心**：搜索 + 分类筛选（含独立的“通讯”分类）、3 个通讯应用卡片（WhatsApp、Signal、Telegram）、安装进度模拟与已安装计数；默认开启模拟测试模式，点击已安装应用的“打开”会通过主进程 IPC 返回模拟启动结果
- **自动更新提示**：设置中的“自动检查更新”默认开启；版本号变化后启动自动显示更新提示，点击“立即更新”从 GitHub Releases 下载并启动新版安装程序
- **GitHub Releases 更新**：客户端连接 `bhnj06442-collab/cloud-translate` 的 GitHub Releases API，自动读取最新版本，下载 `CloudTranslate-Setup-x.y.z.exe` 并启动安装程序
- **通讯应用打开**：安装完成后点击“打开”会通过主进程 IPC 在云端翻译窗口内嵌 WhatsApp Web、Telegram Web 或 Signal 官方页面，不再跳转系统浏览器；应用中心的安装本身仍为本地模拟
- **主题系统**：赛博深色 / 冰川浅色 / 跟随系统，5 种霓虹主题色，背景网格与动效开关，偏好本地持久化
- **安全隔离**：开启 `contextIsolation`，渲染进程只能通过 `preload.js` 暴露的白名单接口调用系统能力

## 目录结构

```
cloudtranslate/
├─ main.js                 主进程：窗口、菜单、IPC
├─ preload.js              安全桥接层（contextBridge）
├─ src/
│  ├─ index.html           界面结构（五个页面）
│  ├─ styles.css           赛博主题变量与全部样式
│  └─ renderer.js          交互逻辑（路由、主题、翻译、应用中心）
├─ assets/                 应用图标
├─ build/
│  ├─ build-win.js         Windows 打包脚本
│  ├─ make-assets.py       生成图标与安装器位图
│  ├─ preview.js           界面截图脚本（构建期验证）
│  ├─ icon.ico             Windows 图标
│  └─ installer/
│     ├─ installer.nsi     NSIS 安装器脚本
│     ├─ welcome.bmp       安装向导左侧图
│     └─ header.bmp        安装向导顶部图
└─ dist/                   打包产物
```

## 本地开发

```bash
npm install
npm start          # 启动应用
```

## 打包 Windows 安装包

```bash
npm run dist:win
```

脚本会依次完成：下载对应版本的 Electron Windows 运行时 → 组装 `CloudTranslate.exe + resources/app` → 用 `resedit` 写入图标与版本信息（纯 JS，无需 Wine）→ 调用 `makensis` 生成安装包 → 额外产出免安装 zip。

产物位于 `dist/`：

| 文件 | 说明 |
| --- | --- |
| `CloudTranslate-Setup-1.0.20.exe` | 安装包，安装到 `C:\Program Files\CloudTranslate`，创建桌面 / 开始菜单快捷方式，可从「应用和功能」卸载 |
| `CloudTranslate-1.0.20-win64-portable.zip` | 免安装版，解压后双击 `CloudTranslate.exe` 直接运行 |

> 构建依赖：Node.js 18+、`makensis`（Linux 上 `apt install nsis`）、`unzip` / `zip`。GitHub Releases 更新需要联网；离线时应用仍可正常启动。

## 如何继续扩展

- **新增页面**：在 `src/index.html` 的 `<main class="content">` 内加一个 `<section class="page" id="page-xxx">`，侧边栏加 `data-page="xxx"` 按钮，并在 `renderer.js` 的 `PAGE_TITLES` 里登记标题。
- **接入真实翻译**：替换 `renderer.js` 中的 `translate()`，把 `DEMO_RESULT` 换成 API 调用（建议通过 `preload.js` + `ipcMain` 走主进程请求，避免渲染层直接暴露密钥）。
- **增删应用中心的卡片**：编辑 `renderer.js` 顶部的 `APPS` 数组，字段包括 `name / version / category / desc / tags / rating / size / glyph / status`；当前通讯应用为展示与安装入口，安装逻辑仍是本地模拟。
- **改配色 / 光效**：集中在 `src/styles.css` 顶部的 `:root` 与 `html[data-theme]`、`html[data-accent]` 变量里。
- **新增系统能力**：在 `preload.js` 暴露方法，在 `main.js` 用 `ipcMain.handle` 实现，界面侧通过 `window.hello.xxx()` 调用。
- **换图标**：修改 `build/make-assets.py` 后重新生成，会同时更新 `assets/icon.png`、`build/icon.ico` 与安装器位图。
- **改版本号**：修改 `package.json` 的 `version`，安装包文件名与注册表版本会自动跟随。

## 已知说明

- 安装包未做代码签名，Windows SmartScreen 首次运行可能提示「未知发布者」，点击「更多信息 → 仍要运行」即可。
- 应用体积主要来自 Electron 运行时（安装后约 270 MB），安装包压缩后约 78 MB。
- 翻译结果、应用安装与通讯应用“打开”目前都是本地演示逻辑，不会下载、启动真实第三方应用或发起网络请求；每次启动应用时模拟测试模式默认开启。
