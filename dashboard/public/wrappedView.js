/*
 * Copilot Wrapped view (#wrapped) of the dashboard: renders story cards from CopilotWrapped.computeWrapped()
 * for records the dashboard has already loaded. Exposes window.WrappedView.
 */
(function () {
  'use strict';

  const { esc, fmt } = window.Charts;
  const $ = id => document.getElementById(id);
  const state = { records: null, wrapped: null };

  const pct = v => Math.round(v * 100) + '%';
  const plural = (n, word) => `${fmt(n)} ${word}${n === 1 ? '' : 's'}`;
  const dateLabel = t => new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  const dayLabel = iso => new Date(iso + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  const hourLabel = h => new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: 'numeric' });

  function showError(message) {
    $('loadError').textContent = message;
    $('loadError').hidden = false;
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

  // Renders Wrapped for the loaded records; the summary is computed once per record set.
  function render(records, sourceLabel) {
    if (records !== state.records) {
      state.records = records;
      state.wrapped = window.CopilotWrapped.computeWrapped(records);
    }
    state.sourceLabel = sourceLabel;
    draw();
  }

  function hide() {
    $('wrapped').hidden = true;
    $('shareImage').hidden = true;
    $('repoToggle').hidden = true;
  }

  function draw() {
    const w = state.wrapped;
    $('wrapped').hidden = false;
    if (w.empty) {
      $('stories').hidden = true;
      $('coverage').hidden = true;
      $('shareImage').hidden = true;
      $('repoToggle').hidden = true;
      $('source').textContent = state.sourceLabel;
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

  $('showRepos').addEventListener('change', () => state.wrapped && !state.wrapped.empty && draw());
  $('shareImage').addEventListener('click', shareImage);

  window.WrappedView = { render, hide };
})();
