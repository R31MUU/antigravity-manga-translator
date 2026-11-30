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

## 核心特性

- **0 外部 API Key**：文本检测、OCR、消字修复、嵌字渲染全在本地 GPU/CPU 运行，语义翻译直接复用 Antigravity 默认 Agent。
- **极低配额消耗（1× 通道 + 5 Calls 闭环）**：
  - 不含 `agents/`（避开自定义 Agent 4× 配额乘数），不含 `mcp_config.json`（省常驻 schema 占用）。
  - 下载 + OCR 一步合并、小篇幅自动内联原文与术语表，单篇或短漫批处理全程仅需 **~5 次模型调用**，且默认**不向对话喂原图**。
- **混合 OCR 与汉化组级排版预设**：
  - 支持 `default` / `ctd` 检测器与 `48px` / `mocr`（`manga-ocr`）独立或混合兜底模式（推荐 `default + 48px + secondary_ocr: mocr`）。
  - 支持持久化配置中文字体（如狮尾圆体、霞鹜漫黑、思源黑体/宋体）、行距、描边、自动优化换行与去除行尾冗余标点，并自动覆写工程 JSON 中的旧默认字体。
- **Pixiv 一条龙 + 跨话术语统一**：支持作者主页、单篇/多篇作品、漫画系列下载；同一作者自动共享父目录 `glossary.json`。
- **零外部 npm 依赖**：纯 Node.js ESM 原生实现，附离线单元测试。

---

## 环境前提

1. **Node.js 18+**（运行零依赖桥接与下载脚本）
2. **本地安装 [hgmzhn/manga-translator-ui](https://github.com/hgmzhn/manga-translator-ui)**（Windows 推荐直接下载官方 CUDA 发布便携包，解压即可用）
3. **（可选）中文字体**：将喜欢的 `.ttf/.otf` 漫画字体放入 `<manga-translator-ui>/fonts/`，推荐开源免费商用字体：
   - **狮尾圆体**（`Swei Gothic CJK SC`）：温和圆润，适合日常/同人漫
   - **霞鹜漫黑**（`LXGW Marker Gothic`）：微手写圆黑体，漫画感极强
   - **思源黑体 / 思源宋体**（`Noto Sans SC::Medium` / `Noto Serif SC::SemiBold`）：标准汉化组 / 单行本风格

---

## 安装与初始化

### 1. 克隆到 Antigravity 插件目录

**Windows (PowerShell)**：
```powershell
git clone https://github.com/R31MUU/antigravity-manga-translator.git "$env:USERPROFILE\.gemini\config\plugins\manga-translator"
```

**macOS / Linux**：
```bash
git clone https://github.com/R31MUU/antigravity-manga-translator.git ~/.gemini/config/plugins/manga-translator
```

### 2. 绑定本地 `manga-translator-ui` 并配置推荐预设

```powershell
cd "$env:USERPROFILE\.gemini\config\plugins\manga-translator"

# 1) 绑定本地 manga-translator-ui 目录并开启推荐混合 OCR
node skills/manga-translate/scripts/mtu-bridge.mjs config --mtu-dir "D:\manga-translator-ui" --target-lang CHS --use-gpu true --detector default --ocr 48px --hybrid-ocr true --secondary-ocr mocr

# 2) 配置喜欢的漫画字体与排版优化（可换为你本机已安装的字体名）
node skills/manga-translate/scripts/mtu-bridge.mjs config --font-family "Swei Gothic CJK SC" --layout-mode balloon_fill --center-in-bubble true --optimize-line-breaks true --remove-linebreak-punctuation true --line-spacing 1.08 --stroke-width 0.06

# 3) 运行环境自检
node skills/manga-translate/scripts/mtu-bridge.mjs doctor
```

> 也可直接参考 [local-config.example.json](local-config.example.json) 创建 `local-config.json`（已被 `.gitignore` 忽略，不会被提交）。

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
```

---

## 目录结构

```text
manga-translator/
├── plugin.json                      # Antigravity 插件清单（零 Agent、零 MCP）
├── local-config.example.json        # 本地配置示例模板（脱敏）
├── .gitignore                       # 强制忽略 local-config.json 与日志
├── LICENSE                          # MIT License
├── README.md
└── skills/
    └── manga-translate/
        ├── SKILL.md                 # Antigravity 技能 SOP（5 Calls 省配额工作流）
        └── scripts/
            ├── mtu-bridge.mjs       # manga-translator-ui 本地批处理桥接脚本
            ├── pixiv-fetch.mjs      # Pixiv 作者/作品/系列礼貌下载脚本
            ├── test-bridge.mjs      # 桥接脚本离线单元测试
            └── test-pixiv.mjs       # Pixiv 解析与下载离线单元测试
```

---

## 合规与致谢

- 本插件仅调用本地视觉引擎及 Pixiv 公开接口 / 用户自行提供的合法会话，严禁用于绕过付费墙、访问限制或高频暴力抓取；请尊重原作者版权，仅限个人学习与欣赏。
- 底层本地漫画检测、OCR、消字与排版能力来自开源项目 [hgmzhn/manga-translator-ui](https://github.com/hgmzhn/manga-translator-ui)。
