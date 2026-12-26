import assert from 'node:assert/strict';
import test from 'node:test';
import { api } from '../web/src/api/client.ts';
import {
  detectCookieSite, optionalCookie, siteName, validSites, visibleSites,
} from '../web/src/utils/sites.ts';

const gallery = {
  key: 'example', label: 'Example Gallery', kinds: ['project', 'album'], media: ['photo'],
  default_visible: true, cookie_domains: ['gallery.example', 'www.gallery.example'],
  cookie_required: ['album'], examples: ['https://gallery.example/p/1'],
};
const hidden = {
  ...gallery, key: 'another', label: 'Another Gallery', default_visible: false,
  cookie_domains: ['another.example'], examples: [],
};
const sites = [gallery, hidden];
const file = (text) => new File([text], 'unrelated-file-name.txt');
const cookie = (host) => host + '\tTRUE\t/\tTRUE\t0\tsession\tfixture';

test('site capabilities drive display, visibility, and authorization options', () => {
  assert.ok(validSites(sites));
  assert.ok(!validSites([gallery, gallery]));
  assert.ok(!validSites([{ ...gallery, key: '../other' }]));
  assert.ok(!validSites([{ ...gallery, cookie_domains: [] }]));
  assert.ok(!validSites([{ ...gallery, cookie_required: ['account'] }]));
  assert.deepEqual(visibleSites(sites), [gallery]);
  assert.deepEqual(visibleSites(sites, true), sites);
  assert.deepEqual(visibleSites(sites, false, [hidden.key]), sites);
  assert.equal(siteName(sites, 'another'), hidden.label);
  assert.equal(siteName(sites, 'legacy'), 'legacy');
  assert.ok(optionalCookie(gallery, 'project'));
  assert.ok(!optionalCookie(gallery, 'album'));
  assert.ok(!optionalCookie({ ...gallery, cookie_domains: [] }, 'project'));
});

test('preview validates site, kind, authorization and media against the server catalog', async (t) => {
  const good = {
    row: 1, site: 'another', kind: 'album', status: 'pending', auth: 'cookie',
    target: '', output: 'folder', media: ['photo'],
  };
  let row = good;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ results: [row] }));
  const resolve = () => api.resolve([{ url: 'https://another.example/album' }], sites);
  assert.deepEqual((await resolve()).results[0], good);
  for (const change of [
    { site: 'missing' }, { kind: 'post' }, { auth: 'public' }, { media: ['video'] },
  ]) {
    row = { ...good, ...change };
    await assert.rejects(resolve(), { code: 'invalid_response' });
  }
});

test('cookie detection stays local and handles BOM, HttpOnly, case and hidden sites', async (t) => {
  t.mock.method(globalThis, 'fetch', assert.fail);
  const input = file('\uFEFF# Netscape HTTP Cookie File\r\n#HttpOnly_' + cookie('.GALLERY.EXAMPLE') +
    '\r\n' + cookie('.www.gallery.example'));
  assert.deepEqual(await detectCookieSite(input, sites), { site: gallery.key });
  assert.deepEqual(await detectCookieSite(file(cookie('.another.example')), sites), { site: hidden.key });
  assert.deepEqual(await detectCookieSite(input, sites, hidden.key), { error: 'unrelated_domain' });
});

test('cookie detection rejects mixed, ambiguous, malformed and oversized inputs', async () => {
  const normal = cookie('.gallery.example');
  for (const other of ['.another.example', '.other.gallery.example', '.gallery.example.evil.example']) {
    const mixed = file(normal + '\n' + cookie(other).replace('\t0\t', '\t1\t'));
    assert.deepEqual(await detectCookieSite(mixed, sites), { error: 'unrelated_domain' });
  }
  const overlap = [gallery, { ...hidden, cookie_domains: gallery.cookie_domains }];
  assert.deepEqual(await detectCookieSite(file(normal), overlap), { error: 'ambiguous_cookie_site' });
  assert.deepEqual(await detectCookieSite(file(normal), overlap, 'example'), { site: 'example' });
  for (const text of ['', '# comment', normal + '\ninvalid', Uint8Array.of(255)]) {
    assert.deepEqual(await detectCookieSite(file(text), sites), { error: 'invalid_cookie_file' });
  }
  assert.deepEqual(await detectCookieSite(file('a'.repeat(512 * 1024 + 1)), sites),
    { error: 'file_too_large' });
});
