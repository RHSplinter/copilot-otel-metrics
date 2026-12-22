/* Static dashboard: reads local JSONL files, runs the shared parser and renders all sections. */
(function () {
  'use strict';

  const { hbar, countBars, donut, columns, lines, histogram, table, statList, fmt, esc } = window.Charts;
  const $ = id => document.getElementById(id);

  const state = { records: [], parsed: null, sourceLabel: '', sourceRange: '', fileHandle: null, loadId: 0, loadController: null, renderId: 0, sessions: [], sessionPeriod: undefined, periodSessionIds: undefined, timelineWindow: undefined };
  const JSONL_HINT = 'Choose a Copilot OTel JSON Lines (.jsonl) export with one JSON object per line.';
  // Rejected files return the page to its start state instead of showing an empty analysis.
  const invalidFile = message => Object.assign(new Error(`${message} ${JSONL_HINT}`), { invalidFile: true });

  // ---------------------------------------------------------------------------
  // Loading
  // ---------------------------------------------------------------------------

  // Shows the loading indicator; returns a token so a slower, superseded load cannot overwrite a newer one.
  function startLoading(name) {
    const id = ++state.loadId;
    if (state.loadController) state.loadController.abort();
    state.loadController = new AbortController();
    $('loadError').hidden = true;
    $('fileAccessNotice').hidden = true;
    $('empty').hidden = true;
    $('loadingTitle').textContent = name ? `Loading ${name}…` : 'Loading data…';
    $('loadingDetail').textContent = '';
    $('loading').hidden = false;
    $('source').textContent = name ? `Loading ${name}…` : 'Loading…';
    $('reload').disabled = true;
    return id;
  }

  function stopLoading(id) {
    if (id !== state.loadId) return false;
    state.loadController = null;
    $('loading').hidden = true;
    $('reload').disabled = false;
    return true;
  }

  function cancelLoading() {
    if (!state.loadController) return;
    const id = ++state.loadId;
    state.loadController.abort();
    stopLoading(id);
    restoreSourceDisplay();
  }

  // Lets the browser paint the indicator before analysis.
  const nextPaint = () => new Promise(resolve => setTimeout(resolve, 0));
  // Waits until a frame containing the latest DOM changes has been painted.
  const afterPaint = () => new Promise(resolve => (window.requestAnimationFrame
    ? window.requestAnimationFrame(() => setTimeout(resolve, 0))
    : setTimeout(resolve, 0)));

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
      await loadFile(null, handle, false);
    } catch (error) {
      if (id === state.loadId) fileAccessNotice(`Unable to restore the previous file: ${error.message}. Use Open telemetry export to select it.`);
    }
  }

  async function loadFile(file, handle = null, interactive = true) {
    const name = handle ? handle.name : file.name;
    const id = startLoading(name);
    try {
      if (!name.toLowerCase().endsWith('.jsonl')) {
        const message = `"${name}" is not a .jsonl file.`;
        throw interactive ? new Error(`${message} ${JSONL_HINT}`) : invalidFile(message);
      }
      if (handle) {
        if (!interactive) state.fileHandle = handle; // Allow Reload to reconnect a restored file.
        $('loadingDetail').textContent = 'Checking browser file access…';
        let permission = await handle.queryPermission({ mode: 'read' });
        if (id !== state.loadId) return;
        // Permission prompts require a user gesture, so startup only checks existing access.
        if (permission !== 'granted' && interactive) permission = await handle.requestPermission({ mode: 'read' });
        if (id !== state.loadId) return;
        if (permission !== 'granted' && !interactive) {
          // Startup without granted access shows the empty state silently; Reload can still reconnect.
          stopLoading(id);
          showEmpty();
          $('source').textContent = 'No data loaded';
          return;
        }
        if (permission !== 'granted') throw new Error('File access requires permission. Click Reload to reconnect, or use Open telemetry export to select a file.');
        $('loadingDetail').textContent = 'Opening the local file…';
        file = await handle.getFile();
        if (id !== state.loadId) return;
      }
      $('loadingDetail').textContent = `${fmtBytes(file.size)} (local file)`;
      const parsed = await readData(file.stream(), id, file.size);
      if (id !== state.loadId) return;
      if (parsed.multilineDocument) throw invalidFile(`"${name}" contains a multiline JSON document, not JSONL.`);
      const skipped = parsed.errors.length;
      // Empty exports and lost {} spans are valid Copilot output.
      const recognized = parsed.records.some(r => r.kind !== 'unknown');
      if (!recognized && (skipped || parsed.records.length)) {
        throw invalidFile(`No Copilot OTel records were found in "${name}"${skipped ? `; ${fmt(skipped)} ${skipped === 1 ? 'line could' : 'lines could'} not be read as JSONL records` : ''}.`);
      }
      $('loadingDetail').textContent = `Analyzing ${fmt(parsed.lines)} lines…`;
      await nextPaint();
      if (id !== state.loadId) return;
      state.fileHandle = handle;
      ingest(parsed, `${file.name} · ${fmtBytes(file.size)}`);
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
      if (!stopLoading(id)) return;
      if (error.invalidFile) {
        clearData();
        showLoadError(error);
        if (window.indexedDB) {
          try {
            await window.FileAccess.remember(null);
          } catch (error) {
            if (id === state.loadId) fileAccessNotice(`Unable to clear the startup file preference: ${error.message}`);
          }
        }
      } else showLoadError(error);
    }
  }

  async function openFile() {
    try {
      const [handle] = await window.showOpenFilePicker({
        id: 'copilot-otel', multiple: false, excludeAcceptAllOption: true,
        types: [{ description: 'JSON Lines', accept: { 'application/x-ndjson': ['.jsonl'] } }],
      });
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
      $('loadError').hidden = true;
      fileAccessNotice(state.parsed
        ? 'This browser requires you to select the loaded file again to read its current contents.'
        : JSONL_HINT);
      $('fileInput').click();
    }
  }

  function restoreSourceDisplay() {
    if (state.parsed) $('source').textContent = state.sourceLabel + (isWrapped() ? '' : state.sourceRange);
    else { showEmpty(); $('source').textContent = 'No data loaded'; }
  }

  function showLoadError(error) {
    restoreSourceDisplay();
    $('loadError').textContent = `Unable to load data: ${error.message}`;
    $('loadError').hidden = false;
  }

  function clearData() {
    clearTimeout(dayRollover);
    Object.assign(state, { records: [], parsed: null, sourceLabel: '', sourceRange: '', fileHandle: null, sessions: [], sessionPeriod: undefined, periodSessionIds: undefined, timelineWindow: undefined });
    state.renderId++;
    setUpdating(false);
    window.__analysis = undefined;
    clearDeferredPanels();
    $('source').textContent = 'No data loaded';
    $('periodFilter').value = 'month';
    $('sessionFilter').value = '';
    $('sessionFilter').innerHTML = '<option value="">All sessions</option>';
    clearSessionDetails();
    $('notices').innerHTML = '';
    $('loadError').hidden = true;
    $('loadError').textContent = '';
    $('fileAccessNotice').hidden = true;
    $('jsonlError').hidden = true;
    $('jsonlError').textContent = '';
    showEmpty();
  }

  function ingest(parsed, label) {
    $('loadError').hidden = true;
    const skipped = parsed.errors.length;
    $('jsonlError').textContent = skipped
      ? `JSONL format error: skipped ${fmt(skipped)} invalid ${skipped === 1 ? 'line' : 'lines'}. Each line must contain one complete JSON object with OTel data.`
      : '';
    $('jsonlError').hidden = !skipped;
    state.parsed = parsed;
    state.records = state.parsed.records;
    state.sourceLabel = label;
    const range = window.CopilotOtel.recordTimeRange(state.records);
    state.sourceRange = range ? ` · ${dateOnly(range.start)} → ${dateOnly(range.end)}` : '';
    state.sessionPeriod = undefined;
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
    $('sessionControls').hidden = true;
    window.WrappedView.hide();
  }

  async function downloadSession() {
    const sessionId = $('sessionFilter').value;
    if (!sessionId || sessionId === window.CopilotOtel.NO_SESSION_ID) return;
    $('downloadSession').disabled = true;
    $('loadError').hidden = true;
    try {
      const parts = await window.CopilotOtel.exportSessionJsonl(state.records, sessionId);
      const url = URL.createObjectURL(new Blob(parts, { type: 'application/x-ndjson' }));
      try {
        const link = document.createElement('a');
        link.href = url;
        link.download = `copilot-otel-${sessionId.replace(/[^a-zA-Z0-9_-]/g, '_')}.jsonl`;
        link.click();
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (error) {
      $('loadError').textContent = `Unable to download session: ${error.message}`;
      $('loadError').hidden = false;
    } finally {
      $('downloadSession').disabled = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  const dateTime = t => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const dateOnly = t => (Number.isFinite(t) ? new Date(t).toLocaleDateString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric',
  }) : '–');
  const pct = v => (v === undefined ? '–' : (v * 100).toFixed(1) + '%');
  const secs = v => (v === undefined ? '–' : v < 1 ? Math.round(v * 1000) + ' ms' : v.toFixed(2) + ' s');
  const elapsedSecs = v => (v === undefined ? '–' : v >= 3600 ? (v / 3600).toFixed(1) + ' h' : v >= 60 ? (v / 60).toFixed(1) + ' min' : secs(v));
  const ms = v => (v === undefined ? '–' : v >= 1000 ? (v / 1000).toFixed(2) + ' s' : Math.round(v) + ' ms');
  const perBucket = (count, unit) => count === 1 ? `Per ${unit}` : `Per ${count} ${unit}s`;
  const HOUR_MS = 3600e3;
  const DAY_MS = 24 * HOUR_MS;

  function periodBounds(period) {
    const now = new Date();
    const year = now.getFullYear(), month = now.getMonth(), today = now.getDate();
    const first = period === 'month' ? 1 : period === 'today' ? today : today - Number(period) + 1;
    return {
      from: new Date(year, month, first).getTime(),
      until: new Date(year, month, today + 1).getTime(),
    };
  }

  function calendarTimelineWindow(period, { from, until }) {
    const hourly = period === 'today';
    const bucketMs = hourly ? HOUR_MS : DAY_MS;
    const boundaries = [];
    for (let t = from; t < until;) {
      boundaries.push(t);
      if (hourly) t += HOUR_MS;
      else {
        // Advance to the next local midnight even if the offset changes.
        const d = new Date(t);
        t = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
      }
    }
    return { bucketMs, boundaries: [...boundaries, until] };
  }

  // Date presets use local calendar days, so refresh once the day rolls over while the page stays open.
  let dayRollover;
  function scheduleDayRollover() {
    clearTimeout(dayRollover);
    if (!state.parsed || !$('periodFilter').value) return;
    const now = new Date();
    const delay = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() - now.getTime();
    dayRollover = setTimeout(() => { if (state.parsed && !isWrapped()) updateSelection(); }, delay);
    dayRollover?.unref?.();
  }

  function populateSessions() {
    const period = $('periodFilter').value;
    const bounds = period ? periodBounds(period) : undefined;
    const cached = state.sessionPeriod;
    if (cached?.period === period && cached.from === bounds?.from && cached.until === bounds?.until) return;

    state.sessions = window.CopilotOtel.listSessions(state.records, undefined, bounds);
    state.sessionPeriod = { period, ...bounds };
    const sel = $('sessionFilter');
    const current = sel.value;
    const shown = state.sessions.filter(s => s.id !== window.CopilotOtel.NO_SESSION_ID && !s.empty &&
      (!bounds || s.firstActivityInWindow !== undefined));
    state.periodSessionIds = bounds ? new Set(shown.map(s => s.id)) : undefined;
    state.timelineWindow = bounds && (period === 'today' || period === '7') ? calendarTimelineWindow(period, bounds) : undefined;
    const unassigned = bounds ? undefined : state.sessions.find(s => s.id === window.CopilotOtel.NO_SESSION_ID);
    sel.innerHTML = '<option value="">All sessions (' + shown.length + ')</option>' + shown.map(s => {
      const where = s.repo && s.label !== s.repo ? s.repo + (s.branch ? ' @ ' + s.branch : '') : '';
      const clients = (s.clientDetails || []).map(c => c.client + (c.serviceName ? ` (${c.serviceName}${c.serviceVersion ? ' ' + c.serviceVersion : ''})` : ''));
      const tip = [s.label.length > 80 ? s.label : '', s.id, where, ...clients, s.repos.length > 1 ? 'Repos: ' + s.repos.join(', ') : '', s.tags.length ? 'Copilot Fusion session' : ''].filter(Boolean).join('\n');
      const tags = s.tags.map(tag => `[${tag}] `).join('');
      const label = s.label.length > 80 ? s.label.slice(0, 79) + '…' : s.label;
      const time = bounds ? s.firstActivityInWindow : s.firstActivity ?? s.first;
      return `<option value="${esc(s.id)}" title="${esc(tip)}">${esc(tags)}${esc(label)}${time !== undefined ? ' · ' + esc(dateTime(time)) : ''}</option>`;
    }).join('') + (unassigned ? `<optgroup label="Other telemetry"><option value="${esc(unassigned.id)}" title="Records without a session identifier; included in All sessions">${esc(unassigned.label)}</option></optgroup>` : '');
    sel.value = shown.some(s => s.id === current) || unassigned?.id === current ? current : '';
  }

  const isWrapped = () => location.hash === '#wrapped';

  function updateView() {
    const wrapped = isWrapped();
    $('backToDashboard').hidden = !wrapped;
    document.querySelector('.topbar h1').textContent = wrapped ? 'Copilot Wrapped' : 'GitHub Copilot · OpenTelemetry';
    document.title = wrapped ? 'Copilot Wrapped' : 'Copilot OTel Dashboard';
  }

  function setUpdating(busy) {
    $('updating').hidden = !busy;
    if (busy) $('content').setAttribute('aria-busy', 'true');
    else $('content').removeAttribute('aria-busy');
  }

  // Shows an indicator while a range or session change is analyzed; only the latest selection is rendered.
  async function updateSelection() {
    const id = ++state.renderId;
    setUpdating(true);
    await afterPaint();
    if (id === state.renderId) render();
  }

  function render() {
    state.renderId++;
    setUpdating(false);
    $('empty').hidden = true;
    if (isWrapped()) {
      // Wrapped always summarizes the whole export, so the session controls don't apply.
      $('content').hidden = true;
      $('sessionControls').hidden = true;
      clearSessionDetails();
      $('notices').innerHTML = '';
      window.WrappedView.render(state.records, state.sourceLabel);
      return;
    }
    window.WrappedView.hide();
    populateSessions();
    scheduleDayRollover();
    const sessionId = $('sessionFilter').value || undefined;
    const timelineWindow = sessionId ? undefined : state.timelineWindow;
    const a = window.CopilotOtel.analyze(state.records, {
      sessionId,
      sessionIds: state.periodSessionIds,
      timelineWindow,
      includeInventory: $('inventoryPanel').open,
    });
    a.summary.lines = state.parsed.lines;
    a.summary.parseErrors = state.parsed.errors.length;
    window.__analysis = a; // handy for debugging in devtools

    $('content').hidden = false;
    $('sessionControls').hidden = state.records.length === 0;
    $('source').textContent = state.sourceLabel + state.sourceRange;

    renderNotices(a);
    renderKpis(a);
    renderClients(timelineWindow);
    renderSessionDetails(sessionId);
    renderTimeline(a, timelineWindow);
    renderLlm(a);
    renderTools(a);
    renderAgent(a);
    renderCapabilities(a);
    renderEdits(a);
    if ($('inventoryPanel').open) renderInventory(a);
    if ($('explorerPanel').open) renderExplorer();
  }

  function renderNotices(a) {
    const s = a.summary;
    const notes = [];
    if (state.periodSessionIds?.size === 0) notes.push('<div class="notice info" role="status">No sessions with Copilot activity in this date range.</div>');
    if (s.lostSpans && !s.spans) {
      notes.push(`<div class="notice"><b>${fmt(s.lostSpans)} span records are empty <code>{}</code>.</b> The Copilot Chat file exporter cannot serialize SDK spans (circular reference — <a href="https://github.com/microsoft/vscode/issues/319993" target="_blank" rel="noopener">microsoft/vscode#319993</a>), so per-span trace trees and durations are unavailable. Enable <code>github.copilot.chat.otel.dbSpanExporter.enabled</code> or an OTLP exporter for full traces.</div>`);
    }
    if (s.unknown) notes.push(`<div class="notice info">${s.unknown} record(s) have an unrecognized shape; see the record explorer.</div>`);
    $('notices').innerHTML = notes.join('');
  }

  function kpi(label, value, sub) {
    return `<div class="kpi"><div class="label">${esc(label)}</div><div class="value">${esc(value)}</div>${sub ? `<div class="sub">${esc(sub)}</div>` : ''}</div>`;
  }

  function modelCountLabel({ byModel, latency }) {
    const nes = new Set(byModel.filter(m => m.nes).map(m => m.model));
    const otherModels = byModel.length - nes.size;
    for (const l of latency) if (l.fallbackCalls) nes.add(l.model);
    return `${otherModels} model(s)` + (nes.size ? ` + ${nes.size} NES` : '');
  }

  function renderKpis(a) {
    const s = a.summary;
    const { usageCalls } = a.llm;
    const ttftCount = a.llm.latency.reduce((total, l) => total + (l.ttftCount || 0), 0);
    const avgTtftS = ttftCount
      ? a.llm.latency.reduce((total, l) => total + (l.avgTtftS || 0) * (l.ttftCount || 0), 0) / ttftCount
      : undefined;
    const cacheableInputTokens = a.llm.cacheableInputTokens;
    const cacheReadTokens = a.llm.cacheReadTokens;
    const cacheReadRate = cacheableInputTokens > 0 ? Math.min(1, cacheReadTokens / cacheableInputTokens) : undefined;
    const cacheDetail = cacheReadRate === undefined ? '' :
      `${fmt(cacheReadTokens)} / ${fmt(cacheableInputTokens)} input tokens` +
      (a.llm.cacheReadCalls ? ` · ${fmt(a.llm.cacheReadCalls)} calls reported` : '') +
      (a.llm.hasAggregateCacheUsage ? ' · aggregate metrics' : '');
    const cost = s.cost;
    const costValue = cost === undefined ? '-' : estimatedCost(cost);
    const costDetail = cost === undefined ? '' : `${credits(cost)} AI credits`;
    $('kpis').innerHTML = [
      kpi(!$('sessionFilter').value ? 'Overall est. cost' : $('sessionFilter').value === window.CopilotOtel.NO_SESSION_ID
        ? 'Unattributed est. cost' : 'Session est. cost', costValue, costDetail),
      kpi('LLM calls', !s.llmCalls && (s.inputTokens || s.outputTokens) ? '–' : fmt(s.llmCalls), modelCountLabel(a.llm)),
      kpi('Input / output tokens', `${fmt(s.inputTokens)} / ${fmt(s.outputTokens)}`,
        usageCalls ? `${fmt(s.inputTokens / usageCalls, 0)} / ${fmt(s.outputTokens / usageCalls, 0)} per call` : ''),
      kpi('Cached input', pct(cacheReadRate), cacheDetail),
      kpi('Time to first response', secs(avgTtftS), ttftCount ? `${fmt(ttftCount)} calls reported` : ''),
      kpi('Agent invocations', fmt(a.agent.invocations), a.agent.avgTurnsPerInvocation ? `${a.agent.avgTurnsPerInvocation.toFixed(1)} turns avg` : ''),
      kpi('Agent time', elapsedSecs(a.agent.avgInvocationS),
        a.agent.avgInvocationS === undefined ? '' : `avg per invocation · longest ${elapsedSecs(a.agent.maxInvocationS)}`),
      kpi('Tool calls', fmt(s.toolCalls), s.toolCalls ? `${pct((s.toolCalls - s.toolFailures) / s.toolCalls)} success` : ''),
    ].join('');
  }

  function renderClients(timelineWindow) {
    const selected = (state.sessions || []).find(x => x.id === $('sessionFilter').value);
    const context = $('clientContext');
    const overview = $('clientOverview');
    const filtered = state.periodSessionIds !== undefined;
    const chartDescription = $('clientChartDescription');
    chartDescription.hidden = !!selected;
    chartDescription.textContent = `Each non-empty session counts once per client, at its first recorded ${filtered ? 'activity there in the selected range' : 'use there'}. The Sessions counter counts it only once, even if it appears on several clients.`;
    overview.hidden = !selected;
    if (selected) {
      if (selected.id === window.CopilotOtel.NO_SESSION_ID) {
        context.textContent = selected.label;
        overview.hidden = true;
        $('clientSideTitle').textContent = 'Telemetry coverage';
        statList($('clientSide'), [
          ['Coverage start', selected.first !== undefined ? dateTime(selected.first) : '–'],
          ['Coverage end', selected.last !== undefined ? dateTime(selected.last) : '–'],
          ['Records', fmt(selected.records)],
        ]);
        return;
      }
      context.textContent = 'Selected session';
      const rows = selected.clientDetails && selected.clientDetails.length ? selected.clientDetails : [selected];
      overview.innerHTML = tableHtml([
        { label: 'Client', value: r => r.client || '–' },
        { label: 'Service', value: r => r.serviceName || '–' },
        { label: 'Version', value: r => r.serviceVersion || '–' },
        { label: 'First seen', value: r => r.first !== undefined ? dateTime(r.first) : '–' },
        { label: 'Last seen', value: r => r.last !== undefined ? dateTime(r.last) : '–' },
      ], rows, 'client-table');
      const dur = selected.firstActivity !== undefined && selected.last !== undefined ? selected.last - selected.firstActivity : undefined;
      $('clientSideTitle').textContent = 'Session activity';
      statList($('clientSide'), [
        ['First seen', selected.first !== undefined ? dateTime(selected.first) : '–'],
        ['First activity', selected.firstActivity !== undefined ? dateTime(selected.firstActivity) : '–'],
        ['Last activity', selected.last !== undefined ? dateTime(selected.last) : '–'],
        ['Activity span', dur === undefined ? '–' : activityDuration(dur)],
        ['Records', fmt(selected.records)],
      ]);
      return;
    }

    const sessions = (state.sessions || []).filter(s => s.id !== window.CopilotOtel.NO_SESSION_ID && !s.empty)
      .filter(s => !state.periodSessionIds || state.periodSessionIds.has(s.id))
      .flatMap(s => s.clientDetails.map(c => ({ client: c.client, start: filtered ? c.firstActivityInWindow : c.firstActivity ?? c.first })))
      .filter(c => !filtered || c.start !== undefined);
    renderClientTimeline(sessions, timelineWindow, filtered);
  }

  // Stacked columns of first use, one series per client.
  function renderClientTimeline(sessions, timelineWindow, filtered) {
    const boundaries = timelineWindow?.boundaries;
    const scoped = boundaries ? sessions.flatMap(s => {
      const index = window.CopilotOtel.timelineBucketIndex(boundaries, s.start);
      return index < 0 ? [] : [{ ...s, bucket: boundaries[index] }];
    }) : sessions;
    const counts = {};
    for (const s of scoped) counts[s.client] = (counts[s.client] || 0) + 1;
    const rows = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    const clients = rows.map(r => r[0]);
    const started = scoped.filter(s => s.start !== undefined);
    const min = Math.min(...started.map(s => s.start)), max = Math.max(...started.map(s => s.start));
    const weekly = !timelineWindow && max - min > 60 * DAY_MS;
    const hourly = timelineWindow?.bucketMs === HOUR_MS;
    const bucketDays = weekly ? 7 : 1;
    $('clientContext').textContent = started.length ? (hourly ? perBucket(1, 'hour') : perBucket(bucketDays, 'day')) : '';
    $('clientSideTitle').textContent = `${filtered ? 'First activity in range' : 'First use'} by ${hourly ? 'hour' : weekly ? 'week' : 'day'}`;
    const bucketOf = t => {
      const d = new Date(t);
      d.setHours(0, 0, 0, 0);
      if (weekly) d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
      return d.getTime();
    };
    const keys = clients.map((c, i) => 'c' + i);
    const map = new Map();
    for (const s of started) {
      const t = s.bucket ?? bucketOf(s.start);
      if (!map.has(t)) map.set(t, { t });
      const b = map.get(t), k = keys[clients.indexOf(s.client)];
      b[k] = (b[k] || 0) + 1;
    }
    // Fill empty buckets so gaps in usage stay visible
    const buckets = [];
    if (started.length && boundaries) {
      for (const t of boundaries.slice(0, -1)) buckets.push(map.get(t) || { t });
    } else if (started.length) {
      for (let d = new Date(bucketOf(min)); d.getTime() <= max; d.setDate(d.getDate() + bucketDays)) {
        buckets.push(map.get(d.getTime()) || { t: d.getTime() });
      }
    }
    const day = t => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const labels = timelineWindow ? activityTimelineLabels(timelineWindow.bucketMs, timelineWindow) : {
      formatX: t => {
        if (!weekly) return day(t);
        const end = new Date(t);
        end.setDate(end.getDate() + 6);
        return `${day(t)} – ${day(end)}`;
      },
      formatTick: day,
    };
    columns($('clientSide'), buckets, clients.map((c, i) => ({ key: keys[i], label: c, legend: `${c} (${fmt(rows[i][1])})` })), {
      ...labels,
      empty: 'No timestamped sessions',
    });
  }

  // ---------------------------------------------------------------------------
  // Cost and session formatting

  const asCredits = v => v === undefined ? undefined : v / 1e9;
  const credits = v => fmt(asCredits(v));
  const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
  const estimatedCost = v => {
    const amount = asCredits(v) * 0.01;
    return amount > 0 && amount < 0.01 ? '<$0.01' : usd.format(amount);
  };
  function tableHtml(cols, rows, cls) {
    const head = '<tr>' + cols.map(c => `<th class="${c.num ? 'num' : ''}">${esc(c.label)}</th>`).join('') + '</tr>';
    const body = rows.map((r, n) => '<tr>' + cols.map(c => `<td class="${c.num ? 'num' : ''}">${c.html ? c.html(r, n) : esc(c.value(r, n))}</td>`).join('') + '</tr>').join('');
    return `<table class="${cls || ''}"><thead>${head}</thead><tbody>${body}</tbody></table>`;
  }

  function activityDuration(durationMs) {
    const seconds = Math.floor(durationMs / 1000);
    if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
    if (seconds >= 60) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    return seconds === 0 && durationMs > 0 ? '<1s' : `${seconds}s`;
  }

  const SESSION_PAGE = { turns: 20, calls: 50, changes: 50 };
  let sessionView;
  const recorded = (v, format = fmt) => v === undefined ? '–' : format(v);
  const modelColorKey = m => String(m || '').toLowerCase().replace(/(\d)-(?=\d)/g, '$1.');
  const modelColor = m => sessionView.colors.get(modelColorKey(m)) || 'var(--muted)';
  const modelCell = m => `<i class="session-swatch" style="background:${modelColor(m)}"></i>${esc(m)}`;
  const turnLabel = i => `Chat turn ${fmt(i + 1)}`;
  const turnId = i => `session-turn-${i + 1}`;
  const clock = t => recorded(t, v => new Date(v).toLocaleTimeString());
  const endOf = r => r.start + Math.max(0, r.durationMs ?? 0);

  function sessionTime(data) {
    const { points, compactions } = data.context;
    const intervals = [];
    const add = (start, end = start) => {
      if (Number.isFinite(start)) intervals.push({ start, end: Number.isFinite(end) ? Math.max(start, end) : start });
      else if (Number.isFinite(end)) intervals.push({ start: end, end });
    };
    for (const turn of data.turns) {
      add(turn.start, endOf(turn));
      for (const call of turn.calls) add(call.start, endOf(call));
    }
    for (const call of data.unlinked) add(call.start, endOf(call));
    for (const point of points) add(point.t);
    for (const compaction of compactions) add(compaction.start, compaction.end);
    for (const call of data.changes) add(call.start ?? call.time);
    intervals.sort((a, b) => a.start - b.start);
    const gaps = [];
    let end = intervals[0]?.end;
    for (const interval of intervals.slice(1)) {
      // Idle stretches of an hour or more are compressed; only those continuing into a later local date get edge labels.
      if (interval.start - end >= 3600e3) {
        gaps.push({ start: end, end: interval.start, dayBreak: new Date(end).toDateString() !== new Date(interval.start).toDateString() });
      }
      end = Math.max(end, interval.end);
    }
    const firstDate = new Date(intervals[0]?.start), lastDate = new Date(end);
    const multiDay = intervals.length > 0 && firstDate.toDateString() !== lastDate.toDateString();
    const dateOptions = multiDay ? {
      month: 'short', day: 'numeric', ...(firstDate.getFullYear() !== lastDate.getFullYear() ? { year: 'numeric' } : {}),
    } : {};
    const format = new Intl.DateTimeFormat(undefined, { ...dateOptions, hour: 'numeric', minute: '2-digit', second: '2-digit' });
    const minutes = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
    const chartTime = new Intl.DateTimeFormat(undefined, { ...dateOptions, ...minutes });
    const clockTime = new Intl.DateTimeFormat(undefined, minutes);
    const gapTime = multiDay ? chartTime : new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', ...minutes });
    return {
      gaps, stamp: multiDay ? t => recorded(t, v => format.format(v)) : clock,
      chartStamp: t => recorded(t, v => chartTime.format(v)), clockStamp: t => clockTime.format(t),
      gapStamp: t => gapTime.format(t),
    };
  }

  function sessionTimeScale(first, last) {
    const gaps = sessionView.time.gaps.filter(g => g.start >= first && g.end <= last);
    const elapsed = last - first;
    // Budgets are fractions of the axis, so additional gaps cannot squeeze out recorded activity.
    const gapWidths = gaps.map(g => Math.min(4, 16 / gaps.length, 50 * (g.end - g.start) / elapsed));
    const bounds = [first, ...gaps.flatMap(g => [g.start, g.end]), last];
    const segments = [];
    for (let i = 0; i < bounds.length; i += 2) segments.push({ start: bounds[i], end: bounds[i + 1], duration: bounds[i + 1] - bounds[i] });
    // Every segment uses the same time scale, so bar lengths stay comparable across breaks.
    const available = 100 - gapWidths.reduce((total, w) => total + w, 0);
    const shown = segments.reduce((total, s) => total + s.duration, 0);
    for (const s of segments) s.width = shown > 0 ? available * s.duration / shown : available / segments.length;
    let offset = 0;
    const breaks = [];
    for (const [i, s] of segments.entries()) {
      s.left = offset;
      offset += s.width;
      if (gaps[i]) {
        breaks.push({ ...gaps[i], left: offset, width: gapWidths[i] });
        offset += gapWidths[i];
      }
    }
    const segment = t => {
      let low = 0, high = breaks.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (breaks[mid].end <= t) low = mid + 1;
        else high = mid;
      }
      return low;
    };
    const position = t => {
      const index = segment(t), gap = breaks[index], s = segments[index];
      if (gap && t > gap.start) return gap.left + gap.width * (t - gap.start) / (gap.end - gap.start);
      return s.left + (s.duration ? s.width * (t - s.start) / s.duration : 0);
    };
    const split = (rows, time) => {
      const groups = new Map();
      for (const row of rows) {
        const index = segment(time(row));
        if (!groups.has(index)) groups.set(index, []);
        groups.get(index).push(row);
      }
      return groups;
    };
    return { breaks, position, split };
  }

  function gapLabel(gap) {
    const minutes = Math.floor((gap.end - gap.start) / 60e3);
    const days = Math.floor(minutes / 1440);
    return `${days ? `${days}d ` : ''}${Math.floor(minutes / 60) % 24}h ${minutes % 60}m with no recorded activity`;
  }

  // Places time labels on one row, in axis percentages. Labels that start a period (the session start and the right
  // edge of each break) carry the date and are placed first, then labels that end a period (the left edge of each
  // break and the session end), then evenly spaced ticks on unbroken axes. An end label shows only hh:mm when its
  // period's dated start label is shown on the same date. Labels that would still overlap are dropped; break edges
  // remain available in the gap note and tooltips.
  function sessionAxisLabels(first, last, breaks, interior, charWidth) {
    const { chartStamp, clockStamp } = sessionView.time;
    const day = t => new Date(t).toDateString();
    // Same-day breaks only carry the // marker, so their edges get no labels.
    const dayBreaks = breaks.filter(g => g.dayBreak);
    const segmentStart = [first, ...dayBreaks.map(g => g.end)];
    const candidates = [
      { time: first, at: 0, align: 'start' },
      ...dayBreaks.map(g => ({ time: g.end, at: g.left + g.width, align: 'start' })),
      ...dayBreaks.map((g, i) => ({ time: g.start, at: g.left, align: 'end', from: segmentStart[i] })),
      { time: last, at: 100, align: 'end', from: segmentStart.at(-1) },
      ...(breaks.length ? [] : interior.map(f => ({ time: first + f * (last - first), at: f * 100, align: 'middle' }))),
    ];
    const spacing = 2 * charWidth, placed = [];
    for (const c of candidates) {
      const key = chartStamp(c.time);
      const short = c.from !== undefined && day(c.from) === day(c.time) && placed.some(p => p.key === chartStamp(c.from));
      const label = short ? clockStamp(c.time) : key;
      const width = label.length * charWidth;
      const left = c.align === 'start' ? c.at : c.align === 'end' ? c.at - width : c.at - width / 2;
      const right = left + width;
      if (left < -0.01 || right > 100.01 || placed.some(p => p.key === key ||
        (left < p.right + spacing && right > p.left - spacing))) continue;
      placed.push({ ...c, key, label, left, right });
    }
    return placed.sort((a, b) => a.left - b.left);
  }

  function sessionGapNote(breaks) {
    if (!breaks.length) return '';
    const { gapStamp: stamp } = sessionView.time;
    const labels = breaks.map(g => `${gapLabel(g)} (${stamp(g.start)} – ${stamp(g.end)})`);
    if (labels.length === 1) return `<p class="muted session-gap-note">Axis break: ${esc(labels[0])}.</p>`;
    return `<details class="muted session-gap-note"><summary>${fmt(labels.length)} axis breaks compress time with no recorded activity</summary>` +
      `<ol>${labels.map(label => `<li>${esc(label)}</li>`).join('')}</ol></details>`;
  }

  function clearSessionDetails() {
    sessionView = undefined;
    $('sessionDetails').hidden = true;
    $('fusionBadge').hidden = true;
    $('downloadSession').hidden = true;
    $('sessionIdValue').textContent = '';
    for (const id of ['sessionModelUsage', 'sessionContext', 'sessionModelActivity', 'sessionTurnTimeline', 'sessionTurnDetails']) {
      $(id).innerHTML = '';
    }
  }

  function renderSessionDetails(sessionId) {
    clearSessionDetails();
    if (!sessionId || sessionId === window.CopilotOtel.NO_SESSION_ID) return;
    const selected = state.sessions.find(s => s.id === sessionId);
    const data = window.CopilotOtel.analyzeSessionDetails(state.records, sessionId);
    const palette = Array.isArray(window.Charts.COLORS) ? window.Charts.COLORS : ['var(--c1)'];
    const colors = new Map();
    const addColor = model => {
      const key = modelColorKey(model);
      if (key && !colors.has(key)) colors.set(key, palette[colors.size % palette.length]);
    };
    for (const m of data.models) addColor(m.model);
    for (const c of data.changes) addColor(c.requested);
    for (const r of data.context.modelRuns) addColor(r.model);
    sessionView = { data, colors, time: sessionTime(data), turns: SESSION_PAGE.turns, calls: new Map(), changes: SESSION_PAGE.changes };
    $('sessionDetails').hidden = false;
    $('fusionBadge').hidden = !selected?.fusion.detected;
    $('downloadSession').hidden = false;
    $('sessionIdValue').textContent = sessionId;

    const series = [
      { key: 'inputTokens', label: 'Input tokens', suffix: ' in', color: 'var(--c1)' },
      { key: 'outputTokens', label: 'Output tokens', suffix: ' out', color: 'var(--c2)' },
      { key: 'nanoAiu', label: 'AI credits', suffix: ' credits', color: 'var(--c4)', format: asCredits },
    ].filter(s => data.models.some(m => m[s.key] !== undefined));
    $('sessionUsage').hidden = !series.length;
    $('sessionUsageTitle').textContent = series.some(s => s.key === 'nanoAiu')
      ? series.length === 1 ? 'AI credits per model' : 'Tokens and AI credits per model'
      : 'Tokens per model';
    if (series.length) {
      const rows = data.models.filter(m => series.some(s => m[s.key] !== undefined));
      const value = (m, s) => s.format ? s.format(m[s.key]) : m[s.key];
      if (rows.some(m => series.some(s => value(m, s) > 0))) {
        hbar($('sessionModelUsage'), rows.map(m => ({
          label: m.model, values: series.map(s => value(m, s)),
          text: series.map(s => `<span class="sub-val">${esc(recorded(value(m, s), v => fmt(v) + s.suffix))}</span>`).join(''),
        })), series, { independent: true });
      } else {
        $('sessionModelUsage').innerHTML = '<div class="table-wrap">' + tableHtml([{ label: 'Model', value: m => m.model },
          ...series.map(s => ({ label: s.label, num: true, value: m => recorded(value(m, s)) }))], rows) + '</div>';
      }
    }
    const { points, compactions } = data.context;
    renderSessionContext();
    renderSessionModelActivity();
    $('sessionChatTurns').hidden = !data.turns.length && !data.unlinked.length;
    $('sessionDetailsEmpty').hidden = !!(data.models.length || data.turns.length || points.length || compactions.length);
    renderSessionTurns();
  }

  function renderSessionContext() {
    const el = $('sessionContext');
    const { points, compactions, modelRuns } = sessionView.data.context;
    sessionView.contextWidth = el.clientWidth;
    if (points.length || compactions.length) el.innerHTML = contextWindowHtml(points, compactions, modelRuns, el.clientWidth);
  }

  function contextWindowHtml(points, compactions, modelRuns, width) {
    // Match the coordinate width to the card so the chart fills it at a constant height; narrower cards scale down.
    const W = Math.max(1000, Math.round(width || 0)), left = 54, right = W - 12, top = 12, bottom = 182, band = 191;
    // Narrow cards scale the drawing down, so enlarge the time labels to keep them about 10px on screen.
    const fontSize = width > 0 ? 10 * W / width : 10;
    const baseline = band + 18 + fontSize * 0.85, H = Math.ceil(baseline + fontSize * 0.3 + 2);
    let first = Infinity, last = -Infinity, maxTokens = 1;
    const observe = t => {
      if (Number.isFinite(t)) { first = Math.min(first, t); last = Math.max(last, t); }
    };
    for (const p of points) {
      observe(p.t);
      maxTokens = Math.max(maxTokens, p.tokens ?? 0, p.limit ?? 0);
    }
    for (const c of [...compactions, ...modelRuns]) { observe(c.start); observe(c.end); }
    const { chartStamp: stamp } = sessionView.time;
    const range = last - first;
    const charWidth = 100 * fontSize * 0.62 / (right - left);
    const { breaks, position, split } = sessionTimeScale(first, last);
    const plotX = percent => left + percent / 100 * (right - left);
    const x = t => plotX(position(t));
    const y = v => bottom - v / (maxTokens * 1.08) * (bottom - top);
    let svg = '';
    for (let i = 0; i <= 4; i++) {
      const v = maxTokens * 1.08 * i / 4;
      svg += `<line class="grid-line" x1="${left}" x2="${right}" y1="${y(v)}" y2="${y(v)}"/><text x="${left - 6}" y="${y(v) + 3}" text-anchor="end">${esc(fmt(v, 0))}</text>`;
    }
    for (const tick of sessionAxisLabels(first, last, breaks, range ? [0.25, 0.5, 0.75] : [], charWidth)) {
      svg += `<text class="ctx-time" x="${plotX(tick.left)}" y="${baseline}" style="font-size:${fontSize}px">${esc(tick.label)}</text>`;
    }
    for (const gap of breaks) {
      const start = x(gap.start), end = x(gap.end), middle = (start + end) / 2;
      svg += `<g class="ctx-break"><title>${esc(gapLabel(gap))}</title>` +
        `<rect x="${start}" y="${top}" width="${end - start}" height="${band + 12 - top}"/>` +
        `<text x="${middle}" y="${band + 11}" text-anchor="middle">//</text></g>`;
    }
    for (const c of compactions) {
      const at = c.end ?? c.start;
      const label = c.preTokens !== undefined && c.postTokens !== undefined
        ? `Compacted ${fmt(c.preTokens)} → ${fmt(c.postTokens)} tokens`
        : c.end === undefined ? 'Compaction started' : c.success === false ? 'Compaction failed' : 'Compaction completed';
      const tip = `${label}${c.model ? ` (${c.model})` : ''} · ${stamp(at)}` +
        (c.messagesRemoved === undefined ? '' : ` · ${fmt(c.messagesRemoved)} messages removed`);
      if (c.start !== undefined && c.end > c.start) {
        svg += `<rect x="${x(c.start)}" y="${top}" width="${x(c.end) - x(c.start)}" height="${bottom - top}" class="ctx-compaction-span"/>`;
      }
      const alignRight = x(at) > W * 0.8;
      svg += `<g><title>${esc(tip)}</title><line x1="${x(at)}" x2="${x(at)}" y1="${top}" y2="${bottom}" class="ctx-compaction"/>` +
        `<text x="${x(at) + (alignRight ? -4 : 4)}" y="${top + 10}" text-anchor="${alignRight ? 'end' : 'start'}" class="ctx-compaction-label">${esc(label)}</text></g>`;
    }
    const samples = points.filter(p => p.tokens !== undefined);
    for (const group of split(samples, p => p.t).values()) {
      const line = group.map(p => `${x(p.t)},${y(p.tokens)}`).join(' ');
      svg += `<polygon points="${x(group[0].t)},${bottom} ${line} ${x(group.at(-1).t)},${bottom}" class="ctx-area"/>` +
        `<polyline points="${line}" class="ctx-line"/>`;
    }
    for (const p of samples) {
      const tip = `${stamp(p.t)} · ${fmt(p.tokens)} tokens${p.limit === undefined ? '' : ` of ${fmt(p.limit)}`}` +
        (p.messages === undefined ? '' : ` · ${fmt(p.messages)} messages`);
      svg += `<circle cx="${x(p.t)}" cy="${y(p.tokens)}" r="3" class="ctx-point"><title>${esc(tip)}</title></circle>`;
    }
    const limits = points.filter(p => p.limit !== undefined);
    for (const [index, group] of split(limits, p => p.t)) {
      let step = `M${x(group[0].t)},${y(group[0].limit)}`;
      for (const p of group.slice(1)) step += ` H${x(p.t)} V${y(p.limit)}`;
      svg += `<path d="${step} H${breaks[index] ? x(breaks[index].start) : right}" class="ctx-limit"/>`;
    }
    if (modelRuns.length) svg += `<text x="${left - 6}" y="${band + 11}" text-anchor="end">Model</text>`;
    for (const r of modelRuns) {
      for (const [index, group] of split(r.intervals, call => call.start)) {
        const edge = breaks[index] ? x(breaks[index].start) : right;
        const segmentStart = index ? x(breaks[index - 1].end) : left;
        // Draw the recorded call intervals; calls merge only where their bars would touch, so idle time stays empty.
        const pieces = [];
        for (const call of group) {
          const from = Math.min(x(call.start), Math.max(segmentStart, edge - 2));
          const to = Math.min(edge, Math.max(from + 2, x(call.end)));
          const piece = pieces.at(-1);
          if (piece && from <= piece.to + 1) {
            piece.to = Math.max(piece.to, to);
            piece.end = Math.max(piece.end, call.end);
            piece.calls++;
          } else pieces.push({ from, to, start: call.start, end: call.end, calls: 1 });
        }
        for (const p of pieces) {
          const tip = `${r.model} · ${fmt(p.calls)} model call(s) · ${stamp(p.start)} – ${stamp(p.end)}`;
          svg += `<rect x="${p.from}" y="${band}" width="${Math.max(1, p.to - p.from)}" height="12" rx="2" fill="${modelColor(r.model)}"><title>${esc(tip)}</title></rect>`;
        }
      }
    }
    const legend = (samples.length ? '<span><i class="ctx-key-line"></i>Context tokens</span>' : '') +
      (limits.length ? '<span><i class="ctx-key-limit"></i>Model context limit</span>' : '') +
      (compactions.length ? '<span><i class="ctx-key-compaction"></i>Compaction</span>' : '') +
      [...new Set(modelRuns.map(r => r.model))].map(m => `<span>${modelCell(m)}</span>`).join('');
    return '<h3>Context window of the main agent</h3><p class="muted">Recorded conversation context and token limit.' +
      (modelRuns.length ? ' The band shows the recorded response models.' : '') + '</p>' +
      `<div class="legend">${legend}</div><div class="chart session-context"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Context window over local time">${svg}</svg></div>` +
      sessionGapNote(breaks);
  }

  const ROLE_SERIES = [
    { key: 'user', label: 'User turn', color: 'var(--c1)' },
    { key: 'agent', label: 'Agent step', color: 'var(--c8)' },
    { key: 'sub-agent', label: 'Sub-agent', color: 'var(--c2)' },
    { key: 'compaction', label: 'Compaction', color: 'var(--c5)' },
    { key: 'other', label: 'Other / not recorded', color: 'var(--muted)' },
  ];

  function renderSessionModelActivity() {
    const { models, switches, changes } = sessionView.data;
    if (!models.length) return;
    const countRole = (m, key) => key === 'other'
      ? m.calls - ROLE_SERIES.slice(0, -1).reduce((n, role) => n + (m.roles[role.key] || 0), 0)
      : m.roles[key] || 0;
    const roles = ROLE_SERIES.filter(r => models.some(m => countRole(m, r.key)));
    const hasRoles = roles.some(r => r.key !== 'other');
    const maxCalls = models.reduce((max, m) => Math.max(max, m.calls), 1);
    const maxMs = models.reduce((max, m) => Math.max(max, m.medianDurationMs ?? 0, m.medianFirstChunkMs ?? 0), 1);
    const meter = (value, fraction, color) => `<span class="session-meter-cell"><span class="session-meter">` +
      `<i style="width:${Math.max(0, Math.min(1, fraction)) * 100}%;background:${color}"></i></span>${esc(value)}</span>`;
    const columns = [
      { label: 'Model', html: m => modelCell(m.model) },
      hasRoles ? { label: 'Calls by role', html: m => `<span class="session-meter-cell"><span class="session-meter" style="width:${20 + 100 * m.calls / maxCalls}px">` +
        roles.filter(r => countRole(m, r.key)).map(r => `<i title="${esc(`${r.label}: ${fmt(countRole(m, r.key))}`)}" style="flex:${countRole(m, r.key)};background:${r.color}"></i>`).join('') +
        `</span>${esc(fmt(m.calls))}</span>` } : { label: 'Calls', num: true, value: m => fmt(m.calls) },
      ...[
        ['cacheHitRate', 'Prompt cache hit', v => meter(pct(v), v, 'var(--c3)')],
        ['cacheWriteTokens', 'Cache write tokens', v => esc(fmt(v))],
        ['medianDurationMs', 'Median call duration', v => meter(ms(v), v / maxMs, 'var(--c1)')],
        ['medianFirstChunkMs', 'Median time to first token', v => meter(ms(v), v / maxMs, 'var(--c7)')],
        ['reasoningTokens', 'Reasoning tokens', v => esc(fmt(v))],
      ].filter(([key]) => models.some(m => m[key] !== undefined)).map(([key, label, html]) => ({
        label, html: m => m[key] === undefined ? '–' : html(m[key]),
      })),
    ];
    const compare = (title, description, rows, left, key) => {
      if (!rows.length) return '';
      return `<h3>${title}</h3><p class="muted">${description}</p><div class="table-wrap">` + tableHtml([
        { label: 'Time', value: c => sessionView.time.stamp(c.start ?? c.time) },
        { label: left, html: c => modelCell(c[key]) },
        { label: 'Served by', html: c => modelCell(c.served) },
        { label: 'Cache write tokens', num: true, value: c => recorded(c.cacheWriteTokens) },
      ], rows.slice(0, sessionView.changes)) + '</div>';
    };
    const remaining = Math.max(switches.length, changes.length) - sessionView.changes;
    $('sessionModelActivity').innerHTML =
      compare('Model switches', 'Consecutive main-agent calls used different recorded response models.', switches, 'Previous model', 'from') +
      compare('Calls served by a different model', 'The recorded requested and response models differed. The export does not say why.', changes, 'Requested model', 'requested') +
      (remaining > 0 ? '<button type="button" class="session-more" data-session-more="changes">Show more model changes</button>' : '') +
      '<h3>How each model was used</h3>' +
      (hasRoles ? '<div class="legend">' + roles.map(r => `<span><i style="background:${r.color}"></i>${esc(r.label)}</span>`).join('') + '</div>' : '') +
      '<div class="table-wrap">' + tableHtml(columns, models, 'session-model-table') + '</div>';
  }

  function renderSessionTurnTimeline(turns) {
    const timed = turns.map((turn, index) => ({ turn, index, calls: turn.calls.slice(0, sessionView.calls.get(index) || SESSION_PAGE.calls)
      .filter(c => Number.isFinite(c.start)) })).filter(({ turn }) => Number.isFinite(turn.start));
    if (!timed.length) { $('sessionTurnTimeline').innerHTML = ''; return; }
    let first = Infinity, last = -Infinity;
    for (const { turn } of timed) for (const r of [turn, ...turn.calls]) {
      if (!Number.isFinite(r.start)) continue;
      first = Math.min(first, r.start);
      last = Math.max(last, endOf(r));
    }
    const range = Math.max(1000, last - first);
    const { chartStamp: stamp } = sessionView.time;
    const el = $('sessionTurnTimeline'), cardWidth = el.clientWidth;
    sessionView.timelineTurns = turns;
    sessionView.timelineWidth = cardWidth;
    // Mirrors the row grid: label, duration and cost columns sit beside the plot unless the narrow layout stacks them.
    const plotWidth = cardWidth > 0 ? Math.max(120, cardWidth <= 640 ? cardWidth - 18 : cardWidth - 344) : 600;
    const charWidth = 100 * 7 / plotWidth;
    const { breaks, position } = sessionTimeScale(first, first + range);
    const ticks = sessionAxisLabels(first, first + range, breaks, [0.5], charWidth).map(({ left, label }) =>
      `<span class="session-time-tick" style="left:${left}%">${esc(label)}</span>`).join('');
    const marks = breaks.map(g => `<i class="session-time-break-label" style="left:${g.left}%;width:${g.width}%" title="${esc(gapLabel(g))}">//</i>`).join('');
    const gutters = breaks.map(g => `<i class="session-time-break" style="left:${g.left}%;width:${g.width}%"></i>`).join('');
    const bar = (r, label, color, duration) => {
      const left = position(r.start), width = position(endOf(r)) - left;
      const tip = `${label} · ${stamp(r.start)} · ${recorded(r.durationMs, duration)}`;
      return `<i class="session-time-bar${width ? '' : ' point'}" title="${esc(tip)}" style="left:${left}%;width:${width}%;background:${color}"></i>`;
    };
    const models = new Set();
    const rows = timed.map(({ turn, index, calls }) => {
      const label = turnLabel(index);
      const duration = recorded(turn.durationMs, activityDuration), cost = recorded(turn.cost, estimatedCost);
      const lanes = [];
      for (const c of calls) {
        models.add(c.model);
        const lane = lanes.find(l => l.end <= c.start && l.start !== c.start) || { bars: [] };
        if (!lane.bars.length) lanes.push(lane);
        lane.start = c.start;
        lane.end = endOf(c);
        lane.bars.push(bar(c, c.model, modelColor(c.model), ms));
      }
      const plot = [bar(turn, label, 'var(--muted)', activityDuration), ...lanes.map(l => l.bars.join(''))]
        .map(lane => `<span class="session-time-lane">${lane}</span>`).join('');
      const coverage = calls.length < turn.calls.length ? `<span class="muted">${fmt(calls.length)} of ${fmt(turn.calls.length)} model calls charted</span>` : '';
      return `<button type="button" class="session-turn-row" aria-controls="${turnId(index)}" aria-label="${esc(`Open ${label}. Start: ${stamp(turn.start)}. Duration: ${duration}. Estimated cost: ${cost}.`)}">` +
        `<strong>${esc(label)}</strong><span class="session-time-cell" aria-hidden="true"><span class="session-time-plot${gutters ? ' has-breaks' : ''}">${gutters}${plot}</span>${coverage}</span>` +
        `<span>${esc(duration)}</span><span>${esc(cost)}</span></button>`;
    });
    el.innerHTML = '<div class="legend"><span><i style="background:var(--muted)"></i>Chat turn</span>' +
      [...models].map(model => `<span>${modelCell(model)}</span>`).join('') + '</div>' +
      '<div class="session-turn-header muted" aria-hidden="true"><span>Chat turn</span><span class="session-time-axis">' +
      `<span>Local time</span>${marks ? `<span class="session-time-break-labels">${marks}</span>` : ''}` +
      `<span class="session-time-ticks">${ticks}</span></span><span>Duration</span><span>Est. cost</span></div>` +
      rows.join('') + sessionGapNote(breaks);
  }

  function operationResult(r) {
    const labels = { stop: 'Stopped', tool_calls: 'Requested tools', length: 'Token limit reached', content_filter: 'Content filtered' };
    if ([r.error, ...r.finishReasons].some(v => /^(?:canceled|cancelled)(?:error)?$/i.test(v || ''))) return 'Cancelled';
    if (r.error || r.finishReasons.includes('error')) return 'Failed';
    if (r.finishReasons.length) return [...new Set(r.finishReasons.map(s => Object.hasOwn(labels, s) ? labels[s] : s))].join(', ');
    return r.statusCode === 1 ? 'Completed' : 'Not recorded';
  }

  function renderSessionTurns(open = new Set()) {
    const { turns, unlinked } = sessionView.data;
    const shown = turns.slice(0, sessionView.turns);
    const details = (calls, turn, i) => {
      const limit = sessionView.calls.get(i) || SESSION_PAGE.calls;
      const facts = turn ? [
        ['Result', operationResult(turn)],
        ['Duration', recorded(turn.durationMs, activityDuration)],
        ['Tokens in / out', `${recorded(turn.inputTokens)} / ${recorded(turn.outputTokens)}`],
        ['Estimated cost', recorded(turn.cost, v => `${estimatedCost(v)} · ${credits(v)} AI credits`)],
        ['Tools used', turn.tools.map(([name, count]) => `${name} ×${fmt(count)}`).join(', ') || '–'],
      ] : [];
      const callTable = calls.length ? tableHtml([
        { label: '#', num: true, value: (_, n) => n + 1 },
        { label: 'Time', value: c => clock(c.start ?? c.time) },
        { label: 'Duration', num: true, value: c => ms(c.durationMs) },
        { label: 'Model', html: c => modelCell(c.model) },
        { label: 'Requested', value: c => c.requested !== c.model ? c.requested || '–' : '–' },
        { label: 'Type', value: c => c.requestType || '–' },
        { label: 'Result', value: operationResult },
        { label: 'Input', num: true, value: c => recorded(c.inputTokens) },
        { label: 'Output', num: true, value: c => recorded(c.outputTokens) },
        { label: 'Cached', num: true, value: c => recorded(c.cacheReadTokens) },
        { label: 'AI credits', num: true, value: c => recorded(c.nanoAiu, credits) },
        { label: 'Est. cost', num: true, value: c => recorded(c.nanoAiu, estimatedCost) },
        { label: 'Error', value: c => c.error || '–' },
      ], calls.slice(0, limit), 'session-call-table') : window.Charts.none('No model calls recorded');
      const summary = `${turn && turn.start !== undefined ? `${dateTime(turn.start)} · ` : ''}${fmt(calls.length)} model call(s)`;
      const more = calls.length > limit ? `<button type="button" class="session-more" data-session-more="${i}">Show more calls (${fmt(calls.length - limit)} remaining)</button>` : '';
      return `<details class="session-invocation" id="${turnId(i)}"${open.has(turnId(i)) ? ' open' : ''}>` +
        `<summary><strong>${esc(turn ? turnLabel(i) : 'Unlinked calls')}</strong> <span class="muted">· ${esc(summary)}</span></summary>` +
        (facts.length ? '<div class="session-facts">' + facts.map(([key, value]) => `<span><span class="muted">${esc(key)}:</span> ${esc(value)}</span>`).join('') + '</div>' : '') +
        `<div class="table-wrap">${callTable}</div>${more}</details>`;
    };
    const more = turns.length > shown.length ? `<button type="button" class="session-more" data-session-more="turns">Show more chat turns (${fmt(turns.length - shown.length)} remaining)</button>` : '';
    $('sessionTurnDetails').innerHTML = shown.map((turn, i) => details(turn.calls, turn, i)).join('') + more +
      (unlinked.length ? details(unlinked, undefined, turns.length) : '');
    renderSessionTurnTimeline(shown);
  }

  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => {
      if (sessionView && $('sessionContext').clientWidth !== sessionView.contextWidth) renderSessionContext();
    }).observe($('sessionContext'));
    new ResizeObserver(() => {
      const turns = sessionView?.timelineTurns;
      if (turns && $('sessionTurnTimeline').clientWidth !== sessionView.timelineWidth) renderSessionTurnTimeline(turns);
    }).observe($('sessionTurnTimeline'));
  }

  $('sessionTurnTimeline').addEventListener('click', e => {
    const request = e.target.closest('button[aria-controls]');
    const details = request && $(request.getAttribute('aria-controls'));
    if (!details) return;
    details.open = true;
    const summary = details.querySelector('summary');
    summary.focus({ preventScroll: true });
    summary.scrollIntoView({ block: 'center' });
  });
  $('sessionTurnDetails').addEventListener('click', e => {
    const more = e.target.closest('button[data-session-more]')?.getAttribute('data-session-more');
    if (!more || !sessionView) return;
    const index = more === 'turns' ? sessionView.turns : Number(more);
    const open = new Set([...$('sessionTurnDetails').querySelectorAll('details[open]')].map(d => d.id));
    if (more === 'turns') sessionView.turns += SESSION_PAGE.turns;
    else sessionView.calls.set(index, (sessionView.calls.get(index) || SESSION_PAGE.calls) + SESSION_PAGE.calls);
    renderSessionTurns(open);
    $(turnId(index))?.querySelector('summary')?.focus();
  });
  $('sessionModelActivity').addEventListener('click', e => {
    if (!sessionView || !e.target.closest('button[data-session-more]')) return;
    sessionView.changes += SESSION_PAGE.changes;
    renderSessionModelActivity();
    $('sessionModelActivity').querySelector('button[data-session-more]')?.focus();
  });

  function activityTimelineLabels(bucketMs, timelineWindow) {
    // Automatic daily and weekly buckets use UTC; the preset windows use local calendar boundaries.
    const timeZone = timelineWindow ? undefined : 'UTC';
    const shortDate = (t, extra) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone, ...extra });
    const clockTime = t => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    return {
      formatX(t) {
        if (bucketMs > DAY_MS) return `${shortDate(t)} – ${shortDate(t + bucketMs - 1)}`;
        if (bucketMs === DAY_MS) return shortDate(t, { weekday: 'short' });
        const end = Math.min(t + bucketMs, timelineWindow?.boundaries.at(-1) ?? Infinity);
        const endLabel = new Date(t).toDateString() === new Date(end).toDateString() ? clockTime(end) : dateTime(end);
        return `${dateTime(t)} – ${endLabel}`;
      },
      formatTick: t => (bucketMs >= DAY_MS ? shortDate(t) : timelineWindow ? clockTime(t) : dateTime(t)),
    };
  }

  function renderTimeline(a, timelineWindow) {
    const bucketMs = a.timeline.bucketMs;
    $('bucketLabel').textContent = !bucketMs ? ''
      : bucketMs >= DAY_MS ? perBucket(bucketMs / DAY_MS, 'day')
        : bucketMs >= HOUR_MS ? perBucket(bucketMs / HOUR_MS, 'hour')
          : perBucket(bucketMs / 60e3, 'minute');
    columns($('timeline'), a.timeline.buckets, [
      { key: 'llmCalls', label: 'LLM calls', color: 'var(--c1)' },
      { key: 'toolCalls', label: 'Tool calls', color: 'var(--c2)' },
    ], {
      line: { key: 'inputTokens', label: 'Input tokens (right axis)', tipLabel: 'Input tokens', color: 'var(--c5)' },
      ...activityTimelineLabels(bucketMs, timelineWindow),
      empty: 'No timestamped activity',
    });
  }

  function renderLlm(a) {
    const models = a.llm.byModel.filter(m => !m.nes);
    const tokenBars = list => list.map(m => ({
      label: m.model,
      values: [m.inputTokens, m.outputTokens],
      text: `<span class="sub-val">${esc(fmt(m.inputTokens))} in</span><span class="sub-val">${esc(fmt(m.outputTokens))} out${m.inputTokens ? ` · ${esc(pct(m.outputTokens / m.inputTokens))}` : ''}</span>`,
    }));
    const tokenSeries = [{ label: 'Input tokens', color: 'var(--c1)' }, { label: 'Output tokens', color: 'var(--c3)' }];
    const tokenModels = models.filter(m => !/^(?:auto|hydrafusion|hydrafusion-max)$/i.test(m.model));
    hbar($('tokensByModel'), tokenBars(tokenModels), tokenSeries, { independent: true });
    donut($('callsByModel'), models.map(m => ({ label: m.model, value: m.calls })));
    countBars($('finishReasons'), a.llm.finishReasons, { color: 'var(--c3)', empty: 'No finish reasons recorded' });
    countBars($('errors'), a.errors, { color: 'var(--c6)', empty: 'No errors 🎉' });
    table($('latency'), [
      { key: 'model', label: 'Model' },
      { key: 'calls', label: 'Calls', num: true },
      { key: 'avgDurationS', label: 'Avg duration', num: true, render: r => secs(r.avgDurationS) },
      { key: 'maxDurationS', label: 'Max', num: true, render: r => secs(r.maxDurationS) },
      { key: 'avgTtftS', label: 'Avg time to first token', num: true, render: r => secs(r.avgTtftS) },
    ], a.llm.latency.filter(l => !l.nes), { empty: 'No latency data' });

    const nesUsage = new Map(a.llm.byModel.filter(m => m.nes).map(m => [m.model, m]));
    const nesLatency = new Map(a.llm.latency.filter(l => l.nes).map(l => [l.model, l]));
    const nesModels = [...new Set([...nesUsage.keys(), ...nesLatency.keys()])];
    $('nesCard').hidden = !nesModels.length;
    hbar($('nesTokens'), tokenBars([...nesUsage.values()]), tokenSeries, { independent: true, empty: 'No Next Edit Suggestions token usage recorded' });
    table($('nesTable'), [
      { key: 'model', label: 'Model' },
      { key: 'calls', label: 'Calls', num: true },
      { key: 'avgIn', label: 'Avg input tokens', num: true, render: r => fmt(r.avgIn, 0) },
      { key: 'avgOut', label: 'Avg output tokens', num: true, render: r => fmt(r.avgOut, 0) },
      { key: 'avgDurationS', label: 'Avg duration', num: true, render: r => secs(r.avgDurationS) },
      { key: 'avgTtftS', label: 'Avg time to first token', num: true, render: r => secs(r.avgTtftS) },
    ], nesModels.map(model => {
      const m = nesUsage.get(model);
      const l = nesLatency.get(model);
      return { model, calls: l?.fallbackCalls ?? m?.calls, avgIn: m?.calls ? m.inputTokens / m.calls : undefined,
        avgOut: m?.calls ? m.outputTokens / m.calls : undefined, avgDurationS: l?.avgDurationS, avgTtftS: l?.avgTtftS };
    }), { empty: 'No Next Edit Suggestions calls' });
  }

  function renderTools(a) {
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
      ['Agent turns', fmt(g.turnEvents)],
      ['Avg input tokens / turn', fmt(g.avgInputTokensPerTurn, 0)],
      ['Avg output tokens / turn', fmt(g.avgOutputTokensPerTurn, 0)],
      ...Object.entries(g.byAgent).map(([k, v]) => [`Invocations · ${k}`, fmt(v)]),
    ]);
    const dist = g.toolCallsPerTurnDistribution;
    const s = dist.stats;
    const el = $('toolsPerTurn');
    if (!s.total) { el.innerHTML = window.Charts.none('No usable agent turn boundaries in this export'); } else {
      const stat = (label, value) => `<div><span class="muted">${esc(label)}</span><b>${esc(value)}</b></div>`;
      histogram(el, dist.bins, {
        unit: 'Turns', xLabel: 'Tool calls in turn', color: 'var(--c2)',
        formatX: b => (b.values ? `${fmt(b.from)}–${fmt(b.to)} tool calls` : `${b.label} tool call${b.label === '1' ? '' : 's'}`),
      });
      el.innerHTML = '<div class="dist-stats">' + [
        stat('Median', fmt(s.median)), stat('Mean', fmt(s.mean, 1)), stat('p90', fmt(s.p90)), stat('Max', fmt(s.max)),
        stat('No tools', `${(s.zeroShare * 100).toFixed(0)}%`),
      ].join('') + '</div>' + el.innerHTML;
    }
  }

  function renderEdits(a) {
    const e = a.edits;
    hbar($('editsByLanguage'), e.byLanguage.map(l => ({ label: l.language, values: [l.added, l.removed], text: `+${fmt(l.added)} / −${fmt(l.removed)}` })),
      [{ label: 'Lines added', color: 'var(--c3)' }, { label: 'Lines removed', color: 'var(--c6)' }], { empty: 'No code edit data' });

    const outcomes = new Map(e.bySource.filter(s => s.accepted + s.rejected > 0).map(s => [s.source, s]));
    for (const [source, events] of [['inline_chat', e.inline], ['chat_editing', e.feedback], ['chat_editing_hunk', e.hunks]]) {
      const { accepted = 0, rejected = 0 } = events;
      if (!outcomes.has(source) && accepted + rejected > 0) outcomes.set(source, { source, accepted, rejected });
    }
    const rows = [...outcomes.values()].sort((a, b) => (b.accepted + b.rejected) - (a.accepted + a.rejected))
      .map(s => ({ label: s.source, values: [s.accepted, s.rejected], text: `${pct(s.accepted / (s.accepted + s.rejected))} accepted` }));
    hbar($('editOutcomes'), rows, [{ label: 'Accepted', color: 'var(--c3)' }, { label: 'Rejected', color: 'var(--c6)' }], { empty: 'No edit outcomes' });

    const label = d => (d >= 60000 ? d / 60000 + ' min' : d / 1000 + ' s');
    const survivalEl = $('survival');
    if (!e.survival.length) { survivalEl.innerHTML = window.Charts.none('No edit survival data'); } else {
      // Shared y-axis so sources can be compared at a glance.
      const minRate = Math.min(0.5, ...e.survival.flatMap(src => src.points.map(s => Math.min(s.avgFourGram, s.avgNoRevert))));
      survivalEl.innerHTML = e.survival.map((src, i) => {
        const counts = src.points.map(s => s.samples);
        const lo = Math.min(...counts), hi = Math.max(...counts);
        const range = lo === hi ? fmt(lo) : `${fmt(lo)}–${fmt(hi)}`;
        return `<section class="survival-source"><header><h3><code>${esc(src.source)}</code></h3><span class="muted">${esc(range)} sample${hi === 1 ? '' : 's'} per delay</span></header><div id="survival-${i}"></div></section>`;
      }).join('');
      e.survival.forEach((src, i) => lines($(`survival-${i}`),
        src.points.map(s => ({ label: label(s.delayMs), values: [s.avgFourGram, s.avgNoRevert] })),
        [{ label: '4-gram survival', color: 'var(--c1)' }, { label: 'No-revert survival', color: 'var(--c3)' }],
        { percent: true, min: minRate, max: 1 }));
    }
  }

  const badge = (text, cls) => ` <span class="tag ${cls || ''}">${esc(text)}</span>`;

  function renderCapabilities(a) {
    const c = a.capabilities;
    const lastUsed = { key: 'lastUsed', label: 'Last used', render: r => esc(dateOnly(r.lastUsed)) };
    const recencyColumns = [
      { key: 'lastLoaded', label: 'Last loaded', render: r => esc(dateOnly(r.lastLoaded)) },
      lastUsed,
    ];
    table($('capAgents'), [
      { key: 'name', label: 'Agent', render: r => esc(r.name) + (r.subagent ? badge('subagent') : '') + (r.custom ? badge('custom', 'custom') : '') },
      { key: 'count', label: 'Invocations', num: true },
      { key: 'turns', label: 'Turns', num: true, render: r => fmt(r.turns || undefined) },
      { key: 'failures', label: 'Failed', num: true },
      { key: 'avgMs', label: 'Avg duration', num: true, render: r => ms(r.avgMs) },
      { key: 'inputTokens', label: 'Tokens in / out', num: true, render: r => `${esc(fmt(r.inputTokens))} / ${esc(fmt(r.outputTokens))}` },
      lastUsed,
    ], c.agents, { empty: 'No agent invocations' });
    countBars($('llmByAgent'), c.llmCallsByAgent, { color: 'var(--c4)', label: 'LLM calls', empty: 'No agent-attributed LLM calls' });

    const hasUse = s => s.count > 0 || s.lastUsed !== undefined;
    const used = c.skills.filter(hasUse);
    const unused = c.skills.filter(s => !hasUse(s));
    table($('capSkills'), [
      { key: 'name', label: 'Skill', render: r => `<code>${esc(r.name)}</code>` },
      { key: 'count', label: 'Invocations', num: true, render: r => fmt(r.count || undefined) },
      { key: 'failures', label: 'Failed', num: true, render: r => fmt(r.count ? r.failures : undefined) },
      { key: 'avgMs', label: 'Avg duration', num: true, render: r => ms(r.avgMs) },
      { key: 'availableIn', label: 'Loaded in', num: true, render: r => (r.availableIn ? `${fmt(r.availableIn)} conv.` : '–') },
      ...recencyColumns,
    ], used, { empty: c.skills.length ? 'No skill invocations' : 'No skill data' });
    $('capSkillsUnused').innerHTML = unused.length
      ? `<div class="muted sub-head">Loaded but never invoked (${unused.length})</div><div class="attrs">${unused.map(s => `<span class="attr" title="${esc(`Loaded in ${s.availableIn} conversation(s). Last loaded: ${dateOnly(s.lastLoaded)}. Last used: ${dateOnly(s.lastUsed)}.`)}">${esc(s.name)}</span>`).join('')}</div>`
      : '';

    const serverName = s => (s.resolved ? esc(s.name) : `<code title="${esc('sha256 ' + s.id + ' — add the server to a local MCP config to resolve it')}">${esc(s.name)}</code>`);
    table($('capMcp'), [
      { key: 'name', label: 'MCP server', render: serverName },
      { key: 'calls', label: 'Tool calls', num: true },
      { key: 'tools', label: 'Tools used', num: true, render: r => fmt(r.tools.length) },
      { key: 'failures', label: 'Failed', num: true },
      { key: 'avgMs', label: 'Avg duration', num: true, render: r => ms(r.avgMs) },
      { key: 'availableIn', label: 'Loaded in', num: true, render: r => (r.availableIn ? `${fmt(r.availableIn)} conv.` : '–') },
      ...recencyColumns,
    ], c.mcp.servers, { empty: 'No MCP servers or tool calls' });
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
      ...recencyColumns,
      { key: 'availableIn', label: 'Loaded in', num: true, render: r => `${fmt(r.availableIn)} conv.` },
    ], c.customAgents, { empty: 'No custom agents' });

    hbar($('permissions'), c.permissions.map(p => ({ label: p.kind, values: [p.approved, p.denied, p.other] })),
      [{ label: 'Approved', color: 'var(--c3)' }, { label: 'Denied', color: 'var(--c6)' }, { label: 'Other', color: 'var(--c5)' }],
      { empty: 'No permission requests' });

    table($('capTimings'), [
      { key: 'name', label: 'Phase', render: r => `<code>${esc(r.name)}</code>` },
      { key: 'count', label: 'Sessions', num: true },
      { key: 'avgMs', label: 'Avg', num: true, render: r => ms(r.avgMs) },
      { key: 'maxMs', label: 'Max', num: true, render: r => ms(r.maxMs) },
    ], c.startupTimings, { empty: 'No startup timings' });

    const ix = a.interactions;
    countBars($('promptSources'), ix.promptSources, { color: 'var(--c1)', label: 'prompts', empty: 'No prompts by source' });
    countBars($('agentModes'), ix.agentModes, { color: 'var(--c2)', label: 'prompts', empty: 'No prompts by agent mode' });
    const triggers = Object.fromEntries([
      ...Object.entries(ix.skillTriggers).map(([k, v]) => [`skill: ${k}`, v]),
      ...Object.entries(ix.aborts).map(([k, v]) => [`abort: ${k}`, v]),
    ]);
    countBars($('skillTriggers'), triggers, { color: 'var(--c4)', label: 'triggers', empty: 'No skill triggers or session aborts' });
  }

  function attrChips(attrs) {
    return '<div class="attrs">' + attrs.map(x => `<span class="attr" title="${esc(x.type + ' · e.g. ' + x.samples.join(' | '))}">${esc(x.key)}</span>`).join('') + '</div>';
  }

  function clearInventory() {
    for (const id of ['recordTypes', 'resourceAttrs', 'eventCatalog', 'metricCatalog', 'spanCatalog', 'sessions']) $(id).innerHTML = '';
    if (window.__analysis) {
      delete window.__analysis.resourceAttributes;
      delete window.__analysis.catalogs;
    }
  }

  function clearExplorer() {
    $('explorerCount').textContent = '';
    $('explorer').innerHTML = '';
  }

  function clearDeferredPanels() {
    clearInventory();
    clearExplorer();
  }

  function renderInventoryForSelection() {
    if (!state.parsed || !$('inventoryPanel').open || !window.__analysis) return;
    const inventory = window.CopilotOtel.analyzeInventory(state.records, {
      sessionId: $('sessionFilter').value || undefined,
      sessionIds: state.periodSessionIds,
    });
    Object.assign(window.__analysis, inventory);
    renderInventory(window.__analysis);
  }

  function renderInventory(a) {
    const s = a.summary;
    donut($('recordTypes'), [
      { label: 'Log records (events)', value: s.logs, color: 'var(--c1)' },
      { label: 'Metric export batches', value: s.metricExports, color: 'var(--c2)' },
      { label: 'Spans', value: s.spans, color: 'var(--c3)' },
      { label: 'Empty {} (lost spans)', value: s.lostSpans, color: 'var(--c5)' },
      { label: 'Unrecognized', value: s.unknown, color: 'var(--c6)' },
    ], { center: state.periodSessionIds ? fmt(s.records) + ' records' : fmt(s.lines) + ' lines' });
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
    if (!$('explorerPanel').open) return;
    const kind = $('kindFilter').value;
    const q = $('textFilter').value.trim().toLowerCase();
    const sessionId = $('sessionFilter').value;
    const period = state.periodSessionIds;
    const sessionOf = (sessionId || period) && window.CopilotOtel.sessionResolver(state.records);
    const matches = [];
    for (const r of state.records) {
      if (kind && r.kind !== kind) continue;
      if (period || (sessionId && r.resource)) {
        const id = sessionOf(r);
        if ((period && (!r.resource || !period.has(id))) || (sessionId && id !== sessionId)) continue;
      }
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

  $('sessionFilter').addEventListener('change', () => updateSelection());
  $('inventoryPanel').addEventListener('toggle', () => {
    if ($('inventoryPanel').open) renderInventoryForSelection();
    else clearInventory();
  });
  $('explorerPanel').addEventListener('toggle', () => {
    if ($('explorerPanel').open) renderExplorer();
    else clearExplorer();
  });
  $('periodFilter').addEventListener('change', () => updateSelection());
  $('kindFilter').addEventListener('change', renderExplorer);
  let debounce;
  $('textFilter').addEventListener('input', () => { clearTimeout(debounce); debounce = setTimeout(renderExplorer, 200); });
  const chooseFile = () => {
    if (window.showOpenFilePicker) return openFile();
    $('fileInput').click();
  };
  $('openFile').addEventListener('click', chooseFile);
  $('openEmptyFile').addEventListener('click', chooseFile);
  $('cancelLoading').addEventListener('click', cancelLoading);
  $('downloadSession').addEventListener('click', downloadSession);
  $('fileInput').addEventListener('change', e => {
    const file = e.target.files[0];
    e.target.value = '';
    if (file) return loadFile(file);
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

  window.addEventListener('hashchange', () => {
    updateView();
    if (!state.parsed) return;
    $('loadError').hidden = true;
    render();
  });

  updateView();
  restoreFile();
})();
