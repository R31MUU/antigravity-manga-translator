#!/usr/bin/env node
/**
 * batch-pipeline.mjs — 大规模（百篇级/全集级）漫画翻译工程化批处理流水线
 *
 * 核心设计：
 * 1. 冷热解耦：下载、GPU 分桶 OCR/渲染、QA 质检与归档全部纯本地执行（0 Token），
 *    仅超级批次纯文本翻译交由当前 Agent 处理，百篇总 Token 成本可压低 90%+。
 * 2. Manifest 状态机 + 原子写盘 + 天然幂等：自动识别已有原图与熟肉，任意阶段可安全中断与续传。
 * 3. GPU 分桶批跑：复用 manga-translator-ui 原生多 -i 目录能力，单次加载 CUDA 模型连刷 ~60 页，
 *    将冷启动开销降低 70%+，同时按桶回收进程防止 8GB 显存泄漏。
 * 4. 严格遵循统一目录规范：
 *    Manga/<作者名>_<UID>/原图/<作品名>_<ID>/001.png ...
 *    Manga/<作者名>_<UID>/中文翻译/<作品名>_<ID>-translated/001.png ...
 *    Manga/<作者名>_<UID>/glossary.json
 *    Manga/<作者名>_<UID>/_batch/manifest.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  IMAGE_EXTS,
  WORK_DIR_NAME,
  applyTranslationsToProject,
  buildExtractConfig,
  buildRenderConfig,
  collectProjectJsonFiles,
  createExtractTempOutputDir,
  detectGpuInfo,
  detectMtuDir,
  detectPython,
  loadBaseMtuConfig,
  loadLocalConfig,
  naturalCompare,
  packBatchSource,
  parseArgs,
  runMtuLocal,
  toBool,
} from './mtu-bridge.mjs';

import {
  DEFAULT_DOWNLOAD_ROOT,
  buildWorkPaths,
  curlDownloadFile,
  curlGetJson,
  fetchSeriesArtworkIds,
  formatPageFileName,
  parsePixivTarget,
  pickUserArtworkIds,
  resolveProxy,
  sanitizeName,
  sleep,
} from './pixiv-fetch.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_MAX_PAGES_PER_BUCKET = 60;
export const DEFAULT_MAX_CHARS_PER_BATCH = 12000;
export const DEFAULT_MAX_REGIONS_PER_BATCH = 450;
export const DEFAULT_CIRCUIT_BREAKER_LIMIT = 3;

const KANA_RE = /[\u3040-\u309F\u30A0-\u30FF]/g;
const STRIP_PUNCT_RE = /[\s\p{P}\p{S}・ー〜～…！？。、「」『』（）()【】\[\]]+/gu;

// ---------------------------------------------------------------------------
// 通用文件与原子持久化工具
// ---------------------------------------------------------------------------

export function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function loadManifest(manifestPath) {
  const abs = path.resolve(manifestPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`找不到 manifest 文件: ${abs}`);
  }
  const data = JSON.parse(fs.readFileSync(abs, 'utf8'));
  if (!data || !Array.isArray(data.works)) {
    throw new Error(`无效的 manifest 格式: ${abs}`);
  }
  return { absPath: abs, manifest: data };
}

export function saveManifest(manifestPath, manifest) {
  manifest.updatedAt = new Date().toISOString();
  writeJsonAtomic(manifestPath, manifest);
}

/**
 * 超级批次紧凑序列化：每个气泡三元组占一行（避免 JSON.stringify 缩进把 [id, dir, src] 拆成 5 行，
 * 显著减少 Agent 读取待翻包时的 Token 开销）
 */
export function serializeSuperBatchCompact(payload) {
  const J = (v) => JSON.stringify(v);
  const lines = ['{'];
  lines.push(`  "batchId": ${J(payload.batchId)},`);
  lines.push(`  "glossary": ${J(payload.glossary || {})},`);
  lines.push('  "works": [');
  const works = payload.works || [];
  works.forEach((w, wi) => {
    lines.push(`    { "w": ${J(w.w)}, "title": ${J(w.title)}, "pages": [`);
    const pages = w.pages || [];
    pages.forEach((pg, pi) => {
      lines.push(`      { "p": ${J(pg.p)}, "t": [`);
      const tuples = pg.t || [];
      tuples.forEach((t, ti) => {
        lines.push(`        ${J(t)}${ti < tuples.length - 1 ? ',' : ''}`);
      });
      lines.push(`      ] }${pi < pages.length - 1 ? ',' : ''}`);
    });
    lines.push(`    ] }${wi < works.length - 1 ? ',' : ''}`);
  });
  lines.push('  ]');
  lines.push('}');
  return lines.join('\n') + '\n';
}

export function writeSuperBatchAtomic(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, serializeSuperBatchCompact(payload), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function listImageFiles(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  try {
    return fs
      .readdirSync(dirPath)
      .filter((name) => {
        const full = path.join(dirPath, name);
        try {
          if (!fs.statSync(full).isFile()) return false;
        } catch {
          return false;
        }
        return IMAGE_EXTS.has(path.extname(name).toLowerCase());
      })
      .sort(naturalCompare);
  } catch {
    return [];
  }
}

export function readGlossaryObject(glossaryPath) {
  if (!glossaryPath || !fs.existsSync(glossaryPath)) {
    return { terms: {}, notes: [] };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(glossaryPath, 'utf8'));
    if (raw && typeof raw === 'object') {
      const terms = raw.terms && typeof raw.terms === 'object' ? { ...raw.terms } : {};
      const notes = Array.isArray(raw.notes) ? [...raw.notes] : [];
      return { ...raw, terms, notes };
    }
  } catch {}
  return { terms: {}, notes: [] };
}

export function mergeGlossaryTerms(glossaryPath, newTerms = {}) {
  if (!glossaryPath || !newTerms || typeof newTerms !== 'object') {
    return { added: 0, total: 0 };
  }
  const entries = Object.entries(newTerms).filter(
    ([k, v]) => typeof k === 'string' && k.trim() && typeof v === 'string' && v.trim()
  );
  if (entries.length === 0) {
    const existing = readGlossaryObject(glossaryPath);
    return { added: 0, total: Object.keys(existing.terms).length };
  }
  const obj = readGlossaryObject(glossaryPath);
  let added = 0;
  for (const [k, v] of entries) {
    const cleanKey = k.trim();
    const cleanVal = v.trim();
    // 已有人工/前期词条不覆盖，保证整部作品译名稳定
    if (!Object.prototype.hasOwnProperty.call(obj.terms, cleanKey)) {
      obj.terms[cleanKey] = cleanVal;
      added++;
    }
  }
  if (added > 0 || !fs.existsSync(glossaryPath)) {
    writeJsonAtomic(glossaryPath, obj);
  }
  return { added, total: Object.keys(obj.terms).length };
}

function findDirByIdSuffix(rootDir, id, suffix = '') {
  if (!rootDir || !fs.existsSync(rootDir)) return null;
  const targetTail = `_${id}${suffix}`;
  try {
    const entries = fs.readdirSync(rootDir);
    for (const name of entries) {
      if (name === `${id}${suffix}` || name.endsWith(targetTail)) {
        const full = path.join(rootDir, name);
        if (fs.statSync(full).isDirectory()) {
          return { name, full };
        }
      }
    }
  } catch {}
  return null;
}

/**
 * 探测单篇作品在本地磁盘上的真实进度（幂等接管已有原图/OCR/熟肉）
 */
export function detectLocalWorkState({ id, title, workDir, outputDir, rawRoot, translatedRoot, requireMeta = false }) {
  let resolvedWorkDir = workDir && fs.existsSync(workDir) ? workDir : null;
  let resolvedWorkFolder = resolvedWorkDir ? path.basename(resolvedWorkDir) : null;

  if (!resolvedWorkDir && rawRoot && id) {
    const foundRaw = findDirByIdSuffix(rawRoot, id, '');
    if (foundRaw) {
      resolvedWorkDir = foundRaw.full;
      resolvedWorkFolder = foundRaw.name;
    }
  }

  let resolvedOutputDir = outputDir && fs.existsSync(outputDir) ? outputDir : null;
  if (!resolvedOutputDir && resolvedWorkFolder && translatedRoot) {
    const expectedOut = path.join(translatedRoot, `${resolvedWorkFolder}-translated`);
    if (fs.existsSync(expectedOut)) {
      resolvedOutputDir = expectedOut;
    }
  }
  if (!resolvedOutputDir && translatedRoot && id) {
    const foundOut = findDirByIdSuffix(translatedRoot, id, '-translated');
    if (foundOut) {
      resolvedOutputDir = foundOut.full;
      if (!resolvedWorkFolder) {
        resolvedWorkFolder = foundOut.name.replace(/-translated$/i, '');
      }
    }
  }

  const rawImages = resolvedWorkDir ? listImageFiles(resolvedWorkDir) : [];
  const outImages = resolvedOutputDir ? listImageFiles(resolvedOutputDir) : [];
  const jsonFiles = resolvedWorkDir ? collectProjectJsonFiles(resolvedWorkDir) : [];

  let resolvedTitle = title || '';
  let metaPageCount = null;
  if (resolvedWorkDir) {
    const metaPath = path.join(resolvedWorkDir, 'pixiv_meta.json');
    if (fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        if (!resolvedTitle && meta?.title) resolvedTitle = String(meta.title);
        if (Number(meta?.pageCount) > 0) metaPageCount = Number(meta.pageCount);
      } catch {}
    }
  }

  // pixiv_meta.json 在所有页下载完成后才写入，是可靠的下载完整性标记；
  // Pixiv 来源（requireMeta）缺少该标记或页数不足时视为半成品，重新进入 fetch 补齐。
  const rawComplete =
    rawImages.length > 0 &&
    (metaPageCount ? rawImages.length >= metaPageCount : !requireMeta);

  let status = 'planned';
  if (rawComplete && outImages.length >= rawImages.length) {
    status = 'rendered';
  } else if (rawComplete && jsonFiles.length >= rawImages.length) {
    status = 'extracted';
  } else if (rawComplete) {
    status = 'fetched';
  }

  return {
    title: resolvedTitle,
    workFolder: resolvedWorkFolder,
    workDir: resolvedWorkDir,
    outputDir: resolvedOutputDir,
    rawPageCount: rawImages.length,
    renderedPageCount: outImages.length,
    jsonCount: jsonFiles.length,
    status,
  };
}

// ---------------------------------------------------------------------------
// GPU 分桶器（纯函数，含路径前缀防碰撞）
// ---------------------------------------------------------------------------

function normalizePathForPrefixCheck(p) {
  const norm = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function hasPathPrefixConflict(bucket, candidateDir) {
  const cand = normalizePathForPrefixCheck(candidateDir);
  for (const item of bucket) {
    const existing = normalizePathForPrefixCheck(item.workDir);
    if (cand.startsWith(existing) || existing.startsWith(cand)) {
      return true;
    }
  }
  return false;
}

/**
 * 将待处理作品按总页数上限分桶，同时避免同桶路径前缀碰撞
 */
export function buildGpuBuckets(works, maxPagesPerBucket = DEFAULT_MAX_PAGES_PER_BUCKET) {
  const limit = Math.max(1, Number(maxPagesPerBucket) || DEFAULT_MAX_PAGES_PER_BUCKET);
  const buckets = [];
  let current = [];
  let currentPages = 0;

  for (const w of works) {
    const pages = Math.max(1, Number(w.pageCount || w.rawPageCount || 1));
    const exceedsPages = current.length > 0 && currentPages + pages > limit;
    const prefixConflict = current.length > 0 && hasPathPrefixConflict(current, w.workDir);

    if (exceedsPages || prefixConflict) {
      buckets.push({
        bucketId: `bucket_${String(buckets.length + 1).padStart(3, '0')}`,
        totalPages: currentPages,
        works: current,
      });
      current = [];
      currentPages = 0;
    }

    current.push(w);
    currentPages += pages;
  }

  if (current.length > 0) {
    buckets.push({
      bucketId: `bucket_${String(buckets.length + 1).padStart(3, '0')}`,
      totalPages: currentPages,
      works: current,
    });
  }

  return buckets;
}

// ---------------------------------------------------------------------------
// 超级批次打包器（纯函数，压缩 90%+ Token）
// ---------------------------------------------------------------------------

/**
 * 将多篇已提取的作品源数据按字符预算与气泡数预算合并为紧凑超级批次
 * @param {Array<{ id: string, title: string, pages: Array<{ page: string, items: Array<{ id: number, dir: string, src: string }> }> }>} workSources
 */
export function buildSuperBatches(
  workSources,
  {
    maxChars = DEFAULT_MAX_CHARS_PER_BATCH,
    maxRegions = DEFAULT_MAX_REGIONS_PER_BATCH,
    startIndex = 1,
    glossaryTerms = {},
  } = {}
) {
  const charLimit = Math.max(500, Number(maxChars) || DEFAULT_MAX_CHARS_PER_BATCH);
  const regionLimit = Math.max(10, Number(maxRegions) || DEFAULT_MAX_REGIONS_PER_BATCH);

  const batches = [];
  const zeroRegionWorkIds = [];

  let curWorks = [];
  let curChars = 0;
  let curRegions = 0;

  const flush = () => {
    if (curWorks.length === 0) return;
    const seq = startIndex + batches.length;
    const batchId = `super_batch_${String(seq).padStart(3, '0')}`;
    batches.push({
      batchId,
      workIds: curWorks.map((x) => x.w),
      chars: curChars,
      regions: curRegions,
      payload: {
        batchId,
        glossary: glossaryTerms,
        works: curWorks,
      },
    });
    curWorks = [];
    curChars = 0;
    curRegions = 0;
  };

  for (const ws of workSources) {
    const compactPages = [];
    let workChars = 0;
    let workRegions = 0;

    for (const pg of ws.pages || []) {
      const tuples = [];
      for (const item of pg.items || []) {
        const src = String(item.src ?? '');
        if (!src.trim()) continue;
        tuples.push([Number(item.id), item.dir === 'h' ? 'h' : 'v', src]);
        workChars += src.length;
        workRegions++;
      }
      if (tuples.length > 0) {
        compactPages.push({ p: pg.page, t: tuples });
      }
    }

    if (workRegions === 0) {
      zeroRegionWorkIds.push(String(ws.id));
      continue;
    }

    // 严禁把同一话拆跨两个批次；超预算则先封口当前批
    if (curWorks.length > 0 && (curChars + workChars > charLimit || curRegions + workRegions > regionLimit)) {
      flush();
    }

    curWorks.push({
      w: String(ws.id),
      title: ws.title || String(ws.id),
      pages: compactPages,
    });
    curChars += workChars;
    curRegions += workRegions;
  }

  flush();

  return { batches, zeroRegionWorkIds };
}

// ---------------------------------------------------------------------------
// 自动化 QA 质检门禁（纯函数）
// ---------------------------------------------------------------------------

function countKana(text) {
  const m = String(text || '').match(KANA_RE);
  return m ? m.length : 0;
}

/**
 * 校验超级批次译文，拦截缺项、漏翻、高比例日文假名残留，并提示空翻/爆框/术语偏差
 */
export function evaluateSuperBatchQa({ sourceBatch, translatedBatch, glossaryTerms = {} }) {
  const errors = [];
  const warnings = [];
  const normalizedByWork = new Map();

  if (!translatedBatch || typeof translatedBatch !== 'object') {
    return {
      ok: false,
      summary: { totalWorks: 0, totalRegions: 0, errorCount: 1, warningCount: 0 },
      errors: [{ code: 'INVALID_JSON', message: '译文文件不是有效 JSON 对象' }],
      warnings: [],
      normalizedByWork,
    };
  }

  const transWorks = translatedBatch.works;
  if (!transWorks || typeof transWorks !== 'object') {
    return {
      ok: false,
      summary: { totalWorks: 0, totalRegions: 0, errorCount: 1, warningCount: 0 },
      errors: [{ code: 'MISSING_WORKS', message: '译文 JSON 缺少顶层 works 映射对象' }],
      warnings: [],
      normalizedByWork,
    };
  }

  const glossaryPairs = Object.entries(glossaryTerms || {}).filter(
    ([k, v]) => typeof k === 'string' && k.trim().length >= 2 && typeof v === 'string' && v.trim().length > 0
  );

  let totalRegions = 0;

  for (const sw of sourceBatch.works || []) {
    const wid = String(sw.w);
    const tw = transWorks[wid];
    if (!tw || typeof tw !== 'object') {
      errors.push({ code: 'MISSING_WORK', workId: wid, title: sw.title, message: `缺少作品 ${wid} 的译文` });
      continue;
    }

    const workPagesOut = [];

    for (const sp of sw.pages || []) {
      const pageName = sp.p;
      const tp = tw[pageName];
      if (!tp || typeof tp !== 'object') {
        errors.push({ code: 'MISSING_PAGE', workId: wid, page: pageName, message: `作品 ${wid} 缺少页 ${pageName}` });
        continue;
      }

      const itemsOut = [];

      for (const tuple of sp.t || []) {
        const [regionId, , rawSrc] = tuple;
        const src = String(rawSrc ?? '');
        totalRegions++;

        const keyStr = String(regionId);
        if (!Object.prototype.hasOwnProperty.call(tp, keyStr) && !Object.prototype.hasOwnProperty.call(tp, regionId)) {
          errors.push({
            code: 'MISSING_REGION',
            workId: wid,
            page: pageName,
            id: regionId,
            src: src.slice(0, 40),
            message: `缺少气泡 ID ${regionId}`,
          });
          continue;
        }

        const rawDst = Object.prototype.hasOwnProperty.call(tp, keyStr) ? tp[keyStr] : tp[regionId];
        if (typeof rawDst !== 'string') {
          errors.push({
            code: 'INVALID_DST_TYPE',
            workId: wid,
            page: pageName,
            id: regionId,
            message: `气泡 ID ${regionId} 译文必须为字符串`,
          });
          continue;
        }

        const dst = rawDst;
        const trimmedSrc = src.trim();
        const trimmedDst = dst.trim();
        const srcKana = countKana(trimmedSrc);
        const dstKana = countKana(trimmedDst);

        // 1. 原样照搬漏翻
        if (srcKana >= 3 && trimmedDst === trimmedSrc) {
          errors.push({
            code: 'UNTRANSLATED_COPY',
            workId: wid,
            page: pageName,
            id: regionId,
            src: trimmedSrc.slice(0, 50),
            dst: trimmedDst.slice(0, 50),
            message: '译文与日文原文完全一致（漏翻）',
          });
        } else if (dstKana >= 3) {
          // 2. 高比例假名残留（阻断）
          errors.push({
            code: 'KANA_RESIDUE',
            workId: wid,
            page: pageName,
            id: regionId,
            src: trimmedSrc.slice(0, 50),
            dst: trimmedDst.slice(0, 50),
            kanaCount: dstKana,
            message: `译文残留 ${dstKana} 个日文假名`,
          });
        } else if (dstKana > 0) {
          warnings.push({
            code: 'MINOR_KANA_RESIDUE',
            workId: wid,
            page: pageName,
            id: regionId,
            dst: trimmedDst.slice(0, 50),
            kanaCount: dstKana,
          });
        }

        // 3. 长句异常空翻告警
        const coreSrcLen = trimmedSrc.replace(STRIP_PUNCT_RE, '').length;
        if (coreSrcLen >= 6 && trimmedDst === '') {
          warnings.push({
            code: 'SUSPICIOUS_EMPTY',
            workId: wid,
            page: pageName,
            id: regionId,
            src: trimmedSrc.slice(0, 50),
          });
        }

        // 4. 长度爆炸告警（防爆框）
        const maxSafeLen = Math.max(12, Math.ceil(trimmedSrc.length * 2.5));
        if (trimmedDst.length > maxSafeLen) {
          warnings.push({
            code: 'LENGTH_BLOAT',
            workId: wid,
            page: pageName,
            id: regionId,
            srcLen: trimmedSrc.length,
            dstLen: trimmedDst.length,
          });
        }

        // 5. 术语一致性检查
        for (const [termSrc, termDst] of glossaryPairs) {
          if (trimmedSrc.includes(termSrc) && trimmedDst && !trimmedDst.includes(termDst)) {
            warnings.push({
              code: 'GLOSSARY_MISMATCH',
              workId: wid,
              page: pageName,
              id: regionId,
              expectedTerm: `${termSrc} -> ${termDst}`,
              dst: trimmedDst.slice(0, 50),
            });
          }
        }

        itemsOut.push({ id: Number(regionId), dst });
      }

      workPagesOut.push({ page: pageName, items: itemsOut });
    }

    normalizedByWork.set(wid, { pages: workPagesOut });
  }

  return {
    ok: errors.length === 0,
    summary: {
      totalWorks: (sourceBatch.works || []).length,
      totalRegions,
      errorCount: errors.length,
      warningCount: warnings.length,
    },
    errors,
    warnings,
    normalizedByWork,
  };
}

// ---------------------------------------------------------------------------
// 工具：汇总统计与状态摘要
// ---------------------------------------------------------------------------

export function summarizeManifest(manifest) {
  const counts = {};
  let totalPages = 0;
  let totalRegions = 0;
  for (const w of manifest.works || []) {
    counts[w.status] = (counts[w.status] || 0) + 1;
    totalPages += Number(w.pageCount || 0);
    totalRegions += Number(w.regionCount || 0);
  }

  const batchList = Object.values(manifest.superBatches || {}).sort((a, b) =>
    naturalCompare(a.batchId, b.batchId)
  );
  const pendingBatches = batchList.filter((b) => b.status !== 'applied');
  const failedWorks = (manifest.works || [])
    .filter((w) => String(w.status).startsWith('failed_') || w.status === 'qa_rejected')
    .map((w) => ({ id: w.id, title: w.title, status: w.status, error: w.error || null }));

  return {
    totalWorks: (manifest.works || []).length,
    totalPages,
    totalRegions,
    statusCounts: counts,
    superBatchesTotal: batchList.length,
    superBatchesPending: pendingBatches.length,
    nextPendingBatch: pendingBatches[0]
      ? {
          batchId: pendingBatches[0].batchId,
          status: pendingBatches[0].status,
          worksCount: pendingBatches[0].workIds.length,
          chars: pendingBatches[0].chars,
          regions: pendingBatches[0].regions,
          sourcePath: pendingBatches[0].sourcePath,
          translatedPath: pendingBatches[0].translatedPath,
        }
      : null,
    failedWorks: failedWorks.slice(0, 20),
  };
}

// ---------------------------------------------------------------------------
// 阶段 1：plan — 建单规划 & 增量扫描本地已有目录
// ---------------------------------------------------------------------------

async function cmdPlan(args) {
  const localCfg = loadLocalConfig();
  const outRoot = path.resolve(args.out || localCfg?.pixiv?.downloadDir || DEFAULT_DOWNLOAD_ROOT);
  const order = String(args.order || 'asc').toLowerCase() === 'desc' ? 'desc' : 'asc';
  const startIndex = Math.max(0, Number(args['start-index'] || 0));
  const maxWorks = args['max-works'] ? Math.max(1, Number(args['max-works'])) : Infinity;
  const delayMs = Math.max(300, Number(args['delay-ms'] || 600));

  let sourceMeta = null;
  let authorDir = null;
  let rawRoot = null;
  let translatedRoot = null;
  let glossaryPath = null;
  let rawEntries = [];

  if (args['local-dir']) {
    const baseDir = path.resolve(String(args['local-dir']));
    if (!fs.existsSync(baseDir)) {
      throw new Error(`本地目录不存在: ${baseDir}`);
    }
    const candidateRaw = path.join(baseDir, '原图');
    if (fs.existsSync(candidateRaw) && fs.statSync(candidateRaw).isDirectory()) {
      authorDir = baseDir;
      rawRoot = candidateRaw;
      translatedRoot = path.join(baseDir, '中文翻译');
    } else {
      authorDir = baseDir;
      rawRoot = baseDir;
      translatedRoot = path.join(baseDir, '中文翻译');
    }
    glossaryPath = path.join(authorDir, 'glossary.json');

    const subDirs = fs
      .readdirSync(rawRoot)
      .filter((name) => {
        if (name.startsWith('_') || name.startsWith('.') || name === '中文翻译' || name === '原图') return false;
        if (/-translated$/i.test(name)) return false;
        const full = path.join(rawRoot, name);
        return fs.statSync(full).isDirectory() && listImageFiles(full).length > 0;
      })
      .sort(naturalCompare);

    if (order === 'desc') subDirs.reverse();
    const sliced = subDirs.slice(startIndex, startIndex + maxWorks);
    rawEntries = sliced.map((folder, idx) => {
      const m = folder.match(/_(\d+)$/);
      const id = m ? m[1] : `local_${String(idx + 1).padStart(4, '0')}`;
      const title = m ? folder.slice(0, -m[0].length) : folder;
      const workDir = path.join(rawRoot, folder);
      return {
        id,
        title,
        workFolder: folder,
        workDir,
        outputDir: path.join(translatedRoot, `${folder}-translated`),
        pageCount: listImageFiles(workDir).length,
      };
    });
    sourceMeta = { mode: 'local', localDir: baseDir, order, totalDiscovered: subDirs.length };
  } else if (args.series || args.user) {
    const netOpts = {
      proxy: resolveProxy(args.proxy, localCfg),
      phpsessid: args.phpsessid || localCfg?.pixiv?.phpsessid || null,
    };

    if (args.series) {
      const t = parsePixivTarget(args.series, 'series');
      if (!t || t.kind !== 'series') {
        throw new Error(`无法解析 Pixiv 漫画系列 ID: ${args.series}`);
      }
      process.stderr.write(`[batch-pipeline] fetching Pixiv series ${t.id} index...\n`);
      // Pixiv series 接口默认最新话在前（desc）；仅在 desc 且有限量时可提前停止翻页
      const seriesMaxItems = order === 'desc' && Number.isFinite(maxWorks) ? startIndex + maxWorks : Infinity;
      const seriesInfo = await fetchSeriesArtworkIds(t.id, netOpts, delayMs, { maxItems: seriesMaxItems });
      let userId = seriesInfo.userId;
      let userName = seriesInfo.userName;
      if ((!userId || !userName) && seriesInfo.ids.length > 0) {
        const firstDetail = curlGetJson(`https://www.pixiv.net/ajax/illust/${seriesInfo.ids[0]}`, netOpts);
        userId = userId || String(firstDetail.userId || 'unknown');
        userName = userName || firstDetail.userName || 'author';
      }
      const authorFolder = `${sanitizeName(userName || 'author', 40)}_${userId || 'unknown'}`;
      authorDir = path.join(outRoot, authorFolder);
      rawRoot = path.join(authorDir, '原图');
      translatedRoot = path.join(authorDir, '中文翻译');
      glossaryPath = path.join(authorDir, 'glossary.json');

      // Pixiv series 接口默认最新话在前（desc），asc（从第 1 话开始）需反序
      const orderedIds = order === 'asc' ? [...seriesInfo.ids].reverse() : [...seriesInfo.ids];
      const slicedIds = orderedIds.slice(startIndex, startIndex + maxWorks);

      rawEntries = slicedIds.map((id) => {
        const cached = seriesInfo.metaById?.[id];
        const title = cached?.title || '';
        const workFolder = title ? `${sanitizeName(title, 50)}_${id}` : null;
        return {
          id: String(id),
          title,
          workFolder,
          workDir: workFolder ? path.join(rawRoot, workFolder) : null,
          outputDir: workFolder ? path.join(translatedRoot, `${workFolder}-translated`) : null,
          pageCount: Number(cached?.pageCount || 0),
        };
      });
      sourceMeta = {
        mode: 'series',
        seriesId: seriesInfo.seriesId,
        seriesTitle: seriesInfo.title,
        userId,
        userName,
        order,
        totalInSource: seriesInfo.total || seriesInfo.ids.length,
      };
    } else {
      const t = parsePixivTarget(args.user, 'user');
      if (!t || t.kind !== 'user') {
        throw new Error(`无法解析 Pixiv 作者 UID: ${args.user}`);
      }
      const type = String(args.type || 'manga').toLowerCase();
      process.stderr.write(`[batch-pipeline] fetching Pixiv user ${t.id} profile (${type})...\n`);
      const userBody = curlGetJson(`https://www.pixiv.net/ajax/user/${t.id}`, netOpts);
      await sleep(delayMs);
      const allBody = curlGetJson(`https://www.pixiv.net/ajax/user/${t.id}/profile/all`, netOpts);
      const picked = pickUserArtworkIds(allBody, type);
      const userName = userBody?.name || 'author';
      const authorFolder = `${sanitizeName(userName, 40)}_${t.id}`;
      authorDir = path.join(outRoot, authorFolder);
      rawRoot = path.join(authorDir, '原图');
      translatedRoot = path.join(authorDir, '中文翻译');
      glossaryPath = path.join(authorDir, 'glossary.json');

      // pickUserArtworkIds 默认按 ID 倒序（最新在前），正序则反转
      const orderedIds = order === 'asc' ? [...picked.ids].reverse() : [...picked.ids];
      const slicedIds = orderedIds.slice(startIndex, startIndex + maxWorks);

      rawEntries = slicedIds.map((id) => ({
        id: String(id),
        title: '',
        workFolder: null,
        workDir: null,
        outputDir: null,
        pageCount: 0,
      }));
      sourceMeta = {
        mode: 'user',
        userId: String(t.id),
        userName,
        type,
        order,
        totalInSource: picked.ids.length,
      };
    }
  } else {
    throw new Error('plan 需要提供 --series <URL/ID>、--user <URL/UID> 或 --local-dir <目录> 之一');
  }

  const batchDir = path.join(authorDir, '_batch');
  const manifestPath = args.manifest ? path.resolve(String(args.manifest)) : path.join(batchDir, 'manifest.json');

  // 若已有 manifest 且未显式 --reset，保留既有 superBatches 与已完成状态
  let existingById = new Map();
  let existingSuperBatches = {};
  if (fs.existsSync(manifestPath) && !toBool(args.reset, false)) {
    try {
      const prev = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      for (const pw of prev.works || []) {
        existingById.set(String(pw.id), pw);
      }
      if (prev.superBatches && typeof prev.superBatches === 'object') {
        existingSuperBatches = prev.superBatches;
      }
    } catch {}
  }

  const now = new Date().toISOString();
  const works = rawEntries.map((entry, idx) => {
    const prev = existingById.get(String(entry.id));
    const probed = detectLocalWorkState({
      id: entry.id,
      title: entry.title || prev?.title || '',
      workDir: entry.workDir || prev?.workDir || null,
      outputDir: entry.outputDir || prev?.outputDir || null,
      rawRoot,
      translatedRoot,
      requireMeta: sourceMeta?.mode !== 'local',
    });

    // 状态合并：本地已渲染/已提取优先；若此前在 manifest 里是 packed/translated 且磁盘未退化则保留
    let finalStatus = probed.status;
    if (probed.status !== 'rendered' && prev) {
      if (prev.status === 'translated' && probed.jsonCount > 0) finalStatus = 'translated';
      else if (prev.status === 'packed' && probed.jsonCount > 0) finalStatus = 'packed';
      else if (prev.status === 'qa_rejected' && probed.jsonCount > 0) finalStatus = 'qa_rejected';
    }

    return {
      id: String(entry.id),
      order: startIndex + idx + 1,
      title: probed.title || entry.title || prev?.title || '',
      workFolder: probed.workFolder || entry.workFolder || prev?.workFolder || null,
      workDir: probed.workDir || entry.workDir || prev?.workDir || null,
      outputDir: probed.outputDir || entry.outputDir || prev?.outputDir || null,
      pageCount: probed.rawPageCount || entry.pageCount || prev?.pageCount || 0,
      regionCount: prev?.regionCount || 0,
      status: finalStatus,
      batchId: prev?.batchId || null,
      error: finalStatus.startsWith('failed_') ? prev?.error || null : null,
      updatedAt: now,
    };
  });

  const manifest = {
    version: 1,
    createdAt: fs.existsSync(manifestPath) ? undefined : now,
    updatedAt: now,
    source: sourceMeta,
    authorDir,
    rawRoot,
    translatedRoot,
    glossaryPath,
    batchDir,
    settings: {
      maxPagesPerBucket: Number(args['max-pages-per-bucket'] || DEFAULT_MAX_PAGES_PER_BUCKET),
      maxCharsPerBatch: Number(args['max-chars'] || DEFAULT_MAX_CHARS_PER_BATCH),
      maxRegionsPerBatch: Number(args['max-regions'] || DEFAULT_MAX_REGIONS_PER_BATCH),
      targetLang: String(args['target-lang'] || localCfg.targetLang || 'CHS').toUpperCase(),
    },
    works,
    superBatches: existingSuperBatches,
  };
  if (!manifest.createdAt) manifest.createdAt = now;

  saveManifest(manifestPath, manifest);

  const summary = summarizeManifest(manifest);
  console.log(
    JSON.stringify(
      {
        ok: true,
        stage: 'plan',
        manifestPath,
        authorDir,
        source: sourceMeta,
        summary,
      },
      null,
      2
    )
  );
}

// ---------------------------------------------------------------------------
// 阶段 2：fetch — 防风控批量采集（随机抖动 + 指数退避 + 熔断）
// ---------------------------------------------------------------------------

function randomJitter(minMs, maxMs) {
  return minMs + Math.floor(Math.random() * Math.max(1, maxMs - minMs));
}

async function callWithBackoff(fn, { maxRetries = 3, label = 'request' } = {}) {
  const backoffs = [10000, 30000, 90000];
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      const retryable = err.httpCode === 429 || err.httpCode === 0 || (err.httpCode >= 500 && err.httpCode < 600);
      if (!retryable || attempt === maxRetries) {
        throw err;
      }
      const waitMs = backoffs[Math.min(attempt, backoffs.length - 1)];
      process.stderr.write(
        `[batch-pipeline] ${label} hit HTTP ${err.httpCode || 'ERR'}, backing off ${Math.round(waitMs / 1000)}s (retry ${attempt + 1}/${maxRetries})...\n`
      );
      await sleep(waitMs);
    }
  }
  throw lastErr;
}

async function runFetchStage(manifestPath, manifest, args = {}) {
  const localCfg = loadLocalConfig();
  const netOpts = {
    proxy: resolveProxy(args.proxy, localCfg),
    phpsessid: args.phpsessid || localCfg?.pixiv?.phpsessid || null,
  };
  const baseDelayMs = Math.max(400, Number(args['delay-ms'] || 1400));
  const retryFailed = toBool(args['retry-failed'], false);
  const cooldownEvery = Math.max(5, Number(args['cooldown-every'] || 30));
  const cooldownMs = Math.max(0, Number(args['cooldown-ms'] || 15000));

  const targets = manifest.works.filter(
    (w) => w.status === 'planned' || (retryFailed && w.status === 'failed_fetch')
  );

  let fetchedNow = 0;
  let skippedNow = 0;
  let failedNow = 0;
  let consecutiveRateLimits = 0;
  let circuitBroken = false;

  for (let i = 0; i < targets.length; i++) {
    const w = targets[i];

    // 先做一次磁盘幂等检查（防止外部已下载）
    const probed = detectLocalWorkState({
      id: w.id,
      title: w.title,
      workDir: w.workDir,
      outputDir: w.outputDir,
      rawRoot: manifest.rawRoot,
      translatedRoot: manifest.translatedRoot,
      requireMeta: true,
    });
    if (probed.status !== 'planned') {
      w.title = probed.title || w.title;
      w.workFolder = probed.workFolder || w.workFolder;
      w.workDir = probed.workDir || w.workDir;
      w.outputDir = probed.outputDir || w.outputDir;
      w.pageCount = probed.rawPageCount || w.pageCount;
      w.status = probed.status;
      w.error = null;
      w.updatedAt = new Date().toISOString();
      skippedNow++;
      saveManifest(manifestPath, manifest);
      continue;
    }

    if (i > 0) {
      if (fetchedNow > 0 && fetchedNow % cooldownEvery === 0 && cooldownMs > 0) {
        process.stderr.write(`[batch-pipeline] fetched ${fetchedNow} works, cooling down ${Math.round(cooldownMs / 1000)}s...\n`);
        await sleep(cooldownMs);
      } else {
        await sleep(randomJitter(baseDelayMs, Math.round(baseDelayMs * 1.8)));
      }
    }

    process.stderr.write(`[batch-pipeline] fetch (${i + 1}/${targets.length}) artwork ${w.id}...\n`);

    try {
      const detail = await callWithBackoff(
        () => curlGetJson(`https://www.pixiv.net/ajax/illust/${w.id}`, netOpts),
        { label: `illust/${w.id}` }
      );
      if (detail.illustType === 2) {
        w.title = detail.title || w.title;
        w.status = 'skipped';
        w.error = 'ugoira(动图) 不适用于静态漫画翻译';
        w.updatedAt = new Date().toISOString();
        skippedNow++;
        saveManifest(manifestPath, manifest);
        continue;
      }

      await sleep(randomJitter(350, 700));
      const pages = await callWithBackoff(
        () => curlGetJson(`https://www.pixiv.net/ajax/illust/${w.id}/pages`, netOpts),
        { label: `illust/${w.id}/pages` }
      );

      if (!Array.isArray(pages) || pages.length === 0) {
        throw new Error('未获取到图片页列表（可能需要配置 PHPSESSID）');
      }

      const outRoot = path.dirname(manifest.authorDir);
      const paths = buildWorkPaths(outRoot, detail);
      fs.mkdirSync(paths.workDir, { recursive: true });

      for (let pi = 0; pi < pages.length; pi++) {
        const urls = pages[pi]?.urls || {};
        const imgUrl = urls.original || urls.regular;
        if (!imgUrl) continue;
        const fileName = formatPageFileName(pi, imgUrl);
        const destPath = path.join(paths.workDir, fileName);
        if (fs.existsSync(destPath) && fs.statSync(destPath).size > 0) {
          continue;
        }
        if (pi > 0) {
          await sleep(randomJitter(350, 700));
        }
        await callWithBackoff(
          () =>
            curlDownloadFile(imgUrl, destPath, {
              ...netOpts,
              referer: `https://www.pixiv.net/artworks/${w.id}`,
            }),
          { label: `page ${w.id}#${pi + 1}` }
        );
      }

      fs.writeFileSync(
        path.join(paths.workDir, 'pixiv_meta.json'),
        JSON.stringify(
          {
            id: String(detail.id),
            title: detail.title,
            userId: String(detail.userId),
            userName: detail.userName,
            illustType: detail.illustType,
            pageCount: detail.pageCount,
            xRestrict: detail.xRestrict,
            url: `https://www.pixiv.net/artworks/${detail.id}`,
            tags: (detail.tags?.tags || []).map((t) => t.tag),
            downloadedAt: new Date().toISOString(),
          },
          null,
          2
        ) + '\n',
        'utf8'
      );

      w.title = detail.title || w.title;
      w.workFolder = paths.workFolder;
      w.workDir = paths.workDir;
      w.outputDir = paths.expectedOutputDir;
      w.pageCount = listImageFiles(paths.workDir).length;
      w.status = 'fetched';
      w.error = null;
      w.updatedAt = new Date().toISOString();
      fetchedNow++;
      consecutiveRateLimits = 0;
      saveManifest(manifestPath, manifest);
    } catch (err) {
      w.status = 'failed_fetch';
      w.error = String(err.message || err).slice(0, 300);
      w.updatedAt = new Date().toISOString();
      failedNow++;
      saveManifest(manifestPath, manifest);

      if (err.httpCode === 429) {
        consecutiveRateLimits++;
        if (consecutiveRateLimits >= DEFAULT_CIRCUIT_BREAKER_LIMIT) {
          circuitBroken = true;
          process.stderr.write(
            `[batch-pipeline] 连续 ${consecutiveRateLimits} 篇触发 HTTP 429，触发熔断保护并已保存断点，请稍候几分钟后重试。\n`
          );
          break;
        }
      }
    }
  }

  return {
    candidates: targets.length,
    fetchedNow,
    skippedNow,
    failedNow,
    circuitBroken,
  };
}

// ---------------------------------------------------------------------------
// 阶段 3：extract — GPU 分桶 OCR 提取（单次加载模型连刷 ~60 页）
// ---------------------------------------------------------------------------

function finalizeExtractedWork(w) {
  const packed = packBatchSource(w.workDir);
  w.pageCount = packed.pageCount || w.pageCount;
  w.regionCount = packed.regionCount;
  w.error = null;
  w.updatedAt = new Date().toISOString();
  // 0 气泡纯图作品直接进入 translated，并写出空译文 JSON 以便 render 阶段直拷原图
  if (packed.regionCount === 0) {
    const emptyTransPath = path.join(w.workDir, WORK_DIR_NAME, 'agy_batch_translated.json');
    writeJsonAtomic(emptyTransPath, { pages: [] });
    w.status = 'translated';
  } else {
    w.status = 'extracted';
  }
  return packed;
}

function runExtractStage(manifestPath, manifest, args = {}) {
  const retryFailed = toBool(args['retry-failed'], false);
  const targets = manifest.works.filter(
    (w) => w.workDir && fs.existsSync(w.workDir) && (w.status === 'fetched' || (retryFailed && w.status === 'failed_extract'))
  );

  if (targets.length === 0) {
    return { candidates: 0, bucketsRun: 0, extractedNow: 0, zeroRegionNow: 0, failedNow: 0 };
  }

  const localCfg = loadLocalConfig();
  const mtuDir = detectMtuDir(args['mtu-dir']);
  const pyInfo = detectPython(mtuDir);
  if (!mtuDir || !pyInfo) {
    throw new Error('未找到本地 manga-translator-ui 或其 Python 环境，请先运行 mtu-bridge.mjs doctor 检查。');
  }

  const useGpu = toBool(args['use-gpu'], localCfg.useGpu ?? detectGpuInfo().available);
  const baseCfg = loadBaseMtuConfig(mtuDir);
  const { extractCfg, engine } = buildExtractConfig({ baseCfg, localCfg, args, useGpu });

  const maxPagesPerBucket = Number(
    args['max-pages-per-bucket'] || manifest.settings?.maxPagesPerBucket || DEFAULT_MAX_PAGES_PER_BUCKET
  );
  const buckets = buildGpuBuckets(targets, maxPagesPerBucket);
  const logsDir = path.join(manifest.batchDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  let extractedNow = 0;
  let zeroRegionNow = 0;
  let failedNow = 0;

  for (let bi = 0; bi < buckets.length; bi++) {
    const bucket = buckets[bi];
    const logPath = path.join(logsDir, `extract_${bucket.bucketId}.log`);
    const tempOut = createExtractTempOutputDir();
    process.stderr.write(
      `[batch-pipeline] GPU extract ${bucket.bucketId} (${bi + 1}/${buckets.length}): ${bucket.works.length} works, ${bucket.totalPages} pages (${engine.detector}+${engine.ocr})...\n`
    );

    let cliRun;
    try {
      cliRun = runMtuLocal({
        mtuDir,
        pyInfo,
        inputPaths: bucket.works.map((w) => w.workDir),
        outputPath: tempOut,
        configObj: extractCfg,
        logPath,
      });
    } finally {
      try {
        fs.rmSync(tempOut, { recursive: true, force: true });
      } catch {}
    }

    if (cliRun.ok) {
      for (const w of bucket.works) {
        const jsons = collectProjectJsonFiles(w.workDir);
        if (jsons.length === 0) {
          w.status = 'failed_extract';
          w.error = `extract 桶成功但未生成工程 JSON（见 ${logPath}）`;
          w.updatedAt = new Date().toISOString();
          failedNow++;
        } else {
          const packed = finalizeExtractedWork(w);
          if (packed.regionCount === 0) zeroRegionNow++;
          else extractedNow++;
        }
      }
      saveManifest(manifestPath, manifest);
      continue;
    }

    // 桶级失败且多于 1 篇时，自动降级为逐篇隔离重试
    if (bucket.works.length > 1) {
      process.stderr.write(
        `[batch-pipeline] ${bucket.bucketId} 整体失败，自动降级逐篇提取以隔离故障作品...\n`
      );
      for (const w of bucket.works) {
        const singleLog = path.join(logsDir, `extract_single_${w.id}.log`);
        const singleTempOut = createExtractTempOutputDir();
        let singleRun;
        try {
          singleRun = runMtuLocal({
            mtuDir,
            pyInfo,
            inputPath: w.workDir,
            outputPath: singleTempOut,
            configObj: extractCfg,
            logPath: singleLog,
          });
        } finally {
          try {
            fs.rmSync(singleTempOut, { recursive: true, force: true });
          } catch {}
        }

        if (singleRun.ok && collectProjectJsonFiles(w.workDir).length > 0) {
          const packed = finalizeExtractedWork(w);
          if (packed.regionCount === 0) zeroRegionNow++;
          else extractedNow++;
        } else {
          w.status = 'failed_extract';
          w.error = (singleRun.errorTail || []).slice(-3).join(' | ').slice(0, 300) || `提取失败（见 ${singleLog}）`;
          w.updatedAt = new Date().toISOString();
          failedNow++;
        }
        saveManifest(manifestPath, manifest);
      }
    } else {
      const w = bucket.works[0];
      w.status = 'failed_extract';
      w.error = (cliRun.errorTail || []).slice(-3).join(' | ').slice(0, 300) || `提取失败（见 ${logPath}）`;
      w.updatedAt = new Date().toISOString();
      failedNow++;
      saveManifest(manifestPath, manifest);
    }
  }

  return {
    candidates: targets.length,
    bucketsRun: buckets.length,
    extractedNow,
    zeroRegionNow,
    failedNow,
    engine,
  };
}

// ---------------------------------------------------------------------------
// 阶段 4：pack-super — 合并超级批次待翻包
// ---------------------------------------------------------------------------

function runPackSuperStage(manifestPath, manifest, args = {}) {
  const repack = toBool(args.repack, false);
  const maxChars = Number(args['max-chars'] || manifest.settings?.maxCharsPerBatch || DEFAULT_MAX_CHARS_PER_BATCH);
  const maxRegions = Number(args['max-regions'] || manifest.settings?.maxRegionsPerBatch || DEFAULT_MAX_REGIONS_PER_BATCH);

  if (repack) {
    for (const [bid, binfo] of Object.entries(manifest.superBatches || {})) {
      if (binfo.status !== 'applied') {
        for (const wid of binfo.workIds || []) {
          const w = manifest.works.find((x) => x.id === wid);
          if (w && (w.status === 'packed' || w.status === 'qa_rejected')) {
            w.status = 'extracted';
            w.batchId = null;
          }
        }
        delete manifest.superBatches[bid];
      }
    }
  }

  const candidates = manifest.works.filter((w) => w.status === 'extracted' && w.workDir && fs.existsSync(w.workDir));
  if (candidates.length === 0) {
    return { candidates: 0, createdBatches: [], zeroRegionCount: 0 };
  }

  const workSources = [];
  for (const w of candidates) {
    const batchSrcPath = path.join(w.workDir, WORK_DIR_NAME, 'agy_batch_source.json');
    let srcObj;
    if (fs.existsSync(batchSrcPath)) {
      srcObj = JSON.parse(fs.readFileSync(batchSrcPath, 'utf8'));
    } else {
      packBatchSource(w.workDir);
      srcObj = JSON.parse(fs.readFileSync(batchSrcPath, 'utf8'));
    }
    workSources.push({
      id: w.id,
      title: w.title || w.workFolder || w.id,
      pages: srcObj.pages || [],
    });
  }

  const existingBatchNums = Object.keys(manifest.superBatches || {})
    .map((k) => {
      const m = k.match(/(\d+)$/);
      return m ? Number(m[1]) : 0;
    })
    .filter((n) => n > 0);
  const startIndex = existingBatchNums.length > 0 ? Math.max(...existingBatchNums) + 1 : 1;

  const glossaryObj = readGlossaryObject(manifest.glossaryPath);
  const { batches, zeroRegionWorkIds } = buildSuperBatches(workSources, {
    maxChars,
    maxRegions,
    startIndex,
    glossaryTerms: glossaryObj.terms,
  });

  // 0 气泡作品直接进入 translated
  for (const zwid of zeroRegionWorkIds) {
    const w = manifest.works.find((x) => x.id === zwid);
    if (w) {
      w.regionCount = 0;
      w.status = 'translated';
      w.updatedAt = new Date().toISOString();
      writeJsonAtomic(path.join(w.workDir, WORK_DIR_NAME, 'agy_batch_translated.json'), { pages: [] });
    }
  }

  const superDir = path.join(manifest.batchDir, 'super_batches');
  fs.mkdirSync(superDir, { recursive: true });
  manifest.superBatches = manifest.superBatches || {};

  const createdSummary = [];
  const now = new Date().toISOString();

  for (const b of batches) {
    const sourcePath = path.join(superDir, `${b.batchId}.json`);
    const translatedPath = path.join(superDir, `${b.batchId}_translated.json`);
    const qaPath = path.join(superDir, `${b.batchId}_qa.json`);
    writeSuperBatchAtomic(sourcePath, b.payload);

    manifest.superBatches[b.batchId] = {
      batchId: b.batchId,
      workIds: b.workIds,
      chars: b.chars,
      regions: b.regions,
      sourcePath,
      translatedPath,
      qaPath,
      status: 'pending',
      createdAt: now,
    };

    for (const wid of b.workIds) {
      const w = manifest.works.find((x) => x.id === wid);
      if (w) {
        w.status = 'packed';
        w.batchId = b.batchId;
        w.updatedAt = now;
      }
    }

    createdSummary.push({
      batchId: b.batchId,
      worksCount: b.workIds.length,
      chars: b.chars,
      regions: b.regions,
      sourcePath,
      translatedPath,
    });
  }

  saveManifest(manifestPath, manifest);

  return {
    candidates: candidates.length,
    createdBatches: createdSummary,
    zeroRegionCount: zeroRegionWorkIds.length,
  };
}

// ---------------------------------------------------------------------------
// 阶段 5：qa-unpack — 自动质检门禁 + 滚动合并术语表 + 拆分回填工程 JSON
// ---------------------------------------------------------------------------

function cmdQaUnpack(args) {
  const { absPath: manifestPath, manifest } = loadManifest(args.manifest);
  const batchId = args.batch;
  if (!batchId) {
    throw new Error('缺少 --batch <super_batch_NNN>');
  }

  const binfo = manifest.superBatches?.[batchId];
  if (!binfo) {
    throw new Error(`manifest 中找不到批次: ${batchId}`);
  }

  const sourcePath = binfo.sourcePath;
  const translatedPath = args.translated ? path.resolve(String(args.translated)) : binfo.translatedPath;
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`待翻包不存在: ${sourcePath}`);
  }
  if (!fs.existsSync(translatedPath)) {
    throw new Error(`译文包不存在: ${translatedPath}`);
  }

  const sourceBatch = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
  const translatedBatch = JSON.parse(fs.readFileSync(translatedPath, 'utf8'));
  const glossaryObj = readGlossaryObject(manifest.glossaryPath);

  const qa = evaluateSuperBatchQa({
    sourceBatch,
    translatedBatch,
    glossaryTerms: glossaryObj.terms,
  });

  writeJsonAtomic(binfo.qaPath, {
    batchId,
    checkedAt: new Date().toISOString(),
    ok: qa.ok,
    summary: qa.summary,
    errors: qa.errors,
    warnings: qa.warnings,
  });

  const force = toBool(args.force, false);
  const now = new Date().toISOString();

  if (!qa.ok && !force) {
    binfo.status = 'qa_rejected';
    for (const wid of binfo.workIds || []) {
      const w = manifest.works.find((x) => x.id === wid);
      if (w) {
        const workErrors = qa.errors.filter((e) => e.workId === wid);
        if (workErrors.length > 0) {
          w.status = 'qa_rejected';
          w.error = `QA 拦截 ${workErrors.length} 项（见 ${binfo.qaPath}）`;
          w.updatedAt = now;
        }
      }
    }
    saveManifest(manifestPath, manifest);
    console.log(
      JSON.stringify(
        {
          ok: false,
          stage: 'qa-unpack',
          batchId,
          qaPath: binfo.qaPath,
          summary: qa.summary,
          errors: qa.errors.slice(0, 30),
          warningsCount: qa.warnings.length,
        },
        null,
        2
      )
    );
    process.exit(1);
  }

  // 合并新术语到作者级 glossary.json
  const glossaryMerge = mergeGlossaryTerms(manifest.glossaryPath, translatedBatch.newTerms || {});

  // 拆分回填每一话工程 JSON
  const localCfg = loadLocalConfig();
  const targetLang = String(args['target-lang'] || manifest.settings?.targetLang || localCfg.targetLang || 'CHS').toUpperCase();
  const fontFamily = args['font-family'] ?? localCfg.render?.fontFamily ?? null;

  const appliedWorks = [];
  for (const wid of binfo.workIds || []) {
    const w = manifest.works.find((x) => x.id === wid);
    const workTransObj = qa.normalizedByWork.get(wid);
    if (!w || !workTransObj) continue;

    const singleTransPath = path.join(w.workDir, WORK_DIR_NAME, 'agy_batch_translated.json');
    writeJsonAtomic(singleTransPath, workTransObj);

    const applied = applyTranslationsToProject({
      inputPath: w.workDir,
      translationsPath: singleTransPath,
      targetLang,
      fontFamily,
    });

    w.status = 'translated';
    w.error = null;
    w.updatedAt = now;
    appliedWorks.push({
      id: w.id,
      title: w.title,
      updatedPages: applied.updatedPages,
      updatedRegions: applied.updatedRegions,
    });
  }

  binfo.status = 'applied';
  binfo.appliedAt = now;
  saveManifest(manifestPath, manifest);

  // 同步刷新后续尚未翻的 super_batch 中的 glossary，确保新术语滚动生效
  const updatedGlossary = readGlossaryObject(manifest.glossaryPath);
  if (glossaryMerge.added > 0) {
    for (const other of Object.values(manifest.superBatches || {})) {
      if (other.status === 'pending' && fs.existsSync(other.sourcePath)) {
        try {
          const obj = JSON.parse(fs.readFileSync(other.sourcePath, 'utf8'));
          obj.glossary = updatedGlossary.terms;
          writeSuperBatchAtomic(other.sourcePath, obj);
        } catch {}
      }
    }
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        stage: 'qa-unpack',
        batchId,
        qaPath: binfo.qaPath,
        summary: qa.summary,
        warnings: qa.warnings.slice(0, 15),
        glossaryMerge,
        appliedCount: appliedWorks.length,
        manifestSummary: summarizeManifest(manifest),
      },
      null,
      2
    )
  );
}

// ---------------------------------------------------------------------------
// 阶段 6：render — GPU 分桶渲染 + 原子归档至 中文翻译/<作品名>_<ID>-translated/
// ---------------------------------------------------------------------------

function moveDirContentsAtomic(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const name of fs.readdirSync(srcDir)) {
    const src = path.join(srcDir, name);
    const dst = path.join(dstDir, name);
    if (fs.existsSync(dst)) {
      fs.rmSync(dst, { recursive: true, force: true });
    }
    fs.renameSync(src, dst);
  }
}

function copyRawImagesToOutput(workDir, outputDir) {
  fs.mkdirSync(outputDir, { recursive: true });
  const imgs = listImageFiles(workDir);
  for (const img of imgs) {
    fs.copyFileSync(path.join(workDir, img), path.join(outputDir, img));
  }
  return imgs.length;
}

function runRenderStage(manifestPath, manifest, args = {}) {
  const retryFailed = toBool(args['retry-failed'], false);
  const candidates = manifest.works.filter(
    (w) => w.workDir && fs.existsSync(w.workDir) && (w.status === 'translated' || (retryFailed && w.status === 'failed_render'))
  );

  if (candidates.length === 0) {
    return { candidates: 0, bucketsRun: 0, renderedNow: 0, copiedZeroRegionNow: 0, failedNow: 0 };
  }

  let renderedNow = 0;
  let copiedZeroRegionNow = 0;
  let failedNow = 0;
  const gpuWorks = [];

  for (const w of candidates) {
    const workFolder = w.workFolder || path.basename(w.workDir);
    w.workFolder = workFolder;
    w.outputDir = w.outputDir || path.join(manifest.translatedRoot, `${workFolder}-translated`);

    // 0 气泡纯图作品直接复制原图到中文翻译目录，省 GPU 耗时
    if (Number(w.regionCount || 0) === 0) {
      const copied = copyRawImagesToOutput(w.workDir, w.outputDir);
      w.pageCount = copied;
      w.status = 'rendered';
      w.error = null;
      w.updatedAt = new Date().toISOString();
      copiedZeroRegionNow++;
      saveManifest(manifestPath, manifest);
    } else {
      gpuWorks.push(w);
    }
  }

  if (gpuWorks.length === 0) {
    return { candidates: candidates.length, bucketsRun: 0, renderedNow, copiedZeroRegionNow, failedNow };
  }

  const localCfg = loadLocalConfig();
  const mtuDir = detectMtuDir(args['mtu-dir']);
  const pyInfo = detectPython(mtuDir);
  if (!mtuDir || !pyInfo) {
    throw new Error('未找到本地 manga-translator-ui 或其 Python 环境，请先运行 mtu-bridge.mjs doctor 检查。');
  }

  const useGpu = toBool(args['use-gpu'], localCfg.useGpu ?? detectGpuInfo().available);
  const exportPsd = toBool(args['export-psd'], localCfg.exportPsd ?? false);
  const targetLang = String(args['target-lang'] || manifest.settings?.targetLang || localCfg.targetLang || 'CHS').toUpperCase();
  const baseCfg = loadBaseMtuConfig(mtuDir);
  const { renderCfg } = buildRenderConfig({
    baseCfg,
    localCfg,
    args,
    useGpu,
    exportPsd,
    targetLang,
  });

  const maxPagesPerBucket = Number(
    args['max-pages-per-bucket'] || manifest.settings?.maxPagesPerBucket || DEFAULT_MAX_PAGES_PER_BUCKET
  );
  const buckets = buildGpuBuckets(gpuWorks, maxPagesPerBucket);
  const logsDir = path.join(manifest.batchDir, 'logs');
  const stagingRoot = path.join(manifest.batchDir, 'render_staging');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(manifest.translatedRoot, { recursive: true });

  const commitRenderedWork = (w, stagingDir, logPath) => {
    const expectedFolder = path.basename(w.workDir);
    const renderedSubdir = path.join(stagingDir, expectedFolder);
    const rawCount = listImageFiles(w.workDir).length;
    const outImgs = fs.existsSync(renderedSubdir) ? listImageFiles(renderedSubdir) : [];
    if (outImgs.length === 0 || (rawCount > 0 && outImgs.length < rawCount)) {
      w.status = 'failed_render';
      w.error = `渲染输出页数不完整 (${outImgs.length}/${rawCount}，见 ${logPath})`;
      w.updatedAt = new Date().toISOString();
      failedNow++;
      return false;
    }
    moveDirContentsAtomic(renderedSubdir, w.outputDir);
    w.status = 'rendered';
    w.error = null;
    w.updatedAt = new Date().toISOString();
    renderedNow++;
    return true;
  };

  for (let bi = 0; bi < buckets.length; bi++) {
    const bucket = buckets[bi];
    const logPath = path.join(logsDir, `render_${bucket.bucketId}.log`);
    const stagingDir = path.join(stagingRoot, `${bucket.bucketId}_${Date.now()}`);
    fs.mkdirSync(stagingDir, { recursive: true });

    process.stderr.write(
      `[batch-pipeline] GPU render ${bucket.bucketId} (${bi + 1}/${buckets.length}): ${bucket.works.length} works, ${bucket.totalPages} pages...\n`
    );

    let cliRun;
    try {
      cliRun = runMtuLocal({
        mtuDir,
        pyInfo,
        inputPaths: bucket.works.map((w) => w.workDir),
        outputPath: stagingDir,
        configObj: renderCfg,
        logPath,
      });

      if (cliRun.ok) {
        for (const w of bucket.works) {
          commitRenderedWork(w, stagingDir, logPath);
        }
        saveManifest(manifestPath, manifest);
      } else if (bucket.works.length > 1) {
        process.stderr.write(
          `[batch-pipeline] ${bucket.bucketId} 渲染桶失败，自动降级逐篇渲染以隔离故障作品...\n`
        );
        for (const w of bucket.works) {
          const singleLog = path.join(logsDir, `render_single_${w.id}.log`);
          const singleStaging = path.join(stagingRoot, `single_${w.id}_${Date.now()}`);
          fs.mkdirSync(singleStaging, { recursive: true });
          try {
            const singleRun = runMtuLocal({
              mtuDir,
              pyInfo,
              inputPath: w.workDir,
              outputPath: singleStaging,
              configObj: renderCfg,
              logPath: singleLog,
            });
            if (singleRun.ok) {
              commitRenderedWork(w, singleStaging, singleLog);
            } else {
              w.status = 'failed_render';
              w.error = (singleRun.errorTail || []).slice(-3).join(' | ').slice(0, 300) || `渲染失败（见 ${singleLog}）`;
              w.updatedAt = new Date().toISOString();
              failedNow++;
            }
          } finally {
            try {
              fs.rmSync(singleStaging, { recursive: true, force: true });
            } catch {}
          }
          saveManifest(manifestPath, manifest);
        }
      } else {
        const w = bucket.works[0];
        w.status = 'failed_render';
        w.error = (cliRun.errorTail || []).slice(-3).join(' | ').slice(0, 300) || `渲染失败（见 ${logPath}）`;
        w.updatedAt = new Date().toISOString();
        failedNow++;
        saveManifest(manifestPath, manifest);
      }
    } finally {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {}
    }
  }

  // 清理空的 render_staging 根目录
  try {
    if (fs.existsSync(stagingRoot) && fs.readdirSync(stagingRoot).length === 0) {
      fs.rmdirSync(stagingRoot);
    }
  } catch {}

  return {
    candidates: candidates.length,
    bucketsRun: buckets.length,
    renderedNow,
    copiedZeroRegionNow,
    failedNow,
  };
}

// ---------------------------------------------------------------------------
// 辅助命令：status / retry-failed / prepare
// ---------------------------------------------------------------------------

function cmdStatus(args) {
  const { absPath, manifest } = loadManifest(args.manifest);
  console.log(
    JSON.stringify(
      {
        ok: true,
        stage: 'status',
        manifestPath: absPath,
        authorDir: manifest.authorDir,
        glossaryPath: manifest.glossaryPath,
        source: manifest.source,
        summary: summarizeManifest(manifest),
      },
      null,
      2
    )
  );
}

function cmdRetryFailed(args) {
  const { absPath, manifest } = loadManifest(args.manifest);
  let resetCount = 0;
  const now = new Date().toISOString();
  for (const w of manifest.works) {
    if (w.status === 'failed_fetch') {
      w.status = 'planned';
      w.error = null;
      w.updatedAt = now;
      resetCount++;
    } else if (w.status === 'failed_extract') {
      w.status = 'fetched';
      w.error = null;
      w.updatedAt = now;
      resetCount++;
    } else if (w.status === 'failed_render') {
      w.status = 'translated';
      w.error = null;
      w.updatedAt = now;
      resetCount++;
    }
  }
  saveManifest(absPath, manifest);
  console.log(
    JSON.stringify(
      {
        ok: true,
        stage: 'retry-failed',
        manifestPath: absPath,
        resetCount,
        summary: summarizeManifest(manifest),
      },
      null,
      2
    )
  );
}

async function cmdPrepare(args) {
  const { absPath, manifest } = loadManifest(args.manifest);
  const fetchRes = manifest.source?.mode === 'local' ? { skipped: true } : await runFetchStage(absPath, manifest, args);
  const extractRes = runExtractStage(absPath, manifest, args);
  const packRes = runPackSuperStage(absPath, manifest, args);
  console.log(
    JSON.stringify(
      {
        ok: !fetchRes.circuitBroken,
        stage: 'prepare',
        manifestPath: absPath,
        fetch: fetchRes,
        extract: extractRes,
        packSuper: packRes,
        summary: summarizeManifest(manifest),
      },
      null,
      2
    )
  );
}

function printHelp() {
  console.log(`batch-pipeline.mjs — 大规模（百篇级/全集级）漫画翻译工程化批处理流水线

用法:
  node batch-pipeline.mjs plan --series <系列URL/ID> [--order asc|desc] [--start-index 0] [--max-works N] [--out <根目录>]
  node batch-pipeline.mjs plan --user <作者URL/UID> [--type manga|illust|all] [--order asc|desc] [--max-works N]
  node batch-pipeline.mjs plan --local-dir <本地作者或多话目录> [--order asc|desc] [--max-works N]

  node batch-pipeline.mjs prepare --manifest <manifest.json> [--max-pages-per-bucket 60] [--max-chars 12000] [--max-regions 450]
  node batch-pipeline.mjs fetch --manifest <manifest.json> [--delay-ms 1400] [--retry-failed]
  node batch-pipeline.mjs extract --manifest <manifest.json> [--max-pages-per-bucket 60] [--retry-failed]
  node batch-pipeline.mjs pack-super --manifest <manifest.json> [--max-chars 12000] [--max-regions 450] [--repack]

  node batch-pipeline.mjs qa-unpack --manifest <manifest.json> --batch <super_batch_001> [--translated <path>] [--force]
  node batch-pipeline.mjs render --manifest <manifest.json> [--max-pages-per-bucket 60] [--retry-failed]
  node batch-pipeline.mjs status --manifest <manifest.json>
  node batch-pipeline.mjs retry-failed --manifest <manifest.json>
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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];

  try {
    if (cmd === 'plan') {
      await cmdPlan(args);
    } else if (cmd === 'fetch') {
      const { absPath, manifest } = loadManifest(args.manifest);
      const res = await runFetchStage(absPath, manifest, args);
      console.log(JSON.stringify({ ok: !res.circuitBroken, stage: 'fetch', manifestPath: absPath, ...res, summary: summarizeManifest(manifest) }, null, 2));
    } else if (cmd === 'extract') {
      const { absPath, manifest } = loadManifest(args.manifest);
      const res = runExtractStage(absPath, manifest, args);
      console.log(JSON.stringify({ ok: res.failedNow === 0, stage: 'extract', manifestPath: absPath, ...res, summary: summarizeManifest(manifest) }, null, 2));
    } else if (cmd === 'pack-super') {
      const { absPath, manifest } = loadManifest(args.manifest);
      const res = runPackSuperStage(absPath, manifest, args);
      console.log(JSON.stringify({ ok: true, stage: 'pack-super', manifestPath: absPath, ...res, summary: summarizeManifest(manifest) }, null, 2));
    } else if (cmd === 'prepare') {
      await cmdPrepare(args);
    } else if (cmd === 'qa-unpack') {
      cmdQaUnpack(args);
    } else if (cmd === 'render') {
      const { absPath, manifest } = loadManifest(args.manifest);
      const res = runRenderStage(absPath, manifest, args);
      console.log(JSON.stringify({ ok: res.failedNow === 0, stage: 'render', manifestPath: absPath, ...res, summary: summarizeManifest(manifest) }, null, 2));
    } else if (cmd === 'status') {
      cmdStatus(args);
    } else if (cmd === 'retry-failed') {
      cmdRetryFailed(args);
    } else {
      printHelp();
      process.exit(cmd ? 1 : 0);
    }
  } catch (err) {
    console.error(JSON.stringify({ ok: false, stage: cmd || 'unknown', error: err.message || String(err) }, null, 2));
    process.exit(1);
  }
}

if (isMainModule()) {
  main();
}
