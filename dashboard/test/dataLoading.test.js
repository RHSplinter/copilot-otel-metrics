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

function dashboard({ storage, picker, charts, hash = '', clock = Date, initialPeriod = '', onLongTimer } = {}) {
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
  const timer = (fn, ms) => (onLongTimer && ms > 60e3 ? onLongTimer(fn, ms) : setTimeout(fn, ms));
  vm.runInNewContext(fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8'), {
    window, document, location, setTimeout: timer, clearTimeout, AbortController, Blob, URL, Date: clock,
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
  assert.equal(ui.get('sessionDetails').hidden, true);
  assert.equal(ui.get('downloadSession').hidden, true);
  ui.get('sessionFilter').value = 'one';
  await ui.get('sessionFilter').change();
  assert.equal(ui.get('downloadSession').hidden, false);
  assert.equal(ui.get('sessionDetails').hidden, false, 'sessions without model calls can still be downloaded');
  assert.equal(ui.get('sessionDetailsEmpty').hidden, false);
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
  assert.equal(ui.get('sessionDetails').hidden, true);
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

test('session totals remain available in analysis while token totals share a card', async () => {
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
  assert.equal(ui.window.__analysis.summary.sessions, 4);
  assert.doesNotMatch(ui.get('kpis').innerHTML, /Sessions<\/div>/);
  assert.match(ui.get('kpis').innerHTML, /Input \/ output tokens<\/div><div class="value">0 \/ 0<\/div>/);
  assert.equal((ui.get('kpis').innerHTML.match(/class="kpi"/g) || []).length, 8);

  ui.get('sessionFilter').value = 'cli';
  await ui.get('sessionFilter').change();
  assert.equal(ui.window.__analysis.summary.sessions, 1);
  assert.doesNotMatch(ui.get('kpis').innerHTML, /Sessions<\/div>/);
  assert.match(ui.get('kpis').innerHTML, /Input \/ output tokens/);
});

test('overview replaces session and edit KPIs with response, cache, and agent timing', async () => {
  const resource = { attributes: { 'service.name': 'github-copilot' } };
  const span = (id, name, start, end, attributes) => JSON.stringify({
    type: 'span', traceId: 'trace', spanId: id, name, resource,
    attributes: { 'gen_ai.conversation.id': 'session', ...attributes },
    startTime: [1791969000 + start, 0], endTime: [1791969000 + end, 0],
  });
  const data = [
    span('invoke-1', 'invoke_agent copilot', 0, 4, { 'gen_ai.operation.name': 'invoke_agent' }),
    span('invoke-2', 'invoke_agent copilot', 10, 18, { 'gen_ai.operation.name': 'invoke_agent' }),
    span('chat-1', 'chat gpt-4o', 1, 2, {
      'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'gpt-4o',
      'gen_ai.usage.input_tokens': 100, 'gen_ai.usage.output_tokens': 20,
      'gen_ai.usage.cache_read.input_tokens': 50, 'gen_ai.response.time_to_first_chunk': 1,
    }),
    span('chat-2', 'chat gpt-4o', 12, 14, {
      'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'gpt-4o',
      'gen_ai.usage.input_tokens': 200, 'gen_ai.usage.output_tokens': 40,
      'gen_ai.usage.cache_read.input_tokens': 80, 'gen_ai.response.time_to_first_chunk': 3,
    }),
    span('tool-1', 'execute_tool view', 3, 3.1, {
      'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'view',
    }),
  ].join('\n');
  const ui = dashboard({ charts: realCharts() });
  await select(ui, localFile('overview-kpis.jsonl', data));

  const kpis = ui.get('kpis').innerHTML;
  const labels = [...kpis.matchAll(/<div class="label">([^<]+)<\/div>/g)].map(match => match[1]);
  assert.deepEqual(labels, [
    'Overall est. cost', 'LLM calls', 'Input / output tokens', 'Cached input',
    'Time to first response', 'Agent invocations', 'Agent time', 'Tool calls',
  ]);
  assert.match(kpis, /Cached input<\/div><div class="value">43\.3%<\/div><div class="sub">130 \/ 300 input tokens · 2 calls reported/);
  assert.match(kpis, /Time to first response<\/div><div class="value">2\.00 s<\/div><div class="sub">2 calls reported/);
  assert.match(kpis, /Agent invocations<\/div><div class="value">2<\/div>/);
  assert.match(kpis, /Agent time<\/div><div class="value">6\.00 s<\/div><div class="sub">avg per invocation · longest 8\.00 s/);
  assert.doesNotMatch(kpis, /Sessions|Lines added \/ removed|Edit acceptance/);
});

test('Sessions by client charts a resumed session at its first activity on each client and counts it once in analysis', async () => {
  const date = day => new Date(2026, 11, day, 12);
  const clock = class extends Date {
    constructor(...args) { super(...(args.length ? args : [new Date(2027, 0, 2, 12).getTime()])); }
  };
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
  const ui = dashboard({ charts: realCharts(), clock });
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
  assert.equal(ui.window.__analysis.summary.sessions, 1);
  assert.doesNotMatch(ui.get('kpis').innerHTML, /Sessions<\/div>/);
  assert.equal(ui.get('clientChartDescription').hidden, false);

  const period = ui.get('periodFilter');
  period.value = '30';
  await period.change();
  const filteredChart = ui.get('clientSide').innerHTML;
  assert.match(filteredChart, /GitHub Copilot CLI \(1\)/);
  assert.doesNotMatch(filteredChart, /VS Code \(Agent Host\)/);
  assert.equal(ui.window.__analysis.summary.sessions, 1);
  assert.equal(ui.window.__analysis.summary.records, 4);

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
  assert.equal(ui.window.__analysis.summary.sessions, 1);
  assert.doesNotMatch(ui.get('kpis').innerHTML, /Sessions<\/div>/);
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
    log('earlier', at(1)),
    log('earlier', at(8, 8), 'copilot_chat.user_message'),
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
  for (const [value, expected, label, resumedBucket, resumedBucketCount] of [
    ['today', todayStarts, 'Per hour', at(8, 8), 1],
    ['7', weekStarts, 'Per day', at(8), 2],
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
    assert.equal(clients.buckets.reduce((sum, b) => sum + (b.c0 || 0), 0), 2);
    assert.equal(clients.buckets.find(b => b.t === resumedBucket).c0, resumedBucketCount, 'plot the resumed session at its first activity in the range');
    assert.equal(activity.buckets.reduce((sum, b) => sum + b.llmCalls, 0), 2);
    assert.equal(activity.buckets.reduce((sum, b) => sum + b.toolCalls, 0), 1);
    assert.equal(ui.window.__analysis.summary.llmCalls, 4, 'keep earlier and later calls in the session totals');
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

test('all date presets include sessions that resumed in the local date range and keep their earlier records', async () => {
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
    event('resumed', 91, 0, 'agent.turn'), event('resumed', 0, 3, 'resumed'), event(undefined, 0, 2, 'unassigned'),
    event('yesterday', -1, 0, 'after_today'),
    { ...event('yesterday', 0, 2), attributes: { 'event.name': 'csdevkit.background' } },
    { type: 'metric', name: 'copilot_chat.agent.turn.count',
      resource: { attributes: { 'service.name': 'copilot-chat', 'session.id': 'ninety-out' } },
      dataPoints: [{ attributes: {}, startTime: new Date(2026, 11, 16, 23).toISOString(),
        endTime: new Date(2026, 11, 17, 1).toISOString(), value: 1 }] },
    { type: 'span', name: 'session.provisioning', traceId: 'yesterday', spanId: 'provisioning',
      startTime: new Date(2026, 11, 17, 1).toISOString(),
      endTime: new Date(2026, 11, 17, 1).toISOString(),
      resource: { attributes: { 'service.name': 'copilot-chat', 'session.id': 'yesterday' } } },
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
  assert.equal(ui.window.__analysis.summary.sessions, 6);
  assert.doesNotMatch(session.innerHTML, /Other telemetry/);
  period.value = '';
  await period.change();
  assert.equal(ui.window.__analysis.summary.sessions, 12);
  assert.equal(ui.window.__analysis.summary.metricPoints, 1, 'keep metric snapshots in All time');
  assert.ok(source.endsWith(`${date(new Date(2026, 11, 17 - 91))} → ${date(new Date(2026, 11, 18))}`));
  assert.match(session.innerHTML, /Other telemetry/);

  session.value = 'week-out';
  await session.change();
  for (const [value, count, included, excluded] of [
    ['7', 4, 'week', 'week-out'],
    ['30', 8, 'thirty', 'thirty-out'],
    ['90', 10, 'ninety', 'ninety-out'],
    ['month', 6, 'month-start', 'month-out'],
    ['today', 2, 'today', 'yesterday'],
  ]) {
    period.value = value;
    await period.change();
    assert.equal(session.value, '');
    assert.match(session.innerHTML, new RegExp(`All sessions \\(${count}\\)`));
    assert.ok(session.innerHTML.includes(`value="${included}"`));
    assert.ok(!session.innerHTML.includes(`value="${excluded}"`));
    assert.match(session.innerHTML, /value="resumed"/);
    const time = new Date(2026, 11, 17, 3).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    assert.ok(session.innerHTML.includes(`resumed · ${time}</option>`));
    assert.doesNotMatch(session.innerHTML, /Other telemetry|future/);
    assert.equal(ui.window.__analysis.summary.sessions, count);
    assert.equal(ui.window.__analysis.agent.turnEvents, 1, 'keep the turn from before the date range');
    assert.equal(ui.get('source').textContent, source);
  }
  ui.get('explorerPanel').open = true;
  ui.get('explorerPanel').toggle();
  assert.equal(ui.window.__analysis.summary.records, 4, 'keep earlier telemetry for both matching sessions');
  assert.equal(ui.get('explorerCount').textContent, '4 match(es)');
  assert.doesNotMatch(ui.get('explorer').innerHTML, /unassigned|after_today|csdevkit/);
  session.value = 'resumed';
  await session.change();
  assert.equal(ui.window.__analysis.summary.records, 2);
  assert.equal(ui.window.__analysis.agent.turnEvents, 1);
  assert.match(ui.get('explorer').innerHTML, /copilot_chat\.agent\.turn/);
  assert.match(ui.get('explorer').innerHTML, /resumed/);
  period.value = '90';
  await period.change();
  assert.equal(session.value, 'resumed');
  assert.match(ui.get('explorer').innerHTML, /copilot_chat\.agent\.turn/);
  period.value = '';
  await period.change();
  assert.equal(session.value, 'resumed');
  assert.match(session.innerHTML, /All sessions \(12\)/);
});

test('date presets refresh at local midnight while the page stays open', async () => {
  let now = new Date(2026, 11, 17, 23).getTime();
  const clock = class extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
  };
  const timers = [];
  const ui = dashboard({ clock, initialPeriod: 'today', onLongTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } });
  const event = (id, day, hour) => JSON.stringify({
    hrTime: [new Date(2026, 11, day, hour).getTime() / 1000, 0],
    resource: { attributes: { 'service.name': 'copilot-chat', 'session.id': id } },
    attributes: { 'event.name': 'copilot_chat.agent.turn' },
  });
  await select(ui, localFile('rollover.jsonl', [event('yesterday', 17, 22), event('tomorrow', 18, 0)].join('\n')));
  const session = ui.get('sessionFilter');
  assert.ok(session.innerHTML.includes('value="yesterday"'));
  assert.ok(!session.innerHTML.includes('value="tomorrow"'));
  const rollover = timers.at(-1);
  assert.equal(rollover.ms, 3600e3);

  now = new Date(2026, 11, 18, 0, 0, 1).getTime();
  rollover.fn();
  await settle();
  assert.ok(session.innerHTML.includes('value="tomorrow"'));
  assert.ok(!session.innerHTML.includes('value="yesterday"'));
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
  assert.match(ui.get('notices').innerHTML, /No sessions with Copilot activity in this date range/);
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
  assert.equal(ui.get('sessionIdValue').textContent, 'two');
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

test('Fusion is only a session indicator and costs follow the session filter', async () => {
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  assert.match(html, /<h2>Session details <span[^>]*id="fusionBadge"[^>]*>Copilot Fusion<\/span><\/h2>/);
  const res = { attributes: { 'service.name': 'github-copilot' } };
  const span = (id, parent, sec, attrs, ms = 1000, trace = 't1') => JSON.stringify({ type: 'span', traceId: trace, spanId: id, parentSpanId: parent,
    name: `chat ${attrs['gen_ai.request.model']}`, startTime: [1791969000 + sec, 0], endTime: [1791969000 + sec + ms / 1000, 0], attributes: attrs, resource: res });
  const lines = [span('auto1', 'inv', 0, { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'auto', 'github.copilot.turn_id': '0' }, 0)];
  lines.push(span('child', 'inv', 1, { 'gen_ai.operation.name': 'chat', 'github.copilot.nano_aiu': 2e9 }));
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
  const sel = ui.get('sessionFilter');
  assert.equal(ui.get('fusionBadge').hidden, true);
  assert.match(ui.get('kpis').innerHTML, /Overall est\. cost<\/div>.*?\$0\.13.*?12\.5 AI credits/);
  assert.match(sel.innerHTML, /value="conv-fusion"[^>]*>\[Fusion\] /);
  assert.doesNotMatch(sel.innerHTML, /\[Fusion\] conv-plain|value="conv-plain"[^>]*>\[/);

  sel.value = 'conv-fusion';
  await sel.change();
  assert.match(ui.get('kpis').innerHTML, /Session est\. cost<\/div>.*?\$0\.11.*?10\.5 AI credits/);
  assert.doesNotMatch(ui.get('kpis').innerHTML, /partial/);
  assert.equal(ui.get('fusionBadge').hidden, false);
  sel.value = 'conv-plain';
  await sel.change();
  assert.equal(ui.get('fusionBadge').hidden, true);
  assert.match(ui.get('kpis').innerHTML, /Session est\. cost<\/div><div class="value">-<\/div>/);
});

test('restores OTel session details and clears charts on session changes', async () => {
  const resource = { attributes: { 'service.name': 'github-copilot' } };
  const span = (id, parentSpanId, traceId, name, start, end, attributes, events) => ({
    type: 'span', spanId: id, parentSpanId, traceId, name, resource, attributes, events,
    startTime: [1791969000 + start, 0], endTime: [1791969000 + end, 0],
  });
  const calls = [
    span('second-call', 'second', 't', 'chat', 8, 9, { 'gen_ai.operation.name': 'chat',
      'gen_ai.request.model': 'model <two>', 'gen_ai.response.model': 'model <two>' }),
    span('second', undefined, 't', 'invoke_agent', 7, 10, { 'gen_ai.operation.name': 'invoke_agent' }),
    span('first-call', 'first', 't', 'chat', 1, 2, { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'model-one',
      'gen_ai.response.model': 'model-one', 'github.copilot.initiator': 'user', 'gen_ai.usage.input_tokens': 180,
      'gen_ai.usage.output_tokens': 11, 'github.copilot.nano_aiu': 0, 'gen_ai.response.time_to_first_chunk': 0.47 }),
    span('first', undefined, 't', 'invoke_agent', 0, 3, { 'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.conversation.id': 'plain', 'github.copilot.nano_aiu': 3e9 }, [
      { name: 'github.copilot.session.usage_info', time: [1791969001, 0],
        attributes: { 'github.copilot.current_tokens': 180, 'github.copilot.token_limit': 900000 } },
    ]),
    span('sparse', undefined, 't2', 'session.first_turn', 0, 1, { 'gen_ai.conversation.id': 'sparse' }),
  ];
  const ui = dashboard({ charts: realCharts() });
  await select(ui, localFile('details.jsonl', calls.map(r => JSON.stringify(r)).join('\n')));
  const sel = ui.get('sessionFilter');
  sel.value = 'plain';
  await sel.change();
  assert.equal(ui.get('sessionDetails').hidden, false);
  assert.equal(ui.get('fusionBadge').hidden, true);
  assert.equal(ui.get('sessionIdValue').textContent, 'plain');
  assert.equal(ui.get('sessionUsageTitle').textContent, 'Tokens and AI credits per model');
  assert.match(ui.get('sessionModelUsage').innerHTML, /180 in.*11 out.*0 credits/);
  assert.match(ui.get('sessionContext').innerHTML, /Context window of the main agent.*ctx-limit/);
  assert.equal([...ui.get('sessionContext').innerHTML.matchAll(/class="ctx-time"/g)].length, 1);
  assert.match(ui.get('sessionModelActivity').innerHTML, /Model switches.*model &lt;two&gt;.*How each model was used.*Median time to first token.*470 ms/);
  assert.match(ui.get('sessionTurnTimeline').innerHTML, /aria-controls="session-turn-1".*\$0\.03.*aria-controls="session-turn-2"/);
  assert.match(ui.get('sessionTurnDetails').innerHTML, /id="session-turn-1".*model-one.*id="session-turn-2".*model &lt;two&gt;/);
  assert.doesNotMatch(ui.get('sessionTurnDetails').innerHTML, /<two>/);

  const summary = { focus() { this.focused = true; }, scrollIntoView() { this.scrolled = true; } };
  const firstTurn = ui.get('session-turn-1');
  firstTurn.querySelector = () => summary;
  ui.get('sessionTurnTimeline').click({ target: { closest: () => ({ getAttribute: () => 'session-turn-1' }) } });
  assert.equal(firstTurn.open, true);
  assert.equal(summary.focused, true);

  sel.value = 'sparse';
  await sel.change();
  assert.equal(ui.get('sessionDetails').hidden, false);
  assert.equal(ui.get('downloadSession').hidden, false);
  assert.equal(ui.get('sessionDetailsEmpty').hidden, false);
  for (const id of ['sessionModelUsage', 'sessionContext', 'sessionModelActivity', 'sessionTurnTimeline', 'sessionTurnDetails']) {
    assert.equal(ui.get(id).innerHTML, '');
  }
});

function timelineSpans(session, start, specs) {
  const timestamp = sec => [start / 1000 + sec, 0];
  const span = (spanId, parentSpanId, name, from, to, attributes, events) => ({
    type: 'span', spanId, parentSpanId, traceId: session, name, attributes, events,
    resource: { attributes: { 'service.name': 'github-copilot' } },
    startTime: timestamp(from), endTime: timestamp(to),
  });
  return specs.flatMap(({ at, duration, model = 'model-one', more = [] }, i) => {
    const turn = `turn-${i}`;
    return [
      span(turn, undefined, 'invoke_agent', at, at + duration, {
        'gen_ai.operation.name': 'invoke_agent', 'gen_ai.conversation.id': session,
      }, [{
        name: 'github.copilot.session.usage_info', time: timestamp(at + 1),
        attributes: { 'github.copilot.current_tokens': 100 + i, 'github.copilot.token_limit': 1000 },
      }]),
      ...[at + 1, ...more].map((from, j) => span(`${turn}-call-${j}`, turn, 'chat', from, from + 1, {
        'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'auto', 'gen_ai.response.model': model,
      })),
    ];
  });
}

async function showTimelineSession(ui, id) {
  ui.get('sessionFilter').value = id;
  await ui.get('sessionFilter').change();
  return {
    turns: ui.get('sessionTurnTimeline').innerHTML,
    context: ui.get('sessionContext').innerHTML,
    models: ui.get('sessionModelActivity').innerHTML,
  };
}

test('compresses a multi-day OTel gap without bridging it or losing local dates', async () => {
  const start = new Date(2026, 11, 15, 8).getTime(), resume = 6 * 86400;
  const lines = timelineSpans('multi-day', start, [
    { at: 0, duration: 120 }, { at: resume, duration: 60 },
    { at: resume + 70, duration: 30, model: 'model-two' },
    { at: resume + 110, duration: 30 },
  ]);
  const ui = dashboard({ charts: realCharts() });
  await select(ui, localFile('multi-day.jsonl', lines.map(r => JSON.stringify(r)).join('\n')));
  const { turns, context, models } = await showTimelineSession(ui, 'multi-day');
  const date = t => new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(t);
  for (const html of [turns, context, models]) {
    assert.ok(html.includes(date(start)));
    assert.ok(html.includes(date(start + resume * 1000)));
  }
  const gapTime = new Intl.DateTimeFormat(undefined, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const clockTime = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const boundaries = [clockTime.format(start + 120e3), gapTime.format(start + resume * 1000)];
  const contextLabels = [...context.matchAll(/class="ctx-time" x="[\d.]+" y="([\d.]+)"[^>]*>([^<]+)/g)];
  assert.deepEqual(contextLabels.map(m => m[2]).slice(1, 3), boundaries);
  assert.equal(contextLabels.length, 4);
  assert.equal(new Set(contextLabels.map(m => m[1])).size, 1, 'all time labels share one baseline');
  const turnLabels = [...turns.matchAll(/class="session-time-tick"[^>]*>([^<]+)/g)].map(m => m[1]);
  assert.equal(turnLabels.length, 4);
  assert.deepEqual(turnLabels.slice(1, 3), boundaries);
  for (const html of [turns, context]) {
    assert.match(html, /Axis break: 5d 23h 58m with no recorded activity/);
    assert.doesNotMatch(html, /\d:\d{2}:\d{2}/);
  }
  const bars = [...turns.matchAll(/session-time-bar" [^>]+style="left:([\d.]+)%;width:([\d.]+)%;background:var\(--muted\)/g)];
  assert.equal(bars.length, 4);
  const [, firstLeft, firstWidth] = bars[0];
  const [, resumedLeft, resumedWidth] = bars[1];
  assert.ok(+firstWidth > 35 && +resumedWidth > 15);
  assert.ok(Math.abs(firstWidth / resumedWidth - 2) < 0.001);
  assert.ok(Math.abs(+resumedLeft - (+firstLeft + +firstWidth) - 4) < 0.001);
  assert.equal((context.match(/class="ctx-line"/g) || []).length, 2);
  assert.equal((context.match(/class="ctx-limit"/g) || []).length, 2);
  assert.equal((context.match(/model-one · 1 model call\(s\)/g) || []).length, 3);
  assert.doesNotMatch(context, /model-one · 2 model call/);
  assert.equal((models.split('Calls served by a different model')[0].match(/<tr>/g) || []).length, 3);
});

test('compresses idle gaps of an hour or more but labels only breaks into a later local date', async () => {
  const morning = new Date(2026, 11, 15, 8).getTime(), evening = new Date(2026, 11, 15, 23).getTime();
  const lines = [
    ...timelineSpans('same-day', morning, [{ at: 0, duration: 60 }, { at: 7200, duration: 60 }, { at: 9000, duration: 10 }]),
    ...timelineSpans('overnight', evening, [{ at: 0, duration: 60 }, { at: 5460, duration: 10 }]),
    ...timelineSpans('overnight-short', new Date(2026, 11, 15, 23, 50).getTime(), [{ at: 0, duration: 60 }, { at: 1800, duration: 10 }]),
    ...timelineSpans('overlap', evening, [{ at: 0, duration: 7000 }, { at: 6900, duration: 200 }, { at: 9000, duration: 10 }]),
    ...timelineSpans('long-turns', morning, [{ at: 0, duration: 55800 }, { at: 59400, duration: 72000 }]),
    ...timelineSpans('hidden-call', evening, [
      { at: 0, duration: 100, more: [...Array.from({ length: 49 }, (_, i) => i + 2), 3500] },
      { at: 6500, duration: 10 },
    ]),
  ];
  const ui = dashboard({ charts: realCharts() });
  await select(ui, localFile('gap-edges.jsonl', lines.map(r => JSON.stringify(r)).join('\n')));
  const overnight = await showTimelineSession(ui, 'overnight');
  assert.match(overnight.turns, /Axis break: 1h 30m with no recorded activity/);
  assert.match(overnight.context, /Axis break: 1h 30m with no recorded activity/);
  const { turns: longTurns } = await showTimelineSession(ui, 'long-turns');
  const smallGap = longTurns.match(/class="session-time-break" style="left:[\d.]+%;width:([\d.]+)%"/);
  assert.ok(+smallGap?.[1] > 0 && +smallGap[1] < 100 / 36, 'a one-hour gap must not grow on a 36-hour timeline');

  // A same-day pause is compressed behind a // marker, but only the session start and end are labeled.
  const sameDay = await showTimelineSession(ui, 'same-day');
  for (const html of [sameDay.turns, sameDay.context]) {
    assert.match(html, /Axis break: 1h 59m with no recorded activity/);
    const labels = [...html.matchAll(/class="(?:ctx-time|session-time-tick)"[^>]*>([^<]+)/g)].map(m => m[1]);
    assert.equal(labels.length, 2, labels.join(' | '));
  }
  const sameDayDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(morning);
  for (const [, label] of sameDay.context.matchAll(/class="ctx-time"[^>]*>([^<]+)/g)) assert.ok(!label.includes(sameDayDate), label);
  for (const id of ['overnight-short', 'overlap', 'hidden-call']) {
    const { turns, context } = await showTimelineSession(ui, id);
    assert.doesNotMatch(turns + context, /session-gap-note/, id);
    if (id === 'hidden-call') assert.match(turns, /50 of 51 model calls charted/);
  }
});

test('keeps crowded time labels on one row without overlapping', async () => {
  const start = new Date(2026, 11, 14, 9).getTime(), day = 86400;
  const lines = timelineSpans('crowded', start, [
    { at: 0, duration: 30 }, { at: day, duration: 30 }, { at: 2 * day, duration: 30 },
    { at: 3 * day, duration: 30 }, { at: 4 * day, duration: 3 * 3600 },
  ]);
  const ui = dashboard({ charts: realCharts() });
  await select(ui, localFile('crowded.jsonl', lines.map(r => JSON.stringify(r)).join('\n')));
  const { turns, context } = await showTimelineSession(ui, 'crowded');
  assert.match(context, /4 axis breaks/);
  const labels = [...context.matchAll(/class="ctx-time" x="([\d.]+)" y="([\d.]+)"[^>]*>([^<]+)/g)]
    .map(([, x, y, text]) => ({ x: +x, y, text }));
  assert.ok(labels.length >= 2 && labels.length < 10);
  assert.equal(new Set(labels.map(l => l.y)).size, 1);
  for (let i = 1; i < labels.length; i++) {
    assert.ok(labels[i - 1].x + labels[i - 1].text.length * 6.2 < labels[i].x, `${labels[i - 1].text} overlaps ${labels[i].text}`);
  }
  assert.ok(labels.at(-1).x + labels.at(-1).text.length * 6.2 <= 988.01, 'the last label stays inside the plot');
  const ticks = [...turns.matchAll(/class="session-time-tick" style="left:([\d.]+)%">([^<]+)/g)].map(([, left, text]) => ({ left: +left, text }));
  for (let i = 1; i < ticks.length; i++) assert.ok(ticks[i - 1].left + ticks[i - 1].text.length * 7 / 6 < ticks[i].left);
});

test('keeps one time scale across a break and leaves idle time out of the model band', async () => {
  const start = new Date(2026, 11, 15, 7, 55).getTime(), resume = (new Date(2026, 11, 21, 11, 6).getTime() - start) / 1000;
  const lines = timelineSpans('short-first', start, [
    { at: 0, duration: 400 }, { at: 420, duration: 420 },
    { at: resume, duration: 900 }, { at: resume + 11400, duration: 2 },
  ]);
  const ui = dashboard({ charts: realCharts() });
  await select(ui, localFile('short-first.jsonl', lines.map(r => JSON.stringify(r)).join('\n')));
  const { turns, context } = await showTimelineSession(ui, 'short-first');
  assert.match(context, /2 axis breaks/);
  assert.match(context, /6d 2h 57m with no recorded activity/);
  assert.match(context, /2h 55m with no recorded activity/, 'the same-day pause on Dec 21 is compressed too');
  const dayBreakLabels = [...context.matchAll(/class="ctx-time"[^>]*>([^<]+)/g)].map(m => m[1]);
  assert.ok(dayBreakLabels.length <= 4, 'the same-day break adds no edge labels');

  // Context samples are recorded 1s into each turn: 420s apart before the day break and 1s into each Dec 21 turn,
  // with the second Dec 21 sample behind the same-day break. Compare rates within each uncompressed stretch.
  const xs = [...context.matchAll(/<circle cx="([\d.]+)"/g)].map(m => +m[1]);
  assert.equal(xs.length, 4);
  const bars = [...turns.matchAll(/session-time-bar" [^>]+style="left:[\d.]+%;width:([\d.]+)%;background:var\(--muted\)/g)].map(m => +m[1]);
  assert.ok(Math.abs((bars[0] / 400) / (bars[2] / 900) - 1) < 1e-9, 'chat-turn bars share one scale across breaks');
  assert.ok(Math.abs((bars[1] / 420) / (bars[2] / 900) - 1) < 1e-9);

  // Each side has two model-one calls with idle time between them; the band must not paint that idle time.
  assert.equal((context.match(/model-one · 1 model call\(s\)/g) || []).length, 4);
  assert.doesNotMatch(context, /model-one · 2 model call/);

  // Labels that do not fit are dropped instead of moved. Wide cards fit the dated label at each break edge; narrow
  // cards still show a dated label on each side of the break, and a time-only label never appears without the dated
  // label of its period.
  const fullTime = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const dayOf = t => new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(t);
  for (const width of [1400, 276]) {
    ui.get('sessionContext').clientWidth = width;
    ui.get('sessionTurnTimeline').clientWidth = width;
    const shown = await showTimelineSession(ui, 'short-first');
    for (const html of [shown.context, shown.turns]) {
      const labels = [...html.matchAll(/class="(?:ctx-time|session-time-tick)"[^>]*>([^<]+)/g)].map(m => m[1]);
      assert.equal(labels[0], fullTime.format(start), labels.join(' | '));
      if (width > 640) assert.ok(labels.includes(fullTime.format(start + resume * 1000)), labels.join(' | '));
      else assert.ok(labels.some(label => label.startsWith(dayOf(start + resume * 1000))), labels.join(' | '));
      labels.forEach((label, i) => {
        if (/^\d\d:\d\d$/.test(label)) assert.ok(i > 0 && !/^\d\d:\d\d$/.test(labels[i - 1]), labels.join(' | '));
      });
    }
  }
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
