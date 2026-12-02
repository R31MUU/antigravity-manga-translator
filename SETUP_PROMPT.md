# 傻瓜式自动安装剧本（给 Agent 阅读执行）

兼容 **Antigravity、OpenAI Codex、DeepSeek Harness (`dsh`) 与 Claude Code**。  
当用户复制 README 中的一键安装提示词并让你安装本项目时，**严格按以下 4 步执行**，尽量减少往返轮次，且**未经用户确认不得静默下载 GB 级大文件**。

---

## Step 1：按当前平台拉取仓库并注册技能

先识别你当前所在的 Agent 平台，选择对应的安装位置：

| 当前 Agent 平台 | 仓库克隆路径 | 是否需要执行 `link-skill` |
| :--- | :--- | :--- |
| **Antigravity** | Windows: `%USERPROFILE%\.gemini\config\plugins\manga-translator`<br>macOS/Linux: `~/.gemini/config/plugins/manga-translator` | 不需要（整仓即插件） |
| **OpenAI Codex / DeepSeek Harness (`dsh`)** | `~/.config/antigravity-manga-translator`（或任意固定目录） | 需要：执行 `link-skill --target agents`（注册到 `~/.agents/skills/manga-translate`，Codex 与 `dsh` 同时原生识别；如需专有目录可加 `codex,dsh`） |
| **Claude Code** | `~/.config/antigravity-manga-translator` | 需要：执行 `link-skill --target claude`（注册到 `~/.claude/skills/manga-translate`） |

执行逻辑：
- 若仓库目录不存在，先确认 `git` 与 `node` 可用，再执行：
  ```bash
  git clone https://github.com/R31MUU/antigravity-manga-translator.git "<仓库目录>"
  ```
- 若仓库目录已存在且是 Git 仓库，先 `git pull --ff-only`（保留现有 `local-config.json`）。
- 非 Antigravity 平台，接着执行一次技能注册：
  ```bash
  node "<仓库目录>/skills/manga-translate/scripts/setup-wizard.mjs" link-skill --target agents
  ```
  Claude Code 使用 `--target claude`，多端注册可用 `--target all`。若更新了已有独立副本，向用户提供返回的 `backupPath`，便于找回曾手工编辑的插件文件。

---

## Step 2：运行 `inspect` 一键体检（自动抓取已有环境）

```bash
node "<仓库目录>/skills/manga-translate/scripts/setup-wizard.mjs" inspect
```

从返回的 JSON 中提取关键信息：
1. `alreadyInstalled` 与 `existingInstallations[]`：**如果已检测到本机装过 `manga-translator-ui`，绝对不要重复下载 5 GB 安装包！直接复用其路径。**
2. `gpu`（是否有 NVIDIA 显卡、显存及最高支持的 CUDA 版本）、`disks`（各盘符剩余空间）、`recommendations.installDir`（推荐安装目录）、`network.github.reachable`（是否能连通 GitHub）。

---

## Step 3：向用户做「唯一一次」简短确认

把体检结果精简汇报给用户，并**一次性**确认以下问题（不要拆成多轮反复追问）：

- **分支 A（`alreadyInstalled === true`）**：
  - 告知已自动抓取到现有路径（如 `D:\manga-translator-ui`），确认是否直接绑定；
  - 让用户选择默认中文字体预设：
    1. **狮尾圆体 Medium**（推荐，温和圆润漫画风，自动下载约 15 MB）
    2. **霞鹜漫黑**（微手写圆黑体，漫画感强，自动下载约 3.5 MB）
    3. **系统自带字体**（不额外下载，直接用本机微软雅黑/思源黑体）

- **分支 B（`alreadyInstalled === false`）**：
  - 若 `network.github.reachable === false`：先提示用户本机无法直连 GitHub，请先开启系统代理或提供本地代理地址（如 `http://127.0.0.1:7890`）。
  - 若是 **Windows**：展示检测到的显卡（CUDA 或 CPU）与推荐安装路径（`recommendations.installDir`，并告知大约需要 4~6 GB 磁盘空间），一次性让用户确认：
    1. 安装目录（默认推荐空间最足的非系统盘）；
    2. 版本模式（有 NVIDIA 显卡推荐 `cuda`，无独显用 `cpu`）；
    3. 默认中文字体预设（狮尾圆体 / 霞鹜漫黑 / 系统自带）。
  - 若是 **macOS / Linux**：说明官方便携整合包仅提供 Windows 版，按 [manga-translator-ui 官方仓库](https://github.com/hgmzhn/manga-translator-ui) 引导用户通过 `git clone` + `uv` 安装，装好后再继续 Step 4。

---

## Step 4：全自动安装、配字体、写入配置与验收交付

用户确认后，依次执行以下标准命令：

1. **（仅未安装时）下载并部署 `manga-translator-ui`**（按本机驱动 CUDA 上限智能选包，支持断点续传，成功后自动删除临时压缩包）：
   ```bash
   node "<仓库目录>/skills/manga-translate/scripts/setup-wizard.mjs" install-mtu --dir "<确认的路径>" --mode "<cuda|cpu>"
   ```
2. **安装选定的开源漫画字体**（选 `system` 时自动跳过下载）：
   ```bash
   node "<仓库目录>/skills/manga-translate/scripts/setup-wizard.mjs" install-font --mtu-dir "<确认的路径>" --preset "<swei|lxgw|system>"
   ```
3. **写入完整配置并跑 `doctor` 验收**：
   ```bash
   node "<仓库目录>/skills/manga-translate/scripts/setup-wizard.mjs" finalize --mtu-dir "<确认的路径>" --font-preset "<swei|lxgw|system>" --use-gpu auto
   ```

---

## 收尾汇报与安全红线

验收通过（`ok: true`）后，向用户简洁汇报：
1. 已注册的技能路径、绑定的 `manga-translator-ui` 路径、GPU 状态、混合 OCR（`default + 48px + mocr`）与选定字体；
2. 提醒：**首次运行翻译时会自动缓存约 700 MB 本地检测/OCR/消字模型（需 1~2 分钟），之后永久本地缓存**；
3. 若在 Codex / DeepSeek Harness (`dsh`) / Claude Code 中安装，提醒重启会话/刷新技能列表以加载新技能；
4. **【安全红线】**如果用户需要下载 Pixiv R-18 或登录可见作品，给出 `finalize` 返回的本地终端命令，**明确提醒用户只在自己本地终端运行，切勿把 `PHPSESSID` 粘贴到对话窗口**；
5. 给出 2 条立即可试的指令示例（如发一个 Pixiv 作品链接或本地漫画文件夹路径）。
