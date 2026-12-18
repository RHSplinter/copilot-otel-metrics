'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const parser = require('../public/otelParser');

const root = path.join(__dirname, '..');
const settle = () => new Promise(resolve => setTimeout(resolve, 20));
const localFile = (name, text) => {
  const blob = new Blob([text]);
  return { name, size: blob.size, stream: () => blob.stream() };
};
const fileHandle = (name, getFile) => ({
  name, getFile,
  queryPermission: async () => 'granted',
  requestPermission: async () => 'granted',
});

function dashboard({ storage, picker, charts, hash = '', clock = Date, initialPeriod = '' } = {}) {
  const elements = new Map();
  const downloads = [];
  const wrappedCalls = [];
  const get = id => {
    if (!elements.has(id)) elements.set(id, {
      value: id === 'periodFilter' ? initialPeriod : '', hidden: false, open: false, textContent: '', innerHTML: '', clicks: 0, attributes: {},
      setAttribute(name, value) { this.attributes[name] = String(value); },
      removeAttribute(name) { delete this.attributes[name]; },
      addEventListener(name, handler) { this[name === 'click' ? 'onclick' : name] = handler; },
      click(...args) { this.clicks++; return this.onclick && this.onclick(...args); },
    });
    return elements.get(id);
  };
  const document = {
    getElementById: get,
    querySelector: selector => get(selector),
    createElement(tag) {
      assert.equal(tag, 'a');
      return { click() { downloads.push({ href: this.href, name: this.download }); } };
    },
    addEventListener(name, handler) { this[name] = handler; },
    body: { classList: { add() {}, remove() {} } },
  };
  const location = { hash };
  const window = {
    CopilotOtel: parser,
    Charts: charts || new Proxy({ fmt: String, esc: String }, { get: (target, key) => target[key] || (() => '') }),
    WrappedView: {
      render: (records, label) => { wrappedCalls.push({ records, label }); get('wrapped').hidden = false; },
      hide: () => { get('wrapped').hidden = true; },
    },
    addEventListener(name, handler) { this[name] = handler; },
    ...(storage && { indexedDB: {}, FileAccess: storage }),
    ...(picker && { showOpenFilePicker: picker }),
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8'), {
    window, document, location, setTimeout, clearTimeout, AbortController, Blob, URL, Date: clock,
    fetch() { assert.fail('A static dashboard must not fetch telemetry or local metadata'); },
  });
  return { window, document, location, get, downloads, wrappedCalls };
}

function storageFor(handle) {
  return {
    restore: async () => handle,
    remember: async value => { handle = value; },
  };
}

async function select(ui, file) {
  await ui.get('fileInput').change({ target: { files: [file] } });
}

test('manual selection resets the picker immediately and waits for the stream to finish', async () => {
  let controller;
  const ui = dashboard();
  const target = {
    value: 'slow.jsonl',
    files: [{
      name: 'slow.jsonl', size: 3,
      stream: () => new ReadableStream({
        start(value) { controller = value; value.enqueue(new TextEncoder().encode('{}\n')); },
      }),
    }],
  };
  const pending = ui.get('fileInput').change({ target });
  assert.equal(target.value, '');
  assert.equal(typeof pending?.then, 'function');
  assert.equal(ui.get('loading').hidden, false);
  assert.equal(ui.window.__analysis, undefined);
  controller.close();
  await pending;
  assert.equal(ui.get('loading').hidden, true);
  assert.equal(ui.window.__analysis.summary.lines, 1);
});

test('static page starts empty without a saved file and provides a keyboard-accessible picker', async () => {
  const ui = dashboard();
  await settle();
  assert.equal(ui.get('empty').hidden, false);
  assert.equal(ui.get('loading').hidden, true);
  assert.equal(ui.get('content').hidden, true);
  assert.equal(ui.get('sessionControls').hidden, true);
  await ui.get('openEmptyFile').click();
  assert.equal(ui.get('fileInput').clicks, 1);
  await select(ui, localFile('manual.jsonl', '{}\n'));
  assert.equal(ui.window.__analysis.summary.lines, 1);
  await ui.get('reload').click();
  assert.equal(ui.get('fileInput').clicks, 2);
  assert.match(ui.get('fileAccessNotice').textContent, /select the loaded file again/);
});

test('unsupported filenames are rejected before reading, even when dropped or restored', async () => {
  let reads = 0;
  const file = { name: 'export.json', stream() { reads++; return new Blob(['{}']).stream(); } };
  const handle = fileHandle(file.name, async () => { reads++; return file; });
  const storage = storageFor(handle);
  const ui = dashboard({ storage });
  await settle();
  assert.equal(reads, 0);
  assert.match(ui.get('loadError').textContent, /export\.json.*not a \.jsonl file.*one JSON object per line/);
  assert.equal(await storage.restore(), null);
  const validHandle = fileHandle('valid.JSONL', async () => localFile('valid.JSONL', '{}'));
  ui.window.showOpenFilePicker = async () => [validHandle];
  await ui.get('openFile').click();
  assert.equal(ui.window.__analysis.summary.lines, 1);
  assert.equal(await storage.restore(), validHandle);
  await ui.document.drop({ preventDefault() {}, dataTransfer: { files: [file] } });
  assert.equal(reads, 0);
  assert.equal(ui.get('loadError').hidden, false);
  assert.equal(ui.window.__analysis.summary.lines, 1);
  assert.equal(ui.get('content').hidden, false);
  assert.equal(await storage.restore(), validHandle);
});

test('files without OTel records clear previously loaded data and show an error on the start page', async () => {
  const log = JSON.stringify({ body: 'test', resource: { attributes: { 'session.id': 'one' } }, attributes: {} });
  const json = JSON.stringify({ items: ['first', 'last'], count: 2 });
  for (const text of [JSON.stringify(JSON.parse(json), null, 2), json, 'not json', '{"resourceSpans":1}']) {
    const handle = fileHandle('partial.jsonl', async () => localFile('partial.jsonl', `not a record\n${log}\n"unknown"`));
    const storage = storageFor(null);
    const ui = dashboard({ storage, picker: async () => [handle] });
    await ui.get('openFile').click();
    assert.equal(ui.get('jsonlError').hidden, false);
    assert.match(ui.get('jsonlError').textContent, /JSONL format error: skipped 1 invalid line\./);
    assert.match(ui.get('notices').innerHTML, /unrecognized shape/);
    ui.get('sessionFilter').value = 'one';
    await ui.get('sessionFilter').change();
    assert.equal(ui.get('downloadSession').hidden, false);
    assert.equal(await storage.restore(), handle);
    await select(ui, localFile('renamed.jsonl', text));
    assert.equal(ui.get('loadError').hidden, false);
    assert.match(ui.get('loadError').textContent, /Unable to load data:.*(?:not JSONL|No Copilot OTel records).*one JSON object per line/);
    assert.equal(ui.get('fileAccessNotice').hidden, true);
    assert.equal(ui.window.__analysis, undefined);
    assert.equal(ui.get('periodFilter').value, 'month');
    assert.equal(ui.get('empty').hidden, false);
    assert.equal(ui.get('content').hidden, true);
    assert.equal(ui.get('sessionControls').hidden, true);
    assert.equal(ui.get('sessionFilter').value, '');
    assert.equal(ui.get('downloadSession').hidden, true);
    assert.equal(ui.get('jsonlError').hidden, true);
    assert.equal(ui.get('notices').innerHTML, '');
    assert.equal(ui.get('source').textContent, 'No data loaded');
    assert.equal(await storage.restore(), null);
    ui.location.hash = '#wrapped';
    ui.window.hashchange();
    assert.equal(ui.wrappedCalls.length, 0);
    assert.equal(ui.get('empty').hidden, false);
    assert.equal(ui.get('loadError').hidden, false);
    let pickerCalls = 0;
    ui.window.showOpenFilePicker = async () => { pickerCalls++; throw Object.assign(new Error('Cancelled'), { name: 'AbortError' }); };
    await ui.get('reload').click();
    assert.equal(pickerCalls, 1);
  }
});

test('renamed multiline JSON documents cannot load nested telemetry as JSONL', async () => {
  const log = JSON.stringify({ body: 'test', attributes: { 'session.id': 'one' } });
  for (const text of [
    `[\n${log}\n]`,
    ` \n{ "records": [\n${log}\n] }\n`,
    JSON.stringify({ items: ['first', 'last'], count: 2 }, null, 2),
    `[${log}]`,
    '[\n{"resourceSpans": 1}\n]',
  ]) {
    const ui = dashboard();
    await select(ui, localFile('renamed.jsonl', text));
    assert.equal(ui.get('empty').hidden, false);
    assert.equal(ui.get('content').hidden, true);
    assert.equal(ui.get('sessionControls').hidden, true);
    assert.equal(ui.get('loadError').hidden, false);
    assert.match(ui.get('loadError').textContent, /Unable to load data:.*JSON Lines \(\.jsonl\).*one JSON object per line/);
    assert.equal(ui.get('jsonlError').hidden, true);
    assert.equal(ui.get('source').textContent, 'No data loaded');
    assert.equal(ui.window.__analysis, undefined);
    await select(ui, localFile('valid.jsonl', log));
    assert.equal(ui.get('empty').hidden, true);
    assert.equal(ui.get('loadError').hidden, true);
    ui.get('periodFilter').value = '';
    await ui.get('periodFilter').change();
    assert.equal(ui.window.__analysis.summary.logs, 1);
  }
});

test('invalid lines do not prevent loading a JSONL export containing only lost spans', async () => {
  const ui = dashboard();
  await select(ui, localFile('partial.jsonl', '{"incomplete":\n{}\nnot json'));
  assert.equal(ui.window.__analysis.summary.lostSpans, 1);
  assert.equal(ui.get('content').hidden, false);
  assert.equal(ui.get('jsonlError').hidden, false);
  assert.match(ui.get('jsonlError').textContent, /skipped 2 invalid lines/);
});

test('malformed OTel records use the skipped-line notice while valid telemetry is analyzed', async () => {
  const ui = dashboard();
  await select(ui, localFile('partial.jsonl', '{"resourceSpans":1}\n{"body":"valid telemetry"}'));
  assert.equal(ui.window.__analysis.summary.logs, 1);
  assert.equal(ui.window.__analysis.summary.parseErrors, 1);
  assert.equal(ui.get('content').hidden, false);
  assert.equal(ui.get('loadError').hidden, true);
  assert.equal(ui.get('jsonlError').hidden, false);
  assert.match(ui.get('jsonlError').textContent, /skipped 1 invalid line/);
});

test('session controls appear with data and downloads contain only the selected session', async () => {
  const log = id => JSON.stringify({
    hrTime: [1750000000, 0], body: 'test',
    resource: { attributes: { 'session.id': id } }, attributes: {},
  });
  const ui = dashboard();
  await select(ui, localFile('sessions.jsonl', [log('one'), log('two')].join('\n')));
  assert.match(ui.get('source').textContent, /^sessions\.jsonl · /);
  assert.doesNotMatch(ui.get('source').textContent, /\(local file\)/);
  assert.equal(ui.get('sessionControls').hidden, false);
  assert.equal(ui.get('downloadSession').hidden, true);
  ui.get('sessionFilter').value = 'one';
  await ui.get('sessionFilter').change();
  assert.equal(ui.get('downloadSession').hidden, false);
  assert.equal(ui.get('fusionPanel').hidden, false, 'sessions without model calls can still be downloaded');
  assert.equal(ui.get('fusionBody').hidden, true);
  await ui.get('downloadSession').click();
  assert.equal(ui.get('downloadSession').disabled, false);
  assert.equal(ui.downloads.length, 1);
  assert.equal(ui.downloads[0].name, 'copilot-otel-one.jsonl');
  const text = await (await fetch(ui.downloads[0].href)).text();
  const exported = parser.parseJsonl(text);
  assert.equal(exported.records.length, 1);
  assert.equal(exported.records[0].resource['session.id'], 'one');
  ui.get('sessionFilter').value = parser.NO_SESSION_ID;
  await ui.get('sessionFilter').change();
  assert.equal(ui.get('downloadSession').hidden, true);
  ui.get('sessionFilter').value = '';
  await ui.get('sessionFilter').change();
  assert.equal(ui.get('downloadSession').hidden, true);
});

test('downloads use loaded data even when the source becomes unreadable, and empty exports hide session controls', async () => {
  let reads = 0;
  const file = localFile('session.jsonl', JSON.stringify({
    body: 'test', resource: { attributes: { 'session.id': 'one' } }, attributes: {},
  }));
  const stream = file.stream;
  file.stream = () => {
    if (reads++) throw new Error('network error');
    return stream();
  };
  const ui = dashboard();
  await select(ui, file);
  ui.get('sessionFilter').value = 'one';
  await ui.get('sessionFilter').change();
  await ui.get('downloadSession').click();
  assert.equal(reads, 1);
  assert.equal(ui.downloads.length, 1);
  const exported = parser.parseJsonl(await (await fetch(ui.downloads[0].href)).text());
  assert.equal(exported.records.length, 1);
  assert.equal(exported.records[0].resource['session.id'], 'one');
  assert.equal(ui.get('loadError').hidden, true);
  assert.equal(ui.get('downloadSession').disabled, false);
  ui.window.CopilotOtel = { ...parser, exportSessionJsonl: async () => { throw new Error('Export failed'); } };
  await ui.get('downloadSession').click();
  assert.equal(ui.get('loadError').hidden, false);
  assert.match(ui.get('loadError').textContent, /Unable to download session: Export failed/);
  assert.equal(ui.get('downloadSession').disabled, false);
  await select(ui, localFile('empty.jsonl', '\n'));
  assert.equal(ui.get('sessionControls').hidden, true);
  assert.equal(ui.get('downloadSession').hidden, true);
});

test('startup reopens a saved handle once, and Reload reads its current contents', async () => {
  let contents = '{}\n', reads = 0;
  const handle = fileHandle('copilot-otel.jsonl', async () => {
    reads++;
    return localFile(handle.name, contents);
  });
  const storage = storageFor(handle);
  const ui = dashboard({ storage });
  await settle();
  assert.equal(reads, 1);
  assert.equal(ui.window.__analysis.summary.lines, 1);
  contents += '{}\n';
  await ui.get('reload').click();
  assert.equal(reads, 2);
  assert.equal(ui.window.__analysis.summary.lines, 2);
  assert.equal(await storage.restore(), handle);
});

test('startup does not prompt for permission; Reload reconnects using a user gesture', async () => {
  let prompts = 0;
  const handle = fileHandle('profile.jsonl', async () => localFile('profile.jsonl', '{}\n'));
  handle.queryPermission = async () => 'prompt';
  handle.requestPermission = async () => { prompts++; return 'granted'; };
  const ui = dashboard({ storage: storageFor(handle) });
  await settle();
  assert.equal(prompts, 0);
  assert.equal(ui.get('empty').hidden, false);
  assert.equal(ui.get('loadError').hidden, true);
  assert.equal(ui.get('loadError').textContent, '');
  await ui.get('reload').click();
  assert.equal(prompts, 1);
  assert.equal(ui.get('loadError').hidden, true);
  assert.equal(ui.window.__analysis.summary.lines, 1);
});

test('cancel exits a stalled startup load and ignores a late browser file response', async () => {
  let resolveFile;
  const file = new Promise(resolve => { resolveFile = resolve; });
  const handle = fileHandle('stalled.jsonl', () => file);
  const ui = dashboard({ storage: storageFor(handle) });
  await settle();
  assert.equal(ui.get('loading').hidden, false);
  assert.match(ui.get('loadingDetail').textContent, /Opening the local file/);

  ui.get('cancelLoading').click();
  assert.equal(ui.get('loading').hidden, true);
  assert.equal(ui.get('empty').hidden, false);
  assert.equal(ui.get('reload').disabled, false);
  assert.equal(ui.get('source').textContent, 'No data loaded');

  await select(ui, localFile('replacement.jsonl', '{}\n{}\n'));
  resolveFile(localFile('stalled.jsonl', '{}\n'));
  await settle();
  assert.equal(ui.get('loadError').hidden, true);
  assert.match(ui.get('source').textContent, /^replacement\.jsonl/);
  assert.equal(ui.window.__analysis.summary.lines, 2);
});

test('picker remembers a handle, cancellation preserves data, and manual selection clears the saved handle', async () => {
  let pickerCalls = 0;
  const storage = storageFor(null);
  const handle = fileHandle('picked.jsonl', async () => localFile('picked.jsonl', '{}\n{}\n'));
  const ui = dashboard({ storage, picker: async options => {
    pickerCalls++;
    assert.equal(options.excludeAcceptAllOption, true);
    assert.deepEqual(Array.from(options.types[0].accept['application/x-ndjson']), ['.jsonl']);
    return [handle];
  } });
  await ui.get('openFile').click();
  assert.equal(pickerCalls, 1);
  assert.equal(await storage.restore(), handle);
  assert.equal(ui.window.__analysis.summary.lines, 2);
  ui.window.showOpenFilePicker = async () => { throw Object.assign(new Error('Cancelled'), { name: 'AbortError' }); };
  await ui.get('openFile').click();
  assert.equal(ui.get('loadError').hidden, true);
  assert.equal(ui.window.__analysis.summary.lines, 2);
  await select(ui, localFile('manual.jsonl', '{}\n'));
  assert.equal(await storage.restore(), null);
});

test('missing files and denied permission are visible, preserve data, and permit retry or replacement', async () => {
  let missing = false, permission = 'granted';
  const handle = fileHandle('export.jsonl', async () => {
    if (missing) throw new Error('File not found');
    return localFile('export.jsonl', '{}\n');
  });
  handle.queryPermission = async () => permission;
  handle.requestPermission = async () => permission;
  const ui = dashboard({ storage: storageFor(handle) });
  await settle();
  missing = true;
  await ui.get('reload').click();
  assert.match(ui.get('loadError').textContent, /File not found/);
  assert.equal(ui.get('content').hidden, false);
  assert.equal(ui.window.__analysis.summary.lines, 1);
  missing = false;
  permission = 'denied';
  await ui.get('reload').click();
  assert.match(ui.get('loadError').textContent, /requires permission/);
  permission = 'granted';
  await ui.get('reload').click();
  assert.equal(ui.get('loadError').hidden, true);
  await select(ui, localFile('replacement.jsonl', '{}\n{}\n'));
  assert.equal(ui.window.__analysis.summary.lines, 2);
});

test('unavailable browser storage does not prevent loading and reports persistence failures', async () => {
  const handle = fileHandle('picked.jsonl', async () => localFile('picked.jsonl', '{}\n'));
  const storage = {
    restore: async () => { throw new Error('Storage disabled'); },
    remember: async () => { throw new Error('Quota exceeded'); },
  };
  const ui = dashboard({ storage, picker: async () => [handle] });
  await settle();
  assert.match(ui.get('fileAccessNotice').textContent, /Unable to restore.*Storage disabled/);
  await ui.get('openFile').click();
  assert.match(ui.get('fileAccessNotice').textContent, /could not be saved.*Quota exceeded/);
  assert.equal(ui.window.__analysis.summary.lines, 1);
  assert.equal(ui.get('loadError').hidden, true);
});

test('a late startup restore or file read cannot replace a newer selection', async () => {
  let restore;
  const stale = fileHandle('stale.jsonl', async () => localFile('stale.jsonl', '{}\n'));
  const ui = dashboard({ storage: {
    restore: () => new Promise(resolve => { restore = resolve; }),
    remember: async () => {},
  } });
  await select(ui, localFile('new.jsonl', '{}\n{}\n'));
  restore(stale);
  await settle();
  assert.match(ui.get('source').textContent, /new.jsonl/);

  let getFile;
  const slowHandle = fileHandle('slow.jsonl', () => new Promise(resolve => { getFile = resolve; }));
  ui.window.showOpenFilePicker = async () => [slowHandle];
  const pending = ui.get('openFile').click();
  await settle();
  await select(ui, localFile('latest.jsonl', '{}\n{}\n{}\n'));
  getFile(localFile('slow.jsonl', '{}\n'));
  await pending;
  assert.equal(ui.window.__analysis.summary.lines, 3);
  assert.match(ui.get('source').textContent, /latest.jsonl/);
});

test('streamed loads show progress, preserve data on a mid-stream failure, and retry', async () => {
  let controller, streaming = false;
  const handle = fileHandle('large.jsonl', async () => streaming ? {
    name: 'large.jsonl', size: 1024 ** 3,
    stream: () => new ReadableStream({
      start(value) { controller = value; value.enqueue(new TextEncoder().encode('{}\n')); },
    }),
  } : localFile('large.jsonl', '{}\n'));
  const ui = dashboard({ storage: storageFor(handle) });
  await settle();
  streaming = true;
  const reload = ui.get('reload').click();
  await settle();
  assert.equal(ui.get('loading').hidden, false);
  assert.equal(ui.get('loadingTitle').textContent, 'Loading large.jsonl…');
  assert.equal(ui.get('reload').disabled, true);
  assert.match(ui.get('loadingDetail').textContent, /Read 3 B \/ 1.1 GB.*1 lines/);
  controller.error(new Error('Read interrupted'));
  await reload;
  assert.match(ui.get('loadError').textContent, /Read interrupted/);
  assert.equal(ui.window.__analysis.summary.lines, 1);
  assert.equal(ui.get('content').hidden, false);
  streaming = false;
  await ui.get('reload').click();
  assert.equal(ui.get('loadError').hidden, true);
  assert.equal(ui.get('reload').disabled, false);
});

test('cancel stops a pending stream and preserves the previously loaded dashboard', async () => {
  const ui = dashboard();
  await select(ui, localFile('previous.jsonl', '{}\n'));
  let cancelled = false;
  const pending = select(ui, {
    name: 'stalled.jsonl', size: 3,
    stream: () => new ReadableStream({ cancel() { cancelled = true; } }),
  });
  ui.get('cancelLoading').click();
  await pending;
  assert.equal(cancelled, true);
  assert.equal(ui.get('loading').hidden, true);
  assert.equal(ui.get('loadError').hidden, true);
  assert.equal(ui.get('content').hidden, false);
  assert.match(ui.get('source').textContent, /^previous\.jsonl/);
  assert.equal(ui.window.__analysis.summary.lines, 1);
});

test('selecting another file cancels the previous stream', async () => {
  let cancelled = false;
  const handle = fileHandle('slow.jsonl', async () => ({
    name: 'slow.jsonl', size: 1024 ** 3,
    stream: () => new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{}\n')); },
      cancel() { cancelled = true; },
    }),
  }));
  const ui = dashboard({ storage: storageFor(handle) });
  await settle();
  await select(ui, localFile('new.jsonl', '{}\n{}\n'));
  assert.equal(cancelled, true);
  assert.equal(ui.window.__analysis.summary.lines, 2);
  assert.equal(ui.get('loadError').hidden, true);
});

test('drag and drop supports reloadable handles and ordinary files', async () => {
  let contents = '{}\n';
  const handle = fileHandle('dropped.jsonl', async () => localFile('dropped.jsonl', contents));
  const storage = storageFor(null);
  const ui = dashboard({ storage });
  await ui.document.drop({
    preventDefault() {},
    dataTransfer: { files: [{}], items: [{ getAsFileSystemHandle: async () => handle }] },
  });
  assert.equal(await storage.restore(), handle);
  contents += '{}\n';
  await ui.get('reload').click();
  assert.equal(ui.window.__analysis.summary.lines, 2);
  await ui.document.drop({
    preventDefault() {},
    dataTransfer: { files: [localFile('fallback.jsonl', '{}\n')], items: [] },
  });
  assert.equal(ui.window.__analysis.summary.lines, 1);
  assert.equal(await storage.restore(), null);
});

test('session filtering and model tags still work with telemetry-only labels', async () => {
  const data = ['hydrafusion', 'hydrafusion-max', 'gpt-4o'].map((model, i) => JSON.stringify({
    hrTime: [1750000000, 0], _body: 'gen_ai.client.inference.operation.details',
    resource: { attributes: { 'session.id': `window-${i}` } },
    attributes: { 'event.name': 'gen_ai.client.inference.operation.details', 'gen_ai.request.model': model },
  })).join('\n');
  const ui = dashboard();
  await select(ui, localFile('models.jsonl', data));
  const selectElement = ui.get('sessionFilter');
  assert.match(selectElement.innerHTML, /value="window-0"[^>]*>\[Fusion\] \[HydraFusion \(legacy\)\] window-0/);
  assert.match(selectElement.innerHTML, /value="window-1"[^>]*>\[Fusion\] \[HydraFusion Max \(legacy\)\] window-1/);
  selectElement.value = 'window-1';
  await selectElement.change();
  assert.equal(ui.window.__analysis.summary.sessions, 1);
});

test('session KPI counts windows and sessions across clients, and token totals share a card', async () => {
  const vscode = { attributes: { 'service.name': 'copilot-chat', 'session.id': 'window' } };
  const event = () => ({ hrTime: [1750000000, 0], resource: vscode,
    attributes: { 'event.name': 'copilot_chat.session.start' } });
  const span = (id, resource, name = 'invoke_agent') => ({
    type: 'span', traceId: id, spanId: `${id}-${name}`, name, resource: { attributes: resource },
    attributes: { 'gen_ai.conversation.id': id, 'gen_ai.operation.name': 'invoke_agent' },
    startTime: [1750000000, 0], endTime: [1750000001, 0],
  });
  const data = [
    event(), event(),
    span('cli', { 'service.name': 'github-copilot' }),
    span('host', { 'service.name': 'github-copilot', 'service.namespace': 'vscode.agent-host' }),
    span('app', { 'service.name': 'github-copilot' }, 'session.provisioning'),
    span('app', { 'service.name': 'github-copilot' }),
  ].map(JSON.stringify).join('\n');
  const ui = dashboard({ charts: realCharts() });
  await select(ui, localFile('clients.jsonl', data));
  assert.match(ui.get('kpis').innerHTML, /Sessions<\/div><div class="value">4<\/div>/);
  assert.match(ui.get('kpis').innerHTML, /Input \/ output tokens<\/div><div class="value">0 \/ 0<\/div>/);
  assert.equal((ui.get('kpis').innerHTML.match(/class="kpi"/g) || []).length, 8);

  ui.get('sessionFilter').value = 'cli';
  await ui.get('sessionFilter').change();
  assert.match(ui.get('kpis').innerHTML, /Sessions<\/div><div class="value">1<\/div>/);
  assert.match(ui.get('kpis').innerHTML, /Input \/ output tokens/);
});

test('Sessions by client charts a resumed session at its first activity on each client but counts it once in the KPI', async () => {
  const date = day => new Date(2026, 11, day, 12);
  const span = (id, resource, day, name = 'invoke_agent') => ({
    type: 'span', traceId: id, spanId: id, name, resource: { attributes: resource },
    attributes: { 'gen_ai.conversation.id': 'resumed' },
    startTime: date(day).toISOString(), endTime: date(day).toISOString(),
  });
  const host = { 'service.name': 'github-copilot', 'service.namespace': 'vscode.agent-host', 'service.version': '1.0.125' };
  const cli = { 'service.name': 'github-copilot', 'service.version': '1.0.128' };
  const data = [
    span('p', host, 1, 'session.provisioning'),
    span('h', host, 2),
    span('s', cli, 3, 'session.mcp_startup_wait'),
    span('c', cli, 4),
  ].map(JSON.stringify).join('\n');
  const ui = dashboard({ charts: realCharts() });
  await select(ui, localFile('resumed.jsonl', data));
  const chart = ui.get('clientSide').innerHTML;
  assert.match(chart, /VS Code \(Agent Host\) \(1\)/);
  assert.match(chart, /GitHub Copilot CLI \(1\)/);
  assert.doesNotMatch(chart, /GitHub Copilot App| \+ /);
  const labels = [...chart.matchAll(/class="col"[^>]+aria-label="([^"]+)"/g)].map(match => match[1]);
  const day = n => date(n).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  assert.equal(labels.length, 3);
  assert.ok(labels[0].startsWith(day(2) + ', ') && labels[0].includes('VS Code (Agent Host): 1'));
  assert.ok(labels[2].startsWith(day(4) + ', ') && labels[2].includes('GitHub Copilot CLI: 1'));
  assert.match(ui.get('kpis').innerHTML, /Sessions<\/div><div class="value">1<\/div>/);
  assert.equal(ui.get('clientChartDescription').hidden, false);

  ui.get('sessionFilter').value = 'resumed';
  await ui.get('sessionFilter').change();
  assert.equal(ui.get('clientChartDescription').hidden, true);
  const table = ui.get('clientOverview').innerHTML.replace(/ class=""/g, '');
  assert.match(table, /VS Code \(Agent Host\)<\/td><td>github-copilot<\/td><td>1\.0\.125/);
  assert.match(table, /GitHub Copilot CLI<\/td><td>github-copilot<\/td><td>1\.0\.128/);
});

test('carries app client evidence across conversations from the same runtime instance', async () => {
  const resource = { attributes: { 'service.name': 'github-copilot', 'service.instance.id': 'app-instance' } };
  const cli = { attributes: { 'service.name': 'github-copilot', 'service.instance.id': 'cli-instance' } };
  const span = (traceId, spanId, conversation, name, attributes = {}, res = resource) => JSON.stringify({
    type: 'span', traceId, spanId, name, kind: 0,
    startTime: [1796198392, 0], endTime: [1796198393, 0], resource: res,
    attributes: { 'gen_ai.conversation.id': conversation, ...attributes },
  });
  const data = [
    span('app-trace', 'provision', 'app-source', 'session.provisioning'),
    span('app-trace', 'source-turn', 'app-source', 'invoke_agent copilot', { 'gen_ai.operation.name': 'invoke_agent' }),
    span('resume-trace', 'resume-turn', 'resumed-app', 'invoke_agent copilot', { 'gen_ai.operation.name': 'invoke_agent' }),
    span('cli-trace', 'cli-turn', 'cli-session', 'invoke_agent copilot', { 'gen_ai.operation.name': 'invoke_agent' }, cli),
  ].join('\n');
  const ui = dashboard({ charts: realCharts() });
  await select(ui, localFile('clients.jsonl', data));
  assert.deepEqual(Object.fromEntries(ui.window.__analysis.sessions.map(s => [s.id, s.client])), {
    'app-source': 'GitHub Copilot App',
    'resumed-app': 'GitHub Copilot App',
    'cli-session': 'GitHub Copilot CLI',
  });
  assert.match(ui.get('clientSide').innerHTML, /GitHub Copilot App \(2\)/);
  assert.match(ui.get('clientSide').innerHTML, /GitHub Copilot CLI \(1\)/);

  ui.get('sessionFilter').value = 'resumed-app';
  await ui.get('sessionFilter').change();
  const { sessions, summary } = ui.window.__analysis;
  assert.deepEqual(sessions.map(s => [s.id, s.client]), [['resumed-app', 'GitHub Copilot App']]);
  assert.equal(summary.records, 1);
});

test('empty sessions do not affect the picker, KPI, or client chart, but their telemetry is retained', async () => {
  const resource = { attributes: { 'service.name': 'github-copilot' } };
  const span = (traceId, conv, name, attrs) => JSON.stringify({
    type: 'span', traceId, spanId: name, name, startTime: [1796198392, 0], endTime: [1796198393, 0], resource,
    attributes: { ...(conv && { 'gen_ai.conversation.id': conv }), ...attrs },
  });
  const data = [
    JSON.stringify({
      type: 'span', traceId: 't1', spanId: 'host', name: 'vscode.agent_host.session',
      startTime: [1796198392, 0], endTime: [1796198392, 0], resource: {},
      attributes: { 'gen_ai.conversation.id': 'probe', 'service.name': 'vscode.agent_host' },
    }),
    span('t1', 'probe', 'session.provisioning'),
    span('t1', undefined, 'session.timing.construction_input'),
    span('t2', 'real', 'vscode.agent_host.session'),
    span('t2', 'real', 'session.provisioning'),
    span('t2', 'real', 'chat gpt-4o', { 'gen_ai.operation.name': 'chat' }),
    JSON.stringify({
      hrTime: [1796198392, 0],
      resource: { attributes: { 'service.name': 'copilot-chat', 'session.id': 'non-copilot' } },
      attributes: { 'event.name': 'csdevkit.startup' },
    }),
  ].join('\n');
  const ui = dashboard({ charts: realCharts() });
  await select(ui, localFile('probe.jsonl', data));
  const sel = ui.get('sessionFilter');
  assert.doesNotMatch(sel.innerHTML, /value="(?:probe|non-copilot)"/);
  assert.match(sel.innerHTML, /All sessions \(1\)[\s\S]*value="real"/);
  assert.match(ui.get('kpis').innerHTML, /Sessions<\/div><div class="value">1<\/div>/);
  assert.match(ui.get('clientSide').innerHTML, /GitHub Copilot App \(1\)/);
  assert.doesNotMatch(ui.get('clientSide').innerHTML, /VS Code \(Copilot Chat\)/);
  const { sessions, summary } = ui.window.__analysis;
  assert.deepEqual(sessions.map(s => [s.id, s.empty]).sort(), [['non-copilot', true], ['probe', true], ['real', false]]);
  assert.equal(summary.records, 7);
});

test('unassigned telemetry is separate from dated sessions and never shown as session activity', async () => {
  const ui = dashboard({ charts: new Proxy({
    fmt: String, esc: String,
    statList(el, rows) { el.innerHTML = JSON.stringify(rows); },
  }, { get: (target, key) => target[key] || (() => '') }) });
  const data = [
    { type: 'metric', name: 'github.copilot.code.lines_added',
      resource: { attributes: { 'service.name': 'github-copilot' } },
      dataPoints: [{ attributes: {}, startTime: '2026-10-06T12:27:37Z', endTime: '2026-12-03T11:00:00Z', value: 17 }] },
    { type: 'span', name: 'invoke_agent', spanId: 'inv', traceId: 't',
      resource: { attributes: { 'service.name': 'github-copilot' } },
      attributes: { 'gen_ai.conversation.id': 'real', 'gen_ai.operation.name': 'invoke_agent' },
      startTime: '2026-12-03T10:00:00Z', endTime: '2026-12-03T10:30:00Z' },
  ].map(JSON.stringify).join('\n');
  await select(ui, localFile('metrics.jsonl', data));
  const sel = ui.get('sessionFilter');
  assert.match(sel.innerHTML, /All sessions \(1\)/);
  assert.match(sel.innerHTML, /value="real"[\s\S]*<optgroup label="Other telemetry">/);
  assert.match(sel.innerHTML, /<option value="\(no session.id\)"[^>]*>Unassigned telemetry \(across sessions\)<\/option>/);
  assert.equal(ui.window.__analysis.summary.linesAdded, 17);
  sel.value = parser.NO_SESSION_ID; await sel.change();
  assert.equal(ui.get('clientOverview').hidden, true);
  assert.equal(ui.get('clientSideTitle').textContent, 'Telemetry coverage');
  assert.doesNotMatch(ui.get('clientSide').innerHTML, /Duration|Started/);
  assert.equal(ui.window.__analysis.summary.sessions, 0);
  assert.equal(ui.window.__analysis.summary.linesAdded, 17);
  await select(ui, localFile('unassigned-reloaded.jsonl', data));
  assert.equal(sel.value, parser.NO_SESSION_ID, 'repopulating preserves the unassigned selection');
});

test('both chart headings show their bucket sizes and weekly tooltips cover Monday through Sunday', async () => {
  const ui = dashboard({ charts: realCharts() });
  const log = date => JSON.stringify({ hrTime: [date.getTime() / 1000, 0],
    resource: { attributes: { 'service.name': 'copilot-chat', 'session.id': date.toISOString() } },
    attributes: { 'event.name': 'copilot_chat.session.start' } });
  const start = new Date(2026, 9, 26, 12);
  const day = (date, timeZone) => date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone });
  const loadThrough = end => select(ui, localFile('sessions.jsonl', [log(start), log(end)].join('\n')));

  await loadThrough(new Date(2027, 0, 4, 12));
  assert.ok(ui.get('clientSide').innerHTML.includes(`${day(start)} – ${day(new Date(2026, 10, 1))}`));
  assert.equal(ui.get('clientContext').textContent, 'Per 7 days');
  assert.equal(ui.get('bucketLabel').textContent, 'Per 7 days');
  const utcDay = t => day(new Date(t), 'UTC');
  assert.ok(ui.get('timeline').innerHTML.includes(`${utcDay(Date.UTC(2026, 10, 2))} – ${utcDay(Date.UTC(2026, 10, 8))}`));
  assert.doesNotMatch(ui.get('timeline').innerHTML, /\(UTC\)/);

  await loadThrough(new Date(2026, 10, 16, 12));
  assert.equal(ui.get('clientContext').textContent, 'Per day');
  assert.equal(ui.get('bucketLabel').textContent, 'Per day');
  assert.doesNotMatch(ui.get('timeline').innerHTML, /\(UTC\)/);

  await loadThrough(new Date(2026, 10, 1, 12));
  assert.equal(ui.get('clientContext').textContent, 'Per day');
  assert.equal(ui.get('bucketLabel').textContent, 'Per 6 hours');

  const session = ui.get('sessionFilter');
  session.value = start.toISOString();
  await session.change();
  assert.equal(ui.get('clientContext').textContent, 'Selected session');
  assert.equal(ui.get('bucketLabel').textContent, 'Per minute');
});

test('Today and Last 7 days use the same local bucket boundaries in both charts', async () => {
  const at = (day, hour = 0, minute = 0) => new Date(2026, 2, day, hour, minute).getTime();
  const clock = class extends Date {
    constructor(...args) { super(...(args.length ? args : [at(8, 12)])); }
  };
  const plotted = new Map();
  const ui = dashboard({ clock, charts: {
    ...realCharts(),
    columns(el, buckets, bars, labels) { plotted.set(el, { buckets, labels }); },
  } });
  const log = (id, t, name = 'gen_ai.client.inference.operation.details') => ({
    hrTime: [t / 1000, 0],
    resource: { attributes: { 'service.name': 'copilot-chat', 'session.id': id } },
    attributes: { 'event.name': name, 'gen_ai.request.model': 'test', 'gen_ai.usage.input_tokens': 3, success: true },
  });
  await select(ui, localFile('windows.jsonl', [
    log('earlier', at(2)),
    log('today', at(8)),
    log('today', at(8, 9, 15)),
    log('today', at(8, 9, 45), 'copilot_chat.tool.call'),
    log('today', at(9)),
    log('today', at(9), 'copilot_chat.tool.call'),
  ].map(JSON.stringify).join('\n')));

  const hourMs = 3600e3;
  const todayStarts = Array.from({ length: Math.ceil((at(9) - at(8)) / hourMs) }, (_, i) => at(8) + i * hourMs);
  const weekStarts = Array.from({ length: 7 }, (_, i) => at(2 + i));
  const period = ui.get('periodFilter');
  for (const [value, expected, label, calls, sessions] of [
    ['today', todayStarts, 'Per hour', 2, 1],
    ['7', weekStarts, 'Per day', 3, 2],
  ]) {
    period.value = value;
    await period.change();
    assert.equal(ui.get('clientContext').textContent, label);
    assert.equal(ui.get('bucketLabel').textContent, label);
    const clients = plotted.get(ui.get('clientSide'));
    const activity = plotted.get(ui.get('timeline'));
    assert.deepEqual(Array.from(clients.buckets, b => b.t), expected);
    assert.deepEqual(Array.from(activity.buckets, b => b.t), expected);
    assert.deepEqual(expected.map(clients.labels.formatX), expected.map(activity.labels.formatX));
    assert.equal(clients.buckets.reduce((sum, b) => sum + (b.c0 || 0), 0), sessions);
    assert.equal(activity.buckets.reduce((sum, b) => sum + b.llmCalls, 0), calls);
    assert.equal(activity.buckets.reduce((sum, b) => sum + b.toolCalls, 0), 1);
    assert.equal(ui.window.__analysis.summary.llmCalls, calls + 1, 'keep later calls in the session totals');
    assert.equal(ui.window.__analysis.summary.toolCalls, 2);
    const toolBucket = value === 'today' ? at(8, 9) : at(8);
    assert.equal(activity.buckets.find(b => b.toolCalls).t, toolBucket);
  }
});

test('session dates use first activity while retaining provisioning time separately', async () => {
  const ui = dashboard({ charts: new Proxy({
    fmt: String, esc: String,
    statList(el, rows) { el.innerHTML = JSON.stringify(rows); },
  }, { get: (target, key) => target[key] || (() => '') }) });
  const span = (name, startTime, endTime = startTime) => ({
    type: 'span', name, startTime, endTime, traceId: 't', spanId: name,
    resource: { attributes: { 'service.name': 'github-copilot', 'service.namespace': 'vscode.agent-host' } },
    attributes: { 'gen_ai.conversation.id': 'resumed' },
  });
  const first = '2026-12-02T14:12:42Z', active = '2026-12-03T10:15:57Z', last = '2026-12-03T10:30:00Z';
  await select(ui, localFile('resumed.jsonl', [
    span('session.provisioning', first), span('session.first_turn', active), span('invoke_agent', active, last),
  ].map(JSON.stringify).join('\n')));
  const format = value => new Date(value).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const sel = ui.get('sessionFilter');
  assert.ok(sel.innerHTML.includes('resumed · ' + format(active)));
  sel.value = 'resumed'; await sel.change();
  const rows = new Map(JSON.parse(ui.get('clientSide').innerHTML));
  assert.equal(rows.get('First seen'), format(first));
  assert.equal(rows.get('First activity'), format(active));
  assert.equal(rows.get('Last activity'), format(last));
  assert.equal(rows.get('Activity span'), '14m 3s');
});

test('date presets filter whole sessions by local first activity without changing the export dates', async () => {
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const picker = html.match(/<select id="periodFilter"[^>]*>([\s\S]*?)<\/select>/)[1];
  const initialPeriod = picker.match(/<option value="([^"]*)" selected>/)[1];
  const now = new Date(2026, 11, 17, 12);
  const clock = class extends Date {
    constructor(...args) { super(...(args.length ? args : [now.getTime()])); }
  };
  const ui = dashboard({ clock, initialPeriod });
  const event = (id, offset, hour = 0, name = id) => ({
    hrTime: [new Date(2026, 11, 17 - offset, hour).getTime() / 1000, 0],
    resource: { attributes: { 'service.name': 'copilot-chat', 'session.id': id } },
    attributes: { 'event.name': `copilot_chat.${name}` },
  });
  await select(ui, localFile('periods.jsonl', [
    event('today', 0), event('yesterday', 1), event('week', 6), event('week-out', 7),
    event('month-start', 16), event('month-out', 17), event('thirty', 29), event('thirty-out', 30),
    event('ninety', 89), event('ninety-out', 90), event('future', -1),
    event('week-out', 0, 3, 'resumed'), event(undefined, 0, 2, 'unassigned'),
    { type: 'span', name: 'session.provisioning', traceId: 'today', spanId: 'provisioning',
      startTime: new Date(2026, 11, 16, 23).toISOString(),
      endTime: new Date(2026, 11, 16, 23).toISOString(),
      resource: { attributes: { 'service.name': 'copilot-chat', 'session.id': 'today' } } },
  ].map(JSON.stringify).join('\n')));

  const period = ui.get('periodFilter');
  const session = ui.get('sessionFilter');
  const source = ui.get('source').textContent;
  const date = value => value.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  assert.equal(period.value, 'month');
  assert.equal(ui.window.__analysis.summary.sessions, 5);
  assert.doesNotMatch(session.innerHTML, /Other telemetry/);
  period.value = '';
  await period.change();
  assert.equal(ui.window.__analysis.summary.sessions, 11);
  assert.ok(source.endsWith(`${date(new Date(2026, 11, 17 - 90))} → ${date(new Date(2026, 11, 18))}`));
  assert.match(session.innerHTML, /Other telemetry/);

  session.value = 'week-out';
  await session.change();
  for (const [value, count, included, excluded] of [
    ['7', 3, 'week', 'week-out'],
    ['30', 7, 'thirty', 'thirty-out'],
    ['90', 9, 'ninety', 'ninety-out'],
    ['month', 5, 'month-start', 'month-out'],
    ['today', 1, 'today', 'yesterday'],
  ]) {
    period.value = value;
    await period.change();
    assert.equal(session.value, '');
    assert.match(session.innerHTML, new RegExp(`All sessions \\(${count}\\)`));
    assert.ok(session.innerHTML.includes(`value="${included}"`));
    assert.ok(!session.innerHTML.includes(`value="${excluded}"`));
    assert.doesNotMatch(session.innerHTML, /Other telemetry|future/);
    assert.equal(ui.window.__analysis.summary.sessions, count);
    assert.equal(ui.get('source').textContent, source);
  }
  ui.get('explorerPanel').open = true;
  ui.get('explorerPanel').toggle();
  assert.equal(ui.window.__analysis.summary.records, 2, 'keep provisioning for the matching session');
  assert.equal(ui.get('explorerCount').textContent, '2 match(es)');
  assert.doesNotMatch(ui.get('explorer').innerHTML, /resumed|unassigned/);
  session.value = 'today';
  await session.change();
  period.value = '';
  await period.change();
  assert.equal(session.value, 'today');
  assert.match(session.innerHTML, /All sessions \(11\)/);
});

test('the #wrapped route renders the full export without rereading the file or resetting filters', async () => {
  const log = id => JSON.stringify({ hrTime: [1750000000, 0], body: 'test', resource: { attributes: { 'session.id': id } }, attributes: {} });
  let reads = 0;
  const text = [log('one'), log('two')].join('\n');
  const ui = dashboard({ hash: '#wrapped' });
  assert.equal(ui.get('backToDashboard').hidden, false);
  await select(ui, { name: 'data.jsonl', size: text.length, stream: () => { reads++; return new Blob([text]).stream(); } });
  assert.equal(ui.wrappedCalls.length, 1);
  assert.equal(ui.wrappedCalls[0].records.length, 2);
  assert.match(ui.wrappedCalls[0].label, /^data\.jsonl/);
  assert.equal(ui.get('content').hidden, true);
  assert.equal(ui.get('sessionControls').hidden, true);

  ui.location.hash = '';
  ui.window.hashchange();
  assert.equal(ui.get('backToDashboard').hidden, true);
  assert.equal(ui.get('wrapped').hidden, true);
  assert.equal(ui.get('content').hidden, false);
  assert.equal(ui.get('sessionControls').hidden, false);

  ui.get('periodFilter').value = 'today';
  await ui.get('periodFilter').change();
  assert.match(ui.get('notices').innerHTML, /No sessions started/);
  ui.location.hash = '#wrapped';
  ui.window.hashchange();
  assert.equal(ui.get('content').hidden, true);
  assert.equal(ui.wrappedCalls[1].records, ui.wrappedCalls[0].records);
  ui.location.hash = '';
  ui.window.hashchange();
  assert.equal(ui.get('periodFilter').value, 'today');
  assert.equal(reads, 1);
});

test('static entry point contains all scripts and styles within the deployable directory', () => {
  const publicDir = path.join(root, 'public');
  const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  for (const [, asset] of html.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)="([^"]+)"/g)) {
    assert.ok(!asset.startsWith('/') && !asset.includes('..'), asset);
    assert.ok(fs.existsSync(path.join(publicDir, asset)), `Missing static asset: ${asset}`);
  }
  assert.match(html, /<button id="openFile"/);
  assert.doesNotMatch(fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8'), /\/api\/|fetch\(/);
});

test('debug sections are independently collapsible and closed by default', () => {
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  for (const [id, title, contentId] of [
    ['inventoryPanel', 'Data inventory', 'recordTypes'],
    ['explorerPanel', 'Record explorer', 'explorer'],
  ]) {
    const panel = html.match(new RegExp(`<details\\b([^>]*\\bid="${id}"[^>]*)>([\\s\\S]*?)<\\/details>`));
    assert.ok(panel, `Missing collapsible ${title}`);
    assert.doesNotMatch(panel[1], /\bopen\b/);
    assert.ok(panel[2].includes(`<summary><h2>${title}</h2></summary>`));
    assert.ok(panel[2].includes(`id="${contentId}"`));
  }
});

test('inventory and explorer render on demand and refresh for newly loaded data', async () => {
  const record = name => JSON.stringify({
    body: name,
    resource: { attributes: { 'session.id': 'session-one', 'service.name': 'test' } },
    attributes: { 'event.name': name },
  });
  const ui = dashboard();
  await select(ui, localFile('first.jsonl', record('first.event')));
  assert.equal(ui.window.__analysis.catalogs, undefined);
  assert.equal(ui.window.__analysis.resourceAttributes, undefined);
  assert.equal(ui.get('explorer').innerHTML, '');

  const inventoryPanel = ui.get('inventoryPanel');
  inventoryPanel.open = true;
  inventoryPanel.toggle();
  assert.ok(ui.window.__analysis.catalogs.events.some(event => event.name === 'first.event'));
  await select(ui, localFile('second.jsonl', record('second.event')));
  assert.ok(ui.window.__analysis.catalogs.events.some(event => event.name === 'second.event'));
  assert.ok(!ui.window.__analysis.catalogs.events.some(event => event.name === 'first.event'));
  inventoryPanel.open = false;
  inventoryPanel.toggle();
  assert.equal(ui.window.__analysis.catalogs, undefined);
  assert.equal(ui.get('eventCatalog').innerHTML, '');

  const explorerPanel = ui.get('explorerPanel');
  explorerPanel.open = true;
  explorerPanel.toggle();
  assert.match(ui.get('explorer').innerHTML, /second\.event/);
  explorerPanel.open = false;
  explorerPanel.toggle();
  assert.equal(ui.get('explorer').innerHTML, '');

  await select(ui, localFile('third.jsonl', record('third.event')));
  explorerPanel.open = true;
  explorerPanel.toggle();
  assert.match(ui.get('explorer').innerHTML, /third\.event/);
  assert.doesNotMatch(ui.get('explorer').innerHTML, /first\.event|second\.event/);
});

test('range and session switches show an updating indicator and render only the latest selection', async () => {
  const event = id => JSON.stringify({
    body: id,
    resource: { attributes: { 'service.name': 'copilot-chat', 'session.id': id } },
    attributes: { 'event.name': 'copilot_chat.session.start' },
  });
  const ui = dashboard();
  await select(ui, localFile('sessions.jsonl', [event('one'), event('two')].join('\n')));
  const session = ui.get('sessionFilter');
  const before = ui.window.__analysis;
  const analyzed = [];
  ui.window.CopilotOtel = { ...parser, analyze: (records, options) => { analyzed.push(options.sessionId); return parser.analyze(records, options); } };
  session.value = 'one';
  const first = session.change();
  session.value = 'two';
  const second = session.change();
  assert.equal(ui.get('updating').hidden, false);
  assert.equal(ui.get('content').attributes['aria-busy'], 'true');
  assert.equal(ui.window.__analysis, before, 'analysis waits for the indicator to paint');
  await Promise.all([first, second]);
  assert.deepEqual(analyzed, ['two']);
  assert.equal(ui.get('updating').hidden, true);
  assert.equal(ui.get('content').attributes['aria-busy'], undefined);
  assert.equal(ui.window.__analysis.summary.records, 1);
  assert.equal(ui.get('fusionSessionIdValue').textContent, 'two');
});

test('empty dashboard links to the Copilot OTel setup guide on main', () => {
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const empty = html.match(/<section id="empty"[^>]*>[\s\S]*?<\/section>/)?.[0];
  assert.ok(empty, 'Missing empty dashboard section');
  const guide = empty.match(/href="https:\/\/github\.com\/RHSplinter\/copilot-otel-metrics\/blob\/main\/(docs\/[^"]+\.md)"/)?.[1];
  assert.equal(guide, 'docs/configure-copilot-otel.md');
  assert.ok(fs.existsSync(path.join(root, '..', guide)), `Missing setup guide: ${guide}`);
});

function browserStorage() {
  const entries = new Map();
  let closed = 0, failure = null;
  const window = {
    indexedDB: {
      open() {
        const request = {};
        queueMicrotask(() => {
          request.result = {
            close() { closed++; },
            transaction() {
              const transaction = {};
              const operation = fn => {
                const result = {};
                queueMicrotask(() => {
                  if (failure) {
                    transaction.error = failure;
                    transaction.onabort();
                  } else {
                    result.result = fn();
                    transaction.oncomplete();
                  }
                });
                return result;
              };
              transaction.objectStore = () => ({
                get: key => operation(() => entries.get(key)),
                put: (value, key) => operation(() => { entries.set(key, value); }),
                delete: key => operation(() => { entries.delete(key); }),
              });
              return transaction;
            },
          };
          request.onsuccess();
        });
        return request;
      },
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'public', 'fileAccess.js'), 'utf8'), { window });
  return { access: window.FileAccess, entries, closed: () => closed, fail(error) { failure = error; } };
}

test('file storage remembers only the handle, restores it, and clears it for manual selections', async () => {
  const storage = browserStorage();
  const handle = fileHandle('profile.jsonl', async () => localFile('profile.jsonl', '{}\n'));
  assert.equal(await storage.access.restore(), undefined);
  await storage.access.remember(handle);
  assert.equal(await storage.access.restore(), handle);
  assert.deepEqual([...storage.entries.values()], [handle]);
  await storage.access.remember(null);
  assert.equal(await storage.access.restore(), undefined);
  assert.equal(storage.closed(), 5);
});

test('file storage rejects aborted transactions and closes the database', async () => {
  const storage = browserStorage();
  storage.fail(new Error('Storage quota exceeded'));
  await assert.rejects(storage.access.remember({ name: 'file.jsonl' }), /Storage quota exceeded/);
  assert.equal(storage.entries.size, 0);
  assert.equal(storage.closed(), 1);
});

function realCharts() {
  const self = {};
  vm.runInNewContext(fs.readFileSync(path.join(root, 'public', 'charts.js'), 'utf8'), { self });
  return self.Charts;
}

test('capability tables present load and use dates in the requested column order', async () => {
  const ui = dashboard({ charts: realCharts() });
  const at = day => Date.UTC(2026, 9, 15 + day, 12);
  const span = (name, attributes, day) => JSON.stringify({
    type: 'span', traceId: 'trace', spanId: name + day, name,
    startTime: [at(day) / 1000, 0], endTime: [at(day) / 1000 + 1, 0],
    resource: { attributes: { 'service.name': 'github-copilot' } },
    attributes, status: { code: 0 },
  });
  const context = {
    'github.copilot.context.skills': JSON.stringify(['review', 'unused-skill', 'event-only']),
    'github.copilot.context.custom_agent_names': JSON.stringify(['docs-writer']),
    'github.copilot.context.mcp_server_names': JSON.stringify(['vscode-mcp']),
  };
  await select(ui, localFile('capabilities.jsonl', [
    span('invoke_agent', { ...context, 'gen_ai.conversation.id': 'c1' }, 0),
    span('invoke_agent docs-writer', { ...context, 'gen_ai.agent.name': 'docs-writer', 'gen_ai.conversation.id': 'c1' }, 1),
    span('execute_tool skill review', { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.skill.name': 'review' }, 2),
    span('execute_tool mcp_search', { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'mcp_search' }, 3),
    JSON.stringify({
      ...JSON.parse(span('invoke_agent', {}, 4)),
      events: [{ name: 'github.copilot.skill.invoked', time: [at(4) / 1000, 0], attributes: { 'gen_ai.skill.name': 'review' } }],
    }),
    JSON.stringify({
      hrTime: [at(5) / 1000, 0],
      resource: { attributes: { 'service.name': 'github-copilot' } },
      attributes: { 'event.name': 'github.copilot.skill.invoked', 'github.copilot.skill.name': 'event-only' },
    }),
  ].join('\n')));

  const date = day => new Date(at(day)).toLocaleDateString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric',
  });
  assert.ok(ui.get('capSkillsUnused').innerHTML.includes(`Last loaded: ${date(1)}. Last used: –`));
  const headers = id => [...ui.get(id).innerHTML.matchAll(/<th[^>]*>([^<]+)<\/th>/g)].map(([, label]) => label);
  assert.deepEqual(headers('capAgents'), ['Agent', 'Invocations', 'Turns', 'Failed', 'Avg duration', 'Tokens in / out', 'Last used']);
  assert.deepEqual(headers('capSkills'), ['Skill', 'Invocations', 'Failed', 'Avg duration', 'Loaded in', 'Last loaded', 'Last used']);
  assert.deepEqual(headers('capMcp'), ['MCP server', 'Tool calls', 'Tools used', 'Failed', 'Avg duration', 'Loaded in', 'Last loaded', 'Last used']);

  const cells = (id, name) => {
    const row = ui.get(id).innerHTML.split('</tr>').find(r => r.includes(`<td class="">${name}`));
    assert.ok(row, `Missing ${name} in ${id}`);
    return [...row.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map(([, value]) => value);
  };
  for (const [id, name, usedDay] of [
    ['capSkills', '<code>review</code>', 4], ['capSkills', '<code>event-only</code>', 5],
    ['capMcp', 'vscode-mcp', 3], ['capCustomAgents', 'docs-writer', 1],
  ]) {
    const columns = headers(id);
    const values = cells(id, name);
    assert.equal(values[columns.indexOf('Last loaded')], date(1), id);
    assert.equal(values[columns.indexOf('Last used')], date(usedDay), id);
  }
  assert.equal(cells('capSkills', '<code>review</code>')[1], '1');
  assert.equal(cells('capSkills', '<code>event-only</code>')[1], '–');
  assert.doesNotMatch(ui.get('capSkillsUnused').innerHTML, /event-only/);
  assert.equal(cells('capAgents', 'Copilot CLI').at(-1), date(4));
  assert.equal(cells('capAgents', 'docs-writer').at(-1), date(1));
});

test('histogram labels distinct whole counts and aligns gridlines with matching bars', () => {
  const { histogram } = realCharts();
  for (const [max, count, expected] of [[1, 1, [0, 1]], [5, 4, [0, 2, 4, 6]]]) {
    const el = { innerHTML: '' };
    histogram(el, [{ label: '0', count: max }, { label: '1', count }]);
    const ticks = [...el.innerHTML.matchAll(/text-anchor="end">(\d+)<\/text>/g)].map(([, value]) => Number(value));
    const gridlines = [...el.innerHTML.matchAll(/class="grid-line"[^>]+ y1="([^"]+)"/g)];
    const bars = [...el.innerHTML.matchAll(/<rect [^>]+ y="([^"]+)"[^>]+style="fill:/g)];
    assert.deepEqual(ticks, expected);
    assert.equal(gridlines[ticks.indexOf(count)][1], bars[1][1]);
  }
});

test('column axes use rounded independent scales while preserving data and positions', () => {
  const { columns } = realCharts();
  const el = { innerHTML: '' };
  columns(el, [{ t: 1, calls: 8546, tokens: 1000000 }], [{ key: 'calls', label: 'Calls' }], {
    formatX: () => 'Date', line: { key: 'tokens', label: 'Tokens', color: 'orange' },
  });
  const left = [...el.innerHTML.matchAll(/text-anchor="end">([^<]+)<\/text>/g)].map(([, value]) => value);
  assert.deepEqual(left, ['0', '2,500', '5,000', '7,500', '10.0k']);
  assert.match(el.innerHTML, />1\.00M<\/text>/);
  assert.match(el.innerHTML, /Calls: 8,546/);
  const barY = Number(el.innerHTML.match(/<rect x="[^"]+" y="([^"]+)"[^>]+style="fill:/)[1]);
  assert.ok(Math.abs(barY - (206 - 196 * 8546 / 10000)) < 1e-9);

  columns(el, [{ t: 1, calls: 1 }], [{ key: 'calls', label: 'Calls' }], { formatX: () => 'Date' });
  assert.deepEqual([...el.innerHTML.matchAll(/text-anchor="end">([^<]+)<\/text>/g)].map(([, value]) => value), ['0', '1']);

  columns(el, [{ t: 1, calls: 248 }], [{ key: 'calls', label: 'Calls' }], { formatX: () => 'Date' });
  assert.deepEqual([...el.innerHTML.matchAll(/text-anchor="end">([^<]+)<\/text>/g)].map(([, value]) => value), ['0', '100', '200', '300']);
});

test('histograms round their upper scale without changing the displayed counts', () => {
  const { histogram } = realCharts();
  const el = { innerHTML: '' };
  histogram(el, [{ label: '1', count: 2843 }]);
  const ticks = [...el.innerHTML.matchAll(/text-anchor="end">([^<]+)<\/text>/g)].map(([, value]) => value);
  assert.deepEqual(ticks, ['0', '1,000', '2,000', '3,000']);
  assert.match(el.innerHTML, /Count: 2,843/);
  const barY = Number(el.innerHTML.match(/<rect x="[^"]+" y="([^"]+)"[^>]+style="fill:/)[1]);
  assert.ok(Math.abs(barY - (220 - 210 * 2843 / 3000)) < 1e-9);
});

test('line chart uses rounded percentage ticks without rounding tooltip data', () => {
  const { lines } = realCharts();
  const el = { innerHTML: '' };
  lines(el, [{ label: 'A', values: [0.683] }], [{ label: 'Survival' }], { percent: true, min: 0.683, max: 1 });
  const ticks = [...el.innerHTML.matchAll(/text-anchor="end">([^<]+)<\/text>/g)].map(([, value]) => value);
  assert.deepEqual(ticks, ['60%', '70%', '80%', '90%', '100%']);
  assert.match(el.innerHTML, /Survival: 68\.3%/);

  lines(el, [{ label: '5 s', values: [0.9] }], [{ label: 'Survival' }], { percent: true });
  assert.doesNotMatch(el.innerHTML, /n=12|Samples: 12/);
});

test('edit decisions shows one bar per source and uses events only when a counter is missing', async () => {
  const ui = dashboard({ charts: realCharts() });
  const resource = { attributes: { 'service.name': 'copilot-chat' } };
  const event = (name, attributes) => ({
    hrTime: [1750000000, 0], resource, attributes: { 'event.name': name, ...attributes },
  });
  const records = [
    { type: 'metric', name: 'copilot_chat.edit.acceptance.count', resource,
      dataPoints: [{ startTime: [1749999900, 0], endTime: [1750000000, 0], value: 4, attributes: {
        'copilot_chat.edit.source': 'chat_editing', 'copilot_chat.edit.outcome': 'accepted',
      } }] },
    event('copilot_chat.edit.feedback', { outcome: 'rejected' }),
    event('copilot_chat.edit.hunk.action', { outcome: 'rejected' }),
    event('copilot_chat.inline.done', { accepted: true }),
  ];
  await select(ui, localFile('edits.jsonl', records.map(JSON.stringify).join('\n')));

  const outcomes = () => [...ui.get('editOutcomes').innerHTML.matchAll(/class="lbl" title="([^"]+)"[\s\S]*?class="val">([^<]+)</g)]
    .map(([, source, rate]) => [source, rate]);
  assert.deepEqual(outcomes(), [['chat_editing', '100.0% accepted'], ['inline_chat', '100.0% accepted'], ['chat_editing_hunk', '0.0% accepted']]);
  await select(ui, localFile('edit-events.jsonl', records.slice(1).map(JSON.stringify).join('\n')));
  assert.deepEqual(outcomes().find(([source]) => source === 'chat_editing'), ['chat_editing', '0.0% accepted']);
});

test('edit survival shows separate source panels with sample ranges and a shared scale', async () => {
  const ui = dashboard({ charts: realCharts() });
  const resource = { _rawAttributes: [['service.name', 'copilot-chat'], ['session.id', 'win-1']], _asyncAttributesPending: false };
  const survivalLog = (delay, fourGram, source = 'apply_patch') => JSON.stringify({
    hrTime: [1750000000, 0], hrTimeObserved: [1750000000, 0], resource,
    instrumentationScope: { name: 'copilot-chat' },
    attributes: {
      'event.name': 'copilot_chat.edit.survival', edit_source: source,
      time_delay_ms: delay, survival_rate_four_gram: fourGram, survival_rate_no_revert: 1,
    },
  });
  await select(ui, localFile('survival.jsonl', [
    survivalLog(5000, 1), survivalLog(5000, 0.8), survivalLog(30000, 0.7), survivalLog(5000, 0.36, 'replace_string'),
  ].join('\n')));

  const html = ui.get('survival').innerHTML;
  assert.deepEqual([...html.matchAll(/class="survival-source"><header><h3><code>([^<]+)<\/code><\/h3><span class="muted">([^<]+)</g)]
    .map(([, source, samples]) => [source, samples]), [['apply_patch', '1–2 samples per delay'], ['replace_string', '1 sample per delay']]);
  const ticks = id => [...ui.get(id).innerHTML.matchAll(/text-anchor="end">([^<]+)/g)].map(([, tick]) => tick);
  assert.equal(ticks('survival-0')[0], '20%');
  assert.deepEqual(ticks('survival-0'), ticks('survival-1'));
  assert.doesNotMatch(html, /n=\d+|Samples:/);
  assert.match(fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8'), /VS Code only/);
});

test('Tokens by model omits routing names without changing call counts or latency', async () => {
  const routingModels = ['auto', 'hydrafusion', 'hydrafusion-max'];
  const lines = [...routingModels, 'auto'].map((model, i) => JSON.stringify({
    type: 'span', traceId: 'trace', spanId: `call-${i}`, name: `chat ${model}`,
    startTime: [1791969000 + i, 0], endTime: [1791969001 + i, 0],
    resource: { attributes: { 'service.name': 'github-copilot' } },
    attributes: {
      'gen_ai.operation.name': 'chat', 'gen_ai.request.model': model,
      'gen_ai.usage.input_tokens': 100, 'gen_ai.usage.output_tokens': 10,
      ...(i === routingModels.length && { 'gen_ai.response.model': 'gpt-4o' }),
    },
  }));
  const ui = dashboard({ charts: realCharts() });
  await select(ui, localFile('routing-models.jsonl', lines.join('\n')));

  const tokens = ui.get('tokensByModel').innerHTML;
  assert.ok(tokens.includes('>gpt-4o</div>'), 'a concrete response model is shown even when the request uses Auto');
  for (const model of routingModels) {
    assert.ok(!tokens.includes(`>${model}</div>`), `${model} is hidden in the token chart`);
    assert.ok(ui.get('callsByModel').innerHTML.includes(`>${model}</div>`));
    assert.ok(ui.get('latency').innerHTML.includes(`>${model}</td>`));
  }
  assert.equal(ui.window.__analysis.summary.inputTokens, 400);
});

test('Next Edit Suggestions models are shown in their own card, not in the model charts', async () => {
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  assert.match(html, /<section class="card" id="nesCard" hidden>/);
  assert.match(html, /Next Edit Suggestion \(NES\) models are used to generate inline code suggestions in your IDE while you are writing\./);
  const res = { attributes: { 'service.name': 'copilot-chat' } };
  const event = (model, inTok, outTok, responseModel) => JSON.stringify({ hrTime: [1791969000, 0], resource: res,
    attributes: { 'event.name': 'gen_ai.client.inference.operation.details', 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': model, 'gen_ai.response.model': responseModel, 'gen_ai.usage.input_tokens': inTok, 'gen_ai.usage.output_tokens': outTok } });
  const hist = (name, model, value, attrs) => JSON.stringify({ type: 'metric', name, unit: 's', resource: res,
    dataPoints: [{ attributes: { 'gen_ai.request.model': model, ...attrs }, startTime: [1791969000, 0], endTime: [1791969100, 0], value }] });
  const lines = [event('copilot-nes-pandia-25', 2000, 60, 'claude-opus-5.5'), event('gpt-4o', 1000, 40, 'copilot-nes-pandia-25'), event('claude-opus-5.5', 500, 50),
    hist('gen_ai.client.operation.duration', 'copilot-nes-pandia-25', { count: 2, sum: 1, max: 0.6 }),
    hist('gen_ai.client.operation.duration', 'claude-opus-5.5', { count: 1, sum: 3, max: 3 })];
  const ui = dashboard({ charts: realCharts() });
  await select(ui, localFile('nes.jsonl', lines.join('\n')));
  assert.equal(ui.get('nesCard').hidden, false);
  for (const id of ['tokensByModel', 'callsByModel', 'latency']) {
    assert.match(ui.get(id).innerHTML, /claude-opus-5\.5/);
    assert.doesNotMatch(ui.get(id).innerHTML, /copilot-nes/, `${id} excludes NES models`);
  }
  assert.match(ui.get('nesTokens').innerHTML, /copilot-nes-pandia-25/);
  assert.doesNotMatch(ui.get('nesTokens').innerHTML + ui.get('nesTable').innerHTML, /claude/);
  assert.match(ui.get('nesTable').innerHTML, /copilot-nes-pandia-25[\s\S]*>2<[\s\S]*>1,500<[\s\S]*>50<[\s\S]*500 ms/);
  assert.match(ui.get('kpis').innerHTML, />3<\/div><div class="sub">1 model\(s\) \+ 1 NES</);

  const durationOnly = hist('gen_ai.client.operation.duration', 'copilot-nes-lysithea-24', { count: 4, sum: 3, max: 1 });
  await select(ui, localFile('mixed-nes.jsonl', [...lines, durationOnly].join('\n')));
  assert.match(ui.get('nesTable').innerHTML, /copilot-nes-pandia-25/);
  assert.match(ui.get('nesTable').innerHTML, /copilot-nes-lysithea-24<\/td><td class="num">4<\/td><td class="num">–<\/td><td class="num">–<\/td><td class="num">750 ms<\/td>/);
  assert.doesNotMatch(ui.get('nesTokens').innerHTML, /copilot-nes-lysithea-24/);
  assert.match(ui.get('kpis').innerHTML, /LLM calls<\/div><div class="value">7<\/div><div class="sub">1 model\(s\) \+ 2 NES</);
  assert.match(ui.get('kpis').innerHTML, /Input \/ output tokens<\/div><div class="value">3,500 \/ 150<\/div><div class="sub">1,167 \/ 50 per call</);
  assert.equal(ui.window.__analysis.timeline.buckets.reduce((sum, bucket) => sum + bucket.llmCalls, 0), 3);

  await select(ui, localFile('latency-only.jsonl', durationOnly));
  assert.equal(ui.get('nesCard').hidden, false);
  assert.match(ui.get('nesTable').innerHTML, /copilot-nes-lysithea-24/);
  assert.doesNotMatch(ui.get('latency').innerHTML, /copilot-nes/);
  assert.match(ui.get('kpis').innerHTML, /LLM calls<\/div><div class="value">4<\/div><div class="sub">0 model\(s\) \+ 1 NES</);

  const tokenUsage = hist('gen_ai.client.token.usage', 'copilot-nes-lysithea-24', { count: 4, sum: 400, max: 100 });
  await select(ui, localFile('metrics-only.jsonl', [durationOnly, tokenUsage].join('\n')));
  assert.equal(ui.window.__analysis.summary.llmCalls, 4, 'duration metrics do not duplicate calls counted from token usage');

  const outputOnly = hist('gen_ai.client.token.usage', 'copilot-nes-lysithea-24', { count: 4, sum: 50, max: 20 },
    { 'gen_ai.token.type': 'output', 'gen_ai.response.model': 'gpt-4o' });
  await select(ui, localFile('output-only.jsonl', [outputOnly, durationOnly].join('\n')));
  assert.match(ui.get('kpis').innerHTML, /LLM calls<\/div><div class="value">4<\/div><div class="sub">0 model\(s\) \+ 1 NES</);
  assert.match(ui.get('nesTable').innerHTML, /copilot-nes-lysithea-24<\/td><td class="num">4<\/td>/);
  assert.match(ui.get('nesTokens').innerHTML, /50 out/);

  const aliased = event('copilot-nes-pandia-25', 100, 10, 'copilot-nes-lysithea-24');
  await select(ui, localFile('aliased-nes.jsonl', [aliased, durationOnly].join('\n')));
  assert.equal(ui.window.__analysis.summary.llmCalls, 1, 'a duration series keyed by the other NES ID does not add calls');
  assert.match(ui.get('nesTable').innerHTML, /750 ms/, 'duration remains visible without adding to the total');

  const durationWithAlias = hist('gen_ai.client.operation.duration', 'copilot-nes-lysithea-24', { count: 1, sum: 0.8, max: 0.8 },
    { 'gen_ai.response.model': 'copilot-nes-pandia-25' });
  await select(ui, localFile('aliased-duration.jsonl', [event('copilot-nes-pandia-25', 100, 10), durationWithAlias].join('\n')));
  assert.equal(ui.window.__analysis.summary.llmCalls, 1, 'a call counted under either NES ID on a duration series is not added again');

  await select(ui, localFile('plain.jsonl', event('claude-opus-5.5', 1, 1)));
  assert.equal(ui.get('nesCard').hidden, true);
});

test('Fusion panel sits below the KPIs, visualizes escaped model activity and clears on session switch', async () => {
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const at = id => html.indexOf(`id="${id}"`);
  assert.ok(at('kpis') < at('fusionPanel') && at('fusionPanel') < at('timeline'), 'panel is between the KPI row and Activity over time');
  assert.ok(at('fusionRequestOverview') < at('fusionInvocations'), 'timeline precedes request details');
  assert.match(html, /<h2>Session details <span class="badge" id="fusionBadge" hidden>Copilot Fusion<\/span><\/h2>/);
  assert.match(html.slice(at('fusionPanel'), at('fusionPattern')), /<button id="downloadSession"/);
  assert.doesNotMatch(html.slice(0, at('content')), /sessionTags|downloadSession/);
  assert.doesNotMatch(html.slice(at('fusionPanel'), at('timeline')), /signature|detected by|evidence/i);

  const res = { attributes: { 'service.name': 'github-copilot' } };
  const span = (id, parent, sec, attrs, ms = 1000, trace = 't1') => JSON.stringify({ type: 'span', traceId: trace, spanId: id, parentSpanId: parent,
    name: `chat ${attrs['gen_ai.request.model']}`, startTime: [1791969000 + sec, 0], endTime: [1791969000 + sec + ms / 1000, 0], attributes: attrs, resource: res });
  const lines = [span('auto1', 'inv', 0, { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'auto', 'github.copilot.turn_id': '0' }, 0)];
  for (let i = 59; i >= 0; i--) lines.push(span('c' + i, 'inv', 1 + i, { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': i < 29 || i === 59 ? '<img src=x onerror=alert(1)>' : 'claude-opus-5.5', 'gen_ai.usage.input_tokens': 10, 'github.copilot.nano_aiu': 2000000000, 'github.copilot.turn_id': '0', 'gen_ai.response.finish_reasons': ['tool_calls'] }, i === 0 ? 40000 : 1000));
  const invoke = (id, sec, attrs) => span(id, undefined, sec, { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.conversation.id': 'conv-fusion', ...attrs }, 100000);
  lines.push(invoke('partial', 120, {}));
  lines.push(invoke('cancelled', 110, { 'error.type': 'Cancelled', 'gen_ai.response.finish_reasons': ['error'] }));
  lines.push(invoke('inv', 0, { 'github.copilot.nano_aiu': 10000000000, 'gen_ai.response.finish_reasons': ['stop'] }));
  lines.push(span('partial-2', 'partial', 122, { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'gpt-4o' }));
  lines.push(span('partial-1', 'partial', 121, { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'gpt-4o', 'gen_ai.usage.input_tokens': 0, 'github.copilot.nano_aiu': 500000000, 'gen_ai.response.finish_reasons': ['error'] }));
  lines.push(span('p1', undefined, 0, { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'gpt-4o', 'gen_ai.conversation.id': 'conv-plain' }, 1000, 't2'));
  lines.push(span('other', undefined, 0, { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.conversation.id': 'conv-other', 'github.copilot.nano_aiu': 2000000000 }, 1000, 't3'));

  const ui = dashboard({ charts: realCharts() });
  await select(ui, localFile('fusion.jsonl', lines.join('\n')));
  const panel = ui.get('fusionPanel'), sel = ui.get('sessionFilter');
  assert.equal(panel.hidden, true, 'hidden for All sessions');
  assert.match(ui.get('kpis').innerHTML, /Overall est\. cost<\/div>.*?\$0\.13.*?12\.5 AI credits/);
  assert.match(sel.innerHTML, /value="conv-fusion"[^>]*>\[Fusion\] /);
  assert.doesNotMatch(sel.innerHTML, /\[Fusion\] conv-plain|value="conv-plain"[^>]*>\[/);

  sel.value = 'conv-fusion';
  await sel.change();
  assert.match(ui.get('kpis').innerHTML, /Session est\. cost<\/div>.*?\$0\.11.*?10\.5 AI credits/);
  assert.doesNotMatch(ui.get('kpis').innerHTML, /partial/);
  assert.equal(panel.hidden, false);
  assert.equal(ui.get('fusionBadge').hidden, false, 'Fusion sessions are labelled');
  const inv = ui.get('fusionInvocations');
  const overview = ui.get('fusionRequestOverview');
  const text = s => s.replace(/<[^>]+>/g, '');
  const summaries = [...inv.innerHTML.matchAll(/<summary>(.*?)<\/summary>/g)].map(([, summary]) => text(summary));
  assert.deepEqual(summaries.map(summary => summary.match(/^Chat turn \d+/)?.[0]), ['Chat turn 1', 'Chat turn 2', 'Chat turn 3']);
  assert.match(summaries[0], /60 model calls.*Result: Stopped.*Estimated cost: \$0\.10 · 10 AI credits.*Calls 1–29 &lt;img.*Calls 30–59 claude-opus-5\.5.*Call 60 &lt;img/);
  assert.match(summaries[1], /0 model calls.*Result: Cancelled.*Estimated cost: Not recorded/);
  assert.match(summaries[2], /2 model calls.*Result: Not recorded.*Estimated cost: &lt;\$0\.01 · 0\.5 AI credits \(partial: 1 of 2 calls\)/, 'call failure is not promoted to a request result');
  const rows = [...overview.innerHTML.matchAll(/<button[^>]*aria-controls="([^"]*)"[^>]*>(.*?)<\/button>/g)];
  assert.deepEqual(rows.map(([, id]) => id), ['fusion-request-1', 'fusion-request-2', 'fusion-request-3']);
  assert.match(overview.innerHTML, /Local time/);
  const firstLanes = [...rows[0][2].matchAll(/<span class="fusion-time-lane">(.*?)<\/span>/g)].map(([, lane]) => lane);
  assert.equal(firstLanes.length, 3, 'an overlap uses a second model-call lane');
  assert.match(firstLanes[0], /Chat turn 1[^"]*1m 40s" style="left:0%;width:45\.45/);
  assert.match(firstLanes[1], /Call 1: &lt;img[^"]*40\.00 s" style="left:0\.45[^;]*%;width:18\.18/);
  assert.match(firstLanes[2], /Call 30: claude-opus-5\.5/);
  assert.match(rows[0][2], /50 of 60 model calls charted/);
  assert.match(rows[1][2], /Chat turn 2[^"]*" style="left:50%/);
  assert.doesNotMatch(rows[1][2], /Call \d:/, 'no call bar for a call-free request');
  assert.match(text(rows[1][2]), /Not recorded/);
  assert.doesNotMatch(overview.innerHTML, /\bResult\b|Cancelled|Stopped/, 'results are only shown in the details');
  assert.match(text(rows[2][2]), /&lt;\$0\.01 \(partial\)/);

  const all = ['fusionPattern', 'fusionModelUsage', 'fusionRouting', 'fusionRequestOverview', 'fusionInvocations'].map(id => ui.get(id).innerHTML).join('');
  assert.doesNotMatch(all, /<img/, 'metadata is escaped');
  assert.doesNotMatch(text(all), /signature|evidence|line \d|span id|turn id|Not exported|Unavailable/i, 'no internal provenance details');
  assert.doesNotMatch(text(overview.innerHTML + inv.innerHTML), /\brequest(?:s)?\b/i, 'chat turn labels replace requests');
  assert.match(rows[0][2], /class="fusion-turn-duration">1m 40s<\/span><span>\$0\.10<\/span>/);
  assert.equal(ui.get('fusionPattern').innerHTML, '', 'pattern only shown when exported');
  assert.doesNotMatch(html, /fusionModelShare/, 'calls per model are shown once, in LLM calls by model');
  assert.match(ui.get('fusionModelUsage').innerHTML, /300 in/);
  assert.match(ui.get('fusionModelUsage').innerHTML, /title="gpt-4o"[\s\S]*?<span class="sub-val">0 in<\/span><span class="sub-val">– out<\/span>/, 'recorded zero differs from missing token usage');
  assert.match(html, /Tokens and AI credits per model/);
  assert.doesNotMatch(html, /AI credits are Copilot's billing units for model use|fusionCreditsNote/);
  assert.doesNotMatch(html.slice(at('fusionPanel'), at('timeline')), /separate from tokens|Fusion decisions|Cost is estimated at|Bars show start time|Expand a chat turn/);
  assert.match(ui.get('fusionModelUsage').innerHTML, /60 credits/);
  assert.doesNotMatch(text(all + ui.get('fusionModelUsage').innerHTML), /\bAIU\b/);
  assert.match(inv.innerHTML, /<th class="num">Estimated cost<\/th>[\s\S]*Requested tools[\s\S]*<td class="num">\$0\.02<\/td>/);
  assert.equal((inv.innerHTML.match(/<table class="fusion-calls">[\s\S]*?<\/table>/)[0].match(/<tr>/g) || []).length, 51, '50 call rows plus header');
  inv.click({ target: { getAttribute: () => 'calls:0' } });
  assert.equal((inv.innerHTML.match(/<table class="fusion-calls">[\s\S]*?<\/table>/)[0].match(/<tr>/g) || []).length, 61);
  assert.doesNotMatch(inv.innerHTML, /Show more calls/);
  assert.match(overview.innerHTML, /Call 60: &lt;img/, 'showing more calls adds them to the timeline');
  assert.doesNotMatch(overview.innerHTML, /50 of 60 model calls charted/);

  sel.value = 'conv-plain';
  await sel.change();
  assert.match(ui.get('kpis').innerHTML, /Session est\. cost<\/div><div class="value">-<\/div><\/div>/);
  assert.equal(panel.hidden, false, 'shown for any session with model calls');
  assert.equal(ui.get('fusionBadge').hidden, true, 'without the Fusion label');
  assert.equal(ui.get('fusionUsageTitle').textContent, 'Tokens per model', 'credits are omitted when none are recorded');
  assert.doesNotMatch(ui.get('fusionModelUsage').innerHTML, /credits/i);
  assert.doesNotMatch(inv.innerHTML, /Chat turn 1/, 'stale contents are replaced');
  assert.doesNotMatch(ui.get('fusionRouting').innerHTML, /Model routing|switch/i, 'no routing chips without switches');
  assert.match(ui.get('fusionRouting').innerHTML, /How each model was used[\s\S]*Median call duration[\s\S]*gpt-4o/);
  assert.doesNotMatch(ui.get('fusionRouting').innerHTML, /Prompt cache hit|time to first token|Calls by role|Reasoning/, 'columns without recorded values are hidden');

  sel.value = '';
  await sel.change();
  assert.equal(panel.hidden, true, 'hidden for All sessions');
  assert.equal(inv.innerHTML, '', 'contents are cleared');
  assert.equal(overview.innerHTML, '');
  assert.equal(ui.get('fusionModelUsage').innerHTML, '');
  assert.equal(ui.get('fusionRouting').innerHTML, '');

  sel.value = 'conv-fusion';
  await sel.change();
  assert.equal(panel.hidden, false);
  await select(ui, localFile('other.jsonl', lines[lines.length - 1]));
  assert.equal(panel.hidden, true, 'loading a different file clears the panel');
  assert.equal(inv.innerHTML, '');
  assert.equal(overview.innerHTML, '');
});

test('Fusion request timeline follows pagination without charting untimed or unlinked calls', async () => {
  const resource = { attributes: { 'service.name': 'github-copilot' } };
  const span = (spanId, name, attributes, time, parentSpanId) => ({
    type: 'span', traceId: 't', spanId, name, attributes: { 'gen_ai.conversation.id': 'conv', ...attributes },
    resource, parentSpanId, startTime: time, endTime: time,
  });
  const invoke = (n, time) => span(`inv-${n}`, 'invoke_agent', { 'gen_ai.operation.name': 'invoke_agent', 'github.copilot.nano_aiu': 0 }, time);
  const time = i => [1791969000 + i, 0];
  const lines = [
    invoke('untimed', null),
    span('unlinked', 'chat gpt-4o', { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'gpt-4o' }, time(0)),
    ...Array.from({ length: 22 }, (_, i) => invoke(i, time(i))),
    span('auto', 'chat auto', { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'auto' }, time(0), 'inv-0'),
  ];
  const ui = dashboard({ charts: realCharts() });
  await select(ui, localFile('requests.jsonl', lines.map(o => JSON.stringify(o)).join('\n')));
  const sel = ui.get('sessionFilter');
  sel.value = 'conv';
  await sel.change();

  const overview = ui.get('fusionRequestOverview'), inv = ui.get('fusionInvocations');
  const chartedIds = () => [...overview.innerHTML.matchAll(/aria-controls="fusion-request-(\d+)"/g)].map(([, n]) => Number(n));
  assert.equal(chartedIds().at(-1), 20);
  assert.match(overview.innerHTML, /Estimated cost: \$0\.00/);
  assert.match(overview.innerHTML, /class="fusion-time-bar point" title="Chat turn 1[^"]*0s"/);
  inv.click({ target: { getAttribute: () => 'invocations' } });
  assert.equal(chartedIds().at(-1), 22);
  assert.match(inv.innerHTML, /Chat turn 23<\/strong> <span class="muted">· Time not recorded/);
  assert.match(inv.innerHTML, /<strong>Unlinked calls<\/strong>/);
});

test('Fusion model routing charts the context window and tables switches, served-by-another-model calls and model use', async () => {
  const res = { attributes: { 'service.name': 'github-copilot' } };
  const at = sec => [1791969000 + sec, 0];
  const chat = (id, sec, attrs) => ({ type: 'span', traceId: 't', spanId: id, parentSpanId: 'inv', name: 'chat', startTime: at(sec), endTime: at(sec + 1), resource: res,
    attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.usage.input_tokens': 1000, ...attrs } });
  const lines = [
    { type: 'span', traceId: 't', spanId: 'auto', parentSpanId: 'inv', name: 'chat auto', startTime: at(0), endTime: at(0), resource: res, attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'auto' } },
    chat('c1', 1, { 'gen_ai.request.model': 'claude-opus-5.5', 'gen_ai.response.model': 'claude-opus-5-5', 'github.copilot.initiator': 'user', 'gen_ai.usage.cache_read.input_tokens': 900 }),
    chat('c2', 3, { 'gen_ai.request.model': 'claude-opus-5.5', 'gen_ai.response.model': '<b>luna</b>', 'github.copilot.initiator': 'agent', 'gen_ai.usage.cache_write.input_tokens': 800, 'github.copilot.nano_aiu': 2e9 }),
    { type: 'span', traceId: 't', spanId: 'inv', name: 'invoke_agent', startTime: at(0), endTime: at(10), resource: res,
      attributes: { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.conversation.id': 'conv-route' },
      events: [
        { name: 'github.copilot.session.usage_info', time: at(1), attributes: { 'github.copilot.current_tokens': 150000, 'github.copilot.token_limit': 200000 } },
        { name: 'github.copilot.session.compaction_start', time: at(4), attributes: { 'github.copilot.compaction.attempt_id': 'k' } },
        { name: 'github.copilot.session.compaction_complete', time: at(5), attributes: { 'github.copilot.compaction.attempt_id': 'k', 'github.copilot.pre_tokens': 190000, 'github.copilot.post_tokens': 60000 } },
        { name: 'github.copilot.session.usage_info', time: at(6), attributes: { 'github.copilot.current_tokens': 60000, 'github.copilot.token_limit': 272000 } },
      ] },
  ];
  const ui = dashboard({ charts: realCharts() });
  await select(ui, localFile('route.jsonl', lines.map(o => JSON.stringify(o)).join('\n')));
  const sel = ui.get('sessionFilter');
  sel.value = 'conv-route'; await sel.change();
  const routing = ui.get('fusionRouting').innerHTML;
  const text = routing.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  assert.doesNotMatch(routing, /<b>luna/, 'model names are escaped');
  assert.match(text, /1 model switch 1 call served by another model 800 tokens re-cached after switches 1 context compaction/);
  assert.match(routing, /<svg[^>]*aria-label="Context window over time"[\s\S]*class="ctx-limit"[\s\S]*Compacted 190\.0k → 60\.0k/);
  assert.match(text, /Model switches .*claude-opus-5\.5 → &lt;b&gt;luna&lt;\/b&gt; .*800/, 'switch shows both models and the re-cached tokens');
  assert.match(text, /Calls served by a different model .*Chat turn 1 claude-opus-5\.5 &lt;b&gt;luna&lt;\/b&gt; 1,000 \/ – \$0\.02/);
  assert.match(text, /How each model was used .*User turn .*Agent step .*claude-opus-5\.5 .*90\.0%/, 'roles and cache hit rate per served model');
  assert.match(text, /How each model was used .*Tokens re-cached .*&lt;b&gt;luna&lt;\/b&gt; [^|]*?800/, 'per-model re-cached tokens are shown');
  assert.match(routing, /aria-controls="fusion-request-1"/, 'chat turns link to their details');
});

test('the shared timeline shows compact chat-turn durations at unit boundaries', async () => {
  const resource = { attributes: { 'service.name': 'github-copilot' } };
  const span = (id, parent, start, duration, attributes) => ({
    type: 'span', traceId: 'fit', spanId: id, parentSpanId: parent, name: attributes['gen_ai.operation.name'],
    startTime: [1791969000 + start, 0],
    ...(duration === undefined ? {} : { endTime: [1791969000 + start + duration, 0] }),
    attributes: { 'gen_ai.conversation.id': 'conv-fit', ...attributes }, resource,
  });
  const invoke = (id, start, duration) => span(id, undefined, start, duration, { 'gen_ai.operation.name': 'invoke_agent' });
  const durations = [0, 0.5, 1, 59.5, 60, 3599, 3600, 3661, undefined];
  const lines = durations.map((duration, i) => invoke(`turn-${i}`, i * 4000, duration));
  lines.push(span('auto', 'turn-0', 0, 0, { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'auto' }));
  const ui = dashboard({ charts: realCharts() });
  await select(ui, localFile('fit.jsonl', lines.map(o => JSON.stringify(o)).join('\n')));
  const sel = ui.get('sessionFilter');
  sel.value = 'conv-fit'; await sel.change();
  assert.equal(ui.get('fusionSessionId').hidden, false);
  assert.equal(ui.get('fusionSessionIdValue').textContent, 'conv-fit');
  const timeline = ui.get('fusionRequestOverview').innerHTML;
  assert.match(timeline, /Local time/);
  const labels = [...timeline.matchAll(/class="fusion-turn-duration">([^<]+)<\/span>/g)].map(([, value]) => value);
  assert.deepEqual(labels, ['0s', '&lt;1s', '1s', '59s', '1m 0s', '59m 59s', '1h 0m', '1h 1m', '–']);
});

test('shows tool calls per turn for sessions with and without turn boundaries', async () => {
  const resource = { attributes: { 'service.name': 'github-copilot' } };
  const span = (session, id, parentSpanId, op, start, end, extra = {}) => ({
    type: 'span', traceId: session, spanId: id, parentSpanId, name: op, resource,
    startTime: [1791969000 + start, 0], endTime: [1791969000 + end, 0],
    attributes: { 'gen_ai.conversation.id': session, 'gen_ai.operation.name': op, ...extra },
  });
  const lines = [
    span('with-turns', 'inv', undefined, 'invoke_agent', 0, 10),
    span('with-turns', 'c', 'inv', 'chat', 1, 2, { 'github.copilot.turn_id': '0' }),
    span('with-turns', 't1', 'inv', 'execute_tool', 2, 3),
    span('with-turns', 't2', 'inv', 'execute_tool', 2, 4),
    span('without-turns', 't', 'missing', 'execute_tool', 5, 6),
  ];
  const ui = dashboard({ charts: realCharts() });
  await select(ui, localFile('turns.jsonl', lines.map(JSON.stringify).join('\n')));
  const sel = ui.get('sessionFilter');
  sel.value = 'with-turns'; await sel.change();
  assert.match(ui.get('toolsPerTurn').innerHTML, /2 tool calls/);

  sel.value = 'without-turns'; await sel.change();
  assert.match(ui.get('toolsPerTurn').innerHTML, /No usable agent turn boundaries/);
});
