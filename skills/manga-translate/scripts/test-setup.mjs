#!/usr/bin/env node
/**
 * 离线单元测试：验证安装向导的 Release 资产选包、已有安装扫描、推荐盘符选择与字体预设
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

console.log('ALL SETUP WIZARD TESTS PASSED');
