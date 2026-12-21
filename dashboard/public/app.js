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
    Object.assign(state, { records: [], parsed: null, sourceLabel: '', sourceRange: '', fileHandle: null, sessions: [], sessionPeriod: undefined, periodSessionIds: undefined, timelineWindow: undefined });
    state.renderId++;
    setUpdating(false);
    window.__analysis = undefined;
    clearDeferredPanels();
    $('source').textContent = 'No data loaded';
    $('periodFilter').value = 'month';
    $('sessionFilter').value = '';
    $('sessionFilter').innerHTML = '<option value="">All sessions</option>';
    $('downloadSession').hidden = true;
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
      $('downloadSession').hidden = true;
      $('notices').innerHTML = '';
      window.WrappedView.render(state.records, state.sourceLabel);
      return;
    }
    window.WrappedView.hide();
    populateSessions();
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
    const editsAcc = a.edits.bySource.reduce((t, x) => t + x.accepted, 0);
    const editsRej = a.edits.bySource.reduce((t, x) => t + x.rejected, 0);
    // Copilot CLI / agent host sessions emit no edit outcomes or per-session line counts.
    const selected = (state.sessions || []).find(x => x.id === $('sessionFilter').value);
    const cliSession = !!(selected && selected.cli);
    const cost = s.cost;
    const costValue = cost === undefined ? '-' : estimatedCost(cost);
    const costDetail = cost === undefined ? '' : `${credits(cost)} AI credits`;
    $('kpis').innerHTML = [
      kpi('Sessions', fmt(s.sessions)),
      kpi(!$('sessionFilter').value ? 'Overall est. cost' : $('sessionFilter').value === window.CopilotOtel.NO_SESSION_ID
        ? 'Unattributed est. cost' : 'Session est. cost', costValue, costDetail),
      kpi('Agent invocations', fmt(a.agent.invocations), a.agent.avgTurnsPerInvocation ? `${a.agent.avgTurnsPerInvocation.toFixed(1)} turns avg` : ''),
      kpi('LLM calls', fmt(s.llmCalls), modelCountLabel(a.llm)),
      kpi('Input / output tokens', `${fmt(s.inputTokens)} / ${fmt(s.outputTokens)}`,
        usageCalls ? `${fmt(s.inputTokens / usageCalls, 0)} / ${fmt(s.outputTokens / usageCalls, 0)} per call` : ''),
      kpi('Tool calls', fmt(s.toolCalls), s.toolCalls ? `${pct((s.toolCalls - s.toolFailures) / s.toolCalls)} success` : ''),
      cliSession ? '' : kpi('Lines added / removed', `+${fmt(s.linesAdded)} / −${fmt(s.linesRemoved)}`, 'accepted agent edits'),
      cliSession ? '' : kpi('Edit acceptance', editsAcc + editsRej ? pct(editsAcc / (editsAcc + editsRej)) : '–', `${fmt(editsAcc)} accepted · ${fmt(editsRej)} rejected`),
    ].join('');
  }

  function renderClients(timelineWindow) {
    const selected = (state.sessions || []).find(x => x.id === $('sessionFilter').value);
    const hasSession = !!selected && selected.id !== window.CopilotOtel.NO_SESSION_ID;
    $('sessionInfo').hidden = !hasSession;
    $('sessionIdValue').textContent = hasSession ? selected.id : '';
    $('downloadSession').hidden = !hasSession;
    $('fusionBadge').hidden = !hasSession || !selected.fusion.detected;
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
