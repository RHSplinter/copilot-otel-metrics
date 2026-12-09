/* Copilot Wrapped page: loads a local OTel export and renders story cards from CopilotWrapped.computeWrapped(). */
(function () {
  'use strict';

  const { esc, fmt } = window.Charts;
  const $ = id => document.getElementById(id);
  const state = { wrapped: null, sourceLabel: '', loadId: 0, controller: null, restoredHandle: null };

  const pct = v => Math.round(v * 100) + '%';
  const plural = (n, word) => `${fmt(n)} ${word}${n === 1 ? '' : 's'}`;
  const dateLabel = t => new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  const dayLabel = iso => new Date(iso + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  const hourLabel = h => new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: 'numeric' });
  const fmtBytes = n => (n > 1e9 ? (n / 1e9).toFixed(1) + ' GB' : n > 1e6 ? (n / 1e6).toFixed(1) + ' MB' : n > 1e3 ? (n / 1e3).toFixed(1) + ' KB' : n + ' B');

  // ---------------------------------------------------------------------------
  // Loading
  // ---------------------------------------------------------------------------

  function showEmpty() {
    $('loading').hidden = true;
    $('empty').hidden = false;
    $('stories').hidden = true;
    $('coverage').hidden = true;
    $('shareImage').hidden = true;
    $('repoToggle').hidden = true;
  }

  function showError(message) {
    $('loadError').textContent = message;
    $('loadError').hidden = false;
  }

  async function restoreFile() {
    showEmpty();
    if (!window.indexedDB) return;
    try {
      const handle = await window.FileAccess.restore();
      if (!handle) return;
      // Without a user gesture the browser can only use access that was already granted.
      if (await handle.queryPermission({ mode: 'read' }) === 'granted') return loadFile(null, handle);
      state.restoredHandle = handle;
      $('reconnectName').textContent = handle.name;
      $('reconnect').hidden = false;
    } catch (_) {
      // No remembered file; the user can open one.
    }
  }

  async function loadFile(file, handle) {
    const id = ++state.loadId;
    if (state.controller) state.controller.abort();
    state.controller = new AbortController();
    $('loadError').hidden = true;
    $('empty').hidden = true;
    $('loading').hidden = false;
    $('loadingTitle').textContent = `Loading ${handle ? handle.name : file.name}…`;
    $('loadingDetail').textContent = '';
    try {
      if (handle) {
        if (await handle.requestPermission({ mode: 'read' }) !== 'granted') throw new Error('File access was not granted.');
        file = await handle.getFile();
      }
      const size = file.size;
      const parsed = await window.CopilotOtel.parseJsonlStream(file.stream(), {
        signal: state.controller.signal,
        onProgress({ bytes, lines }) {
          if (id === state.loadId) $('loadingDetail').textContent = `Read ${fmtBytes(bytes)} / ${fmtBytes(size)} · ${fmt(lines)} lines`;
        },
      });
      if (id !== state.loadId) return;
      $('loadingDetail').textContent = 'Wrapping up your year…';
      await new Promise(resolve => setTimeout(resolve, 0));
      state.wrapped = window.CopilotWrapped.computeWrapped(parsed.records);
      state.sourceLabel = `${file.name} · ${fmtBytes(size)} (local file)`;
      $('loading').hidden = true;
      $('reconnect').hidden = true;
      render();
      if (handle && window.indexedDB) window.FileAccess.remember(handle).catch(() => {});
    } catch (error) {
      if (id !== state.loadId || error.name === 'AbortError') return;
      showEmpty();
      showError(`Unable to load data: ${error.message}`);
    }
  }

  async function chooseFile() {
    if (!window.showOpenFilePicker) return $('fileInput').click();
    try {
      const [handle] = await window.showOpenFilePicker({ id: 'copilot-otel', multiple: false });
      await loadFile(null, handle);
    } catch (error) {
      if (error.name !== 'AbortError') showError(`Unable to open file: ${error.message}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  const card = (cls, body) => `<section class="story ${cls}">${body}</section>`;
  const big = (value, label) => `<div class="big"><span class="value">${esc(value)}</span><span class="label">${esc(label)}</span></div>`;
  const ranked = (list, valueOf, labelOf = x => x.name) => `<ol class="ranked">${list.map((x, i) =>
    `<li><span class="rank">${i + 1}</span><span class="name" title="${esc(labelOf(x))}">${esc(labelOf(x))}</span><span class="count">${esc(valueOf(x))}</span></li>`).join('')}</ol>`;

  function rhythm(w) {
    const max = Math.max(...w.hours) || 1;
    const bars = w.hours.map((n, h) => `<div class="bar${h === w.peakHour ? ' peak' : ''}" style="height:${Math.max(2, n / max * 100)}%" title="${esc(hourLabel(h))}: ${esc(plural(n, 'call'))}"></div>`).join('');
    return `<div class="hours" role="img" aria-label="Activity by hour of day">${bars}</div><div class="hour-axis muted"><span>${esc(hourLabel(0))}</span><span>${esc(hourLabel(12))}</span><span>${esc(hourLabel(23))}</span></div>`;
  }

  function render() {
    const w = state.wrapped;
    $('loadError').hidden = true;
    if (w.empty) {
      showEmpty();
      showError('This export has no timestamped model or tool calls to summarize. Try a larger or more recent export.');
      return;
    }
    $('source').textContent = `${state.sourceLabel} · ${dateLabel(w.first)} → ${dateLabel(w.last)}`;
    const showRepos = $('showRepos').checked;
    const cards = [];

    cards.push(card('intro accent', `
      <div class="eyebrow">Your Copilot Wrapped</div>
      <h2 class="headline">${esc(dateLabel(w.first))} – ${esc(dateLabel(w.last))}</h2>
      <p class="lead">You worked with Copilot on <b>${esc(plural(w.activeDays, 'day'))}</b> across ${esc(plural(w.sessions, 'session'))}.</p>
      <div class="persona"><span class="persona-label">Your Copilot persona</span><span class="persona-name">${esc(w.persona.name)}</span><span class="muted">${esc(w.persona.description)}</span></div>`));

    cards.push(card('', `<h3>Consistency</h3>
      <div class="bigs">${big(fmt(w.activeDays), 'active days')}${big(fmt(w.longestStreak), 'day streak')}</div>
      <p>Your busiest day was <b>${esc(dayLabel(w.busiestDay.date))}</b>, with ${esc(plural(w.busiestDay.llmCalls, 'model call'))}.</p>`));

    cards.push(card('', `<h3>Your rhythm</h3>${rhythm(w)}
      <p>You peak around <b>${esc(hourLabel(w.peakHour))}</b>, and <b>${esc(w.favoriteWeekday)}</b> is your favourite day.</p>`));

    if (w.models.length) {
      cards.push(card('', `<h3>Favourite model</h3>
        <div class="feature">${esc(w.models[0].name)}</div>
        <p class="muted">${esc(pct(w.models[0].share))} of your model calls${w.models.length > 1 ? `, out of ${esc(plural(w.models.length, 'model'))} you used` : ''}.</p>
        ${w.models.length > 1 ? ranked(w.models.slice(0, 5), m => pct(m.share)) : ''}`));
    }

    cards.push(card('', `<h3>Volume</h3>
      <div class="bigs">${big(fmt(w.llmCalls), 'model calls')}${big(fmt(w.toolCalls), 'tool calls')}</div>
      ${w.inputTokens || w.outputTokens ? `<p>${esc(fmt(w.inputTokens))} tokens in, ${esc(fmt(w.outputTokens))} tokens out.</p>` : ''}`));

    if (w.tools.length) {
      cards.push(card('', `<h3>Top tools</h3>${ranked(w.tools, t => fmt(t.calls))}
        ${w.toolSuccessRate !== undefined ? `<p class="muted">${esc(pct(w.toolSuccessRate))} of tool calls succeeded.</p>` : ''}`));
    }

    if (w.linesAdded || w.linesRemoved) {
      cards.push(card('', `<h3>Code</h3>
        <div class="bigs">${big('+' + fmt(w.linesAdded), 'lines added')}${big('−' + fmt(w.linesRemoved), 'lines removed')}</div>`));
    }

    if (w.prompts) {
      const modes = Object.entries(w.modes).sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count }));
      cards.push(card('', `<h3>How you prompt</h3>${big(fmt(w.prompts), 'prompts')}${ranked(modes, m => pct(m.count / w.prompts))}`));
    }

    if (w.skills.length || w.subagents.length) {
      cards.push(card('', `${w.skills.length ? `<h3>Top skills</h3>${ranked(w.skills, s => fmt(s.count))}` : ''}
        ${w.subagents.length ? `<h3>Top subagents</h3>${ranked(w.subagents, s => fmt(s.count))}` : ''}`));
    }

    if (w.repoCount) {
      cards.push(card('', `<h3>Where you worked</h3>${big(fmt(w.repoCount), w.repoCount === 1 ? 'repository' : 'repositories')}
        ${showRepos ? ranked(w.repos, r => plural(r.count, 'session')) : '<p class="muted">Repository names are hidden. Use <b>Show repository names</b> to reveal them.</p>'}`));
    }

    if (w.clients.length) {
      cards.push(card('', `<h3>Where you used Copilot</h3>${ranked(w.clients, c => plural(c.count, 'session'))}`));
    }

    $('stories').innerHTML = cards.join('');
    $('stories').hidden = false;
    $('empty').hidden = true;
    $('shareImage').hidden = false;
    $('repoToggle').hidden = !w.repoCount;
    $('coverage').textContent = 'Wrapped covers only what your OTel export recorded: activity before OTel export was enabled, or from clients that ' +
      'export different telemetry, is not included. Days and hours use your local time zone.';
    $('coverage').hidden = false;
  }

  // ---------------------------------------------------------------------------
  // Shareable image (rendered locally; never includes repository names)
  // ---------------------------------------------------------------------------

  function shareImage() {
    const w = state.wrapped;
    if (!w || w.empty) return;
    const W = 1080, H = 1350;
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d');
    const font = (size, weight = 400) => `${weight} ${size}px -apple-system, "Segoe UI", Helvetica, Arial, sans-serif`;
    const gradient = ctx.createLinearGradient(0, 0, W, H);
    gradient.addColorStop(0, '#0d1117'); gradient.addColorStop(0.6, '#1b1f3b'); gradient.addColorStop(1, '#3b1f5c');
    ctx.fillStyle = gradient; ctx.fillRect(0, 0, W, H);
    const fit = (text, max) => {
      let t = String(text);
      while (ctx.measureText(t).width > max && t.length > 1) t = t.slice(0, -2) + '…';
      return t;
    };

    ctx.fillStyle = '#a371f7'; ctx.font = font(34, 600); ctx.fillText('MY COPILOT WRAPPED', 80, 130);
    ctx.fillStyle = '#8b949e'; ctx.font = font(30); ctx.fillText(`${dateLabel(w.first)} – ${dateLabel(w.last)}`, 80, 180);
    ctx.fillStyle = '#e6edf3'; ctx.font = font(84, 700); ctx.fillText(fit(w.persona.name, W - 160), 80, 300);
    ctx.fillStyle = '#c9d1d9'; ctx.font = font(32); ctx.fillText(fit(w.persona.description, W - 160), 80, 355);

    const stats = [
      [fmt(w.activeDays), 'active days'], [fmt(w.longestStreak), 'day streak'],
      [fmt(w.sessions), 'sessions'], [fmt(w.llmCalls), 'model calls'],
      [fmt(w.toolCalls), 'tool calls'], [w.linesAdded ? '+' + fmt(w.linesAdded) : fmt(w.inputTokens + w.outputTokens), w.linesAdded ? 'lines added' : 'tokens'],
    ];
    stats.forEach(([value, label], i) => {
      const x = 80 + (i % 2) * 470, y = 500 + Math.floor(i / 2) * 190;
      ctx.fillStyle = '#e6edf3'; ctx.font = font(80, 700); ctx.fillText(fit(value, 420), x, y);
      ctx.fillStyle = '#8b949e'; ctx.font = font(30); ctx.fillText(label, x, y + 50);
    });

    const facts = [
      w.models.length && ['Favourite model', w.models[0].name],
      w.tools.length && ['Top tool', w.tools[0].name],
      ['Peak hour', `${hourLabel(w.peakHour)} · ${w.favoriteWeekday}s`],
    ].filter(Boolean);
    facts.forEach(([label, value], i) => {
      const y = 1080 + i * 64;
      ctx.fillStyle = '#8b949e'; ctx.font = font(30); ctx.fillText(label, 80, y);
      ctx.fillStyle = '#e6edf3'; ctx.font = font(34, 600); ctx.fillText(fit(value, W - 520), 440, y);
    });

    ctx.fillStyle = '#6e7681'; ctx.font = font(24); ctx.fillText('From my GitHub Copilot OpenTelemetry export', 80, H - 50);
    canvas.toBlob(blob => {
      if (!blob) return showError('Unable to create the image in this browser.');
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'copilot-wrapped.png';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }, 'image/png');
  }

  // ---------------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------------

  $('openFile').addEventListener('click', chooseFile);
  $('openEmptyFile').addEventListener('click', chooseFile);
  $('reconnectFile').addEventListener('click', () => state.restoredHandle && loadFile(null, state.restoredHandle));
  $('fileInput').addEventListener('change', e => {
    const file = e.target.files[0];
    e.target.value = '';
    if (file) loadFile(file, null);
  });
  $('showRepos').addEventListener('change', () => state.wrapped && render());
  $('shareImage').addEventListener('click', shareImage);
  document.addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('dragging'); });
  document.addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
  document.addEventListener('drop', async e => {
    e.preventDefault();
    document.body.classList.remove('dragging');
    const file = e.dataTransfer.files[0];
    const item = e.dataTransfer.items && e.dataTransfer.items[0];
    if (!file) return;
    try {
      const handle = item && item.getAsFileSystemHandle ? await item.getAsFileSystemHandle() : null;
      await loadFile(handle ? null : file, handle);
    } catch (error) {
      showError(`Unable to load data: ${error.message}`);
    }
  });

  restoreFile();
})();
