'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const P = require('../public/otelParser.js');

const resource = { _rawAttributes: [['service.name', 'copilot-chat'], ['service.version', '0.30.0'], ['session.id', 'win-1']], _asyncAttributesPending: false };

async function exportSession(objects, sessionId) {
  const text = objects.map(JSON.stringify).join('\n');
  const original = P.parseJsonl(text);
  const parts = await P.exportSessionJsonl(original.records, sessionId);
  return { records: P.parseJsonl(parts.join('')).records };
}

const withoutLineNumbers = records => JSON.parse(JSON.stringify(records.map(({ line, ...record }) => record)));

test('session JSONL export preserves normalized SDK logs, spans and histogram summaries and omits unattributed records', async () => {
  const log = sdkLog('test', { custom: 'kept' });
  const span = { name: 'chat', startTime: [1750000000, 0], endTime: [1750000001, 0], kind: 1, resource };
  const metric = sdkSum('histogram', { count: 2, sum: 3, min: 1, max: 2, buckets: { boundaries: [1], counts: [1, 1] } }, {}, 1750000001);
  const cliMetric = { type: 'metric', name: 'shared', dataPoints: [{ value: 10, attributes: {} }] };
  const other = { ...log, resource: { attributes: { 'session.id': 'other' } } };
  const result = await exportSession([log, span, metric, other, cliMetric, {}, { unrecognized: true }], 'win-1');
  assert.deepEqual(withoutLineNumbers(result.records),
    withoutLineNumbers(P.parseJsonl([log, span, metric].map(JSON.stringify).join('\n')).records));
});

test('session JSONL export prunes mixed OTLP envelopes and includes trace-inherited CLI spans and logs', async () => {
  const attributes = id => [{ key: 'gen_ai.conversation.id', value: { stringValue: id } }];
  const root = { name: 'invoke_agent', traceId: 'trace-one', spanId: 'root', startTimeUnixNano: '1750000000000000000', attributes: attributes('one') };
  const child = { name: 'tool', traceId: 'trace-one', spanId: 'child', startTimeUnixNano: '1750000000000000000' };
  const other = { ...root, traceId: 'trace-two', attributes: attributes('two') };
  const log = { body: { stringValue: 'test' }, traceId: 'trace-one' };
  const envelope = {
    resourceSpans: [{ resource: {}, scopeSpans: [{ scope: { name: 'test' }, spans: [root, other, child] }] }],
    resourceLogs: [{ resource: {}, scopeLogs: [{ logRecords: [log, { ...log, traceId: 'trace-two' }] }] }],
    resourceMetrics: [{ resource: {}, scopeMetrics: [{ metrics: [{ name: 'shared', sum: { dataPoints: [{ asInt: '4' }] } }] }] }],
  };
  const result = await exportSession([envelope], 'one');
  assert.equal(result.records.length, 3);
  const sessionOf = P.sessionResolver(result.records);
  assert.ok(result.records.every(record => sessionOf(record) === 'one'));
  const original = P.parseJsonl(JSON.stringify(envelope)).records;
  assert.deepEqual(withoutLineNumbers(result.records),
    withoutLineNumbers(original.filter(record => P.sessionResolver(original)(record) === 'one')));
});

test('session JSONL export preserves normalized OTLP metrics while removing other resource sessions', async () => {
  const resourceMetric = id => ({
    resource: { attributes: [{ key: 'session.id', value: { stringValue: id } }] },
    scopeMetrics: [{ metrics: [{ name: 'tokens', histogram: {
      aggregationTemporality: 2,
      dataPoints: [{ count: '2', sum: 3, explicitBounds: [1], bucketCounts: ['1', '1'], exemplars: [{ asInt: '1' }] }],
    } }] }],
  });
  const selected = resourceMetric('one');
  const result = await exportSession([{ resourceMetrics: [resourceMetric('two'), selected] }], 'one');
  assert.deepEqual(withoutLineNumbers(result.records), withoutLineNumbers(P.normalizeObject({ resourceMetrics: [selected] }, 1)));
  assert.equal(result.records[0].kind, 'metric');
});

test('session JSONL export round-trips the loaded SDK fixture and all normalized metric types', async () => {
  const fixture = fs.readFileSync(path.join(__dirname, 'fixtures', 'sdk-file-exporter.jsonl'), 'utf8');
  const parsed = P.parseJsonl(fixture);
  const sessionId = P.listSessions(parsed.records).find(session => session.id !== P.NO_SESSION_ID).id;
  const sessionOf = P.sessionResolver(parsed.records);
  const parts = await P.exportSessionJsonl(parsed.records, sessionId);
  const exported = P.parseJsonl(parts.join(''));
  assert.deepEqual(exported.errors, []);
  assert.deepEqual(withoutLineNumbers(exported.records),
    withoutLineNumbers(parsed.records.filter(record => !['unknown', 'lostSpan'].includes(record.kind) && sessionOf(record) === sessionId)));

  const metrics = Object.entries({ histogram: 0, exponentialHistogram: 1, gauge: 2, sum: 3 }).map(([type, dataPointType]) => ({
    type: 'metric', name: type, resource, dataPointType, aggregationTemporality: 0,
    dataPoints: [{ attributes: {}, value: dataPointType < 2 ? { count: 2, sum: 3 } : 3 }],
  }));
  metrics.push({ ...metrics[1], name: 'string-exponential-histogram', dataPointType: 'exponentialHistogram' });
  const result = await exportSession(metrics, 'win-1');
  assert.deepEqual(withoutLineNumbers(result.records), withoutLineNumbers(P.parseJsonl(metrics.map(JSON.stringify).join('\n')).records));
});

test('session JSONL export rejects aggregate selections and sessions with no matching data', async () => {
  for (const id of ['', P.NO_SESSION_ID, 'missing']) {
    await assert.rejects(() => exportSession([sdkLog('test', {})], id), /Select a specific session|No telemetry/);
  }
});

function sdkLog(eventName, attributes, sec = 1750000000) {
  return { hrTime: [sec, 500000000], hrTimeObserved: [sec, 500000000], resource, instrumentationScope: { name: 'copilot-chat' }, attributes: Object.assign({ 'event.name': eventName }, attributes), _body: eventName };
}

function sdkSum(name, value, attributes, endSec, res = resource) {
  return {
    resource: res,
    scopeMetrics: [{ scope: { name: 'copilot-chat' }, metrics: [{
      descriptor: { name, unit: '1', description: '', valueType: 0 }, aggregationTemporality: 1, dataPointType: 3, isMonotonic: true,
      dataPoints: [{ attributes, startTime: [1750000000, 0], endTime: [endSec, 0], value }],
    }] }],
  };
}

test('normalizes SDK log records (raw resource attributes, hrTime)', () => {
  const [r] = P.normalizeObject(sdkLog('copilot_chat.tool.call', { 'gen_ai.tool.name': 'read_file', duration_ms: 12, success: true }), 1);
  assert.equal(r.kind, 'log');
  assert.equal(r.name, 'copilot_chat.tool.call');
  assert.equal(r.time, 1750000000500);
  assert.equal(r.resource['session.id'], 'win-1');
  assert.equal(r.attributes['gen_ai.tool.name'], 'read_file');
});

test('builds inventory data separately when the dashboard requests it', () => {
  const secondResource = { _rawAttributes: [['service.name', 'copilot-chat'], ['session.id', 'win-2']], _asyncAttributesPending: false };
  const one = sdkLog('one.event', {});
  const two = { ...sdkLog('two.event', {}), resource: secondResource };
  const records = P.parseJsonl([one, two].map(JSON.stringify).join('\n')).records;
  const summary = P.analyze(records, { includeInventory: false });
  assert.equal('catalogs' in summary, false);
  assert.equal('resourceAttributes' in summary, false);

  const inventory = P.analyzeInventory(records, { sessionId: 'win-2' });
  assert.deepEqual(inventory.catalogs.events.map(event => event.name), ['two.event']);
  assert.deepEqual(inventory.resourceAttributes['session.id'], ['win-2']);
});

test('treats empty objects as lost spans and reports invalid JSON', () => {
  const { records, lines, errors } = P.parseJsonl('{}\n\nnot json\n' + JSON.stringify(sdkLog('x', {})) + '\n');
  assert.equal(lines, 3);
  assert.deepEqual(records.map(r => r.kind), ['lostSpan', 'log']);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].line, 3);
});

test('malformed OTel shapes are per-line errors and do not discard later valid records', async () => {
  const invalid = [
    { resourceSpans: 1 },
    { resourceLogs: [{ scopeLogs: [{ logRecords: [{ body: { stringValue: 'partial' } }, null] }] }] },
    { resourceMetrics: [{ scopeMetrics: [{ metrics: [{ name: 'broken', sum: { dataPoints: 1 } }] }] }] },
    { scopeMetrics: [null] },
    { type: 'metric', name: 'broken', dataPoints: [null] },
    { body: 'broken', resource: { attributes: [{ key: 'x', value: { arrayValue: { values: 1 } } }] } },
  ];
  const log = JSON.stringify(sdkLog('valid', {}));
  const text = invalid.flatMap(record => [JSON.stringify(record), log]).join('\n');
  const parsed = P.parseJsonl(text);
  assert.equal(parsed.lines, invalid.length * 2);
  assert.deepEqual(parsed.errors.map(error => error.line), [1, 3, 5, 7, 9, 11]);
  assert.ok(parsed.errors.every(error => error.message.startsWith('Invalid OTel record: ')));
  assert.deepEqual(parsed.records.map(record => [record.kind, record.name, record.line]),
    invalid.map((_, i) => ['log', 'valid', i * 2 + 2]));
  assert.deepEqual(await P.parseJsonlStream(new Blob([text]).stream()), parsed);
});

test('stream parsing matches text parsing across byte, UTF-8, CRLF and final-line boundaries', async () => {
  const fixture = fs.readFileSync(path.join(__dirname, 'fixtures', 'sdk-file-exporter.jsonl'), 'utf8');
  const text = '\uFEFF{}\r\n \r\nnot json\r\n' + fixture + '\r\n' +
    JSON.stringify(sdkLog('unicode', { message: 'caf\u00e9 \u{1f680}', large: 'x'.repeat(10000) }));
  const bytes = new TextEncoder().encode(text);
  const expected = P.parseJsonl(text);
  for (const chunkSize of [1, 7, 65536]) {
    let offset = 0;
    const progress = [];
    const stream = new ReadableStream({
      pull(controller) {
        if (offset >= bytes.length) return controller.close();
        controller.enqueue(bytes.subarray(offset, offset += chunkSize));
      },
    });
    const parsed = await P.parseJsonlStream(stream, { onProgress: p => progress.push(p) });
    assert.deepEqual(parsed, expected);
    assert.deepEqual(P.analyze(parsed.records), P.analyze(expected.records));
    assert.equal(progress.at(-1).bytes, bytes.length);
    assert.equal(progress.at(-1).lines, expected.lines);
    assert.equal(stream.locked, false);
  }
});

test('detects a single multiline JSON document without confusing JSONL or a truncated first line with one', async () => {
  const log = JSON.stringify(sdkLog('x', { message: 'Escaped "quote", \\ and brackets: } ] {' }));
  for (const [text, multilineDocument] of [
    [`[\n${log}\n]`, true],
    [`\uFEFF \r\n{"records": [\r\n${log}\r\n] }\r\n`, true],
    [JSON.stringify(JSON.parse(log), null, 2), true],
    ['[\n{"resourceSpans": 1}\n]', true],
    [log, false],
    [`${log}\n${log}`, false],
    [`{"body":\n${log}`, false],
    [`{bad}\n${log}`, false],
    [`{\n}\n${log}`, false],
  ]) {
    const expected = P.parseJsonl(text);
    assert.equal(expected.multilineDocument, multilineDocument, text);
    const bytes = new TextEncoder().encode(text);
    let offset = 0;
    const stream = new ReadableStream({
      pull(controller) {
        if (offset === bytes.length) return controller.close();
        controller.enqueue(bytes.subarray(offset, ++offset));
      },
    });
    assert.deepEqual(await P.parseJsonlStream(stream), expected);
    if (!multilineDocument) assert.ok(expected.records.some(record => record.kind === 'log'));
  }
  const incomplete = P.parseJsonl('[\n{"resourceSpans": 1}');
  assert.equal(incomplete.multilineDocument, false);
  assert.equal(incomplete.records.length, 0);
  assert.equal(incomplete.errors.length, 2);
  assert.match(incomplete.errors[1].message, /^Invalid OTel record: /);
});

test('stream parsing propagates read errors and cancels a pending read when aborted', async () => {
  const broken = new ReadableStream({
    start(controller) { controller.error(new Error('Read failed')); },
  });
  await assert.rejects(P.parseJsonlStream(broken), /Read failed/);
  assert.equal(broken.locked, false);

  const controller = new AbortController();
  let cancelled = false;
  const pending = new ReadableStream({ cancel() { cancelled = true; } });
  const result = P.parseJsonlStream(pending, { signal: controller.signal });
  controller.abort();
  await assert.rejects(result, { name: 'AbortError' });
  assert.equal(cancelled, true);
  assert.equal(pending.locked, false);
});

test('shares repeated resources and metric attributes between records to bound memory', () => {
  const fixture = fs.readFileSync(path.join(__dirname, 'fixtures', 'sdk-file-exporter.jsonl'), 'utf8');
  const metrics = P.parseJsonl(fixture).records.filter(r => r.kind === 'metric' && r.resource['session.id'] === 'win-abc');
  assert.ok(new Set(metrics.map(m => m.name)).size > 1);
  assert.ok(metrics.every(m => m.resource === metrics[0].resource));
  assert.equal('buckets' in P.parseJsonl(fixture).records.find(r => r.type === 'histogram').value, false);
});

test('folds repeated cumulative points into the first record and keeps observation counts and activity dates', () => {
  const attrs = { 'gen_ai.tool.name': 'read_file', success: true };
  const delta = sdkSum('delta', 4, {}, 1750000060);
  delta.scopeMetrics[0].metrics[0].aggregationTemporality = 0;
  const objects = [
    sdkSum('copilot_chat.tool.call.count', 5, attrs, 1750000120),
    sdkLog('copilot_chat.tool.call', {}, 1750000100),
    sdkSum('copilot_chat.tool.call.count', 3, attrs, 1750000060), // out of order: earlier observation
    sdkSum('copilot_chat.tool.call.count', 6, attrs, 1750000120), // tie: the later line wins
    delta, delta,
  ];
  const unfolded = objects.flatMap((o, i) => P.normalizeObject(o, i + 1));
  const { records } = P.parseJsonl(objects.map(JSON.stringify).join('\n'));
  assert.deepEqual(records.map(r => r.kind + ':' + r.name), ['metric:copilot_chat.tool.call.count', 'log:copilot_chat.tool.call', 'metric:delta', 'metric:delta']);
  const [counter] = records;
  assert.equal(counter.value, 6);
  assert.equal(counter.line, 4);
  assert.deepEqual(counter.lines, [1, 3, 4]);
  assert.equal(counter.firstEnd, 1750000060000);
  assert.equal(Object.keys(counter).includes('lines'), false, 'bookkeeping stays out of the record explorer JSON');
  assert.deepEqual(P.aggregateMetrics(records), P.aggregateMetrics(unfolded));

  assert.deepEqual(P.listSessions(records), P.listSessions(unfolded));
  const summary = ({ summary }) => summary;
  assert.deepEqual(summary(P.analyze(records)), summary(P.analyze(unfolded)));
  assert.deepEqual(P.analyzeInventory(records).catalogs.metrics, P.analyzeInventory(unfolded).catalogs.metrics);
});

test('folds reordered attributes as one series and leaves gauge readings unfolded', () => {
  const a = { 'gen_ai.tool.name': 'read_file', success: true };
  const b = { success: true, 'gen_ai.tool.name': 'read_file' };
  const gauge = sdkSum('gauge', 1, {}, 1750000060);
  gauge.scopeMetrics[0].metrics[0].dataPointType = 2;
  const objects = [sdkSum('count', 1, a, 1750000060), sdkSum('count', 2, b, 1750000060), sdkSum('count', 3, a, 1750000060), gauge, gauge];
  const unfolded = objects.flatMap((o, i) => P.normalizeObject(o, i + 1));
  const { records } = P.parseJsonl(objects.map(JSON.stringify).join('\n'));
  assert.deepEqual(records.map(r => r.name + ':' + r.value), ['count:3', 'gauge:1', 'gauge:1']);
  assert.deepEqual(P.aggregateMetrics(records), P.aggregateMetrics(unfolded));
});

test('a gauge sharing a cumulative series key ends folding so the original tie-break is kept', () => {
  const metric = (value, dataPointType) => ({
    descriptor: { name: 'shared', unit: '1' }, aggregationTemporality: 1, dataPointType,
    dataPoints: [{ attributes: {}, startTime: [1750000000, 0], endTime: [1750000060, 0], value }],
  });
  const scope = (name, metrics) => ({ scope: { name }, metrics });
  const batch = scopes => ({ resource, scopeMetrics: scopes });
  for (const objects of [
    [batch([scope('a', [metric(1, 3)])]), batch([scope('b', [metric(2, 2)])]), batch([scope('a', [metric(3, 3)])])],
    [batch([scope('a', [metric(1, 3)]), scope('b', [metric(2, 2)]), scope('a', [metric(3, 3)])])],
  ]) {
    const unfolded = objects.flatMap((o, i) => P.normalizeObject(o, i + 1));
    const { records } = P.parseJsonl(objects.map(JSON.stringify).join('\n'));
    assert.deepEqual(records.map(r => r.value), [1, 2, 3]);
    assert.deepEqual(P.aggregateMetrics(records), P.aggregateMetrics(unfolded));
    assert.equal([...P.aggregateMetrics(records).values()][0].value, 3);
  }
});

test('preserves instrument metadata and tie order when folding points with the same aggregation key', async () => {
  const metric = (value, { type = 3, unit = '1', description = '', monotonic = true } = {}) => {
    const obj = sdkSum('shared', value, {}, 1750000060);
    const m = obj.scopeMetrics[0].metrics[0];
    Object.assign(m.descriptor, { unit, description });
    Object.assign(m, { dataPointType: type, isMonotonic: monotonic });
    return obj;
  };
  for (const [metadata, value] of [
    [{ type: 0 }, { count: 1, sum: 2 }],
    [{ unit: 'ms' }, 2],
    [{ description: 'other instrument' }, 2],
    [{ monotonic: false }, 2],
  ]) {
    const objects = [metric(1), metric(value, metadata), metric(3), metric(4)];
    const unfolded = objects.flatMap((o, i) => P.normalizeObject(o, i + 1));
    const { records } = P.parseJsonl(objects.map(JSON.stringify).join('\n'));
    const expected = [unfolded[0], unfolded[1], unfolded[3]];
    assert.deepEqual(withoutLineNumbers(records), withoutLineNumbers(expected));
    assert.deepEqual(P.aggregateMetrics(records), P.aggregateMetrics(unfolded));
    assert.deepEqual(P.analyzeInventory(records).catalogs.metrics, P.analyzeInventory(unfolded).catalogs.metrics);
    const exported = await P.exportSessionJsonl(records, 'win-1');
    assert.deepEqual(withoutLineNumbers(P.parseJsonl(exported.join('')).records), withoutLineNumbers(expected));
  }
});

test('does not fold zero-start series that share a total with missing-start points', () => {
  const metric = (value, startTime) => ({ type: 'metric', name: 'count', resource: { attributes: { 'service.name': 'github-copilot' } },
    dataPoints: [{ attributes: {}, value, endTime: [1750000060, 0], ...(startTime ? { startTime } : {}) }] });
  const objects = [metric(1, [0, 0]), metric(2), metric(3, [0, 0])];
  const unfolded = objects.flatMap((o, i) => P.normalizeObject(o, i + 1));
  const { records } = P.parseJsonl(objects.map(JSON.stringify).join('\n'));
  assert.equal(records.length, 3);
  assert.deepEqual(P.aggregateMetrics(records), P.aggregateMetrics(unfolded));
  assert.equal([...P.aggregateMetrics(records).values()][0].value, 3);
});

test('deduplicates cumulative metrics across exports and sums across windows', () => {
  const other = { _rawAttributes: [['service.name', 'copilot-chat'], ['session.id', 'win-2']] };
  const attrs = { 'gen_ai.tool.name': 'read_file', success: true };
  const text = [
    sdkSum('copilot_chat.tool.call.count', 3, attrs, 1750000060),
    sdkSum('copilot_chat.tool.call.count', 5, attrs, 1750000120), // same series, later export
    sdkSum('copilot_chat.tool.call.count', 2, attrs, 1750000060, other),
  ].map(o => JSON.stringify(o)).join('\n');
  const agg = P.aggregateMetrics(P.parseJsonl(text).records);
  assert.equal(agg.size, 1);
  assert.equal([...agg.values()][0].value, 7);
});

test('parses plain span snapshots and OTLP/JSON', () => {
  const span = { traceId: 't', spanId: 's', name: 'chat gpt-4o', kind: 2, startTime: [1750000000, 0], endTime: [1750000002, 0], attributes: { 'gen_ai.operation.name': 'chat' }, status: { code: 0 } };
  const [s] = P.normalizeObject(span, 1);
  assert.equal(s.kind, 'span');
  assert.equal(s.durationMs, 2000);

  const otlp = {
    resourceSpans: [{ resource: { attributes: [{ key: 'session.id', value: { stringValue: 'w' } }] }, scopeSpans: [{ spans: [{ name: 'execute_tool x', startTimeUnixNano: '1750000000000000000', endTimeUnixNano: '1750000000250000000', attributes: [{ key: 'gen_ai.tool.name', value: { stringValue: 'x' } }] }] }] }],
    resourceMetrics: [{ resource: {}, scopeMetrics: [{ metrics: [{ name: 'm', sum: { aggregationTemporality: 1, dataPoints: [{ asInt: '4' }] } }] }] }],
  };
  const recs = P.normalizeObject(otlp, 1);
  assert.equal(recs[0].kind, 'span');
  assert.equal(recs[0].durationMs, 250);
  assert.equal(recs[0].resource['session.id'], 'w');
  assert.equal(recs[1].kind, 'metric');
  assert.equal(recs[1].temporality, 'delta');
  assert.equal(recs[1].value, 4);
});

test('parses real SDK file-exporter output (fixture produced with Copilot exporter code + SDK 0.212/2.x)', () => {
  const text = fs.readFileSync(path.join(__dirname, 'fixtures', 'sdk-file-exporter.jsonl'), 'utf8');
  const a = P.analyzeJsonl(text);
  assert.equal(a.summary.parseErrors, 0);
  assert.equal(a.summary.unknown, 0);
  assert.equal(a.summary.lostSpans, 1); // the span really serializes as {}
  assert.equal(a.summary.logs, 4);
  assert.equal(a.summary.metricExports, 3);
  assert.equal(a.summary.llmCalls, 1);
  assert.equal(a.summary.inputTokens, 1200);
  assert.equal(a.summary.outputTokens, 340);
  assert.equal(a.summary.toolCalls, 1);
  assert.equal(a.summary.linesAdded, 15); // 12 + 3 across cumulative exports, not double counted
  assert.ok(a.summary.timeRange.start > 1.7e12);

  const agg = [...P.aggregateMetrics(P.parseJsonl(text).records).values()];
  const dur = agg.find(m => m.name === 'gen_ai.client.operation.duration');
  assert.equal(dur.value.count, 3);
  assert.equal(dur.value.sum, 6.5);
});

test('weekly activity buckets split Sunday and Monday at UTC midnight', () => {
  const monday = Date.UTC(2027, 0, 4);
  const text = [
    sdkLog('copilot_chat.session.start', {}, Date.UTC(2026, 9, 4) / 1000),
    { ...sdkLog('gen_ai.client.inference.operation.details', { 'gen_ai.usage.input_tokens': 42 }),
      hrTime: [monday / 1000 - 1, 999000000] },
    { ...sdkLog('copilot_chat.tool.call', { success: true }), hrTime: [monday / 1000, 0] },
  ].map(JSON.stringify).join('\n');
  const { buckets } = P.analyzeJsonl(text).timeline;
  assert.equal(buckets[0].t, Date.UTC(2026, 8, 28), 'a Sunday start belongs to the preceding Monday');
  assert.deepEqual(buckets.slice(-2), [
    { t: Date.UTC(2026, 11, 28), llmCalls: 1, inputTokens: 42, outputTokens: 0, toolCalls: 0 },
    { t: monday, llmCalls: 0, inputTokens: 0, outputTokens: 0, toolCalls: 1 },
  ]);
});

test('counts Copilot CLI github.copilot.code.lines_added/removed metrics without double counting cumulative exports', () => {
  const res = { attributes: { 'service.name': 'github-copilot', 'service.version': '1.0.115' } };
  const point = (name, model, end, value) => ({ type: 'metric', name, unit: '{line}', dataPoints: [{ attributes: { 'gen_ai.provider.name': 'github', 'gen_ai.request.model': model }, startTime: [1791289975, 0], endTime: [end, 0], value }], resource: res });
  const text = [
    point('github.copilot.code.lines_added', 'auto', 1791290000, 100),
    point('github.copilot.code.lines_added', 'auto', 1791290060, 173),
    point('github.copilot.code.lines_added', 'gpt-6-luna', 1791290060, 7),
    point('github.copilot.code.lines_removed', 'auto', 1791290060, 20),
  ].map(o => JSON.stringify(o)).join('\n');
  const a = P.analyzeJsonl(text);
  assert.equal(a.summary.linesAdded, 180);
  assert.equal(a.summary.linesRemoved, 20);
  const [lang] = a.edits.byLanguage;
  assert.deepEqual([lang.added, lang.removed], [180, 20]);
  assert.match(lang.language, /not reported/);
});

test('groups edit survival by edit_source with per-delay sample counts, skipping branch changes', () => {
  const s = (source, delay, fourGram, noRevert, extra) => sdkLog('copilot_chat.edit.survival',
    Object.assign({ edit_source: source, time_delay_ms: delay, survival_rate_four_gram: fourGram, survival_rate_no_revert: noRevert }, extra));
  const text = [
    s('agent', 5000, 1, 1), s('agent', 5000, 0.5, 1), s('agent', 30000, 0.4, 0.8),
    s('inline', 5000, 0.9, 1),
    s('inline', 5000, 0, 0, { did_branch_change: true }),
  ].map(o => JSON.stringify(o)).join('\n');
  assert.deepEqual(P.analyzeJsonl(text).edits.survival, [
    { source: 'agent', samples: 3, points: [
      { delayMs: 5000, samples: 2, avgFourGram: 0.75, avgNoRevert: 1 },
      { delayMs: 30000, samples: 1, avgFourGram: 0.4, avgNoRevert: 0.8 },
    ] },
    { source: 'inline', samples: 1, points: [{ delayMs: 5000, samples: 1, avgFourGram: 0.9, avgNoRevert: 1 }] },
  ]);
});

test('groups edit survival for source names that overlap object properties', () => {
  const text = ['constructor', 'toString', '__proto__', 42, undefined]
    .map(source => sdkLog('copilot_chat.edit.survival', {
      edit_source: source, time_delay_ms: 5000, survival_rate_four_gram: 0.5, survival_rate_no_revert: 1,
    }))
    .map(o => JSON.stringify(o)).join('\n');
  const { survival } = P.analyzeJsonl(text).edits;
  assert.deepEqual(Object.fromEntries(survival.map(s => [s.source, s.samples])), {
    constructor: 1, toString: 1, ['__proto__']: 1, unknown: 2,
  });
});

test('labels sessions with repo/branch from workspace metadata, falling back to session id', () => {
  const cli = { _rawAttributes: [['service.name', 'github-copilot'], ['service.version', '1.0.92']] };
  const noRepo = { _rawAttributes: [['service.name', 'copilot-chat'], ['session.id', '9c2d7767-aaaa-bbbb-cccc-1234567890ab1791790200000']] };
  const text = [
    sdkLog('copilot_chat.edit.feedback', { outcome: 'accepted', 'copilot_chat.repo.remote_url': 'https://github.com/octo/app.git', 'copilot_chat.repo.head_branch_name': 'dev' }),
    sdkLog('copilot_chat.tool.call', {}),
    Object.assign(sdkLog('copilot_chat.tool.call', {}), { resource: cli }),
    Object.assign(sdkLog('copilot_chat.tool.call', {}), { resource: noRepo }),
  ].map(o => JSON.stringify(o)).join('\n');
  const sessions = P.listSessions(P.parseJsonl(text).records);
  const byId = Object.fromEntries(sessions.map(s => [s.id, s]));
  assert.equal(byId['win-1'].label, 'octo/app @ dev');
  assert.equal(byId['(no session.id)'].label, 'Unassigned telemetry (across sessions)');
  assert.equal(byId['9c2d7767-aaaa-bbbb-cccc-1234567890ab1791790200000'].label, '9c2d7767…0000');
});

test('tags sessions with HydraFusion models without changing labels or mixing sessions', () => {
  const log = (id, attrs) => Object.assign(sdkLog('gen_ai.client.inference.operation.details', attrs), {
    resource: { attributes: { 'session.id': id } },
  });
  const records = P.parseJsonl([
    log('fusion', { 'gen_ai.request.model': 'hydrafusion' }),
    log('fusion', { 'gen_ai.request.model': 'hydrafusion' }),
    log('max', { 'gen_ai.response.model': 'hydrafusion-max' }),
    log('both', { 'gen_ai.request.model': 'hydrafusion-max' }),
    log('both', { 'gen_ai.request.model': 'hydrafusion' }),
    log('ordinary', { 'gen_ai.request.model': 'gpt-4o', prompt: 'hydrafusion-max' }),
    log('ordinary', {}),
    sdkSum('gen_ai.client.token.usage', 10, { 'gen_ai.request.model': 'hydrafusion' }, 1750000060),
  ].map(JSON.stringify).join('\n')).records;
  const sessions = Object.fromEntries(P.listSessions(records).map(s => [s.id, s]));
  assert.deepEqual(sessions.fusion.tags, ['Fusion', 'HydraFusion (legacy)']);
  assert.deepEqual(sessions.max.tags, ['Fusion', 'HydraFusion Max (legacy)']);
  assert.deepEqual(sessions.both.tags, ['Fusion', 'HydraFusion (legacy)', 'HydraFusion Max (legacy)']);
  assert.deepEqual(sessions.ordinary.tags, []);
  assert.deepEqual(sessions['win-1'].tags, [], 'metrics are aggregated across sessions and must not tag one');
  assert.equal(sessions.fusion.label, 'fusion');
});

test('orders sessions by latest activity first, with undated sessions last', () => {
  const record = (id, time) => ({
    kind: 'log', resource: { 'session.id': id }, attributes: {}, time,
  });
  const records = [
    record('undated'),
    record('resumed', 100),
    record('newer-start', 200),
    record('resumed', 300),
  ];
  assert.deepEqual(P.listSessions(records).map(s => s.id), ['resumed', 'newer-start', 'undated']);
  assert.deepEqual(P.listSessions([...records].reverse()).map(s => s.id), ['resumed', 'newer-start', 'undated']);
});

test('distinguishes provisioning from first activity and orders spans by completion', () => {
  const span = (id, name, start, end = start, resource = {}) => ({
    kind: 'span', name, start, end, resource, attributes: { 'gen_ai.conversation.id': id },
  });
  const records = [
    span('resumed', 'vscode.agent_host.session', 100),
    span('resumed', 'session.provisioning', 101, 102, {
      'service.name': 'github-copilot', 'service.version': '1.0.119', 'service.namespace': 'vscode.agent-host',
    }),
    span('resumed', 'session.first_turn', 200, 201),
    span('resumed', 'invoke_agent', 202, 400),
    span('other', 'invoke_agent', 250, 300),
    span('empty', 'session.provisioning', 500, 501),
    span('undated', 'invoke_agent'),
  ];
  for (const input of [records, [...records].reverse()]) {
    const sessions = P.listSessions(input);
    assert.deepEqual(sessions.map(s => s.id), ['empty', 'resumed', 'other', 'undated']);
    const resumed = sessions.find(s => s.id === 'resumed');
    assert.equal(resumed.first, 100);
    assert.equal(resumed.firstActivity, 200);
    assert.equal(resumed.last, 400);
    assert.equal(resumed.serviceName, 'github-copilot');
    assert.equal(resumed.serviceVersion, '1.0.119');
    assert.equal(resumed.client, 'VS Code (Agent Host)');
    assert.equal(sessions.find(s => s.id === 'empty').firstActivity, undefined);
  }
  assert.equal(P.listSessions([span('first-turn-only', 'session.first_turn', 0)])[0].empty, false);
  assert.equal(P.listSessions([span('first-turn-only', 'session.first_turn', 0)])[0].firstActivity, 0);
});

test('sessionless metrics remain available without counting as a session', () => {
  const records = [
    { kind: 'metric', name: 'github.copilot.code.lines_added', type: 'sum', value: 17,
      resource: { 'service.name': 'github-copilot' }, attributes: {}, start: 100, end: 500 },
    { kind: 'log', name: 'copilot_chat.session.start', time: 200,
      resource: { 'service.name': 'copilot-chat', 'session.id': 'window' }, attributes: {} },
  ];
  const a = P.analyze(records);
  assert.equal(a.summary.sessions, 1);
  assert.equal(a.summary.linesAdded, 17);
  const unassigned = a.sessions.find(s => s.id === P.NO_SESSION_ID);
  assert.equal(unassigned.label, 'Unassigned telemetry (across sessions)');
  assert.equal(unassigned.last, 500);
  const filtered = P.analyze(records, { sessionId: P.NO_SESSION_ID });
  assert.equal(filtered.summary.sessions, 0);
  assert.equal(filtered.summary.linesAdded, 17);
});

test('window metric observations do not use the cumulative collection epoch as first activity', () => {
  const [session] = P.listSessions([{
    kind: 'metric', resource: { 'session.id': 'window' }, attributes: {}, start: 100, end: 500,
  }]);
  assert.equal(session.first, 100);
  assert.equal(session.firstActivity, 500);
  assert.equal(session.last, 500);
});

test('splits Copilot CLI records per conversation and tags HydraFusion', () => {
  const res = { attributes: { 'service.name': 'github-copilot', 'service.version': '1.0.95' } };
  const span = (traceId, name, attributes) => ({ type: 'span', traceId, spanId: name + traceId, name, startTime: [1791969299, 0], endTime: [1791969300, 0], attributes, resource: res });
  const records = P.parseJsonl([
    span('t1', 'invoke_agent', { 'gen_ai.conversation.id': 'conv-a', 'gen_ai.request.model': 'hydrafusion' }),
    span('t1', 'chat claude', { 'gen_ai.request.model': 'claude-opus-5.5' }),
    span('t2', 'chat hydrafusion-max', { 'gen_ai.conversation.id': 'conv-b', 'gen_ai.request.model': 'hydrafusion-max' }),
    span('t3', 'chat gpt', { 'gen_ai.conversation.id': 'conv-c', 'gen_ai.request.model': 'gpt-5.3-codex' }),
    { type: 'metric', name: 'gen_ai.client.operation.duration', dataPoints: [{ attributes: { 'gen_ai.request.model': 'hydrafusion' }, startTime: [1791969299, 0], endTime: [1791969300, 0], value: 1 }], resource: res },
  ].map(o => JSON.stringify(o)).join('\n')).records;
  const byId = Object.fromEntries(P.listSessions(records).map(s => [s.id, s]));
  assert.deepEqual(Object.keys(byId).sort(), ['(no session.id)', 'conv-a', 'conv-b', 'conv-c']);
  assert.deepEqual(byId['conv-a'].tags, ['Fusion', 'HydraFusion (legacy)']);
  assert.equal(byId['conv-a'].records, 2, 'child span inherits the conversation through its trace');
  assert.deepEqual(byId['conv-b'].tags, ['Fusion', 'HydraFusion Max (legacy)']);
  assert.deepEqual(byId['conv-c'].tags, []);
  assert.deepEqual(byId['(no session.id)'].tags, []);
  assert.equal(P.analyze(records, { sessionId: 'conv-a' }).summary.spans, 2);
});

test('labels CLI sessions from OTel git attributes, following branch renames to sibling sessions', () => {
  const span = (conv, start, attributes) => ({
    kind: 'span', name: 'invoke_agent', start, resource: { 'service.name': 'github-copilot' },
    attributes: Object.assign({ 'gen_ai.conversation.id': conv, 'github.copilot.git.repository': 'octo/app' }, attributes),
  });
  const byId = Object.fromEntries(P.listSessions([
    span('renamer', 1, { 'github.copilot.git.branch': 'octo-bookish-goggles' }),
    span('renamer', 2.5, { 'github.copilot.git.branch': 'octo-bookish-goggles', 'gen_ai.tool.name': '91a7f4196598fe2bc70c8910b88b9f7133a421fc7a0ebdb77d15cb9c867c4f84' }),
    span('renamer', 3, { 'github.copilot.git.branch': 'otel-setup' }),
    span('sibling', 2, { 'github.copilot.git.branch': 'octo-bookish-goggles' }),
    span('switcher', 4, { 'github.copilot.git.branch': 'main' }),
    span('switcher', 5, { 'github.copilot.git.branch': 'feature' }),
    span('mainline', 6, { 'github.copilot.git.branch': 'main' }),
    span('hopper', 7, { 'github.copilot.git.branch': 'feature-a' }),
    span('hopper', 8, { 'github.copilot.git.branch': 'feature-b' }),
    span('onA', 6.5, { 'github.copilot.git.branch': 'feature-a' }),
    span('undated', undefined, { 'github.copilot.git.branch': 'feature-c', 'gen_ai.tool.name': 'rename_branch' }),
    span('undated', undefined, { 'github.copilot.git.branch': 'feature-d' }),
    span('onC', 9, { 'github.copilot.git.branch': 'feature-c' }),
    span('appRenamer', 10, { 'github.copilot.git.branch': 'octo-sleepy-panda' }),
    span('appRenamer', 11, { 'github.copilot.git.branch': 'octo-fix-login' }),
    span('onPanda', 10.5, { 'github.copilot.git.branch': 'octo-sleepy-panda' }),
  ]).map(s => [s.id, s]));
  assert.equal(byId.renamer.label, 'octo/app @ otel-setup');
  assert.equal(byId.sibling.label, 'octo/app @ otel-setup');
  assert.equal(byId.switcher.label, 'octo/app @ feature');
  assert.equal(byId.mainline.label, 'octo/app @ main', 'switching away from a default branch is not a rename');
  assert.equal(byId.onA.label, 'octo/app @ feature-a', 'switching branches without rename_branch is not a rename');
  assert.equal(byId.onC.label, 'octo/app @ feature-c', 'undated branch sightings are not a rename');
  assert.equal(byId.onPanda.label, 'octo/app @ octo-fix-login', 'app renames of generated worktree branches propagate');
});

test('never labels sessions from captured prompt/response content', () => {
  const span = (name, attributes) => ({
    kind: 'span', name, start: 1, resource: { 'service.name': 'github-copilot' },
    attributes: Object.assign({ 'gen_ai.conversation.id': 'c', 'github.copilot.git.repository': 'octo/app', 'github.copilot.git.branch': 'feature' }, attributes),
  });
  const input = JSON.stringify([{ role: 'user', parts: [{ type: 'text', content: 'Secret prompt' }] }]);
  const [s] = P.listSessions([
    span('invoke_agent', { 'gen_ai.input.messages': input }),
    span('execute_tool rename_session', { 'gen_ai.tool.name': 'rename_session', 'gen_ai.tool.call.arguments': '{"title":"Secret title"}' }),
  ]);
  assert.equal(s.label, 'octo/app @ feature');
});

test('labels sessions without repo info by most-edited file, else id plus most-used skill', () => {
  const log = file => ({ kind: 'log', name: 'copilot_chat.edit', resource: { 'session.id': 'vs' }, attributes: { 'copilot_chat.file.relative_path': file } });
  const skill = name => ({ kind: 'span', name: 'execute_tool skill', resource: {}, attributes: { 'gen_ai.conversation.id': '06641c5c-1336-4a8b-b872-d22bc8fb58eb', 'gen_ai.skill.name': name } });
  const byId = Object.fromEntries(P.listSessions([log('src/a.js'), log('src/b.js'), log('src/b.js'), skill('graphify'), skill('pdf'), skill('pdf')]).map(s => [s.id, s]));
  assert.equal(byId.vs.label, 'b.js (+1 files)');
  assert.equal(byId['06641c5c-1336-4a8b-b872-d22bc8fb58eb'].label, '06641c5c…58eb · skill pdf (+1)');
});

// ---------------------------------------------------------------------------
// Copilot Fusion (OTel signature)
// ---------------------------------------------------------------------------

test('agent-host startup spans are empty only for CLI sessions without other activity', () => {
  const span = (id, resource, name = 'vscode.agent_host.session') => ({
    kind: 'span', name, resource, attributes: { 'gen_ai.conversation.id': id },
  });
  const sessions = P.listSessions([
    span('host-only', {}),
    span('active', {}),
    span('active', {}, 'invoke_agent'),
    span('window', { 'session.id': 'window' }),
  ]);
  assert.deepEqual(sessions.map(s => [s.id, s.empty]), [
    ['host-only', true], ['active', false], ['window', false],
  ]);
});

test('VS Code windows with only other extensions\' telemetry (e.g. C# Dev Kit) are empty', () => {
  const rec = (id, kind, name, attributes) => ({ kind, name, resource: { 'service.name': 'copilot-chat', 'session.id': id }, attributes });
  const sessions = P.listSessions([
    rec('devkit', 'span', 'Get all projects', { 'csdevkit.operation': 'Get all projects' }),
    rec('devkit', 'metric', 'csdevkit.activity.duration', { 'csdevkit.operation': 'x' }),
    rec('chat', 'span', 'Get all projects', { 'csdevkit.operation': 'Get all projects' }),
    rec('chat', 'metric', 'vscode.chat.user_perceived_time_to_first_progress', {}),
  ]);
  assert.deepEqual(sessions.map(s => [s.id, s.empty]), [['devkit', true], ['chat', false]]);
});

const CLI = { 'service.name': 'github-copilot', 'service.version': '1.0.116' };
const VSCODE = { 'service.name': 'copilot-chat', 'session.id': 'vs-1' };
function otelSpan({ trace = 't1', id, parent, name, at = 0, ms = 1000, attrs = {}, res = CLI }) {
  const s = 1791969000 + at;
  const end = s * 1e3 + ms;
  return { type: 'span', traceId: trace, spanId: id, parentSpanId: parent, name, kind: 1,
    startTime: [s, 0], endTime: [Math.floor(end / 1e3), (end % 1e3) * 1e6], attributes: attrs, status: { code: 0 }, resource: { attributes: res } };
}
const chat = (id, parent, at, model, extra = {}) => otelSpan({ id, parent, name: `chat ${model}`, at, attrs: Object.assign({
  'gen_ai.operation.name': 'chat', 'gen_ai.request.model': model, 'gen_ai.response.model': model,
  'gen_ai.usage.input_tokens': 100, 'gen_ai.usage.output_tokens': 10, 'gen_ai.response.finish_reasons': ['tool_calls'], 'github.copilot.turn_id': '0',
}, extra) });
const autoSpan = (id, parent, at, turn, trace = 't1', res = CLI) => otelSpan({ trace, id, parent, name: 'chat auto', at, ms: 0, res, attrs: {
  'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'auto', 'github.copilot.turn_id': turn, 'github.copilot.interaction_id': 'ia-1',
} });
const invoke = (id, at, conv, trace = 't1', attrs = {}) => otelSpan({ trace, id, name: 'invoke_agent copilot', at, ms: 60000,
  attrs: Object.assign({ 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.conversation.id': conv, 'gen_ai.usage.input_tokens': 999 }, attrs) });

test('identifies each client per session, including VS Code Agent Host, GitHub Copilot App, and CLI', () => {
  const host = Object.assign({}, CLI, { 'service.namespace': 'vscode.agent-host' });
  const custom = Object.assign({}, CLI, { 'service.namespace': 'terminal' });
  const records = [
    invoke('i1', 0, 'app', 't1'),
    otelSpan({ trace: 'p1', id: 'p1', name: 'session.provisioning', attrs: { 'gen_ai.conversation.id': 'app' } }),
    invoke('i2', 1, 'cli', 't2'),
    otelSpan({ trace: 't3', id: 'i3', name: 'invoke_agent', res: host, attrs: { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.conversation.id': 'host' } }),
    otelSpan({ trace: 't4', id: 'i4', name: 'invoke_agent', res: custom, attrs: { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.conversation.id': 'custom' } }),
    sdkLog('copilot_chat.session.start', {}),
    otelSpan({ trace: 't5', id: 'i5', name: 'invoke_agent', res: { 'service.namespace': 'terminal' }, attrs: { 'gen_ai.conversation.id': 'cli' } }),
  ];
  const sessions = P.listSessions(P.parseJsonl(records.map(o => JSON.stringify(o)).join('\n')).records);
  const client = Object.fromEntries(sessions.map(s => [s.id, s.client]));
  assert.deepEqual(client, { app: 'GitHub Copilot App', cli: 'GitHub Copilot CLI', host: 'VS Code (Agent Host)', custom: 'terminal', 'win-1': 'VS Code (Copilot Chat)' });
});

test('a session resumed from the VS Code agent host in the CLI lists both clients, not the Copilot app', () => {
  const host = Object.assign({}, CLI, { 'service.namespace': 'vscode.agent-host', 'service.version': '1.0.125' });
  const cli = Object.assign({}, CLI, { 'service.version': '1.0.128' });
  const records = [
    otelSpan({ trace: 'p1', id: 'p1', name: 'session.provisioning', res: host, attrs: { 'gen_ai.conversation.id': 'conv' } }),
    otelSpan({ trace: 't1', id: 'i1', name: 'invoke_agent', at: 10, res: host, attrs: { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.conversation.id': 'conv' } }),
    otelSpan({ trace: 't2', id: 'i2', name: 'invoke_agent', at: 300, res: cli, attrs: { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.conversation.id': 'conv' } }),
  ];
  const [s] = P.listSessions(P.parseJsonl(records.map(o => JSON.stringify(o)).join('\n')).records);
  assert.equal(s.client, 'VS Code (Agent Host) + GitHub Copilot CLI');
  assert.deepEqual(s.clientDetails.map(c => [c.client, c.serviceVersion, c.records]), [['VS Code (Agent Host)', '1.0.125', 2], ['GitHub Copilot CLI', '1.0.128', 1]]);
});

test('host-provided external_tool spans mark an un-namespaced session as GitHub Copilot App, not CLI', () => {
  const host = Object.assign({}, CLI, { 'service.namespace': 'vscode.agent-host' });
  const records = [
    invoke('i1', 0, 'resumed-app', 't1'),
    otelSpan({ trace: 't1', id: 'x1', parent: 'i1', name: 'external_tool ask_user' }),
    otelSpan({ trace: 't2', id: 'x2', name: 'external_tool ask_user', res: host, attrs: { 'gen_ai.conversation.id': 'host-then-cli' } }),
    invoke('i3', 5, 'host-then-cli', 't3'),
  ];
  const sessions = P.listSessions(P.parseJsonl(records.map(o => JSON.stringify(o)).join('\n')).records);
  assert.deepEqual(Object.fromEntries(sessions.map(s => [s.id, s.client])),
    { 'resumed-app': 'GitHub Copilot App', 'host-then-cli': 'VS Code (Agent Host) + GitHub Copilot CLI' });
});

test('uses app evidence from the same service instance across conversations', () => {
  const app = Object.assign({}, CLI, { 'service.instance.id': 'app-instance' });
  const terminal = Object.assign({}, CLI, { 'service.instance.id': 'terminal-instance' });
  const records = [
    invoke('app-turn', 0, 'app-session', 'app-trace', {}),
    otelSpan({ trace: 'app-trace', id: 'provision', name: 'session.provisioning', attrs: {
      'gen_ai.conversation.id': 'app-session',
    }, res: app }),
    invoke('app-resume', 1, 'resumed-app-session', 'resume-trace'),
    otelSpan({ trace: 'resume-trace', id: 'resume', name: 'invoke_agent copilot', res: app,
      attrs: { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.conversation.id': 'resumed-app-session' } }),
    invoke('terminal-turn', 2, 'terminal-session', 'terminal-trace'),
    otelSpan({ trace: 'terminal-trace', id: 'terminal', name: 'invoke_agent copilot', res: terminal,
      attrs: { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.conversation.id': 'terminal-session' } }),
  ];
  const sessions = P.listSessions(P.parseJsonl(records.map(o => JSON.stringify(o)).join('\n')).records);
  assert.deepEqual(Object.fromEntries(sessions.map(s => [s.id, s.client])), {
    'app-session': 'GitHub Copilot App',
    'resumed-app-session': 'GitHub Copilot App',
    'terminal-session': 'GitHub Copilot CLI',
  });
});

test('keeps CLI chat-span latency next to VS Code duration/TTFT metrics (fallback per service)', () => {
  const hist = (name, attributes, value) => ({ type: 'metric', name, unit: 's', dataPoints: [{ attributes, startTime: [1791969000, 0], endTime: [1791969100, 0], value }], resource: { attributes: VSCODE } });
  const lines = [
    hist('gen_ai.client.operation.duration', { 'gen_ai.request.model': 'gpt-4o' }, { count: 1, sum: 4, max: 4 }),
    hist('copilot_chat.time_to_first_token', { 'gen_ai.request.model': 'gpt-4o' }, { count: 1, sum: 2, max: 2 }),
    otelSpan({ trace: 't1', id: 'c1', name: 'chat claude', at: 0, ms: 3000, attrs: { 'gen_ai.operation.name': 'chat', 'gen_ai.conversation.id': 'conv', 'gen_ai.request.model': 'claude', 'gen_ai.response.time_to_first_chunk': 0.5 } }),
  ];
  const lat = Object.fromEntries(P.analyzeJsonl(lines.map(o => JSON.stringify(o)).join('\n')).llm.latency.map(l => [l.model, l]));
  assert.deepEqual([lat['gpt-4o'].avgDurationS, lat['gpt-4o'].avgTtftS, lat.claude.avgDurationS, lat.claude.avgTtftS], [4, 2, 3, 0.5]);
});

test('keeps CLI invoke_agent spans when the VS Code agent host (same service.name) exports invocation metrics', () => {
  const host = Object.assign({}, CLI, { 'service.namespace': 'vscode.agent-host' });
  const lines = [
    { type: 'metric', name: 'copilot_chat.agent.invocation.duration', unit: 's', dataPoints: [{ attributes: { 'gen_ai.agent.name': 'hostAgent' }, startTime: [1791969000, 0], endTime: [1791969100, 0], value: { count: 2, sum: 30, max: 20 } }], resource: { attributes: host } },
    invoke('i1', 0, 'conv-a', 't1'),
  ];
  const a = P.analyzeJsonl(lines.map(o => JSON.stringify(o)).join('\n'));
  assert.equal(a.agent.invocations, 3);
  assert.equal(a.agent.byAgent['Copilot CLI'], 1);
});

test('combines VS Code agent/TTFT metrics with Copilot CLI invoke_agent spans and time_to_first_chunk metrics', () => {
  const hist = (name, attributes, value, res) => ({ type: 'metric', name, unit: 's', dataPoints: [{ attributes, startTime: [1791969000, 0], endTime: [1791969100, 0], value }], resource: { attributes: res } });
  const lines = [
    hist('copilot_chat.agent.invocation.duration', { 'gen_ai.agent.name': 'editAgent' }, { count: 2, sum: 30, max: 20 }, VSCODE),
    hist('copilot_chat.agent.turn.count', {}, { count: 2, sum: 6, max: 4 }, VSCODE),
    hist('copilot_chat.time_to_first_token', { 'gen_ai.request.model': 'gpt-4o' }, { count: 1, sum: 2, max: 2 }, VSCODE),
    hist('gen_ai.client.operation.time_to_first_chunk', { 'gen_ai.request.model': 'gpt-4o' }, { count: 1, sum: 10, max: 10 }, VSCODE), // VS Code's duplicate TTFT, ignored
    hist('gen_ai.client.inference.time_to_first_chunk', { 'gen_ai.request.model': 'claude' }, { count: 2, sum: 3, max: 2 }, CLI),
    hist('github.copilot.agent.turn.count', { 'gen_ai.operation.name': 'invoke_agent' }, { count: 2, sum: 99, max: 98 }, CLI), // spans win
    invoke('i1', 0, 'conv-a', 't1', { 'github.copilot.turn_count': 3 }),
    invoke('i2', 100, 'conv-b', 't2', { 'github.copilot.turn_count': 5 }),
  ];
  const a = P.analyzeJsonl(lines.map(o => JSON.stringify(o)).join('\n'));
  assert.equal(a.agent.invocations, 4);
  assert.equal(a.agent.avgInvocationS, (30 + 120) / 4);
  assert.equal(a.agent.maxInvocationS, 60);
  assert.equal(a.agent.avgTurnsPerInvocation, (6 + 8) / 4);
  assert.equal(a.agent.byAgent.editAgent, 2);
  assert.equal(a.agent.byAgent['Copilot CLI'], 2);
  const lat = Object.fromEntries(a.llm.latency.map(l => [l.model, l]));
  assert.deepEqual([lat['gpt-4o'].avgTtftS, lat.claude.avgTtftS], [2, 1.5]);
});

test('combines VS Code events with CLI spans without double-counting VS Code metrics', () => {
  const sdk = fs.readFileSync(path.join(__dirname, 'fixtures', 'sdk-file-exporter.jsonl'), 'utf8');
  const cli = [
    chat('c1', undefined, 0, 'gpt-6.1-sol', { 'gen_ai.conversation.id': 'cli-1' }),
    otelSpan({ id: 'tool1', parent: 'c1', name: 'execute_tool view', at: 1,
      attrs: { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'view' } }),
  ];
  const text = [sdk.trimEnd(), ...cli.map(JSON.stringify)].join('\n');
  const all = P.analyzeJsonl(text);
  assert.equal(all.sources.llm, 'events + spans');
  assert.equal(all.sources.tools, 'events + spans');
  assert.equal(all.summary.llmCalls, 2);
  assert.equal(all.summary.toolCalls, 2);
  assert.equal(all.summary.inputTokens, 1300);

  const vscode = P.analyzeJsonl(text, { sessionId: 'win-abc' });
  assert.equal(vscode.sources.llm, 'events');
  assert.equal(vscode.sources.tools, 'events');
  assert.equal(vscode.summary.llmCalls, 1);
  assert.equal(vscode.summary.toolCalls, 1);
  assert.equal(vscode.summary.inputTokens, 1200);
});

test('counts execute_tool spans in the turn they follow and falls back to tool_call_count without spans', () => {
  const turn = (traceId, index, at, toolCallCount) => Object.assign(
    sdkLog('copilot_chat.agent.turn', { 'turn.index': index, tool_call_count: toolCallCount }, 1791969000 + at),
    { spanContext: { traceId } },
  );
  const tool = (id, at) => otelSpan({ trace: 'turn-trace', id, name: `execute_tool ${id}`, at, res: VSCODE,
    attrs: { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': id } });
  const lines = [
    turn('turn-trace', 0, 0, 0),
    turn('turn-trace', 1, 3, 0),
    tool('first', 1),
    tool('second', 2),
    tool('third', 4),
    Object.assign(sdkLog('copilot_chat.tool.call', { success: true }, 1791969001), { spanContext: { traceId: 'turn-trace' } }),
    turn('fallback-trace', 0, 10, 3),
  ];
  const result = P.analyzeJsonl(lines.map(o => JSON.stringify(o)).join('\n'));
  assert.deepEqual(result.agent.toolCallsPerTurn, { 1: 1, 2: 1, 3: 1 });
});

test('uses completed chat spans for turns without events and keeps concurrent invocations separate', () => {
  const tool = (id, parent, at) => otelSpan({ id, parent, at, name: 'execute_tool', attrs: { 'gen_ai.operation.name': 'execute_tool' } });
  const lines = [
    tool('first', 'inv', 3),
    tool('first', 'inv', 3), // same exported span
    tool('before', 'inv', 1),
    tool('other', 'other', 3),
    tool('unlinked', 'missing', 3),
    chat('c2', 'inv', 4, 'claude', { 'github.copilot.turn_id': '1' }),
    chat('c1', 'inv', 2, 'claude'),
    chat('compaction', 'inv', 3, 'claude', { 'github.copilot.request.type': 'compaction' }),
    invoke('other', 0, 'other-session'),
    invoke('inv', 0, 'span-session'),
    sdkLog('copilot_chat.agent.turn', { tool_call_count: 3 }),
  ];
  const result = P.analyzeJsonl(lines.map(o => JSON.stringify(o)).join('\n'));
  assert.equal(result.agent.toolCallTurnsFromSpans, 2);
  assert.deepEqual(result.agent.toolCallsPerTurn, { 0: 1, 1: 1, 3: 1 });
});

test('uses Fusion markers aligned with replayed tools instead of repeated concrete chat turn IDs', () => {
  const tools = (parent, at, n) => Array.from({ length: n }, (_, i) => otelSpan({
    id: `${parent}-${at}-${i}`, parent, at, name: 'execute_tool', attrs: { 'gen_ai.operation.name': 'execute_tool' },
  }));
  const lines = [
    invoke('fusion', 0, 'fusion-session', 't1', { 'github.copilot.turn_count': 3 }),
    chat('c1', 'fusion', 1, 'claude'),
    chat('c2', 'fusion', 3, 'claude'),
    autoSpan('a2', 'fusion', 12, '1'),
    ...tools('fusion', 12, 2),
    ...tools('fusion', 10, 1),
    autoSpan('a1', 'fusion', 10, '0'),
    invoke('ambiguous', 0, 'ambiguous-session'),
    chat('c3', 'ambiguous', 1, 'claude'),
    chat('c4', 'ambiguous', 3, 'claude'),
    autoSpan('unaligned', 'ambiguous', 0, '0'),
    ...tools('ambiguous', 2, 1),
  ];
  const result = P.analyzeJsonl(lines.map(o => JSON.stringify(o)).join('\n'));
  assert.equal(result.agent.toolCallTurnsFromSpans, 2, 'an aggregate count does not supply a missing turn boundary');
  assert.deepEqual(result.agent.toolCallsPerTurn, { 1: 1, 2: 1 });
});

test('reconstructs tool counts for invocation spans identified only by name', () => {
  const spans = ['invoke_agent', 'invoke_agent custom'].flatMap((name, i) => [
    otelSpan({ id: `inv-${i}`, name, ms: 10000, attrs: { 'github.copilot.turn_count': 1 } }),
    chat(`chat-${i}`, `inv-${i}`, 1, 'claude'),
    otelSpan({ id: `tool-${i}`, parent: `inv-${i}`, at: 2, name: 'execute_tool', attrs: { 'gen_ai.operation.name': 'execute_tool' } }),
  ]);
  const result = P.analyzeJsonl(spans.map(JSON.stringify).join('\n'));
  assert.equal(result.agent.invocations, 2);
  assert.equal(result.agent.toolCallTurnsFromSpans, 2);
  assert.deepEqual(result.agent.toolCallsPerTurn, { 1: 2 });
});

test('summarizes tool calls per turn as gap-filled bins with a folded tail and quantiles', () => {
  const { bins, stats } = P.countDistribution({ 0: 2, 1: 5, 3: 1, 12: 1, 33: 1 }, 10);
  assert.deepEqual(bins.map(b => [b.label, b.count]), [['0', 2], ['1', 5], ['2', 0], ['3', 1], ['4', 0], ['5', 0], ['6', 0], ['7', 0], ['8', 0], ['9', 0], ['10+', 2]]);
  assert.deepEqual(bins.at(-1).values, [{ value: 12, count: 1 }, { value: 33, count: 1 }]);
  assert.deepEqual({ ...stats, mean: Number(stats.mean.toFixed(1)) }, { total: 10, mean: 5.3, median: 1, p90: 12, max: 33, zeroShare: 0.2 });
  assert.deepEqual(P.countDistribution({ 0: 1, 2: 3 }).bins.map(b => b.label), ['0', '1', '2'], 'no tail bin below the cap');
  assert.deepEqual(P.countDistribution({}), { bins: [], stats: { total: 0 } });
});

test('computes the median from unbinned tool counts for even and odd turn totals', () => {
  assert.equal(P.countDistribution({ 9: 2, 12: 2 }).stats.median, 10.5);
  assert.equal(P.countDistribution({ 9: 2, 12: 3 }).stats.median, 12);
});

function fusionFixture() {
  return P.parseJsonl([
    // Signature session: children are written before their invoke_agent parent (as in real exports)
    autoSpan('a1', 'inv1', 1, '0'),
    chat('c1', 'inv1', 2, 'gpt-6.1-sol'),
    chat('c2', 'inv1', 3, 'gpt-6.1-sol', { 'gen_ai.usage.input_tokens': undefined, 'gen_ai.usage.output_tokens': undefined }),
    chat('c3', 'inv1', 4, 'claude-opus-5.5', { 'gen_ai.response.model': 'claude-opus-5-5' }),
    chat('c3', 'inv1', 4, 'claude-opus-5.5', { 'gen_ai.response.model': 'claude-opus-5-5' }), // duplicate export of the same span
    autoSpan('a2', 'inv1', 5, '1'),
    chat('c4', 'inv1', 6, 'claude-opus-5.5', { 'gen_ai.response.model': 'claude-opus-5-5', 'gen_ai.response.finish_reasons': ['stop'] }),
    otelSpan({ id: 'tool1', parent: 'inv1', name: 'execute_tool view', at: 3, attrs: { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'view', 'github.copilot.interaction_id': 'ia-1' } }),
    chat('c9', 'gone', 7, 'gpt-6.1-sol'), // parent span missing from the export
    invoke('inv1', 0, 'conv-sig'),
    invoke('inv2', 70, 'conv-sig', 't2'),
    Object.assign(chat('c5', 'inv2', 71, 'gpt-6.2-sol', { 'github.copilot.turn_id': '0' }), { traceId: 't2' }),
    Object.assign(chat('c6', 'inv2', 72, 'gpt-6.2-sol', { 'github.copilot.turn_id': '1' }), { traceId: 't2' }),
    // Same harness: a non-placeholder Auto record and an in-invocation handoff are not Fusion evidence
    invoke('inv3', 0, 'conv-auto', 't3'),
    otelSpan({ trace: 't3', id: 'r1', parent: 'inv3', name: 'chat auto', at: 1, ms: 400, attrs: { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'auto' } }),
    Object.assign(chat('m1', 'inv3', 2, 'gpt-6.1-sol'), { traceId: 't3' }),
    Object.assign(chat('m2', 'inv3', 3, 'claude-opus-5.5'), { traceId: 't3' }),
    // Model switching between invocations
    invoke('inv4', 0, 'conv-multi', 't4'),
    Object.assign(chat('s1', 'inv4', 1, 'gpt-6.1-sol'), { traceId: 't4' }),
    invoke('inv5', 10, 'conv-multi', 't5'),
    Object.assign(chat('s2', 'inv5', 11, 'claude-opus-5.5'), { traceId: 't5' }),
    // VS Code harness: the CLI signature rule does not apply
    autoSpan('v1', undefined, 1, '0', 't6', VSCODE),
    otelSpan({ trace: 't6', id: 'v2', name: 'chat gpt-4o', at: 2, res: VSCODE, attrs: { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'gpt-4o' } }),
    otelSpan({ trace: 't6', id: 'v3', name: 'chat claude', at: 3, res: VSCODE, attrs: { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'claude-sonnet-5' } }),
    // Sessionless metric mentioning Auto
    { type: 'metric', name: 'gen_ai.client.operation.duration', dataPoints: [{ attributes: { 'gen_ai.request.model': 'auto' }, startTime: [1791969000, 0], endTime: [1791969001, 0], value: 0 }], resource: { attributes: CLI } },
  ].map(o => JSON.stringify(o)).join('\n')).records;
}

test('tags Fusion only from the CLI chat auto signature, scoped by harness', () => {
  const records = fusionFixture();
  const byId = Object.fromEntries(P.listSessions(records).map(s => [s.id, s]));
  assert.deepEqual(byId['conv-sig'].tags, ['Fusion']);
  assert.equal(byId['conv-sig'].fusion.signature, 2);
  assert.deepEqual(byId['conv-auto'].tags, [], 'Auto timing and in-invocation handoffs are not Fusion evidence');
  assert.deepEqual(byId['conv-multi'].tags, [], 'model diversity is not Fusion evidence');
  assert.deepEqual(byId['vs-1'].tags, [], 'other harnesses stay unclassified');
  assert.deepEqual(byId['(no session.id)'].tags, [], 'sessionless metrics never tag');
  assert.equal(P.analyze(records).fusion, null, 'no Fusion details for All sessions');

  const auto = P.analyze(records, { sessionId: 'conv-auto' }).fusion;
  assert.equal(auto.status, 'auto');
  assert.equal(auto.detected, false);
  assert.equal(auto.shape.handoffInvocations, 1);
  const multi = P.analyze(records, { sessionId: 'conv-multi' }).fusion;
  assert.equal(multi.status, 'insufficient');
  assert.deepEqual([multi.shape.handoffInvocations, multi.shape.switchesBetweenInvocations], [0, 1]);
  const vs = P.analyze(records, { sessionId: 'vs-1' }).fusion;
  assert.equal(vs.detected, false);
  assert.equal(vs.selectionMode, 'unknown');
  assert.equal(vs.totals.concreteCalls, 3, 'the CLI placeholder rule does not drop calls from another harness');
  assert.ok(vs.warnings.some(w => /unknown for copilot-chat/.test(w)));
});

test('only separates Auto placeholders with a recorded zero duration and no usage', () => {
  const missingDuration = autoSpan('missing-duration', 'inv', 1, '0');
  delete missingDuration.endTime;
  const cacheUsage = autoSpan('cache-usage', 'inv', 2, '0');
  cacheUsage.attributes['gen_ai.usage.cache_read.input_tokens'] = 0;
  const records = P.parseJsonl([missingDuration, cacheUsage, invoke('inv', 0, 'conv-auto')]
    .map(o => JSON.stringify(o)).join('\n')).records;
  assert.deepEqual(P.listSessions(records)[0].tags, []);
  const f = P.analyze(records, { sessionId: 'conv-auto' }).fusion;
  assert.equal(f.detected, false);
  assert.equal(f.totals.autoRecords, 0);
  assert.deepEqual(f.invocations[0].calls.map(c => c.spanId), ['missing-duration', 'cache-usage']);
});

test('the no-session bucket does not expose Fusion details even with unassigned markers', () => {
  const records = P.parseJsonl([
    autoSpan('unassigned-auto', undefined, 0, '0'),
    chat('unassigned-legacy', undefined, 1, 'hydrafusion'),
  ].map(o => JSON.stringify(o)).join('\n')).records;
  const [unassigned] = P.listSessions(records);
  assert.deepEqual(unassigned.tags, []);
  assert.equal(P.analyze(records, { sessionId: unassigned.id }).fusion, null);
});

test('reconstructs Fusion invocations only from relationships present in the export', () => {
  const records = fusionFixture();
  const a = P.analyze(records, { sessionId: 'conv-sig' });
  const f = a.fusion;
  assert.equal(f.status, 'signature');
  assert.equal(f.selectionMode, 'auto');
  assert.equal(f.pattern, undefined);
  assert.equal(f.roles, undefined);
  assert.deepEqual(f.exported, []);
  assert.deepEqual(f.evidence.map(e => e.spanId), ['a1', 'a2']);

  const [first, second, unlinked] = f.invocations;
  assert.equal(first.spanId, 'inv1', 'late parent span is resolved independently of file order');
  assert.deepEqual(first.modelRuns, [{ model: 'gpt-6.1-sol', count: 2 }, { model: 'claude-opus-5.5', count: 2 }]);
  assert.equal(first.handoff, true);
  assert.equal(first.turnAttribution, 'unavailable', 'repeated turn ids are not used as attribution');
  assert.deepEqual(first.calls.map(c => c.spanId), ['c1', 'c2', 'c3', 'c4'], 'duplicate span exported once');
  assert.deepEqual(first.auto.map(c => [c.spanId, c.turnId]), [['a1', '0'], ['a2', '1']], 'Auto records stay separate, not zipped to calls');
  assert.deepEqual(first.tools, [{ name: 'view', calls: 1 }]);
  assert.ok(first.calls.every(c => !('tools' in c)), 'tools are invocation context, not assigned to calls');
  assert.deepEqual(first.interactionIds, ['ia-1']);
  assert.equal(first.inputTokens, 999);
  assert.equal(second.spanId, 'inv2');
  assert.equal(second.turnAttribution, 'recorded');
  assert.equal(unlinked.linked, false);
  assert.deepEqual(unlinked.calls.map(c => c.spanId), ['c9']);

  const claude = f.models.find(m => m.requestModel === 'claude-opus-5.5');
  assert.equal(claude.responseModel, 'claude-opus-5-5', 'request and response names are both preserved');
  assert.equal(f.totals.concreteCalls, 7);
  assert.equal(f.totals.autoRecords, 2);
  assert.equal(f.totals.callsMissingUsage, 1);
  assert.equal(f.totals.inputTokens, 600, 'missing usage is not counted as zero-filled data');
  assert.deepEqual(f.finishReasons, { tool_calls: 6, stop: 1 });
  assert.deepEqual([f.shape.invocations, f.shape.handoffInvocations, f.shape.switchesBetweenInvocations], [2, 1, 1]);
  assert.ok(f.warnings.some(w => /parent span/.test(w)));
  assert.ok(f.warnings.some(w => /not linked/.test(w)));
  assert.equal(a.summary.llmCalls, 10, 'global LLM-call KPI keeps counting every chat span record, including Auto placeholders');
});

test('keeps nested calls in their invocation with their recorded request type and direct parent', () => {
  const records = P.parseJsonl([
    autoSpan('a1', 'inv', 1, '0'),
    chat('c1', 'inv', 2, 'claude-opus-5.5'),
    chat('k1', 'c1', 3, 'claude-opus-5.5', { 'gen_ai.response.model': undefined, 'github.copilot.request.type': 'compaction' }),
    invoke('inv', 0, 'conv-nested'),
  ].map(o => JSON.stringify(o)).join('\n')).records;
  const [g] = P.analyze(records, { sessionId: 'conv-nested' }).fusion.invocations;
  assert.equal(g.spanId, 'inv');
  assert.deepEqual(g.calls.map(c => [c.spanId, c.requestType, c.nestedUnder]), [['c1', undefined, undefined], ['k1', 'compaction', 'c1']]);
});

test('derives Fusion routing: switches with cache re-writes, served-by-another-model calls, main-agent context and compactions', () => {
  const usage = (sec, tokens, limit) => ({ name: 'github.copilot.session.usage_info', time: [1791969000 + sec, 0],
    attributes: { 'github.copilot.current_tokens': tokens, 'github.copilot.token_limit': limit, 'github.copilot.messages_length': 4 } });
  const inv = invoke('inv', 0, 'conv-route');
  inv.events = [
    usage(1, 50000, 200000), usage(4, 90000, 272000),
    { name: 'github.copilot.session.compaction_start', time: [1791969005, 0], attributes: { 'github.copilot.compaction.attempt_id': 'k', 'gen_ai.request.model': 'gpt-6.2-sol' } },
    { name: 'github.copilot.session.compaction_complete', time: [1791969007, 0], attributes: { 'github.copilot.compaction.attempt_id': 'k',
      'github.copilot.success': true, 'github.copilot.pre_tokens': 90000, 'github.copilot.post_tokens': 30000, 'github.copilot.messages_removed': 12 } },
  ];
  const sub = otelSpan({ id: 'sub', parent: 'tool', name: 'invoke_agent research', at: 3, attrs: { 'gen_ai.operation.name': 'invoke_agent' } });
  sub.events = [usage(3, 5000, 200000)];
  const records = P.parseJsonl([
    autoSpan('a1', 'inv', 1, '0'),
    chat('c1', 'inv', 2, 'claude-opus-5.5', { 'gen_ai.response.model': 'claude-opus-5-5', 'github.copilot.initiator': 'user', 'gen_ai.usage.cache_read.input_tokens': 90 }),
    chat('c2', 'inv', 3, 'claude-opus-5.5', { 'gen_ai.response.model': 'gpt-6-luna', 'github.copilot.initiator': 'agent',
      'gen_ai.usage.cache_write.input_tokens': 80, 'gen_ai.response.time_to_first_chunk': 1.5 }),
    otelSpan({ id: 'tool', parent: 'inv', name: 'execute_tool task', at: 3, attrs: { 'gen_ai.operation.name': 'execute_tool' } }),
    sub,
    chat('s1', 'sub', 3, 'claude-sonnet-5.5', { 'github.copilot.initiator': 'sub-agent' }),
    chat('k1', 'inv', 4, 'claude-opus-5.5', { 'gen_ai.response.model': undefined, 'github.copilot.request.type': 'compaction', 'github.copilot.initiator': 'agent' }),
    chat('c3', 'inv', 6, 'gpt-6-luna', { 'github.copilot.initiator': 'agent', 'gen_ai.usage.cache_read.input_tokens': 100 }),
    inv,
  ].map(o => JSON.stringify(o)).join('\n')).records;
  const r = P.analyze(records, { sessionId: 'conv-route' }).fusion.routing;
  assert.deepEqual(r.switches.map(s => [s.from, s.to, s.cacheWriteTokens, s.turn]), [['claude-opus-5.5', 'gpt-6-luna', 80, 0]],
    'dot/dash spellings are one model; sub-agent and compaction calls do not count as main-agent switches');
  assert.equal(r.switchCacheWriteTokens, 80);
  assert.deepEqual(r.rerouted.map(x => [x.requested, x.served, x.initiator]), [['claude-opus-5.5', 'gpt-6-luna', 'agent']]);
  assert.deepEqual(r.context.points.map(p => [p.tokens, p.limit]), [[50000, 200000], [90000, 272000]], 'sub-agent context is excluded');
  assert.deepEqual(r.context.compactions.map(c => [c.model, c.preTokens, c.postTokens, c.messagesRemoved, c.end - c.start]), [['gpt-6.2-sol', 90000, 30000, 12, 2000]]);
  assert.deepEqual(r.context.servedRuns.map(x => [x.model, x.calls]), [['claude-opus-5.5', 1], ['gpt-6-luna', 2]]);
  const luna = r.profile.find(p => p.model === 'gpt-6-luna');
  assert.deepEqual(luna.roles, { agent: 2 });
  assert.equal(luna.medianFirstChunkMs, 1500);
  assert.equal(luna.cacheHitRate, 1, 'only calls with a recorded cache read count toward the hit rate');
  assert.deepEqual(r.profile.find(p => p.model === 'claude-opus-5.5').roles, { user: 1, compaction: 1 });
  assert.deepEqual(r.profile.find(p => p.model === 'claude-sonnet-5.5').roles, { 'sub-agent': 1 });
});

test('preserves call-free requests and counts available call credits without adding the request total', () => {
  const nanoAiu = 'github.copilot.nano_aiu';
  const priced = chat('priced', 'work', 2, 'gpt-6.1-sol', { [nanoAiu]: 1500000000 });
  const records = P.parseJsonl([
    Object.assign(invoke('empty', 60, 'conv-cost', 't1', { 'error.type': 'cancelled' }), { status: { code: 2 } }),
    chat('missing', 'work', 3, 'claude-opus-5.5'),
    priced,
    priced,
    autoSpan('a1', 'work', 1, '0'),
    invoke('work', 0, 'conv-cost', 't1', { [nanoAiu]: 0, 'gen_ai.response.finish_reasons': ['stop'] }),
  ].map(o => JSON.stringify(o)).join('\n')).records;
  const [work, empty] = P.analyze(records, { sessionId: 'conv-cost' }).fusion.invocations;
  assert.deepEqual(work.calls.map(c => c.spanId), ['priced', 'missing']);
  assert.deepEqual([work.nanoAiu, work.callNanoAiu, work.callsWithCredits], [0, 1500000000, 1]);
  assert.deepEqual(work.finishReasons, ['stop']);
  assert.equal(empty.error, 'cancelled');
  assert.equal(empty.statusCode, 2);
  assert.equal(empty.calls.length, 0);
  assert.equal(empty.callNanoAiu, undefined);
});

test('cost totals respect invocation ancestry, session boundaries, missing credits and duplicate spans', () => {
  const credit = 'github.copilot.nano_aiu';
  const root = invoke('root', 0, 'one', 't1', { [credit]: 5000000000 });
  const sub = otelSpan({ id: 'sub', parent: 'root', name: 'invoke_agent sub', attrs: { [credit]: 3000000000 } });
  const fallback = invoke('fallback', 0, 'one', 't2');
  const nested = otelSpan({ trace: 't2', id: 'nested', parent: 'fallback', name: 'invoke_agent sub', attrs: { [credit]: 2000000000 } });
  const priced = otelSpan({ trace: 't2', id: 'call', parent: 'fallback', name: 'chat model',
    attrs: { 'gen_ai.operation.name': 'chat', [credit]: 1000000000 } });
  const zero = invoke('zero', 0, 'two', 't3', { [credit]: 0 });
  const records = P.parseJsonl([sub, root, root, fallback, nested, priced, priced, zero].map(JSON.stringify).join('\n')).records;
  const sessionRecords = records.filter(r => r.kind === 'log' || r.kind === 'span');
  const detailCost = P.analyzeFusion(sessionRecords, sessionRecords.filter(r => r.kind === 'log'),
    sessionRecords.filter(r => r.kind === 'span'), name => name).cost;
  const summaryCost = P.analyzeFusion(sessionRecords, sessionRecords.filter(r => r.kind === 'log'),
    sessionRecords.filter(r => r.kind === 'span'), name => name, { includeDetails: false });
  assert.deepEqual(summaryCost, { cost: detailCost });
  assert.deepEqual(P.analyze(records, { includeInventory: false }).summary.cost, { nanoAiu: 8000000000, partial: false });
  assert.deepEqual(P.analyze(records, { sessionId: 'one' }).summary.cost, { nanoAiu: 8000000000, partial: false });
  assert.deepEqual(P.analyze(records, { sessionId: 'two' }).summary.cost, { nanoAiu: 0, partial: false });
  assert.deepEqual(P.analyze(records).summary.cost, { nanoAiu: 8000000000, partial: false });
  assert.deepEqual(P.analyze([...records, { kind: 'lostSpan' }]).summary.cost, { nanoAiu: 8000000000, partial: true });

  const missing = otelSpan({ trace: 't2', id: 'missing', parent: 'fallback', name: 'chat model',
    attrs: { 'gen_ai.operation.name': 'chat' } });
  const unlinked = otelSpan({ id: 'unlinked', parent: 'absent', name: 'chat model',
    attrs: { 'gen_ai.operation.name': 'chat', [credit]: 9000000000 } });
  const partial = P.parseJsonl([root, fallback, nested, priced, missing, unlinked].map(JSON.stringify).join('\n')).records;
  assert.deepEqual(P.analyze(partial, { sessionId: 'one' }).summary.cost, { nanoAiu: 8000000000, partial: true });
  assert.deepEqual(P.analyze(P.parseJsonl(JSON.stringify(invoke('empty', 0, 'empty'))).records).summary.cost,
    { nanoAiu: undefined, partial: true });
});

test('cost totals keep standalone orphan invocations and calls outside priced subtrees', () => {
  const credit = 'github.copilot.nano_aiu';
  const total = (id, parentSpanId) => ({
    ...invoke(id, 0, 'one', 't1', { [credit]: 5000000000 }), parentSpanId,
  });
  const root = otelSpan({ id: 'tool', name: 'execute_tool' });
  const call = (id, parent) => chat(id, parent, 1, 'gpt-4o', { [credit]: 2000000000 });
  const costOf = (...spans) => P.analyzeJsonl(spans.map(JSON.stringify).join('\n'), { sessionId: 'one' }).summary.cost;

  assert.deepEqual(costOf(total('inv', 'missing')), { nanoAiu: 5000000000, partial: true });
  assert.deepEqual(costOf(root, total('inv', 'tool'), call('sibling', 'tool'), call('child', 'inv'), call('root')),
    { nanoAiu: 9000000000, partial: false });
  assert.deepEqual(costOf(total('inv', 'missing'), call('sibling', 'missing'), call('unknown', 'other'), total('second', 'elsewhere')),
    { nanoAiu: 7000000000, partial: true });
});

test('cost totals exclude inference events without trace context only when a session has an invocation total', () => {
  const credit = 'github.copilot.nano_aiu';
  const total = invoke('inv', 0, 'one', 't1', { [credit]: 5000000000 });
  const event = id => ({
    ...sdkLog('gen_ai.client.inference.operation.details', { 'gen_ai.conversation.id': id, [credit]: 2000000000 }),
    resource: { attributes: CLI },
  });
  const { records } = P.parseJsonl([total, event('one'), event('two')].map(JSON.stringify).join('\n'));
  assert.deepEqual(P.analyze(records, { sessionId: 'one' }).summary.cost, { nanoAiu: 5000000000, partial: true });
  assert.deepEqual(P.analyze(records, { sessionId: 'two' }).summary.cost, { nanoAiu: 2000000000, partial: true });
  assert.deepEqual(P.analyze(records).summary.cost, { nanoAiu: 7000000000, partial: true });
});

test('Fusion analysis reports explicitly exported metadata, events over spans and legacy names', () => {
  const vs = { 'service.name': 'copilot-chat', 'session.id': 'w' };
  const records = P.parseJsonl([
    otelSpan({ trace: 'x', id: 'p', name: 'chat hydrafusion', res: vs, attrs: { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'hydrafusion', 'gen_ai.response.model': 'hydrafusion-max', 'github.copilot.fusion.pattern': 'example-pattern' } }),
    Object.assign(sdkLog('gen_ai.client.inference.operation.details', { 'gen_ai.request.model': 'hydrafusion', 'gen_ai.usage.input_tokens': 5 }), { resource: { attributes: vs } }),
  ].map(o => JSON.stringify(o)).join('\n')).records;
  const f = P.analyze(records, { sessionId: 'w' }).fusion;
  assert.equal(f.status, 'legacy');
  assert.deepEqual(P.listSessions(records)[0].tags, ['Fusion', 'HydraFusion (legacy)', 'HydraFusion Max (legacy)']);
  assert.deepEqual(f.legacyVariants, ['HydraFusion', 'HydraFusion Max']);
  assert.deepEqual(f.pattern, ['example-pattern']);
  assert.equal(f.totals.concreteCalls, 1, 'inference events replace chat spans of the same harness');
  assert.equal(f.invocations[0].calls[0].source, 'event');
});

test('correlates inference events through their exact span context without counting chat spans twice', () => {
  const event = (traceId, spanId, at) => ({
    ...sdkLog('gen_ai.client.inference.operation.details', {
      'gen_ai.conversation.id': 'conv-event', 'gen_ai.request.model': 'gpt-6.1-sol', 'github.copilot.nano_aiu': 1e9,
    }, 1791969000 + at),
    resource: { attributes: CLI }, spanContext: { traceId, spanId },
  });
  const records = P.parseJsonl([
    event('t1', 'c1', 3),
    event('t1', 'inv', 4),
    event('other-trace', 'c1', 5),
    chat('c1', 'inv', 2, 'gpt-6.1-sol'),
    autoSpan('a1', 'inv', 1, '0'),
    invoke('inv', 0, 'conv-event'),
  ].map(o => JSON.stringify(o)).join('\n')).records;
  const { totals, invocations: [linked, unlinked] } = P.analyze(records, { sessionId: 'conv-event' }).fusion;
  assert.equal(totals.concreteCalls, 3);
  assert.equal(totals.autoRecords, 1);
  assert.equal(linked.spanId, 'inv');
  assert.equal(linked.calls.length, 2);
  assert.equal(linked.callNanoAiu, 2e9);
  assert.deepEqual(linked.calls.map(c => [c.source, c.start, c.durationMs, c.startFromSpan]), [
    ['event', 1791969002000, 1000, true],
    ['event', 1791969004500, undefined, false],
  ]);
  assert.equal(unlinked.linked, false);
  assert.equal(unlinked.calls.length, 1);
});
