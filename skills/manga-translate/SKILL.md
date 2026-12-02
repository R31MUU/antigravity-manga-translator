---
name: manga-translate
description: 使用本地 manga-translator-ui（纯本地 OCR 检测、消字修复与气泡嵌字）+ Pixiv 作者/作品下载脚本 + 当前 Agent 整话批量翻译漫画，零外部翻译 API Key，兼容 Antigravity、OpenAI Codex、DeepSeek Harness (dsh) 与 Claude Code。用户要求从 Pixiv 下载作者/作品/漫画系列并翻译、翻译本地漫画图片/文件夹、配置 manga-translator-ui 或 Pixiv 参数时触发。注意：若用户提供编号清单或作品列表文件路径（如未下载清单 .txt），请先读本 SKILL.md，切勿顺手 read_file 整份清单原文（脚本直接支持 --id-file 与 --range）。
---

# Manga Translator UI 零 API 整话翻译（跨端省配额版）

本地 `manga-translator-ui` 负责视觉处理（检测、混合 OCR、消字、嵌字），当前主 Agent 仅负责纯文本整话翻译与术语统一。三个零依赖脚本位于本 `SKILL.md` 同级 `scripts/`：`<PIXIV>=pixiv-fetch.mjs`、`<BRIDGE>=mtu-bridge.mjs`、`<BATCH>=batch-pipeline.mjs`。

## 极速命令速查卡（严禁读脚本源码）

```bash
# 1. 盘点作者未下载/缺页清单并编号落盘（001 起）；只看最新若干篇可用 --limit 10 去掉 --missing-only --save-list
node "<PIXIV>" list --user "<UID或主页URL>" --type all --missing-only --save-list
# 2. 单篇/少量（≤5 篇）：一步下载+OCR（本地目录直接用 <BRIDGE> extract --input "<目录或图片>"）
node "<PIXIV>" download --artwork "<URL或ID>" --extract
node "<BRIDGE>" apply --input "<workDir>" --translations "<workDir>/manga_translator_work/agy_batch_translated.json" --target-lang CHS --render
# 3. 批量（≥6 篇）：建单 + 后台启动 + 等待事件（支持 --series / --user / --id-file --range / --artworks / --local-dir / --manifest）
node "<BATCH>" start --user "<UID>" --id-file "<编号清单.txt>" --range 1-30 --wait-ms auto
# 4. 疑难气泡局部看图（仅看 previewPath，每批最多 3–4 张，--regions 最多 24 或 all，严禁直看原图）
node "<BATCH>" preview --manifest "<manifestPath>" --work "<workId>" --page "001.png" --regions "0,1"
# 5. 提交译文并等待下一事件（落盘到 translatedPath 后同一步提交，可省略 --translated，勿单独跑 wait-window）
node "<BATCH>" submit --manifest "<manifestPath>" --batch "<batchId>" [--translated "<path|->"] --wait-ms auto
```

- **批处理原文 Schema**（默认按 ≤14.5 KB UTF-8 / 12,000 字 / 450 气泡打包；事件 JSON ≤9 KB UTF-8 时自动 `inlined: true`，可用 `--inline-max-bytes` 调整，防止短终端截断）：
  `{"batchId":"super_batch_001","glossary":{...},"works":[{"w":"<wid>","title":"...","pages":[{"p":"001.png","t":[[0,"v","原文"]]}]}]}`
- **批处理译文 Schema**（`submit` 兼容紧凑对象写法与源文件同款 `works` 数组写法，**推荐最省输出 Token 的二维数组**，`batch_ready.outputFormat` 亦有提示）：
  - 作品二维数组：`{"batchId":"...","newTerms":{},"works":{"<wid>":[["页1气泡0译文","页1气泡1译文"],["页2气泡0译文"]]}}`
  - 页级数组：`{"batchId":"...","newTerms":{},"works":{"<wid>":{"001.png":["气泡0译文","气泡1译文"]}}}`
  - ID 字典：`{"batchId":"...","newTerms":{},"works":{"<wid>":{"001.png":{"0":"译文A","1":"译文B"}}}}`

## 硬性省配额纪律

1. **主 Agent 直接执行**：严禁派生自定义子代理；触发时只读本 `SKILL.md`，严禁读 `scripts/*.mjs` 源码或完整 `agy_*.log` 日志；默认跳过 `doctor`（仅首次或报错时运行）。
2. **禁止预读大清单与重复读原文**：有 `--save-list` 编号清单时直接传 `--id-file "<路径>" --range 1-30`，**严禁先 `read_file`/脚本把清单正文读进上下文**；返回 `inlined: true` 时直接用 `inlineSource` 翻译，不再读文件。
3. **纯文本优先，严禁译后看图与手工修图**：严禁循环读原图；**渲染完成后严禁自动 `view_image`、严禁写脚本做像素 diff / 拼图抽检，严禁 PIL 手工画字覆盖成品**。仅遇上下文无法推断的乱码框时用 `preview` 局部图（每批 ≤3–4 张）。
4. **规范归档结构**：脚本默认写入 `Manga/<作者名>_<UID>/{原图/<作品名>_<ID>, 中文翻译/<作品名>_<ID>-translated, glossary.json}`。除非用户明确指定，严禁传 `--out work` / `--output outputs/...` 或事后拷贝产物。
5. **沙盒、网络与安全**：沙盒内首次执行 `node` 若因隔离报命令未找到、工作区外目录无权限或断网，直接用原 `node` 命令申请沙盒外权限重试，**切勿扫描本机目录或读取系统 `Path` 环境变量拼接 `node.exe` 绝对路径**（易浪费轮次并误触安全策略）；若权限仍被拒或断网则立即停止并提示用户放行，严禁绕道浏览器抓取 Pixiv，严禁明文回显 `PHPSESSID`。

## 场景 A / B：盘点清单与单篇/少量（≤5 篇）

- **盘点未下载清单**：运行速查卡 #1，直接汇报统计、`listPath` 与前若干条预览，勿读取几百行清单全文；后续若转入大批量翻译，提醒用户先 `/compact` 或新开对话。
- **下载 + OCR**（支持 `--artwork`、`--user ... --type manga --limit 3`、`--series ... --limit 5`，本地目录改用 `<BRIDGE> extract --input "<路径>"`）：
  - 若运行在 Antigravity 且已装 `agy-dart_fast`，单篇 ≤15 页可优先用 `run_checks`（`timeoutSec: 180`、`concurrency: 1`、`outputMode: "full"`）一步同步完成；在 Codex 等异步终端遇到运行中提示时每次至少等 25–30 秒，严禁 1 秒轮询。
- **翻译并落盘**：结合整话语境做口语化漫画翻译、顺手纠错 OCR、保留自然中文拟声词（纯噪点框填 `""`）、参考 `dir`（`v`/`h`）非必要不硬插 `\n`；仅出现新专有名词/角色名时更新 `glossary.json`（`{"terms":{},"notes":[]}`）。写入 `<workDir>/manga_translator_work/agy_batch_translated.json`：
  `{"pages":[{"page":"001.png","items":[{"id":0,"dst":"译文"}]}]}`
- **渲染与汇报**：串行运行 `apply --render`（单张图片任务用同一图片路径作为 `--input`），完成后直接汇报作品名、页数、气泡数、目录路径与新增术语。

## 场景 C：大规模批量翻译（≥6 篇／系列／全集）

1. **启动**：按来源执行 `node "<BATCH>" start ... --wait-ms auto`（可选 `--order asc|desc`、`--range 1-30`、`--max-works N`），记住 `manifestPath`。新系列落盘 `_batch/series_<ID>/manifest.json`，指定清单落盘 `_batch/artworks_<hash>/manifest.json`，恢复旧任务用 `start --manifest "<manifestPath>" --wait-ms auto`。
2. **按宿主选择等待方式（最关键省 Token 规则）**：
   - **支持后台任务自动完成通知的宿主（如 Antigravity）**：
     - 统一使用 `wait-window` 动态软上限（**严禁拍脑袋硬写固定值如 `180`/`360`/`1200`**）：
       - 首次无 `manifestPath` 启动 `start --wait-ms auto` 时，`NotificationTimeoutSeconds` 设为 `300`（对应 `wait-window` 默认 `catalog: 300000` ms，无需为此单独先跑一轮 `wait-window`）；命令转入后台后**直接结束本回合静待自动完成通知**，不要发过渡文本或额外 `schedule`。
       - 若达到提醒时任务仍在运行，调用一次 `wait-window --manifest "<manifestPath>"` 获取当前阶段动态软上限 `outerWaitMs`，再直接用**单次** `schedule`（`DurationSeconds = Math.ceil(outerWaitMs / 1000)`，`TimerCondition = "<taskId>"`，任务提前结束会自动取消定时器）静等，**严禁把 `outerWaitMs` 拆成多次短定时，也严禁反复 `manage_task` / `status` 轮询**。
       - 执行 `submit --wait-ms auto` 时，直接用 `batch_ready` / `qa_repair` 自带的 `submitWaitMs`（即 `NotificationTimeoutSeconds = Math.ceil(submitWaitMs / 1000)`，零额外工具轮次）；恢复已有清单的 `start --manifest` / `next` 可按 `wait-window --manifest` 动态取值。
   - **需主动续等的宿主（如 Codex `exec_command` / `write_stdin`）**：
     - 将 `wait-window`、`start`/`next`/`submit` 与内层 `while write_stdin(60000)` 保留在**同一个 `exec` 单元内**，严禁为跑 `wait-window` 单独多占一轮，严禁写 `yield_time_ms: 1000`；有 60s 单次阻塞限制时外层 `@exec` 与每次 `functions.wait` 统一填满 `60000` ms；等待期严禁插队读 `manifest.json`。完整 JS 样板见 `references/advanced-and-troubleshooting.md`。
3. **按事件推进**：
   - `batch_ready`：优先直接用 `inlineSource`；若 `inlined: false` 则直接 `read_file(sourcePath)` 一次读完（默认单批 ≤14.5 KB UTF-8，无需多轮拆读）。写译文时优先落盘到 `batch_ready.translatedPath`（或 `--translated -` 经 stdin 提交），**严禁写入系统临时目录**；纯汉字中日同形词（如 `新刊！`、`永远亭`、人名）直接保留，严禁自写 `translation === raw` 抛错导致整批重吐；纯噪点框填 `""` 不会阻断 QA（QA 仅阻断漏/多页或气泡、含 ≥3 假名且未翻、残留 ≥3 假名）。落盘后**同一步直接运行 `submit --manifest ... --batch ... --wait-ms auto`**（省略 `--translated` 自动读取默认 `translatedPath`）。
   - `qa_repair`：查看 `qaPath` 报错项，基于 `rejectedPath` 只修对应气泡后重提 `submit`。
   - `blocked`：若后台因休眠/中断意外退出，直接 `start --manifest "<manifestPath>" --wait-ms auto` 或 `next --manifest "<manifestPath>" --wait-ms auto` 自动恢复；业务错误用 `status`（已自带 `coordinator.alive`/`coordinator.logPath`）查因，必要时 `retry-failed` 后重启。
   - `done`：已自带 `totalWorks`、`totalPages`、`originalPages`、`outputPages`、`rendered`、`translatedWorks`、`passthroughWorks` 与 `outputDir`。**立即直接汇报结束**，严禁二次跑脚本核验页数，也不要为更新状态单独多耗一轮收尾调用。

## 按需查阅扩展文档

需要以下内容时再读取同级 [references/advanced-and-troubleshooting.md](references/advanced-and-troubleshooting.md)：
- Codex 完整 `exec_command` + `write_stdin` + `wait-window` JS 等待样板；
- 环境自检 `doctor`、绑定 MTU 目录、混合 OCR/字体排版预设、Pixiv Cookie 与代理配置；
- 单篇 `--pack-only` / `--export-psd`、批处理 `prepare` / `--max-bytes` / `retry-failed` 与沙盒网络故障排查。
