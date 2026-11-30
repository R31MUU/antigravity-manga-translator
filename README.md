# Manga Translator UI (Zero-API + Pixiv) — Antigravity 插件

将本地开源漫画翻译工具 [hgmzhn/manga-translator-ui](https://github.com/hgmzhn/manga-translator-ui) 与 **Pixiv 作者/作品/漫画系列下载** 以 **零外部 API、无自定义 Agent、无常驻 MCP** 的方式接入 Antigravity。

```text
Pixiv 链接 / 本地漫画目录
   │
   ├─► [本地脚本] pixiv-fetch.mjs（礼貌拉取原图，同作者自动归档共享术语表）
   ├─► [本地 GPU] manga-translator-ui（文字检测 + 混合 OCR 提取极简纯文本）
   ├─► [AGY 默认 Agent] 1× 通道整话纯文本翻译 + OCR 纠错 + 跨话 glossary.json
   └─► [本地 GPU] manga-translator-ui（LaMa 消字修复 + 中文气泡智能排版嵌字）
```

---

## 一键傻瓜式安装（推荐）

无需手动敲命令！直接复制下面这段提示词粘贴发给 **Antigravity**，它会自动拉取本插件、体检你的电脑、**自动抓取本机已安装的 `manga-translator-ui`（没装过则在确认后自动下载配置）**、装好漫画字体并完成验收：

```text
请帮我安装并配置开源漫画翻译插件 https://github.com/R31MUU/antigravity-manga-translator 。
请克隆到我的 Antigravity 插件目录，并严格按照仓库中的 SETUP_PROMPT.md 自动体检环境、复用本机已有或自动下载安装 manga-translator-ui 与推荐中文字体，需要确认路径/字体时再向我提问。
```

> **安全说明**：自动下载 GB 级依赖前一定会先向你确认盘符与路径；所有本地配置保存在被 `.gitignore` 忽略的 `local-config.json` 中，绝不会上传或回显你的 Cookie。

---

## 核心特性

- **傻瓜式自举安装（`v1.3.0` 新增）**：内置零依赖 `setup-wizard.mjs`，自动识别 NVIDIA GPU / 剩余磁盘空间 / 代理环境，**已装过 `manga-translator-ui` 自动抓取路径不重复下载**，未装过自动拉取官方最新 Release、断点续传、合并解压并自动清理安装包。
- **0 外部 API Key**：文本检测、OCR、消字修复、嵌字渲染全在本地 GPU/CPU 运行，语义翻译直接复用 Antigravity 默认 Agent。
- **极低配额消耗（1× 通道 + 5 Calls 闭环）**：
  - 不含 `agents/`（避开自定义 Agent 4× 配额乘数），不含 `mcp_config.json`（省常驻 schema 占用）。
  - 下载 + OCR 一步合并、小篇幅自动内联原文与术语表，单篇或短漫批处理全程仅需 **~5 次模型调用**，且默认**不向对话喂原图**。
- **混合 OCR 与汉化组级排版预设**：
  - 默认 `default + 48px + secondary_ocr: mocr` 混合兜底（也可自由切换 `ctd` / `mocr`）。
  - 内置开源免费漫画字体一键安装（**狮尾圆体 Medium**、**霞鹜漫黑**，或使用系统自带字体），支持行距、描边、自动优化换行与去除行尾冗余标点。
- **Pixiv 一条龙 + 跨话术语统一**：支持作者主页、单篇/多篇作品、漫画系列下载；同一作者自动共享父目录 `glossary.json`。
- **零外部 npm 依赖**：纯 Node.js ESM 原生实现，附 3 套离线单元测试。

---

## 手动安装与初始化（进阶）

如果你更习惯手动部署，只需 3 步（前置条件：**Node.js 18+** 与 **Git**）：

### 1. 克隆到 Antigravity 插件目录

**Windows (PowerShell)**：
```powershell
git clone https://github.com/R31MUU/antigravity-manga-translator.git "$env:USERPROFILE\.gemini\config\plugins\manga-translator"
```

**macOS / Linux**：
```bash
git clone https://github.com/R31MUU/antigravity-manga-translator.git ~/.gemini/config/plugins/manga-translator
```

### 2. 运行安装向导（或手工绑定已有路径）

```powershell
cd "$env:USERPROFILE\.gemini\config\plugins\manga-translator"

# 1) 体检环境并扫描本机已安装的 manga-translator-ui
node skills/manga-translate/scripts/setup-wizard.mjs inspect

# 2) （如本机尚未安装，Windows 可自动下载官方最新便携包）
node skills/manga-translate/scripts/setup-wizard.mjs install-mtu --dir "D:\manga-translator-ui" --mode auto

# 3) 一键下载推荐开源漫画字体（可选: swei / lxgw / both / system）
node skills/manga-translate/scripts/setup-wizard.mjs install-font --mtu-dir "D:\manga-translator-ui" --preset swei

# 4) 写入默认混合 OCR + 排版预设并验收
node skills/manga-translate/scripts/setup-wizard.mjs finalize --mtu-dir "D:\manga-translator-ui" --font-preset swei
```

> 也可直接参考 [local-config.example.json](local-config.example.json) 创建 `local-config.json`（其中 `"proxy": "auto"` 会自动读取环境变量与 Windows 系统代理，也可设为 `"direct"` 强制直连）。

### 3. （可选）配置 Pixiv 登录 Cookie（仅需访问登录可见 / R-18 作品时）

为防止凭证泄露，请**在本地终端直接运行**（不要粘贴到聊天窗口）：

```powershell
node skills/manga-translate/scripts/pixiv-fetch.mjs config --phpsessid "<从浏览器 Cookie 复制的 PHPSESSID>"
```

清除保存的 Cookie：
```powershell
node skills/manga-translate/scripts/pixiv-fetch.mjs config --clear-cookie
```

---

## 日常使用示例

在 Antigravity 对话中直接用自然语言调用：

- **列出作者作品**：`看看这个 Pixiv 作者最新的 10 篇漫画：https://www.pixiv.net/users/123456`
- **单篇下载并翻译**：`下载并翻译 https://www.pixiv.net/artworks/98765432`
- **批量短漫（更省配额）**：`把 Pixiv 作者 123456 最新的 3 篇漫画下载下来并翻译成简体中文`
- **翻译本地漫画目录**：`把 D:\Manga\第01话 翻译成简体中文（同时导出 PSD）`

---

## 运行离线测试

```powershell
node skills/manga-translate/scripts/test-bridge.mjs
node skills/manga-translate/scripts/test-pixiv.mjs
node skills/manga-translate/scripts/test-setup.mjs
```

---

## 目录结构

```text
antigravity-manga-translator/
├── plugin.json                      # Antigravity 插件清单（零 Agent、零 MCP）
├── SETUP_PROMPT.md                  # 傻瓜式自动安装 SOP（供 Agent 执行）
├── local-config.example.json        # 本地配置示例模板（脱敏）
├── .gitignore                       # 强制忽略 local-config.json 与日志
├── LICENSE                          # MIT License
├── README.md
└── skills/
    └── manga-translate/
        ├── SKILL.md                 # Antigravity 技能 SOP（5 Calls 省配额工作流）
        └── scripts/
            ├── setup-wizard.mjs     # 傻瓜式环境体检、自动装依赖与配字体脚本
            ├── mtu-bridge.mjs       # manga-translator-ui 本地批处理桥接脚本
            ├── pixiv-fetch.mjs      # Pixiv 作者/作品/系列礼貌下载脚本
            ├── test-setup.mjs       # 安装向导离线单元测试
            ├── test-bridge.mjs      # 桥接脚本离线单元测试
            └── test-pixiv.mjs       # Pixiv 解析与代理离线单元测试
```

---

## 合规与致谢

- 本插件仅调用本地视觉引擎及 Pixiv 公开接口 / 用户自行提供的合法会话，严禁用于绕过付费墙、访问限制或高频暴力抓取；请尊重原作者版权，仅限个人学习与欣赏。
- 底层本地漫画检测、OCR、消字与排版能力来自开源项目 [hgmzhn/manga-translator-ui](https://github.com/hgmzhn/manga-translator-ui)。
- 推荐开源免费字体：[狮尾圆体 (Swei Gothic)](https://github.com/max32002/swei-gothic) 与 [霞鹜漫黑 (LXGW Marker Gothic)](https://github.com/lxgw/LxgwMarkerGothic)（均采用 SIL OFL 开源协议）。
