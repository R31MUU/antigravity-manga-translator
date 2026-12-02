# 更新日志 (Changelog)

本项目遵循 [语义化版本 (SemVer)](https://semver.org/lang/zh-CN/) 规范。

---

## [1.6.1] - 2026-12-02

### 优化与修复
- **Antigravity / Codex 专项省配额与防截断优化（`batch-pipeline.mjs`）**：
  - 默认超级批次打包上限新增 **14.5 KB UTF-8** 字节约束（支持 `--max-bytes`），避免触发宿主 16 KB 读文件截断。
  - `batch_ready` / `qa_repair` 事件内联上限改为按完整事件 JSON **9 KB UTF-8** 判定（支持 `--inline-max-bytes` 与 `MANGA_INLINE_MAX_BYTES`，Codex 可设为 `24000`，`0` 禁用），彻底避开 Antigravity 10 KB 终端输出截断。
  - `batch_ready` / `qa_repair` 事件直接附带动态软上限 `submitWaitMs` 与紧凑译文格式提示 `outputFormat`，减少提交前的额外等待估算轮次。
  - `submit` / QA 门禁原生兼容源文件同款 `works` 数组译文与半混合写法（`normalizeTranslatedWorks`），避免因结构差异引发整批返工，同时保留重复/缺项/多气泡/假名残留拦截。
- **技能文档瘦身与跨端指引（`SKILL.md` & `README.md`）**：
  - 将 [SKILL.md](skills/manga-translate/SKILL.md) 精简至 ~10 KB 常驻体积，低频配置、Codex 等待样板与排错指南拆至按需读取的 [references/advanced-and-troubleshooting.md](skills/manga-translate/references/advanced-and-troubleshooting.md)。
  - 补充 Antigravity 沙盒隔离与动态等待指引，避免目录/环境变量探测误触安全策略或触发多余轮询。
  - 在 [README.md](README.md) 顶部明确标注当前仅针对 **Antigravity** 与 **OpenAI Codex** 做了专项省配额优化，推荐优先使用这两端（`dsh` / Claude Code 虽可运行但可能消耗更多 Token）。
- **离线回归测试（`test-batch.mjs`）**：
  - 补充 14.5 KB 字节拆批、`submitWaitMs`、`outputFormat`、9 KB / `--inline-max-bytes` 内联边界及数组译文 QA 门禁回归用例。

---

## [1.6.0] - 2026-12-02

### 新增
- **批处理流水线交互闭环升级（`batch-pipeline.mjs`）**：
  - 新增 `start` 一体化入口：支持 `--series <系列ID>`、`--user <UID>`、`--artworks <ID列表>` 及 `--id-file <编号清单> --range 1-30`，一步完成建单、后台启动与首个事件等待，并支持 `start --manifest <路径>` 恢复既有任务。
  - 新增 `submit --wait-ms auto`：原生兼容紧凑二维数组、页级数组与 ID 字典三种译文格式，支持默认路径与 `--translated -` 标准输入提交，提交后自动等待下一批次或渲染完成。
  - 新增 `wait-window`：按当前阶段与剩余页数动态计算外层等待窗口，适配 Codex / Antigravity 等宿主等待策略。
  - 新增 `preview`：按作品、页码与区域索引（最多 24 个或 `all`）生成疑难气泡局部 JPEG 预览图，避免向对话发送整页原图。
  - 批次内联与验收增强：≤24,000 字符的超级批次直接内联返回原文与术语表；`done` 事件自动附带原图与成品页数一致性校验；按系列（`_batch/series_<ID>`）与清单哈希（`_batch/artworks_<hash>`）自动隔离清单路径。
- **Pixiv 盘点与下载可靠性增强（`pixiv-fetch.mjs`）**：
  - 新增本地作品覆盖盘点与编号清单输出（`scanLocalWorksInRoot`、`classifyLocalCoverage`、`formatNumberedWorkList`），可快速列出作者未下载或缺页作品并从 `001` 编号落盘。
  - 新增批量元数据拉取（`fetchUserIllustsMetaBatch`）、系列作品拉取（`fetchSeriesArtworkIds`）、单页文件规划及 `_pixiv_meta.json` 原子写入（`writePixivMetaAtomic`），避免半截文件与元数据损坏。
- **本地桥接项目完整性校验（`mtu-bridge.mjs`）**：
  - 新增作品工程完整性巡检（`inspectWorkProject`、`packBatchSource`）、干扰 `.txt` 自动隔离（`quarantineInterferingTxtFiles`）、代理诊断（`curlDiagnostic`）及配置持久化（`saveLocalConfig`）。
- **跨端安装安全升级（`setup-wizard.mjs` & `SETUP_PROMPT.md`）**：
  - 重复注册独立副本时保留副本内本地文件；涉及覆盖更新时自动生成旧副本备份并在结果中返回 `backupPath`。
- **工作流与离线测试**：
  - [SKILL.md](skills/manga-translate/SKILL.md) 新增「极速命令速查卡」及批处理等待/QA 门禁纪律。
  - 4 套离线单元测试（`test-batch.mjs`、`test-bridge.mjs`、`test-pixiv.mjs`、`test-setup.mjs`）大幅扩充边界与回归用例（新增 1,490+ 行测试代码）。

### 优化与修复
- 修复 [README.md](README.md) 顶部模型推荐说明与分割线紧贴导致的标题误渲染问题。
- 将插件版本号同步更新至 `1.6.0`。

---

## [1.5.0] - 2026-11-30

### 新增
- 新增工程化大规模批处理流水线 `batch-pipeline.mjs` 及单元测试 `test-batch.mjs`：
  - 引入基于 `_batch/manifest.json` 的状态机与断点续传机制；
  - 支持 GPU 分桶 OCR / 渲染，降低百篇级任务冷启动与显存峰值压力；
  - 支持超级批次打包、滚动维护 `glossary.json` 与自动 QA 门禁校验。

---

## [1.4.3] - 2026-11-30

### 修复
- OCR 提取阶段改为传入临时 `-o` 输出目录，避免在原图目录旁残留空的 `-translated` 文件夹。

---

## [1.4.2] - 2026-11-30

### 新增
- 统一归档目录结构为 `Manga/<作者名>_<UID>/{原图/<作品名>_<ID>, 中文翻译/<作品名>_<ID>-translated, glossary.json}`，并扁平化渲染输出目录。

---

## [1.4.1] - 2026-11-30

### 修复与优化
- 使用 `fs.realpathSync` 修复在符号链接 / Windows 目录联接（Junction）下的 ESM 入口判定问题，并阻止自动触发 `view_image`。
- 在 `stderr` 定期输出进度心跳并优化 Codex 轮询约束；沙盒断网时快速失败，避免误触浏览器或桌面自动化。

---

## [1.4.0] - 2026-11-30

### 新增
- 原生支持跨端 Agent Harness：**Antigravity**、**OpenAI Codex**、**DeepSeek Harness (`dsh`)** 与 **Claude Code**，支持同机共享配置与 `setup-wizard.mjs link-skill` 一键技能注册。

---

## [1.3.0] - 2026-11-30

### 新增
- 新增傻瓜式引导安装向导 `setup-wizard.mjs` 与 `SETUP_PROMPT.md`：自动体检 GPU / CUDA / 磁盘 / 网络，复用已有 `manga-translator-ui` 或按驱动自动拉取官方便携包，并内置开源漫画字体一键安装。

---

## [1.2.1] - 2026-11-30

### 修复
- 修复 `pixiv.proxy` 为 `"auto"` 时的自动代理探测逻辑，并支持 `"direct"` / `"none"` 强制直连。

---

## [1.2.0] - 2026-11-30

### 新增
- 首次发布 `manga-translator` Antigravity 插件：集成 Pixiv 作者/作品下载（`pixiv-fetch.mjs`）、本地 `manga-translator-ui` 桥接（`mtu-bridge.mjs`）、零外部 API 整话纯文本翻译工作流与离线单元测试。
