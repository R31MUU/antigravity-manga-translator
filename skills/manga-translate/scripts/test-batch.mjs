#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  buildGpuBuckets,
  buildSuperBatches,
  detectLocalWorkState,
  evaluateSuperBatchQa,
  mergeGlossaryTerms,
  readGlossaryObject,
  serializeSuperBatchCompact,
} from './batch-pipeline.mjs';
import { buildMtuLocalArgs } from './mtu-bridge.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const batchScript = path.join(__dirname, 'batch-pipeline.mjs');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-pipeline-test-'));

try {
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

  console.log('ALL BATCH PIPELINE UNIT TESTS PASSED:', {
    buckets: buckets.length,
    superBatches: packedRes.batches.length,
    manifestSummary: statusJson.summary.statusCounts,
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
