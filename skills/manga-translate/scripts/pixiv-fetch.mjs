#!/usr/bin/env node
/**
 * pixiv-fetch.mjs — Pixiv 作者/作品/漫画系列下载脚本（零外部 npm 依赖）
 *
 * 与 mtu-bridge.mjs 配合使用：
 *   下载 Pixiv 作者的公开插画/漫画作品到规范目录（同作者共享 glossary.json），
 *   随后直接交给 mtu-bridge.mjs 执行纯本地 OCR -> AGY 整话翻译 -> 本地消字嵌字渲染。
 *
 * 合规与礼貌原则：
 *   - 仅访问 Pixiv 公开 Ajax 接口及用户自行提供的合法会话（PHPSESSID）。
 *   - 内置礼貌请求间隔（默认 800ms），不暴力并发，不绕过权限或验证。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveLocalConfigPath } from './mtu-bridge.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LOCAL_CONFIG_PATH = resolveLocalConfigPath({ scriptsDir: __dirname });

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const DEFAULT_DOWNLOAD_ROOT =
  process.platform === 'win32' && fs.existsSync('D:\\')
    ? 'D:\\Manga'
    : path.join(os.homedir(), 'Manga');

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      if (eq !== -1) {
        args[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else {
        const key = tok.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          args[key] = next;
          i++;
        } else {
          args[key] = true;
        }
      }
    } else {
      args._.push(tok);
    }
  }
  return args;
}

function toBool(val, defaultVal = false) {
  if (val === undefined || val === null) return defaultVal;
  if (typeof val === 'boolean') return val;
  const s = String(val).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return defaultVal;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function loadLocalConfig() {
  if (!fs.existsSync(LOCAL_CONFIG_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(LOCAL_CONFIG_PATH, 'utf8'));
  } catch {
    return {};
  }
}

export function saveLocalConfig(cfg) {
  fs.mkdirSync(path.dirname(LOCAL_CONFIG_PATH), { recursive: true });
  fs.writeFileSync(LOCAL_CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
}

export function maskSecret(val) {
  if (!val || typeof val !== 'string') return null;
  if (val.length <= 8) return '***';
  return `${val.slice(0, 4)}***${val.slice(-4)}`;
}

/**
 * 解析作者 UID、作品 ID 或系列 ID（兼容完整 Pixiv URL 与纯数字 ID）
 */
export function parsePixivTarget(input, expectedKind = 'auto') {
  const s = String(input || '').trim();
  if (!s) return null;

  const seriesMatch = s.match(/pixiv\.net\/(?:[a-z]{2}\/)?user\/\d+\/series\/(\d+)/i);
  if (seriesMatch) return { kind: 'series', id: seriesMatch[1] };

  const artworkMatch = s.match(/pixiv\.net\/(?:[a-z]{2}\/)?artworks\/(\d+)/i) || s.match(/[?&]illust_id=(\d+)/i);
  if (artworkMatch) return { kind: 'artwork', id: artworkMatch[1] };

  const userMatch = s.match(/pixiv\.net\/(?:[a-z]{2}\/)?users\/(\d+)/i) || s.match(/member(?:_illust)?\.php\?id=(\d+)/i);
  if (userMatch) return { kind: 'user', id: userMatch[1] };

  if (/^\d+$/.test(s)) {
    return { kind: expectedKind === 'auto' ? 'user' : expectedKind, id: s };
  }
  return null;
}

/**
 * 清洗 Windows/Linux 跨平台安全目录名
 */
export function sanitizeName(name, maxLen = 60) {
  const cleaned = String(name || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim();
  const truncated = cleaned.slice(0, maxLen).replace(/[. ]+$/g, '').trim();
  return truncated || 'untitled';
}

export function formatPageFileName(indexZeroBased, imgUrl) {
  const cleanUrl = String(imgUrl || '').split('?')[0];
  let ext = path.extname(cleanUrl).toLowerCase();
  if (!['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp'].includes(ext)) {
    ext = '.jpg';
  }
  const num = String(indexZeroBased + 1).padStart(3, '0');
  return `${num}${ext}`;
}

export function buildWorkPaths(outRoot, detail) {
  const authorFolder = `${sanitizeName(detail.userName || 'author', 40)}_${detail.userId}`;
  const workFolder = `${sanitizeName(detail.title || 'work', 50)}_${detail.id}`;
  const authorDir = path.join(outRoot, authorFolder);
  const rawRoot = path.join(authorDir, '原图');
  const translatedRoot = path.join(authorDir, '中文翻译');
  const workDir = path.join(rawRoot, workFolder);
  const expectedOutputDir = path.join(translatedRoot, `${workFolder}-translated`);
  return {
    authorFolder,
    workFolder,
    authorDir,
    rawRoot,
    translatedRoot,
    workDir,
    expectedOutputDir,
    glossaryPath: path.join(authorDir, 'glossary.json'),
  };
}

function detectWindowsSystemProxy() {
  if (process.platform !== 'win32') return null;
  try {
    const enableOut = execSync(
      'reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyEnable',
      { encoding: 'utf8', timeout: 3000 }
    );
    if (!/0x1/i.test(enableOut)) return null;
    const srvOut = execSync(
      'reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyServer',
      { encoding: 'utf8', timeout: 3000 }
    );
    const m = srvOut.match(/ProxyServer\s+REG_SZ\s+(.+)/i);
    if (!m) return null;
    const raw = m[1].trim();
    if (!raw) return null;
    // 兼容 "http=127.0.0.1:7890;https=127.0.0.1:7890" 或 "127.0.0.1:7890"
    const httpsPart = raw.split(';').find((x) => /^https=/i.test(x));
    const hostPort = httpsPart ? httpsPart.replace(/^https=/i, '') : raw.split(';')[0].replace(/^http=/i, '');
    return /^https?:\/\//i.test(hostPort) || /^socks/i.test(hostPort) ? hostPort : `http://${hostPort}`;
  } catch {
    return null;
  }
}

function normalizeProxyToken(value) {
  if (value === undefined || value === null) return { mode: 'auto', value: null };
  const s = String(value).trim();
  if (!s || /^auto$/i.test(s)) return { mode: 'auto', value: null };
  if (/^(none|direct|off)$/i.test(s)) return { mode: 'direct', value: null };
  return { mode: 'explicit', value: s };
}

export function resolveProxy(
  cliProxy,
  localCfg,
  env = process.env,
  systemProxyDetector = detectWindowsSystemProxy
) {
  const cliParsed = normalizeProxyToken(cliProxy);
  if (cliParsed.mode === 'direct') return null;
  if (cliParsed.mode === 'explicit') return cliParsed.value;

  const cfgParsed = normalizeProxyToken(localCfg?.pixiv?.proxy);
  if (cfgParsed.mode === 'direct') return null;
  if (cfgParsed.mode === 'explicit') return cfgParsed.value;

  return (
    env.HTTPS_PROXY ||
    env.https_proxy ||
    env.HTTP_PROXY ||
    env.http_proxy ||
    env.ALL_PROXY ||
    env.all_proxy ||
    systemProxyDetector() ||
    null
  );
}

function buildCurlBaseArgs({ proxy, phpsessid, referer = 'https://www.pixiv.net/' }) {
  const args = [
    '-sS',
    '-L',
    '--retry',
    '2',
    '--connect-timeout',
    '15',
    '--max-time',
    '90',
    '-H',
    `User-Agent: ${DEFAULT_UA}`,
    '-H',
    `Referer: ${referer}`,
    '-H',
    'Accept-Language: zh-CN,zh;q=0.9,ja;q=0.8,en;q=0.7',
  ];
  if (process.platform === 'win32') {
    args.push('--ssl-no-revoke');
  }
  if (proxy) {
    args.push('-x', proxy);
  }
  if (phpsessid) {
    args.push('-H', `Cookie: PHPSESSID=${phpsessid}`);
  }
  return args;
}

export function curlGetJson(url, opts) {
  const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
  const args = [
    ...buildCurlBaseArgs(opts),
    '-w',
    '\n__HTTP_STATUS__:%{http_code}',
    url,
  ];
  const proc = spawnSync(curlBin, args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });

  if (proc.error) {
    throw new Error(`执行 curl 失败: ${proc.error.message}`);
  }
  const stdout = proc.stdout || '';
  const markerIdx = stdout.lastIndexOf('\n__HTTP_STATUS__:');
  const httpCode = markerIdx !== -1 ? Number(stdout.slice(markerIdx + '\n__HTTP_STATUS__:'.length).trim()) : 0;
  const bodyStr = markerIdx !== -1 ? stdout.slice(0, markerIdx) : stdout;

  if (proc.status !== 0) {
    const err = new Error(`网络请求失败 (curl exit=${proc.status}, http=${httpCode}): ${(proc.stderr || '').trim().slice(0, 200)}`);
    err.httpCode = httpCode;
    throw err;
  }
  if (httpCode === 401 || httpCode === 403) {
    const err = new Error(`Pixiv 拒绝访问 (HTTP ${httpCode})。若为 R-18/登录可见作品，请通过 config --phpsessid 配置你自己的浏览器 PHPSESSID；若触发风控验证，请稍后重试。`);
    err.httpCode = httpCode;
    throw err;
  }
  if (httpCode === 429) {
    const err = new Error('触发 Pixiv 频率限制 (HTTP 429)，已自动停止。请稍候几分钟再继续，或调大 --delay-ms。');
    err.httpCode = 429;
    throw err;
  }
  if (httpCode >= 400) {
    const err = new Error(`Pixiv 返回错误状态码 HTTP ${httpCode}: ${bodyStr.slice(0, 180)}`);
    err.httpCode = httpCode;
    throw err;
  }

  let json;
  try {
    json = JSON.parse(bodyStr);
  } catch {
    throw new Error(`Pixiv 返回非 JSON 内容（可能遇到登录页或人机验证），前 160 字符: ${bodyStr.slice(0, 160)}`);
  }

  if (json.error) {
    throw new Error(`Pixiv API 返回错误: ${json.message || '未知错误'}`);
  }
  return json.body;
}

export function curlDownloadFile(url, destPath, opts) {
  const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.part`;
  const args = [
    ...buildCurlBaseArgs(opts),
    '-f',
    '-o',
    tmpPath,
    url,
  ];
  const proc = spawnSync(curlBin, args, { encoding: 'utf8' });
  if (proc.status !== 0) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw new Error(`下载图片失败 (${url}): ${(proc.stderr || '').trim().slice(0, 180)}`);
  }
  const stat = fs.statSync(tmpPath);
  if (stat.size === 0) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw new Error(`下载到空文件: ${url}`);
  }
  fs.renameSync(tmpPath, destPath);
  return stat.size;
}

export function pickUserArtworkIds(profileBody, type = 'all') {
  const illustIds = Object.keys(profileBody?.illusts || {});
  const mangaIds = Object.keys(profileBody?.manga || {});
  let combined;
  if (type === 'manga') {
    combined = mangaIds;
  } else if (type === 'illust') {
    combined = illustIds;
  } else {
    combined = Array.from(new Set([...mangaIds, ...illustIds]));
  }
  // Pixiv 作品 ID 单调递增，按数值倒序即最新作品在前
  combined.sort((a, b) => Number(b) - Number(a));
  return {
    ids: combined,
    totalIllusts: illustIds.length,
    totalManga: mangaIds.length,
    mangaSeries: (profileBody?.mangaSeries || []).map((s) => ({
      id: String(s.id),
      title: s.title,
      total: s.total,
    })),
  };
}

export async function fetchSeriesArtworkIds(seriesId, netOpts, delayMs, { maxItems = Infinity } = {}) {
  const ids = [];
  const metaById = {};
  let page = 1;
  let title = '';
  let userId = '';
  let userName = '';
  let totalInSeries = 0;

  while (true) {
    const body = curlGetJson(`https://www.pixiv.net/ajax/series/${seriesId}?p=${page}`, netOpts);
    if (!title && body?.extraData?.meta?.title) title = body.extraData.meta.title;
    const seriesList = body?.illustSeries || [];
    if (!title && seriesList.length > 0) {
      const matched = seriesList.find((x) => String(x.id) === String(seriesId)) || seriesList[0];
      title = matched?.title || '';
      userId = String(matched?.userId || '');
    }
    const pageWorks = body?.page?.series || [];
    if (pageWorks.length === 0) break;
    for (const w of pageWorks) {
      if (w.workId) ids.push(String(w.workId));
    }
    // 顺手缓存缩略图附带的元数据（标题、页数、作者名），减少大规模拉取时的额外请求
    if (Array.isArray(body?.thumbnails?.illust)) {
      for (const item of body.thumbnails.illust) {
        if (!item?.id) continue;
        const wid = String(item.id);
        metaById[wid] = {
          id: wid,
          title: item.title || '',
          pageCount: Number(item.pageCount || 0),
          illustType: item.illustType,
          userId: String(item.userId || ''),
          userName: item.userName || '',
        };
        if (!userName && item.userName) {
          userId = userId || String(item.userId || '');
          userName = item.userName;
        }
      }
    }
    const total = Number(body?.page?.total || 0);
    if (total > 0) totalInSeries = total;
    if (ids.length >= maxItems || ids.length >= total || page >= 100) break;
    page++;
    await sleep(delayMs);
  }
  return { seriesId, title, userId, userName, ids, total: totalInSeries || ids.length, metaById };
}

async function cmdConfig(args) {
  const cfg = loadLocalConfig();
  cfg.pixiv = cfg.pixiv || {};

  if (args.phpsessid) cfg.pixiv.phpsessid = String(args.phpsessid).trim();
  if (toBool(args['clear-cookie'], false)) delete cfg.pixiv.phpsessid;
  if (args.proxy !== undefined) {
    if (args.proxy === '' || args.proxy === 'auto') delete cfg.pixiv.proxy;
    else cfg.pixiv.proxy = String(args.proxy).trim();
  }
  if (args['download-dir']) cfg.pixiv.downloadDir = path.resolve(String(args['download-dir']));

  saveLocalConfig(cfg);
  console.log(
    JSON.stringify(
      {
        ok: true,
        configPath: LOCAL_CONFIG_PATH,
        pixiv: {
          downloadDir: cfg.pixiv.downloadDir || DEFAULT_DOWNLOAD_ROOT,
          proxy: cfg.pixiv.proxy || '(auto-detect)',
          phpsessid: maskSecret(cfg.pixiv.phpsessid) || '(not set)',
        },
      },
      null,
      2
    )
  );
}

async function cmdList(args) {
  const rawUser = args.user;
  if (!rawUser) {
    console.error(JSON.stringify({ ok: false, error: '缺少 --user <作者UID或主页URL>' }));
    process.exit(1);
  }
  const target = parsePixivTarget(rawUser, 'user');
  if (!target || target.kind !== 'user') {
    console.error(JSON.stringify({ ok: false, error: `无法解析 Pixiv 作者 UID: ${rawUser}` }));
    process.exit(1);
  }

  const localCfg = loadLocalConfig();
  const netOpts = {
    proxy: resolveProxy(args.proxy, localCfg),
    phpsessid: args.phpsessid || localCfg?.pixiv?.phpsessid || null,
  };
  const type = String(args.type || 'all').toLowerCase();
  const limit = Math.max(1, Math.min(30, Number(args.limit || 10)));
  const offset = Math.max(0, Number(args.offset || 0));
  const delayMs = Math.max(200, Number(args['delay-ms'] || 500));

  const userBody = curlGetJson(`https://www.pixiv.net/ajax/user/${target.id}`, netOpts);
  await sleep(delayMs);
  const allBody = curlGetJson(`https://www.pixiv.net/ajax/user/${target.id}/profile/all`, netOpts);
  const picked = pickUserArtworkIds(allBody, type);
  const slice = picked.ids.slice(offset, offset + limit);

  const artworks = [];
  for (const id of slice) {
    await sleep(delayMs);
    const d = curlGetJson(`https://www.pixiv.net/ajax/illust/${id}`, netOpts);
    artworks.push({
      id: String(d.id),
      title: d.title,
      type: d.illustType === 1 ? 'manga' : d.illustType === 2 ? 'ugoira' : 'illust',
      pageCount: d.pageCount,
      xRestrict: d.xRestrict,
      tags: (d.tags?.tags || []).slice(0, 6).map((t) => t.tag),
    });
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        user: { id: String(target.id), name: userBody?.name || '' },
        counts: {
          illusts: picked.totalIllusts,
          manga: picked.totalManga,
          filteredTotal: picked.ids.length,
        },
        mangaSeries: picked.mangaSeries.slice(0, 15),
        offset,
        limit,
        artworks,
      },
      null,
      2
    )
  );
}

async function cmdDownload(args) {
  const localCfg = loadLocalConfig();
  const netOpts = {
    proxy: resolveProxy(args.proxy, localCfg),
    phpsessid: args.phpsessid || localCfg?.pixiv?.phpsessid || null,
  };
  const outRoot = path.resolve(args.out || localCfg?.pixiv?.downloadDir || DEFAULT_DOWNLOAD_ROOT);
  const skipExisting = toBool(args['skip-existing'], true);
  const delayMs = Math.max(300, Number(args['delay-ms'] || 800));
  const maxPagesPerWork = args['max-pages'] ? Math.max(1, Number(args['max-pages'])) : Infinity;

  let artworkIds = [];
  let sourceMeta = {};

  if (args.artwork) {
    const rawList = String(args.artwork)
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
    for (const item of rawList) {
      const t = parsePixivTarget(item, 'artwork');
      if (!t || t.kind !== 'artwork') {
        throw new Error(`无法解析 Pixiv 作品 ID: ${item}`);
      }
      artworkIds.push(t.id);
    }
    sourceMeta = { mode: 'artwork', count: artworkIds.length };
  } else if (args.series) {
    const t = parsePixivTarget(args.series, 'series');
    if (!t || t.kind !== 'series') {
      throw new Error(`无法解析 Pixiv 漫画系列 ID: ${args.series}`);
    }
    const seriesInfo = await fetchSeriesArtworkIds(t.id, netOpts, delayMs);
    const offset = Math.max(0, Number(args.offset || 0));
    const limit = args.limit ? Math.max(1, Number(args.limit)) : seriesInfo.ids.length;
    artworkIds = seriesInfo.ids.slice(offset, offset + limit);
    sourceMeta = {
      mode: 'series',
      seriesId: seriesInfo.seriesId,
      seriesTitle: seriesInfo.title,
      totalInSeries: seriesInfo.ids.length,
      selectedCount: artworkIds.length,
    };
  } else if (args.user) {
    const t = parsePixivTarget(args.user, 'user');
    if (!t || t.kind !== 'user') {
      throw new Error(`无法解析 Pixiv 作者 UID: ${args.user}`);
    }
    const type = String(args.type || 'all').toLowerCase();
    const offset = Math.max(0, Number(args.offset || 0));
    const limit = Math.max(1, Number(args.limit || 5));

    const userBody = curlGetJson(`https://www.pixiv.net/ajax/user/${t.id}`, netOpts);
    await sleep(delayMs);
    const allBody = curlGetJson(`https://www.pixiv.net/ajax/user/${t.id}/profile/all`, netOpts);
    const picked = pickUserArtworkIds(allBody, type);
    artworkIds = picked.ids.slice(offset, offset + limit);
    sourceMeta = {
      mode: 'user',
      userId: t.id,
      userName: userBody?.name || '',
      type,
      offset,
      limit,
      filteredTotal: picked.ids.length,
      selectedCount: artworkIds.length,
    };
  } else {
    console.error(JSON.stringify({ ok: false, error: '请提供 --user、--artwork 或 --series 参数之一' }));
    process.exit(1);
  }

  const downloadedWorks = [];
  const skippedWorks = [];

  for (let wi = 0; wi < artworkIds.length; wi++) {
    const id = artworkIds[wi];
    if (wi > 0) await sleep(delayMs);
    process.stderr.write(`[pixiv-fetch] (${wi + 1}/${artworkIds.length}) fetching artwork ${id} metadata...\n`);

    const detail = curlGetJson(`https://www.pixiv.net/ajax/illust/${id}`, netOpts);
    if (detail.illustType === 2) {
      skippedWorks.push({ id, title: detail.title, reason: 'ugoira(动图) 不适用于静态漫画翻译' });
      continue;
    }

    await sleep(Math.min(delayMs, 600));
    const pages = curlGetJson(`https://www.pixiv.net/ajax/illust/${id}/pages`, netOpts);
    if (!Array.isArray(pages) || pages.length === 0) {
      skippedWorks.push({ id, title: detail.title, reason: '未获取到图片页列表（可能需要配置 PHPSESSID）' });
      continue;
    }

    const paths = buildWorkPaths(outRoot, detail);
    const { authorDir, workDir, expectedOutputDir, glossaryPath } = paths;
    fs.mkdirSync(workDir, { recursive: true });

    const targetPages = pages.slice(0, maxPagesPerWork);
    let downloadedCount = 0;
    let skippedPageCount = 0;
    let missingOriginalCount = 0;

    for (let pi = 0; pi < targetPages.length; pi++) {
      const urls = targetPages[pi]?.urls || {};
      const imgUrl = urls.original || urls.regular;
      if (!imgUrl) {
        missingOriginalCount++;
        continue;
      }
      const fileName = formatPageFileName(pi, imgUrl);
      const destPath = path.join(workDir, fileName);
      if (skipExisting && fs.existsSync(destPath) && fs.statSync(destPath).size > 0) {
        skippedPageCount++;
        continue;
      }
      if (pi > 0) await sleep(Math.max(300, Math.floor(delayMs * 0.7)));
      curlDownloadFile(imgUrl, destPath, {
        ...netOpts,
        referer: `https://www.pixiv.net/artworks/${id}`,
      });
      downloadedCount++;
      process.stderr.write(`[pixiv-fetch] artwork ${id} page ${pi + 1}/${targetPages.length} saved (${fileName})\n`);
    }

    // 写入轻量作品元信息，便于追溯出处
    const metaPath = path.join(workDir, 'pixiv_meta.json');
    fs.writeFileSync(
      metaPath,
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

    downloadedWorks.push({
      id: String(detail.id),
      title: detail.title,
      authorDir,
      workDir,
      expectedOutputDir,
      glossaryPath,
      pageCount: targetPages.length,
      downloadedCount,
      skippedPageCount,
      missingOriginalCount,
    });
  }

  const shouldExtract = toBool(args.extract, false);
  const extractResults = [];
  if (shouldExtract && downloadedWorks.length > 0) {
    const bridgePath = path.join(__dirname, 'mtu-bridge.mjs');
    const perWorkInlineBudget = Math.max(
      1200,
      Math.floor(4200 / downloadedWorks.length)
    );
    const passthroughFlags = [
      'mtu-dir',
      'use-gpu',
      'detector',
      'ocr',
      'hybrid-ocr',
      'secondary-ocr',
      'yolo-obb',
      'target-lang',
      'pack-only',
      'no-inline',
    ];
    for (const work of downloadedWorks) {
      const bridgeArgs = [
        bridgePath,
        'extract',
        '--input',
        work.workDir,
        '--inline-max-chars',
        String(args['inline-max-chars'] ?? perWorkInlineBudget),
      ];
      for (const flag of passthroughFlags) {
        if (args[flag] !== undefined) {
          bridgeArgs.push(`--${flag}`, String(args[flag]));
        }
      }
      process.stderr.write(
        `[pixiv-fetch] running local OCR extract for artwork ${work.id} (${work.pageCount} pages, typically 30-90s)...\n`
      );
      const proc = spawnSync(process.execPath, bridgeArgs, {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      let parsed = null;
      try {
        parsed = JSON.parse((proc.stdout || '').trim() || '{}');
      } catch {
        parsed = {
          ok: false,
          error: (proc.stdout || `mtu-bridge extract failed with exit code ${proc.status}`).slice(0, 600),
        };
      }
      work.extract = parsed;
      extractResults.push({ id: work.id, ok: Boolean(parsed?.ok), regionCount: parsed?.regionCount ?? 0 });
    }
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        source: sourceMeta,
        outRoot,
        proxyUsed: netOpts.proxy || '(direct)',
        artworkCount: downloadedWorks.length,
        artworkDirs: downloadedWorks.map((w) => w.workDir),
        works: downloadedWorks,
        ...(shouldExtract ? { extractSummary: extractResults } : {}),
        skippedWorks,
      },
      null,
      2
    )
  );
}

function printHelp() {
  console.log(`pixiv-fetch.mjs — Pixiv 作者/作品/系列下载工具（零外部依赖）

用法:
  node pixiv-fetch.mjs config [--download-dir <目录>] [--proxy <代理URL|auto>] [--phpsessid <Cookie>] [--clear-cookie]
  node pixiv-fetch.mjs list --user <UID或主页URL> [--type manga|illust|all] [--limit 10] [--offset 0]
  node pixiv-fetch.mjs download --user <UID或主页URL> [--type manga|illust|all] [--limit 5] [--offset 0] [--out <根目录>] [--extract]
  node pixiv-fetch.mjs download --artwork <作品ID或URL(支持逗号分隔多个)> [--out <根目录>] [--extract]
  node pixiv-fetch.mjs download --series <漫画系列URL或ID> [--limit 10] [--out <根目录>] [--extract]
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
  (async () => {
    try {
      switch (cmd) {
        case 'config':
          await cmdConfig(args);
          break;
        case 'list':
          await cmdList(args);
          break;
        case 'download':
          await cmdDownload(args);
          break;
        default:
          printHelp();
          process.exit(cmd ? 1 : 0);
      }
    } catch (e) {
      console.error(JSON.stringify({ ok: false, error: e.message }, null, 2));
      process.exit(1);
    }
  })();
}
