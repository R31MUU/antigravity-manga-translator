#!/usr/bin/env node
/**
 * 离线单元测试：验证整话打包、两种译文格式回填、skip_font_scaling 重置与旧 TXT 自动隔离
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  IMAGE_EXTS,
  buildExtractConfig,
  buildInlinePayload,
  buildMtuLocalArgs,
  buildRenderConfig,
  createExtractTempOutputDir,
  findGlossaryPath,
  flattenNestedRenderOutput,
  inspectWorkProject,
  listWorkImages,
  resolveDefaultRenderOutput,
  packBatchSource,
  applyTranslationsToProject,
} from './mtu-bridge.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const bridgeScript = path.join(__dirname, 'mtu-bridge.mjs');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mtu-bridge-test-'));
try {
  const jsonDir = path.join(tmpRoot, 'manga_translator_work', 'json');
  const origTxtDir = path.join(tmpRoot, 'manga_translator_work', 'originals');
  fs.mkdirSync(jsonDir, { recursive: true });
  fs.mkdirSync(origTxtDir, { recursive: true });

  // 构造 2 页模拟的 manga-translator-ui 工程 JSON
  const p1Img = path.join(tmpRoot, '001.jpg');
  const p2Img = path.join(tmpRoot, '002.jpg');
  fs.writeFileSync(p1Img, 'raw1');
  fs.writeFileSync(p2Img, 'raw2');
  const p1Json = path.join(jsonDir, '001_translations.json');
  const p2Json = path.join(jsonDir, '002_translations.json');

  fs.writeFileSync(
    p1Json,
    JSON.stringify(
      {
        [p1Img]: {
          original_width: 1200,
          original_height: 1800,
          skip_font_scaling: true,
          regions: [
            { text: 'おい、待てよ！', translation: '', direction: 'v', font_size: 42, lines: [[[0, 0]]] },
            { text: 'なんだと！？', translation: '旧译文', translation_raw: '旧译文', direction: 'v', font_size: 38 },
          ],
        },
      },
      null,
      2
    ),
    'utf8'
  );

  fs.writeFileSync(
    p2Json,
    JSON.stringify(
      {
        [p2Img]: {
          original_width: 1200,
          original_height: 1800,
          skip_font_scaling: true,
          regions: [
            { texts: ['行くぞ、', '相棒！'], translation: '', direction: 'h' },
          ],
        },
      },
      null,
      2
    ),
    'utf8'
  );

  // 放置会干扰 load_text 的原文 TXT 与新版 JSON 副文件
  const origTxt = path.join(origTxtDir, '001_original.txt');
  const origJson = path.join(origTxtDir, '001_original.json');
  fs.writeFileSync(origTxt, 'dummy original txt', 'utf8');
  fs.writeFileSync(origJson, '{"dummy": true}', 'utf8');

  // 1. 验证整话打包
  const packed = packBatchSource(tmpRoot);
  assert.equal(packed.pageCount, 2);
  assert.equal(packed.regionCount, 3);
  const sourceDoc = JSON.parse(fs.readFileSync(packed.batchSourcePath, 'utf8'));
  assert.equal(sourceDoc.pages[0].page, '001.jpg');
  assert.equal(sourceDoc.pages[0].items[0].src, 'おい、待てよ！');
  assert.equal(sourceDoc.pages[0].items[1].existing_dst, '旧译文');
  assert.equal(sourceDoc.pages[1].items[0].src, '行くぞ、\n相棒！');

  const bridgeCli = (...args) => spawnSync(process.execPath, [bridgeScript, ...args], { encoding: 'utf8', windowsHide: true });
  const single = bridgeCli('extract', '--input', p1Img, '--pack-only');
  assert.equal(single.status, 0, single.stderr);
  const singlePack = JSON.parse(single.stdout);
  assert.deepEqual(JSON.parse(fs.readFileSync(singlePack.batchSourcePath)).pages.map(p => p.page), ['001.jpg']);
  assert.notEqual(singlePack.batchSourcePath, packed.batchSourcePath);

  const noJsonDir = path.join(tmpRoot, 'no-project');
  fs.mkdirSync(noJsonDir);
  fs.writeFileSync(path.join(noJsonDir, '001.jpg'), 'raw');
  const missingPack = bridgeCli('extract', '--input', noJsonDir, '--pack-only');
  assert.equal(missingPack.status, 1);
  assert.deepEqual(JSON.parse(missingPack.stderr).missingPages, ['001.jpg']);

  const incomplete = path.join(tmpRoot, 'incomplete.json');
  fs.writeFileSync(incomplete, JSON.stringify({ '001.jpg': { 0: '部分译文' } }));
  const originalBytes = fs.readFileSync(p1Json);
  const partial = bridgeCli('apply', '--input', tmpRoot, '--translations', incomplete);
  assert.equal(partial.status, 1);
  const rejected = JSON.parse(partial.stderr).applied;
  assert.equal(rejected.expectedRegions, 3);
  assert.equal(rejected.missedRegionsCount, 2);
  assert.equal(rejected.updatedPages, 0);
  assert.deepEqual(fs.readFileSync(p1Json), originalBytes);
  assert.ok(fs.existsSync(origTxt));

  // 2. 验证译文回填 + 旧 TXT 隔离 + skip_font_scaling 重置
  const transPath = path.join(tmpRoot, 'manga_translator_work', 'agy_batch_translated.json');
  fs.writeFileSync(
    transPath,
    JSON.stringify(
      {
        pages: [
          {
            page: '001.jpg',
            items: [
              { id: 0, dst: '喂，等等！' },
              { id: 1, dst: '你说什么！？' },
            ],
          },
          {
            page: '002.jpg',
            items: [{ id: 0, dst: '走吧，\n搭档！' }],
          },
        ],
      },
      null,
      2
    ),
    'utf8'
  );

  const applied = applyTranslationsToProject({
    inputPath: tmpRoot,
    translationsPath: transPath,
    targetLang: 'CHS',
    fontFamily: 'LXGW Marker Gothic',
  });

  assert.equal(applied.expectedPages, 2);
  assert.equal(applied.expectedRegions, 3);
  assert.equal(applied.updatedPages, 2);
  assert.equal(applied.updatedRegions, 3);
  assert.equal(applied.missedRegionsCount, 0);
  assert.equal(applied.unmatchedPages.length, 0);
  assert.equal(applied.quarantinedTxtCount, 2);
  assert.equal(fs.existsSync(origTxt), false, '旧原文 TXT 应已被移出隔离');
  assert.equal(fs.existsSync(origJson), false, '旧原文 JSON 副文件应已被移出隔离');

  const p1After = JSON.parse(fs.readFileSync(p1Json, 'utf8'))[p1Img];
  assert.equal(p1After.skip_font_scaling, false);
  assert.equal(p1After.regions[0].translation, '喂，等等！');
  assert.equal(p1After.regions[0].target_lang, 'CHS');
  assert.equal(p1After.regions[0].font_family, 'LXGW Marker Gothic', '应强制同步配置的中文字体');
  assert.equal(p1After.regions[0].font_size, 42, '原有排版元数据应保留');
  assert.equal(p1After.regions[1].translation, '你说什么！？');
  assert.equal('translation_raw' in p1After.regions[1], false, '残留 translation_raw 应被清除');

  const p2After = JSON.parse(fs.readFileSync(p2Json, 'utf8'))[p2Img];
  assert.equal(p2After.regions[0].translation, '走吧，\n搭档！');

  // 3. 验证 detector/ocr 引擎配置生成与覆盖优先级
  const cfgFromLocal = buildExtractConfig({
    baseCfg: { detector: { detector: 'default', use_yolo_obb: true }, ocr: { ocr: '48px', use_hybrid_ocr: false } },
    localCfg: { detector: 'ctd', ocr: 'mocr', useHybridOcr: false },
    args: {},
    useGpu: true,
  });
  assert.equal(cfgFromLocal.extractCfg.detector.detector, 'ctd');
  assert.equal(cfgFromLocal.extractCfg.ocr.ocr, 'mocr');
  assert.equal(cfgFromLocal.extractCfg.translator.translator, 'none');
  assert.equal(cfgFromLocal.extractCfg.cli.export_from_local_json, false);

  const cfgOverride = buildExtractConfig({
    baseCfg: { detector: { detector: 'default' }, ocr: { ocr: '48px' } },
    localCfg: { detector: 'ctd', ocr: 'mocr' },
    args: { ocr: '48px', 'hybrid-ocr': 'true', 'secondary-ocr': 'mocr' },
    useGpu: true,
  });
  assert.equal(cfgOverride.extractCfg.detector.detector, 'ctd');
  assert.equal(cfgOverride.extractCfg.ocr.ocr, '48px');
  assert.equal(cfgOverride.extractCfg.ocr.use_hybrid_ocr, true);
  assert.equal(cfgOverride.extractCfg.ocr.secondary_ocr, 'mocr');

  // 4. 验证小篇幅内联原文与超长回退保护
  const inlineHit = buildInlinePayload({
    batchSourcePath: packed.batchSourcePath,
    glossaryPath: packed.glossaryPath,
    maxChars: 4200,
  });
  assert.equal(inlineHit.inlined, true);
  assert.equal(inlineHit.inlineSource.pages.length, 2);
  assert.equal(inlineHit.inlineSource.pages[0].items[0].src, 'おい、待てよ！');

  const inlineTooLarge = buildInlinePayload({
    batchSourcePath: packed.batchSourcePath,
    glossaryPath: packed.glossaryPath,
    maxChars: 20,
  });
  assert.equal(inlineTooLarge.inlined, false);
  assert.equal(inlineTooLarge.reason, 'too_large');

  // 5. 验证渲染排版预设构造
  const { renderCfg } = buildRenderConfig({
    baseCfg: { render: { font_family: 'Arial Unicode MS', stroke_width: 0.07 } },
    localCfg: {
      render: {
        fontFamily: 'LXGW Marker Gothic',
        layoutMode: 'balloon_fill',
        centerTextInBubble: true,
        optimizeLineBreaks: true,
        removeLinebreakPunctuation: true,
        lineSpacing: 1.08,
        letterSpacing: 1.0,
        strokeWidth: 0.06,
      },
    },
    args: {},
    useGpu: true,
    exportPsd: false,
    targetLang: 'CHS',
  });
  assert.equal(renderCfg.render.font_family, 'LXGW Marker Gothic');
  assert.equal(renderCfg.render.optimize_line_breaks, true);
  assert.equal(renderCfg.render.remove_linebreak_punctuation, true);
  assert.equal(renderCfg.render.line_spacing, 1.08);
  assert.equal(renderCfg.render.stroke_width, 0.06);

  // 6. 验证规范路径推导（原图 -> 中文翻译）、祖父目录 glossary 查找与套娃扁平化
  const layoutRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mtu-layout-test-'));
  try {
    const authorDir = path.join(layoutRoot, '赤橙セイ_533769');
    const rawWork = path.join(authorDir, '原图', 'セクスアリス222_133984378');
    fs.mkdirSync(rawWork, { recursive: true });
    const authorGlossary = path.join(authorDir, 'glossary.json');
    fs.writeFileSync(authorGlossary, '{"terms":{}}', 'utf8');

    assert.equal(findGlossaryPath(rawWork), authorGlossary);
    const outDir = resolveDefaultRenderOutput(rawWork);
    assert.equal(outDir, path.join(authorDir, '中文翻译', 'セクスアリス222_133984378-translated'));

    // 模拟 manga-translator-ui 生成套娃子目录并验证自动扁平化
    const nested = path.join(outDir, 'セクスアリス222_133984378');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, '001.png'), 'img1', 'utf8');
    const flattened = flattenNestedRenderOutput(outDir, 'セクスアリス222_133984378');
    assert.equal(flattened, true);
    assert.equal(fs.existsSync(path.join(outDir, '001.png')), true);
    assert.equal(fs.existsSync(nested), false);

    // 7. 验证 extract 阶段使用独立临时输出目录，不会在原图目录旁留下空 -translated 文件夹
    const tempOut = createExtractTempOutputDir();
    try {
      assert.equal(fs.existsSync(tempOut), true);
      assert.equal(tempOut.startsWith(os.tmpdir()), true);
      const cliArgs = buildMtuLocalArgs({
        pyInfo: { prefixArgs: [] },
        inputPath: rawWork,
        outputPath: tempOut,
        configPath: path.join(os.tmpdir(), 'dummy.json'),
      });
      const oIdx = cliArgs.indexOf('-o');
      assert.notEqual(oIdx, -1);
      assert.equal(cliArgs[oIdx + 1], tempOut);
      assert.equal(fs.existsSync(`${rawWork}-translated`), false);
    } finally {
      fs.rmSync(tempOut, { recursive: true, force: true });
    }
    assert.equal(fs.existsSync(tempOut), false);
  } finally {
    fs.rmSync(layoutRoot, { recursive: true, force: true });
  }

  // 8. 验证 inspectWorkProject 完整性判定与回填写入数量核对
  const inspectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtu-inspect-test-'));
  try {
    const inspectJsonDir = path.join(inspectDir, 'manga_translator_work', 'json');
    fs.mkdirSync(inspectJsonDir, { recursive: true });
    fs.writeFileSync(path.join(inspectDir, '001.png'), 'raw1', 'utf8');
    fs.writeFileSync(path.join(inspectDir, '002.png'), 'raw2', 'utf8');
    fs.writeFileSync(
      path.join(inspectJsonDir, '001_translations.json'),
      JSON.stringify({ [path.join(inspectDir, '001.png')]: { regions: [{ text: 'テスト', translation: '' }] } }),
      'utf8'
    );
    // 缺 002 工程 JSON 时应判为不完整
    const missingRes = inspectWorkProject(inspectDir);
    assert.equal(missingRes.complete, false);
    assert.deepEqual(missingRes.missingPages, ['002.png']);

    // 截断损坏的 002 工程 JSON 应判为不完整并记录 invalidPages
    fs.writeFileSync(path.join(inspectJsonDir, '002_translations.json'), '{"broken":', 'utf8');
    const brokenRes = inspectWorkProject(inspectDir);
    assert.equal(brokenRes.complete, false);
    assert.equal(brokenRes.invalidPages.length, 1);
    assert.equal(brokenRes.invalidPages[0].page, '002.png');

    // 修复 002 为合法空气泡工程后应判为完整且统计真实气泡数为 1
    fs.writeFileSync(
      path.join(inspectJsonDir, '002_translations.json'),
      JSON.stringify({ [path.join(inspectDir, '002.png')]: { regions: [] } }),
      'utf8'
    );
    const okRes = inspectWorkProject(inspectDir);
    assert.equal(okRes.complete, true);
    assert.equal(okRes.regionCount, 1);

    // 清空 001 的 regions 后提交原本有效的译文，applyTranslationsToProject 应报告 0 写入和 1 个未命中气泡
    fs.writeFileSync(
      path.join(inspectJsonDir, '001_translations.json'),
      JSON.stringify({ [path.join(inspectDir, '001.png')]: { regions: [] } }),
      'utf8'
    );
    const transMissingPath = path.join(inspectDir, 'trans.json');
    fs.writeFileSync(
      transMissingPath,
      JSON.stringify({ pages: [{ page: '001.png', items: [{ id: 0, dst: '测试' }] }] }),
      'utf8'
    );
    const zero = bridgeCli('extract', '--input', inspectDir, '--pack-only');
    assert.equal(zero.status, 0, zero.stderr);
    assert.equal(JSON.parse(zero.stdout).regionCount, 0);
    const partialApply = applyTranslationsToProject({ inputPath: inspectDir, translationsPath: transMissingPath });
    assert.equal(partialApply.expectedRegions, 0);
    assert.equal(partialApply.updatedRegions, 0);
    assert.equal(partialApply.missedRegionsCount, 1);

    // 9. CLI 回归：apply 传入不存在的气泡 ID（写入 0 个）必须返回非 0 退出码与 ok:false
    const applyCliFail = spawnSync(
      process.execPath,
      [bridgeScript, 'apply', '--input', inspectDir, '--translations', transMissingPath],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(applyCliFail.status, 1, `存在未命中气泡时 CLI apply 应失败: stdout=${applyCliFail.stdout}`);
    const applyFailJson = JSON.parse(applyCliFail.stderr || applyCliFail.stdout);
    assert.equal(applyFailJson.ok, false);
    assert.equal(applyFailJson.applied.updatedRegions, 0);
    assert.equal(applyFailJson.applied.missedRegionsCount, 1);

    // 恢复 001 的气泡后再次 CLI apply 应成功
    fs.writeFileSync(
      path.join(inspectJsonDir, '001_translations.json'),
      JSON.stringify({ [path.join(inspectDir, '001.png')]: { regions: [{ text: 'テスト', translation: '' }] } }),
      'utf8'
    );
    const applyCliOk = spawnSync(
      process.execPath,
      [bridgeScript, 'apply', '--input', inspectDir, '--translations', transMissingPath],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(applyCliOk.status, 0, applyCliOk.stderr);
    assert.equal(JSON.parse(applyCliOk.stdout).ok, true);

    // 统一图片枚举支持 .gif/.tiff/.png
    assert.equal(IMAGE_EXTS.has('.gif'), true);
    fs.writeFileSync(path.join(inspectDir, '003.gif'), 'gif-bytes', 'utf8');
    fs.writeFileSync(path.join(inspectDir, '004.tiff'), 'tiff-bytes', 'utf8');
    assert.deepEqual(listWorkImages(inspectDir), ['001.png', '002.png', '003.gif', '004.tiff']);
  } finally {
    fs.rmSync(inspectDir, { recursive: true, force: true });
  }

  console.log('ALL TESTS PASSED:', { packed, applied, engine: cfgFromLocal.engine, inlineChars: inlineHit.chars });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
