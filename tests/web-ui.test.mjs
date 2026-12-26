import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function extractLocaleEntries(filePath) {
  const source = fs.readFileSync(filePath, 'utf8');
  const entries = new Map();
  for (const match of source.matchAll(/^\s*'([^']+)'\s*:\s*'((?:\\.|[^'\\])*)'\s*,?\s*$/gm)) {
    entries.set(match[1], match[2]);
  }
  return entries;
}

function extractPlaceholders(value) {
  return Array.from(value.matchAll(/\{([a-zA-Z0-9_]+)\}/g), (m) => m[1]).sort();
}

test('三语文案词典键完全对称且占位符一致', () => {
  const zhCN = extractLocaleEntries(path.join(root, 'web/src/i18n/zh-CN.ts'));
  const zhHK = extractLocaleEntries(path.join(root, 'web/src/i18n/zh-HK.ts'));
  const en = extractLocaleEntries(path.join(root, 'web/src/i18n/en.ts'));

  assert.ok(zhCN.size > 150, `预期文案键不少于 150 条，实际 ${zhCN.size}`);
  const cnKeys = Array.from(zhCN.keys()).sort();
  assert.deepEqual(Array.from(zhHK.keys()).sort(), cnKeys, 'zh-HK 文案键与 zh-CN 不一致');
  assert.deepEqual(Array.from(en.keys()).sort(), cnKeys, 'en 文案键与 zh-CN 不一致');

  for (const key of cnKeys) {
    const cnVal = zhCN.get(key) ?? '';
    const hkVal = zhHK.get(key) ?? '';
    const enVal = en.get(key) ?? '';
    assert.ok(cnVal.trim().length > 0, `zh-CN 键 ${key} 为空`);
    assert.ok(hkVal.trim().length > 0, `zh-HK 键 ${key} 为空`);
    assert.ok(enVal.trim().length > 0, `en 键 ${key} 为空`);
    assert.deepEqual(
      extractPlaceholders(hkVal),
      extractPlaceholders(cnVal),
      `zh-HK 键 ${key} 占位符与 zh-CN 不一致`
    );
    assert.deepEqual(
      extractPlaceholders(enVal),
      extractPlaceholders(cnVal),
      `en 键 ${key} 占位符与 zh-CN 不一致`
    );
  }
});

test('生产构建产物 dist/index.html 存在且非空', () => {
  const indexHtml = path.join(root, 'web/dist/index.html');
  assert.ok(fs.existsSync(indexHtml), '缺少 web/dist/index.html');
  const html = fs.readFileSync(indexHtml, 'utf8');
  assert.ok(html.includes('<div id="root"></div>'), '入口缺少 root 挂载节点');
  assert.ok(html.includes('/assets/'), '入口未引用编译后的静态资源');
});
