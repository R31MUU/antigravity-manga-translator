# Antigravity 傻瓜式自动安装剧本（给 Agent 阅读执行）

当用户复制 README 中的一键安装提示词并让你安装本插件时，**严格按以下 4 步执行**，全程清晰透明、尽量减少往返轮次，且**未经用户确认不得静默下载 GB 级大文件**。

---

## Step 1：拉取（或更新）插件到 Antigravity 插件目录

确认目标目录：
- **Windows**：`%USERPROFILE%\.gemini\config\plugins\manga-translator`
- **macOS / Linux**：`~/.gemini/config/plugins/manga-translator`

执行逻辑：
- 若目录不存在，先检查 `git` 与 `node` 是否可用，再执行：
  ```powershell
  git clone https://github.com/R31MUU/antigravity-manga-translator.git "<插件目录>"
  ```
- 若目录已存在且是 Git 仓库，先 `git pull --ff-only`（保留用户现有的 `local-config.json`）。

---

## Step 2：运行 `inspect` 一键体检（自动抓取已有环境）

调用安装向导脚本体检本机环境（如已装 `agy-dart_fast` 优先用 `run_checks`，否则用 `run_command`）：

```powershell
node "<插件目录>/skills/manga-translate/scripts/setup-wizard.mjs" inspect
```

从返回的 JSON 中提取关键信息：
1. `alreadyInstalled` 与 `existingInstallations[]`：**如果已检测到本机装过 `manga-translator-ui`，绝对不要重复下载 5 GB 安装包！直接复用其路径。**
2. `gpu`（是否有 NVIDIA 显卡与显存）、`disks`（各盘符剩余空间）、`recommendations.installDir`（推荐安装目录）、`network.github.reachable`（是否能连通 GitHub）。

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

1. **（仅未安装时）下载并部署 `manga-translator-ui`**（预计耗时数分钟，支持断点续传，成功后自动删除临时压缩包）：
   ```powershell
   node "<插件目录>/skills/manga-translate/scripts/setup-wizard.mjs" install-mtu --dir "<确认的路径>" --mode "<cuda|cpu>"
   ```
2. **安装选定的开源漫画字体**（选 `system` 时自动跳过下载）：
   ```powershell
   node "<插件目录>/skills/manga-translate/scripts/setup-wizard.mjs" install-font --mtu-dir "<确认的路径>" --preset "<swei|lxgw|system>"
   ```
3. **写入完整配置并跑 `doctor` 验收**：
   ```powershell
   node "<插件目录>/skills/manga-translate/scripts/setup-wizard.mjs" finalize --mtu-dir "<确认的路径>" --font-preset "<swei|lxgw|system>" --use-gpu auto
   ```

---

## 收尾汇报与安全红线

验收通过（`ok: true`）后，向用户简洁汇报：
1. 已绑定的 `manga-translator-ui` 路径、GPU 状态、混合 OCR（`default + 48px + mocr`）与选定字体；
2. 提醒：**首次运行翻译时会自动缓存约 700 MB 本地检测/OCR/消字模型（需 1~2 分钟），之后永久本地缓存**；
3. **【安全红线】**如果用户需要下载 Pixiv R-18 或登录可见作品，给出 `finalize` 返回的本地终端命令，**明确提醒用户只在自己本地终端运行，切勿把 `PHPSESSID` 粘贴到对话窗口**；
4. 给出 2 条立即可试的指令示例（如发一个 Pixiv 作品链接或本地漫画文件夹路径），并在支持时附插件管理链接 `[manga-translator](customization://manga-translator)`。
