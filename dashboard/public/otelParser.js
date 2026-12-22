/*
 * Parser + analyzer for GitHub Copilot Chat OpenTelemetry JSONL output.
 *
 * Supports:
 *  - Copilot Chat `file` exporter output (github.copilot.chat.otel.exporterType = "file"):
 *      * serialized SDK LogRecords (events, `attributes["event.name"]`)
 *      * serialized SDK ResourceMetrics (cumulative metric snapshots)
 *      * serialized spans (plain snapshots) and `{}` lines (spans lost to
 *        https://github.com/microsoft/vscode/issues/319993)
 *  - OTLP/JSON lines (resourceSpans / resourceLogs / resourceMetrics), e.g. from an
 *    OpenTelemetry Collector file exporter.
 *
 * Zero dependencies; works in Node (require) and static browser pages / VS Code webviews (window.CopilotOtel).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CopilotOtel = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  function isObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
  }

  /** Converts HrTime ([s, ns]), epoch s/ms/µs/ns numbers, numeric strings or ISO strings to epoch ms. */
  function toMs(t) {
    if (t === undefined || t === null) return undefined;
    if (Array.isArray(t) && t.length === 2) return t[0] * 1000 + t[1] / 1e6;
    if (typeof t === 'number') {
      if (t > 1e17) return t / 1e6; // ns
      if (t > 1e14) return t / 1e3; // µs
      if (t > 1e11) return t; // ms
      return t * 1000; // s
    }
    if (typeof t === 'string') {
      // Nanosecond strings exceed double precision; split into seconds + fraction first.
      if (/^\d{18,}$/.test(t)) return toMs([Number(t.slice(0, -9)), Number(t.slice(-9))]);
      if (/^\d+$/.test(t)) return toMs(Number(t));
      const d = Date.parse(t);
      return isNaN(d) ? undefined : d;
    }
    return undefined;
  }

  /** Converts a relative duration (HrTime [s, ns] or ms number) to ms. */
  function durationToMs(d) {
    if (Array.isArray(d) && d.length === 2) return d[0] * 1000 + d[1] / 1e6;
    if (typeof d === 'number') return d;
    return undefined;
  }

  /** Stable JSON stringify (sorted keys) used for series keys. */
  function stableKey(obj) {
    if (!isObject(obj)) return JSON.stringify(obj);
    return '{' + Object.keys(obj).sort().map(k => JSON.stringify(k) + ':' + stableKey(obj[k])).join(',') + '}';
  }

  /** Resolves resource attributes from SDK ResourceImpl JSON, plain resources or OTLP resources. */
  function resourceAttributes(res) {
    if (!isObject(res)) return {};
    if (Array.isArray(res.attributes)) return otlpAttributes(res.attributes);
    if (isObject(res.attributes)) return Object.assign({}, res.attributes);
    if (isObject(res._memoizedAttributes)) return Object.assign({}, res._memoizedAttributes);
    if (Array.isArray(res._rawAttributes)) {
      const out = {};
      for (const entry of res._rawAttributes) {
        if (!Array.isArray(entry) || entry.length < 2) continue;
        const [k, v] = entry;
        if (k && !(k in out) && v !== null && typeof v !== 'object') out[k] = v; // first wins, skip pending promises
      }
      return out;
    }
    return {};
  }

  function otlpValue(v) {
    if (!isObject(v)) return v;
    if ('stringValue' in v) return v.stringValue;
    if ('boolValue' in v) return v.boolValue;
    if ('intValue' in v) return Number(v.intValue);
    if ('doubleValue' in v) return Number(v.doubleValue);
    if ('arrayValue' in v) return ((v.arrayValue && v.arrayValue.values) || []).map(otlpValue);
    if ('kvlistValue' in v) return otlpAttributes((v.kvlistValue && v.kvlistValue.values) || []);
    if ('bytesValue' in v) return v.bytesValue;
    return undefined;
  }

  function otlpAttributes(list) {
    const out = {};
    if (!Array.isArray(list)) return isObject(list) ? list : out;
    for (const kv of list) if (kv && kv.key !== undefined) out[kv.key] = otlpValue(kv.value);
    return out;
  }

  // --- SHA-256 (synchronous, so hashed MCP/tool names can be resolved in Node and browsers alike)

  let SHA_K, SHA_H0;
  const ror = (x, n) => (x >>> n) | (x << (32 - n));

  function shaInit() {
    SHA_K = []; SHA_H0 = [];
    const frac = x => ((x - Math.floor(x)) * 0x100000000) >>> 0;
    for (let n = 2; SHA_K.length < 64; n++) {
      let prime = true;
      for (let d = 2; d * d <= n; d++) if (n % d === 0) { prime = false; break; }
      if (!prime) continue;
      if (SHA_H0.length < 8) SHA_H0.push(frac(Math.sqrt(n)));
      SHA_K.push(frac(Math.cbrt(n)));
    }
  }

  /** Hex SHA-256 of the UTF-8 encoding of `str`. */
  function sha256Hex(str) {
    if (!SHA_K) shaInit();
    const msg = new TextEncoder().encode(String(str));
    const total = ((msg.length + 9 + 63) >> 6) << 6;
    const buf = new Uint8Array(total);
    buf.set(msg);
    buf[msg.length] = 0x80;
    const dv = new DataView(buf.buffer);
    const bits = msg.length * 8;
    dv.setUint32(total - 8, Math.floor(bits / 0x100000000));
    dv.setUint32(total - 4, bits >>> 0);
    const H = SHA_H0.slice();
    const W = new Uint32Array(64);
    for (let off = 0; off < total; off += 64) {
      for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4);
      for (let i = 16; i < 64; i++) {
        const s0 = ror(W[i - 15], 7) ^ ror(W[i - 15], 18) ^ (W[i - 15] >>> 3);
        const s1 = ror(W[i - 2], 17) ^ ror(W[i - 2], 19) ^ (W[i - 2] >>> 10);
        W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0;
      }
      let [a, b, c, d, e, f, g, h] = H;
      for (let i = 0; i < 64; i++) {
        const t1 = (h + (ror(e, 6) ^ ror(e, 11) ^ ror(e, 25)) + ((e & f) ^ (~e & g)) + SHA_K[i] + W[i]) | 0;
        const t2 = ((ror(a, 2) ^ ror(a, 13) ^ ror(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
      H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
    }
    return H.map(x => (x >>> 0).toString(16).padStart(8, '0')).join('');
  }

  // ---------------------------------------------------------------------------
  // Normalization: raw JSON object -> normalized records
  // ---------------------------------------------------------------------------
  //
  // Normalized record shapes:
  //  { kind: 'lostSpan', line }
  //  { kind: 'log', line, time, name, body, attributes, resource, traceId, spanId, severity }
  //  { kind: 'span', line, name, spanKind, start, end, durationMs, attributes, resource, traceId,
  //    spanId, parentSpanId, status, events }
  //  { kind: 'metric', line, name, unit, description, type, temporality, isMonotonic,
  //    attributes, resource, start, end, value }
  //  { kind: 'unknown', line, raw }

  // @opentelemetry/sdk-metrics DataPointType enum
  const SDK_DATA_POINT_TYPE = { 0: 'histogram', 1: 'exponentialHistogram', 2: 'gauge', 3: 'sum' };

  function logName(attributes, body, eventName) {
    if (eventName) return eventName;
    if (attributes && typeof attributes['event.name'] === 'string') return attributes['event.name'];
    if (typeof body === 'string') return body.split(':')[0].trim() || body;
    return '(unnamed log)';
  }

  function normalizeSdkLog(o, line) {
    const attributes = isObject(o.attributes) ? o.attributes : {};
    const body = o._body !== undefined ? o._body : o.body;
    const ctx = o._spanContext || o.spanContext || {};
    return {
      kind: 'log',
      line,
      time: toMs(o._hrTime || o.hrTime || o._hrTimeObserved || o.hrTimeObserved || o.timestamp),
      name: logName(attributes, body, o._eventName || o.eventName),
      body,
      attributes,
      resource: resourceAttributes(o.resource),
      traceId: ctx.traceId,
      spanId: ctx.spanId,
      severity: o._severityText || o.severityText || o._severityNumber || o.severityNumber,
    };
  }

  function normalizeSdkSpan(o, line) {
    const ctx = o._spanContext || o.spanContext || {};
    const parent = o.parentSpanContext || o._parentSpanContext || {};
    const start = toMs(o.startTime);
    let end = toMs(o.endTime);
    let durationMs = durationToMs(o.duration !== undefined ? o.duration : o._duration);
    if (durationMs === undefined && start !== undefined && end !== undefined) durationMs = end - start;
    if (end === undefined && start !== undefined && durationMs !== undefined) end = start + durationMs;
    return {
      kind: 'span',
      line,
      name: o.name,
      spanKind: o.kind,
      start,
      end,
      durationMs,
      attributes: isObject(o.attributes) ? o.attributes : {},
      resource: resourceAttributes(o.resource),
      traceId: o.traceId || ctx.traceId,
      spanId: o.spanId || ctx.spanId,
      parentSpanId: o.parentSpanId || parent.spanId,
      status: o.status,
      events: Array.isArray(o.events) ? o.events : [],
    };
  }

  function sdkMetricValue(dp, type) {
    const v = dp.value;
    if (typeof v === 'number') return v;
    if (isObject(v)) {
      return {
        count: Number(v.count) || 0,
        sum: v.sum !== undefined && v.sum !== null ? Number(v.sum) : undefined,
        min: typeof v.min === 'number' && isFinite(v.min) ? v.min : undefined,
        max: typeof v.max === 'number' && isFinite(v.max) ? v.max : undefined,
      };
    }
    return type === 'histogram' ? { count: 0 } : 0;
  }

  function normalizeSdkResourceMetrics(o, line) {
    const out = [];
    const resource = resourceAttributes(o.resource);
    for (const sm of o.scopeMetrics || []) {
      for (const m of sm.metrics || []) {
        const d = m.descriptor || {};
        let type = SDK_DATA_POINT_TYPE[m.dataPointType];
        if (!type && typeof d.type === 'string') {
          const dt = d.type.toLowerCase();
          type = dt.includes('histogram') ? 'histogram' : dt.includes('gauge') ? 'gauge' : 'sum';
        }
        // SDK AggregationTemporality enum: DELTA = 0, CUMULATIVE = 1 (Copilot uses CUMULATIVE)
        const temporality = m.aggregationTemporality === 0 ? 'delta' : 'cumulative';
        for (const dp of m.dataPoints || []) {
          const t = type || (isObject(dp.value) ? 'histogram' : 'sum');
          out.push({
            kind: 'metric',
            line,
            name: d.name || m.name,
            unit: d.unit || '',
            description: d.description || '',
            type: t,
            temporality,
            isMonotonic: m.isMonotonic,
            attributes: isObject(dp.attributes) ? dp.attributes : {},
            resource,
            start: toMs(dp.startTime),
            end: toMs(dp.endTime),
            value: sdkMetricValue(dp, t),
          });
        }
      }
    }
    return out;
  }

  /**
   * Copilot CLI / VS Code agent host file exporter: one metric per line,
   * `{ type: 'metric', name, description, unit, dataPoints: [{ attributes, startTime, endTime, value }], resource: { attributes } }`.
   * Points are cumulative (constant startTime across exports).
   */
  function normalizeCliMetric(o, line) {
    const resource = resourceAttributes(o.resource);
    let type = SDK_DATA_POINT_TYPE[o.dataPointType];
    if (!type && typeof o.dataPointType === 'string') type = o.dataPointType.toLowerCase();
    const temporality = o.aggregationTemporality === 0 || o.aggregationTemporality === 'delta' ? 'delta' : 'cumulative';
    return o.dataPoints.map(dp => {
      const t = type || (isObject(dp.value) ? 'histogram' : 'sum');
      return {
        kind: 'metric',
        line,
        name: o.name,
        unit: o.unit || '',
        description: o.description || '',
        type: t,
        temporality,
        isMonotonic: o.isMonotonic,
        attributes: isObject(dp.attributes) ? dp.attributes : {},
        resource,
        start: toMs(dp.startTime),
        end: toMs(dp.endTime),
        value: sdkMetricValue(dp, t),
      };
    });
  }

  // --- OTLP/JSON -------------------------------------------------------------

  function normalizeOtlp(o, line) {
    const out = [];
    for (const rs of o.resourceSpans || []) {
      const resource = resourceAttributes(rs.resource);
      for (const ss of rs.scopeSpans || rs.instrumentationLibrarySpans || []) {
        for (const s of ss.spans || []) {
          const start = toMs(s.startTimeUnixNano);
          const end = toMs(s.endTimeUnixNano);
          out.push({
            kind: 'span', line, name: s.name, spanKind: s.kind, start, end,
            durationMs: start !== undefined && end !== undefined ? end - start : undefined,
            attributes: otlpAttributes(s.attributes), resource,
            traceId: s.traceId, spanId: s.spanId, parentSpanId: s.parentSpanId || undefined,
            status: s.status,
            events: (s.events || []).map(e => ({ name: e.name, time: toMs(e.timeUnixNano), attributes: otlpAttributes(e.attributes) })),
          });
        }
      }
    }
    for (const rl of o.resourceLogs || []) {
      const resource = resourceAttributes(rl.resource);
      for (const sl of rl.scopeLogs || []) {
        for (const l of sl.logRecords || []) {
          const attributes = otlpAttributes(l.attributes);
          const body = otlpValue(l.body);
          out.push({
            kind: 'log', line, time: toMs(l.timeUnixNano || l.observedTimeUnixNano),
            name: logName(attributes, body, l.eventName), body, attributes, resource,
            traceId: l.traceId, spanId: l.spanId, severity: l.severityText || l.severityNumber,
          });
        }
      }
    }
    for (const rm of o.resourceMetrics || []) {
      const resource = resourceAttributes(rm.resource);
      for (const sm of rm.scopeMetrics || []) {
        for (const m of sm.metrics || []) {
          let type, data;
          if (m.histogram) { type = 'histogram'; data = m.histogram; }
          else if (m.exponentialHistogram) { type = 'exponentialHistogram'; data = m.exponentialHistogram; }
          else if (m.sum) { type = 'sum'; data = m.sum; }
          else if (m.gauge) { type = 'gauge'; data = m.gauge; }
          else continue;
          // OTLP enum: DELTA = 1, CUMULATIVE = 2
          const temporality = data.aggregationTemporality === 1 ? 'delta' : 'cumulative';
          for (const dp of data.dataPoints || []) {
            let value;
            if (type === 'histogram' || type === 'exponentialHistogram') {
              value = { count: Number(dp.count) || 0, sum: dp.sum !== undefined ? Number(dp.sum) : undefined, min: dp.min, max: dp.max };
            } else {
              value = dp.asDouble !== undefined ? Number(dp.asDouble) : Number(dp.asInt) || 0;
            }
            out.push({
              kind: 'metric', line, name: m.name, unit: m.unit || '', description: m.description || '',
              type, temporality, isMonotonic: data.isMonotonic, attributes: otlpAttributes(dp.attributes), resource,
              start: toMs(dp.startTimeUnixNano), end: toMs(dp.timeUnixNano), value,
            });
          }
        }
      }
    }
    return out;
  }

  /** Normalizes one parsed JSON object (one JSONL line) into zero or more records. */
  function normalizeObject(o, line) {
    if (!isObject(o)) return [{ kind: 'unknown', line, raw: o }];
    if (Object.keys(o).length === 0) return [{ kind: 'lostSpan', line }];
    if (o.resourceSpans || o.resourceLogs || o.resourceMetrics) return normalizeOtlp(o, line);
    if (Array.isArray(o.scopeMetrics)) return normalizeSdkResourceMetrics(o, line);
    if (o.type === 'metric' && typeof o.name === 'string' && Array.isArray(o.dataPoints)) return normalizeCliMetric(o, line);
    const looksLikeSpan = typeof o.name === 'string' && o.startTime !== undefined &&
      (o.spanId || o._spanContext || o.spanContext || o.kind !== undefined);
    if (looksLikeSpan) return [normalizeSdkSpan(o, line)];
    if ('_hrTime' in o || 'hrTime' in o || '_body' in o || 'body' in o || (isObject(o.attributes) && 'event.name' in o.attributes)) {
      return [normalizeSdkLog(o, line)];
    }
    return [{ kind: 'unknown', line, raw: o }];
  }

  /**
   * Shares identical strings and small objects between records. Large exports repeat the same resource,
   * metric attributes, model names and tool definitions on every line; JSON.parse allocates each copy anew.
   * Interned objects are shared, so records must be treated as read-only.
   */
  function createInterner(limit) {
    const max = limit || 1e6;
    const strings = new Map();
    const objects = new Map();
    const str = s => {
      if (typeof s !== 'string') return s;
      const hit = strings.get(s);
      if (hit !== undefined) return hit;
      if (strings.size < max) strings.set(s, s);
      return s;
    };
    const values = o => {
      if (isObject(o)) for (const k in o) if (typeof o[k] === 'string') o[k] = str(o[k]);
      return o;
    };
    const obj = o => {
      if (!isObject(o)) return o;
      values(o);
      const key = JSON.stringify(o);
      const hit = objects.get(key);
      if (hit) return hit;
      if (objects.size < max) objects.set(key, o);
      return o;
    };
    return function compact(r) {
      if (r.resource) r.resource = obj(r.resource);
      if (typeof r.name === 'string') r.name = str(r.name);
      if (r.kind === 'metric') {
        r.attributes = obj(r.attributes);
        r.unit = str(r.unit);
        r.description = str(r.description);
      } else if (r.kind === 'span' || r.kind === 'log') {
        values(r.attributes);
        if (r.kind === 'span') for (const e of r.events) if (isObject(e)) { e.name = str(e.name); values(e.attributes); }
      }
      return r;
    };
  }

  /**
   * Cumulative exports repeat every series' running total, and totals only use the latest point (see aggregateMetrics).
   * Later points of a series are folded into the record of its first point, so record order is unchanged. Folded records
   * keep non-enumerable `lines` (all observation line numbers) and `firstEnd` (earliest observation end), so counts and
   * activity dates match the unfolded points. Series use aggregateMetrics' canonical key; deltas and gauges (individual
   * readings, not running totals) and points without finite times are never folded. An unfolded point or a change
   * in instrument metadata ends the run for that key, preserving aggregateMetrics' tie-break order.
   */
  function createMetricFolder() {
    const series = new Map();
    const canonical = new WeakMap();
    const keyOf = o => {
      if (!isObject(o)) return stableKey(o);
      let key = canonical.get(o);
      if (key === undefined) canonical.set(o, key = stableKey(o));
      return key;
    };
    return function fold(r) {
      if (r.kind !== 'metric' || r.temporality === 'delta') return false;
      // Matches aggregateMetrics, which reads a missing start as 0.
      const key = r.name + '|' + keyOf(r.resource) + '|' + keyOf(r.attributes) + '|' + (r.start || 0);
      if (r.type === 'gauge' || !Number.isFinite(r.start) || r.start === 0 || !Number.isFinite(r.end) || !(r.end > 0)) {
        series.delete(key);
        return false;
      }
      const kept = series.get(key);
      if (!kept || kept.type !== r.type || kept.unit !== r.unit || kept.description !== r.description
          || kept.isMonotonic !== r.isMonotonic) {
        series.set(key, r);
        return false;
      }
      if (!kept.lines) {
        Object.defineProperties(kept, {
          lines: { value: [kept.line], writable: true },
          firstEnd: { value: kept.end, writable: true },
        });
      }
      kept.lines.push(r.line);
      if (r.end < kept.firstEnd) kept.firstEnd = r.end;
      if (r.end >= kept.end) Object.assign(kept, r); // Same tie-break as aggregateMetrics: the later point wins.
      return true;
    };
  }

  /** Number of exported points a (possibly folded) record represents. */
  const observationCount = r => (r.lines ? r.lines.length : 1);

  function createJsonlParser() {
    const records = [];
    const errors = [];
    const compact = createInterner();
    const fold = createMetricFolder();
    let lines = 0, line = 0;
    let fragments = [];
    let documentState = null;

    // Detect one multiline container without buffering the file or mistaking its nested objects for JSONL.
    function trackDocument(row) {
      for (const char of row) {
        if (documentState.quoted) {
          if (documentState.escaped) documentState.escaped = false;
          else if (char === '\\') documentState.escaped = true;
          else if (char === '"') documentState.quoted = false;
        } else if (documentState.depth === 0) {
          if (char.trim()) { documentState = null; return; }
        } else if (char === '"') documentState.quoted = true;
        else if (char === '{' || char === '[') documentState.depth++;
        else if (char === '}' || char === ']') documentState.depth--;
      }
    }

    function parseLine(text) {
      line++;
      const row = text.trim();
      if (!row) return;
      lines++;
      if (documentState) trackDocument(row);
      let obj;
      try {
        obj = JSON.parse(row);
      } catch (e) {
        errors.push({ line, message: e.message });
        if (lines === 1 && (row[0] === '{' || row[0] === '[')) {
          documentState = { depth: 1, quoted: false, escaped: false };
          trackDocument(row.slice(1));
        }
        return;
      }
      let normalized;
      try {
        normalized = normalizeObject(obj, line);
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        errors.push({ line, message: `Invalid OTel record: ${error.message}` });
        return;
      }
      for (const r of normalized) if (!fold(compact(r))) records.push(r);
    }

    return {
      write(text) {
        let start = 0, end;
        while ((end = text.indexOf('\n', start)) !== -1) {
          const part = text.slice(start, end);
          if (fragments.length) {
            fragments.push(part);
            parseLine(fragments.join(''));
            fragments = [];
          } else {
            parseLine(part);
          }
          start = end + 1;
        }
        if (start < text.length) fragments.push(text.slice(start));
      },
      finish() {
        if (fragments.length) parseLine(fragments.join(''));
        fragments = [];
        const multilineDocument = lines > 1 && documentState?.depth === 0;
        return { records, lines, errors, multilineDocument };
      },
      progress() { return { lines, records: records.length }; },
    };
  }

  /**
   * Parses JSONL text into normalized records.
   * @returns {{ records: object[], lines: number, errors: {line:number, message:string}[], multilineDocument: boolean }}
   */
  function parseJsonl(text) {
    const parser = createJsonlParser();
    parser.write(String(text));
    return parser.finish();
  }

  /**
   * Reads a byte ReadableStream without buffering the file's text. Only an unfinished line is retained
   * alongside normalized records. Periodic yields let the browser paint progress and handle cancellation.
   * @param {ReadableStream<Uint8Array>} stream
   * @param {{ signal?: AbortSignal, onProgress?: function }} [options]
   */
  async function parseJsonlStream(stream, options) {
    const { signal, onProgress } = options || {};
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const parser = createJsonlParser();
    let bytes = 0, lastYield = 0, finished = false;
    let cancellation;
    const abort = () => { cancellation = reader.cancel(); };
    if (signal) signal.addEventListener('abort', abort, { once: true });
    try {
      while (true) {
        if (signal) signal.throwIfAborted();
        const { value, done } = await reader.read();
        if (signal) signal.throwIfAborted();
        if (done) break;
        bytes += value.byteLength;
        parser.write(decoder.decode(value, { stream: true }));
        if (Date.now() - lastYield >= 50) {
          if (onProgress) onProgress({ bytes, ...parser.progress() });
          await new Promise(resolve => setTimeout(resolve, 0));
          lastYield = Date.now();
        }
      }
      parser.write(decoder.decode());
      const result = parser.finish();
      if (onProgress) onProgress({ bytes, lines: result.lines, records: result.records.length });
      finished = true;
      return result;
    } finally {
      if (signal) signal.removeEventListener('abort', abort);
      try {
        if (cancellation) await cancellation;
        else if (!finished) await reader.cancel();
      } finally {
        reader.releaseLock();
      }
    }
  }

  /**
   * Exports the loaded snapshot using supported SDK-style records, without re-reading a live OTel file.
   * Only fields retained by normalization are available; original envelopes and histogram buckets are not.
   */
  async function exportSessionJsonl(records, sessionId) {
    if (!sessionId || sessionId === NO_SESSION_ID) throw new Error('Select a specific session to download.');
    const sessionOf = sessionResolver(records);
    const hrTime = time => time === undefined ? null : [
      Math.floor(time / 1000), Math.round((time - Math.floor(time / 1000) * 1000) * 1e6),
    ];
    const parts = [];
    for (let i = 0; i < records.length; i++) {
      if (i % 2000 === 0) await new Promise(resolve => setTimeout(resolve, 0));
      const r = records[i];
      if (r.kind === 'unknown' || r.kind === 'lostSpan' || sessionOf(r) !== sessionId) continue;
      const resource = { attributes: r.resource };
      let object;
      if (r.kind === 'log') {
        object = {
          resource, attributes: r.attributes, hrTime: hrTime(r.time), eventName: r.name, body: r.body,
          spanContext: { traceId: r.traceId, spanId: r.spanId }, severityText: r.severity,
        };
      } else if (r.kind === 'span') {
        object = {
          resource, attributes: r.attributes, name: r.name, kind: r.spanKind,
          startTime: hrTime(r.start), endTime: hrTime(r.end), duration: r.durationMs,
          spanContext: { traceId: r.traceId, spanId: r.spanId }, parentSpanId: r.parentSpanId,
          status: r.status, events: r.events,
        };
      } else if (r.kind === 'metric') {
        const sdkType = Object.keys(SDK_DATA_POINT_TYPE).find(key => SDK_DATA_POINT_TYPE[key] === r.type);
        object = {
          resource, type: 'metric', name: r.name, unit: r.unit, description: r.description,
          dataPointType: sdkType === undefined ? r.type : Number(sdkType),
          aggregationTemporality: r.temporality === 'delta' ? 0 : 1, isMonotonic: r.isMonotonic,
          dataPoints: [{ attributes: r.attributes, startTime: hrTime(r.start), endTime: hrTime(r.end), value: r.value }],
        };
      }
      parts.push(JSON.stringify(object) + '\n');
    }
    if (!parts.length) throw new Error('No telemetry could be attributed to the selected session.');
    return parts;
  }

  // ---------------------------------------------------------------------------
  // Metric aggregation
  // ---------------------------------------------------------------------------

  /**
   * Cumulative metrics are re-exported as running totals on every export interval, so we keep only the
   * latest point per series (resource + metric + attributes + startTime) and sum delta points. Series
   * that share metric name + service (serviceKey) + attributes are then merged across resources (VS Code windows / restarts).
   * @returns {Map<string, {name, unit, description, type, service, attributes, value}>}
   */
  /** Service identity for per-service source selection: `service.name`, plus `service.namespace` when set, so the
   * terminal CLI and VS Code's agent host (both `github-copilot`) stay separate. */
  function serviceKey(res) {
    const name = res && res['service.name'];
    const ns = res && res['service.namespace'];
    return name && ns ? name + '/' + ns : name;
  }

  function aggregateMetrics(metricRecords) {
    const latest = new Map();
    const deltas = [];
    for (const m of metricRecords) {
      if (m.temporality === 'delta') { deltas.push(m); continue; }
      const key = m.name + '|' + stableKey(m.resource) + '|' + stableKey(m.attributes) + '|' + (m.start || 0);
      const prev = latest.get(key);
      if (!prev || (m.end || 0) >= (prev.end || 0)) latest.set(key, m);
    }
    const merged = new Map();
    for (const m of [...latest.values(), ...deltas]) {
      const service = serviceKey(m.resource);
      const key = m.name + '|' + (service || '') + '|' + stableKey(m.attributes);
      let agg = merged.get(key);
      if (!agg) {
        agg = { name: m.name, unit: m.unit, description: m.description, type: m.type, service, attributes: m.attributes, value: undefined };
        merged.set(key, agg);
      }
      agg.value = mergeValue(agg.value, m.value, m.type);
    }
    return merged;
  }

  function mergeValue(a, b, type) {
    if (a === undefined) return isObject(b) ? Object.assign({}, b) : b;
    if (type === 'gauge') return b;
    if (isObject(a) && isObject(b)) {
      return {
        count: (a.count || 0) + (b.count || 0),
        sum: (a.sum || 0) + (b.sum || 0),
        min: a.min === undefined ? b.min : b.min === undefined ? a.min : Math.min(a.min, b.min),
        max: a.max === undefined ? b.max : b.max === undefined ? a.max : Math.max(a.max, b.max),
      };
    }
    return (Number(a) || 0) + (Number(b) || 0);
  }

  // ---------------------------------------------------------------------------
  // Analysis
  // ---------------------------------------------------------------------------

  const OP = 'gen_ai.operation.name';
  const MODEL_REQ = 'gen_ai.request.model';
  const MODEL_RES = 'gen_ai.response.model';
  // VS Code Next Edit Suggestions (XtabProvider) models, e.g. copilot-nes-pandia-25. Inference events carry no agent
  // name, so the model name is the only signal available on every record.
  const isNesModel = model => /^copilot-nes-/i.test(String(model || ''));
  // Keep the NES request ID even if the response reports a different model.
  const llmModel = a => isNesModel(a[MODEL_REQ]) ? a[MODEL_REQ] : a[MODEL_RES] || a[MODEL_REQ];
  const IN_TOK = 'gen_ai.usage.input_tokens';
  const OUT_TOK = 'gen_ai.usage.output_tokens';
  const CACHE_READ = 'gen_ai.usage.cache_read.input_tokens';
  const INFERENCE_INPUT = 'gen_ai.client.inference.usage.input_tokens';
  const INFERENCE_OUTPUT = 'gen_ai.client.inference.usage.output_tokens';
  const TOOL = 'gen_ai.tool.name';

  function inc(map, key, by) {
    map[key] = (map[key] || 0) + (by === undefined ? 1 : by);
  }

  function num(v) {
    const n = Number(v);
    return isFinite(n) ? n : 0;
  }

  function truthy(v) {
    return v === true || v === 'true' || v === 1;
  }

  function sampleValue(v) {
    if (v === null || v === undefined) return String(v);
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    return s.length > 80 ? s.slice(0, 77) + '…' : s;
  }

  function catalogAdd(catalog, name, attributes, extra, count = 1) {
    let entry = catalog.get(name);
    if (!entry) {
      entry = Object.assign({ name, count: 0, attributes: new Map() }, extra || {});
      catalog.set(name, entry);
    }
    entry.count += count;
    for (const [k, v] of Object.entries(attributes || {})) {
      let a = entry.attributes.get(k);
      if (!a) { a = { key: k, type: Array.isArray(v) ? 'array' : typeof v, samples: new Set() }; entry.attributes.set(k, a); }
      if (a.samples.size < 4) a.samples.add(sampleValue(v));
    }
    return entry;
  }

  function finalizeCatalog(catalog) {
    return [...catalog.values()]
      .map(e => Object.assign({}, e, {
        attributes: [...e.attributes.values()].map(a => ({ key: a.key, type: a.type, samples: [...a.samples] })),
      }))
      .sort((a, b) => b.count - a.count);
  }

  const WEEK_MS = 7 * 86400e3;

  function pickBucketMs(minT, maxT) {
    const span = Math.max(1, maxT - minT);
    const options = [60e3, 5 * 60e3, 15 * 60e3, 3600e3, 6 * 3600e3, 86400e3, WEEK_MS];
    for (const o of options) if (span / o <= 60) return o;
    return options[options.length - 1];
  }

  function timelineBucketIndex(boundaries, time) {
    if (!Number.isFinite(time)) return -1;
    return Math.max(-1, boundaries.findIndex(end => time < end) - 1);
  }

  const NO_SESSION_ID = '(no session.id)';
  /** byLanguage bucket for Copilot CLI line counters, which carry no language attribute. */
  const CLI_LANGUAGE = '(not reported: Copilot CLI)';

  // ---------------------------------------------------------------------------
  // Copilot Fusion evidence
  // ---------------------------------------------------------------------------
  //
  // OTel has no explicit Fusion flag. For the Copilot CLI / app harness (`service.name=github-copilot`), a zero-duration
  // `chat auto` span without usage or response model was validated against labelled sessions as a high-precision
  // signature. Other harnesses (e.g. VS Code `copilot-chat`) never emit it, so their sessions stay unclassified.
  // Retired `hydrafusion*` model names are recognized only for historical exports.

  const FUSION_SIGNATURE_HARNESSES = new Set(['github-copilot']);
  const LEGACY_FUSION_MODELS = new Map([['hydrafusion', 'HydraFusion'], ['hydrafusion-max', 'HydraFusion Max']]);
  const FUSION_TAG = 'Fusion';
  const legacyTag = variant => `${variant} (legacy)`;

  const hasValue = v => v !== undefined && v !== null && v !== '';
  const isInvoke = s => s.attributes[OP] === 'invoke_agent' || /^invoke_agent\b/.test(s.name || '');

  /** True for a CLI/app Auto selection span: request model `auto`, recorded zero duration, no usage or response model. */
  function isAutoPlaceholder(r) {
    const a = r.attributes;
    if (r.kind !== 'span' || a?.[MODEL_REQ] !== 'auto' || r.durationMs !== 0 ||
      !FUSION_SIGNATURE_HARNESSES.has(r.resource?.['service.name'])) return false;
    if (a[OP] !== 'chat' && !/^chat\b/.test(r.name || '')) return false;
    return !hasValue(a[MODEL_RES]) && !Object.keys(a).some(k => k.startsWith('gen_ai.usage.') && hasValue(a[k]));
  }

  /** Fusion evidence carried by one record: `{ signature: true }`, `{ legacy: ['HydraFusion'] }` or undefined. */
  function fusionEvidence(r) {
    if ((r.kind !== 'span' && r.kind !== 'log') || !r.attributes) return undefined;
    if (isAutoPlaceholder(r)) return { signature: true };
    const request = LEGACY_FUSION_MODELS.get(r.attributes[MODEL_REQ]);
    const response = LEGACY_FUSION_MODELS.get(r.attributes[MODEL_RES]);
    if (request || response) return { legacy: [...new Set([request, response].filter(Boolean))] };
  }

  /**
   * Returns record -> session key. VS Code windows are keyed by resource `session.id`. Copilot CLI / agent host
   * records have no resource session.id; their spans are keyed by `gen_ai.conversation.id` (the CLI session id),
   * inherited through `traceId` by child spans that lack it. Metrics are aggregated across sessions and stay
   * under NO_SESSION_ID.
   */
  function sessionResolver(records) {
    const byTrace = new Map();
    for (const r of records) {
      const c = (r.kind === 'span' || r.kind === 'log') && r.traceId && r.attributes && r.attributes['gen_ai.conversation.id'];
      if (c && !(r.resource && r.resource['session.id']) && !byTrace.has(r.traceId)) byTrace.set(r.traceId, c);
    }
    return r => {
      if (r.resource && r.resource['session.id']) return r.resource['session.id'];
      if (r.kind === 'span' || r.kind === 'log') {
        const c = (r.attributes && r.attributes['gen_ai.conversation.id']) || (r.traceId && byTrace.get(r.traceId));
        if (c) return c;
      }
      return NO_SESSION_ID;
    };
  }

  /** "https://github.com/owner/repo.git" / "git@host:owner/repo" -> "owner/repo". */
  function repoNameFromUrl(url) {
    if (typeof url !== 'string' || !url) return undefined;
    const m = url.replace(/\.git$/i, '').replace(/\/+$/, '').match(/([^/:]+)[/:]([^/:]+)$/);
    return m ? m[1] + '/' + m[2] : url;
  }

  function topKey(counts) {
    let best, n = -1;
    for (const k of Object.keys(counts)) if (counts[k] > n) { best = k; n = counts[k]; }
    return best;
  }

  const CLIENTS = { vscode: 'VS Code (Copilot Chat)', agentHost: 'VS Code (Agent Host)', app: 'GitHub Copilot App', cli: 'GitHub Copilot CLI' };
  const CLI_OR_APP = '\0cli-or-app';
  // Only Copilot SDK hosts (the GitHub Copilot App, VS Code's Agent Host) emit these; the terminal CLI does not.
  const SDK_HOST_SPANS = new Set(['session.provisioning', 'session.timing.host_callback', 'session.timing.canvas_registration']);
  // `external_tool <name>` spans run tools the SDK host registered; the terminal CLI has none. Unlike SDK_HOST_SPANS,
  // they also appear in processes that resume an app session.
  const isSdkHostSpan = r => r.kind === 'span' && typeof r.name === 'string' && (SDK_HOST_SPANS.has(r.name) || /^external_tool\b/.test(r.name));

  /** Client from resource attributes; a custom `service.namespace` (OTEL_RESOURCE_ATTRIBUTES) is shown as-is. */
  function baseClient(res) {
    const svc = res['service.name'];
    if (!svc) return undefined;
    const ns = res['service.namespace'];
    if (ns === 'vscode.agent-host') return CLIENTS.agentHost;
    if (ns) return ns;
    if (svc === 'copilot-chat') return CLIENTS.vscode;
    if (svc === 'github-copilot') return CLI_OR_APP;
    return svc;
  }

  function appServiceInstances(records) {
    const instances = new Set();
    for (const r of records) {
      if (!isSdkHostSpan(r) || baseClient(r.resource || {}) !== CLI_OR_APP) continue;
      const instanceId = r.resource['service.instance.id'];
      if (typeof instanceId === 'string' && instanceId) instances.add(instanceId);
    }
    return instances;
  }

  // VS Code's extension host shares the Copilot Chat exporter with other extensions (e.g. C# Dev Kit `csdevkit.*`).
  const COPILOT_NAME = /^(gen_ai\.|copilot_chat\.|github\.copilot|copilot\.|vscode\.chat\.)/;
  const isCopilotRecord = r => (typeof r.name === 'string' && COPILOT_NAME.test(r.name)) ||
    Object.keys(r.attributes || {}).some(k => COPILOT_NAME.test(k));

  const DEFAULT_BRANCH = /^(main|master|trunk|develop)$/;
  // Copilot CLI reports app tool names as sha256(name); this is sha256('rename_branch').
  const RENAME_BRANCH_TOOL = new Set(['rename_branch', '91a7f4196598fe2bc70c8910b88b9f7133a421fc7a0ebdb77d15cb9c867c4f84']);
  // GitHub Copilot App worktree branches start as `<prefix>-<word>-<word>` (e.g. `octo-bookish-goggles`) and keep the
  // prefix when the app renames them.
  const isGeneratedRename = (from, to) => {
    const m = /^([a-z0-9]+)-[a-z]+-[a-z]+$/.exec(from);
    return !!m && to.startsWith(m[1] + '-');
  };

  /**
   * Lists distinct sessions: one per VS Code window (resource `session.id`) and one per Copilot CLI / agent host
   * session (`gen_ai.conversation.id`, see sessionResolver).
   * OTel has no session title attribute. `label` comes from OTel metadata only, never from captured prompt/response
   * content, and is, in order: the repo @ latest branch (`github.copilot.git.repository` /
   * `github.copilot.git.branch` on CLI spans, `copilot_chat.repo.remote_url` / `copilot_chat.repo.head_branch_name`
   * on VS Code events), plus the most-edited file (`copilot_chat.file.relative_path`); else the (shortened) session id
   * with the most-used skill (`gen_ai.skill.name`).
   * A branch renamed during one session (by the `rename_branch` tool, or the app renaming a generated worktree branch)
   * relabels other sessions last seen on the old name.
   * `tags` is `['Fusion', ...legacy variants]` when the session matches the OTel Fusion signature (see fusionEvidence) or
   * uses a retired HydraFusion model name; `fusion` holds the underlying evidence counts.
   * `first` is the earliest telemetry timestamp; `firstActivity` excludes startup/lifecycle spans except `session.first_turn`.
   * When supplied, `activityWindow` tracks the first Copilot span or log activity in `[from, until)`, including per client.
   * `empty` is true for CLI sessions with only lifecycle spans and no events, e.g. idle background processes, and for
   * VS Code windows with no Copilot telemetry, e.g. only C# Dev Kit spans/metrics sharing the exporter.
   * `client` is the Copilot client that produced the session (see baseClient), joined with ` + ` when the session spans
   * several clients (e.g. started in VS Code's agent host, resumed in the terminal CLI); `clientDetails` lists them
   * separately, oldest first, with their service, version(s), time range, first activity and record count. A `github-copilot` session
   * part without a namespace is the GitHub Copilot App when an un-namespaced `github-copilot` process of the session
   * emitted SDK-host spans (SDK_HOST_SPANS or `external_tool` spans, see isSdkHostSpan), or when its
   * `service.instance.id` matches an app process in another conversation; otherwise it is the terminal Copilot CLI.
   */
  function listSessions(records, appInstances = appServiceInstances(records), activityWindow) {
    const sessionOf = sessionResolver(records);
    const sessions = new Map();
    for (const r of records) {
      if (!r.resource) continue;
      const id = sessionOf(r);
      let s = sessions.get(id);
      if (!s) {
        s = { id, cli: id !== NO_SESSION_ID && !r.resource['session.id'], serviceName: r.resource['service.name'], serviceVersion: r.resource['service.version'], first: undefined, firstActivity: undefined, last: undefined, records: 0, active: false, repos: {}, branches: {}, files: {}, skills: {}, tags: [], fusion: { signature: 0, legacy: [] }, clients: new Map(), sdkHost: false };
        sessions.set(id, s);
      }
      const observations = observationCount(r);
      s.records += observations;
      const client = baseClient(r.resource || {});
      if (!s.serviceName) s.serviceName = r.resource['service.name'];
      if (!s.serviceVersion) s.serviceVersion = r.resource['service.version'];
      // The agent host emits SDK-host spans too; only un-namespaced processes mark the app.
      const instanceId = r.resource['service.instance.id'];
      if (client === CLI_OR_APP &&
        (isSdkHostSpan(r) || (typeof instanceId === 'string' && appInstances.has(instanceId)))) s.sdkHost = true;
      const lifecycle = r.kind === 'span' && typeof r.name === 'string' &&
        ((r.name.startsWith('session.') && r.name !== 'session.first_turn') || r.name === 'vscode.agent_host.session');
      if (!lifecycle) s.active = true;
      const copilotRecord = r.name === 'session.first_turn' || isCopilotRecord(r);
      if (copilotRecord) s.copilot = true;
      const t = r.time ?? r.start ?? r.end;
      const end = r.time ?? r.end ?? r.start;
      // A cumulative metric's start is its collection epoch, not the time of this observation.
      const activity = r.kind === 'metric' ? r.firstEnd ?? end : t;
      const hasActivityTime = !lifecycle && id !== NO_SESSION_ID && Number.isFinite(activity);
      // Repeated metric snapshots do not establish that work occurred in the window.
      const inWindow = activityWindow && hasActivityTime && (r.kind === 'log' || r.kind === 'span') &&
        activity < activityWindow.until && (activity >= activityWindow.from || (r.kind === 'span' && end > activityWindow.from)) &&
        (s.cli || copilotRecord);
      const windowActivity = inWindow ? Math.max(activity, activityWindow.from) : undefined;
      if (inWindow) s.firstActivityInWindow = Math.min(s.firstActivityInWindow ?? Infinity, windowActivity);
      if (client) {
        let c = s.clients.get(client);
        if (!c) s.clients.set(client, c = { serviceNames: new Set(), versions: new Set(), first: undefined, firstActivity: undefined, last: undefined, records: 0 });
        c.records += observations;
        if (r.resource['service.name']) c.serviceNames.add(r.resource['service.name']);
        if (r.resource['service.version']) c.versions.add(r.resource['service.version']);
        if (Number.isFinite(t)) c.first = c.first === undefined ? t : Math.min(c.first, t);
        if (hasActivityTime) c.firstActivity = Math.min(c.firstActivity ?? Infinity, activity);
        if (inWindow) c.firstActivityInWindow = Math.min(c.firstActivityInWindow ?? Infinity, windowActivity);
        if (Number.isFinite(end)) c.last = c.last === undefined ? end : Math.max(c.last, end);
      }
      if (Number.isFinite(t)) s.first = s.first === undefined ? t : Math.min(s.first, t);
      if (Number.isFinite(end)) s.last = s.last === undefined ? end : Math.max(s.last, end);
      if (hasActivityTime) s.firstActivity = Math.min(s.firstActivity ?? Infinity, activity);
      const a = r.attributes;
      if ((r.kind === 'log' || r.kind === 'span') && a) {
        const ev = id === NO_SESSION_ID ? undefined : fusionEvidence(r);
        if (ev?.signature) s.fusion.signature++;
        if (ev?.legacy) for (const variant of ev.legacy) if (!s.fusion.legacy.includes(variant)) s.fusion.legacy.push(variant);
        const repo = repoNameFromUrl(a['copilot_chat.repo.remote_url'] || a['github.copilot.git.repository']);
        if (repo) {
          s.repos[repo] = (s.repos[repo] || 0) + 1;
          const branch = a['copilot_chat.repo.head_branch_name'] || a['github.copilot.git.branch'];
          // Latest sighting per branch: a renamed branch replaces the generated one.
          if (branch) { const k = repo + '\n' + branch; s.branches[k] = Math.max(s.branches[k] ?? -Infinity, t ?? -Infinity); }
        }
        const file = a['copilot_chat.file.relative_path'];
        if (typeof file === 'string' && file) s.files[file] = (s.files[file] || 0) + 1;
        if (RENAME_BRANCH_TOOL.has(a['gen_ai.tool.name'])) s.renamedBranch = true;
        const skill = a['gen_ai.skill.name'];
        if (typeof skill === 'string' && skill) s.skills[skill] = (s.skills[skill] || 0) + 1;
      }
    }
    const list = [...sessions.values()].sort((a, b) => (b.last ?? -Infinity) - (a.last ?? -Infinity));
    // Old -> new branch name, only when dated sightings show the old branch directly before the new one and either the
    // session called the `rename_branch` tool (name only, never its arguments) or the old name is a generated worktree
    // branch the app renamed. Ordinary branch switches are not renames.
    const renamed = {};
    for (const s of list) {
      const seen = Object.entries(s.branches).filter(([, t]) => Number.isFinite(t)).sort((x, y) => x[1] - y[1]).map(([k]) => k);
      if (seen.length < 2) continue;
      const [repo, from] = seen[seen.length - 2].split('\n');
      const [laterRepo, to] = seen[seen.length - 1].split('\n');
      if (laterRepo === repo && !DEFAULT_BRANCH.test(from) && !DEFAULT_BRANCH.test(to) &&
        (s.renamedBranch || isGeneratedRename(from, to))) renamed[seen[seen.length - 2]] = to;
    }
    for (const s of list) {
      s.fusion.legacy.sort();
      s.empty = s.id !== NO_SESSION_ID && (s.cli ? !s.active : !s.copilot);
      delete s.active;
      delete s.copilot;
      const byClient = new Map();
      for (const [base, c] of s.clients) {
        const label = base === CLI_OR_APP ? (s.sdkHost ? CLIENTS.app : CLIENTS.cli) : base;
        const prev = byClient.get(label);
        if (!prev) { byClient.set(label, c); continue; }
        prev.records += c.records;
        for (const v of c.serviceNames) prev.serviceNames.add(v);
        for (const v of c.versions) prev.versions.add(v);
        if (c.first !== undefined) prev.first = prev.first === undefined ? c.first : Math.min(prev.first, c.first);
        if (c.firstActivity !== undefined) prev.firstActivity = Math.min(prev.firstActivity ?? Infinity, c.firstActivity);
        if (c.firstActivityInWindow !== undefined) prev.firstActivityInWindow = Math.min(prev.firstActivityInWindow ?? Infinity, c.firstActivityInWindow);
        if (c.last !== undefined) prev.last = prev.last === undefined ? c.last : Math.max(prev.last, c.last);
      }
      s.clientDetails = [...byClient].map(([client, c]) => ({
        client, serviceName: [...c.serviceNames].join(', ') || undefined, serviceVersion: [...c.versions].join(', ') || undefined,
        first: c.first, firstActivity: c.firstActivity, firstActivityInWindow: c.firstActivityInWindow,
        last: c.last, records: c.records,
      })).sort((x, y) => (x.first ?? Infinity) - (y.first ?? Infinity));
      s.client = s.clientDetails.map(c => c.client).join(' + ') || undefined;
      delete s.clients;
      delete s.sdkHost;
      delete s.renamedBranch;
      s.fusion.detected = s.fusion.signature > 0 || s.fusion.legacy.length > 0;
      s.tags = s.fusion.detected ? [FUSION_TAG, ...s.fusion.legacy.map(legacyTag)] : [];
      const repos = Object.keys(s.repos).sort((x, y) => s.repos[y] - s.repos[x]);
      s.repo = repos[0];
      const branchKey = s.repo && Object.keys(s.branches).filter(k => k.startsWith(s.repo + '\n'))
        .sort((x, y) => s.branches[y] - s.branches[x])[0];
      s.branch = branchKey ? renamed[branchKey] || branchKey.split('\n')[1] : undefined;
      s.repos = repos;
      delete s.branches;
      const files = Object.keys(s.files).sort((x, y) => s.files[y] - s.files[x]);
      delete s.files;
      const skills = Object.keys(s.skills).sort((x, y) => s.skills[y] - s.skills[x]);
      delete s.skills;
      if (s.id === NO_SESSION_ID) {
        s.label = 'Unassigned telemetry (across sessions)';
      } else if (s.repo) {
        s.label = s.repo + (s.branch ? ' @ ' + s.branch : '') + (repos.length > 1 ? ` (+${repos.length - 1})` : '') +
          (files.length ? ' · ' + files[0].split('/').pop() + (files.length > 1 ? ` (+${files.length - 1})` : '') : '');
      } else if (files.length) {
        s.label = files[0].split('/').pop() + (files.length > 1 ? ` (+${files.length - 1} files)` : '');
      } else {
        s.label = (s.id.length > 16 ? `${s.id.slice(0, 8)}…${s.id.slice(-4)}` : s.id) +
          (skills.length ? ` · skill ${skills[0]}` + (skills.length > 1 ? ` (+${skills.length - 1})` : '') : '');
      }
    }
    return list;
  }

  function sourceLabel(events, spans, fallback = 'metrics') {
    return events && spans ? 'events + spans' : events ? 'events' : spans ? 'spans' : fallback;
  }

  function histTotals(list) {
    return list.reduce((acc, a) => ({
      count: acc.count + num(a.value && a.value.count),
      sum: acc.sum + num(a.value && a.value.sum),
      max: Math.max(acc.max, num(a.value && a.value.max)),
    }), { count: 0, sum: 0, max: 0 });
  }

  // ---------------------------------------------------------------------------
  // Hashed names (Copilot reports MCP server, MCP tool and host tool names as sha256(name))
  // ---------------------------------------------------------------------------

  const HASH_RE = /^[0-9a-f]{64}$/;
  const HASHED_TOOL_RE = /^([0-9a-f]{64})\/([0-9a-f]{64})$/;
  const OPAQUE_VSCODE_AGENT_RE = /^vscode-agent-[0-9a-f]{32,}$/;
  // Well-known server and tool names tried when resolving hashes (extend via options.knownNames).
  const KNOWN_NAMES = [
    'github-mcp-server', 'github', 'GitHub', 'playwright', 'context7', 'io.github.upstash/context7', 'Azure MCP', 'azure',
    'microsoft-docs', 'microsoft.docs.mcp', 'fetch', 'filesystem', 'memory', 'sequential-thinking', 'git', 'time',
    'web_search', 'get_me', 'get_file_contents', 'search_code', 'search_repositories', 'search_users', 'search_orgs',
    'search_issues', 'search_pull_requests', 'list_issues', 'issue_read', 'issue_write', 'add_issue_comment', 'sub_issue_write',
    'list_pull_requests', 'pull_request_read', 'create_pull_request', 'update_pull_request', 'merge_pull_request',
    'pull_request_review_write', 'request_copilot_review', 'list_commits', 'get_commit', 'list_branches', 'create_branch',
    'list_tags', 'get_tag', 'list_releases', 'get_latest_release', 'get_release_by_tag', 'create_or_update_file', 'push_files',
    'delete_file', 'fork_repository', 'create_repository', 'get_repository_tree', 'list_workflows', 'actions_list', 'actions_get',
    'actions_run_trigger', 'get_job_logs', 'list_notifications', 'list_discussions', 'get_discussion', 'get_label', 'list_issue_types',
    'list_code_scanning_alerts', 'get_code_scanning_alert', 'list_secret_scanning_alerts', 'list_dependabot_alerts',
    'list_gists', 'get_gist', 'get_copilot_space', 'list_copilot_spaces', 'assign_copilot_to_issue', 'get_teams', 'get_team_members',
    'list_starred_repositories', 'projects_list', 'projects_get', 'search_commits',
    // MCP servers contributed by Copilot CLI plugins / VS Code extensions
    'computer-use', 'browser-use', 'pylance mcp server', 'NuGet', 'Copilot Azure Resources Extension Tools',
    // Microsoft Learn MCP server and Azure MCP tools
    'microsoft-learn', 'microsoft_docs_search', 'microsoft_docs_fetch', 'microsoft_code_sample_search', 'documentation',
    // host-provided ("external") tools of Copilot apps
    'ask_user', 'task_complete', 'open_canvas', 'invoke_canvas_action', 'list_canvas_capabilities', 'create_session',
    'send_session_message', 'rename_session', 'rename_branch', 'create_pull_request', 'create_issue', 'render_widget',
    'discover_widgets', 'list_projects', 'list_sessions_and_chats', 'get_sessions_status', 'get_session', 'navigate_to',
    'fork_session', 'archive_session', 'query_library', 'add_to_library',
    'list_repositories', 'get_changes_overview', 'get_main_session_transcript', 'reply_and_resolve_review_thread',
    'publish_chat_update',
    // VS Code browser tools
    'navigatePage', 'openBrowserPage', 'runPlaywrightCode', 'screenshotPage',
  ];

  function parseList(v) {
    if (Array.isArray(v)) return v.map(String);
    if (typeof v !== 'string' || !v) return [];
    try { const p = JSON.parse(v); return Array.isArray(p) ? p.map(String) : [String(p)]; } catch (_) { return [v]; }
  }

  /**
   * Returns `resolve(hash) -> name | undefined`. Candidates: well-known names, caller-provided `extraNames`
   * and plain tool names found in the data (`gen_ai.tool.definitions`, `gen_ai.tool.name`). Built lazily.
   */
  function createNameResolver(records, extraNames) {
    let map;
    const build = () => {
      map = new Map();
      const candidates = new Set(KNOWN_NAMES);
      for (const n of extraNames || []) if (typeof n === 'string' && n) candidates.add(n);
      const defs = new Set();
      for (const r of records) {
        const a = r.attributes;
        if (!a) continue;
        if (typeof a[TOOL] === 'string' && !HASH_RE.test(a[TOOL]) && !HASHED_TOOL_RE.test(a[TOOL])) candidates.add(a[TOOL]);
        if (typeof a['gen_ai.tool.definitions'] === 'string') defs.add(a['gen_ai.tool.definitions']);
      }
      for (const d of defs) {
        let list;
        try { list = JSON.parse(d); } catch (_) { continue; }
        if (!Array.isArray(list)) continue;
        for (const t of list) {
          const n = t && (t.name || (t.function && t.function.name));
          if (typeof n !== 'string') continue;
          candidates.add(n);
          // Copilot CLI exposes MCP tools as "<server>-<tool>" and VS Code as "mcp_<server>_<tool>"; either name may
          // contain the separator, so try every split.
          const vscodeMcp = n.startsWith('mcp_');
          const qualifiedName = vscodeMcp ? n.slice(4) : n;
          const sep = vscodeMcp ? '_' : '-';
          for (let i = qualifiedName.indexOf(sep, 1); i >= 0 && i < qualifiedName.length - 1; i = qualifiedName.indexOf(sep, i + 1)) {
            candidates.add(qualifiedName.slice(0, i));
            candidates.add(qualifiedName.slice(i + 1));
          }
        }
      }
      for (const c of candidates) map.set(sha256Hex(c), c);
    };
    return h => {
      if (typeof h !== 'string' || !HASH_RE.test(h)) return undefined;
      if (!map) build();
      return map.get(h);
    };
  }

  const shortHash = h => h.slice(0, 8) + '…';

  /** Display name for a possibly hashed tool name ("<serverHash>/<toolHash>" or "<hash>"). */
  function toolDisplayName(name, resolve) {
    if (typeof name !== 'string') return 'unknown';
    const m = name.match(HASHED_TOOL_RE);
    if (m) return (resolve(m[1]) || shortHash(m[1])) + '/' + (resolve(m[2]) || shortHash(m[2]));
    if (HASH_RE.test(name)) return resolve(name) || shortHash(name);
    return name;
  }

  /**
   * VS Code agent host spans name custom agents by opaque `vscode-agent-<hex>` IDs, but their `invoke_agent` span's
   * `gen_ai.agent.description` starts with `<name>: `. Map the ID to that name only when a capability snapshot lists
   * the same custom agent name.
   */
  function createAgentNameResolver(records) {
    const listed = new Set();
    const candidates = new Map();
    for (const s of records) {
      if (s.kind !== 'span' || !isInvoke(s)) continue;
      const a = s.attributes;
      for (const n of parseList(a['github.copilot.context.custom_agent_names'])) listed.add(n);
      const id = a['gen_ai.agent.name'];
      const m = typeof a['gen_ai.agent.description'] === 'string' && a['gen_ai.agent.description'].match(/^([^:\n]+):\s/);
      if (typeof id === 'string' && OPAQUE_VSCODE_AGENT_RE.test(id) && m) candidates.set(id, m[1].trim());
    }
    const aliases = new Map([...candidates].filter(([, name]) => listed.has(name)));
    return name => aliases.get(name) || name;
  }

  /** Agents, skills, custom agents, MCP servers, permissions and startup timings (mostly from Copilot CLI spans). */
  function analyzeCapabilities(spans, logs, toolItems, aggregated, resolve, agentName) {
    const spanById = new Map();
    for (const s of spans) if (s.spanId) spanById.set(s.spanId, s);
    const conversationOf = s => s.attributes['gen_ai.conversation.id'] || s.traceId || s.spanId;
    const statEntry = () => ({ count: 0, totalMs: 0, maxMs: 0, failures: 0 });
    const addStat = (e, s) => {
      e.count++;
      e.totalMs += num(s.durationMs); e.maxMs = Math.max(e.maxMs, num(s.durationMs));
      if (s.attributes['error.type'] || (s.status && s.status.code === 2)) e.failures++;
    };
    const finishStat = e => Object.assign(e, { avgMs: e.count ? e.totalMs / e.count : undefined });

    // Availability snapshots (what was loaded when the agent was invoked), counted per conversation
    const contextConversations = new Set();
    const avail = { skills: new Map(), customAgents: new Map(), mcp: new Map() };
    const lastLoaded = { skills: new Map(), customAgents: new Map(), mcp: new Map() };
    const addAvail = (map, name, conv) => { if (!map.has(name)) map.set(name, new Set()); map.get(name).add(conv); };
    const noteLatest = (map, name, t) => {
      if (Number.isFinite(t)) map.set(name, Math.max(map.get(name) ?? -Infinity, t));
    };

    const agents = {};
    for (const s of spans) {
      if (!isInvoke(s)) continue;
      const a = s.attributes;
      const conv = conversationOf(s);
      const ctx = ['github.copilot.context.skills', 'github.copilot.context.custom_agent_names', 'github.copilot.context.mcp_server_names'];
      if (ctx.some(k => k in a)) {
        contextConversations.add(conv);
        for (const n of parseList(a['github.copilot.context.skills'])) {
          addAvail(avail.skills, n, conv); noteLatest(lastLoaded.skills, n, s.start);
        }
        for (const id of parseList(a['github.copilot.context.custom_agent_names'])) {
          const n = agentName(id);
          addAvail(avail.customAgents, n, conv); noteLatest(lastLoaded.customAgents, n, s.start);
        }
        for (const n of parseList(a['github.copilot.context.mcp_server_names'])) {
          addAvail(avail.mcp, n, conv); noteLatest(lastLoaded.mcp, n, s.start);
        }
      }
      const svc = s.resource && s.resource['service.name'];
      const name = agentName(a['gen_ai.agent.name'] || ((s.name || '').match(/^invoke_agent (.+)$/) || [])[1] ||
        (svc === 'github-copilot' ? (s.resource['service.namespace'] === 'vscode.agent-host' ? 'Copilot CLI (VS Code agent host)' : 'Copilot CLI') : svc || 'agent'));
      const parent = s.parentSpanId && spanById.get(s.parentSpanId);
      const subagent = !!parent && isInvoke(parent);
      const e = agents[name] || (agents[name] = Object.assign(statEntry(), { name, subagent: false, kinds: {}, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, turns: 0, nanoAiu: undefined, invocationsWithCredits: 0 }));
      addStat(e, s);
      if (Number.isFinite(s.start)) e.lastUsed = Math.max(e.lastUsed ?? -Infinity, s.start);
      if (subagent) e.subagent = true;
      if (a['github.copilot.agent.type']) inc(e.kinds, a['github.copilot.agent.type']);
      e.inputTokens += num(a[IN_TOK]);
      e.outputTokens += num(a[OUT_TOK]);
      e.cacheReadTokens += num(a['gen_ai.usage.cache_read.input_tokens']);
      e.turns += num(a['github.copilot.turn_count']);
      const nanoAiu = optNum(a['github.copilot.nano_aiu']);
      if (nanoAiu !== undefined) {
        e.nanoAiu = addOpt(e.nanoAiu, nanoAiu);
        e.invocationsWithCredits++;
      }
    }
    const customNames = new Set(avail.customAgents.keys());
    const agentList = Object.values(agents).map(e => Object.assign(finishStat(e), {
      kind: topKey(e.kinds), custom: customNames.has(e.name),
      lastLoaded: lastLoaded.customAgents.get(e.name),
    })).sort((x, y) => y.count - x.count);

    // LLM calls attributed to (internal) agent names, e.g. panel/editAgent, title, XtabProvider. Only chat spans carry
    // the name (inference events do not), so every chat span counts here.
    const llmCallsByAgent = {};
    for (const s of spans) if (s.attributes[OP] === 'chat' && s.attributes['gen_ai.agent.name']) inc(llmCallsByAgent, agentName(s.attributes['gen_ai.agent.name']));

    // Skills
    const skills = {};
    for (const s of spans) {
      const m = (s.name || '').match(/^execute_tool skill (.+)$/);
      const name = s.attributes['gen_ai.skill.name'] || (m && m[1]);
      if (!name) continue;
      const e = skills[name] || (skills[name] = statEntry());
      addStat(e, s);
      if (Number.isFinite(s.start)) e.lastUsed = Math.max(e.lastUsed ?? -Infinity, s.start);
    }
    // Invocation events may describe the same use as a tool span; only use them for recency.
    const noteSkillEvent = (event, time) => {
      if (event?.name !== 'github.copilot.skill.invoked' || !Number.isFinite(time)) return;
      const name = event.attributes?.['gen_ai.skill.name'] || event.attributes?.['github.copilot.skill.name'];
      if (typeof name !== 'string' || !name) return;
      const e = skills[name] || (skills[name] = statEntry());
      e.lastUsed = Math.max(e.lastUsed ?? -Infinity, time);
    };
    for (const s of spans) for (const e of s.events) {
      if (e?.name === 'github.copilot.skill.invoked') noteSkillEvent(e, toMs(e.time));
    }
    for (const l of logs) noteSkillEvent(l, l.time);
    for (const n of avail.skills.keys()) if (!skills[n]) skills[n] = statEntry();
    const skillList = Object.entries(skills).map(([name, e]) => Object.assign(finishStat(e), {
      name, availableIn: avail.skills.has(name) ? avail.skills.get(name).size : 0,
      lastLoaded: lastLoaded.skills.get(name),
    })).sort((x, y) => y.count - x.count || y.availableIn - x.availableIn || x.name.localeCompare(y.name));

    const customAgentList = [];
    const vscodeHost = { entries: 0, convs: new Set(), invocations: 0, lastLoaded: undefined, lastUsed: undefined };
    for (const [name, convs] of avail.customAgents) {
      const agent = agents[name];
      const invocations = agent ? agent.count : 0;
      if (OPAQUE_VSCODE_AGENT_RE.test(name) || name.startsWith('VS Code Synced Data:')) {
        vscodeHost.entries++; vscodeHost.invocations += invocations;
        for (const c of convs) vscodeHost.convs.add(c);
        if (Number.isFinite(lastLoaded.customAgents.get(name))) {
          vscodeHost.lastLoaded = Math.max(vscodeHost.lastLoaded ?? -Infinity, lastLoaded.customAgents.get(name));
        }
        if (agent && Number.isFinite(agent.lastUsed)) {
          vscodeHost.lastUsed = Math.max(vscodeHost.lastUsed ?? -Infinity, agent.lastUsed);
        }
      } else customAgentList.push({
        name, availableIn: convs.size, invocations,
        lastLoaded: lastLoaded.customAgents.get(name), lastUsed: agent && agent.lastUsed,
      });
    }
    if (vscodeHost.entries) {
      customAgentList.push({
        name: `VS Code host entries (${vscodeHost.entries})`, availableIn: vscodeHost.convs.size,
        invocations: vscodeHost.invocations, lastLoaded: vscodeHost.lastLoaded, lastUsed: vscodeHost.lastUsed,
      });
    }
    customAgentList.sort((x, y) => y.invocations - x.invocations || x.name.localeCompare(y.name));

    // MCP servers: hashed CLI tool names ("<server>/<tool>") or VS Code "mcp_*" tool names
    const servers = {};
    const serverEntry = (id, name, resolved) => servers[id] || (servers[id] = { id, name, resolved, availableIn: 0, lastLoaded: undefined, lastUsed: undefined, calls: 0, failures: 0, totalMs: 0, tools: {} });
    const hashedServer = h => serverEntry(h, resolve(h) || shortHash(h), !!resolve(h));
    for (const [h, convs] of avail.mcp) {
      const server = HASH_RE.test(h) ? hashedServer(h) : serverEntry(h, h, true);
      server.availableIn = convs.size;
      server.lastLoaded = lastLoaded.mcp.get(h);
    }
    for (const t of toolItems) {
      const a = t.attributes || {};
      const m = typeof t.name === 'string' && t.name.match(HASHED_TOOL_RE);
      const serverHash = a['github.copilot.tool.parameters.mcp_server_name_hash'] || (m && m[1]);
      let srv, tool;
      if (serverHash) {
        srv = HASH_RE.test(serverHash) ? hashedServer(serverHash) : serverEntry(serverHash, serverHash, true);
        tool = m ? resolve(m[2]) || shortHash(m[2]) : toolDisplayName(t.name, resolve);
      } else if (typeof t.name === 'string' && t.name.startsWith('mcp_')) {
        srv = serverEntry('vscode-mcp', 'VS Code MCP tools', true);
        tool = t.name;
      } else continue;
      srv.calls++; srv.totalMs += t.ms || 0;
      if (Number.isFinite(t.t)) srv.lastUsed = Math.max(srv.lastUsed ?? -Infinity, t.t);
      if (t.failed) srv.failures++;
      const te = srv.tools[tool] || (srv.tools[tool] = { name: tool, calls: 0, failures: 0 });
      te.calls++; if (t.failed) te.failures++;
    }
    const serverList = Object.values(servers).map(s => Object.assign(s, {
      avgMs: s.calls ? s.totalMs / s.calls : undefined,
      tools: Object.values(s.tools).sort((x, y) => y.calls - x.calls),
    })).sort((x, y) => y.calls - x.calls || y.availableIn - x.availableIn);

    const connections = {};
    for (const a of aggregated) if (a.name === 'github.copilot.mcp.server.connection.count') inc(connections, a.attributes.outcome || 'unknown', num(a.value));

    // Permission requests (Copilot CLI): kind x result
    const permissions = {};
    const permissionResults = {};
    for (const s of spans) {
      const a = s.attributes;
      if (s.name !== 'permission' && !('github.copilot.permission.kind' in a)) continue;
      const kind = a['github.copilot.permission.kind'] || 'unknown';
      const result = a['github.copilot.permission.result'] || 'unknown';
      const e = permissions[kind] || (permissions[kind] = { kind, approved: 0, denied: 0, other: 0 });
      if (/^approved/.test(result)) e.approved++; else if (/^denied/.test(result)) e.denied++; else e.other++;
      inc(permissionResults, result);
    }

    // Session startup phases that load capabilities (session.timing.* / session.mcp_startup_wait spans)
    const timings = {};
    for (const s of spans) {
      if (!/^session\.(timing\.|mcp_startup_wait$)/.test(s.name || '') || !/mcp|skill|custom_agent|plugin|lsp|external_tool/.test(s.name)) continue;
      addStat(timings[s.name] || (timings[s.name] = statEntry()), s);
    }
    const startupTimings = Object.entries(timings).map(([name, e]) => Object.assign(finishStat(e), { name: name.replace(/^session\.(timing\.)?/, '') }))
      .sort((x, y) => y.totalMs - x.totalMs);

    return {
      contextConversations: contextConversations.size,
      agents: agentList,
      llmCallsByAgent,
      skills: skillList,
      customAgents: customAgentList,
      mcp: { servers: serverList, connections },
      permissions: Object.values(permissions).sort((x, y) => (y.approved + y.denied + y.other) - (x.approved + x.denied + x.other)),
      permissionResults,
      startupTimings,
    };
  }

  /**
   * Copilot CLI / agent host interaction signals from span events (or log records with the same name): who submitted
   * each prompt (user, autopilot, automation), the agent mode it ran in, user aborts and how skills were triggered.
   */
  function analyzeInteractions(spans, logs) {
    const out = { prompts: 0, promptSources: {}, agentModes: {}, aborts: {}, skillTriggers: {}, skillSources: {} };
    const visit = (name, attrs) => {
      const a = isObject(attrs) ? attrs : {};
      switch (name) {
        case 'github.copilot.user.message':
          out.prompts++;
          inc(out.promptSources, a['github.copilot.user.message.source'] || 'unknown');
          inc(out.agentModes, a['github.copilot.user.message.agent_mode'] || 'not set (interactive)');
          break;
        case 'github.copilot.session.abort': inc(out.aborts, a['github.copilot.abort_reason'] || 'unknown'); break;
        case 'github.copilot.skill.invoked':
          inc(out.skillTriggers, a['github.copilot.skill.invocation_trigger'] || 'unknown');
          inc(out.skillSources, a['github.copilot.skill.source'] || 'unknown');
          break;
        default: break;
      }
    };
    for (const s of spans) for (const e of s.events) if (isObject(e)) visit(e.name, e.attributes);
    for (const l of logs) visit(l.name, l.attributes);
    return out;
  }

  const optNum = v => (hasValue(v) && isFinite(Number(v)) ? Number(v) : undefined);
  const addOpt = (a, b) => (b === undefined ? a : (a || 0) + b);

  /** Recorded nano-AIU across sessions, or undefined when no cost was exported. */
  function analyzeCost(records) {
    const sessionOf = sessionResolver(records);
    const sessions = new Map();
    for (const r of records) {
      if (r.kind !== 'span' && !(r.kind === 'log' && r.name === 'gen_ai.client.inference.operation.details')) continue;
      const id = sessionOf(r);
      if (!sessions.has(id)) sessions.set(id, { spans: [], events: [] });
      const group = sessions.get(id);
      if (r.kind === 'span') group.spans.push(r);
      else group.events.push(r);
    }
    let cost;
    for (const { spans, events } of sessions.values()) cost = addOpt(cost, sessionCost(spans, events));
    return cost;
  }

  function sessionCost(spans, events) {
    const keyOf = (traceId, spanId) => (traceId || '') + '/' + spanId;
    const byKey = new Map();
    const unique = spans.filter(s => {
      if (!s.spanId) return true;
      const key = keyOf(s.traceId, s.spanId);
      if (byKey.has(key)) return false;
      byKey.set(key, s);
      return true;
    });
    const credits = r => optNum(r.attributes['github.copilot.nano_aiu']);
    const ancestry = (span, ownTotal = false) => {
      const path = new Set();
      let linked = false;
      while (span) {
        const key = keyOf(span.traceId, span.spanId);
        if (path.has(key)) break;
        if (isInvoke(span)) {
          linked = true;
          if ((!ownTotal || path.size) && credits(span) !== undefined) return { covered: true };
        }
        path.add(key);
        if (!span.parentSpanId) return { path, linked, unresolved: false };
        const parentKey = keyOf(span.traceId, span.parentSpanId);
        span = byKey.get(parentKey);
        if (!span) path.add(parentKey);
      }
      return { path, linked, unresolved: true };
    };

    // Prefer recorded invocation totals. For broken chains, a shared ancestor distinguishes sibling branches.
    const retained = new Map();
    const overlaps = (traceId, path) => {
      if (!traceId) return retained.size > 0;
      if (retained.has(undefined)) return true;
      const keys = [...path];
      return retained.get(traceId)?.some(other => !keys.some(key => other.has(key)));
    };
    let cost;
    const totals = [];
    for (const s of unique) {
      if (!isInvoke(s)) continue;
      const amount = credits(s);
      if (amount === undefined) continue;
      const chain = ancestry(s, true);
      if (!chain.covered) totals.push({ traceId: s.traceId || undefined, amount, ...chain });
    }
    for (const { traceId, amount, unresolved, path } of totals.sort((a, b) => Number(a.unresolved) - Number(b.unresolved))) {
      if (unresolved && overlaps(traceId, path)) continue;
      cost = addOpt(cost, amount);
      if (!retained.has(traceId)) retained.set(traceId, []);
      retained.get(traceId).push(path);
    }

    const addCall = (r, span) => {
      const amount = credits(r);
      if (amount === undefined) return;
      const { covered, unresolved, path, linked } = ancestry(span);
      if (covered || ((unresolved || (!linked && !r.traceId)) && overlaps(r.traceId, path))) return;
      cost = addOpt(cost, amount);
    };
    const eventServices = new Set();
    for (const e of events) {
      eventServices.add(serviceKey(e.resource));
      addCall(e, e.traceId && e.spanId ? byKey.get(keyOf(e.traceId, e.spanId)) : undefined);
    }
    for (const s of unique) {
      if (s.attributes[OP] === 'chat' && !eventServices.has(serviceKey(s.resource)) && !isAutoPlaceholder(s)) addCall(s, s);
    }
    return cost;
  }

  const turnTraceKey = r => serviceKey(r.resource) + '\0' + r.traceId;

  /**
   * Histogram bins and summary stats for a { value: count } map of non-negative integers.
   * Values below tailFrom get one bin each (gaps filled with 0); the sparse long tail is folded into one "tailFrom+" bin.
   */
  function countDistribution(map, tailFrom) {
    const cap = tailFrom || 10;
    const entries = Object.entries(map || {}).map(([k, v]) => [Number(k), num(v)]).filter(([k, v]) => Number.isFinite(k) && v > 0).sort((a, b) => a[0] - b[0]);
    const total = entries.reduce((s, [, v]) => s + v, 0);
    if (!total) return { bins: [], stats: { total: 0 } };
    const max = entries[entries.length - 1][0];
    const valueAtRank = rank => {
      let seen = 0;
      for (const [k, v] of entries) if ((seen += v) >= rank) return k;
      return max;
    };
    const bins = [];
    for (let k = 0; k <= Math.min(max, cap - 1); k++) bins.push({ label: String(k), from: k, to: k, count: num(map[k]) });
    const tail = entries.filter(([k]) => k >= cap);
    if (tail.length) bins.push({ label: `${cap}+`, from: cap, to: max, count: tail.reduce((s, [, v]) => s + v, 0), values: tail.map(([value, count]) => ({ value, count })) });
    return {
      bins,
      stats: {
        total,
        mean: entries.reduce((s, [k, v]) => s + k * v, 0) / total,
        median: (valueAtRank(Math.ceil(total / 2)) + valueAtRank(Math.floor(total / 2) + 1)) / 2,
        p90: valueAtRank(Math.ceil(0.9 * total)),
        max,
        zeroShare: num(map[0]) / total,
      },
    };
  }

  function toolCallsPerEventTurn(turnEvents, toolEvents, toolSpans) {
    const histogram = {};
    if (!turnEvents.length) return histogram;
    const turnsByTrace = new Map();
    for (const t of turnEvents) {
      if (!t.traceId || !Number.isFinite(t.time)) continue;
      const key = turnTraceKey(t);
      if (!turnsByTrace.has(key)) turnsByTrace.set(key, []);
      turnsByTrace.get(key).push(t);
    }
    const toolsByTrace = new Map();
    const seenSpans = new Set();
    for (const r of toolSpans.concat(toolEvents)) {
      const time = r.kind === 'span' ? r.start : r.time;
      if (!r.traceId || !Number.isFinite(time)) continue;
      const key = turnTraceKey(r);
      if (!turnsByTrace.has(key)) continue;
      if (r.kind === 'span') {
        const spanKey = key + '\0' + r.spanId;
        if (r.spanId && seenSpans.has(spanKey)) continue;
        if (r.spanId) seenSpans.add(spanKey);
      } else if (toolsByTrace.get(key)?.fromSpans) {
        continue;
      }
      if (!toolsByTrace.has(key)) toolsByTrace.set(key, { fromSpans: r.kind === 'span', times: [] });
      toolsByTrace.get(key).times.push(time);
    }
    const callsByTurn = new Map();
    for (const [key, { times }] of toolsByTrace) {
      const turns = turnsByTrace.get(key).sort((a, b) => a.time - b.time || num(a.attributes['turn.index']) - num(b.attributes['turn.index']));
      times.sort((a, b) => a - b);
      if (times[times.length - 1] < turns[0].time) continue;
      let i = 0;
      for (const t of turns) callsByTurn.set(t, 0);
      for (const time of times) {
        if (time < turns[0].time) continue;
        while (i + 1 < turns.length && turns[i + 1].time <= time) i++;
        callsByTurn.set(turns[i], callsByTurn.get(turns[i]) + 1);
      }
    }
    for (const t of turnEvents) inc(histogram, String(callsByTurn.get(t) ?? num(t.attributes.tool_call_count)));
    return histogram;
  }

  function addToolCallsPerSpanTurn(histogram, turnEvents, spans) {
    const eventTraces = new Set(turnEvents.filter(t => t.traceId).map(turnTraceKey));
    const groups = new Map();
    for (const s of spans) {
      if (!isInvoke(s) || !s.traceId || !s.spanId || eventTraces.has(turnTraceKey(s))) continue;
      const key = turnTraceKey(s) + '\0' + s.spanId;
      if (!groups.has(key)) groups.set(key, { invocation: s, chats: [], markers: [], tools: [], seen: new Set() });
    }
    if (!groups.size) return 0;
    for (const s of spans) {
      const op = s.attributes[OP];
      if ((op !== 'chat' && op !== 'execute_tool') || !s.traceId || !s.parentSpanId) continue;
      const group = groups.get(turnTraceKey(s) + '\0' + s.parentSpanId);
      if (!group || (s.spanId && group.seen.has(s.spanId))) continue;
      if (s.spanId) group.seen.add(s.spanId);
      if (op === 'execute_tool') group.tools.push(s);
      else if (s.attributes['github.copilot.request.type'] !== 'compaction') {
        (isAutoPlaceholder(s) ? group.markers : group.chats).push(s);
      }
    }
    let observedTurns = 0;
    for (const { invocation, chats, markers, tools } of groups.values()) {
      // Fusion can replay tool spans alongside Auto markers; concrete chat timestamps and IDs may not identify those turns.
      const toolTimes = tools.map(t => t.start).filter(t => Number.isFinite(t) &&
        t >= (invocation.start ?? -Infinity) && t <= (invocation.end ?? Infinity)).sort((a, b) => a - b);
      const toolStarts = markers.length ? new Set(toolTimes) : undefined;
      const useMarkers = toolStarts && markers.every(m => toolStarts.has(m.start));
      const turns = (useMarkers ? markers : chats).sort((a, b) => a.start - b.start);
      const ids = turns.map(t => t.attributes['github.copilot.turn_id']);
      if (!turns.length || !ids.every(hasValue) || new Set(ids.map(String)).size !== turns.length) continue;
      const ends = turns.map(t => useMarkers ? t.start : t.end);
      if (turns.some((t, i) => !Number.isFinite(t.start) || !Number.isFinite(ends[i]) || ends[i] < t.start ||
        (i > 0 && (t.start <= turns[i - 1].start || t.start < ends[i - 1])))) continue;
      const counts = turns.map(() => 0);
      let i = 0;
      for (const time of toolTimes) {
        while (i + 1 < turns.length && turns[i + 1].start <= time) i++;
        if (time >= ends[i]) counts[i]++;
      }
      for (const count of counts) inc(histogram, String(count));
      observedTurns += turns.length;
    }
    return observedTurns;
  }

  /** Applies the same session selection rules used by the dashboard analyzer. */
  function analysisRecords(allRecords, options) {
    const { sessionId, sessionIds } = options || {};
    const sessionOf = (sessionId || sessionIds) && sessionResolver(allRecords);
    return sessionOf
      ? allRecords.filter(r => {
        if (!sessionIds && (r.kind === 'lostSpan' || r.kind === 'unknown')) return true;
        if (!r.resource) return false;
        const id = sessionOf(r);
        return (!sessionIds || sessionIds.has(id)) && (!sessionId || sessionId === id);
      })
      : allRecords;
  }

  const sessionModelKey = model => String(model || '').toLowerCase().replace(/(\d)-(?=\d)/g, '$1.');
  const bySessionTime = (a, b) => (a.start ?? a.time ?? Infinity) - (b.start ?? b.time ?? Infinity);
  const medianOf = values => {
    if (!values.length) return undefined;
    values.sort((a, b) => a - b);
    const middle = Math.floor(values.length / 2);
    return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
  };

  function sessionOperation(record, span, a = record.attributes) {
    let finishReasons = a['gen_ai.response.finish_reasons'];
    if (typeof finishReasons === 'string') {
      try { finishReasons = JSON.parse(finishReasons); } catch (_) { finishReasons = [finishReasons]; }
    }
    return {
      start: span?.start, time: record.time, durationMs: span?.durationMs,
      inputTokens: optNum(a[IN_TOK]), outputTokens: optNum(a[OUT_TOK]),
      nanoAiu: optNum(record.attributes['github.copilot.nano_aiu']),
      finishReasons: Array.isArray(finishReasons) ? finishReasons.map(String) : [],
      error: a['error.type'] || (span?.status?.code === 2 ? span.status.message || 'error' : undefined),
      statusCode: span?.status?.code,
    };
  }

  /** OTel-backed detail for a single selected session, independent of aggregate analysis and Fusion detection. */
  function analyzeSessionDetails(allRecords, sessionId) {
    if (!sessionId || sessionId === NO_SESSION_ID) return undefined;
    const records = analysisRecords(allRecords, { sessionId });
    const spanKey = (trace, span) => trace && span ? `${trace}/${span}` : undefined;
    const byKey = new Map(), spans = [], events = [];
    for (const r of records) {
      if (r.kind === 'log' && r.name === 'gen_ai.client.inference.operation.details') events.push(r);
      if (r.kind !== 'span') continue;
      const key = spanKey(r.traceId, r.spanId);
      if (key && byKey.has(key)) continue;
      if (key) byKey.set(key, r);
      spans.push(r);
    }
    const parentOf = span => byKey.get(spanKey(span.traceId, span.parentSpanId));
    const owner = new Map();
    const invocationOf = span => {
      const path = new Set();
      while (span) {
        if (isInvoke(span)) break;
        if (owner.has(span)) { span = owner.get(span); break; }
        if (path.has(span)) { span = undefined; break; }
        path.add(span);
        span = parentOf(span);
      }
      for (const child of path) owner.set(child, span);
      return span;
    };
    const isRoot = invocation => {
      const seen = new Set();
      for (let span = invocation; span && !seen.has(span); span = parentOf(span)) {
        if (span !== invocation && isInvoke(span)) return false;
        if (!span.parentSpanId) return true;
        seen.add(span);
      }
      return false;
    };

    const groups = new Map();
    const groupFor = invocation => {
      if (!groups.has(invocation)) groups.set(invocation, {
        invocation, main: !!invocation && isRoot(invocation), spans: [], events: [], calls: [], tools: new Map(),
      });
      return groups.get(invocation);
    };
    const eventServices = new Set(events.map(e => serviceKey(e.resource)));
    const concrete = s => s?.attributes[OP] === 'chat' && !isAutoPlaceholder(s);
    const addCall = (group, r, span) => {
      const a = span && span !== r ? { ...span.attributes, ...r.attributes } : r.attributes;
      const requestType = a['github.copilot.request.type'];
      const firstChunk = optNum(a['gen_ai.response.time_to_first_chunk']);
      group.calls.push({
        ...sessionOperation(r, span, a),
        model: llmModel(a) || 'unknown', requested: a[MODEL_REQ], served: a[MODEL_RES],
        requestType, role: requestType === 'compaction' ? 'compaction' : a['github.copilot.initiator'],
        cacheReadTokens: optNum(a['gen_ai.usage.cache_read.input_tokens']),
        cacheWriteTokens: optNum(a['gen_ai.usage.cache_write.input_tokens']),
        reasoningTokens: optNum(a['gen_ai.usage.reasoning.output_tokens']),
        firstChunkMs: firstChunk === undefined ? undefined : firstChunk * 1000,
      });
    };

    const points = [], attempts = new Map();
    let resolveName;
    for (const s of spans) {
      const group = groupFor(invocationOf(s));
      const preferEvents = eventServices.has(serviceKey(s.resource));
      // Keep trace links for costs, but don't fall back to span credits if this service reports inference events.
      group.spans.push(preferEvents && concrete(s) && hasValue(s.attributes['github.copilot.nano_aiu'])
        ? { ...s, attributes: { ...s.attributes, 'github.copilot.nano_aiu': undefined } }
        : s);
      if (concrete(s) && !preferEvents) addCall(group, s, s);
      if (group.invocation && s.attributes[OP] === 'execute_tool') {
        resolveName ||= createNameResolver(allRecords);
        const name = toolDisplayName(s.attributes[TOOL] || s.name, resolveName);
        group.tools.set(name, (group.tools.get(name) || 0) + 1);
      }
      if (!group.main || s.attributes['github.copilot.initiator'] === 'sub-agent') continue;
      for (const e of s.events) {
        if (!isObject(e) || !isObject(e.attributes)) continue;
        const t = toMs(e.time);
        if (t === undefined) continue;
        const a = e.attributes;
        if (e.name === 'github.copilot.session.usage_info') {
          const tokens = optNum(a['github.copilot.current_tokens']);
          const limit = optNum(a['github.copilot.token_limit']);
          if (tokens !== undefined || limit !== undefined) points.push({ t, tokens, limit, messages: optNum(a['github.copilot.messages_length']) });
        } else if (e.name === 'github.copilot.session.compaction_start' || e.name === 'github.copilot.session.compaction_complete') {
          const attempt = a['github.copilot.compaction.attempt_id'];
          const key = hasValue(attempt) ? `${serviceKey(s.resource)}\0${attempt}` : e;
          const c = attempts.get(key) || {};
          if (e.name.endsWith('_start')) Object.assign(c, { start: t, model: a[MODEL_REQ] });
          else Object.assign(c, { end: t, preTokens: optNum(a['github.copilot.pre_tokens']),
            postTokens: optNum(a['github.copilot.post_tokens']), messagesRemoved: optNum(a['github.copilot.messages_removed']),
            success: a['github.copilot.success'] });
          attempts.set(key, c);
        }
      }
    }
    for (const e of events) {
      const span = byKey.get(spanKey(e.traceId, e.spanId));
      const group = groupFor(invocationOf(span));
      group.events.push(e);
      addCall(group, e, concrete(span) ? span : undefined);
    }

    const selected = [...groups.values()].filter(g => g.invocation || g.calls.length);
    const turns = selected.filter(g => g.invocation).map(g => ({
      ...sessionOperation(g.invocation, g.invocation),
      calls: g.calls.sort(bySessionTime),
      cost: sessionCost(g.spans, g.events),
      tools: [...g.tools].sort((a, b) => b[1] - a[1]),
    })).sort(bySessionTime);
    const unlinked = groups.get(undefined)?.calls.sort(bySessionTime) || [];
    const models = new Map(), changes = [], modelRuns = [], mainCalls = [];
    for (const g of selected) for (const call of g.calls) {
      const key = sessionModelKey(call.model);
      const m = models.get(key) || { model: call.model, calls: 0, roles: Object.create(null),
        durations: [], firstChunks: [], cachedInput: 0, cacheableInput: 0 };
      m.calls++;
      inc(m.roles, call.role || 'unknown');
      if (Number.isFinite(call.durationMs) && call.durationMs >= 0) m.durations.push(call.durationMs);
      if (call.firstChunkMs !== undefined) m.firstChunks.push(call.firstChunkMs);
      if (call.inputTokens > 0 && call.cacheReadTokens !== undefined) {
        m.cachedInput += call.cacheReadTokens;
        m.cacheableInput += call.inputTokens;
      }
      for (const field of ['inputTokens', 'outputTokens', 'nanoAiu', 'cacheWriteTokens', 'reasoningTokens']) {
        m[field] = addOpt(m[field], call[field]);
      }
      models.set(key, m);
      if (call.requested && call.served && sessionModelKey(call.requested) !== sessionModelKey(call.served)) changes.push(call);
      if (g.main && call.start !== undefined && call.role !== 'sub-agent' && call.role !== 'compaction') mainCalls.push(call);
    }
    const switches = [];
    let previous;
    for (const call of mainCalls.sort(bySessionTime)) {
      if (previous?.served && call.served && sessionModelKey(previous.served) !== sessionModelKey(call.served)) {
        switches.push({ ...call, from: previous.served });
      }
      if (call.served) {
        const end = call.start + Math.max(0, call.durationMs ?? 0);
        const run = modelRuns.at(-1);
        if (run && sessionModelKey(previous?.served) === sessionModelKey(call.served)) {
          run.end = Math.max(run.end, end);
          run.calls++;
          run.intervals.push({ start: call.start, end });
        } else modelRuns.push({ model: call.served, start: call.start, end, calls: 1, intervals: [{ start: call.start, end }] });
      }
      previous = call;
    }
    return {
      models: [...models.values()].map(({ durations, firstChunks, cachedInput, cacheableInput, ...model }) => ({
        ...model, medianDurationMs: medianOf(durations), medianFirstChunkMs: medianOf(firstChunks),
        cacheHitRate: cacheableInput ? Math.min(1, cachedInput / cacheableInput) : undefined,
      })).sort((a, b) => b.calls - a.calls),
      turns, unlinked, switches, changes: changes.sort(bySessionTime),
      context: { points: points.sort((a, b) => a.t - b.t), compactions: [...attempts.values()], modelRuns },
    };
  }

  function analyzeInventoryRecords(records, aggregated) {
    const logs = records.filter(r => r.kind === 'log');
    const spans = records.filter(r => r.kind === 'span');
    const metricPoints = records.filter(r => r.kind === 'metric');
    const eventCatalog = new Map();
    for (const l of logs) catalogAdd(eventCatalog, l.name, l.attributes);
    const spanCatalog = new Map();
    for (const s of spans) {
      const e = catalogAdd(spanCatalog, s.attributes[OP] || s.name, s.attributes, { totalMs: 0 });
      e.totalMs += num(s.durationMs);
    }
    const metricCatalogMap = new Map();
    for (const m of metricPoints) {
      const e = catalogAdd(metricCatalogMap, m.name, m.attributes, { type: m.type, unit: m.unit, description: m.description, series: new Set() }, observationCount(m));
      e.series.add(stableKey(m.resource) + stableKey(m.attributes));
    }
    const metricTotals = {};
    for (const a of aggregated) {
      const t = metricTotals[a.name] || (metricTotals[a.name] = { type: a.type, unit: a.unit, value: undefined });
      t.value = mergeValue(t.value, a.value, a.type);
    }
    const metricCatalog = finalizeCatalog(metricCatalogMap)
      .map(e => Object.assign(e, { series: e.series.size, total: metricTotals[e.name] && metricTotals[e.name].value }));

    const resourceAttrs = {};
    for (const r of records) {
      if (!r.resource) continue;
      for (const [k, v] of Object.entries(r.resource)) {
        if (!resourceAttrs[k]) resourceAttrs[k] = new Set();
        if (resourceAttrs[k].size < 5) resourceAttrs[k].add(sampleValue(v));
      }
    }

    return {
      resourceAttributes: Object.fromEntries(Object.entries(resourceAttrs).map(([k, v]) => [k, [...v]])),
      catalogs: {
        events: finalizeCatalog(eventCatalog),
        metrics: metricCatalog,
        spans: finalizeCatalog(spanCatalog).map(e => Object.assign(e, { avgMs: e.count ? e.totalMs / e.count : undefined })),
      },
    };
  }

  function analyzeInventory(allRecords, options) {
    const records = analysisRecords(allRecords, options);
    const metricPoints = records.filter(r => r.kind === 'metric');
    return analyzeInventoryRecords(records, [...aggregateMetrics(metricPoints).values()]);
  }

  /**
   * Builds dashboard-ready statistics from normalized records.
   * @param {object[]} allRecords output of parseJsonl().records
   * @param {{ sessionId?: string, sessionIds?: Set<string>, knownNames?: string[], callRecords?: Set<object>,
   *   timelineWindow?: { bucketMs: number, boundaries: number[] }, includeInventory?: boolean }} [options]
   *   `sessionId` filters sessions; `knownNames` are extra plain names used to resolve sha256-hashed names.
   *   `callRecords` limits model and tool call statistics to the selected records, without aggregate call fallbacks.
   *   `timelineWindow` supplies ordered bucket boundaries (including the exclusive end); it does not limit summary totals.
   *   Set `includeInventory` to false to defer catalogs and resource attributes until they are requested.
   */
  function analyze(allRecords, options) {
    const opts = options || {};
    const records = analysisRecords(allRecords, opts);

    const logs = records.filter(r => r.kind === 'log');
    const spans = records.filter(r => r.kind === 'span');
    const metricPoints = records.filter(r => r.kind === 'metric');
    const lostSpans = records.filter(r => r.kind === 'lostSpan').length;
    const unknown = records.filter(r => r.kind === 'unknown').length;
    const metricLines = new Set();
    let metricPointCount = 0;
    for (const m of metricPoints) {
      if (m.lines) for (const line of m.lines) metricLines.add(line);
      else metricLines.add(m.line);
      metricPointCount += observationCount(m);
    }
    const metricExportLines = metricLines.size;

    // --- time range
    const timeRange = recordTimeRange(records);
    const { start: minT, end: maxT } = timeRange || {};
    const hasTime = !!timeRange;

    // --- aggregates used by the dashboard analysis
    const aggregated = [...aggregateMetrics(metricPoints).values()];
    const metricTotals = {};
    for (const a of aggregated) {
      const t = metricTotals[a.name] || (metricTotals[a.name] = { type: a.type, unit: a.unit, value: undefined });
      t.value = mergeValue(t.value, a.value, a.type);
    }

    // --- LLM usage (prefer per-call events, then spans, then aggregate metrics, per service).
    const serviceOf = r => serviceKey(r.resource);
    const { callRecords } = opts;
    const includeCall = r => !callRecords || callRecords.has(r);
    const inferenceEvents = logs.filter(l => l.name === 'gen_ai.client.inference.operation.details' && includeCall(l));
    const llmEventServices = new Set(inferenceEvents.map(serviceOf));
    const chatSpans = spans.filter(s => s.attributes[OP] === 'chat' && includeCall(s) && !llmEventServices.has(serviceOf(s)));
    const llmSource = sourceLabel(inferenceEvents.length, chatSpans.length);
    const llmItems = inferenceEvents.map(e => ({ t: e.time, a: e.attributes, record: e }))
      .concat(chatSpans.map(s => ({ t: s.start, a: s.attributes, record: s })));
    const llmRecordServices = new Set(llmItems.map(it => serviceOf(it.record)));
    const byModel = {};
    const modelEntry = model => byModel[model] || (byModel[model] = { model, nes: isNesModel(model), calls: 0, inputTokens: 0, outputTokens: 0, errors: 0 });
    const countedNesModels = new Set();
    const markCountedNesModels = a => {
      if (isNesModel(a[MODEL_REQ])) countedNesModels.add(a[MODEL_REQ]);
      if (isNesModel(a[MODEL_RES])) countedNesModels.add(a[MODEL_RES]);
    };
    const finishReasons = {};
    const llmErrors = {};
    let inTok = 0, outTok = 0;
    let cacheReadTokens = 0, cacheableInputTokens = 0, cacheReadCalls = 0;
    for (const it of llmItems) {
      const m = modelEntry(llmModel(it.a) || 'unknown');
      m.calls++;
      if (m.nes) markCountedNesModels(it.a);
      const inputTokens = num(it.a[IN_TOK]);
      m.inputTokens += inputTokens;
      m.outputTokens += num(it.a[OUT_TOK]);
      inTok += inputTokens;
      outTok += num(it.a[OUT_TOK]);
      const cacheRead = optNum(it.a[CACHE_READ]);
      if (inputTokens > 0 && cacheRead !== undefined) {
        cacheReadTokens += cacheRead;
        cacheableInputTokens += inputTokens;
        cacheReadCalls++;
      }
      if (it.a['error.type']) { m.errors++; inc(llmErrors, it.a['error.type']); }
      let fr = it.a['gen_ai.response.finish_reasons'];
      if (typeof fr === 'string') { try { fr = JSON.parse(fr); } catch (_) { fr = [fr]; } }
      if (Array.isArray(fr)) for (const r of fr) inc(finishReasons, r);
    }
    const metricTokenAmount = value => num(isObject(value) ? value.sum : value);
    if (!callRecords || llmSource === 'metrics') {
      const legacyTokens = new Set();
      const countedModels = new Set();
      for (const a of aggregated) {
        if (a.name !== 'gen_ai.client.token.usage' || llmRecordServices.has(a.service)) continue;
        const model = llmModel(a.attributes) || 'unknown';
        const m = modelEntry(model);
        const sum = metricTokenAmount(a.value);
        const output = a.attributes['gen_ai.token.type'] === 'output';
        legacyTokens.add(`${a.service}\0${model}\0${output}`);
        if (output) { m.outputTokens += sum; outTok += sum; }
        else {
          m.inputTokens += sum; inTok += sum;
          const calls = callRecords ? 0 : num(a.value?.count);
          m.calls += calls;
          if (calls > 0) countedModels.add(`${a.service}\0${model}`);
          if (m.nes && calls > 0) markCountedNesModels(a.attributes);
        }
      }
      for (const a of aggregated) {
        if (llmRecordServices.has(a.service)) continue;
        const model = llmModel(a.attributes) || 'unknown';
        if (a.name === INFERENCE_INPUT || a.name === INFERENCE_OUTPUT) {
          const output = a.name === INFERENCE_OUTPUT;
          if (legacyTokens.has(`${a.service}\0${model}\0${output}`)) continue;
          const m = modelEntry(model);
          const sum = metricTokenAmount(a.value);
          if (output) { m.outputTokens += sum; outTok += sum; }
          else { m.inputTokens += sum; inTok += sum; }
        } else if (!callRecords && a.name === 'gen_ai.client.inference.operation.input_tokens' &&
          !countedModels.has(`${a.service}\0${model}`)) {
          const calls = num(a.value?.count);
          if (!calls) continue;
          const m = modelEntry(model);
          m.calls += calls;
          if (m.nes) markCountedNesModels(a.attributes);
        }
      }
    }
    const metricInputTokens = new Map();
    const metricCacheReadTokens = new Map();
    const metricKey = a => `${a.service || ''}\0${llmModel(a.attributes) || 'unknown'}`;
    const hasInferenceInputMetrics = new Set(aggregated
      .filter(a => a.name === INFERENCE_INPUT)
      .map(metricKey));
    for (const a of aggregated) {
      if (llmRecordServices.has(a.service)) continue;
      const key = metricKey(a);
      if (a.name === INFERENCE_INPUT ||
        (a.name === 'gen_ai.client.token.usage' && a.attributes['gen_ai.token.type'] !== 'output' && !hasInferenceInputMetrics.has(key))) {
        metricInputTokens.set(key, (metricInputTokens.get(key) || 0) + metricTokenAmount(a.value));
      } else if (a.name === 'gen_ai.client.inference.usage.cache_read.input_tokens') {
        metricCacheReadTokens.set(key, (metricCacheReadTokens.get(key) || 0) + metricTokenAmount(a.value));
      }
    }
    let hasAggregateCacheUsage = false;
    for (const [key, tokens] of metricCacheReadTokens) {
      const input = metricInputTokens.get(key);
      if (input > 0) {
        hasAggregateCacheUsage = true;
        cacheReadTokens += tokens;
        cacheableInputTokens += input;
      }
    }

    // Latency per model (gen_ai.client.operation.duration in s; TTFT from VS Code's copilot_chat.time_to_first_token,
    // else the CLI's gen_ai.client.{operation,inference}.time_to_first_chunk, never both for one service)
    const latencyByModel = {};
    const latEntry = model => latencyByModel[model] || (latencyByModel[model] = { model, durationCount: 0, durationSum: 0, durationMax: 0, ttftCount: 0, ttftSum: 0 });
    const ttftTokenServices = new Set(aggregated.filter(a => a.name === 'copilot_chat.time_to_first_token').map(a => a.service));
    const isTtft = a => a.name === 'copilot_chat.time_to_first_token' ||
      ((a.name === 'gen_ai.client.operation.time_to_first_chunk' || a.name === 'gen_ai.client.inference.time_to_first_chunk') && !ttftTokenServices.has(a.service));
    for (const a of aggregated) {
      const model = llmModel(a.attributes);
      if (!model || !isObject(a.value)) continue;
      if (a.name === 'gen_ai.client.operation.duration') {
        const l = latEntry(model);
        l.durationCount += a.value.count; l.durationSum += num(a.value.sum); l.durationMax = Math.max(l.durationMax, num(a.value.max));
        if (a.value.count > 0 && (countedNesModels.has(a.attributes[MODEL_REQ]) || countedNesModels.has(a.attributes[MODEL_RES]))) {
          l.hasCountedUsage = true;
        }
      } else if (isTtft(a)) {
        const l = latEntry(model);
        l.ttftCount += a.value.count; l.ttftSum += num(a.value.sum);
      }
    }
    // Span fallback per service: only for services without the corresponding metric
    const durationServices = new Set(aggregated.filter(a => a.name === 'gen_ai.client.operation.duration').map(a => a.service));
    const ttftServices = new Set(aggregated.filter(isTtft).map(a => a.service));
    for (const s of chatSpans) {
      const svc = serviceOf(s);
      const l = latEntry(llmModel(s.attributes) || 'unknown');
      if (!durationServices.has(svc)) {
        const d = num(s.durationMs) / 1000;
        l.durationCount++; l.durationSum += d; l.durationMax = Math.max(l.durationMax, d);
      }
      if (s.attributes['gen_ai.response.time_to_first_chunk'] !== undefined && !ttftServices.has(svc)) {
        l.ttftCount++; l.ttftSum += num(s.attributes['gen_ai.response.time_to_first_chunk']);
      }
    }
    const latency = Object.values(latencyByModel).map(l => {
      const ttft = l.ttftCount ? l.ttftSum / l.ttftCount : undefined;
      const nes = isNesModel(l.model);
      // Aggregate duration counts can fill in missing NES calls, but not a record-level call subset.
      const fallbackCalls = nes && !callRecords && !l.hasCountedUsage && !countedNesModels.has(l.model) && l.durationCount > 0
        ? l.durationCount : undefined;
      return {
        model: l.model,
        nes,
        calls: l.durationCount,
        ttftCount: l.ttftCount,
        fallbackCalls,
        avgDurationS: l.durationCount ? l.durationSum / l.durationCount : undefined,
        maxDurationS: l.durationMax || undefined,
        // Docs say seconds, but some builds record ms: treat averages > 100 as ms.
        avgTtftS: ttft === undefined ? undefined : ttft > 100 ? ttft / 1000 : ttft,
      };
    }).sort((a, b) => b.calls - a.calls);

    const usageCalls = Object.values(byModel).reduce((s, m) => s + m.calls, 0);
    const llmCalls = usageCalls + latency.reduce((s, l) => s + (l.fallbackCalls ?? 0), 0);

    // --- timeline
    const { timelineWindow } = opts;
    const bucketMs = hasTime ? (timelineWindow?.bucketMs ?? pickBucketMs(minT, maxT)) : 0;
    const emptyBucket = t => ({ t, llmCalls: 0, inputTokens: 0, outputTokens: 0, toolCalls: 0 });
    let timeline = [];
    let bucketAt = () => undefined;
    if (hasTime) {
      if (timelineWindow) {
        const { boundaries } = timelineWindow;
        timeline = boundaries.slice(0, -1).map(emptyBucket);
        bucketAt = t => timeline[timelineBucketIndex(boundaries, t)];
      } else {
        // The Unix epoch fell on a Thursday; anchor weekly buckets to the following Monday.
        const anchor = bucketMs === WEEK_MS ? Date.UTC(1970, 0, 5) : 0;
        const startB = Math.floor((minT - anchor) / bucketMs) * bucketMs + anchor;
        const n = Math.floor((maxT - startB) / bucketMs) + 1;
        for (let i = 0; i < n; i++) timeline.push(emptyBucket(startB + i * bucketMs));
        bucketAt = t => (typeof t === 'number' ? timeline[Math.min(n - 1, Math.max(0, Math.floor((t - startB) / bucketMs)))] : undefined);
      }
      for (const it of llmItems) {
        const b = bucketAt(it.t);
        if (b) { b.llmCalls++; b.inputTokens += num(it.a[IN_TOK]); b.outputTokens += num(it.a[OUT_TOK]); }
      }
    }

    // --- tools (same events-over-spans rule per service as LLM usage)
    const resolveName = createNameResolver(allRecords, opts.knownNames);
    const toolEvents = logs.filter(l => l.name === 'copilot_chat.tool.call' && includeCall(l));
    const toolEventServices = new Set(toolEvents.map(serviceOf));
    const allToolSpans = spans.filter(s => s.attributes[OP] === 'execute_tool' && includeCall(s));
    const toolSpans = allToolSpans.filter(s => !toolEventServices.has(serviceOf(s)));
    const toolSource = sourceLabel(toolEvents.length, toolSpans.length, callRecords ? 'none' : 'metrics');
    const toolItems = toolEvents.map(e => ({
      name: e.attributes[TOOL] || 'unknown', t: e.time, ms: num(e.attributes.duration_ms), attributes: e.attributes,
      failed: !truthy(e.attributes.success), errorType: e.attributes['error.type'] || 'unknown',
    })).concat(toolSpans.map(s => ({
      name: s.attributes[TOOL] || s.name, t: s.start, ms: num(s.durationMs), attributes: s.attributes,
      failed: !!(s.attributes['error.type'] || (s.status && s.status.code === 2)), errorType: s.attributes['error.type'] || 'error',
    })));
    const tools = {};
    const toolErrors = {};
    const toolEntry = rawName => {
      const name = toolDisplayName(rawName, resolveName);
      return tools[name] || (tools[name] = { name, calls: 0, failures: 0, totalMs: 0, maxMs: 0, timedCalls: 0 });
    };
    if (toolItems.length) {
      for (const it of toolItems) {
        const t = toolEntry(it.name);
        t.calls++;
        if (it.failed) { t.failures++; inc(toolErrors, it.errorType); }
        t.totalMs += it.ms; t.timedCalls++; t.maxMs = Math.max(t.maxMs, it.ms);
        const b = bucketAt(it.t); if (b) b.toolCalls++;
      }
    } else if (toolSource === 'metrics') {
      for (const a of aggregated) {
        if (a.name === 'copilot_chat.tool.call.count') {
          const t = toolEntry(a.attributes[TOOL] || 'unknown');
          const n = num(a.value);
          t.calls += n;
          if (!truthy(a.attributes.success)) t.failures += n;
        } else if (a.name === 'copilot_chat.tool.call.duration' && isObject(a.value)) {
          const t = toolEntry(a.attributes[TOOL] || 'unknown');
          t.totalMs += num(a.value.sum); t.timedCalls += a.value.count; t.maxMs = Math.max(t.maxMs, num(a.value.max));
        }
      }
    }
    const toolList = Object.values(tools)
      .map(t => Object.assign(t, { avgMs: t.timedCalls ? t.totalMs / t.timedCalls : undefined, successRate: t.calls ? (t.calls - t.failures) / t.calls : undefined }))
      .sort((a, b) => b.calls - a.calls);
    const toolCalls = toolList.reduce((s, t) => s + t.calls, 0);
    const toolFailures = toolList.reduce((s, t) => s + t.failures, 0);

    // --- agent (per service: VS Code's invocation/turn metrics, else invoke_agent spans, else the CLI turn metric)
    const turnEvents = logs.filter(l => l.name === 'copilot_chat.agent.turn');
    const invMetric = aggregated.filter(a => a.name === 'copilot_chat.agent.invocation.duration');
    const invMetricServices = new Set(invMetric.map(a => a.service));
    const invokeSpans = spans.filter(s => isInvoke(s) && !invMetricServices.has(serviceOf(s)));
    const vsTurnMetric = aggregated.filter(a => a.name === 'copilot_chat.agent.turn.count');
    const vsTurnServices = new Set(vsTurnMetric.map(a => a.service));
    const turnSpans = invokeSpans.filter(s => s.attributes['github.copilot.turn_count'] !== undefined && !vsTurnServices.has(serviceOf(s)));
    const spanTurnServices = new Set(turnSpans.map(serviceOf));
    const cliTurnMetric = aggregated.filter(a => a.name === 'github.copilot.agent.turn.count' && !vsTurnServices.has(a.service) && !spanTurnServices.has(a.service));
    const turnsH = histTotals([...vsTurnMetric, ...cliTurnMetric]);
    turnsH.count += turnSpans.length;
    turnsH.sum += turnSpans.reduce((s, x) => s + num(x.attributes['github.copilot.turn_count']), 0);
    const invH = histTotals(invMetric);
    const spanInvS = invokeSpans.map(s => num(s.durationMs) / 1000);
    const invCount = invH.count + invokeSpans.length;
    const toolCallsPerTurn = toolCallsPerEventTurn(turnEvents, toolEvents, allToolSpans);
    const toolCallTurnsFromSpans = addToolCallsPerSpanTurn(toolCallsPerTurn, turnEvents, spans);
    const byAgent = {};
    const agentName = createAgentNameResolver(allRecords);
    for (const a of invMetric) inc(byAgent, agentName(a.attributes['gen_ai.agent.name'] || 'unknown'), num(a.value && a.value.count));
    for (const s of invokeSpans) inc(byAgent, agentName(s.attributes['gen_ai.agent.name'] || (s.resource?.['service.name'] === 'github-copilot' ? 'Copilot CLI' : 'unknown')));
    const agent = {
      invocations: invCount,
      avgInvocationS: invCount ? (invH.sum + spanInvS.reduce((s, x) => s + x, 0)) / invCount : undefined,
      maxInvocationS: spanInvS.reduce((m, x) => Math.max(m, x), invH.max) || undefined,
      avgTurnsPerInvocation: turnsH.count ? turnsH.sum / turnsH.count : undefined,
      turnEvents: turnEvents.length,
      avgInputTokensPerTurn: turnEvents.length ? turnEvents.reduce((s, t) => s + num(t.attributes[IN_TOK]), 0) / turnEvents.length : undefined,
      avgOutputTokensPerTurn: turnEvents.length ? turnEvents.reduce((s, t) => s + num(t.attributes[OUT_TOK]), 0) / turnEvents.length : undefined,
      toolCallsPerTurn,
      toolCallsPerTurnDistribution: countDistribution(toolCallsPerTurn),
      toolCallTurnsFromSpans,
      byAgent,
    };

    // --- chat sessions
    const sessionStarts = logs.filter(l => l.name === 'copilot_chat.session.start');
    const chatSessionsByModel = {};
    const chatSessionsByAgent = {};
    for (const s of sessionStarts) {
      inc(chatSessionsByModel, s.attributes[MODEL_REQ] || 'unknown');
      inc(chatSessionsByAgent, s.attributes['gen_ai.agent.name'] || 'unknown');
    }
    const sessionCountMetric = metricTotals['copilot_chat.session.count'];

    // --- edits & outcomes
    const edits = { feedback: {}, hunks: {}, inline: {}, linesAdded: 0, linesRemoved: 0, byLanguage: {}, bySource: {}, survival: [] };
    const langEntry = lang => edits.byLanguage[lang] || (edits.byLanguage[lang] = { language: lang, added: 0, removed: 0, accepted: 0, rejected: 0 });
    const survivalRaw = [];
    for (const l of logs) {
      const a = l.attributes;
      switch (l.name) {
        case 'copilot_chat.edit.feedback': inc(edits.feedback, a.outcome || 'unknown'); break;
        case 'copilot_chat.edit.hunk.action': inc(edits.hunks, a.outcome || 'unknown'); break;
        case 'copilot_chat.inline.done': inc(edits.inline, truthy(a.accepted) ? 'accepted' : 'rejected'); break;
        case 'copilot_chat.edit.survival':
          if (!truthy(a.did_branch_change)) {
            const source = typeof a.edit_source === 'string' && a.edit_source ? a.edit_source : 'unknown';
            survivalRaw.push({ source, delayMs: num(a.time_delay_ms), fourGram: num(a.survival_rate_four_gram), noRevert: num(a.survival_rate_no_revert) });
          }
          break;
        default: break;
      }
    }
    for (const a of aggregated) {
      const v = num(a.value);
      if (a.name === 'copilot_chat.lines_of_code.count') {
        const L = langEntry(a.attributes['copilot_chat.language_id'] || 'unknown');
        if (a.attributes.type === 'removed') { edits.linesRemoved += v; L.removed += v; } else { edits.linesAdded += v; L.added += v; }
      } else if (a.name === 'github.copilot.code.lines_added' || a.name === 'github.copilot.code.lines_removed') {
        // Copilot CLI / agent host: process-wide counters per model, without language or session attributes
        const L = langEntry(CLI_LANGUAGE);
        if (a.name.endsWith('removed')) { edits.linesRemoved += v; L.removed += v; } else { edits.linesAdded += v; L.added += v; }
      } else if (a.name === 'copilot_chat.edit.acceptance.count') {
        const src = a.attributes['copilot_chat.edit.source'] || 'unknown';
        const S = edits.bySource[src] || (edits.bySource[src] = { source: src, accepted: 0, rejected: 0 });
        const outcome = a.attributes['copilot_chat.edit.outcome'] === 'rejected' ? 'rejected' : 'accepted';
        S[outcome] += v;
        if (a.attributes['copilot_chat.language_id']) langEntry(a.attributes['copilot_chat.language_id'])[outcome] += v;
      }
    }
    // Fall back to hunk-level line counts when the lines_of_code metric is absent
    if (!edits.linesAdded && !edits.linesRemoved) {
      for (const l of logs) {
        if (l.name === 'copilot_chat.edit.hunk.action' && l.attributes.outcome === 'accepted') {
          edits.linesAdded += num(l.attributes.lines_added);
          edits.linesRemoved += num(l.attributes.lines_removed);
        }
      }
    }
    // One series per edit_source (the edit tool, e.g. apply_patch or replace_string): sources behave too differently to average together.
    const survivalBySource = Object.create(null);
    for (const s of survivalRaw) {
      const src = survivalBySource[s.source] || (survivalBySource[s.source] = { source: s.source, samples: 0, byDelay: {} });
      const e = src.byDelay[s.delayMs] || (src.byDelay[s.delayMs] = { delayMs: s.delayMs, n: 0, fourGram: 0, noRevert: 0 });
      src.samples++; e.n++; e.fourGram += s.fourGram; e.noRevert += s.noRevert;
    }
    edits.survival = Object.values(survivalBySource).sort((a, b) => b.samples - a.samples || a.source.localeCompare(b.source))
      .map(src => ({
        source: src.source,
        samples: src.samples,
        points: Object.values(src.byDelay).sort((a, b) => a.delayMs - b.delayMs)
          .map(e => ({ delayMs: e.delayMs, samples: e.n, avgFourGram: e.fourGram / e.n, avgNoRevert: e.noRevert / e.n })),
      }));
    edits.byLanguage = Object.values(edits.byLanguage).sort((a, b) => (b.added + b.removed + b.accepted) - (a.added + a.removed + a.accepted));
    edits.bySource = Object.values(edits.bySource).sort((a, b) => (b.accepted + b.rejected) - (a.accepted + a.rejected));

    // --- errors
    const errors = {};
    for (const r of logs.concat(spans)) if (r.attributes['error.type']) inc(errors, r.attributes['error.type']);

    // Keep app evidence from other conversations without including their activity in a filtered analysis.
    const sessions = listSessions(records, appServiceInstances(allRecords));
    const versions = {};
    for (const s of sessions) if (s.serviceVersion) inc(versions, s.serviceVersion);

    const result = {
      summary: {
        records: records.length - metricPoints.length + metricPointCount,
        logs: logs.length,
        spans: spans.length,
        lostSpans,
        metricExports: metricExportLines,
        metricPoints: metricPointCount,
        unknown,
        timeRange,
        sessions: sessions.filter(s => s.id !== NO_SESSION_ID && !s.empty).length,
        chatSessions: sessionStarts.length || (sessionCountMetric ? num(sessionCountMetric.value) : 0),
        llmCalls,
        inputTokens: inTok,
        outputTokens: outTok,
        toolCalls,
        toolFailures,
        linesAdded: edits.linesAdded,
        linesRemoved: edits.linesRemoved,
        cost: analyzeCost(records),
        versions,
      },
      sources: { llm: llmSource, tools: toolSource },
      sessions,
      llm: {
        byModel: Object.values(byModel).sort((a, b) => b.calls - a.calls),
        usageCalls,
        cacheReadTokens,
        cacheableInputTokens,
        cacheReadCalls,
        hasAggregateCacheUsage,
        finishReasons,
        errors: llmErrors,
        latency,
      },
      timeline: { bucketMs, buckets: timeline },
      tools: { list: toolList, errors: toolErrors },
      agent,
      capabilities: analyzeCapabilities(spans, logs, toolItems, aggregated, resolveName, agentName),
      interactions: analyzeInteractions(spans, logs),
      chatSessions: { byModel: chatSessionsByModel, byAgent: chatSessionsByAgent },
      edits,
      errors,
    };
    return opts.includeInventory === false ? result : Object.assign(result, analyzeInventoryRecords(records, aggregated));
  }

  /** Convenience: parse + analyze in one go. */
  function analyzeJsonl(text, options) {
    const parsed = parseJsonl(text);
    const result = analyze(parsed.records, options);
    result.summary.lines = parsed.lines;
    result.summary.parseErrors = parsed.errors.length;
    result.parseErrors = parsed.errors.slice(0, 50);
    return result;
  }

  function recordTimeRange(records) {
    let start = Infinity, end = -Infinity;
    for (const r of records) {
      for (const t of [r.time, r.start, r.end]) {
        if (Number.isFinite(t)) {
          if (t < start) start = t;
          if (t > end) end = t;
        }
      }
    }
    return Number.isFinite(start) ? { start, end } : undefined;
  }

  return { parseJsonl, parseJsonlStream, exportSessionJsonl, normalizeObject, aggregateMetrics, analyze, analyzeInventory, analyzeJsonl, analyzeSessionDetails, listSessions, NO_SESSION_ID, sessionResolver, analyzeCost, isAutoPlaceholder, fusionEvidence, toMs, resourceAttributes, serviceKey, sha256Hex, isNesModel, countDistribution, recordTimeRange, timelineBucketIndex };
});
