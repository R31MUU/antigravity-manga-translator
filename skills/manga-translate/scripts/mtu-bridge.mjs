#!/usr/bin/env node
/**
 * mtu-bridge.mjs — Manga Translator UI <-> Antigravity 零 API 整话批处理桥接脚本
 *
 * 设计目标：
 * 1. 纯本地运行检测/OCR（Export Original Text）与消字/排版渲染（Import Translation and Render），不调用任何外部翻译 API。
 * 2. 将整话（多页）的工程 JSON 合并为极简纯文本结构（仅保留页名、框 ID、方向、原文），极大压缩 AGY Token 消耗。
 * 3. 安全回填译文到原工程 JSON，并自动备份隔离旧 TXT 文件，防止 load_text 预处理覆盖译文。
 * 4. 全程无外部 npm 依赖，Windows / macOS / Linux 通用。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function resolveLocalConfigPath({
  scriptsDir = __dirname,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  if (env.MANGA_TRANSLATOR_CONFIG) {
    return path.resolve(env.MANGA_TRANSLATOR_CONFIG);
  }
  const candidatePluginRoot = path.resolve(scriptsDir, '..', '..', '..');
  if (fs.existsSync(path.join(candidatePluginRoot, 'plugin.json'))) {
    return path.join(candidatePluginRoot, 'local-config.json');
  }
  const agyPluginCfg = path.join(homeDir, '.gemini', 'config', 'plugins', 'manga-translator', 'local-config.json');
  if (fs.existsSync(agyPluginCfg)) {
    return agyPluginCfg;
  }
  return path.join(homeDir, '.config', 'manga-translator-skill', 'local-config.json');
}

const LOCAL_CONFIG_PATH = resolveLocalConfigPath();

export const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.avif', '.gif', '.heic', '.tif', '.tiff']);
export const WORK_DIR_NAME = 'manga_translator_work';

export function parseArgs(argv) {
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

export function toBool(val, defaultVal = false) {
  if (val === undefined || val === null) return defaultVal;
  if (typeof val === 'boolean') return val;
  const s = String(val).trim().toLowerCase();
  if (['1', 'true', 'yes', 'y', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'n', 'off'].includes(s)) return false;
  return defaultVal;
}

export function naturalCompare(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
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

function isMtuDir(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  return (
    fs.existsSync(path.join(dir, 'manga_translator')) &&
    (fs.existsSync(path.join(dir, 'Win-Start.bat')) ||
      fs.existsSync(path.join(dir, 'Unix-Start.sh')) ||
      fs.existsSync(path.join(dir, 'pyproject.toml')))
  );
}

export function detectMtuDir(explicitDir) {
  const localCfg = loadLocalConfig();
  const directCandidates = [
    explicitDir,
    process.env.MANGA_TRANSLATOR_UI_DIR,
    localCfg.mtuDir,
  ].filter(Boolean);

  for (const c of directCandidates) {
    const resolved = path.resolve(c);
    if (isMtuDir(resolved)) return resolved;
  }

  // 扫描常见安装目录（仅一级 + 二级）
  const roots = [
    os.homedir(),
    path.join(os.homedir(), 'Desktop'),
    path.join(os.homedir(), 'Downloads'),
    path.join(os.homedir(), 'Documents'),
    'C:\\',
    'D:\\',
    'E:\\',
    'F:\\',
  ];

  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!/manga[-_ ]?translator/i.test(entry)) continue;
      const full = path.join(root, entry);
      if (isMtuDir(full)) return full;
      // 某些解压包外层多套了一层目录
      try {
        for (const sub of fs.readdirSync(full)) {
          const subFull = path.join(full, sub);
          if (isMtuDir(subFull)) return subFull;
        }
      } catch {}
    }
  }
  return null;
}

export function detectPython(mtuDir) {
  if (!mtuDir) return null;
  const isWin = process.platform === 'win32';
  const candidates = isWin
    ? [
        path.join(mtuDir, 'packaging', 'python', 'python.exe'),
        path.join(mtuDir, '.venv', 'Scripts', 'python.exe'),
        path.join(mtuDir, 'conda_env', 'python.exe'),
        path.join(mtuDir, 'Miniconda3', 'envs', 'manga-env', 'python.exe'),
      ]
    : [
        path.join(mtuDir, '.venv', 'bin', 'python'),
        path.join(mtuDir, 'packaging', 'python', 'bin', 'python3'),
        path.join(mtuDir, 'conda_env', 'bin', 'python'),
      ];

  for (const py of candidates) {
    if (fs.existsSync(py)) return { command: py, prefixArgs: [] };
  }

  // 检查 uv 是否可用
  const uvCheck = spawnSync('uv', ['--version'], { encoding: 'utf8', shell: isWin, windowsHide: true });
  if (uvCheck.status === 0) {
    return { command: 'uv', prefixArgs: ['run', '--no-sync', 'python'] };
  }

  return null;
}

export function detectGpuInfo() {
  const res = spawnSync(
    'nvidia-smi',
    ['--query-gpu=name,memory.total,driver_version', '--format=csv,noheader'],
    { encoding: 'utf8', timeout: 5000, windowsHide: true }
  );
  if (res.status === 0 && res.stdout.trim()) {
    return { available: true, info: res.stdout.trim() };
  }
  return { available: false, info: null };
}

export function loadBaseMtuConfig(mtuDir) {
  const candidates = [
    path.join(mtuDir, 'config', 'config.json'),
    path.join(mtuDir, 'config', 'config-example.json'),
  ];
  for (const cfgPath of candidates) {
    if (fs.existsSync(cfgPath)) {
      try {
        return JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      } catch {}
    }
  }
  return {
    cli: {},
    translator: {},
    ocr: {},
    detector: {},
    inpainter: {},
    render: {},
  };
}

export function createExtractTempOutputDir() {
  const base = path.join(os.tmpdir(), 'agy-mtu-bridge');
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, 'extract-out-'));
}

export function buildMtuLocalArgs({ pyInfo, inputPath, inputPaths, outputPath, configPath }) {
  const inputs =
    Array.isArray(inputPaths) && inputPaths.length > 0
      ? inputPaths
      : inputPath
        ? [inputPath]
        : [];
  const cmdArgs = [
    ...pyInfo.prefixArgs,
    '-m',
    'manga_translator',
    'local',
    '-i',
    ...inputs,
    '--config',
    configPath,
    '--overwrite',
  ];
  if (outputPath) {
    cmdArgs.push('-o', outputPath);
  }
  return cmdArgs;
}

export function runMtuLocal({ mtuDir, pyInfo, inputPath, inputPaths, outputPath, configObj, logPath }) {
  const tmpDir = path.join(os.tmpdir(), 'agy-mtu-bridge');
  fs.mkdirSync(tmpDir, { recursive: true });
  const tmpCfgPath = path.join(tmpDir, `cfg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.json`);
  fs.writeFileSync(tmpCfgPath, JSON.stringify(configObj, null, 2), 'utf8');

  const cmdArgs = buildMtuLocalArgs({
    pyInfo,
    inputPath,
    inputPaths,
    outputPath,
    configPath: tmpCfgPath,
  });

  const start = Date.now();
  const proc = spawnSync(pyInfo.command, cmdArgs, {
    cwd: mtuDir,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  });
  const elapsedMs = Date.now() - start;

  try {
    fs.unlinkSync(tmpCfgPath);
  } catch {}

  const combinedLog = [
    `[CMD] ${pyInfo.command} ${cmdArgs.join(' ')}`,
    `[CWD] ${mtuDir}`,
    `[EXIT] ${proc.status} (${elapsedMs}ms)`,
    '--- STDOUT ---',
    proc.stdout || '',
    '--- STDERR ---',
    proc.stderr || '',
  ].join('\n');

  if (logPath) {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(logPath, combinedLog, 'utf8');
  }

  // 提炼关键摘要行，避免海量日志污染上下文
  const lines = `${proc.stdout || ''}\n${proc.stderr || ''}`.split(/\r?\n/);
  const summaryLines = lines.filter((l) =>
    /完成|成功|跳过|失败|错误|ERROR|Exception|Traceback|输出目录|找到 \d+ 个图片/i.test(l)
  );

  return {
    ok: proc.status === 0,
    exitCode: proc.status,
    elapsedMs,
    logPath,
    summaryTail: summaryLines.slice(-20),
    errorTail: proc.status === 0 ? [] : lines.filter(Boolean).slice(-25),
  };
}

function resolveWorkRoot(inputPath) {
  const abs = path.resolve(inputPath);
  const stat = fs.statSync(abs);
  return stat.isDirectory() ? abs : path.dirname(abs);
}

export function collectProjectJsonFiles(workRoot) {
  const jsonDir = path.join(workRoot, WORK_DIR_NAME, 'json');
  const results = [];

  if (fs.existsSync(jsonDir)) {
    for (const f of fs.readdirSync(jsonDir)) {
      if (f.endsWith('_translations.json')) {
        results.push(path.join(jsonDir, f));
      }
    }
  }

  // 兼容旧版：原图同目录下的 *_translations.json
  if (results.length === 0 && fs.existsSync(workRoot)) {
    for (const f of fs.readdirSync(workRoot)) {
      if (f.endsWith('_translations.json')) {
        results.push(path.join(workRoot, f));
      }
    }
  }

  results.sort((a, b) => naturalCompare(path.basename(a), path.basename(b)));
  return results;
}

function extractImageDataEntry(rawObj) {
  if (!rawObj || typeof rawObj !== 'object') return null;
  const keys = Object.keys(rawObj);
  if (keys.length === 0) return null;
  const key = keys[0];
  const val = rawObj[key];
  if (Array.isArray(val)) {
    return { key, isLegacyList: true, regions: val, container: null };
  }
  if (val && typeof val === 'object' && Array.isArray(val.regions)) {
    return { key, isLegacyList: false, regions: val.regions, container: val };
  }
  return null;
}

function isWorkImage(dirPath, name) {
  if (!IMAGE_EXTS.has(path.extname(name).toLowerCase())) return false;
  try {
    const stat = fs.statSync(path.join(dirPath, name));
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

export function listWorkImages(dirPath) {
  if (!dirPath) return [];
  try {
    return fs.readdirSync(dirPath).filter(name => isWorkImage(dirPath, name)).sort(naturalCompare);
  } catch {
    return [];
  }
}

export function readProjectPage(workRoot, page) {
  const name = path.parse(page).name + '_translations.json';
  const file = collectProjectJsonFiles(workRoot).find((candidate) => path.basename(candidate) === name);
  return file ? extractImageDataEntry(JSON.parse(fs.readFileSync(file, 'utf8'))) : null;
}

/**
 * 检验单篇作品目录的 OCR 工程完整性（预期原图页是否全部拥有有效可解析的 *_translations.json）
 */
export function inspectWorkProject(inputPath, onPage) {
  const workRoot = resolveWorkRoot(inputPath);
  const singleFile = path.resolve(inputPath) !== workRoot;
  const rawImages = singleFile
    ? [path.basename(inputPath)].filter(name => isWorkImage(workRoot, name))
    : listWorkImages(workRoot);
  const jsonFiles = collectProjectJsonFiles(workRoot);

  const byStem = new Map();
  const byStemLower = new Map();
  for (const jf of jsonFiles) {
    const stem = path.basename(jf).replace(/_translations\.json$/i, '');
    byStem.set(stem, jf);
    byStemLower.set(stem.toLowerCase(), jf);
  }

  const missingPages = [];
  const invalidPages = [];
  let validPageCount = 0;
  let regionCount = 0;

  for (const img of rawImages) {
    const stem = path.parse(img).name;
    const jf = byStem.get(stem) || byStemLower.get(stem.toLowerCase());
    if (!jf) {
      missingPages.push(img);
      continue;
    }
    const relFile = path.relative(workRoot, jf).replace(/\\/g, '/');
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(jf, 'utf8'));
    } catch (e) {
      invalidPages.push({ page: img, file: relFile, error: `JSON 解析失败: ${e.message}` });
      continue;
    }
    const entry = extractImageDataEntry(parsed);
    if (!entry) {
      invalidPages.push({ page: img, file: relFile, error: '工程 JSON 缺少有效的图像或 regions 结构' });
      continue;
    }
    // The JSON filename has no image extension. Disambiguate same-stem pages by the recorded image key.
    const storedPage = path.win32.basename(entry.key);
    if (IMAGE_EXTS.has(path.extname(storedPage).toLowerCase()) &&
        path.relative(path.join(workRoot, img), path.join(workRoot, storedPage)) !== '') {
      invalidPages.push({ page: img, file: relFile, error: '工程 JSON 属于另一张图片: ' + storedPage });
      continue;
    }
    validPageCount++;
    onPage?.({ pageName: img, jf, relFile, stem, rawObj: parsed, entry });
    for (const region of entry.regions) {
      if (getRegionSourceText(region)) {
        regionCount++;
      }
    }
  }

  return {
    workRoot,
    rawPageCount: rawImages.length,
    jsonCount: jsonFiles.length,
    validPageCount,
    regionCount,
    missingPages,
    invalidPages,
    complete: rawImages.length > 0 && missingPages.length === 0 && invalidPages.length === 0,
  };
}

export function formatProjectIntegrityError(project) {
  const parts = [];
  if (project.rawPageCount === 0) {
    parts.push('未找到有效原图');
  }
  if (project.missingPages?.length > 0) {
    const sample = project.missingPages.slice(0, 5).join(', ');
    parts.push(`缺少工程 JSON (${project.missingPages.length} 页: ${sample})`);
  }
  if (project.invalidPages?.length > 0) {
    const sample = project.invalidPages
      .slice(0, 3)
      .map((item) => `${item.page}(${item.error})`)
      .join('; ');
    parts.push(`工程 JSON 损坏 (${project.invalidPages.length} 页: ${sample})`);
  }
  return parts.join('；') || 'OCR 工程不完整';
}

function getRegionSourceText(region) {
  if (!region || typeof region !== 'object') return '';
  if (typeof region.text === 'string' && region.text.trim()) {
    return region.text.replace(/\\n/g, '\n').trim();
  }
  if (Array.isArray(region.texts) && region.texts.length > 0) {
    return region.texts.filter((x) => typeof x === 'string').join('\n').trim();
  }
  return '';
}

function normalizeDirection(region) {
  const d = String(region?.direction || '').toLowerCase();
  if (d === 'v' || d === 'vertical') return 'v';
  if (d === 'h' || d === 'horizontal') return 'h';
  return 'auto';
}

export function findGlossaryPath(workRoot) {
  const parent = path.dirname(workRoot);
  const grandParent = path.dirname(parent);
  const candidates = [
    path.join(workRoot, 'glossary.json'),
    path.join(parent, 'glossary.json'),
    ...(path.basename(parent) === '原图' ? [path.join(grandParent, 'glossary.json')] : []),
    path.join(workRoot, WORK_DIR_NAME, 'glossary.json'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function resolveDefaultRenderOutput(absInput) {
  const clean = absInput.replace(/[\\/]+$/, '');
  const baseName = path.basename(clean);
  const parentDir = path.dirname(clean);
  if (path.basename(parentDir) === '原图') {
    const authorDir = path.dirname(parentDir);
    return path.join(authorDir, '中文翻译', `${baseName}-translated`);
  }
  return `${clean}-translated`;
}

export function flattenNestedRenderOutput(outputDir, inputBaseName) {
  if (!outputDir || !inputBaseName) return false;
  const nestedDir = path.join(outputDir, inputBaseName);
  if (!fs.existsSync(nestedDir)) return false;
  try {
    if (!fs.statSync(nestedDir).isDirectory()) return false;
  } catch {
    return false;
  }
  for (const name of fs.readdirSync(nestedDir)) {
    const src = path.join(nestedDir, name);
    const dst = path.join(outputDir, name);
    if (fs.existsSync(dst)) {
      fs.rmSync(dst, { recursive: true, force: true });
    }
    fs.renameSync(src, dst);
  }
  fs.rmSync(nestedDir, { recursive: true, force: true });
  return true;
}

/**
 * 将 manga_translator_work/json/*_translations.json 合并成极简整话批处理 JSON
 */
export function readBatchSource(inputPath) {
  const pages = [];
  const project = inspectWorkProject(inputPath, ({ pageName, relFile, stem, entry }) => {
    const items = [];

    entry.regions.forEach((region, idx) => {
      const src = getRegionSourceText(region);
      if (!src) return;
      const item = {
        id: idx,
        dir: normalizeDirection(region),
        src,
      };
      if (typeof region.translation === 'string' && region.translation.trim() && region.translation.trim() !== src) {
        item.existing_dst = region.translation.replace(/\\n/g, '\n').trim();
      }
      items.push(item);
    });

    pages.push({
      page: pageName,
      stem,
      json_file: relFile,
      items,
    });
  });
  return { project, pages };
}

export function packBatchSource(inputPath) {
  const { project, pages } = readBatchSource(inputPath);
  const { workRoot, regionCount, invalidPages } = project;
  if (!project.complete) {
    return { ...project, pageCount: pages.length, batchSourcePath: null };
  }

  const sourceName = path.resolve(inputPath) === workRoot
    ? 'agy_batch_source.json' : path.basename(inputPath) + '.agy_batch_source.json';
  const outPath = path.join(workRoot, WORK_DIR_NAME, sourceName);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  const payload = {
    version: 1,
    work_root: workRoot,
    page_count: pages.length,
    region_count: regionCount,
    invalid_page_count: invalidPages.length,
    glossary_path: findGlossaryPath(workRoot),
    pages,
  };
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');

  return {
    complete: true,
    batchSourcePath: outPath,
    workRoot,
    pageCount: pages.length,
    regionCount,
    invalidPages,
    glossaryPath: payload.glossary_path,
  };
}

export function buildInlinePayload({ batchSourcePath, glossaryPath = null, maxChars = 4200 } = {}) {
  if (!batchSourcePath || !fs.existsSync(batchSourcePath) || maxChars <= 0) {
    return { inlined: false, reason: 'disabled_or_missing' };
  }
  try {
    const src = JSON.parse(fs.readFileSync(batchSourcePath, 'utf8'));
    const compactPages = (src.pages || []).map((p) => ({
      page: p.page,
      items: p.items || [],
    }));
    let glossary = null;
    if (glossaryPath && fs.existsSync(glossaryPath)) {
      try {
        glossary = JSON.parse(fs.readFileSync(glossaryPath, 'utf8'));
      } catch {}
    }
    const payload = { pages: compactPages, ...(glossary ? { glossary } : {}) };
    const serializedLen = JSON.stringify(payload).length;
    if (serializedLen > maxChars) {
      return { inlined: false, reason: 'too_large', chars: serializedLen, maxChars };
    }
    return { inlined: true, chars: serializedLen, inlineSource: payload };
  } catch (e) {
    return { inlined: false, reason: `read_error: ${e.message}` };
  }
}

/**
 * 隔离可能干扰 load_text 的旧 TXT 副文件，避免 _preprocess_load_text_mode 覆盖已写回的译文 JSON
 */
export function quarantineInterferingTxtFiles(workRoot, pageStem = null) {
  const workDir = path.join(workRoot, WORK_DIR_NAME);
  const backupDir = path.join(workDir, 'agy_backup_txt');
  const candidateDirs = [
    path.join(workDir, 'originals'),
    path.join(workDir, 'translated'),
    path.join(workDir, 'txt'),
    workRoot,
  ];

  const moved = [];
  for (const dir of candidateDirs) {
    if (!fs.existsSync(dir)) continue;
    let files = [];
    try {
      files = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of files) {
      const isSidecarInRoot = /_(original|translated)\.(txt|json|yaml|yml|md)$/i.test(f);
      const isSidecarInSubdir = dir !== workRoot && /\.(txt|json|yaml|yml|md)$/i.test(f);
      if (!isSidecarInRoot && !isSidecarInSubdir) {
        continue;
      }
      if (pageStem !== null && path.parse(f).name.replace(/_(original|translated)$/i, '') !== pageStem) continue;
      const src = path.join(dir, f);
      if (!fs.statSync(src).isFile()) continue;
      fs.mkdirSync(backupDir, { recursive: true });
      const tag = path.basename(dir) === path.basename(workRoot) ? 'root' : path.basename(dir);
      const dst = path.join(backupDir, `${tag}__${f}`);
      fs.renameSync(src, dst);
      moved.push({ from: src, to: dst });
    }
  }
  return moved;
}

/**
 * 解析 AGY 生成的译文 JSON（兼容数组格式与紧凑映射格式）
 * 支持格式 A（推荐）:
 *   { "pages": [ { "page": "001.jpg", "items": [ { "id": 0, "dst": "译文" } ] } ] }
 * 支持格式 B（紧凑映射）:
 *   { "001.jpg": { "0": "译文", "1": "译文2" } }
 */
function normalizeTranslationLookup(transObj) {
  const byPage = new Map();
  const entries = [];

  if (Array.isArray(transObj?.pages)) {
    for (const p of transObj.pages) {
      const pageKeys = [p.page, p.stem, p.json_file].filter(Boolean);
      const map = new Map();
      if (Array.isArray(p.items)) {
        for (const it of p.items) {
          if (it && it.id !== undefined && typeof it.dst === 'string') {
            map.set(Number(it.id), it.dst);
          }
        }
      }
      const entry = { label: String(pageKeys[0] || ''), map, matched: false };
      entries.push(entry);
      for (const k of pageKeys) {
        byPage.set(String(k), entry);
        byPage.set(path.parse(String(k)).name, entry);
      }
    }
    return { byPage, entries };
  }

  if (transObj && typeof transObj === 'object') {
    for (const [k, v] of Object.entries(transObj)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const map = new Map();
      for (const [idStr, text] of Object.entries(v)) {
        if (typeof text === 'string') {
          map.set(Number(idStr), text);
        }
      }
      const entry = { label: String(k), map, matched: false };
      entries.push(entry);
      byPage.set(k, entry);
      byPage.set(path.parse(k).name, entry);
    }
  }

  return { byPage, entries };
}

/**
 * 将 AGY 译文安全回填到每一页的 *_translations.json
 */
export function applyTranslationsToProject({ inputPath, translationsPath, targetLang = 'CHS', fontFamily = null, force = false }) {
  const rawTrans = JSON.parse(fs.readFileSync(path.resolve(translationsPath), 'utf8'));
  const { byPage: lookup, entries: transEntries } = normalizeTranslationLookup(rawTrans);
  const changes = [];
  const unmatchedPages = [];
  const missedRegions = [];
  let expectedPages = 0;
  const project = inspectWorkProject(inputPath, ({ pageName, jf, relFile, stem, rawObj, entry }) => {
    const trans = lookup.get(pageName) || lookup.get(stem) || lookup.get(relFile) || lookup.get(path.basename(entry.key));
    if (trans) trans.matched = true;
    const ids = new Set();
    entry.regions.forEach((region, id) => {
      if (getRegionSourceText(region)) ids.add(id);
    });
    if (ids.size) {
      expectedPages++;
      if (!trans) unmatchedPages.push(pageName);
    }
    let hits = 0;
    for (const id of ids) {
      if (!trans?.map.has(id)) {
        missedRegions.push({ page: pageName, regionId: id, reason: 'translation_missing' });
        continue;
      }
      const region = entry.regions[id];
      region.translation = trans.map.get(id);
      region.target_lang = targetLang;
      if (fontFamily) region.font_family = fontFamily;
      delete region.translation_raw;
      hits++;
    }
    for (const id of trans?.map.keys() || []) {
      if (!ids.has(id)) missedRegions.push({ page: pageName, regionId: id, reason: 'region_not_found' });
    }
    if (hits) {
      if (entry.container) {
        entry.container.skip_font_scaling = false;
        entry.container.skip_text_replacements = false;
      }
      changes.push({ jf, rawObj, hits });
    }
  });
  for (const trans of transEntries) {
    if (trans.matched) continue;
    for (const id of trans.map.keys()) {
      missedRegions.push({ page: trans.label, regionId: id, reason: 'page_not_found' });
    }
  }

  let updatedPages = 0;
  let updatedRegions = 0;
  let quarantinedTxtCount = 0;
  if (project.complete && (force || !missedRegions.length)) {
    for (const { jf, rawObj, hits } of changes) {
      const tempFile = jf + '.tmp.' + process.pid;
      try {
        fs.writeFileSync(tempFile, JSON.stringify(rawObj, null, 2) + '\n', 'utf8');
        fs.renameSync(tempFile, jf);
      } finally {
        fs.rmSync(tempFile, { force: true });
      }
      updatedPages++;
      updatedRegions += hits;
    }
    const pageStem = path.resolve(inputPath) === project.workRoot ? null : path.parse(inputPath).name;
    quarantinedTxtCount = quarantineInterferingTxtFiles(project.workRoot, pageStem).length;
  }

  return {
    workRoot: project.workRoot,
    projectComplete: project.complete,
    ...(project.complete ? {} : { error: formatProjectIntegrityError(project) }),
    totalJsonFiles: project.validPageCount,
    expectedPages,
    expectedRegions: project.regionCount,
    updatedPages,
    updatedRegions,
    missedRegionsCount: missedRegions.length,
    missedRegions,
    unmatchedPages,
    quarantinedTxtCount,
  };
}

const VALID_DETECTORS = new Set(['default', 'dbconvnext', 'ctd', 'craft', 'none']);
const VALID_OCRS = new Set([
  '32px',
  '48px',
  '48px_ctc',
  'mocr',
  'paddleocr',
  'paddleocr_korean',
  'paddleocr_latin',
  'paddleocr_thai',
  'paddleocr_vl',
  'hayai_ocr_v2',
]);

function validateChoice(value, allowedSet, label) {
  const normalized = String(value).trim().toLowerCase();
  if (!allowedSet.has(normalized)) {
    throw new Error(`不支持的 ${label}: ${value}（可选：${Array.from(allowedSet).join(', ')}）`);
  }
  return normalized;
}

export function buildExtractConfig({ baseCfg = {}, localCfg = {}, args = {}, useGpu = true } = {}) {
  const rawDetector = args.detector ?? localCfg.detector ?? baseCfg.detector?.detector ?? 'default';
  const rawOcr = args.ocr ?? localCfg.ocr ?? baseCfg.ocr?.ocr ?? '48px';
  const detector = validateChoice(rawDetector, VALID_DETECTORS, 'detector');
  const ocr = validateChoice(rawOcr, VALID_OCRS, 'ocr');

  const rawSecondaryOcr = args['secondary-ocr'] ?? localCfg.secondaryOcr ?? baseCfg.ocr?.secondary_ocr;
  const secondaryOcr = rawSecondaryOcr ? validateChoice(rawSecondaryOcr, VALID_OCRS, 'secondary-ocr') : undefined;
  const useHybridOcr = toBool(
    args['hybrid-ocr'],
    localCfg.useHybridOcr ?? baseCfg.ocr?.use_hybrid_ocr ?? false
  );
  const useYoloObb = toBool(
    args['yolo-obb'],
    localCfg.useYoloObb ?? baseCfg.detector?.use_yolo_obb ?? true
  );

  const extractCfg = {
    ...baseCfg,
    cli: {
      ...(baseCfg.cli || {}),
      use_gpu: useGpu,
      overwrite: true,
      save_text: true,
      template: true,
      export_from_local_json: false,
      load_text: false,
      generate_and_export: false,
      translate_json_only: false,
      colorize_only: false,
      upscale_only: false,
      inpaint_only: false,
      replace_translation: false,
    },
    detector: {
      ...(baseCfg.detector || {}),
      detector,
      use_yolo_obb: useYoloObb,
    },
    ocr: {
      ...(baseCfg.ocr || {}),
      ocr,
      use_hybrid_ocr: useHybridOcr,
      ...(secondaryOcr ? { secondary_ocr: secondaryOcr } : {}),
    },
    translator: {
      ...(baseCfg.translator || {}),
      // 强制禁用一切外部翻译 API，只做本地检测与 OCR
      translator: 'none',
      target_lang: args['target-lang'] || localCfg.targetLang || baseCfg.translator?.target_lang || 'CHS',
    },
    render: {
      ...(baseCfg.render || {}),
      ...resolveRenderSettings({ baseCfg, localCfg, args }),
    },
  };

  return {
    extractCfg,
    engine: {
      detector,
      ocr,
      useHybridOcr,
      secondaryOcr: extractCfg.ocr.secondary_ocr || null,
      useYoloObb,
    },
  };
}

export function displayProxy(proxy) {
  if (!proxy || !String(proxy).includes('@')) return proxy;
  try {
    const url = new URL(String(proxy).includes('://') ? proxy : 'http://' + proxy);
    return url.protocol + '//' + url.host;
  } catch {
    return '(authenticated proxy)';
  }
}

// curl diagnostics can quote all or part of a malformed proxy URL.
export function curlDiagnostic(message, proxy) {
  return String(proxy || '').includes('@') ? '代理请求失败（认证信息已隐藏）' : String(message || '').trim();
}

function sanitizeConfigForDisplay(cfg) {
  const copy = JSON.parse(JSON.stringify(cfg || {}));
  if (copy.pixiv?.proxy) copy.pixiv.proxy = displayProxy(copy.pixiv.proxy);
  if (copy.pixiv?.phpsessid) {
    const s = String(copy.pixiv.phpsessid);
    copy.pixiv.phpsessid = s.length <= 10 ? '***' : `${s.slice(0, 6)}...${s.slice(-4)}`;
  }
  return copy;
}

export function resolveRenderSettings({ baseCfg = {}, localCfg = {}, args = {} } = {}) {
  const saved = localCfg.render || {};
  const base = baseCfg.render || {};
  const out = {};

  const fontFamily = args['font-family'] ?? saved.fontFamily ?? base.font_family;
  if (fontFamily) out.font_family = String(fontFamily).trim();

  const layoutMode = args['layout-mode'] ?? saved.layoutMode ?? base.layout_mode;
  if (layoutMode) out.layout_mode = String(layoutMode).trim();

  if (args['center-in-bubble'] !== undefined || saved.centerTextInBubble !== undefined) {
    out.center_text_in_bubble = toBool(args['center-in-bubble'], saved.centerTextInBubble ?? true);
  }
  if (args['optimize-line-breaks'] !== undefined || saved.optimizeLineBreaks !== undefined) {
    out.optimize_line_breaks = toBool(args['optimize-line-breaks'], saved.optimizeLineBreaks ?? true);
  }
  if (args['remove-linebreak-punctuation'] !== undefined || saved.removeLinebreakPunctuation !== undefined) {
    out.remove_linebreak_punctuation = toBool(
      args['remove-linebreak-punctuation'],
      saved.removeLinebreakPunctuation ?? true
    );
  }
  const lineSpacing = args['line-spacing'] ?? saved.lineSpacing;
  if (lineSpacing !== undefined && Number.isFinite(Number(lineSpacing))) {
    out.line_spacing = Number(lineSpacing);
  }
  const letterSpacing = args['letter-spacing'] ?? saved.letterSpacing;
  if (letterSpacing !== undefined && Number.isFinite(Number(letterSpacing))) {
    out.letter_spacing = Number(letterSpacing);
  }
  const strokeWidth = args['stroke-width'] ?? saved.strokeWidth;
  if (strokeWidth !== undefined && Number.isFinite(Number(strokeWidth))) {
    out.stroke_width = Number(strokeWidth);
  }
  return out;
}

export function buildRenderConfig({ baseCfg = {}, localCfg = {}, args = {}, useGpu = true, exportPsd = false, targetLang = 'CHS' } = {}) {
  const renderOverrides = resolveRenderSettings({ baseCfg, localCfg, args });
  const renderCfg = {
    ...baseCfg,
    cli: {
      ...(baseCfg.cli || {}),
      use_gpu: useGpu,
      overwrite: true,
      load_text: true,
      save_text: false,
      template: false,
      export_from_local_json: false,
      generate_and_export: false,
      translate_json_only: false,
      colorize_only: false,
      upscale_only: false,
      inpaint_only: false,
      replace_translation: false,
      export_editable_psd: exportPsd,
    },
    translator: {
      ...(baseCfg.translator || {}),
      translator: 'none',
      target_lang: targetLang,
    },
    render: {
      ...(baseCfg.render || {}),
      ...renderOverrides,
    },
  };
  return { renderCfg, renderOverrides };
}

function cmdDoctor(args) {
  const localCfg = loadLocalConfig();
  const mtuDir = detectMtuDir(args['mtu-dir']);
  const pyInfo = detectPython(mtuDir);
  const gpu = detectGpuInfo();
  const baseCfg = mtuDir ? loadBaseMtuConfig(mtuDir) : {};
  const { engine } = buildExtractConfig({ baseCfg, localCfg, args, useGpu: localCfg.useGpu ?? gpu.available });
  const effectiveRender = resolveRenderSettings({ baseCfg, localCfg, args });

  const ready = Boolean(mtuDir && pyInfo);
  const modelCache = mtuDir
    ? {
        ctdCuda: fs.existsSync(path.join(mtuDir, 'models', 'detection', 'comictextdetector.pt')),
        mangaOcr: fs.existsSync(path.join(mtuDir, 'models', 'ocr', 'manga_ocr', 'config.json')),
      }
    : null;

  const report = {
    ok: ready,
    mtuDir,
    python: pyInfo ? `${pyInfo.command} ${pyInfo.prefixArgs.join(' ')}`.trim() : null,
    gpu,
    localConfigPath: LOCAL_CONFIG_PATH,
    savedConfig: sanitizeConfigForDisplay(localCfg),
    effectiveEngine: engine,
    effectiveRender,
    modelCache,
    nextStep: ready
      ? '环境就绪，可直接运行 extract 提取整话原文。'
      : '尚未检测到本地 manga-translator-ui。请下载官方 Windows 便携整合包（https://github.com/hgmzhn/manga-translator-ui/releases），解压并运行 Win-Install-or-Update.bat 完成初始化后，执行：node mtu-bridge.mjs config --mtu-dir "<你的解压路径>"',
  };
  console.log(JSON.stringify(report, null, 2));
  process.exit(ready ? 0 : 1);
}

function cmdConfig(args) {
  const cfg = loadLocalConfig();
  if (args['mtu-dir']) {
    const resolved = path.resolve(args['mtu-dir']);
    if (!isMtuDir(resolved)) {
      console.error(JSON.stringify({ ok: false, error: `目录不是有效的 manga-translator-ui 根目录: ${resolved}` }));
      process.exit(1);
    }
    cfg.mtuDir = resolved;
  }
  if (args['target-lang']) cfg.targetLang = String(args['target-lang']).toUpperCase();
  if (args['use-gpu'] !== undefined) cfg.useGpu = toBool(args['use-gpu'], true);
  if (args['export-psd'] !== undefined) cfg.exportPsd = toBool(args['export-psd'], false);
  if (args.detector !== undefined) cfg.detector = validateChoice(args.detector, VALID_DETECTORS, 'detector');
  if (args.ocr !== undefined) cfg.ocr = validateChoice(args.ocr, VALID_OCRS, 'ocr');
  if (args['hybrid-ocr'] !== undefined) cfg.useHybridOcr = toBool(args['hybrid-ocr'], false);
  if (args['secondary-ocr'] !== undefined) {
    cfg.secondaryOcr = validateChoice(args['secondary-ocr'], VALID_OCRS, 'secondary-ocr');
  }
  if (args['yolo-obb'] !== undefined) cfg.useYoloObb = toBool(args['yolo-obb'], true);

  const hasRenderUpdates =
    args['font-family'] !== undefined ||
    args['layout-mode'] !== undefined ||
    args['center-in-bubble'] !== undefined ||
    args['optimize-line-breaks'] !== undefined ||
    args['remove-linebreak-punctuation'] !== undefined ||
    args['line-spacing'] !== undefined ||
    args['letter-spacing'] !== undefined ||
    args['stroke-width'] !== undefined;
  if (hasRenderUpdates) {
    cfg.render = cfg.render || {};
    if (args['font-family'] !== undefined) cfg.render.fontFamily = String(args['font-family']).trim();
    if (args['layout-mode'] !== undefined) cfg.render.layoutMode = String(args['layout-mode']).trim();
    if (args['center-in-bubble'] !== undefined) {
      cfg.render.centerTextInBubble = toBool(args['center-in-bubble'], true);
    }
    if (args['optimize-line-breaks'] !== undefined) {
      cfg.render.optimizeLineBreaks = toBool(args['optimize-line-breaks'], true);
    }
    if (args['remove-linebreak-punctuation'] !== undefined) {
      cfg.render.removeLinebreakPunctuation = toBool(args['remove-linebreak-punctuation'], true);
    }
    if (args['line-spacing'] !== undefined) cfg.render.lineSpacing = Number(args['line-spacing']);
    if (args['letter-spacing'] !== undefined) cfg.render.letterSpacing = Number(args['letter-spacing']);
    if (args['stroke-width'] !== undefined) cfg.render.strokeWidth = Number(args['stroke-width']);
  }

  saveLocalConfig(cfg);
  console.log(JSON.stringify({ ok: true, configPath: LOCAL_CONFIG_PATH, config: sanitizeConfigForDisplay(cfg) }, null, 2));
}

function cmdExtract(args) {
  const input = args.input;
  if (!input) {
    console.error(JSON.stringify({ ok: false, error: '缺少 --input <漫画目录或图片路径>' }));
    process.exit(1);
  }
  const absInput = path.resolve(input);
  if (!fs.existsSync(absInput)) {
    console.error(JSON.stringify({ ok: false, error: `输入路径不存在: ${absInput}` }));
    process.exit(1);
  }

  const workRoot = resolveWorkRoot(absInput);
  const packOnly = toBool(args['pack-only'], false);
  let cliRun = null;
  let engineUsed = null;

  if (!packOnly) {
    const localCfg = loadLocalConfig();
    const mtuDir = detectMtuDir(args['mtu-dir']);
    const pyInfo = detectPython(mtuDir);
    if (!mtuDir || !pyInfo) {
      console.error(
        JSON.stringify({
          ok: false,
          error: '未找到本地 manga-translator-ui 或其 Python 环境，请先运行 doctor 检查。',
        })
      );
      process.exit(1);
    }

    const useGpu = toBool(args['use-gpu'], localCfg.useGpu ?? detectGpuInfo().available);
    const baseCfg = loadBaseMtuConfig(mtuDir);
    const { extractCfg, engine } = buildExtractConfig({ baseCfg, localCfg, args, useGpu });
    engineUsed = engine;

    const logPath = path.join(workRoot, WORK_DIR_NAME, 'agy_extract.log');
    // 传入系统临时目录作为 -o，防止 manga-translator-ui 在原图同级自动创建空的 <作品>-translated 目录
    const extractTempOut = createExtractTempOutputDir();
    process.stderr.write(
      `[mtu-bridge] local extract started (${path.basename(absInput)}, ${engine.detector}+${engine.ocr}, typically 25-90s)...\n`
    );
    try {
      cliRun = runMtuLocal({
        mtuDir,
        pyInfo,
        inputPath: absInput,
        outputPath: extractTempOut,
        configObj: extractCfg,
        logPath,
      });
    } finally {
      try {
        fs.rmSync(extractTempOut, { recursive: true, force: true });
      } catch {}
    }

    if (!cliRun.ok) {
      console.error(JSON.stringify({ ok: false, stage: 'extract', engine: engineUsed, cliRun }, null, 2));
      process.exit(1);
    }
  }

  const packed = packBatchSource(absInput);
  if (!packed.complete) {
    console.error(JSON.stringify({ ok: false, stage: 'extract', error: formatProjectIntegrityError(packed), ...packed }));
    process.exit(1);
  }
  const disableInline = toBool(args['no-inline'], false);
  const inlineMaxChars = disableInline
    ? 0
    : Math.max(0, Number(args['inline-max-chars'] ?? 4200));
  const inlineInfo = buildInlinePayload({
    batchSourcePath: packed.batchSourcePath,
    glossaryPath: packed.glossaryPath,
    maxChars: inlineMaxChars,
  });

  console.log(
    JSON.stringify(
      {
        ok: true,
        stage: 'extract',
        engine: engineUsed,
        ...packed,
        ...inlineInfo,
        cliRun: cliRun
          ? { elapsedMs: cliRun.elapsedMs, logPath: cliRun.logPath, summaryTail: cliRun.summaryTail.slice(-4) }
          : { skipped: true, reason: '--pack-only' },
      },
      null,
      2
    )
  );
}

function cmdApply(args) {
  const input = args.input;
  const translations = args.translations;
  if (!input || !translations) {
    console.error(JSON.stringify({ ok: false, error: '缺少 --input 或 --translations 参数' }));
    process.exit(1);
  }
  const absInput = path.resolve(input);
  const absTrans = path.resolve(translations);
  if (!fs.existsSync(absInput) || !fs.existsSync(absTrans)) {
    console.error(JSON.stringify({ ok: false, error: '输入目录或译文 JSON 不存在' }));
    process.exit(1);
  }

  const localCfg = loadLocalConfig();
  const targetLang = String(args['target-lang'] || localCfg.targetLang || 'CHS').toUpperCase();
  const effectiveFontFamily = args['font-family'] ?? localCfg.render?.fontFamily ?? null;
  const applied = applyTranslationsToProject({
    inputPath: absInput,
    translationsPath: absTrans,
    targetLang,
    fontFamily: effectiveFontFamily,
    force: toBool(args.force, false),
  });

  const forceApply = toBool(args.force, false);
  const expectedRegions = Number(applied.expectedRegions || 0);
  const missedRegionsCount = Number(applied.missedRegionsCount || 0);
  if (
    !applied.projectComplete || (!forceApply &&
    (missedRegionsCount > 0 || applied.updatedRegions !== expectedRegions))
  ) {
    console.error(
      JSON.stringify(
        {
          ok: false,
          stage: 'apply',
          applied,
          error: applied.error || `译文回填未完整覆盖工程气泡：预期写入 ${expectedRegions} 个，实际写入 ${applied.updatedRegions} 个（未命中 ${missedRegionsCount} 个）`,
        },
        null,
        2
      )
    );
    process.exit(1);
  }

  const shouldRender = toBool(args.render, false);
  let cliRun = null;
  let resolvedOutput = null;
  let renderApplied = null;

  if (shouldRender) {
    const mtuDir = detectMtuDir(args['mtu-dir']);
    const pyInfo = detectPython(mtuDir);
    if (!mtuDir || !pyInfo) {
      console.error(
        JSON.stringify({
          ok: false,
          stage: 'render',
          applied,
          error: '译文已写回工程 JSON，但未找到本地 manga-translator-ui 环境无法渲染，请先运行 doctor。',
        })
      );
      process.exit(1);
    }

    const useGpu = toBool(args['use-gpu'], localCfg.useGpu ?? detectGpuInfo().available);
    const exportPsd = toBool(args['export-psd'], localCfg.exportPsd ?? false);
    const baseCfg = loadBaseMtuConfig(mtuDir);
    const { renderCfg, renderOverrides } = buildRenderConfig({
      baseCfg,
      localCfg,
      args,
      useGpu,
      exportPsd,
      targetLang,
    });
    renderApplied = renderOverrides;

    resolvedOutput = args.output
      ? path.resolve(args.output)
      : resolveDefaultRenderOutput(absInput);
    fs.mkdirSync(resolvedOutput, { recursive: true });

    const logPath = path.join(applied.workRoot, WORK_DIR_NAME, 'agy_render.log');
    process.stderr.write(
      `[mtu-bridge] local render started (${path.basename(absInput)}, ${applied.updatedPages} pages, typically 25-90s)...\n`
    );
    cliRun = runMtuLocal({
      mtuDir,
      pyInfo,
      inputPath: absInput,
      outputPath: resolvedOutput,
      configObj: renderCfg,
      logPath,
    });

    if (!cliRun.ok) {
      console.error(JSON.stringify({ ok: false, stage: 'render', applied, render: renderApplied, cliRun }, null, 2));
      process.exit(1);
    }

    // 消除 manga-translator-ui 自动多套一层同名目录的套娃，使图片直落 <作品名>_<ID>-translated/001.png
    flattenNestedRenderOutput(resolvedOutput, path.basename(absInput.replace(/[\\/]+$/, '')));
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        stage: shouldRender ? 'apply+render' : 'apply',
        applied,
        render: renderApplied,
        outputDir: resolvedOutput,
        cliRun: cliRun
          ? { elapsedMs: cliRun.elapsedMs, logPath: cliRun.logPath, summaryTail: cliRun.summaryTail.slice(-8) }
          : null,
      },
      null,
      2
    )
  );
}

function printHelp() {
  console.log(`mtu-bridge.mjs — Manga Translator UI 零 API 批处理桥接工具

用法:
  node mtu-bridge.mjs doctor [--mtu-dir <dir>]
  node mtu-bridge.mjs config [--mtu-dir <dir>] [--target-lang CHS] [--use-gpu true|false] [--detector ctd|default] [--ocr mocr|48px] [--hybrid-ocr false] [--secondary-ocr mocr] [--yolo-obb true|false] [--export-psd false]
  node mtu-bridge.mjs extract --input <漫画目录或图片> [--mtu-dir <dir>] [--use-gpu true|false] [--detector ctd|default] [--ocr mocr|48px] [--hybrid-ocr true|false] [--pack-only]
  node mtu-bridge.mjs apply --input <漫画目录或图片> --translations <译文JSON> [--target-lang CHS] [--render] [--output <输出目录>] [--export-psd]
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

// 仅作为 CLI 直接执行时运行主入口（允许测试脚本 import 导出函数，并兼容 symlink/junction 调用）
if (isMainModule()) {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  switch (cmd) {
    case 'doctor':
      cmdDoctor(args);
      break;
    case 'config':
      cmdConfig(args);
      break;
    case 'extract':
      cmdExtract(args);
      break;
    case 'apply':
      cmdApply(args);
      break;
    default:
      printHelp();
      process.exit(cmd ? 1 : 0);
  }
}
