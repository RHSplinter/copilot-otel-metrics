/* Static dashboard: reads local JSONL files, runs the shared parser and renders all sections. */
(function () {
  'use strict';

  const { hbar, countBars, donut, columns, lines, table, statList, fmt, esc } = window.Charts;
  const $ = id => document.getElementById(id);

  const state = { records: [], parsed: null, sourceLabel: '', fileHandle: null, loadId: 0, loadController: null, sessions: [] };

  // ---------------------------------------------------------------------------
  // Loading
  // ---------------------------------------------------------------------------

  // Shows the loading indicator; returns a token so a slower, superseded load cannot overwrite a newer one.
  function startLoading(name, detail) {
    const id = ++state.loadId;
    if (state.loadController) state.loadController.abort();
    state.loadController = new AbortController();
    $('loadError').hidden = true;
    $('fileAccessNotice').hidden = true;
    $('empty').hidden = true;
    $('loadingTitle').textContent = name ? `Loading ${name}…` : 'Loading data…';
    $('loadingDetail').textContent = detail || '';
    $('loading').hidden = false;
    $('source').textContent = name ? `Loading ${name}…` : 'Loading…';
    $('reload').disabled = true;
    return id;
  }

  function stopLoading(id) {
    if (id !== state.loadId) return false;
    $('loading').hidden = true;
    $('reload').disabled = false;
    return true;
  }

  // Lets the browser paint the indicator before analysis.
  const nextPaint = () => new Promise(resolve => setTimeout(resolve, 0));

  function readData(stream, id, size) {
    return window.CopilotOtel.parseJsonlStream(stream, {
      signal: state.loadController.signal,
      onProgress({ bytes, lines }) {
        if (id !== state.loadId) return;
        const percent = size ? ` (${Math.min(100, bytes / size * 100).toFixed(0)}%)` : '';
        $('loadingDetail').textContent = `Read ${fmtBytes(bytes)}${size ? ' / ' + fmtBytes(size) : ''}${percent} · ${fmt(lines)} lines`;
      },
    });
  }

  function fileAccessNotice(message) {
    $('fileAccessNotice').textContent = message;
    $('fileAccessNotice').hidden = false;
  }

  async function restoreFile() {
    showEmpty();
    const id = state.loadId;
    try {
      if (!window.indexedDB) return;
      const handle = await window.FileAccess.restore();
      if (id !== state.loadId || !handle) return;
      state.fileHandle = handle;
      await loadFile(null, handle, false);
    } catch (error) {
      if (id === state.loadId) fileAccessNotice(`Unable to restore the previous file: ${error.message}. Use Open JSONL to select it.`);
    }
  }

  async function loadFile(file, handle = null, interactive = true) {
    const id = startLoading(handle ? handle.name : file.name);
    try {
      if (handle) {
        let permission = await handle.queryPermission({ mode: 'read' });
        if (id !== state.loadId) return;
        // Permission prompts require a user gesture, so startup only checks existing access.
        if (permission !== 'granted' && interactive) permission = await handle.requestPermission({ mode: 'read' });
        if (id !== state.loadId) return;
        if (permission !== 'granted') throw new Error('File access requires permission. Click Reload to reconnect, or use Open JSONL to select a file.');
        file = await handle.getFile();
        if (id !== state.loadId) return;
      }
      $('loadingDetail').textContent = `${fmtBytes(file.size)} (local file)`;
      const parsed = await readData(file.stream(), id, file.size);
      if (id !== state.loadId) return;
      $('loadingDetail').textContent = `Analyzing ${fmt(parsed.lines)} lines…`;
      await nextPaint();
      if (id !== state.loadId) return;
      state.fileHandle = handle;
      ingest(parsed, `${file.name} · ${fmtBytes(file.size)} (local file)`);
      stopLoading(id);
      if (window.indexedDB) {
        try {
          await window.FileAccess.remember(handle);
        } catch (error) {
          if (id === state.loadId) fileAccessNotice(`File loaded, but the startup file preference could not be saved: ${error.message}`);
        }
      } else if (handle) {
        fileAccessNotice('File loaded. Browser storage is unavailable; select the file again next time.');
      }
    } catch (error) {
      if (stopLoading(id)) showLoadError(error);
    }
  }

  async function openFile() {
    try {
      const [handle] = await window.showOpenFilePicker({ id: 'copilot-otel', multiple: false });
      await loadFile(null, handle);
    } catch (error) {
      if (error.name !== 'AbortError') showLoadError(error);
    }
  }

  async function reload() {
    if (state.fileHandle) {
      return loadFile(null, state.fileHandle);
    } else if (window.showOpenFilePicker) {
      return openFile();
    } else {
      $('loadError').textContent = state.parsed
        ? 'This browser requires you to select the loaded file again to read its current contents.'
        : 'Select an OTel export to load data.';
      $('loadError').hidden = false;
      $('fileInput').click();
    }
  }

  function showLoadError(error) {
    if (state.parsed) $('source').textContent = state.sourceLabel;
    else { showEmpty(); $('source').textContent = 'No data loaded'; }
    $('loadError').textContent = `Unable to load data: ${error.message}`;
    $('loadError').hidden = false;
  }

  function ingest(parsed, label) {
    $('loadError').hidden = true;
    state.parsed = parsed;
    state.records = state.parsed.records;
    state.sourceLabel = label;
    populateSessions();
    render();
  }

  function fmtBytes(n) {
    if (n > 1e9) return (n / 1e9).toFixed(1) + ' GB';
    if (n > 1e6) return (n / 1e6).toFixed(1) + ' MB';
    if (n > 1e3) return (n / 1e3).toFixed(1) + ' KB';
    return n + ' B';
  }

  function showEmpty() {
    $('loading').hidden = true;
    $('empty').hidden = false;
    $('content').hidden = true;
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  const dateTime = t => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const pct = v => (v === undefined ? '–' : (v * 100).toFixed(1) + '%');
  const secs = v => (v === undefined ? '–' : v < 1 ? Math.round(v * 1000) + ' ms' : v.toFixed(2) + ' s');
  const ms = v => (v === undefined ? '–' : v >= 1000 ? (v / 1000).toFixed(2) + ' s' : Math.round(v) + ' ms');

  function populateSessions() {
    const sel = $('sessionFilter');
    const current = sel.value;
    const sessions = window.CopilotOtel.listSessions(state.records);
    state.sessions = sessions;
    sel.innerHTML = '<option value="">All sessions (' + sessions.length + ')</option>' + sessions.map(s => {
      const where = s.repo && s.label !== s.repo ? s.repo + (s.branch ? ' @ ' + s.branch : '') : '';
      const tip = [s.label.length > 80 ? s.label : '', s.id, where, s.serviceName && s.serviceName + (s.serviceVersion ? ' ' + s.serviceVersion : ''), s.repos.length > 1 ? 'Repos: ' + s.repos.join(', ') : '', s.tags.length ? TAG_TIP.Fusion : ''].filter(Boolean).join('\n');
      const tags = s.tags.map(tag => `[${tag}] `).join('');
      const label = s.label.length > 80 ? s.label.slice(0, 79) + '…' : s.label;
      return `<option value="${esc(s.id)}" title="${esc(tip)}">${esc(tags)}${esc(label)}${s.first ? ' · ' + esc(dateTime(s.first)) : ''}</option>`;
    }).join('');
    if (sessions.some(s => s.id === current)) sel.value = current;
    renderSessionTags();
  }

  const TAG_TIP = {
    Fusion: 'Matched the validated OTel Fusion signature (a zero-duration chat auto span from the Copilot CLI/app) or a retired HydraFusion model name. Not an explicit Fusion flag; does not identify a pattern or tier.',
    legacy: 'Retired HydraFusion model name, recognized for historical exports only.',
  };
  const tagHtml = tag => {
    const legacy = / \(legacy\)$/.test(tag);
    return `<span class="tag ${legacy ? 'legacy' : 'fusion'}" title="${esc(legacy ? TAG_TIP.legacy : TAG_TIP[tag] || '')}">${esc(tag)}</span>`;
  };

  function renderSessionTags() {
    const s = (state.sessions || []).find(x => x.id === $('sessionFilter').value);
    $('sessionTags').innerHTML = s ? s.tags.map(tagHtml).join('') : '';
  }

  function render() {
    const a = window.CopilotOtel.analyze(state.records, { sessionId: $('sessionFilter').value || undefined });
    a.summary.lines = state.parsed.lines;
    a.summary.parseErrors = state.parsed.errors.length;
    window.__analysis = a; // handy for debugging in devtools

    $('empty').hidden = true;
    $('content').hidden = false;
    const s = a.summary;
    $('source').textContent = state.sourceLabel + (s.timeRange ? ` · ${dateTime(s.timeRange.start)} → ${dateTime(s.timeRange.end)}` : '');

    renderNotices(a);
    renderKpis(a);
    renderFusion(a);
    renderTimeline(a);
    renderLlm(a);
    renderTools(a);
    renderAgent(a);
    renderCapabilities(a);
    renderEdits(a);
    renderInventory(a);
    renderExplorer();
  }

  function renderNotices(a) {
    const s = a.summary;
    const notes = [];
    if (s.lostSpans && !s.spans) {
      notes.push(`<div class="notice"><b>${fmt(s.lostSpans)} span records are empty <code>{}</code>.</b> The Copilot Chat file exporter cannot serialize SDK spans (circular reference — <a href="https://github.com/microsoft/vscode/issues/319993" target="_blank" rel="noopener">microsoft/vscode#319993</a>), so per-span trace trees, durations and captured content are unavailable. This dashboard uses log events and metrics instead. Enable <code>github.copilot.chat.otel.dbSpanExporter.enabled</code> or an OTLP exporter for full traces.</div>`);
    }
    if (s.parseErrors) notes.push(`<div class="notice">${s.parseErrors} line(s) could not be parsed as JSON.</div>`);
    if (s.unknown) notes.push(`<div class="notice info">${s.unknown} record(s) have an unrecognized shape; see the record explorer.</div>`);
    if (!s.contentCaptured) notes.push('<div class="notice info">Prompt/response content is not present (<code>captureContent</code> off or lost with spans). Only metadata is shown.</div>');
    $('notices').innerHTML = notes.join('');
  }

  function kpi(label, value, sub) {
    return `<div class="kpi"><div class="label">${esc(label)}</div><div class="value">${esc(value)}</div>${sub ? `<div class="sub">${esc(sub)}</div>` : ''}</div>`;
  }

  function renderKpis(a) {
    const s = a.summary;
    const editsAcc = a.edits.bySource.reduce((t, x) => t + x.accepted, 0);
    const editsRej = a.edits.bySource.reduce((t, x) => t + x.rejected, 0);
    $('kpis').innerHTML = [
      kpi('Chat sessions', fmt(s.chatSessions), `${s.sessions} window/CLI session(s)`),
      kpi('Agent invocations', fmt(a.agent.invocations), a.agent.avgTurnsPerInvocation ? `${a.agent.avgTurnsPerInvocation.toFixed(1)} turns avg` : ''),
      kpi('LLM calls', fmt(s.llmCalls), `${Object.keys(a.llm.byModel).length} model(s)`),
      kpi('Input tokens', fmt(s.inputTokens), s.llmCalls ? `${fmt(s.inputTokens / s.llmCalls, 0)} per call` : ''),
      kpi('Output tokens', fmt(s.outputTokens), s.llmCalls ? `${fmt(s.outputTokens / s.llmCalls, 0)} per call` : ''),
      kpi('Tool calls', fmt(s.toolCalls), s.toolCalls ? `${pct((s.toolCalls - s.toolFailures) / s.toolCalls)} success` : ''),
      kpi('Lines added / removed', `+${fmt(s.linesAdded)} / −${fmt(s.linesRemoved)}`, 'accepted agent edits'),
      kpi('Edit acceptance', editsAcc + editsRej ? pct(editsAcc / (editsAcc + editsRej)) : '–', `${fmt(editsAcc)} accepted · ${fmt(editsRej)} rejected`),
    ].join('');
  }

  // ---------------------------------------------------------------------------
  // Copilot Fusion (OTel signature)
  // ---------------------------------------------------------------------------

  const FUSION_STATUS = {
    signature: 'Fusion detected by OTel signature',
    legacy: 'Fusion detected by legacy model name (historical export)',
    auto: 'Auto observed',
    insufficient: 'Insufficient evidence',
  };
  const FUSION_PAGE = { invocations: 20, calls: 50 };
  const NOT_EXPORTED = 'Not exported';
  const fusionView = { data: null, invocations: FUSION_PAGE.invocations, calls: {} };

  const opt = (v, f) => (v === undefined || v === null ? 'Unavailable' : f ? f(v) : fmt(v));
  const modelPair = (req, res) => (req && res && req !== res ? `${req} → ${res}` : req || res || 'unknown');
  const source = r => `${r.source === 'event' ? 'event' : 'span'}${r.line ? ' · line ' + r.line : ''}${r.spanId ? ' · ' + r.spanId : ''}${r.nestedUnder ? ' · nested under ' + r.nestedUnder : ''}`;

  function tableHtml(cols, rows, cls) {
    const head = '<tr>' + cols.map(c => `<th class="${c.num ? 'num' : ''}">${esc(c.label)}</th>`).join('') + '</tr>';
    const body = rows.map((r, n) => '<tr>' + cols.map(c => `<td class="${c.num ? 'num' : ''}">${esc(c.value(r, n))}</td>`).join('') + '</tr>').join('');
    return `<table class="${cls || ''}"><thead>${head}</thead><tbody>${body}</tbody></table>`;
  }

  function clearFusion() {
    fusionView.data = null;
    fusionView.open = null;
    $('fusionPanel').hidden = true;
    for (const id of ['fusionStatus', 'fusionNotes', 'fusionSummary', 'fusionModels', 'fusionExported', 'fusionInvocations']) $(id).innerHTML = '';
  }

  function renderFusion(a) {
    const f = a.fusion;
    clearFusion();
    if (!f || !f.detected) return;
    fusionView.data = f;
    fusionView.invocations = FUSION_PAGE.invocations;
    fusionView.calls = {};
    $('fusionPanel').hidden = false;
    $('fusionStatus').innerHTML = esc(FUSION_STATUS[f.status] || f.status);

    const ev = f.evidence.map(e => `${e.kind === 'signature' ? 'chat auto span' : `${e.variant} model name`} (line ${e.line}${e.spanId ? ', span ' + e.spanId : ''})`);
    const intro = f.status === 'signature'
      ? 'This session contains a zero-duration <code>chat auto</code> span without usage or response model from the Copilot CLI/app harness. That signature was validated as a high-precision Fusion indicator; it is not an explicit Fusion flag and does not identify a pattern or tier.'
      : 'This session uses a retired HydraFusion model name. This compatibility match applies to historical exports only and is not evidence of a current Fusion run.';
    const notes = [`<div class="notice info">${intro} Model order, handoffs and Auto timing are shown as observed activity, not as roles or a named pattern.</div>`];
    if (ev.length) notes.push(`<div class="muted">Evidence: ${esc(ev.join('; '))}${f.signatureRecords + f.legacyVariants.length > ev.length ? ' …' : ''}</div>`);
    if (f.warnings.length) notes.push('<ul class="fusion-warnings">' + f.warnings.map(w => `<li>${esc(w)}</li>`).join('') + '</ul>');
    $('fusionNotes').innerHTML = notes.join('');

    const t = f.totals, sh = f.shape;
    const fr = Object.entries(f.finishReasons).sort((x, y) => y[1] - x[1]).map(([k, n]) => `${k} ×${n}`).join(', ');
    statList($('fusionSummary'), [
      ['Evidence status', FUSION_STATUS[f.status] || f.status],
      ['Signature records', fmt(f.signatureRecords)],
      ['Legacy variants (historical)', f.legacyVariants.join(', ') || 'None'],
      ['Selection mode', f.selectionMode === 'auto' ? 'Auto (chat auto span recorded)' : 'Unknown'],
      ['Named pattern', f.pattern ? f.pattern.join(', ') : NOT_EXPORTED],
      ['Participant roles', f.roles ? f.roles.join(', ') : NOT_EXPORTED],
      ['Winner / selection rationale', NOT_EXPORTED],
      ['Concrete model calls', fmt(t.concreteCalls)],
      ['Auto placeholder records', `${fmt(t.autoRecords)} (excluded from call totals)`],
      ['Input tokens', opt(t.inputTokens)],
      ['Output tokens', opt(t.outputTokens)],
      ['nano AIU (github.copilot.nano_aiu)', opt(t.nanoAiu)],
      ['Summed call latency', opt(t.durationMs, ms)],
      ['Errors', fmt(t.errors)],
      ['Calls without recorded usage', fmt(t.callsMissingUsage)],
      ['Finish reasons', fr || 'Unavailable'],
      ['Invocations', fmt(sh.invocations)],
      ['Model handoffs within an invocation', `${fmt(sh.handoffInvocations)} invocation(s)`],
      ['Model switches between invocations', fmt(sh.switchesBetweenInvocations)],
      ['Interactions (explicit IDs)', fmt(sh.interactions)],
    ]);

    $('fusionModels').innerHTML = '<h3>Observed models</h3>' + (f.models.length ? tableHtml([
      { label: 'Requested', value: m => m.requestModel || 'Unavailable' },
      { label: 'Responded', value: m => m.responseModel || 'Unavailable' },
      { label: 'Calls', num: true, value: m => fmt(m.calls) },
      { label: 'Input', num: true, value: m => opt(m.inputTokens) },
      { label: 'Output', num: true, value: m => opt(m.outputTokens) },
      { label: 'nano AIU', num: true, value: m => opt(m.nanoAiu) },
      { label: 'Latency', num: true, value: m => opt(m.durationMs, ms) },
      { label: 'Errors', num: true, value: m => fmt(m.errors) },
    ], f.models) : window.Charts.none('No concrete model calls recorded'));

    $('fusionExported').innerHTML = '<h3>Explicitly exported Fusion metadata</h3>' + (f.exported.length
      ? tableHtml([{ label: 'Attribute', value: e => e.key }, { label: 'Values', value: e => e.values.join(', ') }], f.exported)
      : window.Charts.none('Not exported (no pattern, variant, role or winner attributes in this session)'));

    renderFusionInvocations();
  }

  function invocationHtml(g, i) {
    const limit = fusionView.calls[i] || FUSION_PAGE.calls;
    const runs = g.modelRuns.map(r => `${r.model} ×${r.count}`).join(' → ') || 'no concrete calls';
    const title = g.linked
      ? `${g.agentName} · ${g.start ? dateTime(g.start) : 'start unavailable'} · span ${g.spanId}`
      : 'Not linked to an invoke_agent span';
    const badges = [
      g.handoff ? '<span class="tag">model handoff within invocation</span>' : '',
      g.auto.length ? `<span class="tag auto">${fmt(g.auto.length)} Auto placeholder(s)</span>` : '',
    ].join('');
    const meta = [
      ['Calls', `${fmt(g.calls.length)} concrete`],
      ['Observed sequence', runs],
      ['Turn attribution', g.turnAttribution === 'recorded' ? 'Recorded (distinct turn IDs)' : 'Unavailable: turn IDs missing or repeated; chronological order only'],
      ['Interaction IDs', g.interactionIds.join(', ') || 'Unavailable'],
      ['Invocation tokens (in / out)', `${opt(g.inputTokens)} / ${opt(g.outputTokens)}`],
      ['Recorded turn count', opt(g.turnCount)],
      ['Tools in this invocation (context only, not attributed to a model call)', g.tools.map(x => `${x.name} ×${x.calls}`).join(', ') || 'None recorded'],
      ['Source', g.linked ? `span · line ${g.line} · ${g.spanId}` : 'Unavailable'],
    ];
    const calls = g.calls.slice(0, limit);
    const callTable = g.calls.length ? tableHtml([
      { label: '#', num: true, value: (c, n) => n + 1 },
      { label: 'Start', value: c => (c.start ? new Date(c.start).toLocaleTimeString() : 'Unavailable') },
      { label: 'Duration', num: true, value: c => opt(c.durationMs, ms) },
      { label: 'Operation', value: c => c.operation },
      { label: 'Request type', value: c => c.requestType || 'Unavailable' },
      { label: 'Requested', value: c => c.requestModel || 'Unavailable' },
      { label: 'Responded', value: c => c.responseModel || 'Unavailable' },
      { label: 'Finish reason', value: c => c.finishReasons.join(', ') || 'Unavailable' },
      { label: 'Input', num: true, value: c => opt(c.inputTokens) },
      { label: 'Output', num: true, value: c => opt(c.outputTokens) },
      { label: 'Cache read', num: true, value: c => opt(c.cacheReadTokens) },
      { label: 'nano AIU', num: true, value: c => opt(c.nanoAiu) },
      { label: 'Error', value: c => c.error || '' },
      { label: 'Recorded turn ID', value: c => c.turnId ?? 'Unavailable' },
      { label: 'Source', value: source },
    ], calls, 'fusion-calls') : window.Charts.none('No concrete model calls');
    const more = g.calls.length > limit
      ? `<button type="button" class="more" data-more="calls:${i}">Show more calls (${fmt(g.calls.length - limit)} remaining)</button>` : '';
    const autoTable = g.auto.length ? '<h4>Auto selection/placeholder records <span class="muted">zero duration, no usage or response model; not model calls and not matched to concrete calls</span></h4>' + tableHtml([
      { label: 'Start', value: c => (c.start ? new Date(c.start).toLocaleTimeString() : 'Unavailable') },
      { label: 'Requested', value: c => c.requestModel },
      { label: 'Recorded turn ID', value: c => c.turnId ?? 'Unavailable' },
      { label: 'Interaction ID', value: c => c.interactionId || 'Unavailable' },
      { label: 'Source', value: source },
    ], g.auto, 'fusion-auto') : '';
    return `<details class="fusion-invocation" data-inv="${i}"${fusionView.open && fusionView.open.has(i) ? ' open' : ''}>` +
      `<summary>${esc(title)} · ${esc(runs)} ${badges}</summary>` +
      '<div class="stat-list">' + meta.map(([k, v]) => `<div>${esc(k)}</div><div>${esc(v)}</div>`).join('') + '</div>' +
      callTable + more + autoTable + '</details>';
  }

  function renderFusionInvocations() {
    const f = fusionView.data;
    if (!f) return;
    const shown = f.invocations.slice(0, fusionView.invocations);
    const more = f.invocations.length > shown.length
      ? `<button type="button" class="more" data-more="invocations">Show more invocations (${fmt(f.invocations.length - shown.length)} remaining)</button>` : '';
    $('fusionInvocations').innerHTML = (shown.map(invocationHtml).join('') || window.Charts.none('No model calls recorded')) + more;
  }

  // "Show more" buttons re-render the list, keeping expanded invocations open.
  $('fusionInvocations').addEventListener('click', e => {
    const btn = e.target && (e.target.closest ? e.target.closest('button[data-more]') : e.target);
    const more = btn && btn.getAttribute && btn.getAttribute('data-more');
    if (!more || !fusionView.data) return;
    const container = $('fusionInvocations');
    fusionView.open = new Set(container.querySelectorAll ? [...container.querySelectorAll('details[open]')].map(d => Number(d.getAttribute('data-inv'))) : []);
    if (more === 'invocations') fusionView.invocations += FUSION_PAGE.invocations;
    else {
      const i = Number(more.split(':')[1]);
      fusionView.open.add(i);
      fusionView.calls[i] = (fusionView.calls[i] || FUSION_PAGE.calls) + FUSION_PAGE.calls * 4;
    }
    renderFusionInvocations();
  });

  function renderTimeline(a) {
    const bucketMs = a.timeline.bucketMs;
    const label = bucketMs >= 86400e3 ? `${bucketMs / 86400e3} day` : bucketMs >= 3600e3 ? `${bucketMs / 3600e3} hour` : `${bucketMs / 60e3} min`;
    $('bucketLabel').textContent = bucketMs ? `per ${label}` : '';
    columns($('timeline'), a.timeline.buckets, [
      { key: 'llmCalls', label: 'LLM calls', color: 'var(--c1)' },
      { key: 'toolCalls', label: 'Tool calls', color: 'var(--c2)' },
    ], {
      line: { key: 'inputTokens', label: 'Input tokens (right axis)', color: 'var(--c5)' },
      formatX: t => dateTime(t),
      formatTick: t => (bucketMs >= 86400e3 ? new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : dateTime(t)),
      empty: 'No timestamped events',
    });
  }

  function renderLlm(a) {
    $('llmSource').textContent = 'from ' + a.sources.llm;
    const models = a.llm.byModel;
    hbar($('tokensByModel'), models.map(m => ({
      label: m.model,
      values: [m.inputTokens, m.outputTokens],
      text: `<span class="sub-val">${esc(fmt(m.inputTokens))} in</span><span class="sub-val">${esc(fmt(m.outputTokens))} out${m.inputTokens ? ` · ${esc(pct(m.outputTokens / m.inputTokens))}` : ''}</span>`,
    })), [{ label: 'Input tokens', color: 'var(--c1)' }, { label: 'Output tokens', color: 'var(--c3)' }], { independent: true });
    donut($('callsByModel'), models.map(m => ({ label: m.model, value: m.calls })));
    countBars($('finishReasons'), a.llm.finishReasons, { color: 'var(--c3)', empty: 'No finish reasons recorded' });
    countBars($('errors'), a.errors, { color: 'var(--c6)', empty: 'No errors 🎉' });
    table($('latency'), [
      { key: 'model', label: 'Model' },
      { key: 'calls', label: 'Calls', num: true },
      { key: 'avgDurationS', label: 'Avg duration', num: true, render: r => secs(r.avgDurationS) },
      { key: 'maxDurationS', label: 'Max', num: true, render: r => secs(r.maxDurationS) },
      { key: 'avgTtftS', label: 'Avg time to first token', num: true, render: r => secs(r.avgTtftS) },
    ], a.llm.latency, { empty: 'No latency metrics (gen_ai.client.operation.duration)' });
  }

  function renderTools(a) {
    $('toolSource').textContent = 'from ' + a.sources.tools;
    const list = a.tools.list;
    hbar($('toolCalls'), list.map(t => ({ label: t.name, values: [t.calls - t.failures, t.failures] })),
      [{ label: 'Succeeded', color: 'var(--c3)' }, { label: 'Failed', color: 'var(--c6)' }], { empty: 'No tool calls' });
    table($('toolTable'), [
      { key: 'name', label: 'Tool', render: r => `<code>${esc(r.name)}</code>` },
      { key: 'calls', label: 'Calls', num: true },
      { key: 'successRate', label: 'Success', num: true, render: r => `<span class="${r.successRate < 0.9 ? 'pill-bad' : 'pill-ok'}">${pct(r.successRate)}</span>` },
      { key: 'avgMs', label: 'Avg', num: true, render: r => ms(r.avgMs) },
      { key: 'maxMs', label: 'Max', num: true, render: r => ms(r.maxMs) },
      { key: 'totalMs', label: 'Total time', num: true, render: r => ms(r.totalMs) },
    ], list, { empty: 'No tool calls' });
  }

  function renderAgent(a) {
    const g = a.agent;
    statList($('agentStats'), [
      ['Invocations', fmt(g.invocations)],
      ['Avg duration', secs(g.avgInvocationS)],
      ['Longest', secs(g.maxInvocationS)],
      ['Avg LLM turns / invocation', g.avgTurnsPerInvocation === undefined ? '–' : g.avgTurnsPerInvocation.toFixed(2)],
      ['Agent turns (events)', fmt(g.turnEvents)],
      ['Avg input tokens / turn', fmt(g.avgInputTokensPerTurn, 0)],
      ['Avg output tokens / turn', fmt(g.avgOutputTokensPerTurn, 0)],
      ...Object.entries(g.byAgent).map(([k, v]) => [`Invocations · ${k}`, fmt(v)]),
    ]);
    const perTurn = Object.entries(g.toolCallsPerTurn).sort((x, y) => Number(x[0]) - Number(y[0])).map(([k, v]) => ({ label: `${k} tool call${k === '1' ? '' : 's'}`, values: [v] }));
    hbar($('toolsPerTurn'), perTurn, [{ label: 'turns', color: 'var(--c2)' }], { empty: 'No copilot_chat.agent.turn events' });
    donut($('chatSessions'), Object.entries(a.chatSessions.byModel).map(([label, value]) => ({ label, value })), { empty: 'No copilot_chat.session.start events' });
  }

  function renderEdits(a) {
    const e = a.edits;
    hbar($('editsByLanguage'), e.byLanguage.map(l => ({ label: l.language, values: [l.added, l.removed], text: `+${fmt(l.added)} / −${fmt(l.removed)}` })),
      [{ label: 'Lines added', color: 'var(--c3)' }, { label: 'Lines removed', color: 'var(--c6)' }], { empty: 'No copilot_chat.lines_of_code.count metric' });

    const rows = e.bySource.map(s => ({ label: s.source, values: [s.accepted, s.rejected], text: `${pct(s.accepted / ((s.accepted + s.rejected) || 1))} accepted` }));
    const extra = [];
    if (Object.keys(e.inline).length) extra.push(['Inline chat (events)', `${fmt(e.inline.accepted || 0)} accepted · ${fmt(e.inline.rejected || 0)} rejected`]);
    if (Object.keys(e.feedback).length) extra.push(['File-level agent edits (events)', `${fmt(e.feedback.accepted || 0)} accepted · ${fmt(e.feedback.rejected || 0)} rejected`]);
    if (Object.keys(e.hunks).length) extra.push(['Hunks (events)', `${fmt(e.hunks.accepted || 0)} accepted · ${fmt(e.hunks.rejected || 0)} rejected`]);
    const el = $('editOutcomes');
    el.innerHTML = '<div id="editOutcomeBars"></div><div id="editOutcomeStats" style="margin-top:14px"></div>';
    hbar($('editOutcomeBars'), rows, [{ label: 'Accepted', color: 'var(--c3)' }, { label: 'Rejected', color: 'var(--c6)' }], { empty: 'No copilot_chat.edit.acceptance.count metric' });
    if (extra.length) statList($('editOutcomeStats'), extra);

    const label = d => (d >= 60000 ? d / 60000 + ' min' : d / 1000 + ' s');
    lines($('survival'), e.survival.map(s => ({ label: label(s.delayMs), values: [s.avgFourGram, s.avgNoRevert] })),
      [{ label: '4-gram survival', color: 'var(--c1)' }, { label: 'No-revert survival', color: 'var(--c3)' }],
      { percent: true, min: Math.min(0.5, ...e.survival.map(s => Math.min(s.avgFourGram, s.avgNoRevert))), max: 1, empty: 'No copilot_chat.edit.survival events' });

    const fb = Object.entries(e.userFeedback).map(([label, value]) => ({ label: label === 'positive' ? '👍 positive' : label === 'negative' ? '👎 negative' : label, value, color: label === 'positive' ? 'var(--c3)' : label === 'negative' ? 'var(--c6)' : undefined }));
    const actionColors = ['var(--c1)', 'var(--c2)', 'var(--c4)', 'var(--c5)', 'var(--c7)', 'var(--c8)'];
    const ua = Object.entries(e.userActions).map(([label, value], i) => ({ label: `action: ${label}`, value, color: actionColors[i % actionColors.length] }));
    donut($('feedback'), fb.concat(ua), { empty: 'No feedback or user actions recorded' });
  }

  const FULL_SPANS_HINT = 'only in full-span exports (Copilot CLI / VS Code agent host)';
  const badge = (text, cls) => ` <span class="tag ${cls || ''}">${esc(text)}</span>`;

  function renderCapabilities(a) {
    const c = a.capabilities;
    $('capContext').textContent = c.contextConversations ? `${fmt(c.contextConversations)} conversation(s) with a capability snapshot` : '';

    table($('capAgents'), [
      { key: 'name', label: 'Agent', render: r => esc(r.name) + (r.subagent ? badge('subagent') : '') + (r.custom ? badge('custom', 'custom') : '') },
      { key: 'count', label: 'Invocations', num: true },
      { key: 'avgMs', label: 'Avg duration', num: true, render: r => ms(r.avgMs) },
      { key: 'turns', label: 'Turns', num: true, render: r => fmt(r.turns || undefined) },
      { key: 'inputTokens', label: 'Tokens in / out', num: true, render: r => `${esc(fmt(r.inputTokens))} / ${esc(fmt(r.outputTokens))}` },
      { key: 'cost', label: 'Cost', num: true, render: r => fmt(r.cost || undefined) },
      { key: 'failures', label: 'Failed', num: true },
    ], c.agents, { empty: `No invoke_agent spans (${FULL_SPANS_HINT})` });
    countBars($('llmByAgent'), c.llmCallsByAgent, { color: 'var(--c4)', label: 'LLM calls', empty: 'No chat spans with gen_ai.agent.name' });

    const used = c.skills.filter(s => s.count);
    const unused = c.skills.filter(s => !s.count);
    table($('capSkills'), [
      { key: 'name', label: 'Skill', render: r => `<code>${esc(r.name)}</code>` },
      { key: 'count', label: 'Invocations', num: true },
      { key: 'avgMs', label: 'Avg', num: true, render: r => ms(r.avgMs) },
      { key: 'failures', label: 'Failed', num: true },
      { key: 'availableIn', label: 'Loaded in', num: true, render: r => (r.availableIn ? `${fmt(r.availableIn)} conv.` : '–') },
    ], used, { empty: c.skills.length ? 'No skill invocations' : `No skill data (${FULL_SPANS_HINT})` });
    $('capSkillsUnused').innerHTML = unused.length
      ? `<div class="muted sub-head">Loaded but never invoked (${unused.length})</div><div class="attrs">${unused.map(s => `<span class="attr" title="${esc(`loaded in ${s.availableIn} conversation(s)`)}">${esc(s.name)}</span>`).join('')}</div>`
      : '';

    const serverName = s => (s.resolved ? esc(s.name) : `<code title="${esc('sha256 ' + s.id + ' — add the server to a local MCP config to resolve it')}">${esc(s.name)}</code>`);
    table($('capMcp'), [
      { key: 'name', label: 'MCP server', render: serverName },
      { key: 'calls', label: 'Tool calls', num: true },
      { key: 'failures', label: 'Failed', num: true },
      { key: 'avgMs', label: 'Avg', num: true, render: r => ms(r.avgMs) },
      { key: 'tools', label: 'Tools used', num: true, render: r => fmt(r.tools.length) },
      { key: 'availableIn', label: 'Loaded in', num: true, render: r => (r.availableIn ? `${fmt(r.availableIn)} conv.` : '–') },
    ], c.mcp.servers, { empty: `No MCP servers or MCP tool calls (${FULL_SPANS_HINT})` });
    const conn = c.mcp.connections;
    const connTotal = Object.values(conn).reduce((s, v) => s + v, 0);
    $('mcpConnections').innerHTML = connTotal
      ? `<div class="muted sub-head">Server connections: ${Object.entries(conn).map(([k, v]) => `${esc(k)} ${esc(fmt(v))}`).join(' · ')}${conn.failure ? ` <span class="pill-bad">${esc(pct(conn.failure / connTotal))} failed</span>` : ''}</div>`
      : '';
    const mcpTools = c.mcp.servers.flatMap(s => s.tools.map(t => ({ label: `${s.name}/${t.name}`, values: [t.calls - t.failures, t.failures] })))
      .sort((x, y) => (y.values[0] + y.values[1]) - (x.values[0] + x.values[1])).slice(0, 15);
    hbar($('mcpTools'), mcpTools, [{ label: 'Succeeded', color: 'var(--c3)' }, { label: 'Failed', color: 'var(--c6)' }], { empty: 'No MCP tool calls' });

    table($('capCustomAgents'), [
      { key: 'name', label: 'Custom agent' },
      { key: 'invocations', label: 'Invocations', num: true },
      { key: 'availableIn', label: 'Loaded in', num: true, render: r => `${fmt(r.availableIn)} conv.` },
    ], c.customAgents, { empty: `No custom agents (${FULL_SPANS_HINT})` });

    hbar($('permissions'), c.permissions.map(p => ({ label: p.kind, values: [p.approved, p.denied, p.other] })),
      [{ label: 'Approved', color: 'var(--c3)' }, { label: 'Denied', color: 'var(--c6)' }, { label: 'Other', color: 'var(--c5)' }],
      { empty: `No permission requests (${FULL_SPANS_HINT})` });

    table($('capTimings'), [
      { key: 'name', label: 'Phase', render: r => `<code>${esc(r.name)}</code>` },
      { key: 'count', label: 'Sessions', num: true },
      { key: 'avgMs', label: 'Avg', num: true, render: r => ms(r.avgMs) },
      { key: 'maxMs', label: 'Max', num: true, render: r => ms(r.maxMs) },
    ], c.startupTimings, { empty: `No session.timing.* spans (${FULL_SPANS_HINT})` });
  }

  function attrChips(attrs) {
    return '<div class="attrs">' + attrs.map(x => `<span class="attr" title="${esc(x.type + ' · e.g. ' + x.samples.join(' | '))}">${esc(x.key)}</span>`).join('') + '</div>';
  }

  function renderInventory(a) {
    const s = a.summary;
    donut($('recordTypes'), [
      { label: 'Log records (events)', value: s.logs, color: 'var(--c1)' },
      { label: 'Metric export batches', value: s.metricExports, color: 'var(--c2)' },
      { label: 'Spans', value: s.spans, color: 'var(--c3)' },
      { label: 'Empty {} (lost spans)', value: s.lostSpans, color: 'var(--c5)' },
      { label: 'Unrecognized', value: s.unknown, color: 'var(--c6)' },
    ], { center: fmt(s.lines) + ' lines' });
    table($('resourceAttrs'), [
      { key: 'key', label: 'Resource attribute', render: r => `<code>${esc(r.key)}</code>` },
      { key: 'values', label: 'Values', render: r => r.values.map(v => `<code>${esc(v)}</code>`).join('<br>') },
    ], Object.entries(a.resourceAttributes).map(([key, values]) => ({ key, values })));
    table($('eventCatalog'), [
      { key: 'name', label: 'Event name', render: r => `<code>${esc(r.name)}</code>` },
      { key: 'count', label: 'Count', num: true },
      { key: 'attributes', label: 'Attributes (hover for samples)', render: r => attrChips(r.attributes.filter(x => x.key !== 'event.name')) },
    ], a.catalogs.events, { empty: 'No log records' });
    table($('metricCatalog'), [
      { key: 'name', label: 'Metric', render: r => `<code>${esc(r.name)}</code>${r.description ? `<div class="muted">${esc(r.description)}</div>` : ''}` },
      { key: 'type', label: 'Type' },
      { key: 'unit', label: 'Unit', render: r => `<code>${esc(r.unit)}</code>` },
      { key: 'series', label: 'Series', num: true },
      { key: 'total', label: 'Total (latest cumulative)', num: true, render: r => (r.total && typeof r.total === 'object' ? `n=${fmt(r.total.count)} · sum=${fmt(r.total.sum)}${r.total.count ? ` · avg=${fmt(r.total.sum / r.total.count)}` : ''}` : fmt(r.total)) },
      { key: 'attributes', label: 'Attributes', render: r => attrChips(r.attributes) },
    ], a.catalogs.metrics, { empty: 'No metrics' });
    table($('spanCatalog'), [
      { key: 'name', label: 'Span (operation)', render: r => `<code>${esc(r.name)}</code>` },
      { key: 'count', label: 'Count', num: true },
      { key: 'avgMs', label: 'Avg duration', num: true, render: r => ms(r.avgMs) },
      { key: 'attributes', label: 'Attributes', render: r => attrChips(r.attributes) },
    ], a.catalogs.spans, { empty: s.lostSpans ? `No usable spans — ${s.lostSpans} span records were written as {}` : 'No spans' });
    table($('sessions'), [
      { key: 'id', label: 'session.id', render: r => `<code>${esc(r.id)}</code>` },
      { key: 'serviceVersion', label: 'Copilot Chat version' },
      { key: 'first', label: 'First record', render: r => (r.first ? esc(dateTime(r.first)) : '–') },
      { key: 'last', label: 'Last record', render: r => (r.last ? esc(dateTime(r.last)) : '–') },
      { key: 'records', label: 'Records', num: true },
    ], a.sessions);
  }

  function renderExplorer() {
    const kind = $('kindFilter').value;
    const q = $('textFilter').value.trim().toLowerCase();
    const sessionId = $('sessionFilter').value;
    const sessionOf = sessionId && window.CopilotOtel.sessionResolver(state.records);
    const matches = [];
    for (const r of state.records) {
      if (kind && r.kind !== kind) continue;
      if (sessionId && r.resource && sessionOf(r) !== sessionId) continue;
      if (q && !JSON.stringify(r).toLowerCase().includes(q)) continue;
      matches.push(r);
      if (matches.length >= 200) break;
    }
    $('explorerCount').textContent = matches.length >= 200 ? 'showing first 200 matches' : `${matches.length} match(es)`;
    $('explorer').innerHTML = matches.map(r => {
      const t = r.time || r.end || r.start;
      const name = r.kind === 'lostSpan' ? '{}' : r.name || '';
      return `<details class="rec"><summary><span class="k">${esc(r.kind)}</span><span class="t">${t ? esc(new Date(t).toISOString().replace('T', ' ').slice(0, 19)) : 'line ' + r.line}</span><span>${esc(name)}</span></summary><pre>${esc(JSON.stringify(r, null, 2))}</pre></details>`;
    }).join('') || window.Charts.none('No matching records');
  }

  // ---------------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------------

  $('sessionFilter').addEventListener('change', () => { renderSessionTags(); render(); });
  $('kindFilter').addEventListener('change', renderExplorer);
  let debounce;
  $('textFilter').addEventListener('input', () => { clearTimeout(debounce); debounce = setTimeout(renderExplorer, 200); });
  $('openFile').addEventListener('click', () => {
    if (window.showOpenFilePicker) return openFile();
    $('fileInput').click();
  });
  $('fileInput').addEventListener('change', e => {
    if (e.target.files[0]) loadFile(e.target.files[0]);
    e.target.value = '';
  });
  $('reload').addEventListener('click', reload);
  document.addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('dragging'); });
  document.addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
  document.addEventListener('drop', async e => {
    e.preventDefault();
    document.body.classList.remove('dragging');
    const file = e.dataTransfer.files[0];
    const item = e.dataTransfer.items && e.dataTransfer.items[0];
    if (file) {
      try {
        const handle = item && item.getAsFileSystemHandle ? await item.getAsFileSystemHandle() : null;
        await loadFile(handle ? null : file, handle);
      } catch (error) {
        showLoadError(error);
      }
    }
  });

  restoreFile();
})();
