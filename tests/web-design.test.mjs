import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Use the web workspace's installed compiler. No browser, listener or API requests.
const requireWeb = createRequire(new URL('../web/package.json', import.meta.url));
const { createElement: h } = requireWeb('react');
const { renderToStaticMarkup } = requireWeb('react-dom/server');
const { createServer } = await import(requireWeb.resolve('vite'));
const vite = await createServer({
  root: fileURLToPath(new URL('../web/', import.meta.url)),
  configFile: false,
  envFile: false,
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());
const load = (file) => vite.ssrLoadModule('/src/' + file);
const { I18nContext, LANGUAGES, translate, translateCode } = await load('i18n/index.ts');
const { TaskProgress } = await load('components/TaskProgress.tsx');
const { DateRangeFields } = await load('components/DateRangeFields.tsx');
const { Modal } = await load('components/Modal.tsx');
const { Tabs } = await load('components/Tabs.tsx');
const { LoginPage } = await load('pages/LoginPage.tsx');
const { HistoryPage } = await load('pages/HistoryPage.tsx');
const { CredentialsPage } = await load('pages/CredentialsPage.tsx');
const { AddGalleryModal } = await load('components/AddGalleryModal.tsx');
const { TaskDetailModal } = await load('components/TaskDetailModal.tsx');
const { QueuePage } = await load('pages/QueuePage.tsx');
const { SettingsPage } = await load('pages/SettingsPage.tsx');

function render(component, props, lang = 'en') {
  const value = {
    lang,
    t: (key, vars) => translate(lang, key, vars),
    tCode: (code) => translateCode(lang, code),
  };
  return renderToStaticMarkup(h(I18nContext.Provider, { value }, h(component, props)));
}

test('the same five queue filters own the counts in all three languages', () => {
  for (const { id } of LANGUAGES) {
    const html = render(QueuePage, { connected: false, systemStatus: null }, id);
    assert.equal(html.match(/class="tasks-tab-pill/g)?.length, 5);
    assert.doesNotMatch(html, /tasks-kpi/);
    assert.equal(html.match(/aria-selected="true"/g)?.length, 1);
    for (const [, panel] of html.matchAll(/aria-controls="([^"]+)"/g)) {
      assert.ok(html.includes('id="' + panel + '"'));
    }
    assert.ok(html.includes(translate(id, 'queue.addGallery')));
    const settings = render(
      SettingsPage,
      { theme: 'dark', onToggleTheme() {}, systemStatus: null },
      id
    );
    assert.match(settings, /role="switch"/);
    assert.equal(settings.match(/type="radio"/g)?.length, 2);
    assert.ok(settings.includes(translate(id, 'settings.themeLabel')));
  }
});

test('localized headings, theme options and dialog controls use the common shell', () => {
  for (const { id } of LANGUAGES) {
    for (const theme of ['light', 'dark']) {
      const login = render(LoginPage, { version: 'test', theme, onToggleTheme() {} }, id);
      assert.ok(
        login.includes(
          translate(
            id,
            theme === 'light' ? 'common.themeSwitchToDark' : 'common.themeSwitchToLight'
          )
        )
      );
      assert.match(login, /autocomplete="current-password"/i);
      assert.equal(login.match(/<option /g)?.length, LANGUAGES.length);
    }
    for (const [page, key] of [
      [HistoryPage, 'history.title'],
      [CredentialsPage, 'cred.title'],
    ]) {
      assert.ok(render(page, {}, id).includes('<h1>' + translate(id, key) + '</h1>'));
    }
    const add = render(AddGalleryModal, { open: true }, id);
    const detail = render(TaskDetailModal, { taskId: 'sample' }, id);
    assert.match(add, /aria-current="step"/);
    assert.equal(detail.match(/role="tab"/g)?.length, 3);
    for (const html of [add, detail]) {
      assert.ok(html.includes('aria-label="' + translate(id, 'common.close') + '"'));
    }
  }
});

test('active tabs and modal descriptions have programmatic relationships', () => {
  const tabs = render(Tabs, {
    label: 'History',
    value: 'b',
    items: [
      { id: 'a', label: 'A' },
      { id: 'b', label: 'B' },
    ],
    children: 'Current list',
  });
  assert.equal(tabs.match(/Current list/g)?.length, 1);
  assert.match(tabs, /aria-selected="true"[^>]*tabindex="0"/);
  const dialog = render(Modal, { open: true, busy: true, title: 'Title', description: 'Body' });
  for (const attr of ['labelledby', 'describedby']) {
    const id = dialog.match(new RegExp('aria-' + attr + '="([^"]+)"'))?.[1];
    assert.ok(id && dialog.includes('id="' + id + '"'));
  }
  assert.match(dialog, /<button[^>]*disabled/);
  assert.equal(render(Modal, { open: false }), '');
});

test('calendar fields expose matching precision, boundaries and neutral prompts', () => {
  for (const { id } of LANGUAGES) {
    const range = { start: '2025-01-01', end: '', precision: 'date', timezone: 'UTC' };
    const html = render(DateRangeFields, { range }, id);
    assert.equal(html.match(/type="date"/g)?.length, 2);
    assert.match(html, /min="2025-01-01"/);
    assert.ok(html.includes(translate(id, 'add.rangePending')));
    assert.doesNotMatch(html, /aria-invalid="true"/);
    const precise = {
      ...range,
      precision: 'datetime-local',
      start: '2025-01-01T12:00',
      end: '2025-01-01T09:00',
    };
    const reverse = render(DateRangeFields, { range: precise }, id);
    assert.match(reverse, /type="datetime-local"/);
    assert.match(reverse, /aria-invalid="true"/);
    assert.ok(reverse.includes(translateCode(id, 'invalid_range')));
  }
});

test('the same processed count drives text and percentage, unknown totals have no value', () => {
  const task = {
    kind: 'account',
    handle: 'demo',
    status: 'running',
    phase: 'downloading',
    counts: { verified: 19, published: 2, skipped: 3, failed: 1 },
    expected_items: 60,
  };
  for (const { id } of LANGUAGES) {
    const known = render(TaskProgress, { task, live: true }, id);
    assert.match(known, /24 [/] 60/);
    assert.match(known, /aria-valuenow="40"/);
    assert.match(known, />40%</);
    const paused = render(TaskProgress, { task: { ...task, status: 'paused' } }, id);
    assert.match(paused, /aria-valuenow="40"/);
    const unknown = render(
      TaskProgress,
      { task: { ...task, expected_items: null }, live: true },
      id
    );
    assert.match(unknown, /role="progressbar"/);
    assert.doesNotMatch(unknown, /aria-valuenow|aria-valuetext|%/);
  }
});

test('direct transfers and scans have honest progress in all locales',async () => {
  const {AddFilesModal}=await load('components/AddFilesModal.tsx');
  const {TaskSource,SaveTarget}=await load('components/TaskCells.tsx');
  const file={id:'task',kind:'file',channel:'files',plaintext:false,filename:'文档.zip',
    target:'example',source_host:'cdn.example.org',status:'running',speed:200,written_bytes:24,total_bytes:60};
  for(const {id} of LANGUAGES){
    assert.ok(render(AddFilesModal,{},id).includes(translate(id,'file.paste')));
    assert.ok(render(TaskSource,{task:file},id).includes(file.source_host));
    assert.ok(render(SaveTarget,{task:file},id).includes('files/example'));
    assert.match(render(TaskProgress,{task:file,live:true},id),/aria-valuenow="40"/);
    assert.doesNotMatch(render(TaskProgress,{task:{...file,total_bytes:null}},id),/aria-valuenow|%/);
    const scan=render(TaskProgress,{task:{channel:'gallery',phase:'scanning',scan_complete:false,pages:3,discovered_items:41}},id);
    assert.ok(scan.includes(translate(id,'queue.scan',{pages:3,count:41})));
    assert.doesNotMatch(scan,/%/);
  }
});

test('task button follows enabled channels without adding an extra choice for one channel',()=>{
  for(const [g,f,label] of [[true,false,'queue.addGallery'],[false,true,'file.add'],[true,true,'file.addTask'],[false,false,'queue.channelDisabledTitle']]){
    const sys={channels:{gallery:{enabled:g},files:{enabled:f}},sites:[],cooldowns:{},download_limit_bps:0};
    assert.ok(render(QueuePage,{systemStatus:sys,connected:true},'zh-CN').includes(translate('zh-CN',label)));
  }
});
