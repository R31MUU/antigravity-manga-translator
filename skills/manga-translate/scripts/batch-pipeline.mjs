#!/usr/bin/env node
/**
 * batch-pipeline.mjs — 大规模（百篇级/全集级）漫画翻译工程化批处理流水线
 *
 * 核心设计：
 * 1. 冷热解耦：下载、GPU 分桶 OCR/渲染、QA 质检与归档全部纯本地执行（0 Token），
 *    协调进程仅在待翻、返修、阻塞或完成时向调用方提供摘要。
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
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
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
  inspectWorkProject,
  formatProjectIntegrityError,
  listWorkImages,
  loadBaseMtuConfig,
  loadLocalConfig,
  naturalCompare,
  packBatchSource,
  parseArgs,
  readBatchSource,
  readProjectPage,
  runMtuLocal,
  toBool,
} from './mtu-bridge.mjs';

import {
  DEFAULT_DOWNLOAD_ROOT,
  buildWorkPaths,
  curlDownloadFile,
  curlGetJson,
  downloadArtworkPages,
  fetchSeriesArtworkIds,
  parsePixivTarget,
  pickUserArtworkIds,
  resolveProxy,
  sanitizeName,
  sleep,
} from './pixiv-fetch.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const MAX_INLINE_BATCH_CHARS = 24000;
export const DEFAULT_MAX_INLINE_BATCH_BYTES = 9000;
export const BATCH_OUTPUT_FORMAT_HINT = '{"works":{"<w>":[["译文"]]}}';
const WAIT_POLICY = {
  catalog: { graceMs: 300000, pageMs: 0 },
  dispatch: { graceMs: 60000, pageMs: 0 },
  fetch: { graceMs: 120000, pageMs: 5000 },
  extract: { graceMs: 90000, pageMs: 10000 },
  render: { graceMs: 90000, pageMs: 12000 },
};

export function getOuterWaitMs(progress, now = Date.now()) {
  const policy = Object.hasOwn(WAIT_POLICY, progress.stage) ? WAIT_POLICY[progress.stage] : WAIT_POLICY.catalog;
  const samples = (progress.pageTimesMs || []).filter((ms) => ms > 0).slice(-5).sort((a, b) => a - b);
  const pageMs = samples.length ? samples[Math.floor(samples.length / 2)] : policy.pageMs;
  const remainingPages = Math.max(0, progress.remainingPages || 0);
  const budgetMs = Math.ceil(policy.graceMs + remainingPages * pageMs * 1.5);
  return Math.max(budgetMs, (progress.resumeAt || 0) - now);
}

export const DEFAULT_MAX_PAGES_PER_BUCKET = 60;
export const DEFAULT_MAX_CHARS_PER_BATCH = 12000;
export const DEFAULT_MAX_REGIONS_PER_BATCH = 450;
export const DEFAULT_MAX_BYTES_PER_BATCH = 14500;
export const DEFAULT_CIRCUIT_BREAKER_LIMIT = 3;

const KANA_RE = /[\u3040-\u309F\u30A0-\u30FF]/g;
const STRIP_PUNCT_RE = /[\s\p{P}\p{S}・ー〜～…！？。、「」『』（）()【】\[\]]+/gu;

// ---------------------------------------------------------------------------
// 通用文件与原子持久化工具
// ---------------------------------------------------------------------------

export function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = filePath + '.tmp.' + randomUUID();
  fs.writeFileSync(tmpPath, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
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

export const listImageFiles = listWorkImages;

function normalizePageStem(fileName) {
  const stem = path.parse(String(fileName || '')).name;
  return process.platform === 'win32' ? stem.toLowerCase() : stem;
}

/**
 * 逐页核对渲染成品目录是否覆盖每一张预期原图（按基名匹配，兼容 .jpg/.webp -> .png 格式转换）
 */
export function inspectRenderedOutput(workDir, outputDir) {
  const rawImages = workDir ? listWorkImages(workDir) : [];
  const outImages = outputDir ? listWorkImages(outputDir) : [];
  const outStems = new Set(outImages.map(normalizePageStem));
  const missingPages = rawImages.filter((img) => !outStems.has(normalizePageStem(img)));
  const matchedPageCount = rawImages.length - missingPages.length;
  return {
    rawImages,
    outImages,
    rawPageCount: rawImages.length,
    outputImageCount: outImages.length,
    matchedPageCount,
    missingPages,
    complete: rawImages.length > 0 && missingPages.length === 0,
  };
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

function makeLocalHashId(folder) {
  const name = String(folder || '');
  const normalized = process.platform === 'win32'
    ? name.normalize('NFC').toLowerCase()
    : name.normalize('NFC');
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 12);
  return `local_${hash}`;
}

function readLocalPixivMetaId(workDir) {
  if (!workDir) return null;
  const metaPath = path.join(workDir, 'pixiv_meta.json');
  if (!fs.existsSync(metaPath)) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (meta?.id !== undefined && meta?.id !== null && String(meta.id).trim()) {
      return String(meta.id).trim();
    }
  } catch {}
  return null;
}

export function makeLocalWorkId(folder, { collidedIds = null, workDir = null } = {}) {
  const name = String(folder || '');
  const metaId = readLocalPixivMetaId(workDir);
  if (metaId && !collidedIds?.has(metaId)) {
    const m = name.match(/_(\d+)$/);
    const title = m && m[1] === metaId ? name.slice(0, -m[0].length) : name;
    return { id: metaId, title };
  }
  const m = name.match(/_(\d+)$/);
  if (m && !collidedIds?.has(m[1])) {
    return { id: m[1], title: name.slice(0, -m[0].length) };
  }
  return { id: makeLocalHashId(name), title: name };
}

export function collectCollidedLocalIds(rawRoot, folders) {
  const counts = new Map();
  for (const folder of folders || []) {
    const workDir = rawRoot ? path.join(rawRoot, folder) : null;
    const metaId = readLocalPixivMetaId(workDir);
    let candidate = metaId;
    if (!candidate) {
      const m = String(folder || '').match(/_(\d+)$/);
      if (m) candidate = m[1];
    }
    if (candidate) {
      counts.set(candidate, (counts.get(candidate) || 0) + 1);
    }
  }
  const collided = new Set();
  for (const [id, count] of counts.entries()) {
    if (count > 1) collided.add(id);
  }
  return collided;
}

/**
 * 探测单篇作品在本地磁盘上的真实进度（幂等接管已有原图/OCR/熟肉）
 */
export function detectLocalWorkState({ id, title, workDir, outputDir, rawRoot, translatedRoot, requireMeta = false, expectedPageCount = 0 }) {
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

  const rendered = inspectRenderedOutput(resolvedWorkDir, resolvedOutputDir);
  const rawImages = rendered.rawImages;
  const project = resolvedWorkDir
    ? inspectWorkProject(resolvedWorkDir)
    : {
        rawPageCount: 0,
        jsonCount: 0,
        validPageCount: 0,
        regionCount: 0,
        missingPages: [],
        invalidPages: [],
        complete: false,
      };

  let resolvedTitle = title || '';
  let metaPageCount = null;
  let metaPartial = false;
  let expectedFiles;
  if (resolvedWorkDir) {
    const metaPath = path.join(resolvedWorkDir, 'pixiv_meta.json');
    if (fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        if (!resolvedTitle && meta?.title) resolvedTitle = String(meta.title);
        const total = Math.max(Number(meta?.totalPageCount) || 0, Number(meta?.pageCount) || 0);
        if (total > 0) metaPageCount = total;
        if (meta?.partial === true) metaPartial = true;
        if (Array.isArray(meta?.pageFiles)) expectedFiles = meta.pageFiles;
      } catch {}
    }
  }

  const requiredPageCount = Math.max(metaPageCount || 0, Number(expectedPageCount) || 0);
  // pixiv_meta.json 在所有页下载完成后才写入，是可靠的下载完整性标记；
  // 若元数据标记 partial=true（如曾用 --max-pages 限页下载）或页数不足总页数，均视为不完整并重新进入 fetch 补齐。
  const rawComplete =
    rawImages.length > 0 &&
    !metaPartial &&
    (!requireMeta || requiredPageCount > 0) &&
    rawImages.length >= requiredPageCount &&
    (!expectedFiles || expectedFiles.every((name) => rawImages.includes(name)));

  let status = 'planned';
  if (rawComplete && rendered.complete) {
    status = 'rendered';
  } else if (rawComplete && project.complete) {
    status = 'extracted';
  } else if (rawComplete) {
    status = 'fetched';
  }

  return {
    title: resolvedTitle,
    workFolder: resolvedWorkFolder,
    workDir: resolvedWorkDir,
    outputDir: resolvedOutputDir,
    expectedPageCount: requiredPageCount,
    rawPageCount: rawImages.length,
    renderedPageCount: rendered.matchedPageCount,
    outputImageCount: rendered.outputImageCount,
    missingOutputPages: rendered.missingPages,
    jsonCount: project.jsonCount,
    validProjectPageCount: project.validPageCount,
    projectComplete: project.complete,
    regionCount: project.complete ? project.regionCount : 0,
    missingProjectPages: project.missingPages,
    invalidProjectPages: project.invalidPages,
    rawComplete,
    renderedComplete: rendered.complete,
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
 * 将多篇已提取的作品源数据按字符、气泡数与序列化 UTF-8 字节预算合并为紧凑超级批次
 * @param {Array<{ id: string, title: string, pages: Array<{ page: string, items: Array<{ id: number, dir: string, src: string }> }> }>} workSources
 */
export function buildSuperBatches(
  workSources,
  {
    maxChars = DEFAULT_MAX_CHARS_PER_BATCH,
    maxRegions = DEFAULT_MAX_REGIONS_PER_BATCH,
    maxBytes = DEFAULT_MAX_BYTES_PER_BATCH,
    startIndex = 1,
    glossaryTerms = {},
  } = {}
) {
  const charLimit = Math.max(500, Number(maxChars) || DEFAULT_MAX_CHARS_PER_BATCH);
  const regionLimit = Math.max(10, Number(maxRegions) || DEFAULT_MAX_REGIONS_PER_BATCH);
  const rawMaxBytes = Number(maxBytes);
  const byteLimit = (maxBytes === 0 || maxBytes === Infinity || rawMaxBytes === 0)
    ? Infinity
    : Math.max(1024, Number.isFinite(rawMaxBytes) && rawMaxBytes > 0 ? rawMaxBytes : DEFAULT_MAX_BYTES_PER_BATCH);

  const batches = [];
  const zeroRegionWorkIds = [];

  let curWorks = [];
  let curChars = 0;
  let curRegions = 0;

  const flush = () => {
    if (curWorks.length === 0) return;
    const seq = startIndex + batches.length;
    const batchId = `super_batch_${String(seq).padStart(3, '0')}`;
    const payload = {
      batchId,
      glossary: glossaryTerms,
      works: curWorks,
    };
    const bytes = Buffer.byteLength(serializeSuperBatchCompact(payload), 'utf8');
    batches.push({
      batchId,
      workIds: curWorks.map((x) => x.w),
      chars: curChars,
      regions: curRegions,
      bytes,
      payload,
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

    const workEntry = {
      w: String(ws.id),
      title: ws.title || String(ws.id),
      pages: compactPages,
    };

    // 严禁把同一话拆跨两个批次；超字符/气泡/UTF-8 字节预算则先封口当前批
    let exceedsBytes = false;
    if (curWorks.length > 0 && Number.isFinite(byteLimit)) {
      const seq = startIndex + batches.length;
      const previewPayload = {
        batchId: `super_batch_${String(seq).padStart(3, '0')}`,
        glossary: glossaryTerms,
        works: [...curWorks, workEntry],
      };
      exceedsBytes = Buffer.byteLength(serializeSuperBatchCompact(previewPayload), 'utf8') > byteLimit;
    }
    if (curWorks.length > 0 && (curChars + workChars > charLimit || curRegions + workRegions > regionLimit || exceedsBytes)) {
      flush();
    }

    curWorks.push(workEntry);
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

function normalizeTranslatedPageRegions(wid, pageName, rawRegions, errors) {
  if (!Array.isArray(rawRegions) || rawRegions.length === 0) return rawRegions;
  const first = rawRegions[0];
  if (!Array.isArray(first) && (first === null || typeof first !== 'object')) {
    return rawRegions;
  }
  const pageMap = {};
  for (let i = 0; i < rawRegions.length; i++) {
    const item = rawRegions[i];
    let key;
    let val;
    if (Array.isArray(item)) {
      if (item.length === 2) {
        key = item[0];
        val = item[1];
      } else if (item.length >= 3) {
        key = item[0];
        val = item[2];
      } else {
        errors.push({
          code: 'INVALID_REGION_ENTRY',
          workId: wid,
          page: pageName,
          index: i,
          message: `作品 ${wid} 页 ${pageName} 第 ${i} 项气泡元组格式无效`,
        });
        continue;
      }
    } else if (item && typeof item === 'object') {
      key = item.id ?? item.regionId ?? item.i;
      val = item.dst ?? item.translation ?? item.text ?? item.t;
    } else {
      errors.push({
        code: 'INVALID_REGION_ENTRY',
        workId: wid,
        page: pageName,
        index: i,
        message: `作品 ${wid} 页 ${pageName} 第 ${i} 项气泡格式无效`,
      });
      continue;
    }
    if (key === undefined || key === null || String(key).trim() === '') {
      errors.push({
        code: 'INVALID_REGION_ENTRY',
        workId: wid,
        page: pageName,
        index: i,
        message: `作品 ${wid} 页 ${pageName} 第 ${i} 项缺少气泡 ID`,
      });
      continue;
    }
    const keyStr = String(key);
    if (Object.prototype.hasOwnProperty.call(pageMap, keyStr)) {
      errors.push({
        code: 'DUPLICATE_REGION',
        workId: wid,
        page: pageName,
        id: keyStr,
        message: `作品 ${wid} 页 ${pageName} 存在重复气泡 ID ${keyStr}`,
      });
      continue;
    }
    pageMap[keyStr] = val;
  }
  return pageMap;
}

function normalizeTranslatedPagesArray(wid, rawPages, errors) {
  if (!Array.isArray(rawPages) || rawPages.length === 0) return rawPages;
  if (rawPages.every((pg) => Array.isArray(pg))) {
    return rawPages;
  }
  const pagesMap = {};
  for (let i = 0; i < rawPages.length; i++) {
    const pg = rawPages[i];
    if (!pg || typeof pg !== 'object' || Array.isArray(pg)) {
      errors.push({
        code: 'INVALID_PAGE_ENTRY',
        workId: wid,
        index: i,
        message: `作品 ${wid} 第 ${i} 页译文条目格式无效`,
      });
      continue;
    }
    const pageName = pg.p ?? pg.page ?? pg.name ?? pg.filename;
    if (typeof pageName !== 'string' || !pageName.trim()) {
      errors.push({
        code: 'INVALID_PAGE_ENTRY',
        workId: wid,
        index: i,
        message: `作品 ${wid} 第 ${i} 页缺少页名字段 p/page`,
      });
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(pagesMap, pageName)) {
      errors.push({
        code: 'DUPLICATE_PAGE',
        workId: wid,
        page: pageName,
        message: `作品 ${wid} 存在重复页 ${pageName}`,
      });
      continue;
    }
    const rawRegions = pg.t ?? pg.regions ?? pg.texts ?? pg.translations;
    pagesMap[pageName] = normalizeTranslatedPageRegions(wid, pageName, rawRegions, errors);
  }
  return pagesMap;
}

function normalizeTranslatedWorkEntry(wid, tw, errors) {
  if (!tw || typeof tw !== 'object') return tw;
  if (Array.isArray(tw)) {
    return normalizeTranslatedPagesArray(wid, tw, errors);
  }
  if (Array.isArray(tw.pages)) {
    return normalizeTranslatedPagesArray(wid, tw.pages, errors);
  }
  const out = {};
  for (const [pageName, tp] of Object.entries(tw)) {
    if (tp && typeof tp === 'object' && !Array.isArray(tp) && (Array.isArray(tp.t) || Array.isArray(tp.regions) || Array.isArray(tp.texts) || Array.isArray(tp.translations))) {
      out[pageName] = normalizeTranslatedPageRegions(wid, pageName, tp.t ?? tp.regions ?? tp.texts ?? tp.translations, errors);
    } else {
      out[pageName] = normalizeTranslatedPageRegions(wid, pageName, tp, errors);
    }
  }
  return out;
}

/**
 * 归一化译文顶层 works 结构，兼容对象映射写法与源文件同款数组写法
 */
export function normalizeTranslatedWorks(rawWorks) {
  const errors = [];
  if (!rawWorks || typeof rawWorks !== 'object') {
    return { works: null, errors };
  }
  if (Array.isArray(rawWorks)) {
    const works = {};
    for (let i = 0; i < rawWorks.length; i++) {
      const entry = rawWorks[i];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        errors.push({
          code: 'INVALID_WORK_ENTRY',
          index: i,
          message: `works 数组第 ${i} 项不是有效作品对象`,
        });
        continue;
      }
      const rawId = entry.w ?? entry.id ?? entry.workId;
      if (rawId === undefined || rawId === null || String(rawId).trim() === '') {
        errors.push({
          code: 'INVALID_WORK_ENTRY',
          index: i,
          message: `works 数组第 ${i} 项缺少作品 ID 字段 w/id`,
        });
        continue;
      }
      const wid = String(rawId);
      if (Object.prototype.hasOwnProperty.call(works, wid)) {
        errors.push({
          code: 'DUPLICATE_WORK',
          workId: wid,
          message: `works 数组中存在重复作品 ${wid}`,
        });
        continue;
      }
      const rawPages = entry.pages ?? entry.p;
      works[wid] = normalizeTranslatedWorkEntry(wid, rawPages, errors);
    }
    return { works, errors };
  }
  const works = {};
  for (const [wid, tw] of Object.entries(rawWorks)) {
    works[wid] = normalizeTranslatedWorkEntry(wid, tw, errors);
  }
  return { works, errors };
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

  const normalizedWorksResult = normalizeTranslatedWorks(translatedBatch.works);
  const transWorks = normalizedWorksResult.works;
  if (!transWorks || typeof transWorks !== 'object') {
    return {
      ok: false,
      summary: { totalWorks: 0, totalRegions: 0, errorCount: 1, warningCount: 0 },
      errors: [{ code: 'MISSING_WORKS', message: '译文 JSON 缺少顶层 works 映射对象或作品数组' }],
      warnings: [],
      normalizedByWork,
    };
  }
  errors.push(...normalizedWorksResult.errors);

  const glossaryPairs = Object.entries(glossaryTerms || {}).filter(
    ([k, v]) => typeof k === 'string' && k.trim().length >= 2 && typeof v === 'string' && v.trim().length > 0
  );

  const expectedWorks = new Set((sourceBatch.works || []).map(work => String(work.w)));
  for (const workId of Object.keys(transWorks)) {
    if (!expectedWorks.has(workId)) errors.push({ code: 'EXTRA_WORK', workId });
  }
  let totalRegions = 0;

  for (const sw of sourceBatch.works || []) {
    const wid = String(sw.w);
    const tw = transWorks[wid];
    if (!tw || typeof tw !== 'object') {
      errors.push({ code: 'MISSING_WORK', workId: wid, title: sw.title, message: `缺少作品 ${wid} 的译文` });
      continue;
    }
    const workIsArray = Array.isArray(tw);

    const workPagesOut = [];
    const sourcePages = sw.pages || [];

    if (!workIsArray) {
      const pageNames = new Set(sourcePages.map(page => page.p));
      for (const page of Object.keys(tw)) {
        if (!pageNames.has(page)) errors.push({ code: 'EXTRA_PAGE', workId: wid, page });
      }
    }
    if (workIsArray && tw.length > sourcePages.length) {
      errors.push({ code: 'EXTRA_PAGE', workId: wid, expected: sourcePages.length, received: tw.length });
    }

    for (let pageIdx = 0; pageIdx < sourcePages.length; pageIdx++) {
      const sp = sourcePages[pageIdx];
      const pageName = sp.p;
      const tp = workIsArray ? tw[pageIdx] : tw[pageName];
      if (!tp || typeof tp !== 'object') {
        errors.push({ code: 'MISSING_PAGE', workId: wid, page: pageName, message: `作品 ${wid} 缺少页 ${pageName}` });
        continue;
      }
      const pageIsArray = Array.isArray(tp);

      const itemsOut = [];
      const sourceTuples = sp.t || [];

      if (!pageIsArray) {
        const ids = new Set(sourceTuples.map(tuple => String(tuple[0])));
        for (const id of Object.keys(tp)) {
          if (!ids.has(id)) errors.push({ code: 'EXTRA_REGION', workId: wid, page: pageName, id });
        }
      }
      if (pageIsArray && tp.length > sourceTuples.length) {
        errors.push({ code: 'EXTRA_REGION', workId: wid, page: pageName, expected: sourceTuples.length, received: tp.length });
      }

      for (let tupleIdx = 0; tupleIdx < sourceTuples.length; tupleIdx++) {
        const tuple = sourceTuples[tupleIdx];
        const [regionId, , rawSrc] = tuple;
        const src = String(rawSrc ?? '');
        totalRegions++;

        let hasDst = false;
        let rawDst;
        if (pageIsArray) {
          hasDst = tupleIdx < tp.length && tp[tupleIdx] !== undefined;
          rawDst = tp[tupleIdx];
        } else {
          const keyStr = String(regionId);
          if (Object.prototype.hasOwnProperty.call(tp, keyStr)) {
            hasDst = true;
            rawDst = tp[keyStr];
          } else if (Object.prototype.hasOwnProperty.call(tp, regionId)) {
            hasDst = true;
            rawDst = tp[regionId];
          }
        }
        if (!hasDst) {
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
  const pendingBatches = batchList.filter((b) => b.status !== 'applied' && b.status !== 'apply_failed');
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

export function parseRangeArg(rangeRaw) {
  if (rangeRaw === undefined || rangeRaw === null || rangeRaw === '') return null;
  const text = String(rangeRaw).trim();
  const match = text.match(/^(\d+)(?:\s*[-:~]\s*(\d+))?$/);
  if (!match) {
    throw new Error(`无效的 --range 参数: ${rangeRaw}（示例: 1-30 或 15）`);
  }
  const start = Number(match[1]);
  const end = match[2] !== undefined ? Number(match[2]) : start;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
    throw new Error(`--range 范围必须为正整数且起始不大于结束: ${rangeRaw}`);
  }
  return { startIndex: start - 1, maxWorks: end - start + 1, start, end };
}

export function parseArtworkIdsFromText(rawText, { allowShortPlain = false } = {}) {
  const text = String(rawText || '').trim();
  if (!text) return [];
  const ids = [];
  const seen = new Set();
  const pushId = (val) => {
    const id = String(val || '').trim();
    if (!/^\d+$/.test(id) || seen.has(id)) return;
    seen.add(id);
    ids.push(id);
  };

  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed?.artworks) ? parsed.artworks
          : (Array.isArray(parsed?.missing) ? parsed.missing
            : (Array.isArray(parsed?.items) ? parsed.items
              : (Array.isArray(parsed?.works) ? parsed.works : null))));
      if (list) {
        for (const item of list) {
          if (typeof item === 'string' || typeof item === 'number') {
            const target = parsePixivTarget(String(item), 'artwork');
            pushId(target?.kind === 'artwork' ? target.id : String(item));
          } else if (item && typeof item === 'object' && item.id !== undefined) {
            pushId(item.id);
          }
        }
        return ids;
      }
    } catch {
      // 非 JSON，回退逐行文本解析
    }
  }

  const structuredIds = [];
  const structuredSeen = new Set();
  const pushStructured = (val) => {
    const id = String(val || '').trim();
    if (!/^\d+$/.test(id) || structuredSeen.has(id)) return;
    structuredSeen.add(id);
    structuredIds.push(id);
  };

  const fallbackLines = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;

    // 1) 单行显式逗号/空白分隔纯 ID 或 URL（如 --artworks "150514738,150174657"）
    if (allowShortPlain) {
      const tokens = line.split(/[,\s;，]+/).filter(Boolean);
      if (tokens.length > 0 && tokens.every((tok) => {
        const t = parsePixivTarget(tok, 'artwork');
        return t && t.kind === 'artwork';
      })) {
        for (const tok of tokens) {
          pushStructured(parsePixivTarget(tok, 'artwork').id);
        }
        continue;
      }
    }

    // 2) 优先匹配 Pixiv 作品 URL
    const urlMatches = [...line.matchAll(/pixiv\.net\/(?:[a-z]{2}\/)?artworks\/(\d+)/gi)];
    if (urlMatches.length > 0) {
      for (const m of urlMatches) pushStructured(m[1]);
      continue;
    }

    // 3) 剥离行首编号（如 "001. " / "12) " / "3、"），防止把序号误判为作品 ID
    const numberedMatch = line.match(/^\d{1,5}\s*[.)、]\s*(.+)$/);
    const body = numberedMatch ? numberedMatch[1].trim() : line;
    if (!body) continue;

    // 4) 匹配 [150514738] 或 ID: 150514738 / id=150514738 或 "003. 144264423 ..."
    const bracketMatch = body.match(/^\[(\d+)\]/);
    if (bracketMatch) {
      pushStructured(bracketMatch[1]);
      continue;
    }
    const labeledMatch = body.match(/\b(?:id|artwork|illust)\s*[:=#]\s*(\d+)/i);
    if (labeledMatch) {
      pushStructured(labeledMatch[1]);
      continue;
    }
    if (numberedMatch) {
      const leadingId = body.match(/^(\d{5,})(?:$|[\s|,\t\]）)])/);
      if (leadingId) {
        pushStructured(leadingId[1]);
        continue;
      }
    }

    fallbackLines.push(body);
  }

  // 一旦存在结构化作品条目，直接返回，避免把无 # 注释的页眉/说明行（如 Pixiv UID 533769）误判为作品 ID
  if (structuredIds.length > 0) {
    return structuredIds;
  }

  // 5) 兜底：纯 ID 列表（无任何结构化标记时），排除作者主页/UID 说明行
  for (const body of fallbackLines) {
    if (/pixiv\.net\/(?:[a-z]{2}\/)?users\/\d+/i.test(body) || /\bUID\b/i.test(body)) {
      continue;
    }
    if (/^\d+$/.test(body)) {
      pushId(body);
      continue;
    }
    const standalone = body.match(/(?:^|[\s|,\t])(\d{5,})(?:$|[\s|,\t\]）)])/);
    if (standalone) {
      pushId(standalone[1]);
    }
  }
  return ids;
}


async function cmdPlan(args, claimWriter) {
  const localCfg = loadLocalConfig();
  const outRoot = path.resolve(args.out || localCfg?.pixiv?.downloadDir || DEFAULT_DOWNLOAD_ROOT);
  const orderRaw = args.order !== undefined ? String(args.order).toLowerCase() : null;
  const order = orderRaw === 'desc' ? 'desc' : 'asc';
  const range = parseRangeArg(args.range);
  const startIndex = range ? range.startIndex : Math.max(0, Number(args['start-index'] || 0));
  const maxWorks = range ? range.maxWorks : (args['max-works'] ? Math.max(1, Number(args['max-works'])) : Infinity);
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

    const collidedLocalIds = collectCollidedLocalIds(rawRoot, subDirs);
    if (order === 'desc') subDirs.reverse();
    const sliced = subDirs.slice(startIndex, startIndex + maxWorks);
    const assignedLocalIds = new Set();
    rawEntries = sliced.map((folder) => {
      const workDir = path.join(rawRoot, folder);
      const { id: candidateId, title } = makeLocalWorkId(folder, { collidedIds: collidedLocalIds, workDir });
      let id = candidateId;
      if (assignedLocalIds.has(id)) {
        const fallbackHash = createHash('sha256')
          .update(normalizePathForPrefixCheck(workDir))
          .digest('hex')
          .slice(0, 16);
        id = `local_${fallbackHash}`;
      }
      assignedLocalIds.add(id);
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
  } else if (args.artworks || args['id-file']) {
    const combinedIds = [];
    const seenIds = new Set();
    const addIds = (list) => {
      for (const id of list) {
        if (!seenIds.has(id)) {
          seenIds.add(id);
          combinedIds.push(id);
        }
      }
    };
    if (args['id-file']) {
      const idFilePath = path.resolve(String(args['id-file']));
      if (!fs.existsSync(idFilePath)) {
        throw new Error(`作品清单文件不存在: ${idFilePath}`);
      }
      addIds(parseArtworkIdsFromText(fs.readFileSync(idFilePath, 'utf8')));
    }
    if (args.artworks) {
      addIds(parseArtworkIdsFromText(String(args.artworks), { allowShortPlain: true }));
    }
    if (combinedIds.length === 0) {
      throw new Error('未能从 --artworks / --id-file 解析出任何有效 Pixiv 作品 ID');
    }

    const orderedIds = orderRaw === 'desc' ? [...combinedIds].reverse() : [...combinedIds];
    const slicedIds = orderedIds.slice(startIndex, startIndex + maxWorks);
    if (slicedIds.length === 0) {
      throw new Error(`切片范围内没有待处理作品（共 ${orderedIds.length} 件，startIndex=${startIndex}）`);
    }

    let userId = null;
    let userName = null;
    if (args['author-dir']) {
      authorDir = path.resolve(String(args['author-dir']));
      const folderMatch = path.basename(authorDir).match(/^(.+)_(\d+)$/);
      if (folderMatch) {
        userName = folderMatch[1];
        userId = folderMatch[2];
      }
    }

    if (!authorDir) {
      const netOpts = {
        proxy: resolveProxy(args.proxy, localCfg),
        phpsessid: args.phpsessid || localCfg?.pixiv?.phpsessid || null,
      };
      if (args.user) {
        const t = parsePixivTarget(args.user, 'user');
        if (!t || t.kind !== 'user') {
          throw new Error(`无法解析 Pixiv 作者 UID: ${args.user}`);
        }
        userId = String(t.id);
        const existingAuthorDir = findDirByIdSuffix(outRoot, userId);
        if (existingAuthorDir) {
          authorDir = existingAuthorDir.full;
          const m = existingAuthorDir.name.match(/^(.+)_(\d+)$/);
          userName = m ? m[1] : 'author';
        } else {
          const userBody = curlGetJson(`https://www.pixiv.net/ajax/user/${userId}`, netOpts);
          userName = userBody?.name || 'author';
        }
      } else {
        const firstDetail = curlGetJson(`https://www.pixiv.net/ajax/illust/${slicedIds[0]}`, netOpts);
        userId = String(firstDetail?.userId || 'unknown');
        userName = firstDetail?.userName || 'author';
      }
      if (!authorDir) {
        const authorFolder = `${sanitizeName(userName || 'author', 40)}_${userId || 'unknown'}`;
        authorDir = path.join(outRoot, authorFolder);
      }
    }

    rawRoot = path.join(authorDir, '原图');
    translatedRoot = path.join(authorDir, '中文翻译');
    glossaryPath = path.join(authorDir, 'glossary.json');

    rawEntries = slicedIds.map((id) => ({
      id: String(id),
      title: '',
      workFolder: null,
      workDir: null,
      outputDir: null,
      pageCount: 0,
    }));
    const listHash = createHash('sha1').update(slicedIds.join(',')).digest('hex').slice(0, 8);
    sourceMeta = {
      mode: 'artworks',
      userId: userId || undefined,
      userName: userName || undefined,
      idFile: args['id-file'] ? path.resolve(String(args['id-file'])) : undefined,
      range: range ? `${range.start}-${range.end}` : undefined,
      order: orderRaw || 'input',
      listHash,
      totalInSource: orderedIds.length,
    };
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
    throw new Error('plan 需要提供 --series <URL/ID>、--user <URL/UID>、--artworks <ID列表>、--id-file <清单文件> 或 --local-dir <目录> 之一');
  }

  const authorBatchDir = path.join(authorDir, '_batch');
  const legacyPath = path.join(authorBatchDir, 'manifest.json');
  let batchDir = authorBatchDir;
  if (sourceMeta.mode === 'series' && !args.manifest) {
    let legacySeriesId;
    if (fs.existsSync(legacyPath)) {
      try { legacySeriesId = loadManifest(legacyPath).manifest.source?.seriesId; } catch {}
    }
    const seriesDir = path.join(authorBatchDir, 'series_' + sourceMeta.seriesId);
    if (String(legacySeriesId) !== String(sourceMeta.seriesId) ||
        fs.existsSync(path.join(seriesDir, 'manifest.json'))) {
      batchDir = seriesDir;
    }
  } else if (sourceMeta.mode === 'artworks' && !args.manifest) {
    batchDir = path.join(authorBatchDir, 'artworks_' + sourceMeta.listHash);
  }
  const manifestPath = args.manifest ? path.resolve(String(args.manifest)) : path.join(batchDir, 'manifest.json');
  claimWriter(manifestPath);
  if (args.manifest && manifestPath !== legacyPath) {
    batchDir = manifestPath + '.data';
  }

  // 若已有 manifest 且未显式 --reset，保留既有 superBatches 与已完成状态
  const existingById = new Map();
  const existingByWorkDir = new Map();
  let existingSuperBatches = {};
  let existingManifest;
  if (fs.existsSync(manifestPath) && !toBool(args.reset, false)) {
    try {
      const prev = loadManifest(manifestPath).manifest;
      existingManifest = prev;
      batchDir = prev.batchDir || batchDir;
      for (const pw of prev.works || []) {
        existingById.set(String(pw.id), pw);
        if (pw.workDir) {
          existingByWorkDir.set(normalizePathForPrefixCheck(pw.workDir), pw);
        }
      }
      if (prev.superBatches && typeof prev.superBatches === 'object') {
        existingSuperBatches = prev.superBatches;
      }
    } catch {}
  }

  const now = new Date().toISOString();
  const works = rawEntries.map((entry, idx) => {
    let prev = existingById.get(String(entry.id)) || null;
    if (prev && entry.workDir && prev.workDir) {
      if (normalizePathForPrefixCheck(entry.workDir) !== normalizePathForPrefixCheck(prev.workDir)) {
        // ID 相同但指向不同磁盘目录（如旧版切片序号 ID），视为不同作品，禁止继承状态
        prev = null;
      }
    }
    if (!prev && entry.workDir) {
      // 兼容迁移旧版 local_0001 记录：仅当磁盘目录精确匹配时才继承状态
      prev = existingByWorkDir.get(normalizePathForPrefixCheck(entry.workDir)) || null;
    }

    const probed = detectLocalWorkState({
      id: entry.id,
      title: entry.title || prev?.title || '',
      workDir: entry.workDir || prev?.workDir || null,
      outputDir: entry.outputDir || prev?.outputDir || null,
      rawRoot,
      translatedRoot,
      requireMeta: sourceMeta?.mode !== 'local',
      expectedPageCount: entry.pageCount || (existingManifest?.source?.mode === sourceMeta.mode ? prev?.expectedPageCount : 0) || 0,
    });

    // 若 prev 记录的目录与探测到的真实目录不一致，同样禁止跨话继承状态
    if (prev && probed.workDir && prev.workDir &&
        normalizePathForPrefixCheck(probed.workDir) !== normalizePathForPrefixCheck(prev.workDir)) {
      prev = null;
    }

    // 状态合并：本地已渲染优先；若此前在 manifest 里是 packed/translated/qa_rejected，必须磁盘工程仍然完整才保留
    let finalStatus = probed.status;
    if (probed.rawComplete && probed.status !== 'rendered' && prev && probed.projectComplete) {
      if (prev.status === 'translated') finalStatus = 'translated';
      else if (prev.status === 'packed') finalStatus = 'packed';
      else if (prev.status === 'qa_rejected') finalStatus = 'qa_rejected';
    }

    const effectiveRegionCount = probed.projectComplete ? probed.regionCount : (prev?.regionCount || 0);
    const keepBatchRef = finalStatus === 'packed' || finalStatus === 'qa_rejected';

    return {
      id: String(entry.id),
      order: startIndex + idx + 1,
      title: probed.title || entry.title || prev?.title || '',
      workFolder: probed.workFolder || entry.workFolder || prev?.workFolder || null,
      workDir: probed.workDir || entry.workDir || prev?.workDir || null,
      outputDir: probed.outputDir || entry.outputDir || prev?.outputDir || null,
      expectedPageCount: probed.expectedPageCount,
      pageCount: probed.expectedPageCount || probed.rawPageCount,
      regionCount: effectiveRegionCount,
      status: finalStatus,
      batchId: keepBatchRef ? (prev?.batchId || null) : (finalStatus === 'translated' || finalStatus === 'rendered' ? (prev?.batchId || null) : null),
      error: finalStatus.startsWith('failed_') ? prev?.error || null : null,
      ...(prev?.fetch && { fetch: prev.fetch }),
      ...(prev?.appliedSubmission && (finalStatus === 'translated' || finalStatus === 'rendered') && { appliedSubmission: prev.appliedSubmission }),
      updatedAt: now,
    };
  });

  // 同步核对 superBatches 与当前 works 范围的一致性：
  // 缩小范围、切换成员或本地 ID 迁移后，成员不完整的未完成批次必须作废，留存作品回退为 extracted 重新打包。
  const workById = new Map(works.map((w) => [String(w.id), w]));
  const reconciledSuperBatches = {};
  for (const [bid, binfo] of Object.entries(existingSuperBatches || {})) {
    if (!binfo || typeof binfo !== 'object') continue;
    const memberIds = Array.isArray(binfo.workIds) ? binfo.workIds.map(String) : [];

    if (binfo.status === 'applied') {
      if (memberIds.some((wid) => workById.has(wid))) {
        reconciledSuperBatches[bid] = binfo;
      }
      continue;
    }

    let valid = memberIds.length > 0 && binfo.status !== 'apply_failed';
    if (valid) {
      valid = memberIds.every((wid) => {
        const w = workById.get(wid);
        return Boolean(w && (w.status === 'packed' || w.status === 'qa_rejected') && w.batchId === bid);
      });
    }
    if (valid) {
      try {
        if (!binfo.sourcePath || !fs.existsSync(binfo.sourcePath)) {
          valid = false;
        } else {
          const srcDoc = JSON.parse(fs.readFileSync(binfo.sourcePath, 'utf8'));
          const srcIds = Array.isArray(srcDoc?.works) ? srcDoc.works.map((x) => String(x.w)) : [];
          valid =
            srcIds.length === memberIds.length &&
            memberIds.every((wid) => srcIds.includes(wid));
        }
      } catch {
        valid = false;
      }
    }

    if (valid) {
      reconciledSuperBatches[bid] = binfo;
    } else {
      for (const wid of memberIds) {
        const w = workById.get(wid);
        if (w && w.batchId === bid && (w.status === 'packed' || w.status === 'qa_rejected')) {
          w.status = 'extracted';
          w.batchId = null;
          w.error = null;
          w.updatedAt = now;
        }
      }
    }
  }

  for (const w of works) {
    if (w.status === 'packed' || w.status === 'qa_rejected') {
      const binfo = w.batchId ? reconciledSuperBatches[w.batchId] : null;
      if (!binfo || binfo.status === 'applied' || !(binfo.workIds || []).map(String).includes(String(w.id))) {
        w.status = 'extracted';
        w.batchId = null;
        w.error = null;
        w.updatedAt = now;
      }
    }
  }

  const manifest = {
    version: 1,
    createdAt: existingManifest?.createdAt || now,
    ...(existingManifest?.coordinator && {
      coordinator: {
        fetchPausedUntil: existingManifest.coordinator.fetchPausedUntil,
        fetchedSinceCooldown: existingManifest.coordinator.fetchedSinceCooldown,
      },
    }),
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
      maxBytesPerBatch: args['max-bytes'] !== undefined ? Number(args['max-bytes']) : DEFAULT_MAX_BYTES_PER_BATCH,
      targetLang: String(args['target-lang'] || localCfg.targetLang || 'CHS').toUpperCase(),
    },
    works,
    superBatches: reconciledSuperBatches,
  };
  saveManifest(manifestPath, manifest);

  return {
    ok: true,
    stage: 'plan',
    manifestPath,
    authorDir,
    source: sourceMeta,
    summary: summarizeManifest(manifest),
  };
}

// ---------------------------------------------------------------------------
// 阶段 2：fetch — 防风控批量采集（随机抖动 + 指数退避 + 熔断）
// ---------------------------------------------------------------------------

function beginWaitStage(manifestPath, manifest, stage, remainingPages, detail = {}) {
  if (manifest.coordinator?.state !== 'running' || manifest.coordinator.pid !== process.pid) return;
  const progress = { stage, startedAt: Date.now(), remainingPages, ...detail };
  manifest.coordinator.progress = progress;
  saveManifest(manifestPath, manifest);
  return progress;
}

function beginGpuWait(manifestPath, manifest, stage, works, outputDir) {
  if (manifest.coordinator?.pid !== process.pid) return;
  const pages = works.flatMap((work) => listImageFiles(work.workDir).map((image) => [
    work.id, image,
  ]));
  beginWaitStage(manifestPath, manifest, stage, pages.length, { pages, outputDir });
}

function observeWaitProgress(manifest) {
  const state = manifest.coordinator || {};
  let progress = state.progress;
  if (!progress) {
    const works = Array.isArray(manifest.works) ? manifest.works : [];
    const pendingFetch = works.filter((work) => ['planned', 'failed_fetch'].includes(work.status));
    const pendingExtract = works.filter((work) => ['fetched', 'failed_extract'].includes(work.status));
    const pendingRender = works.filter((work) => ['translated', 'failed_render'].includes(work.status));
    if (pendingFetch.length > 0) {
      const remainingPages = pendingFetch.reduce((sum, work) => sum + (work.pageCount || 1), 0);
      progress = { stage: 'fetch', remainingPages };
    } else if (pendingExtract.length > 0) {
      const remainingPages = pendingExtract.reduce((sum, work) => sum + (work.pageCount || 1), 0);
      progress = { stage: 'extract', remainingPages };
    } else if (pendingRender.length > 0) {
      const remainingPages = pendingRender.reduce((sum, work) => sum + (work.pageCount || 1), 0);
      progress = { stage: 'render', remainingPages };
    } else {
      progress = { stage: 'dispatch' };
    }
  }
  if (progress.stage === 'fetch' && state.fetchPausedUntil > (progress.resumeAt || 0)) {
    return { ...progress, resumeAt: state.fetchPausedUntil };
  }
  if (!progress.pages?.length) return progress;

  const works = new Map(manifest.works.map((work) => [work.id, work]));
  const outputs = new Map();
  const completed = [];
  for (const [workId, page] of progress.pages) {
    const work = works.get(workId);
    if (!outputs.has(workId)) {
      const dir = progress.outputDir && path.join(progress.outputDir, path.basename(work.workDir));
      const files = dir
        ? listImageFiles(dir).map((file) => [path.parse(file).name, path.join(dir, file)])
        : collectProjectJsonFiles(work.workDir).map((file) => [path.basename(file, '_translations.json'), file]);
      outputs.set(workId, new Map(files));
    }
    const file = outputs.get(workId).get(path.parse(page).name);
    const stat = file && fs.statSync(file, { throwIfNoEntry: false });
    let complete = stat?.size > 0 && stat.mtimeMs >= progress.startedAt;
    if (complete && progress.stage === 'extract') {
      // MTU writes JSON directly. A partially written document does not count as a completed page.
      try {
        JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        complete = false;
      }
    }
    if (complete) completed.push(stat.mtimeMs);
  }

  completed.sort((a, b) => a - b);
  const recent = completed.slice(-6);
  return {
    ...progress,
    remainingPages: progress.pages.length - completed.length,
    pageTimesMs: recent.slice(1).map((time, index) => time - recent[index]),
  };
}

function randomJitter(minMs, maxMs) {
  return minMs + Math.floor(Math.random() * Math.max(1, maxMs - minMs));
}

function isRetryableFetchError(httpCode) {
  return httpCode === 0 || httpCode === 429 || (httpCode >= 500 && httpCode < 600);
}

async function callWithBackoff(fn, { maxRetries = 3, label = 'request' } = {}) {
  const backoffs = [10000, 30000, 90000];
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      if (!isRetryableFetchError(err.httpCode) || attempt === maxRetries) {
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

async function runFetchStage(manifestPath, manifest, args = {}, selectedWorks = null) {
  const localCfg = loadLocalConfig();
  const netOpts = {
    proxy: resolveProxy(args.proxy, localCfg),
    phpsessid: args.phpsessid || localCfg?.pixiv?.phpsessid || null,
  };
  const baseDelayMs = Math.max(300, Number(args['delay-ms'] || 550));
  const retryFailed = toBool(args['retry-failed'], false);
  const cooldownEvery = Math.max(5, Number(args['cooldown-every'] || 30));
  const cooldownMs = Math.max(0, Number(args['cooldown-ms'] || 15000));

  const coordinated = selectedWorks !== null;
  const targets = selectedWorks ?? manifest.works.filter(
    (w) => w.status === 'planned' || (retryFailed && w.status === 'failed_fetch')
  );
  const retryOptions = coordinated ? { maxRetries: 0 } : {};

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
      expectedPageCount: w.expectedPageCount || 0,
    });
    if (probed.status !== 'planned') {
      w.title = probed.title || w.title;
      w.workFolder = probed.workFolder || w.workFolder;
      w.workDir = probed.workDir || w.workDir;
      w.outputDir = probed.outputDir || w.outputDir;
      w.expectedPageCount = probed.expectedPageCount;
      w.pageCount = probed.rawPageCount || w.pageCount;
      w.status = probed.status;
      w.error = null;
      delete w.fetch;
      w.updatedAt = new Date().toISOString();
      skippedNow++;
      saveManifest(manifestPath, manifest);
      continue;
    }

    const laterPages = coordinated ? targets.slice(i + 1).reduce((total, work) =>
      total + (work.fetch?.missingPages?.length ?? (work.pageCount || 1)), 0) : 0;
    const progress = coordinated && beginWaitStage(manifestPath, manifest, 'fetch',
      laterPages + (w.fetch?.missingPages?.length ?? (w.pageCount || 1)),
      { workId: w.id, title: w.title, pageTimesMs: manifest.coordinator.progress?.pageTimesMs || [] });

    if (i > 0 || coordinated) {
      if (!coordinated && fetchedNow > 0 && fetchedNow % cooldownEvery === 0 && cooldownMs > 0) {
        process.stderr.write(`[batch-pipeline] fetched ${fetchedNow} works, cooling down ${Math.round(cooldownMs / 1000)}s...\n`);
        await sleep(cooldownMs);
      } else {
        await sleep(randomJitter(baseDelayMs, Math.round(baseDelayMs * 1.6)));
      }
    }

    process.stderr.write(`[batch-pipeline] fetch (${i + 1}/${targets.length}) artwork ${w.id}...\n`);

    try {
      const detail = await callWithBackoff(
        () => curlGetJson(`https://www.pixiv.net/ajax/illust/${w.id}`, netOpts),
        { ...retryOptions, label: `illust/${w.id}` }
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

      await sleep(randomJitter(120, 260));
      const pages = await callWithBackoff(
        () => curlGetJson(`https://www.pixiv.net/ajax/illust/${w.id}/pages`, netOpts),
        { ...retryOptions, label: `illust/${w.id}/pages` }
      );

      if (!Array.isArray(pages) || pages.length === 0) {
        throw new Error('未获取到图片页列表（可能需要配置 PHPSESSID）');
      }

      const outRoot = path.dirname(manifest.authorDir);
      const paths = buildWorkPaths(outRoot, detail);
      const workDir = probed.workDir || paths.workDir;
      await downloadArtworkPages({
        detail,
        pages,
        workDir,
        netOpts,
        skipExisting: true,
        onPlan: ({ pageCount, missing }) => {
          w.title = detail.title || w.title;
          w.workFolder = path.basename(workDir);
          w.workDir = workDir;
          w.outputDir = probed.outputDir || path.join(manifest.translatedRoot, w.workFolder + '-translated');
          w.expectedPageCount = pageCount;
          w.pageCount = pageCount;
          w.fetch = { ...w.fetch, missingPages: missing.map(({ page }) => page) };
          if (progress) {
            progress.title = w.title;
            progress.remainingPages = laterPages + missing.length;
            progress.page = missing[0]?.page;
          }
          saveManifest(manifestPath, manifest);
        },
        delayBeforePage: async ({ page }) => {
          if (page > 1) {
            await sleep(randomJitter(120, 260));
          }
        },
        downloadFile: (imgUrl, destPath, { page }) =>
          callWithBackoff(
            () =>
              curlDownloadFile(imgUrl, destPath, {
                ...netOpts,
                referer: `https://www.pixiv.net/artworks/${w.id}`,
              }),
            { ...retryOptions, label: `page ${w.id}#${page}` }
          ),
        onPageSaved: ({ page }) => {
          w.fetch.missingPages = w.fetch.missingPages.filter((missingPage) => missingPage !== page);
          if (progress) {
            const now = Date.now();
            const elapsed = now - (progress.lastProgressAt || progress.startedAt);
            progress.pageTimesMs = [...progress.pageTimesMs.slice(-4), elapsed];
            progress.lastProgressAt = now;
            progress.remainingPages = laterPages + w.fetch.missingPages.length;
            progress.page = w.fetch.missingPages[0];
            saveManifest(manifestPath, manifest);
          }
        },
      });

      delete w.fetch;
      w.status = 'fetched';
      w.error = null;
      w.updatedAt = new Date().toISOString();
      fetchedNow++;
      consecutiveRateLimits = 0;
      const state = manifest.coordinator;
      if (coordinated) {
        state.fetchedSinceCooldown++;
        if (state.fetchedSinceCooldown >= cooldownEvery) {
          state.fetchedSinceCooldown = 0;
          const hasMoreToFetch = manifest.works.some(
            (other) => other.status === 'planned' || (other.status === 'failed_fetch' && other.fetch?.retryAt)
          );
          if (hasMoreToFetch && cooldownMs > 0) {
            state.fetchPausedUntil = Date.now() + cooldownMs;
          }
        }
      }
      saveManifest(manifestPath, manifest);
      if (coordinated && state.fetchPausedUntil > Date.now()) break;
    } catch (err) {
      w.status = 'failed_fetch';
      w.error = String(err.message || err).slice(0, 300);
      if (coordinated) {
        const delays = [10000, 30000, 90000];
        const attempts = (w.fetch?.attempts || 0) + 1;
        const delay = delays[attempts - 1];
        const now = Date.now();
        w.fetch = {
          ...w.fetch,
          attempts,
          retryAt: delay && isRetryableFetchError(err.httpCode)
            ? now + (err.httpCode === 429 ? Math.max(120000, delay) : delay)
            : null,
        };
        if (err.httpCode === 429) manifest.coordinator.fetchPausedUntil = now + 120000;
      }
      w.updatedAt = new Date().toISOString();
      failedNow++;
      saveManifest(manifestPath, manifest);

      if (err.httpCode === 429) {
        if (coordinated) {
          circuitBroken = true;
          break;
        }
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

function finalizeExtractedWork(w, packed = packBatchSource(w.workDir)) {
  if (!packed.complete) {
    w.status = 'failed_extract';
    w.error = formatProjectIntegrityError(packed);
    w.updatedAt = new Date().toISOString();
    return { ...packed, ok: false, error: w.error };
  }
  w.pageCount = packed.pageCount;
  w.regionCount = packed.regionCount;
  w.error = null;
  w.updatedAt = new Date().toISOString();
  // 仅当全部预期原图页的工程 JSON 均有效且确实 0 气泡时，才进入 translated 直拷原图通道
  if (packed.regionCount === 0) {
    const emptyTransPath = path.join(w.workDir, WORK_DIR_NAME, 'agy_batch_translated.json');
    writeJsonAtomic(emptyTransPath, { pages: [] });
    w.translatedRegionCount = 0;
    w.status = 'translated';
  } else {
    w.status = 'extracted';
  }
  return { ...packed, ok: true };
}

function runExtractStage(manifestPath, manifest, args = {}) {
  const retryFailed = toBool(args['retry-failed'], false);
  let targets = manifest.works.filter(
    (w) => w.workDir && fs.existsSync(w.workDir) && (w.status === 'fetched' || (retryFailed && w.status === 'failed_extract'))
  );
  const candidates = targets.length;
  let extractedNow = 0;
  let zeroRegionNow = 0;
  if (args.reuseProject) {
    targets = targets.filter((w) => {
      const packed = packBatchSource(w.workDir);
      if (!packed.complete) return true;
      finalizeExtractedWork(w, packed);
      if (packed.regionCount === 0) zeroRegionNow++;
      else extractedNow++;
      saveManifest(manifestPath, manifest);
      return false;
    });
  }
  if (targets.length === 0) {
    return { candidates, bucketsRun: 0, extractedNow, zeroRegionNow, failedNow: 0 };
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

  let failedNow = 0;

  for (let bi = 0; bi < buckets.length; bi++) {
    const bucket = buckets[bi];
    const logTag = args.logTag ? args.logTag + '_' : '';
    const logPath = path.join(logsDir, 'extract_' + logTag + bucket.bucketId + '.log');
    const tempOut = createExtractTempOutputDir();
    process.stderr.write(
      `[batch-pipeline] GPU extract ${bucket.bucketId} (${bi + 1}/${buckets.length}): ${bucket.works.length} works, ${bucket.totalPages} pages (${engine.detector}+${engine.ocr})...\n`
    );

    let cliRun;
    try {
      beginGpuWait(manifestPath, manifest, 'extract', bucket.works);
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
          if (!packed.ok) failedNow++;
          else if (packed.regionCount === 0) zeroRegionNow++;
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
        const singleLog = path.join(logsDir, 'extract_' + logTag + 'single_' + w.id + '.log');
        const singleTempOut = createExtractTempOutputDir();
        let singleRun;
        try {
          beginGpuWait(manifestPath, manifest, 'extract', [w]);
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
          if (!packed.ok) failedNow++;
          else if (packed.regionCount === 0) zeroRegionNow++;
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
    candidates,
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

function runPackSuperStage(manifestPath, manifest, args = {}, { holdTail = false } = {}) {
  const repack = toBool(args.repack, false);
  const maxChars = Number(args['max-chars'] || manifest.settings?.maxCharsPerBatch || DEFAULT_MAX_CHARS_PER_BATCH);
  const maxRegions = Number(args['max-regions'] || manifest.settings?.maxRegionsPerBatch || DEFAULT_MAX_REGIONS_PER_BATCH);
  const maxBytes = args['max-bytes'] !== undefined
    ? Number(args['max-bytes'])
    : (manifest.settings?.maxBytesPerBatch ?? DEFAULT_MAX_BYTES_PER_BATCH);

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
  const regionCountByWorkId = new Map();
  let failedCount = 0;
  for (const w of candidates) {
    const { project, pages } = readBatchSource(w.workDir);
    if (!project.complete) {
      w.status = 'failed_extract';
      w.batchId = null;
      w.error = formatProjectIntegrityError(project);
      w.updatedAt = new Date().toISOString();
      failedCount++;
      continue;
    }

    w.pageCount = project.rawPageCount || w.pageCount;
    w.regionCount = project.regionCount;
    regionCountByWorkId.set(String(w.id), project.regionCount);

    workSources.push({
      id: w.id,
      title: w.title || w.workFolder || w.id,
      pages,
    });
  }

  const superDir = path.join(manifest.batchDir, 'super_batches');
  const existingBatchNums = Object.keys(manifest.superBatches || {})
    .map((k) => {
      const m = k.match(/(\d+)$/);
      return m ? Number(m[1]) : 0;
    })
    .filter((n) => n > 0);
  if (fs.existsSync(superDir)) {
    try {
      for (const name of fs.readdirSync(superDir)) {
        const m = name.match(/^super_batch_(\d+)\.json$/);
        if (m) existingBatchNums.push(Number(m[1]));
      }
    } catch {}
  }
  const startIndex = existingBatchNums.length > 0 ? Math.max(...existingBatchNums) + 1 : 1;

  const glossaryObj = readGlossaryObject(manifest.glossaryPath);
  const { batches, zeroRegionWorkIds } = buildSuperBatches(workSources, {
    maxChars,
    maxRegions,
    maxBytes,
    startIndex,
    glossaryTerms: glossaryObj.terms,
  });

  // 0 气泡作品（已通过工程完整性检验）直接进入 translated
  for (const zwid of zeroRegionWorkIds) {
    const w = manifest.works.find((x) => x.id === zwid);
    if (w) {
      w.regionCount = 0;
      w.status = 'translated';
      w.error = null;
      w.updatedAt = new Date().toISOString();
      writeJsonAtomic(path.join(w.workDir, WORK_DIR_NAME, 'agy_batch_translated.json'), { pages: [] });
    }
  }

  fs.mkdirSync(superDir, { recursive: true });
  manifest.superBatches = manifest.superBatches || {};

  const createdSummary = [];
  const now = new Date().toISOString();

  const readyBatches = holdTail ? batches.slice(0, -1) : batches;
  for (const b of readyBatches) {
    const sourcePath = path.join(superDir, `${b.batchId}.json`);
    const translatedPath = path.join(superDir, `${b.batchId}_translated.json`);
    const qaPath = path.join(superDir, `${b.batchId}_qa.json`);
    writeSuperBatchAtomic(sourcePath, b.payload);

    manifest.superBatches[b.batchId] = {
      batchId: b.batchId,
      workIds: b.workIds,
      chars: b.chars,
      regions: b.regions,
      bytes: b.bytes,
      sourcePath,
      translatedPath,
      qaPath,
      status: 'pending',
      createdAt: now,
      inboxKey: randomUUID(),
    };

    for (const wid of b.workIds) {
      const w = manifest.works.find((x) => x.id === wid);
      if (w) {
        w.status = 'packed';
        w.batchId = b.batchId;
        if (regionCountByWorkId.has(String(wid))) {
          w.regionCount = regionCountByWorkId.get(String(wid));
        }
        w.updatedAt = now;
      }
    }

    createdSummary.push({
      batchId: b.batchId,
      worksCount: b.workIds.length,
      chars: b.chars,
      regions: b.regions,
      bytes: b.bytes,
      sourcePath,
      translatedPath,
    });
  }

  if (repack || createdSummary.length || zeroRegionWorkIds.length || failedCount > 0) saveManifest(manifestPath, manifest);

  return {
    candidates: candidates.length,
    createdBatches: createdSummary,
    zeroRegionCount: zeroRegionWorkIds.length,
    failedCount,
  };
}

// ---------------------------------------------------------------------------
// 阶段 5：qa-unpack — 自动质检门禁 + 滚动合并术语表 + 拆分回填工程 JSON
// ---------------------------------------------------------------------------

function runQaUnpack(manifestPath, manifest, args) {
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
    if (args.submissionId) {
      binfo.rejectedSubmissions = [...(binfo.rejectedSubmissions || []), args.submissionId];
    }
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
    return {
      ok: false,
      stage: 'qa-unpack',
      batchId,
      qaPath: binfo.qaPath,
      summary: qa.summary,
      errors: qa.errors.slice(0, 30),
      warningsCount: qa.warnings.length,
    };
  }

  // 合并新术语到作者级 glossary.json
  const glossaryMerge = mergeGlossaryTerms(manifest.glossaryPath, translatedBatch.newTerms || {});

  // 拆分回填每一话工程 JSON
  const localCfg = loadLocalConfig();
  const targetLang = String(args['target-lang'] || manifest.settings?.targetLang || localCfg.targetLang || 'CHS').toUpperCase();
  const fontFamily = args['font-family'] ?? localCfg.render?.fontFamily ?? null;

  const expectedRegionsByWork = new Map();
  for (const sw of sourceBatch.works || []) {
    let count = 0;
    for (const pg of sw.pages || []) {
      count += Array.isArray(pg.t) ? pg.t.length : 0;
    }
    expectedRegionsByWork.set(String(sw.w), count);
  }

  const appliedWorks = [];
  const applyFailures = [];
  for (const wid of binfo.workIds || []) {
    const w = manifest.works.find((x) => String(x.id) === String(wid));
    const workTransObj = qa.normalizedByWork.get(String(wid));
    if (!w || !workTransObj) {
      applyFailures.push({
        workId: String(wid),
        expectedRegions: expectedRegionsByWork.get(String(wid)) ?? 0,
        updatedRegions: 0,
        reason: !w ? 'manifest 中缺少对应作品' : 'QA 结果缺少该作品译文',
      });
      continue;
    }
    if (args.submissionId && (w.status === 'rendered' || w.appliedSubmission === args.submissionId)) continue;

    const expectedRegions = expectedRegionsByWork.get(String(wid)) ?? 0;
    if (!w.workDir || !fs.existsSync(w.workDir)) {
      const reason = `作品目录不存在: ${w.workDir || '(空)'}`;
      w.status = 'failed_extract';
      w.error = `回填失败: ${reason}`;
      w.updatedAt = now;
      applyFailures.push({ workId: String(wid), expectedRegions, updatedRegions: 0, reason });
      continue;
    }

    let releaseWorkLock = null;
    try {
      releaseWorkLock = takeWriter(workWriterDirectory(w.workDir), '作品目录正在被其他进程写入: ' + w.workDir);
    } catch (lockErr) {
      const reason = lockErr.message || String(lockErr);
      w.status = 'failed_extract';
      w.error = `回填失败: ${reason}`;
      w.updatedAt = now;
      applyFailures.push({ workId: String(wid), expectedRegions, updatedRegions: 0, reason });
      continue;
    }

    try {
      const foreignOwner = isForeignWorkOwnerActive(readWorkOwner(w.workDir), manifestPath, w.workDir);
      if (foreignOwner.active && !force) {
        const reason = `作品已被另一清单 (${foreignOwner.owner.manifestPath}) 占用（状态: ${foreignOwner.ownerStatus}），拒绝跨清单覆盖工程译文；请先完成原清单渲染，或传 --force 显式接管`;
        w.status = 'failed_extract';
        w.error = `回填失败: ${reason}`;
        w.updatedAt = now;
        applyFailures.push({ workId: String(wid), expectedRegions, updatedRegions: 0, reason });
        continue;
      }

      const singleTransPath = path.join(w.workDir, WORK_DIR_NAME, 'agy_batch_translated.json');
      writeJsonAtomic(singleTransPath, workTransObj);

      let applied;
      try {
        applied = applyTranslationsToProject({
          inputPath: w.workDir,
          translationsPath: singleTransPath,
          targetLang,
          fontFamily,
        });
      } catch (err) {
        const reason = `写入工程 JSON 失败: ${err.message || err}`;
        w.status = 'failed_extract';
        w.error = `回填失败: ${reason}`;
        w.updatedAt = now;
        applyFailures.push({ workId: String(wid), expectedRegions, updatedRegions: 0, reason });
        continue;
      }

      const missedCount = Number(applied.missedRegionsCount || 0);
      if (!applied.projectComplete || applied.updatedRegions !== expectedRegions || missedCount > 0) {
        const reason = `工程气泡与待翻包不一致：预期写入 ${expectedRegions} 个气泡，实际写入 ${applied.updatedRegions} 个（未命中 ${missedCount} 个）`;
        w.status = 'failed_extract';
        w.error = `回填失败: ${reason}`;
        w.updatedAt = now;
        applyFailures.push({
          workId: String(wid),
          expectedRegions,
          updatedRegions: applied.updatedRegions,
          missedRegionsCount: missedCount,
          missedRegions: (applied.missedRegions || []).slice(0, 10),
          reason,
        });
        continue;
      }

      writeWorkOwner(w.workDir, {
        manifestPath: path.resolve(manifestPath),
        workId: String(w.id),
        batchId,
        state: 'translated',
        submissionId: args.submissionId || null,
        updatedAt: now,
      });

      let nonEmptyRegions = 0;
      for (const pg of workTransObj.pages || []) {
        for (const item of pg.items || []) {
          if (String(item?.dst || '').trim().length > 0) nonEmptyRegions += 1;
        }
      }
      w.regionCount = expectedRegions;
      w.translatedRegionCount = nonEmptyRegions;
      w.status = 'translated';
      w.error = null;
      w.updatedAt = now;
      if (args.submissionId) {
        w.appliedSubmission = args.submissionId;
        saveManifest(manifestPath, manifest);
      }
      appliedWorks.push({
        id: w.id,
        title: w.title,
        updatedPages: applied.updatedPages,
        updatedRegions: applied.updatedRegions,
      });
    } finally {
      releaseWorkLock?.();
    }
  }

  if (applyFailures.length > 0) {
    binfo.status = 'apply_failed';
    binfo.applyError = applyFailures.map((f) => `${f.workId}: ${f.reason}`).join('；');
    if (args.submissionId) {
      binfo.rejectedSubmissions = [...(binfo.rejectedSubmissions || []), args.submissionId];
    }
    saveManifest(manifestPath, manifest);
    return {
      ok: false,
      stage: 'qa-unpack',
      batchId,
      qaPath: binfo.qaPath,
      summary: qa.summary,
      warnings: qa.warnings.slice(0, 15),
      appliedCount: appliedWorks.length,
      applyFailures,
      error: binfo.applyError,
      manifestSummary: summarizeManifest(manifest),
    };
  }

  binfo.status = 'applied';
  binfo.appliedAt = now;
  delete binfo.applyError;
  if (args.submissionId) binfo.appliedSubmission = args.submissionId;

  // 同步刷新后续尚未翻的 super_batch 中的 glossary，确保新术语滚动生效
  const updatedGlossary = readGlossaryObject(manifest.glossaryPath);
  if (glossaryMerge.added > 0 || (args.submissionId && Object.keys(translatedBatch.newTerms || {}).length > 0)) {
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

  saveManifest(manifestPath, manifest);
  return {
    ok: true,
    stage: 'qa-unpack',
    batchId,
    qaPath: binfo.qaPath,
    summary: qa.summary,
    warnings: qa.warnings.slice(0, 15),
    glossaryMerge,
    appliedCount: appliedWorks.length,
    manifestSummary: summarizeManifest(manifest),
  };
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

function copyRawImagesToOutput(workDir, outputDir, onPage) {
  fs.mkdirSync(outputDir, { recursive: true });
  const imgs = listImageFiles(workDir);
  for (const img of imgs) {
    fs.copyFileSync(path.join(workDir, img), path.join(outputDir, img));
    onPage?.(img);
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

    const foreignOwner = isForeignWorkOwnerActive(readWorkOwner(w.workDir), manifestPath, w.workDir);
    if (foreignOwner.active) {
      w.status = 'failed_render';
      w.error = `渲染校验失败: 作品工程当前归属另一清单 (${foreignOwner.owner.manifestPath})，拒绝使用异清单工程渲染`;
      w.updatedAt = new Date().toISOString();
      failedNow++;
      saveManifest(manifestPath, manifest);
      continue;
    }

    // 0 气泡纯图作品直接复制原图到中文翻译目录，省 GPU 耗时；
    // 必须实时核验工程 JSON 完整性与真实气泡数，严禁将有字作品或损坏工程当作无字作品直接复制原图。
    if (Number(w.regionCount || 0) === 0) {
      const project = inspectWorkProject(w.workDir);
      if (!project.complete) {
        w.status = 'failed_render';
        w.error = `零气泡渲染校验失败: ${formatProjectIntegrityError(project)}`;
        w.updatedAt = new Date().toISOString();
        failedNow++;
        saveManifest(manifestPath, manifest);
      } else if (project.regionCount > 0) {
        w.regionCount = project.regionCount;
        w.updatedAt = new Date().toISOString();
        saveManifest(manifestPath, manifest);
        gpuWorks.push(w);
      } else {
        const progress = beginWaitStage(manifestPath, manifest, 'render', w.pageCount || 1,
          { workId: w.id, title: w.title });
        const copied = copyRawImagesToOutput(w.workDir, w.outputDir, progress && ((page) => {
          progress.lastProgressAt = Date.now();
          progress.remainingPages--;
          progress.page = page;
          saveManifest(manifestPath, manifest);
        }));
        const nowIso = new Date().toISOString();
        w.pageCount = copied;
        w.status = 'rendered';
        w.error = null;
        w.updatedAt = nowIso;
        writeWorkOwner(w.workDir, {
          manifestPath: path.resolve(manifestPath),
          workId: String(w.id),
          batchId: w.batchId || null,
          state: 'rendered',
          updatedAt: nowIso,
        });
        copiedZeroRegionNow++;
        saveManifest(manifestPath, manifest);
      }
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
    const rendered = inspectRenderedOutput(w.workDir, fs.existsSync(renderedSubdir) ? renderedSubdir : null);
    if (!rendered.complete) {
      const missingSample = rendered.missingPages.slice(0, 5).join(', ');
      w.status = 'failed_render';
      w.error = `渲染输出页不完整 (${rendered.matchedPageCount}/${rendered.rawPageCount}${missingSample ? `，缺少: ${missingSample}` : ''}，见 ${logPath})`;
      w.updatedAt = new Date().toISOString();
      failedNow++;
      saveManifest(manifestPath, manifest);
      return false;
    }
    moveDirContentsAtomic(renderedSubdir, w.outputDir);
    const nowIso = new Date().toISOString();
    w.status = 'rendered';
    w.error = null;
    w.updatedAt = nowIso;
    writeWorkOwner(w.workDir, {
      manifestPath: path.resolve(manifestPath),
      workId: String(w.id),
      batchId: w.batchId || null,
      state: 'rendered',
      updatedAt: nowIso,
    });
    renderedNow++;
    saveManifest(manifestPath, manifest);
    return true;
  };

  for (let bi = 0; bi < buckets.length; bi++) {
    const bucket = buckets[bi];
    const logTag = args.logTag ? args.logTag + '_' : '';
    const logPath = path.join(logsDir, 'render_' + logTag + bucket.bucketId + '.log');
    const stagingDir = path.join(stagingRoot, `${bucket.bucketId}_${Date.now()}`);
    fs.mkdirSync(stagingDir, { recursive: true });

    process.stderr.write(
      `[batch-pipeline] GPU render ${bucket.bucketId} (${bi + 1}/${buckets.length}): ${bucket.works.length} works, ${bucket.totalPages} pages...\n`
    );

    let cliRun;
    try {
      beginGpuWait(manifestPath, manifest, 'render', bucket.works, stagingDir);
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
      } else if (bucket.works.length > 1) {
        process.stderr.write(
          `[batch-pipeline] ${bucket.bucketId} 渲染桶失败，自动降级逐篇渲染以隔离故障作品...\n`
        );
        for (const w of bucket.works) {
          const singleLog = path.join(logsDir, 'render_' + logTag + 'single_' + w.id + '.log');
          const singleStaging = path.join(stagingRoot, `single_${w.id}_${Date.now()}`);
          fs.mkdirSync(singleStaging, { recursive: true });
          try {
            beginGpuWait(manifestPath, manifest, 'render', [w], singleStaging);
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
        coordinator: describeCoordinator(absPath, manifest),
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
      if (w.fetch) w.fetch = { ...w.fetch, attempts: 0, retryAt: null };
      w.updatedAt = now;
      resetCount++;
    } else if (w.status === 'failed_extract') {
      w.status = 'fetched';
      w.batchId = null;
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

function writerDirectory(manifestPath) {
  return manifestPath + '.writers';
}

function activeWriters(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => {
    const match = /^(\d+)-[\da-f-]+$/.exec(name);
    if (!match) return false;
    try {
      process.kill(Number(match[1]), 0);
      return true;
    } catch (err) {
      if (err.code !== 'ESRCH') return true;
      try { fs.rmdirSync(path.join(dir, name)); } catch (cleanupErr) {
        if (cleanupErr.code !== 'ENOENT') throw cleanupErr;
      }
      return false;
    }
  });
}

function takeWriter(dir, conflictMessage) {
  const name = process.pid + '-' + randomUUID();
  const ticket = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true });
  // Publish before checking. Concurrent starters may both back off, but neither
  // can overlook a writer that has already acquired the ticket.
  fs.mkdirSync(ticket);
  if (!activeWriters(dir).some((other) => other !== name)) {
    return () => fs.rmdirSync(ticket);
  }
  fs.rmdirSync(ticket);
  throw new Error(conflictMessage);
}

const WORK_OWNER_FILE = 'agy_work_owner.json';

function workWriterDirectory(workDir) {
  return path.join(workDir, WORK_DIR_NAME, '.agy_writers');
}

function workOwnerPath(workDir) {
  return path.join(workDir, WORK_DIR_NAME, WORK_OWNER_FILE);
}

function readWorkOwner(workDir) {
  if (!workDir) return null;
  const p = workOwnerPath(workDir);
  if (!fs.existsSync(p)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

function writeWorkOwner(workDir, info) {
  if (!workDir) return;
  writeJsonAtomic(workOwnerPath(workDir), info);
}

function isForeignWorkOwnerActive(owner, currentManifestPath, workDir) {
  if (!owner?.manifestPath || !currentManifestPath) return { active: false };
  const ownerManifest = path.resolve(String(owner.manifestPath));
  const curManifest = path.resolve(String(currentManifestPath));
  if (normalizePathForPrefixCheck(ownerManifest) === normalizePathForPrefixCheck(curManifest)) {
    return { active: false };
  }
  if (owner.state === 'rendered') return { active: false };
  if (!fs.existsSync(ownerManifest)) return { active: false };

  try {
    const { manifest: otherManifest } = loadManifest(ownerManifest);
    const normWorkDir = workDir ? normalizePathForPrefixCheck(workDir) : null;
    const otherWork = (otherManifest.works || []).find((x) => {
      if (normWorkDir && x.workDir && normalizePathForPrefixCheck(x.workDir) === normWorkDir) return true;
      return owner.workId !== undefined && String(x.id) === String(owner.workId);
    });
    if (!otherWork) return { active: false };
    if (otherWork.status === 'translated') {
      return { active: true, owner, ownerStatus: otherWork.status };
    }
    if (
      (otherWork.status === 'packed' || otherWork.status === 'qa_rejected') &&
      isCoordinatorAlive(ownerManifest, otherManifest)
    ) {
      return { active: true, owner, ownerStatus: otherWork.status };
    }
    return { active: false };
  } catch {
    if (owner.state === 'translated') {
      return { active: true, owner, ownerStatus: 'translated' };
    }
    return { active: false };
  }
}

function inspectManifestRenderedIntegrity(manifest) {
  const brokenWorks = [];
  for (const work of manifest.works || []) {
    if (work.status !== 'rendered') continue;
    const probed = detectLocalWorkState({
      id: work.id,
      title: work.title,
      workDir: work.workDir,
      outputDir: work.outputDir,
      rawRoot: manifest.rawRoot,
      translatedRoot: manifest.translatedRoot,
      requireMeta: Boolean(manifest.source?.mode && manifest.source.mode !== 'local'),
      expectedPageCount: work.expectedPageCount ?? (manifest.source?.mode === 'local' ? work.pageCount : 0),
    });
    if (!probed.rawComplete || !probed.renderedComplete) {
      brokenWorks.push({ work, probed });
    }
  }
  const hasIncompleteWorks = (manifest.works || []).some(
    (work) => !['rendered', 'skipped'].includes(work.status)
  );
  return {
    ok: brokenWorks.length === 0 && !hasIncompleteWorks,
    brokenWorks,
    hasIncompleteWorks,
  };
}

function reconcileRenderedWorksOnDisk(manifestPath, manifest) {
  const check = inspectManifestRenderedIntegrity(manifest);
  if (check.brokenWorks.length === 0) {
    if (manifest.coordinator?.state === 'done' && check.hasIncompleteWorks) {
      manifest.coordinator.state = 'idle';
      return { changed: true, reopenedCount: 0 };
    }
    return { changed: false, reopenedCount: 0 };
  }

  const now = new Date().toISOString();
  for (const { work, probed } of check.brokenWorks) {
    const foreignOwner = work.workDir
      ? isForeignWorkOwnerActive(readWorkOwner(work.workDir), manifestPath, work.workDir)
      : { active: false };
    const hasLocalTranslation =
      Boolean(work.workDir) &&
      (Number(work.regionCount || 0) === 0 ||
        Boolean(work.appliedSubmission) ||
        fs.existsSync(path.join(work.workDir, WORK_DIR_NAME, 'agy_batch_translated.json')));

    if (probed.rawComplete && probed.projectComplete && hasLocalTranslation && !foreignOwner.active) {
      work.status = 'translated';
      work.regionCount = probed.regionCount;
    } else {
      work.status = probed.status === 'rendered' ? 'fetched' : probed.status;
      work.batchId = null;
      if (probed.projectComplete) work.regionCount = probed.regionCount;
    }
    work.error = null;
    work.updatedAt = now;
  }

  if (manifest.coordinator?.state === 'done') {
    manifest.coordinator.state = 'idle';
  }
  return { changed: true, reopenedCount: check.brokenWorks.length };
}

function submissionDirectory(manifestPath, batch) {
  // Each packing gets a new directory, even if a reset reuses the batch number.
  const key = batch.inboxKey || createHash('sha256').update(batch.createdAt || batch.sourcePath).digest('hex');
  if (!/^super_batch_\d+$/.test(batch.batchId) || !/^[\da-f-]+$/.test(key)) throw new Error('无效的批次 ID');
  return path.join(manifestPath + '.inbox', batch.batchId + '-' + key);
}

function pendingSubmission(manifestPath, batch) {
  const dir = submissionDirectory(manifestPath, batch);
  if (!fs.existsSync(dir)) return null;
  const entries = fs.readdirSync(dir)
    .filter((name) => /^[\da-f]{64}\.json$/.test(name))
    .map((name) => ({ id: name.slice(0, -5), file: path.join(dir, name) }))
    .filter(({ id }) => !(batch.rejectedSubmissions || []).includes(id));
  entries.sort((a, b) => fs.statSync(a.file).mtimeMs - fs.statSync(b.file).mtimeMs);
  return entries[0] || null;
}

function nextPendingBatch(manifest) {
  return Object.values(manifest.superBatches || {})
    .filter((batch) => batch.status !== 'applied' && batch.status !== 'apply_failed')
    .sort((a, b) => naturalCompare(a.batchId, b.batchId))[0];
}

function cmdSubmit(args) {
  const { absPath, manifest } = loadManifest(args.manifest);
  const batchId = args.batch;
  if (!/^super_batch_\d+$/.test(batchId || '')) throw new Error('无效的批次 ID');
  const batch = manifest.superBatches?.[batchId];
  if (!batch) throw new Error('找不到批次: ' + batchId);
  const dir = submissionDirectory(absPath, batch);
  let rawTranslated;
  if (args.translated === true) {
    throw new Error('submit 的 --translated 需要传入译文 JSON 路径或 -');
  } else if (args.translated === '-') {
    rawTranslated = fs.readFileSync(0, 'utf8');
  } else if (args.translated) {
    rawTranslated = fs.readFileSync(path.resolve(String(args.translated)), 'utf8');
  } else if (batch.translatedPath && fs.existsSync(batch.translatedPath)) {
    rawTranslated = fs.readFileSync(batch.translatedPath, 'utf8');
  } else {
    const hint = batch.translatedPath ? `（或先将译文写入默认路径: ${batch.translatedPath}）` : '';
    throw new Error(`submit 需要 --translated <译文 JSON 路径或 ->${hint}`);
  }
  const translated = JSON.parse(rawTranslated);
  if (!translated || typeof translated !== 'object' || Array.isArray(translated) || translated.batchId !== batchId) {
    throw new Error('译文 JSON 的 batchId 必须与 --batch 一致');
  }
  const id = createHash('sha256').update(JSON.stringify(translated)).digest('hex');
  if (batch.status === 'applied') {
    if (id !== batch.appliedSubmission) throw new Error('该批次已回填，不能提交不同的译文');
    return { ok: true, batchId, status: 'applied' };
  }
  if (nextPendingBatch(manifest) !== batch) throw new Error('请先完成 next 返回的当前批次');
  if ((batch.rejectedSubmissions || []).includes(id)) return { ok: true, batchId, status: 'qa_rejected', qaPath: batch.qaPath };

  const file = path.join(dir, id + '.json');
  if (!fs.existsSync(file)) writeJsonAtomic(file, translated);
  return { ok: true, batchId, status: 'queued' };
}

function regionBox(region) {
  const points = Array.isArray(region?.lines)
    ? region.lines.flatMap((line) => Array.isArray(line?.[0]) ? line : [line])
      .filter((point) => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite))
    : [];
  if (points.length === 0) return null;
  // Current MTU JSON stores angle-normalized lines around an explicit center.
  const center = region.center;
  if (Number.isFinite(region.angle) && Array.isArray(center) && center.length === 2 && center.every(Number.isFinite)) {
    const angle = region.angle * Math.PI / 180;
    const [cx, cy] = center;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    return boundsOfPoints(points.map(([x, y]) => [
      cx + (x - cx) * cos - (y - cy) * sin,
      cy + (x - cx) * sin + (y - cy) * cos,
    ]));
  }
  return boundsOfPoints(points);
}

function boundsOfPoints(points) {
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

const PREVIEW_SCRIPT = String.raw`
import json, math, sys
from PIL import Image, ImageDraw

source, output = sys.argv[1:]
spec = json.load(sys.stdin)
with Image.open(source) as original:
    if original.mode in ("RGBA", "LA") or "transparency" in original.info:
        rgba = original.convert("RGBA")
        image = Image.new("RGB", rgba.size, "white")
        image.paste(rgba, mask=rgba.getchannel("A"))
    else:
        image = original.convert("RGB")

regions = spec["regions"]
if not regions:
    result = image
else:
    width, height = image.size
    scale_x = width / (spec["width"] or width)
    scale_y = height / (spec["height"] or height)
    tiles = []
    for region in regions:
        x1, y1, x2, y2 = region["box"]
        x1, x2 = x1 * scale_x, x2 * scale_x
        y1, y2 = y1 * scale_y, y2 * scale_y
        margin = max(32, 0.2 * max(x2 - x1, y2 - y1))
        box = (max(0, math.floor(x1 - margin)), max(0, math.floor(y1 - margin)),
               min(width, math.ceil(x2 + margin)), min(height, math.ceil(y2 + margin)))
        if box[2] <= box[0] or box[3] <= box[1]:
            raise ValueError("Region outside original image: " + str(region["id"]))
        tile = image.crop(box)
        if len(regions) == 1:
            tile_limit = (1016, 992)
        elif len(regions) <= 6:
            tile_limit = (500, 300)
        elif len(regions) <= 12:
            tile_limit = (340, 240)
        else:
            tile_limit = (260, 200)
        tile.thumbnail(tile_limit, Image.Resampling.LANCZOS)
        tiles.append((region["id"], tile))

    columns = min(len(tiles), 2 if len(tiles) <= 6 else (3 if len(tiles) <= 12 else 4))
    cell_width = max(tile.width for _, tile in tiles) + 8
    cell_height = max(tile.height for _, tile in tiles) + 24
    rows = math.ceil(len(tiles) / columns)
    result = Image.new("RGB", (columns * cell_width, rows * cell_height), "white")
    draw = ImageDraw.Draw(result)
    for i, (region_id, tile) in enumerate(tiles):
        x, y = i % columns * cell_width + 4, i // columns * cell_height
        draw.text((x, y + 2), "#" + str(region_id), fill="black")
        result.paste(tile, (x, y + 18))

result.thumbnail((1024, 1024), Image.Resampling.LANCZOS)
result.save(output, "JPEG", quality=84, optimize=True)
`;

const MAX_PREVIEW_REGIONS = 24;

function cmdPreview(args) {
  const { manifest } = loadManifest(args.manifest);
  const work = manifest.works.find((entry) => entry.id === args.work);
  if (!work?.workDir) throw new Error('preview 找不到已下载的作品，请传入 --work <作品 ID>');
  const filename = typeof args.page === 'string' && listImageFiles(work.workDir).find((name) =>
    name === args.page || path.parse(name).name === args.page);
  if (!filename) throw new Error('preview 找不到原图，请传入 --page <页文件名>');
  const rawPath = path.resolve(work.workDir, filename);
  const requested = args.regions;
  let project = null;
  let ids = [];
  if (requested !== undefined) {
    const rawText = String(requested).trim();
    if (/^all$/i.test(rawText)) {
      project = readProjectPage(work.workDir, filename);
      const allRegions = Array.isArray(project?.regions) ? project.regions : [];
      for (let i = 0; i < allRegions.length && ids.length < MAX_PREVIEW_REGIONS; i++) {
        if (regionBox(allRegions[i])) ids.push(i);
      }
    } else {
      const tokens = rawText.split(',').map((s) => s.trim()).filter(Boolean);
      if (tokens.length < 1 || tokens.length > MAX_PREVIEW_REGIONS || tokens.some((t) => !/^\d+$/.test(t))) {
        throw new Error(`--regions 需要 all 或 1 至 ${MAX_PREVIEW_REGIONS} 个以逗号分隔的气泡 ID`);
      }
      ids = [...new Set(tokens.map(Number))];
    }
  }
  if (ids.length && !project) project = readProjectPage(work.workDir, filename);
  const regions = ids.map((id) => {
    const box = regionBox(project?.regions[id]);
    if (!box) throw new Error('找不到气泡 #' + id + ' 的坐标，可省略 --regions 生成整页缩略图');
    return { id, box };
  });
  const mtuDir = detectMtuDir(args['mtu-dir']);
  const pyInfo = detectPython(mtuDir);
  if (!pyInfo) throw new Error('preview 需要本地 manga-translator-ui 的 Python/Pillow 环境');

  const outDir = path.join(manifest.batchDir, 'previews');
  fs.mkdirSync(outDir, { recursive: true });
  const previewPath = path.join(outDir, randomUUID() + '.jpg');
  const spec = { regions, width: project?.container?.original_width, height: project?.container?.original_height };
  // Pass JSON over stdin to avoid platform-dependent quoting in child arguments.
  const proc = spawnSync(pyInfo.command, [...pyInfo.prefixArgs, '-c', PREVIEW_SCRIPT, rawPath, previewPath], {
    cwd: mtuDir, input: JSON.stringify(spec), encoding: 'utf8', windowsHide: true,
    env: { ...process.env, PYTHONUTF8: '1' }, timeout: 30000,
  });
  if (proc.status !== 0 || !fs.existsSync(previewPath)) {
    fs.rmSync(previewPath, { force: true });
    throw new Error('预览生成失败: ' + (proc.error?.message || proc.stderr?.trim() || '无输出').slice(-300));
  }
  return { previewPath, rawPath, page: filename, regions };
}

function isCoordinatorAlive(manifestPath, manifest) {
  const state = manifest.coordinator;
  return state?.state === 'running' &&
    activeWriters(writerDirectory(manifestPath)).some((ticket) => ticket.startsWith(state.pid + '-'));
}

function describeCoordinator(manifestPath, manifest) {
  const state = manifest.coordinator || null;
  const logPath = state?.logPath || path.join(manifest.batchDir, 'logs', 'coordinator.log');
  const alive = isCoordinatorAlive(manifestPath, manifest);
  return {
    state: state?.state || 'idle',
    alive,
    pid: state?.pid ?? null,
    stage: state?.progress?.stage || null,
    remainingPages: state?.progress?.remainingPages ?? null,
    logPath,
    reason: state?.reason || null,
  };
}

function estimateBatchRenderWaitProgress(manifest, batchId) {
  const batch = manifest?.superBatches?.[batchId];
  if (!batch) throw new Error('wait-window --batch 需要清单中已有的批次');
  const workIds = new Set(batch.workIds);
  const remainingPages = manifest.works
    .filter((work) => work.status === 'translated' ||
      (workIds.has(work.id) && ['packed', 'qa_rejected'].includes(work.status)))
    .reduce((pages, work) => pages + (work.pageCount || 1), 0);
  return { stage: 'render', remainingPages };
}

function coordinatorEvent(manifestPath, manifest, options = {}) {
  const state = manifest.coordinator;
  if (state?.state === 'done') {
    const diskCheck = inspectManifestRenderedIntegrity(manifest);
    if (diskCheck.brokenWorks.length > 0) {
      if (isCoordinatorAlive(manifestPath, manifest)) return null;
      const logPath = state?.logPath || path.join(manifest.batchDir, 'logs', 'coordinator.log');
      return {
        event: 'blocked',
        reason: `检测到 ${diskCheck.brokenWorks.length} 篇已完成作品在磁盘上缺少成品页或原图不完整，请用 start --manifest 重新核对并恢复渲染。`,
        failed: diskCheck.brokenWorks.slice(0, 5).map(({ work, probed }) => ({
          id: work.id,
          status: probed.status,
          missingOutputPages: probed.missingOutputPages,
        })),
        logPath,
      };
    }
    const summary = summarizeManifest(manifest);
    let originalPages = 0;
    let outputPages = 0;
    let translatedWorks = 0;
    let passthroughWorks = 0;
    for (const work of manifest.works || []) {
      const rendered = inspectRenderedOutput(work.workDir, work.outputDir);
      originalPages += rendered.rawPageCount;
      outputPages += rendered.matchedPageCount;
      if (work.status === 'rendered') {
        const hasTranslation = work.translatedRegionCount !== undefined
          ? Number(work.translatedRegionCount) > 0
          : Number(work.regionCount || 0) > 0;
        if (hasTranslation) translatedWorks += 1;
        else passthroughWorks += 1;
      }
    }
    return {
      event: 'done',
      totalWorks: summary.totalWorks,
      totalPages: summary.totalPages,
      originalPages,
      outputPages,
      rendered: summary.statusCounts.rendered || 0,
      translatedWorks,
      passthroughWorks,
      skipped: summary.statusCounts.skipped || 0,
      outputDir: manifest.translatedRoot,
    };
  }
  if (state?.state === 'blocked') {
    const summary = summarizeManifest(manifest);
    return {
      event: 'blocked',
      reason: state.reason,
      failed: summary.failedWorks.slice(0, 5).map(({ id, status }) => ({ id, status })),
      logPath: state.logPath,
    };
  }
  if (!isCoordinatorAlive(manifestPath, manifest)) {
    const logPath = state?.logPath || path.join(manifest.batchDir, 'logs', 'coordinator.log');
    return {
      event: 'blocked',
      reason: '协调进程未运行。用 start --manifest 或 next --wait-ms auto 自动恢复。',
      logPath,
    };
  }
  const batch = nextPendingBatch(manifest);
  if (!batch || pendingSubmission(manifestPath, batch)) return null;
  const { batchId, sourcePath, translatedPath, regions } = batch;
  const submitWaitMs = getOuterWaitMs(estimateBatchRenderWaitProgress(manifest, batchId));
  if (batch.status === 'qa_rejected') {
    const rejected = batch.rejectedSubmissions?.at(-1);
    const rejectedPath = rejected ? path.join(submissionDirectory(manifestPath, batch), rejected + '.json') : translatedPath;
    return {
      event: 'qa_repair',
      batchId,
      sourcePath,
      translatedPath,
      qaPath: batch.qaPath,
      rejectedPath,
      submitWaitMs,
      outputFormat: BATCH_OUTPUT_FORMAT_HINT,
    };
  }
  const ready = {
    event: 'batch_ready',
    batchId,
    sourcePath,
    translatedPath,
    regions,
    submitWaitMs,
    outputFormat: BATCH_OUTPUT_FORMAT_HINT,
    inlined: false,
  };
  const maxInlineBytes = Number.isFinite(options.maxInlineBytes)
    ? options.maxInlineBytes
    : DEFAULT_MAX_INLINE_BATCH_BYTES;
  try {
    const source = fs.readFileSync(sourcePath, 'utf8');
    if (maxInlineBytes > 0 && source.length <= MAX_INLINE_BATCH_CHARS) {
      const candidate = { ...ready, inlined: true, inlineSource: JSON.parse(source) };
      if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxInlineBytes) {
        return candidate;
      }
    }
  } catch (err) {
    ready.sourceError = err.message;
  }
  return ready;
}

function readWaitMs(args, defaultMs = 0) {
  const value = args['wait-ms'] ?? defaultMs;
  if (value === 'auto') return value;
  const waitMs = Number(value);
  if (value === true || !Number.isFinite(waitMs) || waitMs < 0) throw new Error('--wait-ms 需要 auto 或非负毫秒数');
  return waitMs;
}

function readInlineMaxBytes(args) {
  const raw = args['inline-max-bytes'] ?? process.env.MANGA_INLINE_MAX_BYTES;
  if (raw === undefined || raw === null || raw === '') return DEFAULT_MAX_INLINE_BATCH_BYTES;
  const bytes = Number(raw);
  if (raw === true || !Number.isFinite(bytes) || bytes < 0) {
    throw new Error('--inline-max-bytes 需要非负字节数（0 表示禁用内联）');
  }
  return Math.floor(bytes);
}

async function cmdNext(manifestPath, waitMs, options = {}) {
  const deadline = waitMs === 'auto' ? Infinity : Date.now() + waitMs;
  while (true) {
    const { absPath, manifest } = loadManifest(manifestPath);
    const event = coordinatorEvent(absPath, manifest, options);
    if (event) return event;
    const left = deadline - Date.now();
    if (left <= 0) return { event: 'waiting' };
    await sleep(Math.min(500, left));
  }
}

async function runCoordinator(args) {
  const { absPath, manifest } = loadManifest(args.manifest);
  const logPath = path.join(manifest.batchDir, 'logs', 'coordinator.log');
  const state = manifest.coordinator = {
    state: 'running',
    pid: process.pid,
    logPath,
    fetchPausedUntil: manifest.coordinator?.fetchPausedUntil || 0,
    fetchedSinceCooldown: manifest.coordinator?.fetchedSinceCooldown || 0,
  };
  const initialReconcile = reconcileRenderedWorksOnDisk(absPath, manifest);
  if (initialReconcile.changed) {
    saveManifest(absPath, manifest);
  }
  beginWaitStage(absPath, manifest, 'dispatch', 0);

  try {
    while (true) {
      const batch = nextPendingBatch(manifest);
      const queued = batch && pendingSubmission(absPath, batch);
      if (queued) {
        beginWaitStage(absPath, manifest, 'dispatch', 0);
        const result = runQaUnpack(absPath, manifest, {
          ...args, batch: batch.batchId, translated: queued.file, submissionId: queued.id, force: false,
        });
        process.stderr.write(JSON.stringify({
          stage: result.stage, batchId: result.batchId, ok: result.ok, qaPath: result.qaPath,
        }) + '\n');
      }

      const logTag = Date.now() + '-' + randomUUID().slice(0, 8);
      runRenderStage(absPath, manifest, { ...args, 'retry-failed': false, logTag });
      const extracted = runExtractStage(absPath, manifest, { ...args, 'retry-failed': false, logTag, reuseProject: true });
      const fetchWorks = manifest.source?.mode === 'local' ? [] : manifest.works.filter((work) =>
        work.status === 'planned' || (work.status === 'failed_fetch' && work.fetch?.retryAt)
      );
      // Leave the last batch open for pages that can still be fetched.
      if (extracted.extractedNow || extracted.zeroRegionNow) beginWaitStage(absPath, manifest, 'dispatch', 0);
      const packed = runPackSuperStage(absPath, manifest, { ...args, repack: false }, { holdTail: fetchWorks.length > 0 });
      if (extracted.zeroRegionNow || packed.zeroRegionCount) continue;

      const now = Date.now();
      if (state.fetchPausedUntil <= now) {
        const ready = fetchWorks.filter((work) => work.status === 'planned' || work.fetch.retryAt <= now);
        if (ready.length > 0) {
          const fetchBatchLimit = ready.length <= 35 ? ready.length : 30;
          await runFetchStage(absPath, manifest, args, ready.slice(0, fetchBatchLimit));
          continue;
        }
      }
      if (manifest.works.every((work) => ['rendered', 'skipped'].includes(work.status))) {
        const finalReconcile = reconcileRenderedWorksOnDisk(absPath, manifest);
        if (finalReconcile.changed) {
          saveManifest(absPath, manifest);
          continue;
        }
        state.state = 'done';
        break;
      }
      if (!nextPendingBatch(manifest) && fetchWorks.length === 0) {
        state.state = 'blocked';
        state.reason = '存在未完成作品。查看 status 或本地日志，修复后恢复协调进程。';
        break;
      }
      if (fetchWorks.length > 0) {
        const retryAt = fetchWorks.reduce((earliest, work) =>
          Math.min(earliest, work.status === 'planned' ? now : work.fetch.retryAt), Infinity);
        const resumeAt = Math.max(state.fetchPausedUntil, retryAt);
        if (resumeAt > now && state.progress?.resumeAt !== resumeAt) {
          beginWaitStage(absPath, manifest, 'fetch', fetchWorks.slice(0, 20).reduce((pages, work) =>
            pages + (work.fetch?.missingPages?.length ?? (work.pageCount || 1)), 0), { resumeAt });
        }
      }
      await sleep(500);
    }
  } catch (err) {
    state.state = 'blocked';
    state.reason = '本地处理出错。查看日志，修复后用 run 恢复。';
    process.stderr.write(String(err.stack || err) + '\n');
  }
  saveManifest(absPath, manifest);
  return coordinatorEvent(absPath, manifest);
}

function filterCoordinatorForwardArgs(rawArgs) {
  const valueFlags = new Set(['--wait-ms', '--batch', '--translated', '--manifest']);
  const boolFlags = new Set(['--background', '--auto-recover']);
  const out = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const token = rawArgs[i];
    const eqIdx = token.indexOf('=');
    const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    if (valueFlags.has(flag)) {
      if (eqIdx < 0 && i + 1 < rawArgs.length) i++;
      continue;
    }
    if (boolFlags.has(flag)) {
      if (eqIdx < 0 && i + 1 < rawArgs.length && /^(true|false|1|0)$/i.test(rawArgs[i + 1])) i++;
      continue;
    }
    out.push(token);
  }
  return out;
}

async function ensureCoordinatorRunning(manifestPath, { allowFromBlocked = false } = {}) {
  const { absPath, manifest } = loadManifest(manifestPath);
  const state = manifest.coordinator;
  if (state?.state === 'done' && inspectManifestRenderedIntegrity(manifest).ok) {
    return { absPath, started: false };
  }
  if (state?.state === 'blocked' && !allowFromBlocked) return { absPath, started: false };
  if (isCoordinatorAlive(absPath, manifest)) return { absPath, started: false };
  await startCoordinatorInBackground({ manifest: absPath });
  return { absPath, started: true };
}

async function startCoordinatorInBackground(args) {
  const { absPath, manifest } = loadManifest(args.manifest);
  const logPath = path.join(manifest.batchDir, 'logs', 'coordinator.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const log = fs.openSync(logPath, 'a');
  let worker;
  try {
    const forwardArgs = filterCoordinatorForwardArgs(process.argv.slice(3));
    worker = spawn(process.execPath, [
      __filename, 'run', ...forwardArgs, '--manifest', absPath, '--background=false',
    ], {
      detached: true, windowsHide: true, stdio: ['ignore', log, log],
    });
  } finally {
    fs.closeSync(log);
  }
  await new Promise((resolve, reject) => {
    worker.once('error', reject);
    worker.once('spawn', resolve);
  });
  worker.unref();
  // The worker publishes its PID before any synchronous OCR or network work.
  const deadline = Date.now() + 5000;
  while (true) {
    const state = loadManifest(absPath).manifest.coordinator;
    if (state?.pid === worker.pid) return { ok: true, pid: worker.pid, manifestPath: absPath, logPath };
    if (worker.exitCode !== null || worker.signalCode || Date.now() >= deadline) {
      throw new Error('协调进程未确认启动，详见 ' + logPath);
    }
    await sleep(25);
  }
}

function printHelp() {
  console.log(`batch-pipeline.mjs — 大规模（百篇级/全集级）漫画翻译工程化批处理流水线

用法:
  node batch-pipeline.mjs plan --series <系列URL/ID> [--order asc|desc] [--start-index 0] [--max-works N] [--out <根目录>]
  node batch-pipeline.mjs plan --user <作者URL/UID> [--type manga|illust|all] [--order asc|desc] [--max-works N]
  node batch-pipeline.mjs plan --artworks <作品ID或URL逗号列表> [--user <作者URL/UID>] [--range 1-30] [--out <根目录>]
  node batch-pipeline.mjs plan --id-file <编号清单路径> [--user <作者URL/UID>] [--range 1-30] [--out <根目录>]
  node batch-pipeline.mjs plan --local-dir <本地作者或多话目录> [--order asc|desc] [--max-works N]

  node batch-pipeline.mjs start <plan 的来源参数或 --manifest manifest.json> [--wait-ms auto|N] [--inline-max-bytes 9000]
  node batch-pipeline.mjs run --manifest <manifest.json> [--background]
  node batch-pipeline.mjs next --manifest <manifest.json> [--wait-ms auto|N] [--inline-max-bytes 9000]
  node batch-pipeline.mjs wait-window [--manifest <manifest.json>] [--batch <super_batch_NNN>]
  node batch-pipeline.mjs submit --manifest <manifest.json> --batch <super_batch_NNN> [--translated <path|->] [--wait-ms auto|N] [--inline-max-bytes 9000]

  node batch-pipeline.mjs prepare --manifest <manifest.json> [--max-pages-per-bucket 60] [--max-chars 12000] [--max-regions 450] [--max-bytes 14500]
  node batch-pipeline.mjs fetch --manifest <manifest.json> [--delay-ms 1400] [--retry-failed]
  node batch-pipeline.mjs extract --manifest <manifest.json> [--max-pages-per-bucket 60] [--retry-failed]
  node batch-pipeline.mjs pack-super --manifest <manifest.json> [--max-chars 12000] [--max-regions 450] [--max-bytes 14500] [--repack]

  node batch-pipeline.mjs qa-unpack --manifest <manifest.json> --batch <super_batch_001> [--translated <path>] [--force]
  node batch-pipeline.mjs render --manifest <manifest.json> [--max-pages-per-bucket 60] [--retry-failed]
  node batch-pipeline.mjs preview --manifest <manifest.json> --work <ID> --page <文件名> [--regions 0,1|all]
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

  let releaseWriter;
  const claimWriter = (manifestPath) => { releaseWriter = takeWriter(writerDirectory(manifestPath), '该 manifest 已有写入进程。使用 next 或 submit，待其退出后再运行其他写入命令。'); };
  try {
    const background = cmd === 'run' && toBool(args.background, false);
    if (['fetch', 'extract', 'pack-super', 'prepare', 'qa-unpack', 'render', 'retry-failed', 'run'].includes(cmd) && !background) {
      claimWriter(loadManifest(args.manifest).absPath);
    }
    if (cmd === 'plan') {
      console.log(JSON.stringify(await cmdPlan(args, claimWriter), null, 2));
    } else if (cmd === 'start') {
      const waitMs = readWaitMs(args, 'auto');
      const maxInlineBytes = readInlineMaxBytes(args);
      const startedAt = Date.now();
      let manifestPath = args.manifest;
      if (args.series || args.user || args['local-dir'] || args.artworks || args['id-file']) {
        ({ manifestPath } = await cmdPlan(args, claimWriter));
        releaseWriter();
        releaseWriter = null;
      }
      if (!manifestPath) throw new Error('start 需要 plan 的来源参数或 --manifest');
      const { absPath } = await ensureCoordinatorRunning(manifestPath, { allowFromBlocked: true });
      const remaining = waitMs === 'auto' ? waitMs : Math.max(0, waitMs - (Date.now() - startedAt));
      const event = await cmdNext(absPath, remaining, { maxInlineBytes });
      console.log(JSON.stringify({ ...event, manifestPath: absPath }));
    } else if (cmd === 'run') {
      const result = background ? await startCoordinatorInBackground(args) : await runCoordinator(args);
      console.log(JSON.stringify(result));
      if (result.event === 'blocked') process.exitCode = 1;
    } else if (cmd === 'next') {
      const waitMs = readWaitMs(args);
      const maxInlineBytes = readInlineMaxBytes(args);
      const autoRecover = toBool(args['auto-recover'], waitMs === 'auto');
      if (autoRecover) {
        await ensureCoordinatorRunning(args.manifest, { allowFromBlocked: false });
      }
      console.log(JSON.stringify(await cmdNext(args.manifest, waitMs, { maxInlineBytes })));
    } else if (cmd === 'wait-window') {
      const { manifest } = args.manifest ? loadManifest(args.manifest) : {};
      const progress = args.batch
        ? estimateBatchRenderWaitProgress(manifest, args.batch)
        : (manifest ? observeWaitProgress(manifest) : { stage: 'catalog' });
      console.log(JSON.stringify({ stage: progress.stage, outerWaitMs: getOuterWaitMs(progress) }));
    } else if (cmd === 'submit') {
      const waitMs = readWaitMs(args);
      const maxInlineBytes = readInlineMaxBytes(args);
      const submission = cmdSubmit(args);
      if (args['wait-ms'] !== undefined) {
        const autoRecover = toBool(args['auto-recover'], waitMs === 'auto');
        if (autoRecover) {
          await ensureCoordinatorRunning(args.manifest, { allowFromBlocked: false });
        }
      }
      const event = args['wait-ms'] === undefined ? null : await cmdNext(args.manifest, waitMs, { maxInlineBytes });
      console.log(JSON.stringify(event ? { ...event, submission } : submission));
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
      console.log(JSON.stringify({ ok: !res.failedCount, stage: 'pack-super', manifestPath: absPath, ...res, summary: summarizeManifest(manifest) }, null, 2));
    } else if (cmd === 'prepare') {
      await cmdPrepare(args);
    } else if (cmd === 'qa-unpack') {
      const { absPath, manifest } = loadManifest(args.manifest);
      const result = runQaUnpack(absPath, manifest, args);
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exitCode = 1;
    } else if (cmd === 'render') {
      const { absPath, manifest } = loadManifest(args.manifest);
      const res = runRenderStage(absPath, manifest, args);
      console.log(JSON.stringify({ ok: res.failedNow === 0, stage: 'render', manifestPath: absPath, ...res, summary: summarizeManifest(manifest) }, null, 2));
    } else if (cmd === 'preview') {
      console.log(JSON.stringify(cmdPreview(args)));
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
    process.exitCode = 1;
  } finally {
    releaseWriter?.();
  }
}

if (isMainModule()) {
  main();
}
