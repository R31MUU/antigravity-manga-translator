#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  BATCH_OUTPUT_FORMAT_HINT,
  DEFAULT_MAX_BYTES_PER_BATCH,
  DEFAULT_MAX_INLINE_BATCH_BYTES,
  MAX_INLINE_BATCH_CHARS,
  buildGpuBuckets,
  buildSuperBatches,
  collectCollidedLocalIds,
  detectLocalWorkState,
  evaluateSuperBatchQa,
  getOuterWaitMs,
  inspectRenderedOutput,
  makeLocalWorkId,
  mergeGlossaryTerms,
  normalizeTranslatedWorks,
  parseArtworkIdsFromText,
  parseRangeArg,
  readGlossaryObject,
  serializeSuperBatchCompact,
  writeJsonAtomic,
} from './batch-pipeline.mjs';
import { buildMtuLocalArgs } from './mtu-bridge.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const batchScript = path.join(__dirname, 'batch-pipeline.mjs');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-pipeline-test-'));

try {
  const waitingForOcr = { stage: 'extract', startedAt: 1000, remainingPages: 8 };
  assert.equal(getOuterWaitMs(waitingForOcr), 210000);
  assert.equal(getOuterWaitMs({ ...waitingForOcr, remainingPages: 24 }), 450000);
  assert.equal(getOuterWaitMs({ stage: 'render', remainingPages: 43 }), 864000);
  const ocrProgress = {
    ...waitingForOcr, remainingPages: 6, lastProgressAt: 100000,
    workId: '1003', page: '007.png', pageTimesMs: [11000, 12000, 20000], heartbeatAt: 250000,
  };
  assert.equal(getOuterWaitMs(ocrProgress, 298000), 198000);
  const cooling = { stage: 'fetch', startedAt: 1000, remainingPages: 2, resumeAt: 350000 };
  assert.equal(getOuterWaitMs(cooling, 1000), 349000);
  assert.equal(getOuterWaitMs(cooling, 200000), 150000);
  assert.equal(getOuterWaitMs(cooling, 350000), 135000);
  assert.equal(getOuterWaitMs({ stage: 'catalog' }), 300000);

  // 1. 验证多目录 buildMtuLocalArgs（支持 GPU 分桶 -i dir1 dir2 ...）
  const multiArgs = buildMtuLocalArgs({
    pyInfo: { prefixArgs: [] },
    inputPaths: ['D:\\Manga\\A\\原图\\w1_101', 'D:\\Manga\\A\\原图\\w2_102'],
    outputPath: 'D:\\tmp\\out',
    configPath: 'D:\\tmp\\cfg.json',
  });
  const iIdx = multiArgs.indexOf('-i');
  assert.equal(multiArgs[iIdx + 1], 'D:\\Manga\\A\\原图\\w1_101');
  assert.equal(multiArgs[iIdx + 2], 'D:\\Manga\\A\\原图\\w2_102');
  assert.equal(multiArgs[iIdx + 3], '--config');

  // 2. 验证 GPU 分桶器（按页数切桶 + 前缀路径防碰撞）
  const buckets = buildGpuBuckets(
    [
      { id: '1', workDir: path.join(tmpRoot, 'ep_1'), pageCount: 25 },
      { id: '10', workDir: path.join(tmpRoot, 'ep_10'), pageCount: 20 }, // 与 ep_1 互为路径前缀，必须拆桶
      { id: '2', workDir: path.join(tmpRoot, 'ep_2'), pageCount: 30 },
      { id: '3', workDir: path.join(tmpRoot, 'ep_3'), pageCount: 35 }, // 20+30=50 <=60, +35=85 >60 -> 拆桶
    ],
    60
  );
  assert.equal(buckets.length, 3);
  assert.deepEqual(buckets[0].works.map((w) => w.id), ['1']);
  assert.deepEqual(buckets[1].works.map((w) => w.id), ['10', '2']);
  assert.deepEqual(buckets[2].works.map((w) => w.id), ['3']);

  // 3. 验证超级批次打包器（预算控制 + 整话不拆分 + 0 气泡直通）
  const packedRes = buildSuperBatches(
    [
      {
        id: '101',
        title: '第一话',
        pages: [
          {
            page: '001.png',
            items: [
              { id: 0, dir: 'v', src: 'あ'.repeat(400) },
              { id: 1, dir: 'h', src: 'い'.repeat(200) },
            ],
          },
        ],
      },
      {
        id: '102',
        title: '无字纯图话',
        pages: [{ page: '001.png', items: [] }],
      },
      {
        id: '103',
        title: '第三话',
        pages: [
          {
            page: '001.png',
            items: [{ id: 0, dir: 'v', src: 'う'.repeat(400) }],
          },
        ],
      },
    ],
    { maxChars: 700, maxRegions: 100, startIndex: 1, glossaryTerms: { アリス: '爱丽丝' } }
  );
  assert.deepEqual(packedRes.zeroRegionWorkIds, ['102']);
  assert.equal(packedRes.batches.length, 2);
  assert.deepEqual(packedRes.batches[0].workIds, ['101']);
  assert.deepEqual(packedRes.batches[1].workIds, ['103']);
  assert.equal(packedRes.batches[0].batchId, 'super_batch_001');
  assert.deepEqual(packedRes.batches[0].payload.works[0].pages[0].t[0], [0, 'v', 'あ'.repeat(400)]);

  // 3b. 紧凑序列化：可无损解析，且每个三元组仅占一行
  const compactText = serializeSuperBatchCompact(packedRes.batches[0].payload);
  assert.deepEqual(JSON.parse(compactText), packedRes.batches[0].payload);
  assert.equal(compactText.split('\n').filter((l) => l.trim().startsWith('[0,')).length, 1);

  // 4. 验证自动 QA 质检门禁（阻断漏翻/假名残留/缺项 + 告警空翻/爆框/术语偏差）
  const sampleSource = {
    batchId: 'super_batch_001',
    works: [
      {
        w: '201',
        title: '测试话',
        pages: [
          {
            p: '001.png',
            t: [
              [0, 'v', 'アリス、ちょっと待ってよ！'],
              [1, 'v', '本当にすごいですね'],
              [2, 'v', 'おはようございます'],
            ],
          },
        ],
      },
    ],
  };

  // 4a. 触发阻断：0 漏翻、1 假名残留、2 缺失
  const badQa = evaluateSuperBatchQa({
    sourceBatch: sampleSource,
    translatedBatch: {
      works: {
        '201': {
          '001.png': {
            '0': 'アリス、ちょっと待ってよ！',
            '1': '真的好厉害ですね',
          },
        },
      },
    },
    glossaryTerms: { アリス: '爱丽丝' },
  });
  assert.equal(badQa.ok, false);
  assert.equal(badQa.errors.some((e) => e.code === 'UNTRANSLATED_COPY' && e.id === 0), true);
  assert.equal(badQa.errors.some((e) => e.code === 'KANA_RESIDUE' && e.id === 1), true);
  assert.equal(badQa.errors.some((e) => e.code === 'MISSING_REGION' && e.id === 2), true);

  // 4b. 通过 QA 但触发术语偏差与空翻告警
  const warnQa = evaluateSuperBatchQa({
    sourceBatch: sampleSource,
    translatedBatch: {
      works: {
        '201': {
          '001.png': {
            '0': '艾莉丝，稍微等一下嘛！', // 术语表要求“爱丽丝” -> GLOSSARY_MISMATCH
            '1': '', // 原文>=6字却空翻 -> SUSPICIOUS_EMPTY
            '2': '早上好',
          },
        },
      },
    },
    glossaryTerms: { アリス: '爱丽丝' },
  });
  assert.equal(warnQa.ok, true);
  assert.equal(warnQa.warnings.some((w) => w.code === 'GLOSSARY_MISMATCH'), true);
  assert.equal(warnQa.warnings.some((w) => w.code === 'SUSPICIOUS_EMPTY'), true);

  // 5. 验证 glossary 增量合并（不覆写已有词条）
  const glossaryPath = path.join(tmpRoot, 'glossary.json');
  fs.writeFileSync(glossaryPath, JSON.stringify({ terms: { アリス: '爱丽丝' }, notes: ['保留说明'] }), 'utf8');
  const mergeRes = mergeGlossaryTerms(glossaryPath, { アリス: '企图覆盖', セイ: '星' });
  assert.equal(mergeRes.added, 1);
  const afterG = readGlossaryObject(glossaryPath);
  assert.equal(afterG.terms['アリス'], '爱丽丝');
  assert.equal(afterG.terms['セイ'], '星');
  assert.deepEqual(afterG.notes, ['保留说明']);

  // 6. 验证 CLI 端到端离线闭环（plan -> pack-super -> qa-unpack 拦截与通过 -> status）
  const authorDir = path.join(tmpRoot, '测试作者_99999');
  const rawRoot = path.join(authorDir, '原图');
  const transRoot = path.join(authorDir, '中文翻译');

  // 作品 A：已有原图 + 已有完整熟肉 -> plan 应自动识别为 rendered
  const workA = path.join(rawRoot, '测试01_1001');
  const outA = path.join(transRoot, '测试01_1001-translated');
  fs.mkdirSync(workA, { recursive: true });
  fs.mkdirSync(outA, { recursive: true });
  fs.writeFileSync(path.join(workA, '001.png'), 'raw1');
  fs.writeFileSync(path.join(outA, '001.png'), 'trans1');

  // 作品 B：已有原图 + 工程 JSON（2 个气泡） -> plan 应识别为 extracted
  const workB = path.join(rawRoot, '测试02_1002');
  const jsonDirB = path.join(workB, 'manga_translator_work', 'json');
  fs.mkdirSync(jsonDirB, { recursive: true });
  fs.writeFileSync(path.join(workB, '001.png'), 'raw1');
  fs.writeFileSync(
    path.join(jsonDirB, '001_translations.json'),
    JSON.stringify({
      [path.join(workB, '001.png')]: {
        regions: [
          { text: 'お待たせしました！', translation: '', direction: 'v' },
          { text: 'こっちだよ', translation: '', direction: 'h' },
        ],
      },
    }),
    'utf8'
  );

  // 作品 C：已有原图 + 工程 JSON（0 气泡纯图） -> pack-super 应直通 translated
  const workC = path.join(rawRoot, '测试03_1003');
  const jsonDirC = path.join(workC, 'manga_translator_work', 'json');
  fs.mkdirSync(jsonDirC, { recursive: true });
  fs.writeFileSync(path.join(workC, '001.png'), 'raw1');
  fs.writeFileSync(
    path.join(jsonDirC, '001_translations.json'),
    JSON.stringify({ [path.join(workC, '001.png')]: { regions: [] } }),
    'utf8'
  );

  // 本地状态探测
  assert.equal(
    detectLocalWorkState({ id: '1001', rawRoot, translatedRoot: transRoot }).status,
    'rendered'
  );
  assert.equal(
    detectLocalWorkState({ id: '1002', rawRoot, translatedRoot: transRoot }).status,
    'extracted'
  );

  // Pixiv 来源半成品检测：meta 声明 3 页但仅下载 1 页 -> planned；缺 meta 且 requireMeta -> planned
  const partialDir = path.join(tmpRoot, 'partial_src', '原图', '半成品_7001');
  fs.mkdirSync(partialDir, { recursive: true });
  fs.writeFileSync(path.join(partialDir, '001.png'), 'raw1');
  assert.equal(detectLocalWorkState({ id: '7001', workDir: partialDir, requireMeta: true }).status, 'planned');
  assert.equal(detectLocalWorkState({ id: '7001', workDir: partialDir, requireMeta: false }).status, 'fetched');
  fs.writeFileSync(path.join(partialDir, 'pixiv_meta.json'), JSON.stringify({ title: '半成品', pageCount: 3 }));
  assert.equal(detectLocalWorkState({ id: '7001', workDir: partialDir, requireMeta: false }).status, 'planned');
  fs.writeFileSync(path.join(partialDir, '002.png'), 'raw2');
  fs.writeFileSync(path.join(partialDir, '003.png'), 'raw3');
  assert.equal(detectLocalWorkState({ id: '7001', workDir: partialDir, requireMeta: true }).status, 'fetched');

  // 运行 CLI: plan
  const planProc = spawnSync(process.execPath, [batchScript, 'plan', '--local-dir', authorDir], { encoding: 'utf8' });
  assert.equal(planProc.status, 0, planProc.stderr);
  const planJson = JSON.parse(planProc.stdout);
  assert.equal(planJson.ok, true);
  assert.equal(planJson.summary.statusCounts.rendered, 1);
  assert.equal(planJson.summary.statusCounts.extracted, 2);
  const manifestPath = planJson.manifestPath;

  // 运行 CLI: pack-super
  const packProc = spawnSync(process.execPath, [batchScript, 'pack-super', '--manifest', manifestPath], { encoding: 'utf8' });
  assert.equal(packProc.status, 0, packProc.stderr);
  const packJson = JSON.parse(packProc.stdout);
  assert.equal(packJson.createdBatches.length, 1);
  assert.equal(packJson.zeroRegionCount, 1);
  const batchInfo = packJson.createdBatches[0];

  // 写入错误译文 -> qa-unpack 应阻断返回非 0
  fs.writeFileSync(
    batchInfo.translatedPath,
    JSON.stringify({
      batchId: batchInfo.batchId,
      works: { '1002': { '001.png': { '0': 'お待たせしました！', '1': '这边哦' } } },
    }),
    'utf8'
  );
  const badQaProc = spawnSync(
    process.execPath,
    [batchScript, 'qa-unpack', '--manifest', manifestPath, '--batch', batchInfo.batchId],
    { encoding: 'utf8' }
  );
  assert.notEqual(badQaProc.status, 0);
  const badQaOut = JSON.parse(badQaProc.stdout);
  assert.equal(badQaOut.ok, false);

  // 修复译文 + 携带 newTerms -> qa-unpack 应通过并回填工程 JSON
  fs.writeFileSync(
    batchInfo.translatedPath,
    JSON.stringify({
      batchId: batchInfo.batchId,
      newTerms: { 新キャラ: '新角色' },
      works: { '1002': { '001.png': { '0': '久等啦！', '1': '这边哦' } } },
    }),
    'utf8'
  );
  const okQaProc = spawnSync(
    process.execPath,
    [batchScript, 'qa-unpack', '--manifest', manifestPath, '--batch', batchInfo.batchId],
    { encoding: 'utf8' }
  );
  assert.equal(okQaProc.status, 0, okQaProc.stderr);
  const okQaOut = JSON.parse(okQaProc.stdout);
  assert.equal(okQaOut.ok, true);
  assert.equal(okQaOut.glossaryMerge.added, 1);

  const updatedProjB = JSON.parse(fs.readFileSync(path.join(jsonDirB, '001_translations.json'), 'utf8'));
  const bRegions = Object.values(updatedProjB)[0].regions;
  assert.equal(bRegions[0].translation, '久等啦！');
  assert.equal(bRegions[1].translation, '这边哦');

  // 运行 CLI: status
  const statusProc = spawnSync(process.execPath, [batchScript, 'status', '--manifest', manifestPath], { encoding: 'utf8' });
  assert.equal(statusProc.status, 0, statusProc.stderr);
  const statusJson = JSON.parse(statusProc.stdout);
  assert.equal(statusJson.summary.statusCounts.rendered, 1);
  assert.equal(statusJson.summary.statusCounts.translated, 2);
  assert.equal(statusJson.summary.superBatchesPending, 0);


  // 7. 通过真实 CLI 和后台进程测试协调流程，网络和 MTU 子进程使用离线替身。
  // 清理第 6 组测试遗留的未渲染旧清单，避免触发跨清单写入隔离保护（跨清单拦截由 8.13 专门验证）。
  fs.rmSync(manifestPath, { force: true });
  const coordPath = path.join(authorDir, '_batch', '协调 测试.json');
  const fakeMtu = path.join(tmpRoot, 'MTU 测试');
  const fakePython = path.join(fakeMtu, process.platform === 'win32'
    ? 'packaging/python/python.exe' : '.venv/bin/python');
  const fetchLog = path.join(tmpRoot, 'fetch.log');
  const fakeModule = path.join(tmpRoot, 'mock-child.cjs');
  fs.mkdirSync(path.dirname(fakePython), { recursive: true });
  fs.mkdirSync(path.join(fakeMtu, 'manga_translator'));
  fs.writeFileSync(fakePython, '');
  fs.writeFileSync(path.join(fakeMtu, 'pyproject.toml'), '');
  fs.writeFileSync(fakeModule, [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const cp = require('node:child_process');",
    "const originalSpawn = cp.spawnSync;",
    "cp.spawnSync = (program, args, opts) => {",
    "  if (program === process.env.MANGA_TEST_PYTHON) {",
    "    if (args[0] === '-c') {",
    "      const spec = JSON.parse(opts.input);",
    "      fs.writeFileSync(args.at(-1), JSON.stringify(spec));",
    "      return { status: 0, stdout: '', stderr: '' };",
    "    }",
    "    const to = args[args.indexOf('-o') + 1];",
    "    const config = JSON.parse(fs.readFileSync(args[args.indexOf('--config') + 1]));",
    "    for (const work of args.slice(args.indexOf('-i') + 1, args.indexOf('--config'))) {",
    "      if (!config.cli.load_text && work.endsWith('_1003') && !fs.existsSync(process.env.MANGA_TEST_OCR_DONE)) {",
    "        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);",
    "        fs.writeFileSync(process.env.MANGA_TEST_OCR_DONE, 'done');",
    "      }",
    "      const out = path.join(to, path.basename(work));",
    "      for (const file of fs.readdirSync(work).filter((name) => name.endsWith('.png'))) {",
    "        if (config.cli.load_text) {",
    "          fs.mkdirSync(out, { recursive: true });",
    "          const pjPath = path.join(work, 'manga_translator_work', 'json', path.parse(file).name + '_translations.json');",
    "          const pj = JSON.parse(fs.readFileSync(pjPath, 'utf8'));",
    "          const entry = Object.values(pj)[0];",
    "          const texts = (entry.regions || []).map((r) => r.translation || '').join('|');",
    "          fs.writeFileSync(path.join(out, file), 'rendered:' + texts);",
    "        } else {",
    "          const projectDir = path.join(work, 'manga_translator_work', 'json');",
    "          fs.mkdirSync(projectDir, { recursive: true });",
    "          const regions = work.endsWith('_1004') ? [{ text: 'おはよう', translation: '', direction: 'v', lines: [[[12, 23], [32, 23], [32, 43], [12, 43]]] }] : [];",
    "          const source = { [path.join(work, file)]: { regions } };",
    "          fs.writeFileSync(path.join(projectDir, path.parse(file).name + '_translations.json'), JSON.stringify(source));",
    "        }",
    "      }",
    "    }",
    "    return { status: 0, stdout: '', stderr: '' };",
    "  }",
    "  if (!/^curl(?:\\.exe)?$/.test(program)) return originalSpawn(program, args, opts);",
    "  const url = args.at(-1);",
    "  if (url.includes('/ajax/series/909?')) {",
    "    if (opts.timeout !== undefined) throw new Error('Outer wait budget leaked into curl');",
    "    return { status: null, error: Object.assign(new Error('test timeout'), { code: 'ETIMEDOUT' }) };",
    "  }",
    "  const out = args.indexOf('-o');",
    "  if (out >= 0) {",
    "    const seen = fs.existsSync(process.env.MANGA_TEST_FETCH_LOG);",
    "    fs.appendFileSync(process.env.MANGA_TEST_FETCH_LOG, url + '\\n');",
    "    fs.writeFileSync(args[out + 1], seen ? 'complete' : 'partial');",
    "    return { status: seen ? 0 : 28, stdout: '200', stderr: seen ? '' : 'Operation timed out' };",
    "  }",
    "  const body = url.endsWith('/pages')",
    "    ? [1, 2].map(n => ({ urls: { original: 'https://example.invalid/' + n + '.png' } }))",
    "    : { id: '1004', title: '测试04', userId: '99999', userName: '测试作者', illustType: 1, pageCount: 2 };",
    "  return { status: 0, stdout: JSON.stringify({ body }) + '\\n__HTTP_STATUS__:200', stderr: '' };",
    "};",
    "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const fixtureEnv = {
    ...process.env,
    NODE_OPTIONS: [process.env.NODE_OPTIONS,
      '--require="' + fakeModule.replaceAll('\\', '/') + '"'].filter(Boolean).join(' '),
    MANGA_TEST_PYTHON: fakePython,
    MANGA_TEST_FETCH_LOG: fetchLog,
    MANGA_TEST_OCR_DONE: path.join(tmpRoot, 'slow-ocr-done'),
  };
  const cli = (command, extra = []) => spawnSync(
    process.execPath, [batchScript, command, '--manifest', coordPath, ...extra],
    { encoding: 'utf8', timeout: 20000, env: fixtureEnv },
  );
  const result = (command, extra) => {
    const proc = cli(command, extra);
    assert.equal(proc.status, 0, proc.stderr || String(proc.error));
    return JSON.parse(proc.stdout);
  };
  const runArgs = ['--background', '--mtu-dir', fakeMtu, '--use-gpu', 'false', '--delay-ms', '400'];
  const nextArgs = ['--wait-ms', '16000'];
  const readCoord = () => JSON.parse(fs.readFileSync(coordPath, 'utf8'));
  {
    let pid;
    try {
      const catalogStalled = cli('start', ['--series', '909', '--wait-ms', 'auto']);
      assert.equal(catalogStalled.status, 1);
      assert.match(catalogStalled.stderr, /test timeout/);
      assert.equal(fs.existsSync(coordPath), false);
      result('plan', ['--local-dir', authorDir]);
      const workD = path.join(rawRoot, '测试04_1004');
      fs.mkdirSync(workD);
      fs.writeFileSync(path.join(workD, '001.png'), 'existing raw');
      const state = readCoord();
      state.source = { mode: 'series', seriesId: '101' };
      state.works.find(({ id }) => id === '1003').status = 'fetched';
      fs.unlinkSync(path.join(jsonDirC, '001_translations.json'));
      state.works.push({ id: '1004', title: '测试04', status: 'planned', workDir: workD, pageCount: 1 });
      fs.writeFileSync(coordPath, JSON.stringify(state));
      assert.equal(result('next').event, 'blocked');
      const writer = path.join(coordPath + '.writers', process.pid + '-a');
      fs.mkdirSync(writer, { recursive: true });
      state.coordinator = {
        state: 'running', pid: process.pid, logPath: 'test log',
        progress: { stage: 'extract', startedAt: Date.now() - 200000,
          remainingPages: 1, pages: [['1003', '001.png']] },
      };
      fs.writeFileSync(coordPath, JSON.stringify(state));
      try {
        const incompleteProject = path.join(jsonDirC, '001_translations.json');
        fs.writeFileSync(incompleteProject, '{"partial":');
        assert.deepEqual(result('wait-window'), { stage: 'extract', outerWaitMs: 105000 });
        fs.writeFileSync(incompleteProject, '{}');
        assert.deepEqual(result('wait-window'), { stage: 'extract', outerWaitMs: 90000 });
        assert.equal(result('next', ['--wait-ms', '0']).event, 'waiting');
        state.coordinator.progress = { stage: 'dispatch', startedAt: Date.now() - 61000 };
        writeJsonAtomic(coordPath, state);
        assert.deepEqual(result('wait-window'), { stage: 'dispatch', outerWaitMs: 60000 });
        const waiting = promisify(execFile)(process.execPath, [
          batchScript, 'next', '--manifest', coordPath, '--wait-ms', 'auto',
        ], { timeout: 5000, env: fixtureEnv });
        const early = await Promise.race([
          waiting,
          new Promise((resolve) => setTimeout(() => resolve(null), 600)),
        ]);
        assert.equal(early, null, 'outdated dispatch time must not end auto waiting');
        assert.equal(readCoord().coordinator.state, 'running');
        state.coordinator.state = 'done';
        writeJsonAtomic(coordPath, state);
        assert.equal(JSON.parse((await waiting).stdout).event, 'done');
      } finally {
        fs.rmSync(path.join(jsonDirC, '001_translations.json'), { force: true });
        fs.rmdirSync(writer);
      }

      pid = result('run', runArgs).pid;
      assert.equal(fs.existsSync(fixtureEnv.MANGA_TEST_OCR_DONE), false, 'startup must return before slow OCR completes');
      const readRetryWork = () => readCoord().works.find(({ id }) => id === '1004');
      const fetchDeadline = Date.now() + 12000;
      let failed = readRetryWork();
      while (failed.status !== 'failed_fetch' && Date.now() < fetchDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        failed = readRetryWork();
      }
      assert.equal(failed.status, 'failed_fetch');
      assert.deepEqual(failed.fetch.missingPages, [2]);
      assert.ok(failed.fetch.retryAt > Date.now(), 'transport timeout should defer a retry');
      assert.equal(result('next', ['--wait-ms', '500']).event, 'waiting');
      assert.equal(fs.existsSync(path.join(workD, '002.png')), false);
      assert.equal(fs.existsSync(path.join(workD, '002.png.part')), false);

      const ready = result('start', ['--wait-ms', 'auto']);
      assert.equal(fs.existsSync(fixtureEnv.MANGA_TEST_OCR_DONE), true);
      assert.equal(ready.event, 'batch_ready');
      assert.equal(ready.manifestPath, coordPath);
      assert.equal(ready.batchId, 'super_batch_001');
      assert.deepEqual(result('wait-window', ['--batch', ready.batchId]), { stage: 'render', outerWaitMs: 144000 });
      assert.equal(ready.submitWaitMs, 144000, 'batch_ready 应直接附带与 wait-window --batch 一致的 submitWaitMs');
      assert.equal(ready.outputFormat, BATCH_OUTPUT_FORMAT_HINT, 'batch_ready 应附带紧凑译文格式提示');
      assert.equal(ready.inlined, true);
      assert.equal(ready.previewRoots, undefined, 'batch_ready 应省略冗余的 previewRoots');
      const previewArgs = ['--work', '1004', '--page', '002.png', '--mtu-dir', fakeMtu];
      const cropped = result('preview', [...previewArgs, '--regions', '0']);
      assert.equal(cropped.rawPath, path.join(workD, '002.png'));
      assert.deepEqual(cropped.regions, [{ id: 0, box: [12, 23, 32, 43] }]);
      assert.deepEqual(JSON.parse(fs.readFileSync(cropped.previewPath, 'utf8')).regions, cropped.regions);
      assert.deepEqual(result('preview', previewArgs).regions, []);
      assert.equal(cli('preview', [...previewArgs, '--regions', '999']).status, 1);
      const source = fs.readFileSync(ready.sourcePath, 'utf8');
      assert.deepEqual(ready.inlineSource, JSON.parse(source));
      assert.deepEqual(ready.inlineSource.works.map(({ w }) => w), ['1002', '1004']);
      assert.ok(MAX_INLINE_BATCH_CHARS >= 24000);
      assert.ok(DEFAULT_MAX_INLINE_BATCH_BYTES > 0 && DEFAULT_MAX_INLINE_BATCH_BYTES <= 9500);
      // <=9KB UTF-8 默认保持内联
      fs.writeFileSync(ready.sourcePath, JSON.stringify({ ...ready.inlineSource, glossary: { small: '字'.repeat(2000) } }));
      const smallInlined = result('next');
      assert.equal(smallInlined.inlined, true, '<=9KB UTF-8 批次应保持内联');
      assert.ok(Buffer.byteLength(JSON.stringify(smallInlined), 'utf8') <= DEFAULT_MAX_INLINE_BATCH_BYTES);
      // 约 11KB UTF-8（字符数仅 ~3800）默认不内联以防 10KB 终端截断，但显式 --inline-max-bytes 24000 可开启内联
      fs.writeFileSync(ready.sourcePath, JSON.stringify({ ...ready.inlineSource, glossary: { medium: '字'.repeat(3600) } }));
      const mediumDefault = result('next');
      assert.equal(mediumDefault.inlined, false, '超过默认 9KB UTF-8 上限时应回落文件路径，避免终端截断');
      assert.equal(mediumDefault.inlineSource, undefined);
      const mediumForced = result('next', ['--inline-max-bytes', '24000']);
      assert.equal(mediumForced.inlined, true, '显式提高 --inline-max-bytes 时应允许内联');
      const disabledInline = result('next', ['--inline-max-bytes', '0']);
      assert.equal(disabledInline.inlined, false, '--inline-max-bytes 0 应禁用内联');
      // 超过 MAX_INLINE_BATCH_CHARS 即使调大字节上限也不内联
      fs.writeFileSync(ready.sourcePath, JSON.stringify({ ...ready.inlineSource, glossary: { long: 'a'.repeat(MAX_INLINE_BATCH_CHARS + 500) } }));
      const oversized = result('next', ['--inline-max-bytes', '100000']);
      assert.equal(oversized.inlined, false);
      assert.equal(oversized.sourcePath, ready.sourcePath);
      assert.equal(oversized.inlineSource, undefined);
      fs.writeFileSync(ready.sourcePath, source);
      assert.equal(cli('pack-super').status, 1);
      assert.equal(cli('run', runArgs).status, 1);
      assert.equal(cli('plan', ['--local-dir', authorDir]).status, 1);
      const submitArgs = ['--batch', ready.batchId, '--translated', ready.translatedPath];
      const data = { batchId: ready.batchId, works: {
        '1002': { '001.png': { '0': 'お待たせしました！', '1': '这边哦' } },
        '1004': { '001.png': { '0': '早上好' }, '002.png': { '0': '早上好' } },
      } };
      fs.writeFileSync(ready.translatedPath, JSON.stringify(data));
      const repair = result('submit', [...submitArgs, '--wait-ms', 'auto']);
      assert.equal(repair.submission.status, 'queued');
      assert.equal(repair.event, 'qa_repair');
      assert.equal(repair.submitWaitMs, 144000, 'qa_repair 应附带动态 submitWaitMs');
      assert.deepEqual(JSON.parse(fs.readFileSync(repair.qaPath, 'utf8')).errors.map(({ id }) => id), [0]);
      assert.equal(result('submit', submitArgs).status, 'qa_rejected');

      process.kill(pid);
      const stoppedAt = Date.now() + 5000;
      while (result('next').event !== 'blocked') {
        assert.ok(Date.now() < stoppedAt, 'coordinator should be stopped');
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      // status 应返回 coordinator.alive=false 与精确 logPath，next 瞬时探测也应带 logPath
      const deadStatus = result('status');
      assert.equal(deadStatus.coordinator.alive, false);
      assert.equal(deadStatus.coordinator.state, 'running');
      assert.ok(deadStatus.coordinator.logPath.endsWith(path.join('logs', 'coordinator.log')));
      const blockedProbe = result('next');
      assert.equal(blockedProbe.event, 'blocked');
      assert.equal(blockedProbe.logPath, deadStatus.coordinator.logPath);

      // next --wait-ms auto 在协调器意外退出后应自动拉起并直接返回 qa_repair（无需手工 run --background）
      const autoRecovered = result('next', ['--wait-ms', 'auto', '--mtu-dir', fakeMtu, '--use-gpu', 'false', '--delay-ms', '400']);
      assert.equal(autoRecovered.event, 'qa_repair');
      assert.equal(autoRecovered.batchId, repair.batchId);
      const liveStatus = result('status');
      assert.equal(liveStatus.coordinator.alive, true);
      pid = liveStatus.coordinator.pid;
      assert.ok(pid > 0);
      data.works['1002']['001.png']['0'] = '久等啦！';
      const stdinQueued = spawnSync(process.execPath, [batchScript, 'submit', '--manifest', coordPath, '--batch', ready.batchId, '--translated', '-'], {
        encoding: 'utf8',
        input: JSON.stringify(data),
      });
      assert.equal(stdinQueued.status, 0, stdinQueued.stderr);
      assert.equal(JSON.parse(stdinQueued.stdout).status, 'queued');
      const done = result('next', ['--wait-ms', 'auto']);
      assert.equal(done.event, 'done', JSON.stringify(done) + '\n' +
        fs.readFileSync(readCoord().coordinator.logPath, 'utf8'));
      // 已完成清单再次 start --manifest 应直接返回 done（不重启后台进程）
      const doneStart = result('start', ['--wait-ms', 'auto']);
      assert.equal(doneStart.event, 'done');
      assert.equal(readCoord().coordinator.pid, pid);
      assert.equal(done.rendered, 4);
      assert.equal(done.totalPages, 5);
      assert.equal(done.originalPages, 5);
      assert.equal(done.outputPages, 5);
      assert.equal(done.translatedWorks + done.passthroughWorks, 4);
      fs.writeFileSync(ready.translatedPath, JSON.stringify(data));
      assert.equal(result('submit', submitArgs).status, 'applied');
      assert.equal(fs.readFileSync(path.join(workD, '001.png'), 'utf8'), 'existing raw');
      assert.equal(fs.readFileSync(path.join(workD, '002.png'), 'utf8'), 'complete');
      assert.deepEqual(fs.readFileSync(fetchLog, 'utf8').trim().split(/\r?\n/),
        ['https://example.invalid/2.png', 'https://example.invalid/2.png']);
      assert.equal(readCoord().works.find(({ id }) => id === '1003').status, 'rendered');
      // 强化断言：有气泡作品（含复用已有 OCR 的 1002 与新提取的 1004）必须由渲染器输出译文，绝不能直接复制原图；真 0 气泡的 1003 才复制原图
      assert.equal(fs.readFileSync(path.join(transRoot, '测试02_1002-translated', '001.png'), 'utf8'), 'rendered:久等啦！|这边哦');
      assert.equal(fs.readFileSync(path.join(transRoot, '测试04_1004-translated', '001.png'), 'utf8'), 'rendered:早上好');
      assert.equal(fs.readFileSync(path.join(transRoot, '测试04_1004-translated', '002.png'), 'utf8'), 'rendered:早上好');
      assert.equal(fs.readFileSync(path.join(transRoot, '测试03_1003-translated', '001.png'), 'utf8'), 'raw1');
      assert.equal(readCoord().works.find(({ id }) => id === '1002').regionCount, 2);
      assert.equal(readCoord().works.find(({ id }) => id === '1004').regionCount, 2);
      assert.equal(readCoord().works.find(({ id }) => id === '1003').regionCount, 0);

      const newPlanPath = path.join(authorDir, '_batch', '新清单 start.json');
      const newPlan = result('start', ['--local-dir', authorDir, '--manifest', newPlanPath, ...runArgs, ...nextArgs]);
      assert.equal(newPlan.event, 'done');
      assert.equal(newPlan.manifestPath, newPlanPath);
      assert.equal(newPlan.rendered, 4);
    } finally {
      if (pid) {
        try { process.kill(pid); } catch (err) { if (err.code !== 'ESRCH') throw err; }
      }
    }
  }

  // 8. 回归测试：覆盖 5 项批处理逻辑缺陷（复用 OCR 渲染、损坏 JSON 拦截、无数字后缀本地目录防串话、缩范围批次同步、0 气泡回填拦截）
  {
    const regRoot = path.join(tmpRoot, 'regressions');
    const runBatch = (extraArgs) =>
      spawnSync(process.execPath, [batchScript, ...extraArgs], {
        encoding: 'utf8',
        timeout: 20000,
        env: fixtureEnv,
      });

    // 8.1 复用已有 OCR 工程 -> plan -> pack-super -> qa-unpack -> render：必须更新 regionCount 且走渲染而非复制原图
    const reuseAuthor = path.join(regRoot, 'reuse_ocr');
    const reuseWork = path.join(reuseAuthor, '原图', '复用测试_2001');
    const reuseJsonDir = path.join(reuseWork, 'manga_translator_work', 'json');
    fs.mkdirSync(reuseJsonDir, { recursive: true });
    fs.writeFileSync(path.join(reuseWork, '001.png'), 'raw-reuse-img');
    fs.writeFileSync(
      path.join(reuseJsonDir, '001_translations.json'),
      JSON.stringify({ [path.join(reuseWork, '001.png')]: { regions: [{ text: 'こんにちは', translation: '', direction: 'v' }] } })
    );
    const reusePlan = JSON.parse(runBatch(['plan', '--local-dir', reuseAuthor]).stdout);
    const reuseManifestPath = reusePlan.manifestPath;
    const reusePack = JSON.parse(runBatch(['pack-super', '--manifest', reuseManifestPath]).stdout);
    assert.equal(reusePack.createdBatches.length, 1);
    const reuseManifestAfterPack = JSON.parse(fs.readFileSync(reuseManifestPath, 'utf8'));
    assert.equal(reuseManifestAfterPack.works[0].regionCount, 1, '复用已有 OCR 打包后必须更新清单 regionCount');
    fs.writeFileSync(
      reusePack.createdBatches[0].translatedPath,
      JSON.stringify({ batchId: reusePack.createdBatches[0].batchId, works: { '2001': { '001.png': { '0': '你好呀' } } } })
    );
    const reuseQa = runBatch(['qa-unpack', '--manifest', reuseManifestPath, '--batch', reusePack.createdBatches[0].batchId]);
    assert.equal(reuseQa.status, 0, reuseQa.stderr);
    const reuseRender = runBatch(['render', '--manifest', reuseManifestPath, '--mtu-dir', fakeMtu, '--use-gpu', 'false']);
    assert.equal(reuseRender.status, 0, reuseRender.stderr);
    const reuseRenderJson = JSON.parse(reuseRender.stdout);
    assert.equal(reuseRenderJson.copiedZeroRegionNow, 0);
    assert.equal(reuseRenderJson.renderedNow, 1);
    assert.equal(
      fs.readFileSync(path.join(reuseAuthor, '中文翻译', '复用测试_2001-translated', '001.png'), 'utf8'),
      'rendered:你好呀'
    );

    // 8.2 截断损坏的 OCR 工程 JSON 绝不能被当成无字作品复制原图
    const brokenAuthor = path.join(regRoot, 'broken_ocr');
    const brokenWork = path.join(brokenAuthor, '原图', '损坏测试_2002');
    const brokenJsonDir = path.join(brokenWork, 'manga_translator_work', 'json');
    fs.mkdirSync(brokenJsonDir, { recursive: true });
    fs.writeFileSync(path.join(brokenWork, '001.png'), 'raw-broken-img');
    fs.writeFileSync(path.join(brokenJsonDir, '001_translations.json'), '{"truncated":');
    const brokenPlan = JSON.parse(runBatch(['plan', '--local-dir', brokenAuthor]).stdout);
    assert.equal(brokenPlan.summary.statusCounts.fetched, 1, '损坏的工程 JSON 在 plan 阶段不应判为 extracted');
    assert.equal(brokenPlan.summary.statusCounts.extracted || 0, 0);
    // 即使人工/旧状态已标为 extracted，pack-super 也必须拦截并标为 failed_extract，而非零气泡 translated
    const brokenManifestPath = brokenPlan.manifestPath;
    const brokenManifest = JSON.parse(fs.readFileSync(brokenManifestPath, 'utf8'));
    brokenManifest.works[0].status = 'extracted';
    fs.writeFileSync(brokenManifestPath, JSON.stringify(brokenManifest));
    const brokenPack = JSON.parse(runBatch(['pack-super', '--manifest', brokenManifestPath]).stdout);
    assert.equal(brokenPack.ok, false);
    assert.equal(brokenPack.zeroRegionCount, 0);
    assert.equal(brokenPack.failedCount, 1);
    const brokenAfterPack = JSON.parse(fs.readFileSync(brokenManifestPath, 'utf8'));
    assert.equal(brokenAfterPack.works[0].status, 'failed_extract');
    assert.equal(fs.existsSync(path.join(brokenAuthor, '中文翻译', '损坏测试_2002-translated')), false);
    // 同样，即使被强行标成 translated 且 regionCount=0，render 也必须拒绝复制原图
    brokenAfterPack.works[0].status = 'translated';
    brokenAfterPack.works[0].regionCount = 0;
    fs.writeFileSync(brokenManifestPath, JSON.stringify(brokenAfterPack));
    const brokenRender = JSON.parse(runBatch(['render', '--manifest', brokenManifestPath, '--mtu-dir', fakeMtu, '--use-gpu', 'false']).stdout);
    assert.equal(brokenRender.ok, false);
    assert.equal(brokenRender.copiedZeroRegionNow, 0);
    assert.equal(brokenRender.failedNow, 1);
    assert.equal(fs.existsSync(path.join(brokenAuthor, '中文翻译', '损坏测试_2002-translated')), false);

    // 8.3 无数字后缀本地目录（Alpha / Beta）切片与倒序重规划：稳定 ID，绝不串话
    const localAuthor = path.join(regRoot, 'local_stable_id');
    for (const [name, src] of [['Alpha', 'アルファ'], ['Beta', 'ベータ']]) {
      const wDir = path.join(localAuthor, '原图', name);
      const jDir = path.join(wDir, 'manga_translator_work', 'json');
      fs.mkdirSync(jDir, { recursive: true });
      fs.writeFileSync(path.join(wDir, '001.png'), `raw-${name}`);
      fs.writeFileSync(
        path.join(jDir, '001_translations.json'),
        JSON.stringify({ [path.join(wDir, '001.png')]: { regions: [{ text: src, translation: '', direction: 'v' }] } })
      );
    }
    const alphaPlan = JSON.parse(runBatch(['plan', '--local-dir', localAuthor, '--max-works', '1']).stdout);
    const localManifestPath = alphaPlan.manifestPath;
    const alphaId = JSON.parse(fs.readFileSync(localManifestPath, 'utf8')).works[0].id;
    assert.equal(alphaId, makeLocalWorkId('Alpha').id);
    const alphaPack = JSON.parse(runBatch(['pack-super', '--manifest', localManifestPath]).stdout);
    fs.writeFileSync(
      alphaPack.createdBatches[0].translatedPath,
      JSON.stringify({ batchId: alphaPack.createdBatches[0].batchId, works: { [alphaId]: { '001.png': { '0': '阿尔法' } } } })
    );
    assert.equal(runBatch(['qa-unpack', '--manifest', localManifestPath, '--batch', alphaPack.createdBatches[0].batchId]).status, 0);
    // 切片改选 Beta：必须获得独立稳定 ID，不能继承 Alpha 的 translated 状态
    const betaPlan = JSON.parse(runBatch(['plan', '--local-dir', localAuthor, '--start-index', '1', '--max-works', '1']).stdout);
    const betaManifest = JSON.parse(fs.readFileSync(localManifestPath, 'utf8'));
    assert.equal(betaManifest.works.length, 1);
    assert.equal(betaManifest.works[0].workFolder, 'Beta');
    assert.notEqual(betaManifest.works[0].id, alphaId);
    assert.equal(betaManifest.works[0].id, makeLocalWorkId('Beta').id);
    assert.equal(betaManifest.works[0].status, 'extracted', 'Beta 严禁继承 Alpha 的 translated 状态');
    assert.equal(betaPlan.summary.statusCounts.translated || 0, 0);
    // 倒序全选时 ID 依然稳定
    runBatch(['plan', '--local-dir', localAuthor, '--order', 'desc']);
    const descManifest = JSON.parse(fs.readFileSync(localManifestPath, 'utf8'));
    assert.deepEqual(
      descManifest.works.map((w) => [w.workFolder, w.id]),
      [['Beta', makeLocalWorkId('Beta').id], ['Alpha', makeLocalWorkId('Alpha').id]]
    );

    // 8.4 缩小任务范围后，旧待翻包必须作废清理，提交新范围译文不再因旧作品缺失被 QA 拒绝
    const shrinkAuthor = path.join(regRoot, 'shrink_scope');
    for (const [folder, src] of [['01话_3001', '第一話テスト'], ['02话_3002', '第二話テスト']]) {
      const wDir = path.join(shrinkAuthor, '原图', folder);
      const jDir = path.join(wDir, 'manga_translator_work', 'json');
      fs.mkdirSync(jDir, { recursive: true });
      fs.writeFileSync(path.join(wDir, '001.png'), `raw-${folder}`);
      fs.writeFileSync(
        path.join(jDir, '001_translations.json'),
        JSON.stringify({ [path.join(wDir, '001.png')]: { regions: [{ text: src, translation: '', direction: 'v' }] } })
      );
    }
    const shrinkPlan1 = JSON.parse(runBatch(['plan', '--local-dir', shrinkAuthor]).stdout);
    const shrinkManifestPath = shrinkPlan1.manifestPath;
    const shrinkPack1 = JSON.parse(runBatch(['pack-super', '--manifest', shrinkManifestPath]).stdout);
    assert.equal(shrinkPack1.createdBatches[0].worksCount, 2);
    // 缩小范围只保留第 2 话（3002）
    runBatch(['plan', '--local-dir', shrinkAuthor, '--start-index', '1', '--max-works', '1']);
    const shrinkManifestAfter = JSON.parse(fs.readFileSync(shrinkManifestPath, 'utf8'));
    assert.deepEqual(Object.keys(shrinkManifestAfter.superBatches), [], '缩小范围后包含已移除作品的旧待翻包应被作废清理');
    assert.equal(shrinkManifestAfter.works[0].id, '3002');
    assert.equal(shrinkManifestAfter.works[0].status, 'extracted');
    assert.equal(shrinkManifestAfter.works[0].batchId, null);
    const shrinkPack2 = JSON.parse(runBatch(['pack-super', '--manifest', shrinkManifestPath]).stdout);
    assert.equal(shrinkPack2.createdBatches.length, 1);
    assert.equal(shrinkPack2.createdBatches[0].worksCount, 1);
    fs.writeFileSync(
      shrinkPack2.createdBatches[0].translatedPath,
      JSON.stringify({ batchId: shrinkPack2.createdBatches[0].batchId, works: { '3002': { '001.png': { '0': '第二话测试' } } } })
    );
    const shrinkQa = runBatch(['qa-unpack', '--manifest', shrinkManifestPath, '--batch', shrinkPack2.createdBatches[0].batchId]);
    assert.equal(shrinkQa.status, 0, shrinkQa.stderr);
    assert.equal(JSON.parse(shrinkQa.stdout).ok, true);

    // 8.5 打包后工程气泡被清空，提交有效译文实际写入 0 个气泡时，严禁将批次标为 applied 或作品标为 translated
    const zeroWriteAuthor = path.join(regRoot, 'zero_write_apply');
    const zwWork = path.join(zeroWriteAuthor, '原图', '回填校验_4001');
    const zwJsonDir = path.join(zwWork, 'manga_translator_work', 'json');
    const zwJsonPath = path.join(zwJsonDir, '001_translations.json');
    fs.mkdirSync(zwJsonDir, { recursive: true });
    fs.writeFileSync(path.join(zwWork, '001.png'), 'raw-zw');
    fs.writeFileSync(
      zwJsonPath,
      JSON.stringify({ [path.join(zwWork, '001.png')]: { regions: [{ text: '助けて！', translation: '', direction: 'v' }] } })
    );
    const zwPlan = JSON.parse(runBatch(['plan', '--local-dir', zeroWriteAuthor]).stdout);
    const zwManifestPath = zwPlan.manifestPath;
    const zwPack = JSON.parse(runBatch(['pack-super', '--manifest', zwManifestPath]).stdout);
    // 打包完成后把工程中的气泡清空
    fs.writeFileSync(zwJsonPath, JSON.stringify({ [path.join(zwWork, '001.png')]: { regions: [] } }));
    fs.writeFileSync(
      zwPack.createdBatches[0].translatedPath,
      JSON.stringify({ batchId: zwPack.createdBatches[0].batchId, works: { '4001': { '001.png': { '0': '救命！' } } } })
    );
    const zwQa = runBatch(['qa-unpack', '--manifest', zwManifestPath, '--batch', zwPack.createdBatches[0].batchId]);
    assert.equal(zwQa.status, 1, '实际写入 0 个气泡时 qa-unpack 应返回非 0 退出码');
    const zwQaOut = JSON.parse(zwQa.stdout);
    assert.equal(zwQaOut.ok, false);
    assert.equal(zwQaOut.applyFailures.length, 1);
    assert.equal(zwQaOut.applyFailures[0].expectedRegions, 1);
    assert.equal(zwQaOut.applyFailures[0].updatedRegions, 0);
    const zwManifestAfter = JSON.parse(fs.readFileSync(zwManifestPath, 'utf8'));
    assert.notEqual(zwManifestAfter.superBatches[zwPack.createdBatches[0].batchId].status, 'applied');
    assert.equal(zwManifestAfter.works[0].status, 'failed_extract');

    // 8.6 --artworks / --id-file + --range 建单与编号清单解析（不把行号 001 当成作品 ID，同一切片复用 manifest）
    assert.deepEqual(parseRangeArg('1-30'), { startIndex: 0, maxWorks: 30, start: 1, end: 30 });
    assert.deepEqual(parseRangeArg('15'), { startIndex: 14, maxWorks: 1, start: 15, end: 15 });
    assert.throws(() => parseRangeArg('0-5'));
    assert.throws(() => parseRangeArg('10-5'));

    const numberedText = [
      '# Author: 测试画师 (533769) | Total: 3',
      '',
      '001. [150514738] (插画, 1页, 未下载) サンキューメイアリ | https://www.pixiv.net/artworks/150514738',
      '002. [150174657] (漫画, 15页, 缺页 12/15) 秋例大祭13新刊サンプル',
      '003. 144264423 (插画, 1页, 未下载) 2026-12-01 测试标题',
      '004. [150514738] 重复项应自动去重',
    ].join('\n');
    assert.deepEqual(parseArtworkIdsFromText(numberedText), ['150514738', '150174657', '144264423']);
    assert.deepEqual(
      parseArtworkIdsFromText('1001, https://www.pixiv.net/artworks/1002, 1001', { allowShortPlain: true }),
      ['1001', '1002']
    );
    assert.deepEqual(
      parseArtworkIdsFromText(JSON.stringify({ artworks: [{ id: '2001' }, { id: 2002 }] })),
      ['2001', '2002']
    );

    const listAuthorDir = path.join(regRoot, '测试画师_533769');
    const existingRaw = path.join(listAuthorDir, '原图', '作品B_150174657');
    fs.mkdirSync(existingRaw, { recursive: true });
    fs.writeFileSync(path.join(existingRaw, '001.png'), 'raw-p1');
    fs.writeFileSync(
      path.join(existingRaw, 'pixiv_meta.json'),
      JSON.stringify({ id: '150174657', title: '作品B', pageCount: 1, pageFiles: ['001.png'] })
    );
    const idFilePath = path.join(listAuthorDir, 'missing_works.txt');
    fs.writeFileSync(idFilePath, numberedText, 'utf8');

    const incompleteRaw = path.join(listAuthorDir, '原图', '未下完_150514738');
    fs.mkdirSync(incompleteRaw, { recursive: true });
    fs.writeFileSync(path.join(incompleteRaw, '001.png'), 'only cached page');
    const idPlanRes1 = runBatch(['plan', '--id-file', idFilePath, '--range', '1-2', '--author-dir', listAuthorDir]);
    assert.equal(idPlanRes1.status, 0, idPlanRes1.stderr);
    const idPlan1 = JSON.parse(idPlanRes1.stdout);
    assert.equal(idPlan1.ok, true);
    assert.equal(idPlan1.source.mode, 'artworks');
    assert.equal(idPlan1.source.range, '1-2');
    assert.match(idPlan1.manifestPath, /artworks_[0-9a-f]{8}[\\/]manifest\.json$/);
    const idManifest1 = JSON.parse(fs.readFileSync(idPlan1.manifestPath, 'utf8'));
    assert.equal(idManifest1.works[0].expectedPageCount, 0);
    assert.deepEqual(idManifest1.works.map((w) => [w.id, w.status]), [
      ['150514738', 'planned'],
      ['150174657', 'fetched'],
    ]);

    const idPlanRes2 = runBatch(['plan', '--artworks', '150514738,150174657', '--author-dir', listAuthorDir]);
    assert.equal(idPlanRes2.status, 0, idPlanRes2.stderr);
    assert.equal(JSON.parse(idPlanRes2.stdout).manifestPath, idPlan1.manifestPath, '相同作品集合应复用同一 manifest 路径');

    // 8.7 回归：无 # 注释页眉（含 Pixiv UID / users URL）不得误抓作者 UID，且 --user + --id-file 命中本地作者目录不得崩溃
    const unprefixedHeaderText = [
      '测试画师（Pixiv UID 533769）本机未下载作品',
      '核对日期 2026-12-01（北京时间）',
      '作者主页 https://www.pixiv.net/users/533769',
      'Pixiv 当前可见 682 件，本机已找到 309 件，未找到 373 件。',
      '',
      '001. 作品一 ｜ 插画 ｜ 1 页 ｜ 2026-10-06 ｜ https://www.pixiv.net/artworks/150514738',
      '002. 作品二 ｜ 插画 ｜ 1 页 ｜ 2026-10-05 ｜ https://www.pixiv.net/artworks/150174657',
      '003. 作品三 ｜ 插画 ｜ 1 页 ｜ 2026-10-04 ｜ https://www.pixiv.net/artworks/144264423',
    ].join('\n');
    assert.deepEqual(
      parseArtworkIdsFromText(unprefixedHeaderText),
      ['150514738', '150174657', '144264423'],
      '无 # 页眉中的 Pixiv UID 533769 与 users/533769 不应被误识别为作品 ID'
    );
    const unprefixedListFile = path.join(listAuthorDir, 'unprefixed_missing.txt');
    fs.writeFileSync(unprefixedListFile, unprefixedHeaderText, 'utf8');
    const userPlanRes = runBatch([
      'plan', '--user', '533769', '--id-file', unprefixedListFile, '--range', '1-2', '--out', regRoot,
    ]);
    assert.equal(userPlanRes.status, 0, `plan --user --id-file 命中本地作者目录不应报错: ${userPlanRes.stderr}`);
    const userPlanOut = JSON.parse(userPlanRes.stdout);
    assert.equal(userPlanOut.authorDir, listAuthorDir);
    assert.equal(userPlanOut.source.userName, '测试画师');
    assert.equal(userPlanOut.manifestPath, idPlan1.manifestPath, '应与 --author-dir 生成完全一致的 manifest 路径与切片');

    // 8.8 回归：evaluateSuperBatchQa 原生支持作品二维数组、页级数组与纯汉字同形译文（如“新刊！”）
    const compactSourceBatch = {
      batchId: 'super_batch_compact',
      works: [
        {
          w: '301',
          title: '二维数组测试',
          pages: [
            { p: '001.png', t: [[0, 'v', '新刊！'], [1, 'v', 'おはよう']] },
            { p: '002.png', t: [[0, 'h', 'ありがとう']] },
          ],
        },
        {
          w: '302',
          title: '页级数组测试',
          pages: [
            { p: '001.png', t: [[2, 'v', 'テスト'], [5, 'h', 'すごい']] },
          ],
        },
      ],
    };
    const compactQaOk = evaluateSuperBatchQa({
      sourceBatch: compactSourceBatch,
      translatedBatch: {
        batchId: 'super_batch_compact',
        works: {
          '301': [['新刊！', '早安'], ['谢谢']],
          '302': { '001.png': ['', '好厉害'] },
        },
      },
    });
    assert.equal(compactQaOk.ok, true, `紧凑数组与纯汉字同形译文应通过 QA: ${JSON.stringify(compactQaOk.errors)}`);
    assert.deepEqual(compactQaOk.normalizedByWork.get('301'), {
      pages: [
        { page: '001.png', items: [{ id: 0, dst: '新刊！' }, { id: 1, dst: '早安' }] },
        { page: '002.png', items: [{ id: 0, dst: '谢谢' }] },
      ],
    });
    assert.deepEqual(compactQaOk.normalizedByWork.get('302'), {
      pages: [
        { page: '001.png', items: [{ id: 2, dst: '' }, { id: 5, dst: '好厉害' }] },
      ],
    });

    const extra = evaluateSuperBatchQa({
      sourceBatch: compactSourceBatch,
      translatedBatch: { works: {
        '301': [['多余项', '第一句', '第二句'], ['谢谢'], ['多余页']],
        '302': { '001.png': ['第一句', '第二句', '多余项'] },
      } },
    });
    assert.equal(extra.ok, false);
    assert.equal(extra.errors.filter(e => e.code === 'EXTRA_REGION').length, 2);
    assert.ok(extra.errors.some(e => e.code === 'EXTRA_PAGE'));

    const compactQaMissing = evaluateSuperBatchQa({
      sourceBatch: compactSourceBatch,
      translatedBatch: {
        batchId: 'super_batch_compact',
        works: {
          '301': [['新刊！']], // 少 1 气泡且少 1 页
          '302': { '001.png': ['测试'] }, // 少 1 气泡
        },
      },
    });
    assert.equal(compactQaMissing.ok, false);
    assert.ok(compactQaMissing.errors.some((e) => e.workId === '301' && e.code === 'MISSING_REGION'));
    assert.ok(compactQaMissing.errors.some((e) => e.workId === '301' && e.code === 'MISSING_PAGE'));
    assert.ok(compactQaMissing.errors.some((e) => e.workId === '302' && e.code === 'MISSING_REGION'));

    const correctedRoot = path.join(regRoot, 'corrected');
    const chapter = path.join(correctedRoot, 'chapter_991');
    const correctedJson = path.join(chapter, 'manga_translator_work', 'json', '001_translations.json');
    fs.mkdirSync(path.dirname(correctedJson), { recursive: true });
    fs.writeFileSync(path.join(chapter, '001.png'), 'image');
    const writeOcr = text => fs.writeFileSync(correctedJson, JSON.stringify({ '001.png': { regions: [{ text }] } }));
    writeOcr('old');
    const cached = spawnSync(process.execPath, [path.join(__dirname, 'mtu-bridge.mjs'), 'extract', '--input', chapter, '--pack-only'], { encoding: 'utf8', windowsHide: true });
    assert.equal(cached.status, 0, cached.stderr);
    writeOcr('corrected');
    const correctedPlan = JSON.parse(runBatch(['plan', '--local-dir', correctedRoot]).stdout);
    const newPack = JSON.parse(runBatch(['pack-super', '--manifest', correctedPlan.manifestPath]).stdout);
    const batchDoc = JSON.parse(fs.readFileSync(newPack.createdBatches[0].sourcePath));
    assert.equal(batchDoc.works[0].pages[0].t[0][2], 'corrected');

    // 8.9 回归：preview 支持 7~24 气泡与 --regions all，超过 24 个报错；全脚本子进程调用均含 windowsHide: true
    {
      const denseRoot = path.join(tmpRoot, 'dense_preview');
      const denseWork = path.join(denseRoot, '原图', '密集海报_999');
      const denseJsonDir = path.join(denseWork, 'manga_translator_work', 'json');
      fs.mkdirSync(denseJsonDir, { recursive: true });
      fs.writeFileSync(path.join(denseWork, '001.png'), 'dense raw');
      const denseRegions = Array.from({ length: 26 }, (_, idx) => ({
        lines: [[[idx * 10, 10], [idx * 10 + 8, 10], [idx * 10 + 8, 25], [idx * 10, 25]]],
        texts: [`气泡${idx}`],
        translation: '',
      }));
      fs.writeFileSync(
        path.join(denseJsonDir, '001_translations.json'),
        JSON.stringify({
          [path.join(denseWork, '001.png')]: {
            original_width: 400,
            original_height: 400,
            regions: denseRegions,
          },
        })
      );
      const denseManifestPath = path.join(denseRoot, '_batch', 'manifest.json');
      fs.mkdirSync(path.dirname(denseManifestPath), { recursive: true });
      fs.writeFileSync(
        denseManifestPath,
        JSON.stringify({
          schemaVersion: 1,
          authorDir: denseRoot,
          rawRoot: path.join(denseRoot, '原图'),
          translatedRoot: path.join(denseRoot, '中文翻译'),
          batchDir: denseManifestPath + '.data',
          glossaryPath: path.join(denseRoot, 'glossary.json'),
          works: [{ id: '999', title: '密集海报', workDir: denseWork, status: 'extracted', pageCount: 1 }],
          superBatches: {},
        })
      );
      const runDensePreview = (regionsArg) =>
        spawnSync(process.execPath, [
          batchScript, 'preview', '--manifest', denseManifestPath,
          '--work', '999', '--page', '001.png', '--mtu-dir', fakeMtu,
          ...(regionsArg ? ['--regions', regionsArg] : []),
        ], { encoding: 'utf8', env: fixtureEnv });
      const tenIds = '0,1,2,3,4,5,6,7,8,9';
      const tenRes = runDensePreview(tenIds);
      assert.equal(tenRes.status, 0, tenRes.stderr);
      assert.equal(JSON.parse(tenRes.stdout).regions.length, 10, 'preview 应支持超过 6 个气泡（最多 24 个）');
      const allRes = runDensePreview('all');
      assert.equal(allRes.status, 0, allRes.stderr);
      assert.equal(JSON.parse(allRes.stdout).regions.length, 24, 'preview --regions all 应自动截取前 24 个气泡');
      const tooMany = Array.from({ length: 25 }, (_, i) => String(i)).join(',');
      const overRes = runDensePreview(tooMany);
      assert.equal(overRes.status, 1, '超过 24 个气泡应拒绝');

      // 防弹窗静态护栏：确认核心脚本中所有 spawnSync 调用点都带 windowsHide: true，且不使用 execSync
      const scriptsDir = path.dirname(batchScript);
      for (const name of ['mtu-bridge.mjs', 'pixiv-fetch.mjs', 'setup-wizard.mjs']) {
        const src = fs.readFileSync(path.join(scriptsDir, name), 'utf8');
        assert.equal(/\bexecSync\s*\(/.test(src), false, `${name} 不应使用 execSync（Windows 后台会闪 cmd 黑框）`);
        const matches = [...src.matchAll(/\bspawnSync\s*\(/g)];
        assert.ok(matches.length > 0, `${name} 应存在 spawnSync 调用`);
        for (const m of matches) {
          const snippet = src.slice(m.index, m.index + 380);
          assert.ok(
            /windowsHide\s*:\s*true/.test(snippet),
            `${name} 存在未设置 windowsHide: true 的 spawnSync 调用: ${snippet.slice(0, 120)}`
          );
        }
      }
    }

    // 8.10 回归：初始清单 wait-window 按待执行阶段估算（不误返 dispatch:60000）；submit 省略 --translated 自动回退默认 translatedPath
    {
      const waitRoot = path.join(tmpRoot, 'wait_and_default_submit');
      const waitManifestPath = path.join(waitRoot, '_batch', 'manifest.json');
      const waitDataDir = waitManifestPath + '.data';
      const defaultTranslatedPath = path.join(waitDataDir, 'super_batches', 'super_batch_001_translated.json');
      fs.mkdirSync(path.dirname(defaultTranslatedPath), { recursive: true });
      const writeWaitManifest = (works, superBatches = {}) => {
        fs.writeFileSync(waitManifestPath, JSON.stringify({
          schemaVersion: 1,
          authorDir: waitRoot,
          rawRoot: path.join(waitRoot, '原图'),
          translatedRoot: path.join(waitRoot, '中文翻译'),
          batchDir: waitDataDir,
          glossaryPath: path.join(waitRoot, 'glossary.json'),
          works,
          superBatches,
        }));
      };
      const runBatchCli = (cliArgs) => spawnSync(process.execPath, [batchScript, ...cliArgs], {
        encoding: 'utf8',
        env: fixtureEnv,
      });

      // 刚 plan 完（无 coordinator.progress）：planned 作品按 fetch 估算
      writeWaitManifest([
        { id: '201', title: '作品1', status: 'planned', pageCount: 10 },
        { id: '202', title: '作品2', status: 'planned', pageCount: 20 },
      ]);
      const plannedWin = runBatchCli(['wait-window', '--manifest', waitManifestPath]);
      assert.equal(plannedWin.status, 0, plannedWin.stderr);
      assert.deepEqual(JSON.parse(plannedWin.stdout), { stage: 'fetch', outerWaitMs: 345000 });

      // 全部 fetched 待 OCR：按 extract 估算
      writeWaitManifest([
        { id: '201', title: '作品1', status: 'fetched', pageCount: 5 },
      ]);
      const extractWin = runBatchCli(['wait-window', '--manifest', waitManifestPath]);
      assert.equal(extractWin.status, 0, extractWin.stderr);
      assert.deepEqual(JSON.parse(extractWin.stdout), { stage: 'extract', outerWaitMs: 165000 });

      // 全部 translated 待渲染：按 render 估算
      writeWaitManifest([
        { id: '201', title: '作品1', status: 'translated', pageCount: 4 },
      ]);
      const renderWin = runBatchCli(['wait-window', '--manifest', waitManifestPath]);
      assert.equal(renderWin.status, 0, renderWin.stderr);
      assert.deepEqual(JSON.parse(renderWin.stdout), { stage: 'render', outerWaitMs: 162000 });

      // 全部 rendered：回退 dispatch 60000
      writeWaitManifest([
        { id: '201', title: '作品1', status: 'rendered', pageCount: 4 },
      ]);
      const doneWin = runBatchCli(['wait-window', '--manifest', waitManifestPath]);
      assert.equal(doneWin.status, 0, doneWin.stderr);
      assert.deepEqual(JSON.parse(doneWin.stdout), { stage: 'dispatch', outerWaitMs: 60000 });

      // submit 省略 --translated：默认文件不存在时明确报错，存在时自动读取入队
      writeWaitManifest(
        [{ id: '201', title: '作品1', status: 'packed', pageCount: 1 }],
        {
          super_batch_001: {
            batchId: 'super_batch_001',
            status: 'packed',
            workIds: ['201'],
            createdAt: new Date().toISOString(),
            sourcePath: path.join(waitDataDir, 'super_batches', 'super_batch_001.json'),
            translatedPath: defaultTranslatedPath,
          },
        }
      );
      const missingSubmit = runBatchCli(['submit', '--manifest', waitManifestPath, '--batch', 'super_batch_001']);
      assert.equal(missingSubmit.status, 1);
      const missingErr = JSON.parse(missingSubmit.stderr || missingSubmit.stdout).error || '';
      assert.ok(missingErr.includes(defaultTranslatedPath), `报错应提示默认译文路径: ${missingErr}`);

      fs.writeFileSync(defaultTranslatedPath, JSON.stringify({
        batchId: 'super_batch_001',
        works: { '201': [['测试译文']] },
      }));
      const defaultSubmit = runBatchCli(['submit', '--manifest', waitManifestPath, '--batch', 'super_batch_001']);
      assert.equal(defaultSubmit.status, 0, defaultSubmit.stderr || defaultSubmit.stdout);
      assert.deepEqual(JSON.parse(defaultSubmit.stdout), {
        ok: true,
        batchId: 'super_batch_001',
        status: 'queued',
      });
    }

    // 8.11 回归：错页/缺页成品判定（001+999 不得判完成）+ 已完成清单删成品后恢复重检并补渲
    {
      const pageCheckAuthor = path.join(regRoot, 'page_integrity_check');
      const pcRaw = path.join(pageCheckAuthor, '原图', '错页校验_5001');
      const pcOut = path.join(pageCheckAuthor, '中文翻译', '错页校验_5001-translated');
      fs.mkdirSync(pcRaw, { recursive: true });
      fs.mkdirSync(pcOut, { recursive: true });
      fs.writeFileSync(path.join(pcRaw, '001.png'), 'raw-1');
      fs.writeFileSync(path.join(pcRaw, '002.png'), 'raw-2');
      // 成品只有 001.png 和 999.png（数量相同但缺 002.png）
      fs.writeFileSync(path.join(pcOut, '001.png'), 'out-1');
      fs.writeFileSync(path.join(pcOut, '999.png'), 'out-wrong');

      const mismatchCheck = inspectRenderedOutput(pcRaw, pcOut);
      assert.equal(mismatchCheck.complete, false);
      assert.deepEqual(mismatchCheck.missingPages, ['002.png']);
      assert.equal(mismatchCheck.matchedPageCount, 1);

      const mismatchState = detectLocalWorkState({
        id: '5001',
        workDir: pcRaw,
        outputDir: pcOut,
        rawRoot: path.join(pageCheckAuthor, '原图'),
        translatedRoot: path.join(pageCheckAuthor, '中文翻译'),
      });
      assert.notEqual(mismatchState.status, 'rendered', '错页成品绝不能判为 rendered');

      // 补上 002.jpg（不同扩展名但基名覆盖 002）后应判为完整 rendered
      fs.writeFileSync(path.join(pcOut, '002.jpg'), 'out-2');
      const matchedState = detectLocalWorkState({
        id: '5001',
        workDir: pcRaw,
        outputDir: pcOut,
        rawRoot: path.join(pageCheckAuthor, '原图'),
        translatedRoot: path.join(pageCheckAuthor, '中文翻译'),
      });
      assert.equal(matchedState.status, 'rendered');

      // 已完成清单删掉唯一成品后再启动：next 不得报 done，start --manifest 必须检出缺失并补渲
      const recAuthor = path.join(regRoot, 'done_deleted_output_recover');
      const recWork = path.join(recAuthor, '原图', '删成品恢复_5002');
      const recJsonDir = path.join(recWork, 'manga_translator_work', 'json');
      fs.mkdirSync(recJsonDir, { recursive: true });
      fs.writeFileSync(path.join(recWork, '001.png'), 'raw-rec-1');
      fs.writeFileSync(
        path.join(recJsonDir, '001_translations.json'),
        JSON.stringify({ [path.join(recWork, '001.png')]: { regions: [{ text: 'おはよう', translation: '', direction: 'v' }] } })
      );
      const recRunArgs = ['--mtu-dir', fakeMtu, '--use-gpu', 'false'];
      const recStart1 = runBatch(['start', '--local-dir', recAuthor, ...recRunArgs, '--wait-ms', '15000']);
      assert.equal(recStart1.status, 0, recStart1.stderr);
      const recReady = JSON.parse(recStart1.stdout);
      assert.equal(recReady.event, 'batch_ready');
      const recManifestPath = recReady.manifestPath;
      const recTrans = path.join(recAuthor, 'rec_trans.json');
      fs.writeFileSync(
        recTrans,
        JSON.stringify({ batchId: recReady.batchId, works: { '5002': { '001.png': { '0': '早上好呀' } } } })
      );
      const recDone1 = JSON.parse(
        runBatch(['submit', '--manifest', recManifestPath, '--batch', recReady.batchId, '--translated', recTrans, '--wait-ms', '15000']).stdout
      );
      assert.equal(recDone1.event, 'done');
      assert.equal(recDone1.outputPages, 1);

      const recOutFile = path.join(recAuthor, '中文翻译', '删成品恢复_5002-translated', '001.png');
      assert.equal(fs.readFileSync(recOutFile, 'utf8'), 'rendered:早上好呀');

      // 删除唯一成品文件
      fs.rmSync(recOutFile, { force: true });
      const nextAfterDelete = JSON.parse(
        runBatch(['next', '--manifest', recManifestPath, '--wait-ms', '0', '--auto-recover=false']).stdout
      );
      assert.equal(nextAfterDelete.event, 'blocked', '删掉成品后 next 绝不能继续报 done');

      // 用原清单重新 start：应自动检测缺失并重渲染补回成品
      const recRecover = runBatch(['start', '--manifest', recManifestPath, ...recRunArgs, '--wait-ms', '15000']);
      assert.equal(recRecover.status, 0, recRecover.stderr);
      const recRecoverJson = JSON.parse(recRecover.stdout);
      assert.equal(recRecoverJson.event, 'done');
      assert.equal(recRecoverJson.outputPages, 1);
      assert.equal(fs.readFileSync(recOutFile, 'utf8'), 'rendered:早上好呀');
    }

    // 8.12 回归：限页下载（partial: true / totalPageCount > rawPageCount）不得被全量批处理当成完整作品
    {
      const partialAuthor = path.join(regRoot, 'partial_pixiv_meta');
      const partialRaw = path.join(partialAuthor, '原图', '限页作品_6001');
      const partialOut = path.join(partialAuthor, '中文翻译', '限页作品_6001-translated');
      fs.mkdirSync(partialRaw, { recursive: true });
      fs.mkdirSync(partialOut, { recursive: true });
      fs.writeFileSync(path.join(partialRaw, '001.png'), 'raw-p1');
      fs.writeFileSync(path.join(partialOut, '001.png'), 'out-p1');
      fs.writeFileSync(
        path.join(partialRaw, 'pixiv_meta.json'),
        JSON.stringify({
          id: '6001',
          title: '限页作品',
          pageCount: 3,
          totalPageCount: 3,
          downloadedPageCount: 1,
          partial: true,
          pageFiles: ['001.png'],
        })
      );
      const partialState = detectLocalWorkState({
        id: '6001',
        workDir: partialRaw,
        outputDir: partialOut,
        rawRoot: path.join(partialAuthor, '原图'),
        translatedRoot: path.join(partialAuthor, '中文翻译'),
        requireMeta: true,
      });
      assert.equal(partialState.rawComplete, false);
      assert.equal(partialState.status, 'planned', '限页下载作品必须回到 planned 补齐剩余页，而非当成完整作品');
    }

    // 8.13 回归：不同清单处理同一作品目录时，禁止后一清单覆盖前一清单未渲染的译文
    {
      const conflictAuthor = path.join(regRoot, 'multi_manifest_isolation');
      const conflictWork = path.join(conflictAuthor, '原图', '共享作品_7001');
      const conflictJsonDir = path.join(conflictWork, 'manga_translator_work', 'json');
      const conflictJsonPath = path.join(conflictJsonDir, '001_translations.json');
      fs.mkdirSync(conflictJsonDir, { recursive: true });
      fs.writeFileSync(path.join(conflictWork, '001.png'), 'raw-conflict');
      fs.writeFileSync(
        conflictJsonPath,
        JSON.stringify({ [path.join(conflictWork, '001.png')]: { regions: [{ text: 'ありがとう', translation: '', direction: 'v' }] } })
      );

      const manifestA = path.join(conflictAuthor, '_batch', 'manifest_a.json');
      const manifestB = path.join(conflictAuthor, '_batch', 'manifest_b.json');
      assert.equal(runBatch(['plan', '--local-dir', conflictAuthor, '--manifest', manifestA]).status, 0);
      assert.equal(runBatch(['plan', '--local-dir', conflictAuthor, '--manifest', manifestB]).status, 0);
      const packA = JSON.parse(runBatch(['pack-super', '--manifest', manifestA]).stdout);
      const packB = JSON.parse(runBatch(['pack-super', '--manifest', manifestB]).stdout);

      fs.writeFileSync(
        packA.createdBatches[0].translatedPath,
        JSON.stringify({ batchId: packA.createdBatches[0].batchId, works: { '7001': { '001.png': { '0': '清单A译文' } } } })
      );
      fs.writeFileSync(
        packB.createdBatches[0].translatedPath,
        JSON.stringify({ batchId: packB.createdBatches[0].batchId, works: { '7001': { '001.png': { '0': '清单B译文' } } } })
      );

      const qaA = runBatch(['qa-unpack', '--manifest', manifestA, '--batch', packA.createdBatches[0].batchId]);
      assert.equal(qaA.status, 0, qaA.stderr);
      assert.equal(JSON.parse(qaA.stdout).ok, true);

      // 清单 B 在清单 A 尚未渲染前提交译文，必须被拒绝，且不得覆盖工程 JSON 里的清单 A 译文
      const qaB = runBatch(['qa-unpack', '--manifest', manifestB, '--batch', packB.createdBatches[0].batchId]);
      assert.equal(qaB.status, 1, '跨清单覆盖未渲染译文必须被拦截');
      const qaBJson = JSON.parse(qaB.stdout);
      assert.equal(qaBJson.ok, false);
      assert.equal(qaBJson.applyFailures.length, 1);
      const manifestBState = JSON.parse(fs.readFileSync(manifestB, 'utf8'));
      assert.notEqual(manifestBState.works[0].status, 'translated');

      const projectAfterB = JSON.parse(fs.readFileSync(conflictJsonPath, 'utf8'));
      const savedTranslation = Object.values(projectAfterB)[0].regions[0].translation;
      assert.equal(savedTranslation, '清单A译文', '工程 JSON 中应完整保留清单 A 的译文');

      // 清单 A 渲染完成后，成品应使用清单 A 译文
      const renderA = runBatch(['render', '--manifest', manifestA, '--mtu-dir', fakeMtu, '--use-gpu', 'false']);
      assert.equal(renderA.status, 0, renderA.stderr);
      assert.equal(
        fs.readFileSync(path.join(conflictAuthor, '中文翻译', '共享作品_7001-translated', '001.png'), 'utf8'),
        'rendered:清单A译文'
      );
    }

    // 8.14 回归：本地目录相同数字后缀（Chapter_A_01 / Chapter_B_01）自动消歧，绝不撞 ID
    {
      const collideAuthor = path.join(regRoot, 'local_suffix_collision');
      for (const [folder, src] of [['Chapter_A_01', 'チャプターA'], ['Chapter_B_01', 'チャプターB']]) {
        const wDir = path.join(collideAuthor, '原图', folder);
        const jDir = path.join(wDir, 'manga_translator_work', 'json');
        fs.mkdirSync(jDir, { recursive: true });
        fs.writeFileSync(path.join(wDir, '001.png'), `raw-${folder}`);
        fs.writeFileSync(
          path.join(jDir, '001_translations.json'),
          JSON.stringify({ [path.join(wDir, '001.png')]: { regions: [{ text: src, translation: '', direction: 'v' }] } })
        );
      }

      const collided = collectCollidedLocalIds(path.join(collideAuthor, '原图'), ['Chapter_A_01', 'Chapter_B_01']);
      assert.equal(collided.has('01'), true);

      const collidePlan = JSON.parse(runBatch(['plan', '--local-dir', collideAuthor]).stdout);
      const collideManifestPath = collidePlan.manifestPath;
      const collideManifest = JSON.parse(fs.readFileSync(collideManifestPath, 'utf8'));
      assert.equal(collideManifest.works.length, 2);
      const idA = collideManifest.works.find((w) => w.workFolder === 'Chapter_A_01').id;
      const idB = collideManifest.works.find((w) => w.workFolder === 'Chapter_B_01').id;
      assert.notEqual(idA, idB, '同数字后缀目录绝不能撞 ID');
      assert.notEqual(idA, '01');
      assert.notEqual(idB, '01');

      // 打包后两篇都必须标为 packed，且待翻包中两条作品独立可提交
      const collidePack = JSON.parse(runBatch(['pack-super', '--manifest', collideManifestPath]).stdout);
      assert.equal(collidePack.createdBatches.length, 1);
      assert.equal(collidePack.createdBatches[0].worksCount, 2);
      const afterPack = JSON.parse(fs.readFileSync(collideManifestPath, 'utf8'));
      assert.deepEqual(afterPack.works.map((w) => w.status), ['packed', 'packed']);

      fs.writeFileSync(
        collidePack.createdBatches[0].translatedPath,
        JSON.stringify({
          batchId: collidePack.createdBatches[0].batchId,
          works: {
            [idA]: { '001.png': { '0': 'A篇第一章' } },
            [idB]: { '001.png': { '0': 'B篇第一章' } },
          },
        })
      );
      const collideQa = runBatch(['qa-unpack', '--manifest', collideManifestPath, '--batch', collidePack.createdBatches[0].batchId]);
      assert.equal(collideQa.status, 0, collideQa.stderr);
      const afterQa = JSON.parse(fs.readFileSync(collideManifestPath, 'utf8'));
      assert.deepEqual(afterQa.works.map((w) => w.status), ['translated', 'translated']);

      // 切片只选第二篇时，ID 仍与全选一致
      const sliceBPath = path.join(collideAuthor, '_batch', 'slice_b.json');
      runBatch(['plan', '--local-dir', collideAuthor, '--start-index', '1', '--max-works', '1', '--manifest', sliceBPath]);
      const sliceBManifest = JSON.parse(fs.readFileSync(sliceBPath, 'utf8'));
      assert.equal(sliceBManifest.works[0].id, idB);
    }

    // 8.15 回归：按 UTF-8 序列化字节上限自动切分超级批次（默认 14.5KB，避免撞 16KB 读文件阈值）+ 单篇超限不拆话 + --max-bytes 参数
    {
      assert.ok(DEFAULT_MAX_BYTES_PER_BATCH > 0 && DEFAULT_MAX_BYTES_PER_BATCH < 16000);
      // 构造 8 篇日文作品：总字数约 4800（<12000）、总气泡 160（<450），但 UTF-8 序列化体积远超 14.5KB
      const cjkWorks = Array.from({ length: 8 }, (_, wi) => ({
        id: String(8001 + wi),
        title: `日本語タイトル第${wi + 1}話`,
        pages: [
          {
            page: '001.png',
            items: Array.from({ length: 20 }, (_, bi) => ({
              id: bi,
              dir: 'v',
              src: `第${wi + 1}話の長いセリフテスト文字列です_${String(bi).padStart(2, '0')}あいうえおかきくけこ`,
            })),
          },
        ],
      }));
      const byteSplit = buildSuperBatches(cjkWorks, { glossaryTerms: { アリス: '爱丽丝' } });
      assert.ok(byteSplit.batches.length >= 2, `UTF-8 超过 ${DEFAULT_MAX_BYTES_PER_BATCH}B 时应自动拆批`);
      for (const b of byteSplit.batches) {
        const realBytes = Buffer.byteLength(serializeSuperBatchCompact(b.payload), 'utf8');
        assert.equal(b.bytes, realBytes);
        assert.ok(realBytes <= DEFAULT_MAX_BYTES_PER_BATCH, `单批 ${b.batchId} (${realBytes}B) 不应超过默认上限 ${DEFAULT_MAX_BYTES_PER_BATCH}B`);
      }

      // 单篇自身超过 maxBytes 时仍完整保留在同一批，严禁拆跨同一话
      const singleHuge = buildSuperBatches([cjkWorks[0]], { maxBytes: 1200 });
      assert.equal(singleHuge.batches.length, 1);
      assert.deepEqual(singleHuge.batches[0].workIds, ['8001']);

      // CLI --max-bytes 与 manifest 持久化生效
      const bytesAuthor = path.join(regRoot, 'max_bytes_cli');
      for (const [idx, folder] of ['作品A_8101', '作品B_8102', '作品C_8103'].entries()) {
        const wDir = path.join(bytesAuthor, '原图', folder);
        const jDir = path.join(wDir, 'manga_translator_work', 'json');
        fs.mkdirSync(jDir, { recursive: true });
        fs.writeFileSync(path.join(wDir, '001.png'), `raw-${idx}`);
        fs.writeFileSync(
          path.join(jDir, '001_translations.json'),
          JSON.stringify({
            [path.join(wDir, '001.png')]: {
              regions: Array.from({ length: 12 }, (_, r) => ({
                text: `これは長い日本語セリフテスト_${idx}_${r}_あいうえおかきくけこさしすせそ`,
                translation: '',
                direction: 'v',
              })),
            },
          })
        );
      }
      const bytesPlan = JSON.parse(runBatch(['plan', '--local-dir', bytesAuthor, '--max-bytes', '2000']).stdout);
      const bytesPack = JSON.parse(runBatch(['pack-super', '--manifest', bytesPlan.manifestPath]).stdout);
      assert.ok(bytesPack.createdBatches.length >= 2, 'CLI --max-bytes=2000 应拆成多批');
      for (const cb of bytesPack.createdBatches) {
        assert.ok(cb.bytes > 0 && cb.bytes <= 2000, `CLI 打包批次 ${cb.batchId} (${cb.bytes}B) 应满足 --max-bytes=2000`);
      }
      const bytesManifest = JSON.parse(fs.readFileSync(bytesPlan.manifestPath, 'utf8'));
      assert.equal(bytesManifest.settings.maxBytesPerBatch, 2000);
      assert.equal(bytesManifest.superBatches.super_batch_001.bytes, bytesPack.createdBatches[0].bytes);
    }

    // 8.16 兼容源文件同款 works 数组译文格式（含二元组/三元组/对象/字符串数组）并维持严格 QA 拦截
    {
      const srcBatch = {
        batchId: 'super_batch_compat',
        works: [
          {
            w: '96036459',
            title: '测试话1',
            pages: [
              { p: '001.png', t: [[0, 'v', 'こんにちは'], [1, 'h', 'ありがとう']] },
              { p: '002.png', t: [[0, 'v', 'おやすみ']] },
            ],
          },
          {
            w: '96036460',
            title: '测试话2',
            pages: [
              { p: '001.png', t: [[0, 'v', 'おはよう'], [1, 'v', 'いってきます']] },
            ],
          },
        ],
      };

      // 数组写法：二元组 [id, dst]、三元组 [id, dir, dst]、纯字符串数组混用
      const arrayStyleTranslated = {
        batchId: 'super_batch_compat',
        works: [
          {
            w: '96036459',
            pages: [
              { p: '001.png', t: [[0, '你好'], [1, '谢谢']] },
              { p: '002.png', t: [[0, 'v', '晚安']] },
            ],
          },
          {
            id: '96036460',
            pages: [
              { page: '001.png', t: ['早上好', '我出门了'] },
            ],
          },
        ],
      };
      const qaArrayOk = evaluateSuperBatchQa({ sourceBatch: srcBatch, translatedBatch: arrayStyleTranslated });
      assert.equal(qaArrayOk.ok, true, `数组写法应直接通过 QA: ${JSON.stringify(qaArrayOk.errors)}`);
      assert.equal(qaArrayOk.normalizedByWork.get('96036459').pages[0].items[0].dst, '你好');
      assert.equal(qaArrayOk.normalizedByWork.get('96036459').pages[1].items[0].dst, '晚安');
      assert.equal(qaArrayOk.normalizedByWork.get('96036460').pages[0].items[1].dst, '我出门了');

      // 半混合写法（顶层对象 + 内部 pages 数组 + 对象气泡）
      const mixedTranslated = {
        batchId: 'super_batch_compat',
        works: {
          '96036459': {
            pages: [
              { p: '001.png', regions: [{ id: 0, dst: '你好' }, { id: 1, text: '谢谢' }] },
              { p: '002.png', t: { '0': '晚安' } },
            ],
          },
          '96036460': [['早上好', '我出门了']],
        },
      };
      const qaMixedOk = evaluateSuperBatchQa({ sourceBatch: srcBatch, translatedBatch: mixedTranslated });
      assert.equal(qaMixedOk.ok, true, `半混合写法应直接通过 QA: ${JSON.stringify(qaMixedOk.errors)}`);

      // 数组写法下的重复 ID、多出气泡、假名残留仍须严格拦截
      const badArrayTranslated = {
        batchId: 'super_batch_compat',
        works: [
          {
            w: '96036459',
            pages: [
              { p: '001.png', t: [[0, '你好'], [0, '重复'], [1, 'こんにちは']] },
              { p: '002.png', t: [[0, '晚安'], [9, '多出气泡']] },
            ],
          },
          {
            w: '96036460',
            pages: [{ p: '001.png', t: [[0, '早上好'], [1, '我出门了']] }],
          },
          { w: '96036460', pages: [] },
        ],
      };
      const qaBad = evaluateSuperBatchQa({ sourceBatch: srcBatch, translatedBatch: badArrayTranslated });
      assert.equal(qaBad.ok, false);
      const badCodes = new Set(qaBad.errors.map((e) => e.code));
      assert.ok(badCodes.has('DUPLICATE_REGION'), '应拦截重复气泡 ID');
      assert.ok(badCodes.has('KANA_RESIDUE'), '应拦截假名残留');
      assert.ok(badCodes.has('EXTRA_REGION'), '应拦截多余气泡');
      assert.ok(badCodes.has('DUPLICATE_WORK'), '应拦截重复作品 ID');
      assert.equal(normalizeTranslatedWorks(null).works, null);
    }
  }

  console.log('ALL BATCH PIPELINE UNIT TESTS PASSED:', {
    buckets: buckets.length,
    superBatches: packedRes.batches.length,
    manifestSummary: statusJson.summary.statusCounts,
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
