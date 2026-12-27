import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyRange, rangeIssue, todayIn } from '../web/src/utils/dateRange.ts';
import { api, restoreWaiting, saveSettings } from '../web/src/api/client.ts';
import {
  accountRange, accountUpdates, approvalChanged, createDraft, editDraft, entryFor,
  matchDrafts, mergeReceipt, parseLinks, preflight, ready,
} from '../web/src/utils/gallery.ts';
import { bpsToInput, parseRateInput, summarizeCounts, taskProgress } from '../web/src/utils/format.ts';
import { boundedPage, debouncedRequest, latestRequest } from '../web/src/utils/requests.ts';

const account = {
  row: 1, site: 'x', kind: 'account', status: 'pending', auth: 'cookie',
  target: '', media: ['photo', 'video'], mode: 'all', output: 'folder',
};
const project = {
  row: 1, site: 'artstation', kind: 'project', status: 'pending', auth: 'public',
  target: 'Gallery', media: ['photo'], output: 'folder',
};
const gallery = 'https://www.artstation.com/artwork/Example';
const profile = 'https://x.com/example/media';
const json = (data, status = 200) => Response.json(data, { status });

test('failed date preflight cannot discard the account range or broaden media types', async () => {
  const draft = createDraft({ rawUrl: profile, row: 3 }, account, 'New', 'zip');
  const edited = editDraft(draft, {
    mode: 'range', media: ['photo'], start: '2025-02-01', end: '2025-01-01',
  });
  assert.equal(ready(edited), false);
  const [invalid] = await preflight([edited], async () => ({
    results: [{ row: 1, error: 'invalid_range' }],
  }));
  assert.equal(ready(invalid), false);
  assert.equal(entryFor(invalid).mode, 'range');
  assert.deepEqual(entryFor(invalid).media, ['photo']);
  assert.deepEqual(await preflight([invalid], assert.fail), [invalid]);
  const [fixed] = await preflight([editDraft(invalid, { end: '2025-03-01' })], async (entries) => {
    assert.deepEqual(entries, [{
      request_key: draft.requestKey, url: profile, target_subdir: '', auth: 'cookie',
      mode: 'range', start: '2025-02-01', end: '2025-03-01',
      timezone: 'Asia/Shanghai', media: ['photo'],
    }]);
    return { results: [{ ...account, mode: 'range', media: ['photo'] }] };
  });
  assert.equal(ready(fixed), true);
});

test('editing the pasted list keeps each existing range and only initializes new links', async () => {
  const draft = createDraft({ rawUrl: profile, row: 1 }, account, '', 'folder');
  const edited = editDraft(draft, {
    mode: 'range', media: ['photo'], start: '2025-01-01', end: '2025-02-01',
  });
  const links = parseLinks([gallery, '', profile, profile].join('\n'));
  const drafts = await preflight(matchDrafts(links, [edited]), async (entries) => {
    assert.deepEqual(entries, [{ url: gallery }, entryFor(edited), { url: profile }]);
    return { results: [project, { ...account, mode: 'range', row: 2 }, { ...account, row: 3 }] };
  });
  assert.equal(drafts[1].requestKey, draft.requestKey);
  assert.equal(drafts[1].mode, 'range');
  assert.equal(drafts[1].row, 3);
  assert.notEqual(drafts[2].requestKey, draft.requestKey);
});

test('bulk edits never re-admit rejected rows, including duplicates, and preserve source lines', async () => {
  const lines = parseLinks([gallery, '', gallery, profile].join('\n'));
  const wait = { ...account, row: 3, status: 'paused', reason: 'credential_required' };
  const duplicate = { ...project, row: 2, status: undefined, error: 'duplicate' };
  const drafts = [project, duplicate, wait].map((result, i) =>
    createDraft(lines[i], result, '', 'folder'));
  const changed = drafts.map((d) => editDraft(d, {
    auth: 'cookie', targetSubdir: 'Other', outputFormat: 'zip',
  }, true));
  const checked = await preflight(changed, async (entries) => {
    assert.equal(entries.length, 2);
    assert.equal(entries[0].auth, 'cookie');
    return { results: [{ ...project, auth: 'cookie' }, { ...wait, row: 2 }] };
  });
  assert.deepEqual(checked.filter(ready).map((r) => r.row), [1, 4]);
  const receipt = mergeReceipt(checked, [
    { row: 1, task_id: 'first' }, { row: 2, task_id: 'last', status: 'paused' },
  ]);
  assert.deepEqual(receipt.map(({ result }) => [result.row, result.error || result.task_id]),
    [[1, 'first'], [3, 'duplicate'], [4, 'last']]);
  assert.equal(approvalChanged(checked, [checked[0], checked[1], { ...checked[2], resolved: account }]), true);
  const corrected = editDraft(checked[1], { targetSubdir: 'Explicit' });
  const [valid] = await preflight([corrected], async () => ({ results: [project] }));
  assert.equal(ready(valid), true);
});

test('editing one row cannot approve a change to a different row or pause reason', () => {
  const invalid = createDraft({ rawUrl: gallery, row: 1 },
    { ...project, status: undefined, error: 'invalid_directory' }, '', 'folder');
  const fixed = editDraft(invalid, { targetSubdir: 'Art' });
  const accepted = { ...fixed, dirty: false, resolved: { ...project, target: 'Art' } };
  const waiting = createDraft({ rawUrl: profile, row: 2 },
    { ...account, status: 'paused', reason: 'system' }, '', 'folder');
  const before = [fixed, waiting];
  assert.equal(approvalChanged(before, [accepted, waiting]), false);
  for (const resolved of [
    account, { ...account, status: 'paused', reason: 'credential_required' },
    { row: 2, error: 'invalid_range' },
  ]) {
    assert.equal(approvalChanged(before, [accepted, { ...waiting, resolved }]), true);
  }
});

test('debounced edits cancel pending timers and late preflight responses', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sites = [{ key: project.site, kinds: [project.kind], media: project.media,
    cookie_domains: ['www.artstation.com'], cookie_required: [] }];
  const checks = debouncedRequest(300);
  let release, pending;
  const fetch = t.mock.method(globalThis, 'fetch', () => new Promise((done) => { release = done; }));
  const run = (signal) => { pending = api.resolve([{ url: gallery }], sites, signal); };
  checks.schedule(run);
  t.mock.timers.tick(299);
  checks.schedule(run);
  t.mock.timers.tick(299);
  assert.equal(fetch.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(fetch.mock.callCount(), 1);
  checks.cancel();
  assert.ok(fetch.mock.calls[0].arguments[1].signal.aborted);
  release(json({ results: [project] }));
  await assert.rejects(pending, { name: 'AbortError' });
  checks.schedule(run);
  checks.cancel();
  t.mock.timers.tick(300);
  assert.equal(fetch.mock.callCount(), 1);
});

test('progress counts verified and published files once and keeps unknown totals indeterminate', () => {
  const counts = { verified: 18, published: 4, skipped: 3, failed: 1 };
  assert.deepEqual(taskProgress({ counts, expected_items: 50 }), {
    saved: 4, downloaded: 22, existing: 3, failed: 1, expected: 50, pct: 50,
  });
  for (const expected_items of [undefined, null, 0, Infinity]) {
    assert.equal(taskProgress({ counts, expected_items }).pct, null);
  }
  assert.equal(taskProgress({ counts: { verified: 249 }, expected_items: 250 }).pct, 99);
  assert.equal(taskProgress({ counts: { published: 250 }, expected_items: 250 }).pct, 100);
});

test('account range uses the existing source, and retries reuse the original request keys', async (t) => {
  const range = accountRange(9, '2025-01-01', '2025-01-03', 'Asia/Shanghai');
  assert.deepEqual(Object.keys(range).sort(), ['account_id','end','mode','request_key','start','timezone']);
  assert.equal(range.account_id, 9);
  assert.equal(range.mode, 'range');
  const updates = accountUpdates([2, 5]);
  assert.notEqual(updates[0].request_key, updates[1].request_key);
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (path, opts) => {
    assert.equal(path, '/api/tasks');
    sent.push(opts.body);
    if (sent.length % 2 === 1) throw new TypeError('lost response');
    return json({ results: JSON.parse(opts.body).items.map((_, i) =>
      ({ row: i + 1, replayed: true, task_id: String(i), batch_id: 'old', status: 'pending' })) });
  });
  for (const entries of [[range], updates]) {
    await assert.rejects(api.submitTasks(entries), { code: 'network_error' });
    assert.equal((await api.submitTasks(entries)).results[0].replayed, true);
    assert.equal(sent.at(-2), sent.at(-1));
  }
});

test('unconfirmed login, logout, deletion and incomplete receipts cannot succeed', async (t) => {
  const responses = [
    () => new Response('<html>proxy</html>'),
    () => new Response('{', { headers: { 'Content-Type': 'application/json' } }),
    () => json({}), () => json(null),
  ];
  let respond;
  t.mock.method(globalThis, 'fetch', () => respond());
  for (respond of responses) {
    for (const operation of [() => api.login('fixture'), api.logout, () => api.deleteTask('id'),
      () => api.getSettings(), () => api.galleryImpact()]) {
      await assert.rejects(operation(), { code: 'invalid_response' });
    }
  }
  respond = () => json({ results: [] });
  await assert.rejects(api.submitTasks([{ url: profile }]), { code: 'invalid_response' });
  for (const row of [{ ...account, kind: 'unknown' }, { ...account, media: [] }]) {
    respond = () => json({ results: [row] });
    const sites = [{ key: account.site, kinds: ['account'], media: account.media,
      cookie_required: ['account'], cookie_domains: ['x.com'] }];
    await assert.rejects(api.resolve([{ url: profile }], sites), { code: 'invalid_response' });
  }
  respond = () => json({ authenticated: true });
  await assert.rejects(api.logout(), { code: 'invalid_response' });
  respond = () => new Response('proxy', { status: 401 });
  await assert.rejects(api.logout(), { status: 401 });
  respond = () => json({ error: 'unauthorized' }, 401);
  await api.logout();
  respond = () => json({ authenticated: false });
  await api.logout();
});

test('disabling the channel never writes after a failed check or before confirmation', async (t) => {
  const payload = {
    channels: { gallery: { enabled: false, download_limit_bps: 1600 } },
    download_limit_bps: 12500, min_free_bytes: 0, output_format: 'folder', default_target_subdir: '',
    request_interval_ms: 1000, item_interval_ms: 1000, max_auto_retries: 3, cooldown_network_minutes: 5,
  };
  const writes = [];
  let count;
  t.mock.method(globalThis, 'fetch', async (path, opts) => {
    if (opts.method === 'PUT') {
      writes.push(path);
      return json(payload);
    }
    assert.equal(path, '/api/settings/gallery-impact');
    if (count === undefined) throw new TypeError('offline');
    return json({ count });
  });
  await assert.rejects(saveSettings(payload, true), { code: 'network_error' });
  count = -1;
  await assert.rejects(saveSettings(payload, true), { code: 'invalid_response' });
  count = 3;
  assert.deepEqual(await saveSettings(payload, true), { confirmation: 3 });
  assert.deepEqual(writes, []);
  assert.deepEqual(await saveSettings(payload, true, 3), { saved: payload });
  count = 0;
  assert.deepEqual(await saveSettings(payload, true), { saved: payload });
  assert.deepEqual(writes, ['/api/settings?confirm_count=3', '/api/settings?confirm_count=0']);
});

test('logout timeout remains unconfirmed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const result = assert.rejects(api.logout(), { code: 'network_error' });
  t.mock.timers.tick(31000);
  await result;
});

test('restore uses a fixed list and rotates tokens across 100-item chunks', async (t) => {
  const ids = Array.from({ length: 201 }, (_, i) => 'task' + i);
  let offset = 0;
  t.mock.method(globalThis, 'fetch', async (path, opts) => {
    assert.equal(path, '/api/cookies/x/resume');
    const payload = JSON.parse(opts.body);
    assert.equal(payload.token, String(offset));
    assert.deepEqual(payload.ids, ids.slice(offset, offset + 100));
    offset += payload.ids.length;
    if (offset === 201) return json({ error: 'confirm_affected_tasks' }, 409);
    return json({ token: String(offset), results: payload.ids.map((id) =>
      id === 'task2' ? { id, error: 'different_identity' } : { id, status: 'pending' }) });
  });
  const reply = await restoreWaiting('x', { ids, token: '0' });
  assert.equal(reply.results.length, 200);
  assert.equal(reply.results.filter((row) => row.error).length, 1);
  assert.equal(reply.error, 'confirm_affected_tasks');
});

test('rate fields preserve integer bit/s in every supported display unit', () => {
  for (const unit of ['MB/s', 'KB/s', 'Mbps']) {
    for (const bps of [0, 1, 101, 1600, 12500, 8000000, 999999999999, 1e12]) {
      assert.deepEqual(parseRateInput(bpsToInput(bps, unit), unit), { ok: true, bps });
    }
    assert.equal(parseRateInput('0.0000000001', unit).ok, false);
  }
  assert.deepEqual(summarizeCounts({ verified: 4, pending: 1, skipped: 2 }),
    { saved: 0, verified: 4, existing: 2, failed: 0, total: 7 });
});

test('late responses are discarded and the last page is clamped after a deletion', async (t) => {
  const requests = latestRequest();
  const first = requests.begin();
  let release;
  t.mock.method(globalThis, 'fetch', () => new Promise((resolve) => { release = resolve; }));
  const stale = api.authStatus(first);
  const newer = requests.begin();
  release(json({ authenticated: true, version: 'old' }));
  await assert.rejects(stale, { name: 'AbortError' });
  assert.equal(newer.aborted, false);
  requests.cancel();
  assert.equal(newer.aborted, true);
  assert.equal(boundedPage(3, 200, 100), 2);
  assert.equal(boundedPage(2, 0, 10), 1);
});

test('incomplete calendar rows stay local and keep their original index and request key', async () => {
  const source = createDraft({ rawUrl: profile, row: 2 }, account, '', 'folder');
  const incomplete = editDraft(source, { mode: 'range', start: '2025-02-07' });
  assert.deepEqual(await preflight([incomplete], assert.fail), [incomplete]);
  const [waiting, artwork] = await preflight([incomplete, { rawUrl: gallery, row: 4 }], async (entries) => {
    assert.deepEqual(entries, [{ url: gallery }]);
    return { results: [project] };
  });
  assert.equal(waiting.requestKey, source.requestKey);
  assert.equal(waiting.mode, 'range');
  assert.equal(waiting.row, 2);
  assert.equal(ready(waiting), false);
  assert.equal(artwork.row, 4);
  assert.equal(ready(artwork), true);
  const [checked] = await preflight([editDraft(waiting, { end: waiting.start })], async ([entry]) => {
    assert.equal(entry.start, entry.end);
    assert.equal(entry.mode, 'range');
    assert.equal(entry.request_key, source.requestKey);
    assert.equal('precision' in entry, false);
    return { results: [account] };
  });
  assert.equal(ready(checked), true);
});

test('calendar bounds use the selected zone, inclusive days and exclusive minute endpoints', () => {
  const instant = new Date('2026-01-01T01:00Z');
  assert.equal(todayIn('America/Los_Angeles', instant), '2025-12-31');
  assert.equal(todayIn('Asia/Shanghai', instant), '2026-01-01');
  const today = '2025-12-31';
  const day = { ...emptyRange(), start: today, end: today };
  assert.equal(rangeIssue(emptyRange(), today), 'incomplete');
  assert.equal(rangeIssue({ ...day, start: '' }, today), 'incomplete');
  assert.equal(rangeIssue(day, today), null);
  assert.equal(rangeIssue({ ...day, end: '2025-12-30' }, today), 'invalid');
  assert.equal(rangeIssue({ ...day, end: '2026-01-01' }, today), 'future');
  const minute = { ...day, precision: 'datetime-local', start: today + 'T09:00', end: today + 'T09:00' };
  assert.equal(rangeIssue(minute, today), 'invalid');
  assert.equal(rangeIssue({ ...minute, end: today + 'T09:01' }, today), null);
});

test('file tasks have no gallery fields and enforce safe resumable progress', async (t) => {
  const row = { id: 'a', channel: 'files', kind: 'file', engine: 'http-stream', status: 'running',
    counts: {}, items: [], paths: [], filename: 'file.zip', source_host: 'cdn.example.org',
    plaintext: false, file_revision: 0, resume_support: 'supported', verification: 'pending',
    written_bytes: 24, checkpoint_bytes: 20, total_bytes: 60, expected_sha256: null, sha256: null };
  let data=row;
  t.mock.method(globalThis, 'fetch', async (path) => {
    if (path.startsWith('/api/tasks?')) {
      const params=new URL(path,'https://local.invalid').searchParams;
      assert.equal(params.get('channel'),'all');
      assert.equal(params.get('engine'),'http-stream');
      return json({total:1,items:[data],status_counts:{running:1},channel_status_counts:{files:{running:1}}});
    }
    return json(data);
  });
  const list = await api.listTasks({channel:'all',engine:'http-stream'});
  assert.deepEqual(list.items[0],row);
  assert.equal((await api.getTask('a')).source_host,row.source_host);
  for (const bad of [{url:'private'},{checkpoint_bytes:25},{total_bytes:10},{sha256:'broken'},
    {engine:'gallery-dl'},{verification:'ok'},{file_revision:-1},{resume_support:'yes'}]) {
    data = {...row,...bad};
    await assert.rejects(api.getTask('a'),{code:'invalid_response'});
  }
});

test('file preflight, replay and confirmed restart use same-origin writes and reject incomplete receipts', async (t) => {
  const url='https://cdn.example.org/archive?token=test-only';
  const items=[{channel:'files',url,request_key:'key'}];
  let complete=true;
  const bodies=[];
  t.mock.method(globalThis,'fetch',async (path,opts)=>{
    assert.equal(opts.method,'POST');
    assert.equal(opts.credentials,'same-origin');
    assert.equal(opts.headers['X-NFM-Request'],'1');
    const body=JSON.parse(opts.body);
    if(path.endsWith('/restart-file')){
      assert.equal(path,'/api/tasks/one/restart-file');
      assert.deepEqual(body,{confirm:true,file_revision:1,url});
      return json({id:'one',file_revision:complete?2:1});
    }
    bodies.push(body);
    if(path==='/api/resolve')return json({results:[{row:1,channel:'files',status:'pending',target:'',source_host:'cdn.example.org'}]});
    return json({batch_id:'batch',results:complete?[{row:1,task_id:'one',batch_id:'batch',status:'pending',replayed:true}]:[]});
  });
  assert.equal((await api.fileBatch(items,true)).results[0].status,'pending');
  complete=false;
  await assert.rejects(api.fileBatch(items,false),{code:'invalid_response'});
  await assert.rejects(api.restartFile('one',1,url),{code:'invalid_response'});
  complete=true;
  assert.equal((await api.fileBatch(items,false)).results[0].task_id,'one');
  assert.deepEqual(bodies,[{items},{items},{items}]);
  assert.equal((await api.restartFile('one',1,url)).file_revision,2);
});

test('settings impact binds both channels to one revision',async t=>{
  const impact={revision:4,channels:{files:{token:'a'.repeat(64),count:1},gallery:{token:'b'.repeat(64),count:2}}};
  t.mock.method(globalThis,'fetch',async path=>{
    assert.equal(path,'/api/settings/channel-impact');
    return json(impact);
  });
  assert.deepEqual(await api.channelImpact(),impact);
  delete impact.channels.files;
  await assert.rejects(api.channelImpact(),{code:'invalid_response'});
});
