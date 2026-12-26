import assert from 'node:assert/strict';
import test from 'node:test';
import { boundedResponse } from '../web/lib/bounded-response.mjs';
import { fitFileName, nameGraphemes } from '../web/lib/file-name-display.mjs';
import { paginateItems } from '../web/lib/pagination.mjs';
import { renameProtection, splitFileName, validRename } from '../web/lib/rename-protection.mjs';
import { GiB, MB, MiB, formatExactSizeInput, parseSizeInput } from '../web/lib/size-input.mjs';
import { progressPercent, progressValue } from '../web/lib/task-progress.mjs';
import { THEME_STORAGE_KEY, initialTheme } from '../web/lib/theme.mjs';

test('未知进度和零进度分别显示，已知数值限制在 0 至 100', () => {
  for (const value of [undefined, null, NaN, Infinity]) assert.equal(progressPercent(value), '—');
  assert.equal(progressPercent(0), '0%');
  assert.equal(progressValue(-1), 0);
  assert.equal(progressPercent(140), '100%');
});

test('长文件名保留复合扩展名，中文和 emoji 按字素截断', () => {
  const cluster = 'e\u0301👨‍👩‍👧‍👦🇭🇰';
  assert.equal(nameGraphemes(cluster).length, 3);
  const measure = value => nameGraphemes(value).length;
  const name = '资料包' + cluster.repeat(6) + '.tar.gz';
  const label = fitFileName(name, false, 14, measure);
  assert.ok(measure(label) <= 14);
  assert.ok(label.endsWith('.tar.gz'));
  for (const glyph of nameGraphemes(label.replace('…', ''))) {
    assert.ok(nameGraphemes(name).includes(glyph));
  }
  assert.equal(fitFileName(name, false, 0, measure), '');
  assert.equal(fitFileName(name, false, 80, measure), name);
});

test('改名提示区分点文件、目录和扩展名变更', () => {
  assert.equal(splitFileName('.env').extension, '');
  assert.equal(splitFileName('data.2026', true).extension, '');
  assert.equal(renameProtection('a.tar.xz', 'b', false).safeName, 'b.tar.xz');
  for (const candidate of ['', '..', 'a/b', 'a\\b', '.zip']) {
    assert.equal(validRename(candidate, 'a.zip', false), false);
  }
});

test('容量输入区分十进制和二进制，精确字节值可以往返', () => {
  assert.equal(parseSizeInput('50 MB').bytes, 50 * MB);
  assert.equal(parseSizeInput('50 MiB').bytes, 50 * MiB);
  assert.equal(parseSizeInput('20 GiB').bytes, 20 * GiB);
  assert.equal(parseSizeInput('8 bytes').bytes, 8);
  for (const n of [1, 1025, 50000000, 2.5 * MiB, 20 * GiB, Number.MAX_SAFE_INTEGER]) {
    assert.equal(parseSizeInput(formatExactSizeInput(n)).bytes, n);
  }
});

test('拒绝负数、溢出、速率和未知单位', () => {
  for (const raw of ['-1 GB', '1e3', '9007199254740992 B', '5 MB/s', '2 constructor']) {
    assert.equal(parseSizeInput(raw).ok, false);
  }
});

test('分页可处理空队列和删除最后一项后的越界页', () => {
  assert.equal(paginateItems([], 4, 10).start, 0);
  assert.deepEqual(paginateItems([1, 2, 3], 3, 2).items, [3]);
  assert.equal(paginateItems([1], NaN, 0).page, 1);
});

test('小响应按实际接收字节限长，并拒绝截断', async () => {
  await assert.rejects(boundedResponse(new Response('中文'), 5), { code: 'too_large' });
  const short = new Response('abc', { headers: { 'content-length': '4' } });
  await assert.rejects(boundedResponse(short, 4), { code: 'incomplete' });
  assert.equal((await boundedResponse(new Response('abcd'), 4)).byteLength, 4);
});

test('主题使用下载器独立键，无浏览器存储时有默认值', () => {
  assert.equal(THEME_STORAGE_KEY, 'nfm-downloader-theme');
  assert.equal(initialTheme(), 'light');
});
