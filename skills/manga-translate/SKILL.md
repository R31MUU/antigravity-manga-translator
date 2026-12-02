---
name: manga-translate
description: 使用本地 manga-translator-ui（纯本地 OCR 检测、消字修复与气泡嵌字）+ Pixiv 作者/作品下载脚本 + 当前 Agent 整话批量翻译漫画，零外部翻译 API Key，兼容 Antigravity、OpenAI Codex、DeepSeek Harness (dsh) 与 Claude Code。用户要求从 Pixiv 下载作者/作品/漫画系列并翻译、翻译本地漫画图片/文件夹、配置 manga-translator-ui 或 Pixiv 参数时触发。
---

# Manga Translator UI 零 API 整话翻译（跨端极速 4~5 Calls 省配额版）

本技能把 **Pixiv 作品下载**、**本地 `manga-translator-ui` 视觉处理**（文字检测、混合 OCR、消字修复、气泡排版嵌字）与 **当前默认 Agent 整话纯文本翻译**（上下文理解、OCR 纠错、跨话术语统一）串成一条龙，兼容 Antigravity、OpenAI Codex、DeepSeek Harness (`dsh`) 与 Claude Code。

## 极速命令速查卡（上下文压缩后读此段即可，严禁读脚本源码）

脚本位于本 `SKILL.md` 同级 `scripts/`：`<PIXIV>=pixiv-fetch.mjs`、`<BRIDGE>=mtu-bridge.mjs`、`<BATCH>=batch-pipeline.mjs`。

```bash
# 1. 盘点作者未下载/缺页清单并编号落盘（001 起）
node "<PIXIV>" list --user "<UID>" --type all --missing-only --save-list
# 2. 单篇/少量（≤5 篇）：一步下载 + OCR → 写 agy_batch_translated.json → apply --render
node "<PIXIV>" download --artwork "<URL或ID>" --extract
node "<BRIDGE>" apply --input "<workDir>" --translations "<workDir>/manga_translator_work/agy_batch_translated.json" --target-lang CHS --render
# 3. 批量（≥6 篇）：建单 + 后台启动 + 等事件（直接传 --id-file --range，无需先读/回显清单全文）
node "<BATCH>" start --user "<UID>" --id-file "<编号清单.txt>" --range 1-30 --wait-ms auto
# 4. 疑难气泡局部看图（仅看返回的 previewPath，每批最多 3–4 张，支持 --regions "0,1,..." 最多 24 个或 all，严禁直看原图）
node "<BATCH>" preview --manifest "<manifestPath>" --work "<workId>" --page "001.png" --regions "0,1"
# 5. 提交译文并等待渲染完成（落盘到 translatedPath 后同一步直接提交，可省略 --translated，无需先单独跑 wait-window）
node "<BATCH>" submit --manifest "<manifestPath>" --batch "<batchId>" [--translated "<path|->"] --wait-ms auto
```

- **批处理原文 Schema**（≤24,000 字符直接 `inlined: true`）：`{"batchId":"super_batch_001","glossary":{...},"works":[{"w":"<wid>","title":"...","pages":[{"p":"001.png","t":[[0,"v","原文"]]}]}]}`
- **批处理译文 Schema**（`submit` 原生支持三种写法，推荐紧凑数组免写映射脚本）：
  - 作品二维数组：`{"batchId":"...","newTerms":{},"works":{"<wid>":[["页1气泡0译文","页1气泡1译文"],["页2气泡0译文"]]}}`
  - 页级数组：`{"batchId":"...","newTerms":{},"works":{"<wid>":{"001.png":["气泡0译文","气泡1译文"]}}}`
  - 经典 ID 字典：`{"batchId":"...","newTerms":{},"works":{"<wid>":{"001.png":{"0":"译文A","1":"译文B"}}}}`
- **关键防翻车纪律**：① 后台等待期只 `wait`，严禁插队查 `status`/`manifest.json`；若遇跨夜或意外中断，直接用 `start --manifest "<manifestPath>" --wait-ms auto` 或 `next --manifest "<manifestPath>" --wait-ms auto` 一步自动拉起恢复（`status` 已自带 `coordinator.alive` 与 `coordinator.logPath`，无需盲猜日志路径或翻源码）；② **不要为了跑 `wait-window` 单独多占一轮工具调用**，译文写入 `batch_ready.translatedPath` 后在**同一步直接 `submit --manifest ... --batch ... --wait-ms auto`**（省略 `--translated` 会自动读取默认路径）；中日同形纯汉字（如 `新刊！`、`永远亭`、人名）可直接保留，严禁自写 `translation === raw` 抛错导致整批译文重吐；③ `done` 已含 `originalPages`/`outputPages`/`translatedWorks`，直接汇报结束，严禁二次跑脚本核验页数。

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
5. **默认纯文本，严禁译后自发看图与二次修图**：不要循环读取漫画原图；**渲染完成后严禁自动调用 `view_image`、严禁自行编写 Python/PIL/Node 脚本做原图与成品像素 diff 或拼合拼图（contact sheet）看图抽检，也严禁绕过 `manga-translator-ui` 手工 PIL 画字幕/改拟声词覆盖成品**（会把数 MB 图像塞进上下文并耗费大量推理与输出配额）。仅当某页 OCR 明显乱码且上下文无法推断，或用户明确要求看图/修图时，才按需处理（批处理模式优先用 `preview` 局部压缩图，严禁直接对原图调 `view_image`）。
6. **控制日志与安全**：桥接脚本已把完整日志写入 `manga_translator_work/agy_*.log`，切勿将完整原始日志读入上下文；严禁在对话中明文回显用户的 `PHPSESSID`。
7. **沙盒断网快速失败（严禁乱绕浏览器）**：若 `pixiv-fetch.mjs` 因沙盒网络隔离连不上本地代理或终端联网审批超时/被拒，**立即停止并明确提示用户放行终端网络权限**（例如在 Codex 切到完全访问，或在 `~/.codex/config.toml` 中设置 `[sandbox_workspace_write]` 下的 `network_access = true`），**严禁擅自调用 `computer-use`、桌面自动化或浏览器去打开/抓取 Pixiv 页面**。
8. **单篇异步终端等待原则**：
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

### 场景 A：列出 Pixiv 作者作品或盘点本机未下载/缺页清单

- 仅查看最新若干篇供挑选（若 `manga` 为 0 则改 `--type all`）：
  ```bash
  node "<PIXIV>" list --user "<UID或主页URL>" --type manga --limit 10
  ```
- 盘点作者**全部本机未下载/缺页作品并从 `001` 编号**（严禁读 `pixiv-fetch.mjs` 源码手写抓取脚本）：
  ```bash
  node "<PIXIV>" list --user "<UID或主页URL>" --type all --missing-only --save-list
  ```
  脚本会批量拉取元数据、对比本机 `原图/` 页数并自动落盘完整编号清单 `listPath`，终端仅返回紧凑统计与前 20 条预览。直接汇报统计、清单路径与前若干项即可，切勿把几百行清单全文读入对话；若后续要接着大批量翻译，建议提醒用户先 `/compact` 或新开对话以免盘点上下文在后续轮次反复重传。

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
> - 每张输入原图都有有效 OCR 工程时，可用 `--pack-only` 跳过 OCR。指定图片时仅打包该页，读取返回的 `batchSourcePath`。缺少或损坏的工程会返回失败，有效的无字页返回 0 个气泡。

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

多篇作品串行执行。单张图片任务用同一张图片路径作为 `apply --input`。回填会先逐页核对所有含原文的气泡 ID，漏交时可按返回的 `missedRegions` 补齐后重试。

```bash
node "<BRIDGE>" apply --input "<workDir>" --translations "<workDir>/manga_translator_work/agy_batch_translated.json" --target-lang CHS --render
```

- 可选参数：`--output "<自定义输出目录>"`（**仅在用户明确指定时传入**；默认自动落入规范目录 `Manga/<作者名>_<UID>/中文翻译/<作品名>_<ID>-translated/` 或 `<workDir>-translated`）、`--export-psd`（导出分层 PSD）、省略 `--render` 仅回填工程 JSON。

#### 第 4 步：简洁汇报结果

直接回复用户：
- 作品名称、页数、翻译气泡数、原图目录与熟肉输出目录路径；
- 如有更新 `glossary.json`，简要列出新增术语；
- 若连续翻多篇，提醒适时压缩/新开上下文（术语已持久化在本地 `glossary.json`）。

### 场景 C：大规模批量翻译（≥6 篇／整部系列／作者全集／本地多话目录）

1. **一次建单、后台启动并等待首个事件。** 记住返回的 `manifestPath`。新系列默认使用 `_batch/series_<系列ID>/manifest.json`，指定作品清单默认使用 `_batch/artworks_<hash>/manifest.json`。已有清单用最后一条命令恢复，也可接续仍在运行的协调进程（**严禁为了指定作品 ID 列表去读 `batch-pipeline.mjs` 源码或手改 `manifest.json`；已有 `--save-list` 编号清单时直接传 `--id-file "<编号清单.txt>" --range 1-30`，严禁先用 PowerShell/Node 把几十行清单正文读入上下文再手工拼 `--artworks`**）。
   ```bash
   node "<BATCH>" start --series "<系列URL/ID>" --wait-ms auto
   node "<BATCH>" start --user "<作者URL/UID>" --type manga --wait-ms auto
   node "<BATCH>" start --user "<作者URL/UID>" --id-file "<编号清单.txt>" --range 1-30 --wait-ms auto
   node "<BATCH>" start --artworks "<ID1,ID2,...>" [--user "<作者URL/UID>"] --wait-ms auto
   node "<BATCH>" start --local-dir "<本地作者或多话目录>" --wait-ms auto
   node "<BATCH>" start --manifest "<已有 manifestPath>" --wait-ms auto
   ```
   需要限制范围时可附加 `--order asc|desc`、`--range 1-30` 或 `--max-works N`。后台负责下载、补页、OCR、打包、QA 和渲染。仍有作品可补下载时，尾批会留待合并。预计 >20 篇 / >50 页的超长批次，也可先由用户在本地终端执行 `node "<BATCH>" prepare --manifest "<manifestPath>"`（0 Token 完成下载、OCR 与打包），就绪后再交由 Agent 翻译与渲染。
2. **Codex 等待调用。** `start`、`next` 和 `submit` 使用 `--wait-ms auto`，让终端命令持续等待待翻、返修、完成或阻塞事件。`wait-window` 用于在**同一个 `exec` 单元内**顺带估算总耐心上限 `outerWaitMs`（已有清单的 `next`/`start` 按当前阶段、待下载/待 OCR/待渲染页数、最近产出速度和冷却时间估算；提交译文加 `--batch '<batchId>'`；无清单的新建 `start` 直接用 `wait-window`）。**严禁为了跑 `wait-window` 单独多占一轮工具调用**（尤其在 Codex 单次阻塞上限 60 秒的环境下，直接把建单/`start` 或落盘/`submit` 放进同一 `exec` 内即可）。按当前操作替换下面的命令。

   - **严禁 1 秒提前切出**：发起 `start`、`next`、`submit`（即使带 `require_escalated` 提权）或任何普通短命令时，**严禁写 `// @exec: {"yield_time_ms": 1000}`**（或任何短于 `30000` ms 的值），避免命令刚启动或刚执行完就被强行拆成 `exec + wait` 两轮。
   - **必须保留完整循环**：发起 `start` / `next` / `submit` 时，必须把 `while (result.session_id && result.exit_code == null)` 的 `write_stdin` 续等循环留在同一个 `exec` 单元内（内层 `write_stdin` 固定用 `yield_time_ms: 60000`），不得省略成单次 `exec_command` 导致 30 秒后中断重开。
   - **贴满宿主允许的最大等待窗口**：若宿主无 60 秒阻塞限制，外层 `@exec` 与 `functions.wait` 直接按 `outerWaitMs` 填（同轮初次默认 `300000`）；若宿主策略限制单次阻塞 ≤ 60 秒，则外层 `@exec` 与每次 `functions.wait` **统一填满 `60000` ms**（`waitUntil` 临近时按剩余毫秒收敛），不要随手压成 `30000–55000` ms 增加空转次数。
   ```js
   // @exec: {"yield_time_ms": 300000, "max_output_tokens": 20000}
   const cmd = "node '<BATCH>' next --manifest '<manifestPath>' --wait-ms auto";
   const window = await tools.exec_command({
     cmd: "node '<BATCH>' wait-window --manifest '<manifestPath>'",
     max_output_tokens: 500,
   });
   if (window.exit_code !== 0) throw new Error(window.output);
   const { outerWaitMs } = JSON.parse(window.output);
   const waitUntil = Date.now() + outerWaitMs;
   text({ outerWaitMs, waitUntil });
   const command = (async () => {
     let result = await tools.exec_command({ cmd, yield_time_ms: 30000, max_output_tokens: 20000 });
     let output = result.output ?? '';
     while (result.session_id && result.exit_code == null) {
       result = await tools.write_stdin({
         session_id: result.session_id, chars: '', yield_time_ms: 60000, max_output_tokens: 20000,
       });
       output += result.output ?? '';
     }
     return { exit_code: result.exit_code, output };
   })();
   let timer;
   const elapsed = new Promise(resolve => { timer = setTimeout(() => resolve(null), outerWaitMs); });
   try {
     const result = await Promise.race([command, elapsed]);
     if (result === null) {
       text({ event: 'host_wait_elapsed', outerWaitMs });
       await yield_control();
     }
   } finally {
     clearTimeout(timer);
   }
   text(await command);
   ```
   - **等待期间严禁插队 `exec` 偷看 `manifest.json`**：后台协调进程运行时，仅用 `functions.wait` 静等同一代码单元返回事件；**严禁每隔几轮插入 `exec` 读 `manifest.json` 给用户汇报中间进度**（每次偷看都会重放全部上下文并放大滚雪球消耗）。仅在 `wait` 持续超过 `outerWaitMs` 仍无事件返回时，才允许查一次 `status`。
   若 Codex 工具返回 `Script running` 或 `host_wait_elapsed`，原命令仍在运行。用 `functions.wait` 续等同一代码单元（单次直接给满宿主上限，如 `60000` 或剩余 `waitUntil` 毫秒数）。仅在终端消费者退出而后台仍在运行时，才另调 `next --wait-ms auto`。数字形式仍可用于固定时长查询，`--wait-ms 0` 立即返回当前状态。
3. **按事件推进。**
   - `batch_ready`：单批 ≤24,000 字符会自动 `inlined: true`，直接使用 `inlineSource` 内的原文和术语表（无需额外读取文件）。仅当 `inlined: false` 时读取 `sourcePath`（用**单条命令**一次按作品读出全部文本，严禁在 `node_repl` 中分多步探测字段名）。原文紧凑 Schema 固定为：`{"batchId":"super_batch_001","glossary":{...},"works":[{"w":"<workId>","title":"...","pages":[{"p":"001.png","t":[[0,"v","原文"]]}]}]}`（注意作品 ID 键为 `w`、页名键为 `p`、气泡三元组为 `[id, dir, src]`）。
     回填时保持 `batchId`、作品 ID、页数与各页气泡数一致。数组按原包顺序填写，可附 `newTerms`。`submit` 原生支持以下三种 `works` 写法（推荐前两种紧凑数组，直接落盘提交，无需手写冗长映射脚本）：
     ```json
     {"batchId":"super_batch_001","newTerms":{},"works":{"<workId>":[["页1气泡0译文","页1气泡1译文"]]}}
     ```
     也完全兼容页级数组 `{"<workId>":{"001.png":["译文A","译文B"]}}` 及传统 ID 字典 `{"<workId>":{"001.png":{"0":"译文A","1":"译文B"}}}`。
     - **译文写入路径与防重吐原则（防跨沙箱 `ENOENT` / 校验误杀）**：优先直接写入 `batch_ready.translatedPath` 或传 `--translated -` 经标准输入提交；**严禁写入系统临时目录（`$env:TEMP` / `/tmp` / Codex 沙箱 `#!sandbox` 路径）**。若需自写脚本文本拼装，**务必先将译文写入目标文件或暂存变量后再校验**，且**严禁对纯汉字中日同形词（如 `新刊！`、`永远亭`、人名）设置 `translation === raw` 抛错拦截**，以免单条误杀导致整批译文被迫重吐。
     - **空译文与 QA 门禁约定（无需翻查脚本源码）**：纯噪点、水印或无需嵌字框可直接填 `""`（不会阻断 QA；仅原文 ≥6 个核心字符仍留空时会给非阻断 warning）；QA 会拦截多余或遗漏的作品、页和气泡，也会拦截“含 ≥3 个日文假名且与原文完全一致（漏翻）”和“残留 ≥3 个日文假名”。`submit` 会自动校验 `batchId`、哈希入队并由后台协调进程完成 QA、回填和渲染，无需读源码核对或手动调 `qa-unpack` / `apply`。
     ```bash
     node "<BATCH>" submit --manifest "<manifestPath>" --batch "<batchId>" [--translated "<translatedPath或->"] --wait-ms auto
     ```
     译文写入 `batch_ready.translatedPath` 后在**同一步直接提交并等待**（省略 `--translated` 会自动读取该批次默认 `translatedPath`，无需先单独执行一次 `wait-window` 再另开一轮 `submit`），直接处理同一次提交返回的事件。
   - 疑难气泡可运行 `preview --manifest <manifestPath> --work <作品ID> --page <文件名> --regions 0,1`（或 `--regions all`），**只把返回的 `previewPath` 交给看图工具（严禁直接对原图调 `view_image`）**。单张 JPEG 最长边 1,024 像素，可按编号合并同页 1 至 24 个气泡（`all` 自动打包前 24 个）；需要整页判断分镜或旧工程缺少坐标时，省略 `--regions` 生成整页缩略图。**严格控制看图频次**：单批默认最多调用 **3–4 张 `preview`**，仅限上下文完全无法推断的高价值乱码框；封面标题、可据语境推知的台词或拟声词不要看图。
   - `qa_repair`：从 `qaPath` 查找报错条目，基于 `rejectedPath` 只修改对应译文，另存或写回 `translatedPath` 并重新提交。其余译文沿用上一版。
   - `blocked`：若后台进程仅因休眠/中断意外退出（非业务失败），直接跑 `start --manifest "<manifestPath>" --wait-ms auto` 或 `next --manifest "<manifestPath>" --wait-ms auto` 会自动拉起恢复；若因业务错误阻塞，可用 `status`（已返回 `coordinator.alive`、`coordinator.logPath` 与 `summary.failedWorks`）查看原因，必要时 `retry-failed` 后再用同一清单调用 `start --manifest`。
   - `done`：`done` 事件已附带 `totalWorks`、`totalPages`、`originalPages`、`outputPages`、`rendered`、`translatedWorks`、`passthroughWorks` 与 `outputDir`。**立即据此汇报并结束任务**；除非用户明确要求，严禁在 `done` 后再执行任何 PowerShell/脚本复核目录页数、像素 diff、拼图看图抽检或 PIL 手工修图。

手动分阶段运行仍可使用 `prepare`、`qa-unpack`、`render` 等命令。协调模式无需按篇手动拆并清单。

---

## 故障排查与常用配置命令

- **环境自检**：`node "<BRIDGE>" doctor`
- **绑定本地 `manga-translator-ui` 目录**：`node "<BRIDGE>" config --mtu-dir "<安装路径>" --target-lang CHS --use-gpu true`
- **调整检测/OCR 引擎**（推荐混合模式）：`node "<BRIDGE>" config --detector default --ocr 48px --hybrid-ocr true --secondary-ocr mocr`
- **调整字体与排版预设**（如狮尾圆体 / 霞鹜漫黑 / 思源黑体）：`node "<BRIDGE>" config --font-family "Swei Gothic CJK SC" --line-spacing 1.08 --stroke-width 0.06 --optimize-line-breaks true --remove-linebreak-punctuation true`
- **配置 Pixiv Cookie（请在本地终端自行执行，勿在对话明文发送或回显）**：`node "<PIXIV>" config --phpsessid "<Cookie>"`
- **配置 Pixiv 代理**：`node "<PIXIV>" config --proxy "http://127.0.0.1:<端口>"`（或 `auto` / `direct`）
