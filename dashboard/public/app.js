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
    Fusion: 'Copilot Fusion session',
    legacy: 'Uses the retired HydraFusion model name',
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
  // Copilot Fusion
  // ---------------------------------------------------------------------------

  const FUSION_PAGE = { invocations: 20, calls: 50, modelRuns: 12 };
  const fusionView = { data: null, invocations: FUSION_PAGE.invocations, calls: {}, colors: new Map() };

  const dash = (v, f) => (v === undefined || v === null ? '–' : f ? f(v) : fmt(v));
  const asCredits = v => v === undefined ? undefined : v / 1e9;
  const credits = v => fmt(asCredits(v));
  const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
  const estimatedCost = v => {
    const amount = asCredits(v) * 0.01;
    return amount > 0 && amount < 0.01 ? '<$0.01' : usd.format(amount);
  };
  const clock = t => t === undefined ? '–' : new Date(t).toLocaleTimeString();
  const requestTime = t => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const callModel = c => c.requestModel || c.responseModel || 'unknown';
  const colorOf = m => fusionView.colors.get(m) || 'var(--muted)';
  const swatch = m => `<i class="swatch" style="background:${colorOf(m)}"></i>`;

  const FINISH_LABELS = new Map([
    ['stop', 'Stopped'], ['tool_calls', 'Requested tools'], ['length', 'Token limit reached'], ['content_filter', 'Content filtered'],
  ]);
  const isCancellation = v => /^(?:canceled|cancelled)(?:error)?$/i.test(v || '');
  function executionResult({ finishReasons, error, statusCode }) {
    if (isCancellation(error) || finishReasons.some(isCancellation)) return 'Cancelled';
    if (error || finishReasons.includes('error')) return 'Failed';
    if (finishReasons.length) return [...new Set(finishReasons.map(r => FINISH_LABELS.get(r) || r))].join(', ');
    return statusCode === 1 ? 'Completed' : 'Not recorded';
  }

  function tableHtml(cols, rows, cls) {
    const head = '<tr>' + cols.map(c => `<th class="${c.num ? 'num' : ''}">${esc(c.label)}</th>`).join('') + '</tr>';
    const body = rows.map((r, n) => '<tr>' + cols.map(c => `<td class="${c.num ? 'num' : ''}">${c.html ? c.html(r, n) : esc(c.value(r, n))}</td>`).join('') + '</tr>').join('');
    return `<table class="${cls || ''}"><thead>${head}</thead><tbody>${body}</tbody></table>`;
  }

  function clearFusion() {
    fusionView.data = null;
    fusionView.open = null;
    $('fusionPanel').hidden = true;
    for (const id of ['fusionPattern', 'fusionModelShare', 'fusionModelUsage', 'fusionRequestOverview', 'fusionInvocations']) $(id).innerHTML = '';
  }

  function renderFusion(a) {
    const f = a.fusion;
    clearFusion();
    if (!f || !f.detected) return;
    fusionView.data = f;
    fusionView.invocations = FUSION_PAGE.invocations;
    fusionView.calls = {};
    const palette = window.Charts.COLORS || [];
    const byModel = new Map();
    for (const m of f.models) {
      const k = m.requestModel || m.responseModel || 'unknown';
      const e = byModel.get(k) || { model: k, calls: 0, inputTokens: 0, outputTokens: 0 };
      e.calls += m.calls; e.inputTokens += m.inputTokens || 0; e.outputTokens += m.outputTokens || 0;
      if (m.nanoAiu !== undefined) e.nanoAiu = (e.nanoAiu ?? 0) + m.nanoAiu;
      byModel.set(k, e);
    }
    const models = [...byModel.values()].sort((x, y) => y.calls - x.calls);
    fusionView.colors = new Map(models.map((m, i) => [m.model, palette[i % palette.length]]));
    $('fusionPanel').hidden = false;

    // Only shown when the telemetry actually carries it
    $('fusionPattern').innerHTML = f.pattern ? `<div class="muted">Pattern: ${esc(f.pattern.join(', '))}${f.roles ? ' · Roles: ' + esc(f.roles.join(', ')) : ''}</div>` : '';

    donut($('fusionModelShare'), models.map(m => ({ label: m.model, value: m.calls, color: colorOf(m.model) })), { empty: 'No model calls recorded' });
    hbar($('fusionModelUsage'), models.map(m => ({ label: m.model, values: [m.inputTokens, m.outputTokens, asCredits(m.nanoAiu)],
      text: [fmt(m.inputTokens) + ' in', fmt(m.outputTokens) + ' out', m.nanoAiu === undefined ? 'Credits not recorded' : credits(m.nanoAiu) + ' credits'].map(t => `<span class="sub-val">${esc(t)}</span>`).join('') })),
      [{ label: 'Input tokens', color: 'var(--c1)' }, { label: 'Output tokens', color: 'var(--c2)' }, { label: 'AI credits', color: 'var(--c4)' }],
      { independent: true, empty: 'No token usage recorded' });
    renderFusionInvocations();
  }

  const requestLabel = i => `Chat turn ${fmt(i + 1)}`;
  const requestId = i => `fusion-request-${i + 1}`;

  function modelSequence(g) {
    let end = 0;
    const steps = g.modelRuns.slice(0, FUSION_PAGE.modelRuns).map(r => {
      const first = end + 1;
      end += r.count;
      const range = r.count === 1 ? `Call ${fmt(first)}` : `Calls ${fmt(first)}–${fmt(end)}`;
      return `<span class="fseq-step"><span class="muted">${range}</span> ${swatch(r.model)}${esc(r.model)}</span>`;
    }).join('');
    const more = g.calls.length - end;
    return steps ? `<span class="fseq">${steps}${more ? `<span class="muted">+${fmt(more)} later calls</span>` : ''}</span>` : '';
  }

  function requestCost(g) {
    const value = g.nanoAiu ?? g.callNanoAiu;
    if (value === undefined) return { estimate: 'Not recorded', detail: 'Not recorded', partial: false };
    const partial = g.nanoAiu === undefined && g.callsWithCredits < g.calls.length;
    const coverage = g.nanoAiu !== undefined ? '' : partial
      ? ` (partial: ${fmt(g.callsWithCredits)} of ${fmt(g.calls.length)} calls)` : ' (from model calls)';
    const estimate = estimatedCost(value);
    return { estimate, detail: `${estimate} · ${credits(value)} AI credits${coverage}`, partial };
  }

  const endOf = r => r.start + (Number.isFinite(r.durationMs) ? Math.max(r.durationMs, 0) : 0);

  function timeBar(r, label, color, position) {
    const left = position(r.start), width = position(endOf(r)) - left;
    const duration = Number.isFinite(r.durationMs) ? ms(r.durationMs) : 'Duration not recorded';
    const tip = `${label} · ${requestTime(r.start)} · ${duration}`;
    return `<i class="fusion-time-bar${width ? '' : ' point'}" title="${esc(tip)}" style="left:${left}%;width:${width}%;background:${color}"></i>`;
  }

  function renderFusionRequestOverview(shown) {
    const el = $('fusionRequestOverview');
    const requests = shown.map((g, i) => ({ g, i })).filter(({ g }) => g.linked && Number.isFinite(g.start));
    if (!requests.length) { el.innerHTML = ''; return; }

    let first = Infinity, last = -Infinity;
    const observe = r => { first = Math.min(first, r.start); last = Math.max(last, endOf(r)); };
    for (const request of requests) {
      observe(request.g);
      request.calls = request.g.calls.slice(0, fusionView.calls[request.i] || FUSION_PAGE.calls)
        .map((call, n) => ({ call, n })).filter(({ call }) => call.source === 'span' && Number.isFinite(call.start));
      for (const { call } of request.calls) observe(call);
    }
    const range = Math.max(1000, last - first);
    const fitTurns = $('fusionTimeScale').value === 'turn';
    const sessionPosition = time => (time - first) / range * 100;
    const tickTime = new Intl.DateTimeFormat(undefined, {
      ...(new Date(first).toDateString() !== new Date(first + range).toDateString() ? { month: 'short', day: 'numeric' } : {}),
      hour: '2-digit', minute: '2-digit',
      ...(range < 300e3 ? { second: '2-digit' } : {}),
      ...(range < 5000 ? { fractionalSecondDigits: 3 } : {}),
    });
    const ticks = [0, 0.5, 1].map(f => `<span style="left:${f * 100}%">${esc(tickTime.format(first + f * range))}</span>`).join('');

    const models = new Set();
    const rows = requests.map(({ g, i, calls }) => {
      let turnFirst = g.start, turnLast = endOf(g);
      for (const { call } of calls) {
        turnFirst = Math.min(turnFirst, call.start);
        turnLast = Math.max(turnLast, endOf(call));
      }
      const turnRange = turnLast - turnFirst;
      const position = fitTurns ? time => (time - turnFirst) / (turnRange || 1000) * 100 : sessionPosition;
      const label = requestLabel(i);
      const result = executionResult(g);
      const { estimate, partial } = requestCost(g);
      const cost = `${estimate}${partial ? ' (partial)' : ''}`;
      const duration = Number.isFinite(g.durationMs) ? `Duration: ${ms(g.durationMs)}.` : 'Duration not recorded.';
      const description = `Open ${label}. Start: ${requestTime(g.start)}. ${duration} Model calls: ${fmt(g.calls.length)}. Estimated cost (USD): ${cost}. Result: ${result}.`;
      const lanes = [];
      for (const { call, n } of calls) {
        const model = callModel(call);
        models.add(model);
        // Keep overlapping and coincident calls visible on separate lanes within the request.
        let lane = lanes.find(l => l.end <= call.start && l.start !== call.start);
        if (!lane) { lane = { bars: [] }; lanes.push(lane); }
        lane.start = call.start;
        lane.end = endOf(call);
        lane.bars.push(timeBar(call, `Call ${fmt(n + 1)}: ${model}`, colorOf(model), position));
      }
      const modelLanes = lanes.map(l => `<span class="fusion-time-lane">${l.bars.join('')}</span>`).join('');
      const requestLane = `<span class="fusion-time-lane">${timeBar(g, label, 'var(--muted)', position)}</span>`;
      const turnTicks = fitTurns ? `<span class="fusion-time-ticks fusion-turn-ticks"><span style="left:0%">0 ms</span><span style="left:100%">${esc(ms(turnRange))}</span></span>` : '';
      const coverage = calls.length < g.calls.length ? `<span class="muted">${fmt(calls.length)} of ${fmt(g.calls.length)} model calls charted</span>` : '';
      return `<button type="button" class="fusion-overview-row" aria-controls="${requestId(i)}" aria-label="${esc(description)}">` +
        `<strong>${esc(label)}</strong><span class="fusion-time-cell" aria-hidden="true"><span class="fusion-time-plot">${requestLane}${modelLanes}</span>${turnTicks}${coverage}</span>` +
        `<span class="fusion-turn-duration">${esc(dash(g.durationMs, ms))}</span><span>${esc(cost)}</span><span class="fusion-overview-result">${esc(result)}</span></button>`;
    }).join('');
    const coverage = requests.length < shown.length ? ' Untimed chat turns and unlinked calls are only shown in the list.' : '';
    const scaleNote = fitTurns ? ' Each chat turn uses its own elapsed-time scale; bar lengths cannot be compared between rows.' : '';
    const legend = '<span><i style="background:var(--muted)"></i>Chat turn</span>' +
      [...models].map(model => `<span>${swatch(model)}${esc(model)}</span>`).join('');
    const axis = fitTurns ? 'Elapsed time per chat turn' : `<span class="fusion-time-axis-label">Local time</span><span class="fusion-time-ticks">${ticks}</span>`;
    el.innerHTML = `<p class="muted">Bars show start time and duration. Point markers indicate zero or missing duration. Select a row to open the chat turn.${scaleNote}${coverage}</p>` +
      `<div class="legend">${legend}</div>` +
      `<div class="fusion-overview-header muted" aria-hidden="true"><span>Chat turn</span><span class="fusion-time-axis">${axis}</span><span>Duration</span><span>Est. cost (USD)</span><span>Result</span></div>` + rows;
  }

  function invocationHtml(g, i) {
    const limit = fusionView.calls[i] || FUSION_PAGE.calls;
    const title = g.linked ? requestLabel(i) : 'Unlinked calls';
    const toolCalls = g.tools.reduce((sum, tool) => sum + tool.calls, 0);
    const metadata = [
      g.linked && (g.start === undefined ? 'Time not recorded' : requestTime(g.start)),
      `${fmt(g.calls.length)} model call${g.calls.length === 1 ? '' : 's'}`,
      toolCalls && `${fmt(toolCalls)} tool call${toolCalls === 1 ? '' : 's'}`,
    ].filter(Boolean).join(' · ');
    const facts = [
      ['Duration', dash(g.durationMs, ms)],
      ['Tokens in / out', `${dash(g.inputTokens)} / ${dash(g.outputTokens)}`],
      ['Tools used', g.tools.map(x => `${x.name} ×${x.calls}`).join(', ') || '–'],
    ].filter(([, v]) => v !== '–' && v !== '– / –');
    const calls = g.calls.slice(0, limit);
    const callTable = g.calls.length ? tableHtml([
      { label: '#', num: true, value: (c, n) => n + 1 },
      { label: 'Time', value: c => clock(c.start) },
      { label: 'Duration', num: true, value: c => dash(c.durationMs, ms) },
      { label: 'Model', html: c => swatch(callModel(c)) + esc(callModel(c)) },
      { label: 'Served as', value: c => (c.responseModel && c.responseModel !== c.requestModel ? c.responseModel : '') },
      { label: 'Type', value: c => c.requestType || '' },
      { label: 'Result', value: executionResult },
      { label: 'Input', num: true, value: c => dash(c.inputTokens) },
      { label: 'Output', num: true, value: c => dash(c.outputTokens) },
      { label: 'Cached', num: true, value: c => dash(c.cacheReadTokens) },
      { label: 'AI credits', num: true, value: c => dash(c.nanoAiu, credits) },
      { label: 'Estimated cost (USD)', num: true, value: c => dash(c.nanoAiu, estimatedCost) },
      { label: 'Error', value: c => c.error || '' },
    ], calls, 'fusion-calls') : window.Charts.none('No model calls');
    const more = g.calls.length > limit
      ? `<button type="button" class="more" data-more="calls:${i}">Show more calls (${fmt(g.calls.length - limit)} remaining)</button>` : '';
    return `<details class="fusion-invocation" id="${requestId(i)}" data-inv="${i}"${fusionView.open && fusionView.open.has(i) ? ' open' : ''}>` +
      `<summary><strong>${esc(title)}</strong> <span class="muted">· ${esc(metadata)}</span>` +
      `<span class="fusion-request-summary">${g.linked ? `<span><b>Result:</b> ${esc(executionResult(g))}</span>` : ''}` +
      `<span><b>${g.linked ? 'Estimated cost' : 'Estimated call cost'}:</b> ${esc(requestCost(g).detail)}</span></span>` +
      modelSequence(g) + '</summary>' +
      (facts.length ? '<div class="fusion-facts">' + facts.map(([k, v]) => `<span><span class="muted">${esc(k)}</span> ${esc(v)}</span>`).join('') + '</div>' : '') +
      `<div class="table-wrap">${callTable}</div>` + more + '</details>';
  }

  function renderFusionInvocations() {
    const f = fusionView.data;
    if (!f) return;
    const all = f.invocations;
    const shown = all.slice(0, fusionView.invocations);
    const more = all.length > shown.length
      ? `<button type="button" class="more" data-more="invocations">Show more chat turns (${fmt(all.length - shown.length)} remaining)</button>` : '';
    $('fusionInvocations').innerHTML = (shown.map(invocationHtml).join('') || window.Charts.none('No chat turns recorded')) + more;
    renderFusionRequestOverview(shown);
  }

  $('fusionTimeScale').addEventListener('change', () => {
    if (fusionView.data) renderFusionRequestOverview(fusionView.data.invocations.slice(0, fusionView.invocations));
  });

  $('fusionRequestOverview').addEventListener('click', e => {
    const button = e.target.closest('button[aria-controls]');
    if (!button) return;
    const request = $(button.getAttribute('aria-controls'));
    if (!request) return;
    request.open = true;
    const summary = request.querySelector('summary');
    summary.focus({ preventScroll: true });
    summary.scrollIntoView({ block: 'center' });
  });

  // "Show more" buttons re-render the list, keeping expanded requests open.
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
