# Manga Translator UI (Zero-API + Pixiv) — 跨端 Agent 漫画翻译插件 / Skill

将本地开源漫画翻译工具 [hgmzhn/manga-translator-ui](https://github.com/hgmzhn/manga-translator-ui) 与 **Pixiv 作者/作品/漫画系列下载** 以 **零外部翻译 API、无自定义 Agent、无常驻 MCP** 的轻量方式接入你的 AI Agent。

**原生兼容多端 Agent Harness**：**Antigravity** · **OpenAI Codex** · **DeepSeek Harness (`dsh`)** · **Claude Code**（同机多端自动共享本地环境与配置）。

```text
Pixiv 链接 / 本地漫画目录
   │
   ├─► [本地脚本] pixiv-fetch.mjs（礼貌拉取原图，同作者自动归档共享术语表）
   ├─► [本地 GPU] manga-translator-ui（文字检测 + 混合 OCR 提取极简纯文本）
   ├─► [当前 Agent] 整话纯文本翻译 + OCR 纠错 + 跨话 glossary.json（不喂原图）
   └─► [本地 GPU] manga-translator-ui（LaMa 消字修复 + 中文气泡智能排版嵌字）
```
推荐使用主力模型中等思考强度。

> **宿主推荐说明**：目前仅针对 **Antigravity** 与 **OpenAI Codex** 做了专项省配额、动态等待与防截断优化；**DeepSeek Harness (`dsh`)** 与 **Claude Code** 虽可按通用 Skill 运行，但实际使用可能会消耗更多 Token，**推荐优先使用 Codex 或 Antigravity**。

---

## 一键傻瓜式安装（全平台通用）

无需手动敲命令！直接复制下面这段提示词，粘贴发给你的 **Antigravity / Codex / DeepSeek Harness (`dsh`) / Claude Code**，它会自动拉取本项目、注册到你当前平台的技能目录、**自动抓取本机已安装的 `manga-translator-ui`（没装过则在确认后自动按显卡驱动下载配置）**、装好漫画字体并完成验收：

```text
请帮我安装并配置开源漫画翻译技能 https://github.com/R31MUU/antigravity-manga-translator 。
请根据我当前使用的 Agent 平台按仓库中的 SETUP_PROMPT.md 自动完成拉取与技能注册、体检本机环境、复用已有或自动下载安装 manga-translator-ui 与推荐中文字体，需要确认路径/字体时再向我提问。
```

> **安全说明**：自动下载 GB 级依赖前一定会先向你确认盘符与路径；本地配置保存在被 `.gitignore` 忽略的 `local-config.json`（或 `~/.config/manga-translator-skill/local-config.json`）中，绝不会上传或回显你的 Cookie。

---

## 核心特性

- **四端通吃 + 同机共享配置（`v1.4.0` 新增）**：
  - 支持 Antigravity 插件目录（`~/.gemini/config/plugins/manga-translator`）以及 Codex / DeepSeek Harness (`dsh`) / Claude Code 独立 Skill 目录（`~/.agents/skills/` 等），内置 `setup-wizard.mjs link-skill` 一键注册；
  - 配合 **DeepSeek Harness (`dsh`)** 做日译中整话纯文本翻译，二次元口语自然度极高且成本极低。
- **傻瓜式自举安装**：内置零依赖 `setup-wizard.mjs`，自动识别 NVIDIA GPU / 驱动 CUDA 上限 / 剩余磁盘空间 / 代理环境，**已装过 `manga-translator-ui` 自动抓取路径不重复下载**，未装过自动拉取官方兼容便携包、断点续传并自动清理临时压缩包。
- **0 外部翻译 API Key & 极低配额消耗**：
  - 不含 `agents/`（避开 Antigravity 自定义 Agent 4× 配额乘数），不含 `mcp_config.json`。
  - 下载 + OCR 一步合并、小篇幅自动内联原文与术语表，单篇或短漫批处理全程仅需 **~5 轮调用**，且默认**不向对话喂原图**。
- **混合 OCR 与汉化组级排版预设**：
  - 默认 `default + 48px + secondary_ocr: mocr` 混合兜底（也可自由切换 `ctd` / `mocr`）。
  - 内置开源免费漫画字体一键安装（**狮尾圆体 Medium**、**霞鹜漫黑**，或系统自带字体），支持行距、描边、自动优化换行与去除行尾冗余标点。
- **工程化大规模批处理流水线（`v1.5.0` 新增，`v1.6.0` 升级）**：
  - 面向 **20 ~ 300+ 篇**的系列/作者全集，内置 `batch-pipeline.mjs` 实现**冷热解耦**：防风控下载、GPU 分桶 OCR/渲染（每桶 ~60 页单次加载模型，大幅削减冷启动与 8GB 显存压力）、自动 QA 门禁（拦截漏翻、缺项与假名残留）全部纯本地 0 Token 运行。
  - 按 **14.5 KB UTF-8 / 12,000 字 / 450 气泡**（默认）合并待翻批次，滚动维护 `glossary.json`，天然避开读文件体积截断。Agent 可用 `start --series <系列ID>`、`--user <UID>`、`--artworks <ID列表>` 或 `--id-file <编号清单> --range 1-30` 建单、启动后台并等待首个事件，用 `submit --wait-ms auto`（原生支持紧凑二维数组、页级数组、ID 字典及源文件同款 `works` 数组译文，省略 `--translated` 自动读取批次默认路径）提交译文并等待下一项。`wait-window` 与 `batch_ready.submitWaitMs` 按处理进度提供动态软上限等待窗口。完整事件 JSON 默认 ≤9 KB UTF-8（可用 `--inline-max-bytes` 调整，如 Codex 可设为 `24000`）时直接内联返回原文和术语表，超限时按返回的 `sourcePath` 读取；`done` 事件自动附带原图与成品页数校验。疑难气泡可用 `preview` 生成局部 JPEG。新系列默认保存到 `_batch/series_<系列ID>/manifest.json`，指定作品清单保存到 `_batch/artworks_<hash>/manifest.json`，可用 `start --manifest <路径>` 恢复。
- **规范统一归档结构**：自动整理为 `Manga/<作者名>_<UID>/{原图/<作品名>_<ID>, 中文翻译/<作品名>_<ID>-translated, glossary.json}`，无套娃子目录、无空目录残留。
- **零外部 npm 依赖**：纯 Node.js ESM 原生实现，附 4 套离线单元测试。

---

## 手动安装与初始化（进阶）

前置条件：**Node.js 18+** 与 **Git**。

### 1. 克隆并注册技能

**Antigravity（整仓即插件）**：
```powershell
git clone https://github.com/R31MUU/antigravity-manga-translator.git "$env:USERPROFILE\.gemini\config\plugins\manga-translator"
```

**OpenAI Codex / DeepSeek Harness (`dsh`) / Claude Code**：
```bash
git clone https://github.com/R31MUU/antigravity-manga-translator.git ~/.config/antigravity-manga-translator
# 注册到 ~/.agents/skills/manga-translate（Codex 与 dsh 通用；Claude Code 用 --target claude；全平台用 --target all）
node ~/.config/antigravity-manga-translator/skills/manga-translate/scripts/setup-wizard.mjs link-skill --target agents
```

重复注册已有的独立副本时，安装器会保留副本中的本地文件。更新涉及覆盖时，命令返回的 `backupPath` 指向完整旧副本。已同步的副本可重复注册。

### 2. 运行安装向导（体检 → 安装依赖 → 配字体 → 验收）

```powershell
# 1) 体检环境并自动抓取本机已安装的 manga-translator-ui
node skills/manga-translate/scripts/setup-wizard.mjs inspect

# 2) （如本机尚未安装，Windows 可自动下载官方兼容便携包）
node skills/manga-translate/scripts/setup-wizard.mjs install-mtu --dir "D:\manga-translator-ui" --mode auto

# 3) 一键下载推荐开源漫画字体（可选: swei / lxgw / both / system）
node skills/manga-translate/scripts/setup-wizard.mjs install-font --mtu-dir "D:\manga-translator-ui" --preset swei

# 4) 写入默认混合 OCR + 排版预设并验收
node skills/manga-translate/scripts/setup-wizard.mjs finalize --mtu-dir "D:\manga-translator-ui" --font-preset swei
```

> 也可参考 [local-config.example.json](local-config.example.json) 配置；其中 `"proxy": "auto"` 会自动读取环境变量与 Windows 系统代理，也可设为 `"direct"` 强制直连。
>
> **Codex 沙盒提示**：若在 OpenAI Codex 默认无网沙盒中下载 Pixiv 提示连不上本地代理，请将权限切至完全访问，或在 `~/.codex/config.toml` 中启用 `[sandbox_workspace_write]` 下的 `network_access = true`。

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

在任意已接入的 Agent 对话中直接用自然语言调用：

- **列出作者作品 / 盘点未下载清单**：`看看这个 Pixiv 作者最新的 10 篇漫画：https://www.pixiv.net/users/123456` 或 `列出这个作者所有本机未下载的作品，从 001 开始编号`
- **单篇下载并翻译**：`下载并翻译 https://www.pixiv.net/artworks/98765432`
- **批量短漫（更省配额）**：`把 Pixiv 作者 123456 最新的 3 篇漫画下载下来并翻译成简体中文`
- **大规模系列/清单/全集工程化批翻（数十~数百篇）**：`用批处理流水线把 Pixiv 系列 https://www.pixiv.net/user/123456/series/789012 前 10 篇（或未下载清单前 30 篇）下载、分桶 OCR、超级批次翻译并渲染归档`

---

## 运行离线测试

```powershell
node skills/manga-translate/scripts/test-bridge.mjs
node skills/manga-translate/scripts/test-pixiv.mjs
node skills/manga-translate/scripts/test-setup.mjs
node skills/manga-translate/scripts/test-batch.mjs
```

---

## 目录结构

```text
antigravity-manga-translator/
├── plugin.json                      # Antigravity 插件清单（零 Agent、零 MCP）
├── SETUP_PROMPT.md                  # 跨端傻瓜式自动安装 SOP（供 Agent 执行）
├── local-config.example.json        # 本地配置示例模板（脱敏）
├── .gitignore                       # 强制忽略 local-config.json 与日志
├── LICENSE                          # MIT License
├── CHANGELOG.md                     # 版本更新日志
├── README.md
└── skills/
    └── manga-translate/             # 符合通用 Agent Skills 规范（可直接链接至 ~/.agents/skills/）
        ├── SKILL.md                 # 跨端省配额核心翻译工作流（瘦身常驻版）
        ├── references/
        │   └── advanced-and-troubleshooting.md  # 按需查阅的配置、Codex 等待样板与排错参考
        └── scripts/
            ├── setup-wizard.mjs     # 环境体检、跨端注册、自动装依赖与配字体脚本
            ├── mtu-bridge.mjs       # manga-translator-ui 本地批处理桥接脚本
            ├── pixiv-fetch.mjs      # Pixiv 作者/作品/系列礼貌下载脚本
            ├── batch-pipeline.mjs   # 大规模（百篇级）分桶批处理与 QA 流水线
            ├── test-setup.mjs       # 安装向导与跨端配置寻址离线单元测试
            ├── test-bridge.mjs      # 桥接脚本离线单元测试
            ├── test-pixiv.mjs       # Pixiv 解析与代理离线单元测试
            └── test-batch.mjs       # 大规模批处理状态机、分桶与 QA 单元测试
```

---

## 合规与致谢

- 本项目仅调用本地视觉引擎及 Pixiv 公开接口 / 用户自行提供的合法会话，严禁用于绕过付费墙、访问限制或高频暴力抓取；请尊重原作者版权，仅限个人学习与欣赏。
- 底层本地漫画检测、OCR、消字与排版能力来自开源项目 [hgmzhn/manga-translator-ui](https://github.com/hgmzhn/manga-translator-ui)。
- 推荐开源免费字体：[狮尾圆体 (Swei Gothic)](https://github.com/max32002/swei-gothic) 与 [霞鹜漫黑 (LXGW Marker Gothic)](https://github.com/lxgw/LxgwMarkerGothic)（均采用 SIL OFL 开源协议）。
