#!/usr/bin/env node
/**
 * 离线单元测试：验证安装向导的 Release 资产选包、已有安装扫描、推荐盘符选择与字体预设
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  resolveLocalConfigPath,
} from './mtu-bridge.mjs';
import {
  FONT_PRESETS,
  pickRecommendedInstallDir,
  scanExistingMtuDirs,
  selectReleaseAssets,
} from './setup-wizard.mjs';

// 1. 验证 Release 资产选择与分卷自然排序
const mockAssets = [
  { name: 'manga-translator-cpu-v3.0.4.7z.001', size: 1400, browser_download_url: 'https://example.com/cpu.001' },
  { name: 'manga-translator-cuda12.6-v3.0.4.7z.002', size: 900, browser_download_url: 'https://example.com/c126.002' },
  { name: 'manga-translator-cuda12.6-v3.0.4.7z.001', size: 2000, browser_download_url: 'https://example.com/c126.001' },
  { name: 'manga-translator-cuda13.0-v3.0.4.7z.001', size: 2100, browser_download_url: 'https://example.com/c130.001' },
  { name: 'checksums.sha256', size: 100, browser_download_url: 'https://example.com/sha256' },
];

const cudaOldDriver = selectReleaseAssets(mockAssets, 'cuda', 12.6);
assert.equal(cudaOldDriver.baseName, 'manga-translator-cuda12.6-v3.0.4.7z');
assert.equal(cudaOldDriver.assets.length, 2);
assert.equal(cudaOldDriver.assets[0].name, 'manga-translator-cuda12.6-v3.0.4.7z.001');
assert.equal(cudaOldDriver.assets[1].name, 'manga-translator-cuda12.6-v3.0.4.7z.002');
assert.equal(cudaOldDriver.totalBytes, 2900);

const cudaNewDriver = selectReleaseAssets(mockAssets, 'cuda', 13.3);
assert.equal(cudaNewDriver.baseName, 'manga-translator-cuda13.0-v3.0.4.7z');

const cpuPlan = selectReleaseAssets(mockAssets, 'cpu');
assert.equal(cpuPlan.baseName, 'manga-translator-cpu-v3.0.4.7z');
assert.equal(cpuPlan.assets.length, 1);

// 2. 验证推荐安装盘符逻辑（优先空间充裕的非 C 盘）
assert.equal(
  pickRecommendedInstallDir(
    [
      { mount: 'C:\\', freeGb: 100, isSystem: true },
      { mount: 'D:\\', freeGb: 250, isSystem: false },
      { mount: 'E:\\', freeGb: 50, isSystem: false },
    ],
    'win32',
    'C:\\Users\\demo'
  ),
  path.join('D:\\', 'manga-translator-ui')
);

assert.equal(
  pickRecommendedInstallDir([{ mount: 'C:\\', freeGb: 80, isSystem: true }], 'win32', 'C:\\Users\\demo'),
  path.join('C:\\Users\\demo', 'manga-translator-ui')
);

// 3. 验证已有 manga-translator-ui 目录扫描（含嵌套目录与去重）
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mtu-setup-test-'));
try {
  const env = { ...process.env, USERPROFILE: tmpRoot, HOME: tmpRoot };
  const options = { env, encoding: 'utf8', windowsHide: true };
  const homeCheck = spawnSync(process.execPath, ['-p', 'require("node:os").homedir()'], options);
  assert.equal(homeCheck.stdout.trim(), tmpRoot);
  const installed = path.join(tmpRoot, '.codex', 'skills', 'manga-translate');
  const nestedFile = path.join(installed, 'scripts', 'local-only.txt');
  fs.mkdirSync(path.dirname(nestedFile), { recursive: true });
  fs.writeFileSync(nestedFile, 'local notes');
  fs.writeFileSync(path.join(installed, 'SKILL.md'), 'local edits');
  const args = [fileURLToPath(new URL('./setup-wizard.mjs', import.meta.url)), 'link-skill', '--target', 'codex', '--copy'];
  const update = spawnSync(process.execPath, args, options);
  assert.equal(update.status, 0, update.stderr);
  const record = JSON.parse(update.stdout).linked[0];
  assert.equal(record.method, 'copy');
  assert.equal(fs.readFileSync(nestedFile, 'utf8'), 'local notes');
  assert.equal(fs.readFileSync(path.join(record.backupPath, 'SKILL.md'), 'utf8'), 'local edits');
  const again = spawnSync(process.execPath, args, options);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout).linked[0].method, 'already_in_place');

  const fakeMtu = path.join(tmpRoot, 'manga-translator-ui');
  fs.mkdirSync(path.join(fakeMtu, 'manga_translator'), { recursive: true });
  fs.mkdirSync(path.join(fakeMtu, 'packaging', 'python'), { recursive: true });
  fs.writeFileSync(path.join(fakeMtu, 'packaging', 'python', 'python.exe'), 'stub', 'utf8');

  const found = scanExistingMtuDirs({ extraRoots: [tmpRoot], savedMtuDir: fakeMtu, envDir: null });
  assert.equal(found.length, 1, '重复命中的同一路径应去重');
  assert.equal(found[0].path, fakeMtu);
  assert.equal(found[0].hasPython, true);
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

// 4. 验证字体预设完整性
assert.equal(FONT_PRESETS.swei.fontFamily, 'Swei Gothic CJK SC');
assert.equal(FONT_PRESETS.lxgw.fontFamily, 'LXGW Marker Gothic');
assert.equal(FONT_PRESETS.system.url, null);

// 5. 验证插件形态与独立 Skill 形态的配置路径寻址（支持 Antigravity / Codex / dsh / Claude Code）
const cfgTestRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mtu-cfg-path-test-'));
try {
  // 5a. 整仓插件形态（存在 plugin.json）
  const pluginRoot = path.join(cfgTestRoot, 'plugin-install');
  const pluginScripts = path.join(pluginRoot, 'skills', 'manga-translate', 'scripts');
  fs.mkdirSync(pluginScripts, { recursive: true });
  fs.writeFileSync(path.join(pluginRoot, 'plugin.json'), '{"name":"manga-translator"}', 'utf8');
  assert.equal(
    resolveLocalConfigPath({ scriptsDir: pluginScripts, env: {}, homeDir: cfgTestRoot }),
    path.join(pluginRoot, 'local-config.json')
  );

  // 5b. 独立 Skill 形态（~/.agents/skills/manga-translate/scripts，无 plugin.json）
  const standaloneScripts = path.join(cfgTestRoot, '.agents', 'skills', 'manga-translate', 'scripts');
  fs.mkdirSync(standaloneScripts, { recursive: true });
  assert.equal(
    resolveLocalConfigPath({ scriptsDir: standaloneScripts, env: {}, homeDir: cfgTestRoot }),
    path.join(cfgTestRoot, '.config', 'manga-translator-skill', 'local-config.json')
  );

  // 5c. 环境变量显式覆盖
  const customCfg = path.join(cfgTestRoot, 'custom.json');
  assert.equal(
    resolveLocalConfigPath({ scriptsDir: standaloneScripts, env: { MANGA_TRANSLATOR_CONFIG: customCfg }, homeDir: cfgTestRoot }),
    path.resolve(customCfg)
  );
} finally {
  fs.rmSync(cfgTestRoot, { recursive: true, force: true });
}

console.log('ALL SETUP WIZARD TESTS PASSED');
