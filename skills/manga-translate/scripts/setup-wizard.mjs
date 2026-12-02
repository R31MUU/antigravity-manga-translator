#!/usr/bin/env node
/**
 * setup-wizard.mjs — Antigravity 漫画翻译插件傻瓜式安装与体检脚本（零外部 npm 依赖）
 *
 * 子命令:
 *   node setup-wizard.mjs inspect [--proxy <代理|auto|direct>]
 *   node setup-wizard.mjs install-mtu --dir <安装路径> [--mode auto|cuda|cpu] [--proxy <代理|auto|direct>] [--keep-archive false] [--dry-run]
 *   node setup-wizard.mjs install-font --mtu-dir <安装路径> [--preset swei|lxgw|both|system] [--proxy <代理|auto|direct>]
 *   node setup-wizard.mjs finalize --mtu-dir <安装路径> [--font-family "Swei Gothic CJK SC"] [--use-gpu auto|true|false] [--target-lang CHS] [--download-dir <目录>]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { curlDiagnostic, displayProxy, loadLocalConfig, parseArgs, resolveLocalConfigPath, toBool } from './mtu-bridge.mjs';
import { resolveProxy } from './pixiv-fetch.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SKILL_DIR = path.resolve(__dirname, '..');
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..', '..');
const LOCAL_CONFIG_PATH = resolveLocalConfigPath({ scriptsDir: __dirname });
const BRIDGE_SCRIPT = path.join(__dirname, 'mtu-bridge.mjs');
const PIXIV_SCRIPT = path.join(__dirname, 'pixiv-fetch.mjs');

const MTU_RELEASE_API = 'https://api.github.com/repos/hgmzhn/manga-translator-ui/releases/latest';
const DEFAULT_UA = 'antigravity-manga-translator-setup/1.4.0';

export const FONT_PRESETS = {
  swei: {
    id: 'swei',
    label: '狮尾圆体 Medium（温和圆润，推荐日常/同人漫）',
    fontFamily: 'Swei Gothic CJK SC',
    fileName: 'SweiGothicCJKsc-Medium.ttf',
    url: 'https://raw.githubusercontent.com/max32002/swei-gothic/master/CJK%20SC/SweiGothicCJKsc-Medium.ttf',
  },
  lxgw: {
    id: 'lxgw',
    label: '霞鹜漫黑（微手写感圆黑体，漫画感强）',
    fontFamily: 'LXGW Marker Gothic',
    fileName: 'LXGWMarkerGothic-Regular.ttf',
    url: 'https://raw.githubusercontent.com/lxgw/LxgwMarkerGothic/main/fonts/ttf/LXGWMarkerGothic-Regular.ttf',
  },
  system: {
    id: 'system',
    label: '系统自带字体（不额外下载，Windows 默认微软雅黑/思源黑体）',
    fontFamily: process.platform === 'win32' ? 'Microsoft YaHei::Bold' : 'Noto Sans SC::Medium',
    fileName: null,
    url: null,
  },
};

function hasCommand(cmd, versionArgs = ['--version']) {
  const res = spawnSync(cmd, versionArgs, { encoding: 'utf8', timeout: 5000, windowsHide: true });
  if (res.status === 0) {
    const firstLine = `${res.stdout || ''}\n${res.stderr || ''}`
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    return { available: true, version: firstLine || 'ok' };
  }
  return { available: false, version: null };
}

function detectGpu() {
  const res = spawnSync(
    'nvidia-smi',
    ['--query-gpu=name,memory.total,driver_version', '--format=csv,noheader'],
    { encoding: 'utf8', timeout: 5000, windowsHide: true }
  );
  if (res.status === 0 && (res.stdout || '').trim()) {
    const raw = res.stdout.trim().split(/\r?\n/)[0];
    const parts = raw.split(',').map((s) => s.trim());
    let maxCudaVersion = null;
    const summaryRes = spawnSync('nvidia-smi', [], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    if (summaryRes.status === 0 && summaryRes.stdout) {
      const m = summaryRes.stdout.match(/CUDA(?: UMD)? Version\s*:\s*(\d+(?:\.\d+)?)/i);
      if (m) maxCudaVersion = parseFloat(m[1]);
    }
    if (maxCudaVersion === null) {
      const qRes = spawnSync('nvidia-smi', ['-q'], {
        encoding: 'utf8',
        timeout: 5000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      });
      if (qRes.status === 0 && qRes.stdout) {
        const m = qRes.stdout.match(/CUDA(?: UMD)? Version\s*:\s*(\d+(?:\.\d+)?)/i);
        if (m) maxCudaVersion = parseFloat(m[1]);
      }
    }
    return {
      available: true,
      vendor: 'NVIDIA',
      name: parts[0] || raw,
      vram: parts[1] || null,
      driver: parts[2] || null,
      maxCudaVersion,
    };
  }
  return { available: false, vendor: null, name: null, vram: null, driver: null, maxCudaVersion: null };
}

function isValidMtuDir(dir) {
  if (!dir) return false;
  try {
    return (
      fs.existsSync(path.join(dir, 'manga_translator')) &&
      (fs.existsSync(path.join(dir, 'packaging', 'python', 'python.exe')) ||
        fs.existsSync(path.join(dir, 'packaging', 'python', 'bin', 'python3')) ||
        fs.existsSync(path.join(dir, '.venv')) ||
        fs.existsSync(path.join(dir, 'pyproject.toml')) ||
        fs.existsSync(path.join(dir, 'requirements.txt')))
    );
  } catch {
    return false;
  }
}

function detectPythonInDir(dir) {
  const isWin = process.platform === 'win32';
  const candidates = isWin
    ? [
        path.join(dir, 'packaging', 'python', 'python.exe'),
        path.join(dir, '.venv', 'Scripts', 'python.exe'),
        path.join(dir, 'conda_env', 'python.exe'),
      ]
    : [
        path.join(dir, '.venv', 'bin', 'python'),
        path.join(dir, 'packaging', 'python', 'bin', 'python3'),
        path.join(dir, 'conda_env', 'bin', 'python'),
      ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

export function scanExistingMtuDirs({ extraRoots = [], savedMtuDir = null, envDir = process.env.MANGA_TRANSLATOR_UI_DIR } = {}) {
  const found = [];
  const seen = new Set();

  const tryAdd = (candidate) => {
    if (!candidate) return;
    const resolved = path.resolve(candidate);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    if (isValidMtuDir(resolved)) {
      seen.add(key);
      const py = detectPythonInDir(resolved);
      found.push({
        path: resolved,
        hasPython: Boolean(py),
        pythonPath: py,
        hasFontsDir: fs.existsSync(path.join(resolved, 'fonts')),
      });
    }
  };

  tryAdd(savedMtuDir);
  tryAdd(envDir);

  const searchParents = [...extraRoots];
  if (extraRoots.length === 0) {
    const home = os.homedir();
    searchParents.push(
      home,
      path.join(home, 'Downloads'),
      path.join(home, 'Desktop'),
      path.join(home, 'Documents'),
      path.join(home, 'Apps')
    );
    if (process.platform === 'win32') {
      for (const letter of ['D', 'E', 'F', 'C']) {
        const root = `${letter}:\\`;
        if (fs.existsSync(root)) searchParents.push(root);
      }
    }
  }

  for (const parent of searchParents) {
    if (!parent || !fs.existsSync(parent)) continue;
    tryAdd(parent);
    tryAdd(path.join(parent, 'manga-translator-ui'));
    let entries = [];
    try {
      entries = fs.readdirSync(parent, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (/manga[-_]?translator/i.test(ent.name)) {
        const sub = path.join(parent, ent.name);
        tryAdd(sub);
        // 兼容解压时多套一层同名目录
        tryAdd(path.join(sub, 'manga-translator-ui'));
      }
    }
  }

  return found;
}

function getDiskSpaceList() {
  const disks = [];
  if (process.platform === 'win32') {
    for (const letter of ['C', 'D', 'E', 'F', 'G']) {
      const root = `${letter}:\\`;
      if (!fs.existsSync(root)) continue;
      try {
        const st = fs.statfsSync(root);
        const freeGb = Number(((st.bavail * st.bsize) / (1024 ** 3)).toFixed(1));
        const totalGb = Number(((st.blocks * st.bsize) / (1024 ** 3)).toFixed(1));
        disks.push({ mount: root, freeGb, totalGb, isSystem: letter === 'C' });
      } catch {}
    }
  } else {
    const home = os.homedir();
    try {
      const st = fs.statfsSync(home);
      const freeGb = Number(((st.bavail * st.bsize) / (1024 ** 3)).toFixed(1));
      const totalGb = Number(((st.blocks * st.bsize) / (1024 ** 3)).toFixed(1));
      disks.push({ mount: home, freeGb, totalGb, isSystem: true });
    } catch {}
  }
  return disks;
}

export function pickRecommendedInstallDir(disks = [], platform = process.platform, homeDir = os.homedir()) {
  if (platform === 'win32') {
    // 优先选择剩余空间 >= 12 GB 且空间最大的非 C 盘
    const nonSys = disks
      .filter((d) => !d.isSystem && d.freeGb >= 12)
      .sort((a, b) => b.freeGb - a.freeGb);
    if (nonSys.length > 0) {
      return path.join(nonSys[0].mount, 'manga-translator-ui');
    }
    const anyBig = [...disks].sort((a, b) => b.freeGb - a.freeGb)[0];
    if (anyBig && anyBig.freeGb >= 10) {
      return anyBig.isSystem
        ? path.join(homeDir, 'manga-translator-ui')
        : path.join(anyBig.mount, 'manga-translator-ui');
    }
    return path.join(homeDir, 'manga-translator-ui');
  }
  return path.join(homeDir, 'manga-translator-ui');
}

export function selectReleaseAssets(assets = [], mode = 'cuda', maxCudaVersion = null) {
  const valid = (assets || []).filter((a) => a && a.name && a.browser_download_url);
  if (valid.length === 0) {
    throw new Error('Release 中未找到可下载的资产文件');
  }

  const normalizedMode = String(mode || 'cuda').toLowerCase();
  const groupMap = new Map();

  for (const asset of valid) {
    const name = asset.name;
    // 跳过校验和/说明文本
    if (/\.(txt|sha256|md5|sig)$/i.test(name)) continue;

    const isCuda = /cuda/i.test(name);
    const isCpu = /(^|[-_])cpu([-_.]|$)/i.test(name);
    if (normalizedMode === 'cuda' && !isCuda) continue;
    if (normalizedMode === 'cpu' && !isCpu) continue;

    // 剥离分卷后缀 .001/.002 归入同一组
    const baseKey = name.replace(/\.\d{3}$/, '');
    if (!groupMap.has(baseKey)) groupMap.set(baseKey, []);
    groupMap.get(baseKey).push(asset);
  }

  if (groupMap.size === 0) {
    throw new Error(`未找到匹配 mode=${normalizedMode} 的便携包资产（可用：${valid.map((a) => a.name).join(', ')}）`);
  }

  const groups = Array.from(groupMap.entries()).map(([baseName, list]) => {
    const m = baseName.match(/cuda(\d+(?:\.\d+)?)/i);
    const cudaVer = m ? parseFloat(m[1]) : 0;
    const sorted = [...list].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    return { baseName, cudaVer, assets: sorted };
  });

  // 优先选择兼容本机驱动的最高 CUDA 版本；若未检测到驱动上限，优先 <=12.6 以保证最佳兼容性
  let pool = groups;
  if (normalizedMode === 'cuda') {
    const cap = Number.isFinite(Number(maxCudaVersion)) && Number(maxCudaVersion) > 0 ? Number(maxCudaVersion) : 12.6;
    const compatible = groups.filter((g) => g.cudaVer === 0 || g.cudaVer <= cap);
    if (compatible.length > 0) pool = compatible;
  }

  pool.sort((a, b) => b.cudaVer - a.cudaVer || a.baseName.localeCompare(b.baseName));
  const picked = pool[0];
  const totalBytes = picked.assets.reduce((acc, a) => acc + (Number(a.size) || 0), 0);

  return {
    baseName: picked.baseName,
    mode: normalizedMode,
    totalBytes,
    totalMb: Number((totalBytes / (1024 * 1024)).toFixed(1)),
    assets: picked.assets.map((a) => ({
      name: a.name,
      size: Number(a.size) || 0,
      url: a.browser_download_url,
      digest: a.digest || null,
    })),
  };
}

function buildCurlArgs(proxy, extra = []) {
  const args = ['-fSL', '-A', DEFAULT_UA, ...extra];
  if (process.platform === 'win32') {
    args.push('--ssl-no-revoke');
  }
  if (proxy) {
    args.push('-x', proxy);
  }
  return args;
}

function probeGithubApi(proxy) {
  const args = buildCurlArgs(proxy, ['--connect-timeout', '5', '--max-time', '10', MTU_RELEASE_API]);
  const res = spawnSync('curl', args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  if (res.status !== 0) {
    return { reachable: false, latestTag: null, error: curlDiagnostic(res.stderr, proxy).slice(0, 200) };
  }
  try {
    const json = JSON.parse(res.stdout || '{}');
    return {
      reachable: true,
      latestTag: json.tag_name || null,
      releaseUrl: json.html_url || null,
      assetCount: Array.isArray(json.assets) ? json.assets.length : 0,
    };
  } catch (e) {
    return { reachable: false, latestTag: null, error: e.message };
  }
}

function fetchLatestRelease(proxy) {
  const args = buildCurlArgs(proxy, ['--connect-timeout', '10', '--max-time', '30', MTU_RELEASE_API]);
  const res = spawnSync('curl', args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  if (res.status !== 0) {
    throw new Error(`无法获取 manga-translator-ui 最新 Release：${curlDiagnostic(res.stderr || res.stdout, proxy).slice(0, 300)}`);
  }
  return JSON.parse(res.stdout);
}

function downloadWithResume(url, destPath, proxy) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const args = buildCurlArgs(proxy, [
    '-C',
    '-',
    '--retry',
    '3',
    '--retry-delay',
    '2',
    '--connect-timeout',
    '15',
    '-o',
    destPath,
    url,
  ]);
  const res = spawnSync('curl', args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  if (res.status !== 0) {
    throw new Error(`下载失败 (${path.basename(destPath)}): ${curlDiagnostic(res.stderr, proxy).slice(0, 300)}`);
  }
}

function concatParts(partPaths, outputPath) {
  const fdOut = fs.openSync(outputPath, 'w');
  const buf = Buffer.allocUnsafe(8 * 1024 * 1024);
  try {
    for (const part of partPaths) {
      const fdIn = fs.openSync(part, 'r');
      try {
        while (true) {
          const bytesRead = fs.readSync(fdIn, buf, 0, buf.length, null);
          if (bytesRead <= 0) break;
          fs.writeSync(fdOut, buf, 0, bytesRead);
        }
      } finally {
        fs.closeSync(fdIn);
      }
    }
  } finally {
    fs.closeSync(fdOut);
  }
}

function flattenSingleNestedMtuDir(targetDir) {
  if (isValidMtuDir(targetDir)) return;
  const entries = fs.readdirSync(targetDir, { withFileTypes: true }).filter((e) => e.name !== '_download');
  if (entries.length === 1 && entries[0].isDirectory()) {
    const inner = path.join(targetDir, entries[0].name);
    if (isValidMtuDir(inner)) {
      for (const item of fs.readdirSync(inner)) {
        const src = path.join(inner, item);
        const dst = path.join(targetDir, item);
        if (!fs.existsSync(dst)) {
          fs.renameSync(src, dst);
        }
      }
      fs.rmSync(inner, { recursive: true, force: true });
    }
  }
}

function extractArchive(archivePath, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  // 优先 7z，其次系统自带 tar（Windows 10/11 bsdtar 支持 .7z/.zip）
  const sevenZ = hasCommand('7z', ['i']);
  if (sevenZ.available) {
    const r = spawnSync('7z', ['x', archivePath, `-o${targetDir}`, '-y'], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    if (r.status === 0) return '7z';
  }
  const tarRes = spawnSync('tar', ['-xf', archivePath, '-C', targetDir], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (tarRes.status === 0) return 'tar';
  throw new Error(
    `解压失败（请确认已安装 7-Zip 或新版 Windows tar）：${(tarRes.stderr || tarRes.stdout || '').trim().slice(0, 300)}`
  );
}

function detectHarnesses(homeDir = os.homedir()) {
  return {
    antigravity: fs.existsSync(path.join(homeDir, '.gemini')),
    agentsShared: fs.existsSync(path.join(homeDir, '.agents')),
    codex: fs.existsSync(path.join(homeDir, '.codex')),
    dsh: fs.existsSync(path.join(homeDir, '.dsh')),
    claude: fs.existsSync(path.join(homeDir, '.claude')),
  };
}

function cmdInspect(args) {
  const localCfg = loadLocalConfig();
  const proxy = resolveProxy(args.proxy, localCfg);
  const gpu = detectGpu();
  const disks = getDiskSpaceList();
  const existing = scanExistingMtuDirs({ savedMtuDir: localCfg.mtuDir || null });
  const recommendedMode = gpu.available && process.platform === 'win32' ? 'cuda' : 'cpu';
  const recommendedInstallDir = existing[0]?.path || pickRecommendedInstallDir(disks);
  const github = probeGithubApi(proxy);

  const installedFonts = [];
  if (existing[0]?.path) {
    const fontsDir = path.join(existing[0].path, 'fonts');
    for (const preset of Object.values(FONT_PRESETS)) {
      if (preset.fileName && fs.existsSync(path.join(fontsDir, preset.fileName))) {
        installedFonts.push(preset.id);
      }
    }
  }

  const report = {
    ok: true,
    stage: 'inspect',
    platform: process.platform,
    arch: process.arch,
    skillDir: SKILL_DIR,
    pluginRoot: PLUGIN_ROOT,
    localConfigPath: LOCAL_CONFIG_PATH,
    localConfigExists: fs.existsSync(LOCAL_CONFIG_PATH),
    detectedHarnesses: detectHarnesses(),
    tools: {
      node: process.version,
      git: hasCommand('git'),
      curl: hasCommand('curl'),
      tar: hasCommand('tar'),
      sevenZip: hasCommand('7z', ['i']),
    },
    gpu,
    disks,
    network: {
      proxy: displayProxy(proxy) || '(direct)',
      github,
    },
    alreadyInstalled: existing.length > 0,
    existingInstallations: existing,
    installedFontPresets: installedFonts,
    recommendations: {
      action: existing.length > 0 ? 'reuse_existing' : process.platform === 'win32' ? 'install_portable' : 'manual_source_install',
      mode: recommendedMode,
      installDir: recommendedInstallDir,
      defaultFontPreset: 'swei',
      availableFontPresets: Object.values(FONT_PRESETS).map((f) => ({
        id: f.id,
        label: f.label,
        fontFamily: f.fontFamily,
      })),
    },
  };

  console.log(JSON.stringify(report, null, 2));
}

function cmdInstallMtu(args) {
  if (process.platform !== 'win32') {
    console.log(
      JSON.stringify(
        {
          ok: false,
          stage: 'install-mtu',
          error: '自动便携包安装目前仅适用于 Windows；macOS/Linux 请按官方文档通过 git clone + uv 安装 manga-translator-ui 后运行 finalize 绑定路径。',
          officialRepo: 'https://github.com/hgmzhn/manga-translator-ui',
        },
        null,
        2
      )
    );
    process.exit(1);
  }

  const targetDir = args.dir ? path.resolve(args.dir) : pickRecommendedInstallDir(getDiskSpaceList());
  if (isValidMtuDir(targetDir) && !toBool(args.force, false)) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          stage: 'install-mtu',
          skipped: true,
          reason: 'already_installed',
          mtuDir: targetDir,
          pythonPath: detectPythonInDir(targetDir),
        },
        null,
        2
      )
    );
    return;
  }

  const localCfg = loadLocalConfig();
  const proxy = resolveProxy(args.proxy, localCfg);
  const gpu = detectGpu();
  const rawMode = String(args.mode || 'auto').toLowerCase();
  const mode = rawMode === 'auto' ? (gpu.available ? 'cuda' : 'cpu') : rawMode;
  const keepArchive = toBool(args['keep-archive'], false);
  const dryRun = toBool(args['dry-run'], false);

  const release = fetchLatestRelease(proxy);
  const plan = selectReleaseAssets(release.assets, mode, gpu.maxCudaVersion);

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          stage: 'install-mtu',
          dryRun: true,
          tag: release.tag_name,
          targetDir,
          proxy: displayProxy(proxy) || '(direct)',
          plan,
        },
        null,
        2
      )
    );
    return;
  }

  const dlDir = path.join(targetDir, '_download');
  fs.mkdirSync(dlDir, { recursive: true });

  const partPaths = [];
  for (const asset of plan.assets) {
    const dest = path.join(dlDir, asset.name);
    if (!fs.existsSync(dest) || (asset.size > 0 && fs.statSync(dest).size !== asset.size)) {
      downloadWithResume(asset.url, dest, proxy);
    }
    const actualSize = fs.statSync(dest).size;
    if (asset.size > 0 && actualSize !== asset.size) {
      throw new Error(`分卷大小校验不通过：${asset.name}（期望 ${asset.size}，实际 ${actualSize}），请重试续传`);
    }
    partPaths.push(dest);
  }

  let archivePath;
  if (partPaths.length > 1) {
    archivePath = path.join(dlDir, plan.baseName);
    concatParts(partPaths, archivePath);
  } else if (/\.001$/i.test(partPaths[0])) {
    archivePath = path.join(dlDir, plan.baseName);
    fs.copyFileSync(partPaths[0], archivePath);
  } else {
    archivePath = partPaths[0];
  }

  const extractor = extractArchive(archivePath, targetDir);
  flattenSingleNestedMtuDir(targetDir);

  if (!isValidMtuDir(targetDir)) {
    throw new Error(`解压完成但未检测到有效的 manga-translator-ui 目录结构：${targetDir}`);
  }

  const pyPath = detectPythonInDir(targetDir);
  let cliVerified = false;
  if (pyPath) {
    const check = spawnSync(pyPath, ['-m', 'manga_translator', 'local', '--help'], {
      cwd: targetDir,
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
    });
    cliVerified = check.status === 0;
  }

  if (!keepArchive) {
    fs.rmSync(dlDir, { recursive: true, force: true });
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        stage: 'install-mtu',
        tag: release.tag_name,
        mode,
        mtuDir: targetDir,
        pythonPath: pyPath,
        extractor,
        cliVerified,
        archiveCleaned: !keepArchive,
        totalMb: plan.totalMb,
      },
      null,
      2
    )
  );
}

function cmdInstallFont(args) {
  const localCfg = loadLocalConfig();
  const mtuDir = args['mtu-dir'] ? path.resolve(args['mtu-dir']) : localCfg.mtuDir;
  if (!mtuDir || !isValidMtuDir(mtuDir)) {
    throw new Error(`请提供有效的 --mtu-dir（当前：${mtuDir || '未设置'}）`);
  }

  const presetArg = String(args.preset || 'swei').toLowerCase();
  const proxy = resolveProxy(args.proxy, localCfg);
  const fontsDir = path.join(mtuDir, 'fonts');
  fs.mkdirSync(fontsDir, { recursive: true });

  const targets = presetArg === 'both' ? ['swei', 'lxgw'] : [presetArg];
  const installed = [];

  for (const key of targets) {
    const preset = FONT_PRESETS[key];
    if (!preset) {
      throw new Error(`未知字体预设: ${key}（可选：swei, lxgw, both, system）`);
    }
    if (!preset.url || !preset.fileName) {
      installed.push({ id: preset.id, fontFamily: preset.fontFamily, downloaded: false, note: '使用系统自带字体' });
      continue;
    }
    const dest = path.join(fontsDir, preset.fileName);
    if (fs.existsSync(dest) && fs.statSync(dest).size > 100 * 1024) {
      installed.push({ id: preset.id, fontFamily: preset.fontFamily, path: dest, skipped: true });
      continue;
    }
    downloadWithResume(preset.url, dest, proxy);
    installed.push({
      id: preset.id,
      fontFamily: preset.fontFamily,
      path: dest,
      sizeMb: Number((fs.statSync(dest).size / (1024 * 1024)).toFixed(2)),
    });
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        stage: 'install-font',
        mtuDir,
        recommendedFontFamily: installed[0]?.fontFamily || FONT_PRESETS.swei.fontFamily,
        installed,
      },
      null,
      2
    )
  );
}

function cmdFinalize(args) {
  const mtuDir = args['mtu-dir'] ? path.resolve(args['mtu-dir']) : null;
  if (!mtuDir || !isValidMtuDir(mtuDir)) {
    throw new Error(`请提供有效的 --mtu-dir（当前：${mtuDir || '未设置'}）`);
  }

  const gpu = detectGpu();
  const useGpu =
    args['use-gpu'] === undefined || String(args['use-gpu']).toLowerCase() === 'auto'
      ? gpu.available
      : toBool(args['use-gpu'], gpu.available);

  const fontPresetKey = args['font-preset'] ? String(args['font-preset']).toLowerCase() : null;
  const fontFamily =
    args['font-family'] ||
    (fontPresetKey && FONT_PRESETS[fontPresetKey]?.fontFamily) ||
    FONT_PRESETS.swei.fontFamily;

  const bridgeConfigArgs = [
    BRIDGE_SCRIPT,
    'config',
    '--mtu-dir',
    mtuDir,
    '--target-lang',
    String(args['target-lang'] || 'CHS').toUpperCase(),
    '--use-gpu',
    String(useGpu),
    '--detector',
    String(args.detector || 'default'),
    '--ocr',
    String(args.ocr || '48px'),
    '--hybrid-ocr',
    String(toBool(args['hybrid-ocr'], true)),
    '--secondary-ocr',
    String(args['secondary-ocr'] || 'mocr'),
    '--font-family',
    fontFamily,
    '--layout-mode',
    'balloon_fill',
    '--center-in-bubble',
    'true',
    '--optimize-line-breaks',
    'true',
    '--remove-linebreak-punctuation',
    'true',
    '--line-spacing',
    String(args['line-spacing'] ?? 1.08),
    '--letter-spacing',
    String(args['letter-spacing'] ?? 1.0),
    '--stroke-width',
    String(args['stroke-width'] ?? 0.06),
  ];

  const cfgRes = spawnSync(process.execPath, bridgeConfigArgs, { encoding: 'utf8', windowsHide: true });
  if (cfgRes.status !== 0) {
    throw new Error(`写入桥接配置失败：${(cfgRes.stderr || cfgRes.stdout || '').trim()}`);
  }

  if (args['download-dir'] || args.proxy) {
    const pixivArgs = [PIXIV_SCRIPT, 'config'];
    if (args['download-dir']) pixivArgs.push('--download-dir', path.resolve(args['download-dir']));
    if (args.proxy) pixivArgs.push('--proxy', String(args.proxy));
    const pRes = spawnSync(process.execPath, pixivArgs, { encoding: 'utf8', windowsHide: true });
    if (pRes.status !== 0) {
      throw new Error(`写入 Pixiv 配置失败：${(pRes.stderr || pRes.stdout || '').trim()}`);
    }
  }

  const docRes = spawnSync(process.execPath, [BRIDGE_SCRIPT, 'doctor'], { encoding: 'utf8', windowsHide: true });
  let doctorReport = null;
  try {
    doctorReport = JSON.parse((docRes.stdout || '').trim());
  } catch {
    doctorReport = { ok: docRes.status === 0, raw: (docRes.stdout || docRes.stderr || '').slice(0, 400) };
  }

  console.log(
    JSON.stringify(
      {
        ok: Boolean(doctorReport?.ok),
        stage: 'finalize',
        doctor: doctorReport,
        pixivCookieCommand: `node "${PIXIV_SCRIPT}" config --phpsessid "<你的浏览器PHPSESSID>"`,
        nextTips: [
          '首次翻译会自动缓存约 700 MB 本地检测/OCR/消字模型（需 1~2 分钟），之后永久本地缓存。',
          '如需下载 Pixiv R-18 或登录可见作品，请在本地终端执行上面的 pixivCookieCommand（切勿在对话窗口粘贴 Cookie）。',
        ],
      },
      null,
      2
    )
  );
  process.exit(doctorReport?.ok ? 0 : 1);
}

function isCurrentSkillCopy(source, dest) {
  const target = fs.lstatSync(dest, { throwIfNoEntry: false });
  if (!target) return false;
  const entry = fs.lstatSync(source);
  if (entry.isDirectory() && target.isDirectory()) {
    return fs.readdirSync(source).every(name => isCurrentSkillCopy(path.join(source, name), path.join(dest, name)));
  }
  return entry.isFile() && target.isFile() && entry.size === target.size &&
    fs.readFileSync(source).equals(fs.readFileSync(dest));
}

function cmdLinkSkill(args) {
  const home = os.homedir();
  const targetMap = {
    agents: path.join(home, '.agents', 'skills', 'manga-translate'),
    codex: path.join(home, '.codex', 'skills', 'manga-translate'),
    dsh: path.join(home, '.dsh', 'skills', 'manga-translate'),
    claude: path.join(home, '.claude', 'skills', 'manga-translate'),
  };
  const rawTarget = String(args.target || 'agents').toLowerCase();
  const forceCopy = toBool(args.copy, false);
  const keys = rawTarget === 'all' ? Object.keys(targetMap) : rawTarget.split(',').map((s) => s.trim()).filter(Boolean);
  const linked = [];

  for (const k of keys) {
    const dest = targetMap[k];
    if (!dest) {
      throw new Error(`不支持的 --target: ${k}（可选：agents, codex, dsh, claude, all）`);
    }
    const existing = fs.lstatSync(dest, { throwIfNoEntry: false });
    const isLink = existing?.isSymbolicLink();
    if (fs.existsSync(dest) && fs.realpathSync(dest) === fs.realpathSync(SKILL_DIR) && (!isLink || !forceCopy)) {
      linked.push({ target: k, path: dest, method: 'already_in_place' });
      continue;
    }
    if (existing && !isLink && !existing.isDirectory()) {
      throw new Error('Skill 目标不是目录: ' + dest);
    }

    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const existingCopy = existing?.isDirectory() && !isLink;
    if (existingCopy && isCurrentSkillCopy(SKILL_DIR, dest)) {
      linked.push({ target: k, path: dest, method: 'already_in_place' });
      continue;
    }
    const staging = fs.mkdtempSync(path.join(path.dirname(dest), '.manga-translate-install-'));
    const next = path.join(staging, 'next');
    const previous = path.join(staging, 'previous');
    let method = 'copy';
    try {
      if (!forceCopy && !existingCopy) {
        try {
          fs.symlinkSync(SKILL_DIR, next, process.platform === 'win32' ? 'junction' : 'dir');
          method = process.platform === 'win32' ? 'junction' : 'symlink';
        } catch {
          method = 'copy_fallback';
        }
      }
      if (!fs.existsSync(next)) {
        fs.cpSync(SKILL_DIR, next, { recursive: true });
        if (existingCopy) {
          // Carry local-only entries into the new copy without following destination symlinks.
          fs.cpSync(dest, next, {
            recursive: true, verbatimSymlinks: true,
            filter(from, to) {
              const target = fs.lstatSync(to, { throwIfNoEntry: false });
              return !target || (target.isDirectory() && fs.lstatSync(from).isDirectory());
            },
          });
        }
      }
      if (existing) fs.renameSync(dest, previous);
      try {
        fs.renameSync(next, dest);
      } catch (err) {
        if (existing) fs.renameSync(previous, dest);
        throw err;
      }
      const record = { target: k, path: dest, method, source: SKILL_DIR };
      if (existingCopy) {
        // Preserve locally edited plugin files as well as the merged local-only files.
        record.backupPath = previous;
      } else if (isLink) {
        fs.unlinkSync(previous);
      }
      linked.push(record);
    } finally {
      // Keep the old installation accessible even if rollback or backup publication fails.
      if (!fs.lstatSync(previous, { throwIfNoEntry: false })) fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  console.log(JSON.stringify({ ok: true, stage: 'link-skill', linked }, null, 2));
}

function printHelp() {
  console.log(`setup-wizard.mjs — 跨端漫画翻译技能傻瓜式安装向导（Antigravity / Codex / DeepSeek Harness / Claude Code）

用法:
  node setup-wizard.mjs inspect [--proxy <代理|auto|direct>]
  node setup-wizard.mjs link-skill [--target agents|codex|dsh|claude|all] [--copy]
  node setup-wizard.mjs install-mtu --dir <安装路径> [--mode auto|cuda|cpu] [--proxy <代理|auto|direct>] [--dry-run]
  node setup-wizard.mjs install-font --mtu-dir <安装路径> [--preset swei|lxgw|both|system] [--proxy <代理|auto|direct>]
  node setup-wizard.mjs finalize --mtu-dir <安装路径> [--font-family "Swei Gothic CJK SC"] [--use-gpu auto|true|false] [--download-dir <目录>]
`);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === __filename;
  }
}

if (isMainModule()) {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  try {
    switch (cmd) {
      case 'inspect':
        cmdInspect(args);
        break;
      case 'link-skill':
        cmdLinkSkill(args);
        break;
      case 'install-mtu':
        cmdInstallMtu(args);
        break;
      case 'install-font':
        cmdInstallFont(args);
        break;
      case 'finalize':
        cmdFinalize(args);
        break;
      default:
        printHelp();
        process.exit(cmd ? 1 : 0);
    }
  } catch (e) {
    console.error(JSON.stringify({ ok: false, error: e.message }, null, 2));
    process.exit(1);
  }
}
