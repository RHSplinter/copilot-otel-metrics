/* Static dashboard: reads local JSONL files, runs the shared parser and renders all sections. */
(function () {
  'use strict';

  const { hbar, countBars, donut, columns, lines, histogram, table, statList, fmt, esc } = window.Charts;
  const $ = id => document.getElementById(id);

  const state = { records: [], parsed: null, sourceLabel: '', sourceRange: '', fileHandle: null, loadId: 0, loadController: null, renderId: 0, sessions: [], periodSessionIds: undefined, timelineWindow: undefined };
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
    Object.assign(state, { records: [], parsed: null, sourceLabel: '', sourceRange: '', fileHandle: null, sessions: [], periodSessionIds: undefined, timelineWindow: undefined });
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
    state.sessions = window.CopilotOtel.listSessions(state.records);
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
    const sel = $('sessionFilter');
    const current = sel.value;
    const period = $('periodFilter').value;
    let shown = state.sessions.filter(s => s.id !== window.CopilotOtel.NO_SESSION_ID && !s.empty);
    state.periodSessionIds = undefined;
    state.timelineWindow = undefined;
    if (period) {
      const bounds = periodBounds(period);
      shown = shown.filter(s => {
        const time = s.firstActivity ?? s.first;
        return time >= bounds.from && time < bounds.until;
      });
      state.periodSessionIds = new Set(shown.map(s => s.id));
      if (period === 'today' || period === '7') state.timelineWindow = calendarTimelineWindow(period, bounds);
    }
    const unassigned = period ? undefined : state.sessions.find(s => s.id === window.CopilotOtel.NO_SESSION_ID);
    sel.innerHTML = '<option value="">All sessions (' + shown.length + ')</option>' + shown.map(s => {
      const where = s.repo && s.label !== s.repo ? s.repo + (s.branch ? ' @ ' + s.branch : '') : '';
      const clients = (s.clientDetails || []).map(c => c.client + (c.serviceName ? ` (${c.serviceName}${c.serviceVersion ? ' ' + c.serviceVersion : ''})` : ''));
      const tip = [s.label.length > 80 ? s.label : '', s.id, where, ...clients, s.repos.length > 1 ? 'Repos: ' + s.repos.join(', ') : '', s.tags.length ? 'Copilot Fusion session' : ''].filter(Boolean).join('\n');
      const tags = s.tags.map(tag => `[${tag}] `).join('');
      const label = s.label.length > 80 ? s.label.slice(0, 79) + '…' : s.label;
      const started = s.firstActivity ?? s.first;
      return `<option value="${esc(s.id)}" title="${esc(tip)}">${esc(tags)}${esc(label)}${started !== undefined ? ' · ' + esc(dateTime(started)) : ''}</option>`;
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
    renderFusion(a);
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
    if (state.periodSessionIds?.size === 0) notes.push('<div class="notice info" role="status">No sessions started in this date range.</div>');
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
    const costValue = cost.nanoAiu === undefined ? '-' : estimatedCost(cost.nanoAiu);
    const costDetail = cost.nanoAiu === undefined ? '' : `${credits(cost.nanoAiu)} AI credits`;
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
    const context = $('clientContext');
    const overview = $('clientOverview');
    $('clientChartDescription').hidden = !!selected;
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
      $('clientSideTitle').textContent = 'Session activity';
      const dur = selected.firstActivity !== undefined && selected.last !== undefined ? selected.last - selected.firstActivity : undefined;
      statList($('clientSide'), [
        ['First seen', selected.first !== undefined ? dateTime(selected.first) : '–'],
        ['First activity', selected.firstActivity !== undefined ? dateTime(selected.firstActivity) : '–'],
        ['Last activity', selected.last !== undefined ? dateTime(selected.last) : '–'],
        ['Activity span', dur === undefined ? '–' : chatTurnDuration(dur)],
        ['Records', fmt(selected.records)],
      ]);
      return;
    }

    const sessions = (state.sessions || []).filter(s => s.id !== window.CopilotOtel.NO_SESSION_ID && !s.empty)
      .filter(s => !state.periodSessionIds || state.periodSessionIds.has(s.id))
      .flatMap(s => s.clientDetails.map(c => ({ client: c.client, start: c.firstActivity ?? c.first })));
    renderClientTimeline(sessions, timelineWindow);
  }

  // Stacked columns of first use, one series per client.
  function renderClientTimeline(sessions, timelineWindow) {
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
    $('clientSideTitle').textContent = `First use by ${hourly ? 'hour' : weekly ? 'week' : 'day'}`;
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
    $('fusionBody').hidden = true;
    $('fusionBadge').hidden = true;
    for (const id of ['fusionPattern', 'fusionModelUsage', 'fusionRouting', 'fusionRequestOverview', 'fusionInvocations']) $(id).innerHTML = '';
  }

  function renderFusion(a) {
    const f = a.fusion;
    clearFusion();
    const sessionId = $('sessionFilter').value;
    const hasSession = !!sessionId && sessionId !== window.CopilotOtel.NO_SESSION_ID;
    $('fusionPanel').hidden = !hasSession;
    $('downloadSession').hidden = !hasSession;
    $('fusionSessionId').hidden = !hasSession;
    $('fusionSessionIdValue').textContent = hasSession ? sessionId : '';
    // Keep the download available even if this session has no model calls to chart.
    if (!f || !(f.detected || f.models.some(m => m.calls))) return;
    fusionView.data = f;
    fusionView.invocations = FUSION_PAGE.invocations;
    fusionView.calls = {};
    const palette = window.Charts.COLORS || [];
    const byModel = new Map();
    for (const m of f.models) {
      const k = m.requestModel || m.responseModel || 'unknown';
      const e = byModel.get(k) || { model: k, calls: 0 };
      e.calls += m.calls;
      for (const key of ['inputTokens', 'outputTokens', 'nanoAiu']) {
        if (m[key] !== undefined) e[key] = (e[key] ?? 0) + m[key];
      }
      byModel.set(k, e);
    }
    const models = [...byModel.values()].sort((x, y) => y.calls - x.calls);
    fusionView.colors = new Map(models.map((m, i) => [m.model, palette[i % palette.length]]));
    $('fusionBody').hidden = false;
    $('fusionBadge').hidden = !f.detected;
    const hasCredits = models.some(m => m.nanoAiu !== undefined);
    $('fusionUsageTitle').textContent = hasCredits ? 'Tokens and AI credits per model' : 'Tokens per model';

    // Only shown when the telemetry actually carries it
    $('fusionPattern').innerHTML = f.pattern ? `<div class="muted">Pattern: ${esc(f.pattern.join(', '))}${f.roles ? ' · Roles: ' + esc(f.roles.join(', ')) : ''}</div>` : '';

    hbar($('fusionModelUsage'), models.map(m => ({ label: m.model, values: [m.inputTokens, m.outputTokens, ...(hasCredits ? [asCredits(m.nanoAiu)] : [])],
      text: [fmt(m.inputTokens) + ' in', fmt(m.outputTokens) + ' out', ...(hasCredits ? [m.nanoAiu === undefined ? 'Credits not recorded' : credits(m.nanoAiu) + ' credits'] : [])].map(t => `<span class="sub-val">${esc(t)}</span>`).join('') })),
      [{ label: 'Input tokens', color: 'var(--c1)' }, { label: 'Output tokens', color: 'var(--c2)' }, ...(hasCredits ? [{ label: 'AI credits', color: 'var(--c4)' }] : [])],
      { independent: true, empty: 'No token usage recorded' });
    renderFusionRouting(f.routing, palette);
    renderFusionInvocations();
  }

  // ---- Model routing (derived from per-call attributes and session span events) ----
  const modelKey = m => String(m || '').toLowerCase().replace(/(\d)-(?=\d)/g, '$1.');
  const ROLE_SERIES = [
    { key: 'user', label: 'User turn', color: 'var(--c1)' },
    { key: 'agent', label: 'Agent step', color: 'var(--c8)' },
    { key: 'sub-agent', label: 'Sub-agent', color: 'var(--c2)' },
    { key: 'compaction', label: 'Compaction', color: 'var(--c5)' },
    { key: 'unknown', label: 'Role not recorded', color: 'var(--muted)' },
  ];
  const meter = (fraction, color, title) =>
    `<span class="meter" title="${esc(title)}"><i style="width:${Math.max(0, Math.min(1, fraction || 0)) * 100}%;background:${color}"></i></span>`;
  const turnLink = turn => (turn === undefined ? '–'
    : `<button type="button" class="link" aria-controls="${requestId(turn)}">${esc(requestLabel(turn))}</button>`);
  const modelCell = m => swatch(m) + esc(m);

  function renderFusionRouting(r, palette) {
    const el = $('fusionRouting');
    if (!r) return;
    // Served models may be spelled differently (dots vs dashes) or never requested; give them a stable color.
    const byKey = new Map([...fusionView.colors].map(([m, c]) => [modelKey(m), c]));
    for (const m of [...r.profile.map(p => p.model), ...r.rerouted.map(x => x.served), ...r.context.servedRuns.map(x => x.model)]) {
      if (fusionView.colors.has(m)) continue;
      if (!byKey.has(modelKey(m))) byKey.set(modelKey(m), palette[byKey.size % palette.length]);
      fusionView.colors.set(m, byKey.get(modelKey(m)));
    }
    const { points, compactions } = r.context;
    if (!r.switches.length && !r.rerouted.length && !points.length && !compactions.length && !r.profile.length) return;

    const chips = [
      r.switches.length && [r.switches.length, r.switches.length === 1 ? 'model switch' : 'model switches', 'between consecutive main-agent calls'],
      r.rerouted.length && [r.rerouted.length, r.rerouted.length === 1 ? 'call served by another model' : 'calls served by another model', 'requested model differs from the model that answered'],
      r.switchCacheWriteTokens !== undefined && [fmt(r.switchCacheWriteTokens), 'tokens re-cached after switches', 'prompt-cache write tokens on the first call after each switch'],
      compactions.length && [compactions.length, compactions.length === 1 ? 'context compaction' : 'context compactions', 'automatic history summarization'],
    ].filter(Boolean);
    let html = chips.length ? (r.switches.length || r.rerouted.length ? '<h3>Model routing</h3>' : '') + '<div class="fusion-chips">' + chips.map(([v, label, tip]) =>
      `<span class="fusion-chip" title="${esc(tip)}"><b>${esc(String(v))}</b> ${esc(label)}</span>`).join('') + '</div>' : '';

    if (points.length) {
      html += '<h3>Context window of the main agent</h3><p class="muted">Tokens in the conversation context against the active model\'s limit. ' +
        'The band below shows which model served the main agent.</p>' + contextChart(r.context);
    }

    const tables = [];
    if (r.switches.length) {
      const maxWrite = Math.max(1, ...r.switches.map(s => s.cacheWriteTokens || 0));
      tables.push('<div><h3>Model switches</h3><p class="muted">The first call on a new model cannot reuse the previous model\'s prompt cache, so the context is cached again.</p>' +
        '<div class="table-wrap">' + tableHtml([
        { label: 'Time', value: s => clock(s.start) },
        { label: 'Chat turn', html: s => turnLink(s.turn) },
        { label: 'Switch', html: s => `${modelCell(s.from)} <span class="muted">→</span> ${modelCell(s.to)}` },
        { label: 'Tokens re-cached', html: s => s.cacheWriteTokens === undefined ? '–'
          : `<span class="meter-cell">${meter(s.cacheWriteTokens / maxWrite, 'var(--c4)', `${fmt(s.cacheWriteTokens)} cache write tokens`)}${esc(fmt(s.cacheWriteTokens))}</span>` },
        { label: 'Cache reused', num: true, value: s => (s.inputTokens && s.cacheReadTokens !== undefined ? pct(s.cacheReadTokens / s.inputTokens) : '–') },
      ], r.switches, 'fusion-routing') + '</div></div>');
    }
    if (r.rerouted.length) {
      tables.push('<div><h3>Calls served by a different model</h3><p class="muted">The requested model and the model that answered differ. The export does not record why.</p>' +
        '<div class="table-wrap">' + tableHtml([
        { label: 'Time', value: x => clock(x.start) },
        { label: 'Chat turn', html: x => turnLink(x.turn) },
        { label: 'Requested', html: x => modelCell(x.requested) },
        { label: 'Served by', html: x => modelCell(x.served) },
        { label: 'Tokens in / out', num: true, value: x => `${dash(x.inputTokens)} / ${dash(x.outputTokens)}` },
        { label: 'Est. cost', num: true, value: x => dash(x.nanoAiu, estimatedCost) },
      ], r.rerouted, 'fusion-routing') + '</div></div>');
    }
    html += tables.join('');

    if (r.profile.length) {
      const maxCalls = Math.max(1, ...r.profile.map(p => p.calls));
      const roles = ROLE_SERIES.filter(s => r.profile.some(p => p.roles[s.key]));
      const maxDuration = Math.max(1, ...r.profile.map(p => p.medianDurationMs || 0), ...r.profile.map(p => p.medianFirstChunkMs || 0));
      const timing = (v, color, label) => (v === undefined ? '–'
        : `<span class="meter-cell">${meter(v / maxDuration, color, `${label}: ${ms(v)}`)}${esc(ms(v))}</span>`);
      const recorded = key => r.profile.some(p => p[key] !== undefined);
      const hasRoles = roles.some(s => s.key !== 'unknown');
      // Columns without any recorded value (e.g. harnesses that do not export cache or timing) are left out.
      const cols = [
        hasRoles && { label: 'Calls by role', html: p => `<span class="meter-cell"><span class="meter" style="width:${Math.round(20 + (100 * p.calls) / maxCalls)}px">` +
          roles.filter(s => p.roles[s.key]).map(s => `<i title="${esc(`${s.label}: ${fmt(p.roles[s.key])}`)}" style="flex:${p.roles[s.key]};background:${s.color}"></i>`).join('') +
          `</span>${esc(fmt(p.calls))}</span>` },
        recorded('cacheHitRate') && { label: 'Prompt cache hit', html: p => (p.cacheHitRate === undefined ? '–'
          : `<span class="meter-cell">${meter(p.cacheHitRate, 'var(--c3)', 'Share of input tokens read from cache')}${esc(pct(p.cacheHitRate))}</span>`) },
        recorded('cacheWriteTokens') && { label: 'Tokens re-cached', num: true, value: p => dash(p.cacheWriteTokens) },
        recorded('medianDurationMs') && { label: 'Median call duration', html: p => timing(p.medianDurationMs, 'var(--c1)', 'Median call duration') },
        recorded('medianFirstChunkMs') && { label: 'Median time to first token', html: p => timing(p.medianFirstChunkMs, 'var(--c7)', 'Median time to first token') },
        recorded('reasoningTokens') && { label: 'Reasoning tokens', num: true, value: p => (p.reasoningTokens === undefined ? '–'
          : p.outputTokens ? `${fmt(p.reasoningTokens)} (${pct(p.reasoningTokens / p.outputTokens)} of output)` : fmt(p.reasoningTokens)) },
      ].filter(Boolean);
      if (cols.length) {
        html += '<h3>How each model was used</h3>' + (hasRoles ? '<div class="legend">' + roles.map(s => `<span><i style="background:${s.color}"></i>${esc(s.label)}</span>`).join('') + '</div>' : '') +
          '<div class="table-wrap">' + tableHtml([{ label: 'Model', html: p => modelCell(p.model) }, ...cols], r.profile, 'fusion-routing') + '</div>';
      }
    }
    el.innerHTML = html;
  }

  function contextChart({ points, compactions, servedRuns }) {
    const W = 1000, H = 240, padL = 50, padR = 12, padT = 12, plotH = 170, bandY = padT + plotH + 8, bandH = 12;
    const times = [...points.map(p => p.t), ...servedRuns.flatMap(x => [x.start, x.end]), ...compactions.flatMap(c => [c.start, c.end])].filter(Number.isFinite);
    const t0 = Math.min(...times), t1 = Math.max(...times), span = t1 - t0 || 1;
    const maxY = Math.max(1, ...points.map(p => Math.max(p.tokens, p.limit || 0))) * 1.08;
    const x = t => padL + ((t - t0) / span) * (W - padL - padR);
    const y = v => padT + plotH - (plotH * v) / maxY;
    let svg = '';
    for (let i = 0; i <= 4; i++) {
      const v = (maxY * i) / 4;
      svg += `<line class="grid-line" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}" /><text x="${padL - 6}" y="${y(v) + 3}" text-anchor="end">${fmt(v, 0)}</text>`;
    }
    for (let i = 0; i <= 4; i++) {
      const t = t0 + (span * i) / 4;
      svg += `<text x="${x(t)}" y="${H - 6}" text-anchor="${i === 0 ? 'start' : i === 4 ? 'end' : 'middle'}">${esc(clock(t))}</text>`;
    }
    const limits = points.filter(p => p.limit !== undefined);
    if (limits.length) {
      let d = `M${x(limits[0].t)},${y(limits[0].limit)}`;
      for (const p of limits.slice(1)) d += ` H${x(p.t)} V${y(p.limit)}`;
      d += ` H${x(t1)}`;
      svg += `<path d="${d}" class="ctx-limit" />`;
    }
    const line = points.map(p => `${x(p.t)},${y(p.tokens)}`).join(' ');
    svg += `<polygon points="${x(points[0].t)},${y(0)} ${line} ${x(points[points.length - 1].t)},${y(0)}" class="ctx-area" />` +
      `<polyline points="${line}" class="ctx-line" />`;
    for (const p of points) {
      const tip = `${clock(p.t)}\n${fmt(p.tokens)} of ${p.limit === undefined ? '?' : fmt(p.limit)} tokens` +
        (p.limit ? ` (${pct(p.tokens / p.limit)})` : '') + (p.messages !== undefined ? `\n${fmt(p.messages)} messages` : '');
      svg += `<circle cx="${x(p.t)}" cy="${y(p.tokens)}" r="4" class="ctx-point"><title>${esc(tip)}</title></circle>`;
    }
    for (const c of compactions) {
      const at = c.end ?? c.start;
      const result = c.preTokens !== undefined && c.postTokens !== undefined ? `${fmt(c.preTokens)} → ${fmt(c.postTokens)} tokens` : 'no completion recorded';
      const tip = `Compaction${c.model ? ` (${c.model})` : ''}: ${result}` +
        (c.messagesRemoved !== undefined ? `, ${fmt(c.messagesRemoved)} messages removed` : '') +
        (c.start !== undefined && c.end !== undefined ? `\n${clock(c.start)} – ${clock(c.end)}` : c.start !== undefined ? `\nStarted ${clock(c.start)}` : '');
      if (c.start !== undefined && c.end !== undefined) svg += `<rect x="${x(c.start)}" y="${padT}" width="${Math.max(2, x(c.end) - x(c.start))}" height="${plotH}" class="ctx-compaction-span" />`;
      const right = x(at) > W * 0.8;
      svg += `<g><title>${esc(tip)}</title><line x1="${x(at)}" x2="${x(at)}" y1="${padT}" y2="${padT + plotH}" class="ctx-compaction" />` +
        `<text x="${x(at) + (right ? -4 : 4)}" y="${padT + 10}" text-anchor="${right ? 'end' : 'start'}" class="ctx-compaction-label">${esc(c.preTokens !== undefined && c.postTokens !== undefined ? `Compacted ${fmt(c.preTokens)} → ${fmt(c.postTokens)}` : 'Compaction started')}</text></g>`;
    }
    if (servedRuns.length) svg += `<text x="${padL - 6}" y="${bandY + bandH - 2}" text-anchor="end">Model</text>`;
    for (const run of servedRuns) {
      const tip = `${run.model} · ${fmt(run.calls)} call${run.calls === 1 ? '' : 's'}\n${clock(run.start)} – ${clock(run.end)}`;
      svg += `<rect x="${x(run.start)}" y="${bandY}" width="${Math.max(2, x(run.end) - x(run.start))}" height="${bandH}" rx="2" style="fill:${colorOf(run.model)}"><title>${esc(tip)}</title></rect>`;
    }
    const served = [...new Map(servedRuns.map(run => [run.model, run])).keys()];
    const legend = '<span><i class="ctx-key-line"></i>Context tokens</span>' +
      (limits.length ? '<span><i class="ctx-key-limit"></i>Model context limit</span>' : '') +
      (compactions.length ? '<span><i class="ctx-key-compaction"></i>Compaction</span>' : '') +
      served.map(m => `<span>${swatch(m)}${esc(m)}</span>`).join('');
    return `<div class="legend">${legend}</div><div class="chart fusion-context"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Context window over time">${svg}</svg></div>`;
  }

  function focusChatTurn(e) {
    const button = e.target.closest && e.target.closest('button[aria-controls]');
    if (!button) return;
    const request = $(button.getAttribute('aria-controls'));
    if (!request) return;
    request.open = true;
    const summary = request.querySelector('summary');
    summary.focus({ preventScroll: true });
    summary.scrollIntoView({ block: 'center' });
  }
  $('fusionRouting').addEventListener('click', focusChatTurn);

  const requestLabel = i => `Chat turn ${fmt(i + 1)}`;
  const requestId = i => `fusion-request-${i + 1}`;

  function chatTurnDuration(durationMs) {
    const seconds = Math.floor(durationMs / 1000);
    if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
    if (seconds >= 60) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    return seconds === 0 && durationMs > 0 ? '<1s' : `${seconds}s`;
  }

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

  function timeBar(r, label, color, position, formatDuration = ms) {
    const left = position(r.start), width = position(endOf(r)) - left;
    const duration = Number.isFinite(r.durationMs) ? formatDuration(r.durationMs) : 'Duration not recorded';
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
        .map((call, n) => ({ call, n })).filter(({ call }) => call.startFromSpan);
      for (const { call } of request.calls) observe(call);
    }
    const range = Math.max(1000, last - first);
    const position = time => (time - first) / range * 100;
    const tickTime = new Intl.DateTimeFormat(undefined, {
      ...(new Date(first).toDateString() !== new Date(first + range).toDateString() ? { month: 'short', day: 'numeric' } : {}),
      hour: '2-digit', minute: '2-digit',
      ...(range < 300e3 ? { second: '2-digit' } : {}),
      ...(range < 5000 ? { fractionalSecondDigits: 3 } : {}),
    });
    const ticks = [0, 0.5, 1].map(f => `<span style="left:${f * 100}%">${esc(tickTime.format(first + f * range))}</span>`).join('');

    const models = new Set();
    const rows = requests.map(({ g, i, calls }) => {
      const label = requestLabel(i);
      const { estimate, partial } = requestCost(g);
      const cost = `${estimate}${partial ? ' (partial)' : ''}`;
      const duration = Number.isFinite(g.durationMs) ? chatTurnDuration(g.durationMs) : undefined;
      const durationDescription = duration === undefined ? 'Duration not recorded.' : `Duration: ${duration}.`;
      const description = `Open ${label}. Start: ${requestTime(g.start)}. ${durationDescription} Model calls: ${fmt(g.calls.length)}. Estimated cost: ${cost}.`;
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
      const requestLane = `<span class="fusion-time-lane">${timeBar(g, label, 'var(--muted)', position, chatTurnDuration)}</span>`;
      const coverage = calls.length < g.calls.length ? `<span class="muted">${fmt(calls.length)} of ${fmt(g.calls.length)} model calls charted</span>` : '';
      return `<button type="button" class="fusion-overview-row" aria-controls="${requestId(i)}" aria-label="${esc(description)}">` +
        `<strong>${esc(label)}</strong><span class="fusion-time-cell" aria-hidden="true"><span class="fusion-time-plot">${requestLane}${modelLanes}</span>${coverage}</span>` +
        `<span class="fusion-turn-duration">${esc(duration ?? '–')}</span><span>${esc(cost)}</span></button>`;
    }).join('');
    const legend = '<span><i style="background:var(--muted)"></i>Chat turn</span>' +
      [...models].map(model => `<span>${swatch(model)}${esc(model)}</span>`).join('');
    el.innerHTML = `<div class="legend">${legend}</div>` +
      `<div class="fusion-overview-header muted" aria-hidden="true"><span>Chat turn</span><span class="fusion-time-axis"><span class="fusion-time-axis-label">Local time</span><span class="fusion-time-ticks">${ticks}</span></span><span>Duration</span><span>Est. cost</span></div>` + rows;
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
      ['Duration', dash(g.durationMs, chatTurnDuration)],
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
      { label: 'Estimated cost', num: true, value: c => dash(c.nanoAiu, estimatedCost) },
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

  $('fusionRequestOverview').addEventListener('click', focusChatTurn);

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
  $('periodFilter').addEventListener('change', () => {
    populateSessions();
    return updateSelection();
  });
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
