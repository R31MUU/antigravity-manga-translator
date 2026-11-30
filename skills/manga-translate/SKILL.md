---
name: manga-translate
description: 使用本地 manga-translator-ui（纯本地 OCR 检测、消字修复与气泡嵌字）+ Pixiv 作者/作品下载脚本 + Antigravity 默认 Agent 整话批量翻译漫画，零外部 API Key，无自定义 Agent，省配额。用户要求从 Pixiv 下载作者/作品/漫画系列并翻译、翻译本地漫画图片/文件夹、配置 manga-translator-ui 或 Pixiv 参数时触发。
---

# Manga Translator UI 零 API 整话翻译（极速 4~5 Calls 省配额版）

本技能把 **Pixiv 作品下载**、**本地 `manga-translator-ui` 视觉处理**（文字检测、混合 OCR、消字修复、气泡排版嵌字）与 **Antigravity 默认 Agent 整话翻译**（上下文理解、OCR 纠错、跨话术语统一）串成一条龙。

## 硬性省配额与执行原则（必须严格遵守）

1. **全程在默认 Agent 内执行**：禁止创建或调用自定义 Agent，保持默认 1× 配额通道。
2. **高效同步执行脚本（省轮次）**：
   - 如当前环境已安装 `agy-dart_fast`，单篇 ≤15 页（或短漫 ≤3 篇）的下载、`extract`、`apply --render` **优先调用 `agy-dart_fast` → `run_checks`（`timeoutSec: 180`、`concurrency: 1`、`outputMode: "full"`）同步一次性完成**，避免沙盒环境找不到用户级 `node` 或 10 秒转后台带来的多次重试与过渡空轮。
   - 若未安装 `agy-dart_fast`，或单篇 >15 页 / 批量多话预计超过 180 秒，则使用 `run_command` 执行。
3. **默认跳过 `doctor`**：环境已就绪时常规翻译任务**不要每轮先跑 `doctor`**；仅在首次使用或 `extract` / `apply` 报错时再运行 `doctor` 排查。
4. **一步到位 + 复用内联原文（将整篇翻译压缩到 4~5 calls）**：
   - 下载并翻译 Pixiv 作品时，直接使用 `download ... --extract` **一步完成下载 + 本地 OCR**，不要拆成两轮。
   - 当返回 JSON 中 `inlined: true`（包含 `inlineSource.pages` 与 `inlineSource.glossary`）时，**直接据此翻译并写 `agy_batch_translated.json`**，不要再多余 `read_file` 原文和术语表；仅当 `inlined: false`（超长话）时才用 `read_file` 读取 `batchSourcePath` 与 `glossaryPath`。
   - 短任务不要为收尾单独多占一轮 `update_steps`；渲染完成后直接输出精简汇报。
5. **默认纯文本，不批量读原图**：不要循环 `read_file` 漫画原图。仅当某页 OCR 明显乱码且上下文无法推断，或用户明确指定看图精翻个别页时，才读取那 1~2 张图。
6. **控制日志与安全**：桥接脚本已把完整日志写入 `manga_translator_work/agy_*.log`，切勿 `cat` 原始日志；严禁在对话中明文回显用户的 `PHPSESSID`。

---

## 脚本路径解析

两个零外部依赖脚本均位于本 `SKILL.md` 同级的 `scripts/` 目录（即 `<本技能目录>/scripts/`，默认安装路径为 `~/.gemini/config/plugins/manga-translator/skills/manga-translate/scripts/`）：
- 翻译桥接脚本 `<BRIDGE>`：`<本技能目录>/scripts/mtu-bridge.mjs`
- Pixiv 下载脚本 `<PIXIV>`：`<本技能目录>/scripts/pixiv-fetch.mjs`

---

## 标准极速执行流（全程 4~5 Calls）

### 场景 A：只给了 Pixiv 作者主页且未指定哪几篇

先列出最新作品供用户挑选（若 `manga` 为 0 则改 `--type all`）：

```powershell
node "<PIXIV>" list --user "<UID或主页URL>" --type manga --limit 10
```

### 场景 B：下载并翻译 Pixiv 作品 / 作者最新 N 篇 / 漫画系列

#### Call 1（读取本技能后）→ Call 2：一步下载 + 本地混合 OCR 提取

同步执行（有 `agy-dart_fast` 时用 `run_checks`，`timeoutSec: 180`, `concurrency: 1`, `outputMode: "full"`）：

```powershell
# 单篇或多篇作品（逗号分隔）
node "<PIXIV>" download --artwork "<作品URL或ID>" --extract

# 按作者下载最新 N 篇漫画（可换 --type all）
node "<PIXIV>" download --user "<UID或主页URL>" --type manga --limit 3 --extract

# 下载漫画系列
node "<PIXIV>" download --series "<系列URL或ID>" --limit 5 --extract
```

> 若用户给的是**本地漫画文件夹**（无需 Pixiv 下载），则直接执行：
> ```powershell
> node "<BRIDGE>" extract --input "<漫画目录或图片路径>"
> ```
> - 检测、OCR 与渲染参数均由插件根目录的 `local-config.json` 决定；需要临时覆盖可附加 `--detector`、`--ocr`、`--hybrid-ocr`、`--font-family` 等参数。
> - 已有 `manga_translator_work/json/*_translations.json` 时可加 `--pack-only` 跳过 OCR。

#### Call 3：整话翻译 + 写入译文（并行更新术语表）

1. 若上一步返回了 `inlined: true` 的 `inlineSource`，**直接翻译**；若 `inlined: false`，先用 `read_file` 读取 `batchSourcePath`（及 `glossaryPath`）。
2. 整话高质量翻译所有 `pages[].items[]`：
   - **口语化漫画台词**：贴合角色语气、情绪与漫画语境，避免机翻腔。
   - **OCR 纠错**：顺手修正明显 OCR 错字、噪点符号或边缘误识别字。
   - **拟声词与噪点**：保留自然中文拟声词/氛围词；纯无意义噪点框留空字符串 `""`。
   - **横竖排与换行**：参考 `dir`（`v` 竖排 / `h` 横排）；非必要不硬插换行（引擎会自动断句缩放），仅在明确停顿时用 `\n`。
   - **术语表维护**：仅当出现新核心专有名词/角色名时，才新建或更新作者父目录（Pixiv）或本章目录的 `glossary.json`（格式：`{ "terms": { "原文": "译文" }, "notes": [] }`）。
3. 使用 `write_file` 将译文写入 `<work_root>/manga_translator_work/agy_batch_translated.json`（多篇作品时在同一轮并行 `write_file`）：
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

#### Call 4：回填译文并本地 GPU 渲染嵌字

同步执行（多篇作品放入同一个 `run_checks` 的 `commands` 数组中，设置 `concurrency: 1` 串行防显存争抢）：

```powershell
node "<BRIDGE>" apply --input "<workDir>" --translations "<workDir>\manga_translator_work\agy_batch_translated.json" --target-lang CHS --render
```

- 可选参数：`--output "<自定义输出目录>"`（默认 `<workDir>-translated`）、`--export-psd`（导出分层 PSD）、省略 `--render` 仅回填工程 JSON。

#### Call 5：简洁汇报结果

直接回复用户（不再额外调用工具）：
- 作品名称、页数、翻译气泡数、原图目录与熟肉输出目录链接；
- 如有更新 `glossary.json`，简要列出新增术语；
- 若连续翻多篇，提醒每 2~3 篇可执行 `/compact` 清理上下文。

---

## 故障排查与常用配置命令

- **环境自检**：`node "<BRIDGE>" doctor`
- **绑定本地 `manga-translator-ui` 目录**：`node "<BRIDGE>" config --mtu-dir "<安装路径>" --target-lang CHS --use-gpu true`
- **调整检测/OCR 引擎**（推荐混合模式）：`node "<BRIDGE>" config --detector default --ocr 48px --hybrid-ocr true --secondary-ocr mocr`
- **调整字体与排版预设**（如狮尾圆体 / 霞鹜漫黑 / 思源黑体）：`node "<BRIDGE>" config --font-family "Swei Gothic CJK SC" --line-spacing 1.08 --stroke-width 0.06 --optimize-line-breaks true --remove-linebreak-punctuation true`
- **配置 Pixiv Cookie（请在本地终端自行执行，勿在对话明文发送或回显）**：`node "<PIXIV>" config --phpsessid "<Cookie>"`
- **配置 Pixiv 代理**：`node "<PIXIV>" config --proxy "http://127.0.0.1:<端口>"`
