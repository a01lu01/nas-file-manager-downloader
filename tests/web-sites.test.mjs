import assert from 'node:assert/strict';
import test from 'node:test';
import { api } from '../web/src/api/client.ts';
import {
  detectCookieSite, extractSiteCookies, optionalCookie, siteName, validSites, visibleSites,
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
  assert.deepEqual(visibleSites(sites, [hidden.key]), sites);
  assert.deepEqual(visibleSites(sites, [], { another: 3 }), sites);
  assert.deepEqual(visibleSites(sites, [], { another: 0, retired: 7 }), [gallery]);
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

test('full-browser cookie extraction splits supported sites and strips unrelated domains locally', async (t) => {
  t.mock.method(globalThis, 'fetch', assert.fail);
  const future = 1893456000;
  const raw = [
    '\uFEFF# Netscape HTTP Cookie File',
    `#HttpOnly_.GALLERY.EXAMPLE\ttrue\t/\ttrue\t${future}.5\tauth\ttoken==`,
    `www.gallery.example\tfalse\t/\tFALSE\t-1\ttwid\t"u=42"`,
    `.another.example\tTRUE\t/\tTRUE\t${future * 1000}\tsid\tval=1`,
    '.bank.invalid\tTRUE\t/\tTRUE\t0\tsecret\tnever-upload',
    '.gallery.example\tTRUE\t/\tTRUE\t100\told\texpired',
  ].join('\r\n');
  const res = await extractSiteCookies(file(raw), sites, undefined, 1700000000);
  assert.equal(res.error, undefined);
  assert.equal(res.ignoredCount, 1);
  assert.equal(res.expiredCount, 1);
  assert.equal(res.matches.length, 2);
  const first = res.matches.find((m) => m.site === 'example');
  const second = res.matches.find((m) => m.site === 'another');
  assert.equal(first.entries, 2);
  assert.equal(second.entries, 1);
  const firstText = await first.file.text();
  assert.ok(firstText.includes('token=='));
  assert.ok(firstText.includes('"u=42"'));
  assert.ok(!firstText.includes('bank.invalid'));
  assert.ok(!firstText.includes('never-upload'));
  assert.ok(!firstText.includes('another.example'));
});

test('full-browser cookie extraction supports JSON array format and rejects invalid chars', async () => {
  const payload = JSON.stringify([
    { domain: '.gallery.example', hostOnly: false, path: '/', secure: true, httpOnly: true, expirationDate: 1893456000.2, name: 'k', value: 'v=1==' },
    { domain: '.unrelated.invalid', path: '/', name: 'drop', value: 'secret' },
  ]);
  const res = await extractSiteCookies(new File([payload], 'cookies.json'), sites, undefined, 1700000000);
  assert.equal(res.error, undefined);
  assert.equal(res.ignoredCount, 1);
  assert.equal(res.matches.length, 1);
  assert.equal(res.matches[0].site, 'example');
  const out = await res.matches[0].file.text();
  assert.ok(out.includes('v=1=='));
  assert.ok(!out.includes('unrelated.invalid'));

  const badVal = file('.gallery.example\tTRUE\t/\tTRUE\t0\tk\ta;b');
  assert.deepEqual(await extractSiteCookies(badVal, sites, undefined, 1700000000), {
    error: 'invalid_cookie_chars',
  });
  const noMatch = file('.unrelated.invalid\tTRUE\t/\tTRUE\t0\tk\tv');
  assert.deepEqual(await extractSiteCookies(noMatch, sites, undefined, 1700000000), {
    error: 'no_supported_site_cookies',
  });
});
