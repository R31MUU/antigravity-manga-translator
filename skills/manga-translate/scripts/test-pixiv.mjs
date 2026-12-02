#!/usr/bin/env node
/**
 * 离线单元测试：验证 Pixiv URL/ID 解析、目录名清洗、页码命名和脱敏逻辑
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildWorkPaths,
  classifyLocalCoverage,
  fetchUserIllustsMetaBatch,
  findAuthorDirByUid,
  formatNumberedWorkList,
  parsePixivTarget,
  sanitizeName,
  formatPageFileName,
  maskSecret,
  resolveProxy,
  scanLocalWorksInRoot,
} from './pixiv-fetch.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pixivScript = path.join(__dirname, 'pixiv-fetch.mjs');

assert.deepEqual(parsePixivTarget('https://www.pixiv.net/users/123456'), { kind: 'user', id: '123456' });
assert.deepEqual(parsePixivTarget('https://www.pixiv.net/en/users/123456/manga'), { kind: 'user', id: '123456' });
assert.deepEqual(parsePixivTarget('https://www.pixiv.net/artworks/98765432'), { kind: 'artwork', id: '98765432' });
assert.deepEqual(parsePixivTarget('https://www.pixiv.net/en/artworks/98765432'), { kind: 'artwork', id: '98765432' });
assert.deepEqual(parsePixivTarget('https://www.pixiv.net/user/123456/series/7890'), { kind: 'series', id: '7890' });
assert.deepEqual(parsePixivTarget('123456', 'user'), { kind: 'user', id: '123456' });
assert.deepEqual(parsePixivTarget('98765432', 'artwork'), { kind: 'artwork', id: '98765432' });

assert.equal(sanitizeName('第1話: 冒険/開始?!*  ...'), '第1話_ 冒険_開始_!_');
assert.equal(sanitizeName('   '), 'untitled');

assert.equal(formatPageFileName(0, 'https://i.pximg.net/img-original/img/2026/01/01/123_p0.png'), '001.png');
assert.equal(formatPageFileName(11, 'https://i.pximg.net/img-original/img/2026/01/01/123_p11.jpg?foo=1'), '012.jpg');

assert.equal(maskSecret('12345678_abcdef123456'), '1234***3456');
assert.equal(maskSecret('short'), '***');

// 回归验证："proxy": "auto" 应走自动检测而非字面传给 curl；"direct"/"none" 强制直连
assert.equal(
  resolveProxy(undefined, { pixiv: { proxy: 'auto' } }, { HTTPS_PROXY: 'http://127.0.0.1:7890' }, () => null),
  'http://127.0.0.1:7890'
);
assert.equal(
  resolveProxy('auto', { pixiv: { proxy: 'auto' } }, {}, () => 'http://127.0.0.1:7891'),
  'http://127.0.0.1:7891'
);
assert.equal(
  resolveProxy(undefined, { pixiv: { proxy: 'direct' } }, { HTTPS_PROXY: 'http://127.0.0.1:7890' }, () => 'http://127.0.0.1:7891'),
  null
);
assert.equal(
  resolveProxy('http://127.0.0.1:8080', { pixiv: { proxy: 'auto' } }, {}, () => null),
  'http://127.0.0.1:8080'
);

// 验证统一归档目录规范：Manga -> <作者名>_<UID> -> 原图/<作品名>_<ID> 与 中文翻译/<作品名>_<ID>-translated
const wp = buildWorkPaths('D:\\Manga', { id: '133984378', title: 'セクスアリス222', userId: '533769', userName: '赤橙セイ' });
assert.equal(wp.authorFolder, '赤橙セイ_533769');
assert.equal(wp.workFolder, 'セクスアリス222_133984378');
assert.equal(wp.workDir.endsWith(path.join('赤橙セイ_533769', '原图', 'セクスアリス222_133984378')), true);
assert.equal(wp.expectedOutputDir.endsWith(path.join('赤橙セイ_533769', '中文翻译', 'セクスアリス222_133984378-translated')), true);

// 回归验证：Pixiv 单篇 2 页中 1 页缺少图片 URL 时，必须返回非 0 退出码、ok:false、不写 pixiv_meta.json 且不触发 --extract
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixiv-fetch-test-'));
try {
  const configFile = path.join(tmpRoot, 'test-config.json');
  const proxyUrl = 'http://demo:fixture-secret@127.0.0.1:8080';
  const configEnv = { ...process.env, MANGA_TRANSLATOR_CONFIG: configFile };
  for (const args of [[pixivScript, 'config', '--proxy', proxyUrl], [path.join(__dirname, 'mtu-bridge.mjs'), 'config']]) {
    const config = spawnSync(process.execPath, args, { env: configEnv, encoding: 'utf8', windowsHide: true });
    assert.equal(config.status, 0, config.stderr);
    assert.doesNotMatch(config.stdout + config.stderr, /demo:|fixture-secret/);
    assert.equal(JSON.parse(fs.readFileSync(configFile)).pixiv.proxy, proxyUrl);
  }
  const outRoot = path.join(tmpRoot, 'out');
  const extractMarker = path.join(tmpRoot, 'extract-called.flag');
  const mockModule = path.join(tmpRoot, 'mock-pixiv-curl.cjs');
  fs.writeFileSync(
    mockModule,
    [
      "const fs = require('node:fs');",
      "const cp = require('node:child_process');",
      "const originalSpawn = cp.spawnSync;",
      "cp.spawnSync = (program, args, opts) => {",
      "  if (Array.isArray(args) && args.some((a) => String(a).includes('mtu-bridge.mjs'))) {",
      "    fs.writeFileSync(process.env.PIXIV_TEST_EXTRACT_MARKER, 'called');",
      "    return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };",
      "  }",
      "  if (!/^curl(?:\\.exe)?$/.test(program)) return originalSpawn(program, args, opts);",
      "  const url = args.at(-1);",
      "  const outIdx = args.indexOf('-o');",
      "  if (outIdx >= 0) {",
      "    fs.writeFileSync(args[outIdx + 1], 'img-bytes');",
      "    return { status: 0, stdout: '200', stderr: '' };",
      "  }",
      "  if (url.endsWith('/pages')) {",
      "    const body = [",
      "      { urls: { original: 'https://i.pximg.net/img-original/55555_p0.png' } },",
      "      { urls: {} },",
      "    ];",
      "    return { status: 0, stdout: JSON.stringify({ body }) + '\\n__HTTP_STATUS__:200', stderr: '' };",
      "  }",
      "  const body = { id: '55555', title: '缺页测试', userId: '8888', userName: '测试画师', illustType: 1, pageCount: 2 };",
      "  return { status: 0, stdout: JSON.stringify({ body }) + '\\n__HTTP_STATUS__:200', stderr: '' };",
      "};",
      "require('node:module').syncBuiltinESMExports();",
    ].join('\n'),
    'utf8'
  );

  const proc = spawnSync(
    process.execPath,
    [pixivScript, 'download', '--artwork', '55555', '--out', outRoot, '--proxy', proxyUrl, '--delay-ms', '300', '--extract'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--require="' + mockModule.replaceAll('\\', '/') + '"'].filter(Boolean).join(' '),
        PIXIV_TEST_EXTRACT_MARKER: extractMarker,
      },
    }
  );

  assert.equal(proc.status, 1, `缺页单篇下载应返回非 0 退出码，实际 stdout=${proc.stdout} stderr=${proc.stderr}`);
  const payload = JSON.parse(proc.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.proxyUsed, 'http://127.0.0.1:8080');
  assert.doesNotMatch(proc.stdout + proc.stderr, /fixture-secret/);
  assert.equal(payload.artworkCount, 0);
  assert.equal(payload.failedWorks.length, 1);
  assert.deepEqual(payload.failedWorks[0].missingPages, [2]);
  const workDir = path.join(outRoot, '测试画师_8888', '原图', '缺页测试_55555');
  assert.equal(fs.existsSync(path.join(workDir, '001.png')), true);
  assert.equal(fs.existsSync(path.join(workDir, 'pixiv_meta.json')), false, '缺页时严禁写入 pixiv_meta.json');
  assert.equal(fs.existsSync(extractMarker), false, '缺页作品严禁进入 --extract 流程');

  // 验证本地归档扫描、完整/缺页/未下载分类、批量元数据接口与编号清单落盘
  const scanOutRoot = path.join(tmpRoot, 'scan-out');
  const authorDir = path.join(scanOutRoot, '测试画师_8888');
  const rawRoot = path.join(authorDir, '原图');
  const completeDir = path.join(rawRoot, '已完整_1001');
  const partialDir = path.join(rawRoot, '缺页作品_1002');
  fs.mkdirSync(completeDir, { recursive: true });
  fs.mkdirSync(partialDir, { recursive: true });
  fs.writeFileSync(path.join(completeDir, '001.png'), 'p1');
  fs.writeFileSync(path.join(completeDir, '002.png'), 'p2');
  fs.writeFileSync(path.join(partialDir, '001.png'), 'p1');
  fs.writeFileSync(path.join(partialDir, '002.png'), ''); // 空文件不计入有效页

  assert.equal(findAuthorDirByUid(scanOutRoot, '8888'), authorDir);
  const localMap = scanLocalWorksInRoot(rawRoot);
  assert.equal(localMap.get('1001').imageCount, 2);
  assert.equal(localMap.get('1002').imageCount, 1);

  const mockUrls = [];
  const batchIds = ['1001', '1002', '1003', '1004'];
  const batchRes = await fetchUserIllustsMetaBatch(
    '8888',
    batchIds,
    {},
    0,
    (url) => {
      mockUrls.push(url);
      return {
        works: {
          '1001': { id: '1001', title: '完整作品', illustType: 1, pageCount: 2, xRestrict: 0, tags: ['漫画'] },
          '1002': { id: '1002', title: '缺页作品', illustType: 1, pageCount: 3, xRestrict: 0, tags: [] },
          '1003': { id: '1003', title: '未下载作品', illustType: 0, pageCount: 1, xRestrict: 0, tags: [] },
        },
      };
    }
  );
  assert.equal(mockUrls.length, 1);
  assert.match(mockUrls[0], /\/ajax\/user\/8888\/profile\/illusts\?.*work_category=illustManga/);
  assert.deepEqual(batchRes.failedIds, ['1004']);
  assert.equal(batchRes.artworks.length, 3);

  const cov = classifyLocalCoverage(batchRes.artworks, localMap);
  assert.deepEqual(cov.complete.map((w) => w.id), ['1001']);
  assert.deepEqual(cov.partial.map((w) => w.id), ['1002']);
  assert.deepEqual(cov.missing.map((w) => w.id), ['1003']);

  const listText = formatNumberedWorkList([...cov.partial, ...cov.missing], { headerLines: ['Test Header'] });
  assert.match(listText, /^# Test Header/m);
  assert.match(listText, /^001\. \[1002\] \(漫画, 3页, 缺页 1\/3\) 缺页作品 \| https:\/\/www\.pixiv\.net\/artworks\/1002$/m);
  assert.match(listText, /^002\. \[1003\] \(插画, 1页, 未下载\) 未下载作品 \| https:\/\/www\.pixiv\.net\/artworks\/1003$/m);

  // 端到端 CLI 验证：list --missing-only --save-list
  const mockListModule = path.join(tmpRoot, 'mock-pixiv-list.cjs');
  fs.writeFileSync(
    mockListModule,
    [
      "const cp = require('node:child_process');",
      "const originalSpawn = cp.spawnSync;",
      "cp.spawnSync = (program, args, opts) => {",
      "  if (!/^curl(?:\\.exe)?$/.test(program)) return originalSpawn(program, args, opts);",
      "  const url = args.at(-1);",
      "  if (url.endsWith('/ajax/user/8888')) {",
      "    return { status: 0, stdout: JSON.stringify({ body: { name: '测试画师' } }) + '\\n__HTTP_STATUS__:200', stderr: '' };",
      "  }",
      "  if (url.endsWith('/ajax/user/8888/profile/all')) {",
      "    return { status: 0, stdout: JSON.stringify({ body: { illusts: { '1003': null }, manga: { '1002': null, '1001': null }, mangaSeries: [] } }) + '\\n__HTTP_STATUS__:200', stderr: '' };",
      "  }",
      "  if (url.includes('/profile/illusts?')) {",
      "    return { status: 0, stdout: JSON.stringify({ body: { works: {",
      "      '1001': { id: '1001', title: '完整作品', illustType: 1, pageCount: 2, xRestrict: 0, tags: [] },",
      "      '1002': { id: '1002', title: '缺页作品', illustType: 1, pageCount: 3, xRestrict: 0, tags: [] },",
      "      '1003': { id: '1003', title: '未下载作品', illustType: 0, pageCount: 1, xRestrict: 0, tags: [] },",
      "    } } }) + '\\n__HTTP_STATUS__:200', stderr: '' };",
      "  }",
      "  return { status: 1, stdout: '', stderr: 'unexpected url: ' + url };",
      "};",
      "require('node:module').syncBuiltinESMExports();",
    ].join('\n'),
    'utf8'
  );
  const listOutPath = path.join(tmpRoot, 'missing.txt');
  const listProc = spawnSync(
    process.execPath,
    [pixivScript, 'list', '--user', '8888', '--type', 'all', '--missing-only', '--save-list', listOutPath, '--out', scanOutRoot, '--proxy', 'direct', '--delay-ms', '200', '--preview-limit', '1'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--require="' + mockListModule.replaceAll('\\', '/') + '"'].filter(Boolean).join(' '),
      },
    }
  );
  assert.equal(listProc.status, 0, `list --missing-only 失败: stdout=${listProc.stdout} stderr=${listProc.stderr}`);
  const listJson = JSON.parse(listProc.stdout);
  assert.equal(listJson.ok, true);
  assert.equal(listJson.mode, 'missing-only');
  assert.equal(listJson.counts.complete, 1);
  assert.equal(listJson.counts.partial, 1);
  assert.equal(listJson.counts.missing, 1);
  assert.equal(listJson.counts.listed, 2);
  assert.equal(listJson.truncated, true);
  assert.equal(listJson.artworks.length, 1);
  assert.equal(listJson.listPath, listOutPath);
  const savedContent = fs.readFileSync(listOutPath, 'utf8');
  assert.match(savedContent, /^001\. \[1003\]/m);
  assert.match(savedContent, /^002\. \[1002\]/m);

  // 回归验证：统一图片枚举（含 .gif 与 .tiff）、限页元数据区分总页数与已下载页、OCR 失败返回非 0、完整 OCR 自动复用、多篇首篇 404 不中断后续作品
  fs.writeFileSync(path.join(completeDir, '003.gif'), 'p3');
  fs.writeFileSync(path.join(completeDir, '004.tiff'), 'p4');
  assert.equal(scanLocalWorksInRoot(rawRoot).get('1001').imageCount, 4);

  const mockAdvanced = path.join(tmpRoot, 'mock-pixiv-advanced.cjs');
  const bridgeCallLog = path.join(tmpRoot, 'bridge-calls.jsonl');
  fs.writeFileSync(
    mockAdvanced,
    [
      "const fs = require('node:fs');",
      "const cp = require('node:child_process');",
      "const originalSpawn = cp.spawnSync;",
      "cp.spawnSync = (program, args, opts) => {",
      "  if (Array.isArray(args) && args.some((a) => String(a).includes('mtu-bridge.mjs'))) {",
      "    fs.appendFileSync(process.env.PIXIV_TEST_BRIDGE_LOG, JSON.stringify(args) + '\\n');",
      "    if (process.env.PIXIV_TEST_BRIDGE_FAIL === '1') {",
      "      return { status: 1, stdout: JSON.stringify({ ok: false, error: 'mock ocr boom' }), stderr: '' };",
      "    }",
      "    return { status: 0, stdout: JSON.stringify({ ok: true, regionCount: 2 }), stderr: '' };",
      "  }",
      "  if (!/^curl(?:\\.exe)?$/.test(program)) return originalSpawn(program, args, opts);",
      "  const url = args.at(-1);",
      "  const outIdx = args.indexOf('-o');",
      "  if (outIdx >= 0) {",
      "    fs.writeFileSync(args[outIdx + 1], 'img-bytes');",
      "    return { status: 0, stdout: '200', stderr: '' };",
      "  }",
      "  if (url.includes('/ajax/illust/40401')) {",
      "    return { status: 0, stdout: JSON.stringify({ error: true, message: 'Not Found' }) + '\\n__HTTP_STATUS__:404', stderr: '' };",
      "  }",
      "  if (url.endsWith('/ajax/illust/66666/pages')) {",
      "    const body = [",
      "      { urls: { original: 'https://i.pximg.net/img-original/66666_p0.png' } },",
      "      { urls: { original: 'https://i.pximg.net/img-original/66666_p1.png' } },",
      "      { urls: { original: 'https://i.pximg.net/img-original/66666_p2.png' } },",
      "    ];",
      "    return { status: 0, stdout: JSON.stringify({ body }) + '\\n__HTTP_STATUS__:200', stderr: '' };",
      "  }",
      "  if (url.endsWith('/ajax/illust/66666')) {",
      "    const body = { id: '66666', title: '三页漫画', userId: '8888', userName: '测试画师', illustType: 1, pageCount: 3 };",
      "    return { status: 0, stdout: JSON.stringify({ body }) + '\\n__HTTP_STATUS__:200', stderr: '' };",
      "  }",
      "  return { status: 1, stdout: '', stderr: 'unexpected url: ' + url };",
      "};",
      "require('node:module').syncBuiltinESMExports();",
    ].join('\n'),
    'utf8'
  );

  const runAdvDownload = (cliArgs, extraEnv = {}) =>
    spawnSync(process.execPath, [pixivScript, 'download', ...cliArgs], {
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--require="' + mockAdvanced.replaceAll('\\', '/') + '"'].filter(Boolean).join(' '),
        PIXIV_TEST_BRIDGE_LOG: bridgeCallLog,
        ...extraEnv,
      },
    });

  // (a) 限页下载 --max-pages 1：元数据必须同时保留作品总页数 (3) 与已下载页数 (1) 和 partial: true
  const maxPageRoot = path.join(tmpRoot, 'max-pages-out');
  const maxPageProc = runAdvDownload(['--artwork', '66666', '--max-pages', '1', '--out', maxPageRoot, '--proxy', 'direct', '--delay-ms', '300']);
  assert.equal(maxPageProc.status, 0, maxPageProc.stderr);
  const maxPageWorkDir = path.join(maxPageRoot, '测试画师_8888', '原图', '三页漫画_66666');
  const maxPageMeta = JSON.parse(fs.readFileSync(path.join(maxPageWorkDir, 'pixiv_meta.json'), 'utf8'));
  assert.equal(maxPageMeta.pageCount, 3, '限页下载元数据 pageCount 应记录作品总页数');
  assert.equal(maxPageMeta.totalPageCount, 3);
  assert.equal(maxPageMeta.downloadedPageCount, 1);
  assert.equal(maxPageMeta.partial, true);
  assert.deepEqual(maxPageMeta.pageFiles, ['001.png']);

  // (b) --extract 时 OCR 子进程退出码为 1，download 必须返回非 0 与 ok: false
  const ocrFailProc = runAdvDownload(
    ['--artwork', '66666', '--max-pages', '1', '--out', maxPageRoot, '--proxy', 'direct', '--delay-ms', '300', '--extract'],
    { PIXIV_TEST_BRIDGE_FAIL: '1' }
  );
  assert.equal(ocrFailProc.status, 1, `OCR 失败时 download 必须返回非 0 退出码: stdout=${ocrFailProc.stdout}`);
  const ocrFailJson = JSON.parse(ocrFailProc.stdout);
  assert.equal(ocrFailJson.ok, false);
  assert.equal(ocrFailJson.extractSummary[0].ok, false);

  // (c) 已有完整 OCR 工程时，再次 download --extract 应自动传 --pack-only 复用工程，不重跑 OCR
  fs.rmSync(bridgeCallLog, { force: true });
  const ocrReuseJsonDir = path.join(maxPageWorkDir, 'manga_translator_work', 'json');
  fs.mkdirSync(ocrReuseJsonDir, { recursive: true });
  fs.writeFileSync(
    path.join(ocrReuseJsonDir, '001_translations.json'),
    JSON.stringify({ [path.join(maxPageWorkDir, '001.png')]: { regions: [{ text: 'テスト', translation: '' }] } })
  );
  const ocrReuseProc = runAdvDownload(
    ['--artwork', '66666', '--max-pages', '1', '--out', maxPageRoot, '--proxy', 'direct', '--delay-ms', '300', '--extract']
  );
  assert.equal(ocrReuseProc.status, 0, ocrReuseProc.stderr);
  const ocrReuseJson = JSON.parse(ocrReuseProc.stdout);
  assert.equal(ocrReuseJson.ok, true);
  assert.equal(ocrReuseJson.extractSummary[0].reusedProject, true);
  const loggedArgs = JSON.parse(fs.readFileSync(bridgeCallLog, 'utf8').trim().split('\n').at(-1));
  assert.ok(loggedArgs.includes('--pack-only'), `复用完整 OCR 时应自动附加 --pack-only，实际参数: ${JSON.stringify(loggedArgs)}`);

  // (d) 多篇下载第一篇 404 时，不应中断循环，第二篇 66666 仍应正常下载
  const multiRoot = path.join(tmpRoot, 'multi-out');
  const multiProc = runAdvDownload(['--artwork', '40401,66666', '--out', multiRoot, '--proxy', 'direct', '--delay-ms', '300']);
  assert.equal(multiProc.status, 1, '存在失败篇目时整条命令应返回非 0');
  const multiJson = JSON.parse(multiProc.stdout);
  assert.equal(multiJson.ok, false);
  assert.equal(multiJson.artworkCount, 1, '第一篇 404 后第二篇仍应尝试并成功下载');
  assert.equal(multiJson.works[0].id, '66666');
  assert.equal(multiJson.failedWorks.length, 1);
  assert.equal(multiJson.failedWorks[0].id, '40401');
  const multiWorkDir = path.join(multiRoot, '测试画师_8888', '原图', '三页漫画_66666');
  assert.equal(fs.existsSync(path.join(multiWorkDir, '003.png')), true);
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log('ALL PIXIV UNIT TESTS PASSED');
