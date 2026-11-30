#!/usr/bin/env node
/**
 * 离线单元测试：验证 Pixiv URL/ID 解析、目录名清洗、页码命名和脱敏逻辑
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  buildWorkPaths,
  parsePixivTarget,
  sanitizeName,
  formatPageFileName,
  maskSecret,
  resolveProxy,
} from './pixiv-fetch.mjs';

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

console.log('ALL PIXIV UNIT TESTS PASSED');
