---
name: manga-translate
description: 使用本地 manga-translator-ui（纯本地 OCR 检测、消字修复与气泡嵌字）+ Pixiv 作者/作品下载脚本 + 当前 Agent 整话批量翻译漫画，零外部翻译 API Key，兼容 Antigravity、OpenAI Codex、DeepSeek Harness (dsh) 与 Claude Code。用户要求从 Pixiv 下载作者/作品/漫画系列并翻译、翻译本地漫画图片/文件夹、配置 manga-translator-ui 或 Pixiv 参数时触发。
---

# Manga Translator UI 零 API 整话翻译（跨端极速 4~5 Calls 省配额版）

本技能把 **Pixiv 作品下载**、**本地 `manga-translator-ui` 视觉处理**（文字检测、混合 OCR、消字修复、气泡排版嵌字）与 **当前默认 Agent 整话纯文本翻译**（上下文理解、OCR 纠错、跨话术语统一）串成一条龙，兼容 Antigravity、OpenAI Codex、DeepSeek Harness (`dsh`) 与 Claude Code。

## 硬性省配额与执行原则（必须严格遵守）

1. **全程在当前主 Agent 内执行**：不要为翻译任务派生自定义子代理（在 Antigravity 中可避免触发 4× 配额乘数，在其他 Harness 中也能避免重复上下文开销）。
2. **高效同步执行终端命令（压缩轮次）**：
   - 优先使用能够**同步等待（最长 180 秒）且具备完整宿主环境权限（能访问本机 `node`、网络与目标磁盘）**的终端执行方式。
   - 若运行在 Antigravity 且已安装 `agy-dart_fast`，单篇 ≤15 页（或短漫 ≤3 篇）的下载、`extract`、`apply --render` 优先使用 `agy-dart_fast` → `run_checks`（`timeoutSec: 180`、`concurrency: 1`、`outputMode: "full"`）；否则直接使用当前平台的终端命令工具执行。
3. **默认跳过 `doctor`**：环境已就绪时常规翻译任务**不要每次先跑 `doctor`**；仅在首次使用或 `extract` / `apply` 报错时再运行 `doctor` 排查。
4. **一步到位 + 复用内联原文（将整篇翻译压缩到 4~5 轮）**：
   - 下载并翻译 Pixiv 作品时，直接使用 `download ... --extract` **一步完成下载 + 本地 OCR**，不要拆成两轮。
   - 当返回 JSON 中 `inlined: true`（包含 `inlineSource.pages` 与 `inlineSource.glossary`）时，**直接据此翻译并写入 `agy_batch_translated.json`**，不要再多余读取原文和术语表文件；仅当 `inlined: false`（超长话）时才读取 `batchSourcePath` 与 `glossaryPath`。
   - 渲染完成后直接输出精简汇报，不要为了收尾状态再单独多占一轮工具调用。
5. **默认纯文本，不批量看原图或成品图**：不要循环读取漫画原图；**渲染完成后也不要自动调用 `view_image` 或读取输出成图做视觉检查**（会把数 MB 图像塞进上下文导致 Token 暴涨）。仅当某页 OCR 明显乱码且上下文无法推断，或用户明确要求看图检查个别页时，才读取那 1~2 张图。
6. **控制日志与安全**：桥接脚本已把完整日志写入 `manga_translator_work/agy_*.log`，切勿将完整原始日志读入上下文；严禁在对话中明文回显用户的 `PHPSESSID`。
7. **沙盒断网快速失败（严禁乱绕浏览器）**：若 `pixiv-fetch.mjs` 因沙盒网络隔离连不上本地代理或终端联网审批超时/被拒，**立即停止并明确提示用户放行终端网络权限**（例如在 Codex 切到完全访问，或在 `~/.codex/config.toml` 中设置 `[sandbox_workspace_write]` 下的 `network_access = true`），**严禁擅自调用 `computer-use`、桌面自动化或浏览器去打开/抓取 Pixiv 页面**。
8. **异步终端静等原则（防高频轮询爆 Token）**：
   - `download --extract`、`extract`、`apply --render` 需要加载本地 PyTorch/CUDA 模型并推理，**单篇正常耗时 30~90 秒**，期间会向 `stderr` 输出进度心跳。
   - 若当前平台的终端工具（如 Codex `exec_command` / `write_stdin`）在 10 秒后返回“仍在运行”，请每次**至少等待 25~30 秒（如 `yield_time_ms: 30000`）**静等其完成；**严禁 1 秒高频轮询，严禁在进程正常运行时读 `scripts/*.mjs` 源码、跑 `Get-Process`/`rg` 排查或重复启动命令**。
   - 触发本技能时**只读 `SKILL.md` 本身**，不要顺手把脚本源码全部读入上下文。
9. **严格遵守统一目录规范（禁止在工作区乱建 `work/`、`outputs/` 或重复拷贝）**：
   - 标准归档结构已由脚本内置自动处理：
     - 原图：`Manga/<作者名>_<UID>/原图/<作品名>_<ID>/001.png ...`
     - 熟肉：`Manga/<作者名>_<UID>/中文翻译/<作品名>_<ID>-translated/001.png ...`（已自动扁平化，无同名套娃层）
     - 术语表：`Manga/<作者名>_<UID>/glossary.json`
   - **除非用户明确指定自定义保存目录，否则严禁给 `pixiv-fetch.mjs` 传 `--out work`，严禁给 `mtu-bridge.mjs apply` 传 `--output outputs/...`，也严禁在渲染完成后额外拷贝一份原图或熟肉到临时 `outputs/` 目录**（直接汇报脚本生成的规范路径即可）。

---

## 脚本路径解析

三个零外部依赖脚本均位于本 `SKILL.md` 同级的 `scripts/` 目录（即 `<本技能目录>/scripts/`）：
- 翻译桥接脚本 `<BRIDGE>`：`<本技能目录>/scripts/mtu-bridge.mjs`
- Pixiv 下载脚本 `<PIXIV>`：`<本技能目录>/scripts/pixiv-fetch.mjs`
- 大规模批处理流水线 `<BATCH>`：`<本技能目录>/scripts/batch-pipeline.mjs`（≥6 篇 / 整部系列 / 作者全集必用）

> 脚本会自动定位共享的 `local-config.json`（插件模式优先读上层 `plugin.json` 同级；独立 Skill 模式如 `~/.agents/skills/manga-translate` 会自动共享已有配置或存至 `~/.config/manga-translator-skill/local-config.json`）。

---

## 标准极速执行流（全程 4~5 轮）

### 场景 A：只给了 Pixiv 作者主页且未指定哪几篇

先列出最新作品供用户挑选（若 `manga` 为 0 则改 `--type all`）：

```bash
node "<PIXIV>" list --user "<UID或主页URL>" --type manga --limit 10
```

### 场景 B：下载并翻译 Pixiv 作品 / 作者最新 N 篇 / 漫画系列

#### 第 1 步：一步下载 + 本地混合 OCR 提取

同步执行以下命令之一：

```bash
# 单篇或多篇作品（逗号分隔）
node "<PIXIV>" download --artwork "<作品URL或ID>" --extract

# 按作者下载最新 N 篇漫画（可换 --type all）
node "<PIXIV>" download --user "<UID或主页URL>" --type manga --limit 3 --extract

# 下载漫画系列
node "<PIXIV>" download --series "<系列URL或ID>" --limit 5 --extract
```

> 若用户给的是**本地漫画文件夹**（无需 Pixiv 下载），则直接执行：
> ```bash
> node "<BRIDGE>" extract --input "<漫画目录或图片路径>"
> ```
> - 检测、OCR 与渲染参数均由 `local-config.json` 决定；需要临时覆盖可附加 `--detector`、`--ocr`、`--hybrid-ocr`、`--font-family` 等参数。
> - 已有 `manga_translator_work/json/*_translations.json` 时可加 `--pack-only` 跳过 OCR。

#### 第 2 步：整话翻译 + 写入译文（按需并行更新术语表）

1. 若上一步返回了 `inlined: true` 的 `inlineSource`，**直接翻译**；若 `inlined: false`，先读取 `batchSourcePath`（及 `glossaryPath`）。
2. 结合整话上下文高质量翻译所有 `pages[].items[]`：
   - **口语化漫画台词**：贴合角色语气、情绪与漫画语境，避免机翻腔。
   - **OCR 纠错**：顺手修正明显 OCR 错字、噪点符号或边缘误识别字。
   - **拟声词与噪点**：保留自然中文拟声词/氛围词；纯无意义噪点框留空字符串 `""`。
   - **横竖排与换行**：参考 `dir`（`v` 竖排 / `h` 横排）；非必要不硬插换行（引擎会自动断句缩放），仅在明确停顿时用 `\n`。
   - **术语表维护**：仅当出现新核心专有名词/角色名时，才新建或更新作者根目录（`Manga/<作者名>_<UID>/glossary.json`，可直接参考脚本返回的 `glossaryPath`）或本地章节目录的 `glossary.json`（格式：`{ "terms": { "原文": "译文" }, "notes": [] }`）。
3. 将译文写入 `<work_root>/manga_translator_work/agy_batch_translated.json`（多篇作品时在同一轮并行写入）：
   ```json
   {
     "pages": [
       {
         "page": "001.png",
         "items": [
           { "id": 0, "dst": "喂，等等！" },
           { "id": 1, "dst": "你说什么！？" }
         ]
       }
     ]
   }
   ```

#### 第 3 步：回填译文并本地 GPU 渲染嵌字

多篇作品串行执行（防止多 GPU 进程争抢显存）：

```bash
node "<BRIDGE>" apply --input "<workDir>" --translations "<workDir>/manga_translator_work/agy_batch_translated.json" --target-lang CHS --render
```

- 可选参数：`--output "<自定义输出目录>"`（**仅在用户明确指定时传入**；默认自动落入规范目录 `Manga/<作者名>_<UID>/中文翻译/<作品名>_<ID>-translated/` 或 `<workDir>-translated`）、`--export-psd`（导出分层 PSD）、省略 `--render` 仅回填工程 JSON。

#### 第 4 步：简洁汇报结果

直接回复用户：
- 作品名称、页数、翻译气泡数、原图目录与熟肉输出目录路径；
- 如有更新 `glossary.json`，简要列出新增术语；
- 若连续翻多篇，提醒适时压缩/新开上下文（术语已持久化在本地 `glossary.json`）。

### 场景 C：大规模批量翻译（≥6 篇 / 整部漫画系列 / 作者全集 / 本地多话目录）

采用 **冷热解耦 + GPU 分桶 + 超级批次合并** 流水线（支持断点续传与自动 QA 门禁，百篇费用压降 90%+）：

1. **建单规划（自动识别并跳过本地已有原图/熟肉）**：
   ```bash
   node "<BATCH>" plan --series "<系列URL/ID>" [--order asc] [--max-works N]
   node "<BATCH>" plan --user "<作者URL/UID>" --type manga [--order asc] [--max-works N]
   node "<BATCH>" plan --local-dir "<本地作者或多话目录>"
   ```
2. **冷路径准备（0 Token：防风控下载 + 每桶 ~60 页 GPU 分桶 OCR + 打包超级批次）**：
   ```bash
   node "<BATCH>" prepare --manifest "<manifest路径>"
   ```
   > 篇数 ≥20 时建议提示用户在本地终端后台执行 `prepare` 与 `render`，避免超长等待；可随时中断重跑自动续传。
   > **同步工具时长上限**：`prepare` / `render` 每个 GPU 桶（~60 页）约需 2~4 分钟，超过 `run_checks` 的 180 秒上限。请用后台独立进程启动并把输出重定向到 `_batch/logs/`（Windows 示例：`powershell -NoProfile -Command "Start-Process -FilePath node -ArgumentList '<BATCH>','render','--manifest','<manifest路径>' -RedirectStandardOutput '<authorDir>\_batch\logs\render_stdout.json' -RedirectStandardError '<authorDir>\_batch\logs\render_stderr.log' -WindowStyle Hidden -PassThru"`），然后每隔 **60~120 秒**读取 `*_stderr.log` 尾部或 `status` 确认进度，严禁高频轮询。
3. **热路径纯文本批翻（按 `super_batch_NNN.json` 逐批推进）**：
   - 读取 `super_batch_NNN.json`（格式：`works[].pages[].t = [[id, dir, src], ...]`，已附带当前 `glossary`）。
   - 将整批译文写入对应的 `super_batch_NNN_translated.json`：
     ```json
     {
       "batchId": "super_batch_001",
       "newTerms": { "新专有名词": "中文译名" },
       "works": {
         "<workId>": {
           "001.png": { "0": "译文A", "1": "译文B" }
         }
       }
     }
     ```
   - 执行 **QA 门禁 + 术语表合并 + 拆分回填工程 JSON**：
     ```bash
     node "<BATCH>" qa-unpack --manifest "<manifest路径>" --batch super_batch_001
     ```
     若 QA 拦截漏翻/缺项/假名残留，仅修复报错条目后重跑 `qa-unpack`。每完成 3~4 批可适时 `/compact`，通过 `node "<BATCH>" status --manifest "<manifest路径>"` 秒级续跑。
4. **冷路径 GPU 分桶渲染并原子归档至 `中文翻译/<作品名>_<ID>-translated/`**：
   ```bash
   node "<BATCH>" render --manifest "<manifest路径>"
   ```
   - 如遇单篇故障：`node "<BATCH>" retry-failed --manifest "<manifest路径>"` 后重试对应阶段。

---

## 故障排查与常用配置命令

- **环境自检**：`node "<BRIDGE>" doctor`
- **绑定本地 `manga-translator-ui` 目录**：`node "<BRIDGE>" config --mtu-dir "<安装路径>" --target-lang CHS --use-gpu true`
- **调整检测/OCR 引擎**（推荐混合模式）：`node "<BRIDGE>" config --detector default --ocr 48px --hybrid-ocr true --secondary-ocr mocr`
- **调整字体与排版预设**（如狮尾圆体 / 霞鹜漫黑 / 思源黑体）：`node "<BRIDGE>" config --font-family "Swei Gothic CJK SC" --line-spacing 1.08 --stroke-width 0.06 --optimize-line-breaks true --remove-linebreak-punctuation true`
- **配置 Pixiv Cookie（请在本地终端自行执行，勿在对话明文发送或回显）**：`node "<PIXIV>" config --phpsessid "<Cookie>"`
- **配置 Pixiv 代理**：`node "<PIXIV>" config --proxy "http://127.0.0.1:<端口>"`（或 `auto` / `direct`）
