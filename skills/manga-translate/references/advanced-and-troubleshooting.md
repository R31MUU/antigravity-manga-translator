# 高级配置、Codex 等待样板与故障排查参考

> 仅在配置环境/参数、在 Codex 首次需要完整 JS 等待循环模板，或遇到异常需要手动排查恢复时按需读取本文档；常规翻译任务无需读取。

脚本位于 `../scripts/`：`<PIXIV>=pixiv-fetch.mjs`、`<BRIDGE>=mtu-bridge.mjs`、`<BATCH>=batch-pipeline.mjs`。

---

## 1. Codex 完整等待样板（`exec_command` + `write_stdin` + `wait-window`）

适用于需要通过代码单元主动续等的 Codex 环境。按当前操作替换 `cmd`（新建无清单的 `start` 去掉 `wait-window` 的 `--manifest`；提交译文加 `--batch '<batchId>'`）：

- 若宿主策略限制单次阻塞 ≤ 60 秒，将外层 `@exec` 与每次 `functions.wait` 统一填满 `60000` ms（临近 `waitUntil` 时按剩余毫秒收敛）；若无 60 秒限制，直接按 `outerWaitMs` 填。
- 严禁把外层 `yield_time_ms` 压成 `1000`（会强行拆成 `exec + wait` 两轮），严禁省去内层 `while write_stdin(60000)` 循环，严禁在等待期间插队执行 `exec` 偷看 `manifest.json`。

```js
// @exec: {"yield_time_ms": 300000, "max_output_tokens": 20000}
const cmd = "node '<BATCH>' next --manifest '<manifestPath>' --wait-ms auto --inline-max-bytes 24000";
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

- 返回 `Script running` 或 `host_wait_elapsed` 时，原命令仍在运行，直接用 `functions.wait` 续等同一代码单元。
- 仅在超过 `outerWaitMs` 仍无事件时允许查一次 `status`；若终端消费者已退出而后台仍在运行，再调 `next --wait-ms auto`。固定时长查询可用 `--wait-ms <毫秒>`，`--wait-ms 0` 立即返回。

---

## 2. 常用环境检测与参数配置命令

- **环境自检**（仅首次使用或报错时运行）：
  ```bash
  node "<BRIDGE>" doctor
  ```
- **绑定本地 `manga-translator-ui` 目录与 GPU**：
  ```bash
  node "<BRIDGE>" config --mtu-dir "<安装路径>" --target-lang CHS --use-gpu true
  ```
- **调整检测 / 混合 OCR 引擎**（推荐混合模式）：
  ```bash
  node "<BRIDGE>" config --detector default --ocr 48px --hybrid-ocr true --secondary-ocr mocr
  ```
- **调整字体与汉化排版预设**（狮尾圆体 / 霞鹜漫黑 / 思源黑体等）：
  ```bash
  node "<BRIDGE>" config --font-family "Swei Gothic CJK SC" --line-spacing 1.08 --stroke-width 0.06 --optimize-line-breaks true --remove-linebreak-punctuation true
  ```
- **配置 Pixiv Cookie**（请用户在本地终端自行执行，**严禁在对话中明文发送或回显**）：
  ```bash
  node "<PIXIV>" config --phpsessid "<Cookie>"
  ```
- **配置 Pixiv 代理**：
  ```bash
  node "<PIXIV>" config --proxy "http://127.0.0.1:<端口>"   # 或 auto / direct
  ```

> 脚本自动定位共享的 `local-config.json`（插件模式读上层 `plugin.json` 同级；独立 Skill 模式自动复用已有配置或存至 `~/.config/manga-translator-skill/local-config.json`）。

---

## 3. 单篇可选参数与批处理高级/恢复命令

### 单篇 `extract` / `apply` 可选参数
- 临时覆盖引擎/字体：给 `extract` 或 `apply` 附加 `--detector`、`--ocr`、`--hybrid-ocr`、`--font-family`。
- 已有完整 OCR 工程跳过重识别：`node "<BRIDGE>" extract --input "<目录或图片>" --pack-only`（指定单张图片仅打包该页；缺损工程会报错，有效无字页返回 0 气泡）。
- 导出分层 PSD / 仅回填不渲染：给 `apply` 附加 `--export-psd` 或省略 `--render`；自定义输出目录 `--output "<路径>"` **仅在用户明确要求时传入**。

### 批处理高级参数与异常恢复
- **本地 0 Token 预处理**：>20 篇 / >50 页的超长任务可先由用户在本地终端执行 `node "<BATCH>" prepare --manifest "<manifestPath>"`（完成下载、OCR 与打包），就绪后再交由 Agent 翻译与渲染。
- **自定义打包上限**：`plan` / `pack-super` / `prepare` 支持 `--max-chars <N>`（默认 12000）、`--max-regions <N>`（默认 450）、`--max-bytes <N>`（默认 14500 UTF-8 字节，设为 `0` 关闭字节限制）、`--max-pages-per-bucket <N>`（默认 60）。
- **单批返修与失败恢复**：
  - `qa_repair`：读 `qaPath` 查报错条目，基于 `rejectedPath` 仅修改对应气泡，保存后重新 `submit`。
  - `blocked`：休眠/中断导致后台退出时直接 `start --manifest "<manifestPath>" --wait-ms auto` 或 `next --manifest "<manifestPath>" --wait-ms auto` 自动拉起；业务失败时先跑 `status`（含 `coordinator.alive`、`coordinator.logPath`、`summary.failedWorks`），必要时执行 `node "<BATCH>" retry-failed --manifest "<manifestPath>"` 后再 `start --manifest`。
  - 手动分阶段调试：`fetch`、`extract`、`pack-super`、`qa-unpack`、`render` 仍支持独立运行。
- **沙盒网络隔离排查**：若 `pixiv-fetch.mjs` 因沙盒隔离无法连本地代理或联网审批被拒，立即停止并提示用户放行终端网络（例如 Antigravity 放行外沙箱命令，或 Codex 在 `~/.codex/config.toml` 的 `[sandbox_workspace_write]` 设置 `network_access = true`），**严禁改用浏览器或桌面自动化去抓取 Pixiv**。
