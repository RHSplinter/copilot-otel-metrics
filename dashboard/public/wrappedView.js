/*
 * Copilot Wrapped view (#wrapped) of the dashboard: a swipeable, music-themed "world tour" deck built from
 * CopilotWrapped.computeWrapped() for records the dashboard has already loaded. Exposes window.WrappedView.
 */
(function () {
  'use strict';

  const { esc, fmt } = window.Charts;
  const $ = id => document.getElementById(id);
  const DAY_MS = 86400000;
  const state = { records: null, wrapped: null, index: 0, slides: [] };
  const motionPreference = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  let endVisit;

  const pct = v => Math.round(v * 100) + '%';
  const plural = (n, word, many) => `${fmt(n)} ${n === 1 ? word : many || word + 's'}`;
  const dateLabel = t => new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  const dayLabel = iso => new Date(iso + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  const hourLabel = h => new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const tourYear = w => {
    const a = new Date(w.first).getFullYear(), b = new Date(w.last).getFullYear();
    return a === b ? String(a) : `${a}–${b}`;
  };

  // The persona from wrapped.js, recast as a band act with the evidence behind it.
  const ACTS = {
    'Autopilot Pilot': { act: 'The Autopilot Arena Act', genre: 'Stadium rock', line: 'You press play and let the band run the whole show.' },
    'Night Owl': { act: 'The Midnight Rocker', genre: 'Late-night blues', line: 'Your loudest sets start after the house lights go down.' },
    'Early Bird': { act: 'The Sunrise Soloist', genre: 'Morning acoustic', line: 'You are sound-checking before the roadies arrive.' },
    'Weekend Warrior': { act: 'The Weekend Festival Act', genre: 'Festival rock', line: 'Saturdays and Sundays are when you take the big stage.' },
    'Model Explorer': { act: 'The Genre Hopper', genre: 'Experimental fusion', line: 'You keep swapping bandmates to find the perfect sound.' },
    'Tool Wrangler': { act: 'The One-Person Band', genre: 'Gear-heavy prog', line: 'More pedals than songs: Copilot plays every instrument for you.' },
    'Steady Builder': { act: 'The Session Legend', genre: 'Classic rock', line: 'Always in time, night after night.' },
  };
  const MODES = { autopilot: 'Backing track', plan: 'Rehearsal', interactive: 'Jam session' };
  const INSTRUMENTS = ['🎸', '🥁', '🎹', '🎷', '🎺'];

  function act(w) {
    const share = hrs => (w.actions ? hrs.reduce((s, h) => s + w.hours[h], 0) / w.actions : 0);
    const evidence = {
      'Autopilot Pilot': `${pct((w.modes.autopilot || 0) / (w.prompts || 1))} of your requests ran on a backing track (autopilot)`,
      'Night Owl': `${pct(share([22, 23, 0, 1, 2, 3, 4]))} of your activity happened between 10 PM and 5 AM`,
      'Early Bird': `${pct(share([5, 6, 7, 8]))} of your activity happened between 5 and 9 AM`,
      'Weekend Warrior': `${pct((w.weekdays[0] + w.weekdays[6]) / (w.actions || 1))} of your activity happened on weekends`,
      'Model Explorer': `${plural(w.models.length, 'model')} shared the stage`,
      'Tool Wrangler': `${(w.toolCalls / (w.llmCalls || 1)).toFixed(1)} tool riffs for every song`,
      'Steady Builder': `${plural(w.activeDays, 'tour day')} with a ${plural(w.longestStreak, 'night')} run`,
    }[w.persona.name];
    const base = ACTS[w.persona.name] || { act: w.persona.name, genre: 'Copilot rock', line: w.persona.description };
    return { ...base, evidence };
  }

  function showError(message) {
    $('loadError').textContent = message;
    $('loadError').hidden = false;
  }

  // ---------------------------------------------------------------------------
  // Slide building blocks
  // ---------------------------------------------------------------------------

  // data-count lets the active slide count up to the value; the text is already final for no-JS/reduced motion.
  const big = (value, label, prefix = '') => `<div class="big reveal"><span class="value" data-count="${Number(value) || 0}" data-prefix="${esc(prefix)}">${esc(prefix + fmt(value))}</span><span class="label">${esc(label)}</span></div>`;
  const ranked = (list, valueOf, labelOf = x => x.name, iconOf) => `<ol class="ranked reveal">${list.map((x, i) =>
    `<li><span class="rank"${iconOf ? ' aria-hidden="true"' : ''}>${iconOf ? iconOf(i) : i + 1}</span><span class="name" title="${esc(labelOf(x))}">${esc(labelOf(x))}</span><span class="count">${esc(valueOf(x))}</span></li>`).join('')}</ol>`;
  const head = (kicker, title) => `<div class="slide-kicker reveal">${esc(kicker)}</div><h2 class="slide-title reveal">${esc(title)}</h2>`;

  function tourCalendar(w) {
    const dayNumber = iso => Date.parse(iso + 'T00:00:00Z') / DAY_MS;
    const byDay = new Map(w.days.map(d => [dayNumber(d.date), d]));
    const end = dayNumber(w.days[w.days.length - 1].date);
    const start = Math.max(dayNumber(w.days[0].date), end - 365);
    const max = Math.max(...w.days.map(d => d.actions)) || 1;
    let cells = '';
    for (let n = start; n <= end; n++) {
      const d = byDay.get(n);
      const level = d ? Math.max(1, Math.ceil(d.actions / max * 4)) : 0;
      const star = d && d.date === w.busiestDay.date ? ' star' : '';
      const date = new Date(n * DAY_MS).toISOString().slice(0, 10);
      cells += `<i class="l${level}${star}" title="${esc(date)}${d ? ': ' + esc(plural(d.actions, 'call')) : ': day off'}"></i>`;
    }
    return `<div class="tour-calendar reveal" role="img" aria-label="Tour calendar: ${esc(plural(w.activeDays, 'show day'))} out of ${esc(plural(end - start + 1, 'day'))}">${cells}</div>`;
  }

  function equalizer(w) {
    const max = Math.max(...w.hours) || 1;
    const bars = w.hours.map((n, h) => `<div class="bar${h === w.peakHour ? ' peak' : ''}" style="--h:${Math.max(3, n / max * 100).toFixed(1)}%" title="${esc(hourLabel(h))}: ${esc(plural(n, 'call'))}"></div>`).join('');
    return `<div class="equalizer reveal" role="img" aria-label="Activity by hour of day, peaking at ${esc(hourLabel(w.peakHour))}">${bars}</div>
      <div class="hour-axis"><span>${esc(hourLabel(0))}</span><span>${esc(hourLabel(12))}</span><span>${esc(hourLabel(23))}</span></div>`;
  }

  function modelLineup(models) {
    const [headliner, ...supportingActs] = models.slice(0, 5);
    const bill = (model, index) => {
      const share = Math.max(0, Math.min(100, model.share * 100));
      return `<li class="band-act">
        <span class="band-act-number" aria-hidden="true">${String(index + 2).padStart(2, '0')}</span>
        <div class="band-act-details">
          <span class="band-act-role">${index === 0 ? 'Special guest' : 'On the bill'}</span>
          <strong class="band-act-name" title="${esc(model.name)}">${esc(model.name)}</strong>
          <div class="band-meter" role="meter" aria-label="${esc(model.name)} setlist share" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${share.toFixed(1)}">
            <span style="width:${share.toFixed(1)}%"></span>
          </div>
        </div>
        <span class="band-act-stat"><strong>${esc(pct(model.share))}</strong><span>${esc(plural(model.calls, 'song'))}</span></span>
      </li>`;
    };
    return `<div class="band-stage reveal">
        <span class="band-stage-note" aria-hidden="true">♪</span>
        <div class="band-headliner">
          <span class="band-act-role">#01 · Headliner</span>
          <strong class="band-headliner-name" title="${esc(headliner.name)}">${esc(headliner.name)}</strong>
          <span class="band-headliner-caption">Your most-played model takes the main stage</span>
        </div>
        <div class="band-headliner-stat"><strong>${esc(pct(headliner.share))}</strong><span>setlist share</span><small>${esc(plural(headliner.calls, 'song'))}</small></div>
      </div>
      ${supportingActs.length ? `<ol class="band-bill reveal">${supportingActs.map(bill).join('')}</ol>` : '<p class="slide-note reveal">A solo headline act: no other models made the setlist.</p>'}
      <p class="slide-note reveal">Setlist share is each model’s portion of your recorded model calls (songs).</p>`;
  }

  // ---------------------------------------------------------------------------
  // Slides
  // ---------------------------------------------------------------------------

  function buildSlides(w) {
    const slides = [];
    const add = (theme, title, html) => slides.push({ theme, title, html });
    const a = act(w);

    add('poster', 'The tour poster', `
      <div class="slide-kicker reveal">Now touring · ${esc(tourYear(w))}</div>
      <h2 class="poster-title reveal">The Copilot<br>World Tour</h2>
      <p class="poster-dates reveal">${esc(dateLabel(w.first))} – ${esc(dateLabel(w.last))}</p>
      <div class="bigs">${big(w.sessions, w.sessions === 1 ? 'show' : 'shows')}${big(w.activeDays, w.activeDays === 1 ? 'tour day' : 'tour days')}${w.models.length ? big(w.models.length, w.models.length === 1 ? 'bandmate' : 'bandmates') : ''}</div>
      <p class="slide-hint reveal">Swipe, tap the edges or use the arrow keys →</p>`);

    add('road', 'Tour days', `${head('On the road', 'Tour days')}
      <div class="bigs">${big(w.activeDays, `tour days out of ${fmt(w.daysCovered)} on the road`)}${big(w.longestStreak, w.longestStreak === 1 ? 'night run' : 'nights in a row')}</div>
      ${tourCalendar(w)}
      <p class="reveal">★ Sold-out night: <b>${esc(dayLabel(w.busiestDay.date))}</b>, with ${esc(plural(w.busiestDay.llmCalls, 'song'))} and ${esc(plural(w.busiestDay.actions - w.busiestDay.llmCalls, 'riff'))}.</p>`);

    add('stage', 'Showtime', `${head('Set times', 'Showtime')}
      ${equalizer(w)}
      <div class="bigs"><div class="big reveal"><span class="value">${esc(hourLabel(w.peakHour))}</span><span class="label">your prime-time slot</span></div><div class="big reveal"><span class="value">${esc(w.favoriteWeekday)}</span><span class="label">gig night</span></div></div>`);

    if (w.models.length) add('lineup', 'The lineup', `${head('Your Copilot band', 'The lineup')}${modelLineup(w.models)}`);

    add('amp', 'Turn it up to 11', `${head('The volume', 'Turn it up to 11')}
      <div class="bigs">${big(w.llmCalls, 'songs played (model calls)')}${big(w.toolCalls, 'riffs (tool calls)')}</div>
      ${w.inputTokens || w.outputTokens ? `<div class="bigs">${big(w.inputTokens, 'tokens heard from the crowd')}${big(w.outputTokens, 'tokens sung back')}</div>` : ''}`);

    if (w.tools.length) {
      add('gear', 'The instruments', `${head('Gear check', 'The instruments')}
        ${ranked(w.tools, t => plural(t.calls, 'riff'), t => t.name, i => INSTRUMENTS[i])}
        ${w.toolSuccessRate !== undefined ? `<p class="slide-note reveal">${esc(pct(w.toolSuccessRate))} of the notes were hit cleanly (successful tool calls).</p>` : ''}`);
    }

    if (w.linesAdded || w.linesRemoved) {
      const net = w.linesAdded - w.linesRemoved;
      add('studio', 'In the studio', `<span class="recording-badge reveal" aria-hidden="true">● REC</span>${head('Recording sessions', 'In the studio')}
        <div class="bigs">${big(w.linesAdded, 'lines laid down', '+')}${big(w.linesRemoved, 'lines cut in the edit', '−')}</div>
        <p class="reveal">Final mix: <b>${esc((net >= 0 ? '+' : '−') + fmt(Math.abs(net)))}</b> net lines.</p>`);
    }

    if (w.prompts) {
      const modes = Object.entries(w.modes).sort((x, y) => y[1] - x[1])
        .map(([mode, count]) => ({ name: MODES[mode] ? `${MODES[mode]} · ${mode}` : mode, count }));
      add('jam', 'Playing style', `${head('How you play', 'Playing style')}
        ${big(w.prompts, w.prompts === 1 ? 'request from the crowd (prompt)' : 'requests from the crowd (prompts)')}
        ${ranked(modes, m => pct(m.count / w.prompts))}`);
    }

    if (w.skills.length || w.subagents.length) {
      add('crew', 'The crew', `${head('Backstage', 'The crew')}
        ${w.skills.length ? `<h3 class="reveal">Signature licks (skills)</h3>${ranked(w.skills, s => plural(s.count, 'play'))}` : ''}
        ${w.subagents.length ? `<h3 class="reveal">Session musicians (subagents)</h3>${ranked(w.subagents, s => plural(s.count, 'gig'))}` : ''}`);
    }

    if (w.repoCount || w.clients.length) {
      add('venue', 'Venues', `${head('Where you played', 'Venues & stages')}
        ${w.repoCount ? big(w.repoCount, w.repoCount === 1 ? 'venue (repository)' : 'venues (repositories)') : ''}
        ${w.repos.length ? ranked(w.repos, r => plural(r.count, 'show')) : ''}
        ${w.clients.length ? `<h3 class="reveal">Stages (clients)</h3>${ranked(w.clients, c => plural(c.count, 'show'))}` : ''}`);
    }

    add('finale', 'Encore', `<div class="slide-kicker reveal">Encore · your sound is</div>
      <h2 class="finale-act reveal">${esc(a.act)}</h2>
      <span class="genre reveal">${esc(a.genre)}</span>
      <p class="finale-line reveal">${esc(a.line)}</p>
      ${a.evidence ? `<p class="slide-note reveal">Why: ${esc(a.evidence)}.</p>` : ''}
      <div class="finale-actions reveal"><button type="button" class="primary" data-action="share">Download tour poster</button><button type="button" data-action="restart">Play it again</button></div>`);

    return slides;
  }

  // ---------------------------------------------------------------------------
  // Deck
  // ---------------------------------------------------------------------------

  function stopPlayback() {
    endVisit?.();
    endVisit = null;
  }

  function playSlide(slide, previous, distance) {
    stopPlayback();
    if (motionPreference?.matches) return;

    const effects = [];
    if (slide.animate) {
      const direction = Math.sign(distance) || 1;
      const animate = (el, frames, duration, delay = 0) => effects.push(el.animate(frames, {
        duration, delay, easing: 'cubic-bezier(.22,.75,.22,1)', fill: 'backwards',
      }));
      // Dissolve directly to a distant stop instead of flying past every slide in between.
      if (previous && Math.abs(distance) > 1) {
        const transform = `translateX(${distance * 100}%)`;
        animate(previous, [{ transform, opacity: 1, zIndex: 1 }, { transform, opacity: 0, zIndex: 1 }], 360);
      }
      animate(slide.querySelector('.stage-lights'), [
        { transform: `translateX(${direction * 10}%) rotate(${direction * 6}deg) scale(1.12)`, opacity: .35 },
        { transform: 'none', opacity: 1 },
      ], 1250);
      slide.querySelectorAll('.reveal').forEach((el, i) => animate(el, [
        { transform: `perspective(800px) translate3d(${direction * 22}px, 16px, -38px) rotateY(${-direction * 4}deg)`, opacity: 0 },
        { transform: 'none', opacity: 1 },
      ], 640, Math.min(i, 6) * 55));
      slide.querySelectorAll('.equalizer .bar').forEach((el, i) => animate(el, [
        { transform: 'scaleY(0)' }, { transform: 'scaleY(1)' },
      ], 680, 140 + i * 18));
    }

    const counters = Array.from(slide.querySelectorAll('[data-count]'), el => ({
      el, target: Number(el.dataset.count), prefix: el.dataset.prefix,
    })).filter(c => c.target);
    const setCounts = progress => {
      for (const { el, target, prefix } of counters) {
        el.textContent = prefix + fmt(progress < 1 ? Math.round(target * progress) : target);
      }
    };
    let frame;
    if (window.requestAnimationFrame && counters.length) {
      const start = performance.now();
      const tick = now => {
        const t = Math.min(1, Math.max(0, (now - start) / 950));
        setCounts(1 - (1 - t) ** 3);
        frame = t < 1 ? window.requestAnimationFrame(tick) : null;
      };
      setCounts(0);
      frame = window.requestAnimationFrame(tick);
    }
    endVisit = () => {
      for (const effect of effects) effect.cancel();
      if (frame != null) {
        window.cancelAnimationFrame(frame);
        setCounts(1);
      }
    };
  }

  function go(index) {
    const deck = $('stories').querySelector('.deck');
    if (!deck) return;
    const count = state.slides.length;
    const i = Math.max(0, Math.min(count - 1, index));
    const distance = i - state.index;
    const slides = deck.querySelectorAll('.slide');
    const previous = deck.querySelector('.is-active');
    const track = deck.querySelector('.deck-track');
    track.classList.toggle('glide', previous !== null && Math.abs(distance) <= 1);
    track.style.transform = `translateX(${-i * 100}%)`;
    if (previous === slides[i]) return; // A cancelled drag still needs to snap back.
    state.index = i;
    slides.forEach((slide, n) => {
      const active = n === i;
      slide.classList.toggle('is-active', active);
      slide.setAttribute('aria-hidden', String(!active));
      slide.inert = !active;
    });
    playSlide(slides[i], previous, distance);
    deck.querySelectorAll('.deck-pip').forEach((pip, n) => {
      pip.classList.toggle('done', n < i);
      pip.classList.toggle('active', n === i);
      if (n === i) pip.setAttribute('aria-current', 'step'); else pip.removeAttribute('aria-current');
    });
    deck.querySelector('.deck-prev').disabled = i === 0;
    deck.querySelector('.deck-next').disabled = i === count - 1;
    deck.querySelector('.deck-count').textContent = `${i + 1} / ${count} · ${state.slides[i].title}`;
  }

  function wireDeck(deck) {
    const viewport = deck.querySelector('.deck-viewport');
    const track = deck.querySelector('.deck-track');
    let drag = null;

    deck.querySelector('.deck-prev').addEventListener('click', () => go(state.index - 1));
    deck.querySelector('.deck-next').addEventListener('click', () => go(state.index + 1));
    deck.querySelectorAll('.deck-pip').forEach(pip => pip.addEventListener('click', () => go(Number(pip.dataset.go))));
    deck.addEventListener('click', e => {
      const action = e.target.closest && e.target.closest('[data-action]');
      if (!action) return;
      if (action.dataset.action === 'share') shareImage();
      if (action.dataset.action === 'restart') go(0);
    });

    viewport.addEventListener('pointerdown', e => {
      if (e.button !== 0 || e.target.closest('button, a, input, label')) return;
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, dx: 0, width: viewport.clientWidth || 1 };
      track.classList.add('dragging');
    });
    viewport.addEventListener('pointermove', e => {
      if (!drag || e.pointerId !== drag.id) return;
      drag.dx = e.clientX - drag.x;
      if (Math.abs(drag.dx) > 8 && Math.abs(drag.dx) > Math.abs(e.clientY - drag.y)) {
        if (!drag.captured) { viewport.setPointerCapture(e.pointerId); drag.captured = true; }
        const edge = (state.index === 0 && drag.dx > 0) || (state.index === state.slides.length - 1 && drag.dx < 0);
        track.style.transform = `translateX(calc(${-state.index * 100}% + ${edge ? drag.dx / 3 : drag.dx}px))`;
      }
    });
    const end = e => {
      if (!drag || e.pointerId !== drag.id) return;
      const { dx, x, width } = drag;
      drag = null;
      track.classList.remove('dragging');
      if (e.type === 'pointercancel') return go(state.index);
      if (Math.abs(dx) > Math.min(80, width / 5)) return go(state.index + (dx < 0 ? 1 : -1));
      if (Math.abs(dx) < 8) {
        const rel = (x - viewport.getBoundingClientRect().left) / width;
        if (rel < 0.3) return go(state.index - 1);
        if (rel > 0.7) return go(state.index + 1);
      }
      go(state.index);
    };
    viewport.addEventListener('pointerup', end);
    viewport.addEventListener('pointercancel', end);
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  // Renders Wrapped for the loaded records; the summary is computed once per record set.
  function render(records, sourceLabel) {
    if (records !== state.records) {
      state.records = records;
      state.wrapped = window.CopilotWrapped.computeWrapped(records);
      state.index = 0;
    }
    state.sourceLabel = sourceLabel;
    draw();
  }

  function hide() {
    stopPlayback();
    $('wrapped').hidden = true;
    $('shareImage').hidden = true;
  }

  function draw() {
    stopPlayback();
    const w = state.wrapped;
    $('wrapped').hidden = false;
    if (w.empty) {
      state.slides = [];
      $('stories').hidden = true;
      $('coverage').hidden = true;
      $('shareImage').hidden = true;
      $('source').textContent = state.sourceLabel;
      showError('This export has no timestamped model or tool calls to summarize. Try a larger or more recent export.');
      return;
    }
    $('source').textContent = `${state.sourceLabel} · ${dateLabel(w.first)} → ${dateLabel(w.last)}`;
    state.slides = buildSlides(w);
    const count = state.slides.length;

    $('stories').innerHTML = `<div class="deck" role="region" aria-roledescription="carousel" aria-label="Your Copilot World Tour">
      <div class="deck-progress">${state.slides.map((s, i) => `<button type="button" class="deck-pip" data-go="${i}" aria-label="Slide ${i + 1}: ${esc(s.title)}"><span></span></button>`).join('')}</div>
      <div class="deck-viewport">
        <div class="deck-track">${state.slides.map((s, i) => `<section class="slide slide-${s.theme}" role="group" aria-roledescription="slide" aria-label="${i + 1} of ${count}: ${esc(s.title)}"><div class="stage-lights" aria-hidden="true"></div><div class="slide-body">${s.html}</div></section>`).join('')}</div>
      </div>
      <div class="deck-nav">
        <button type="button" class="deck-prev" aria-label="Previous slide">‹</button>
        <span class="deck-count" aria-live="polite"></span>
        <button type="button" class="deck-next" aria-label="Next slide">›</button>
      </div>
    </div>`;
    $('stories').hidden = false;
    wireDeck($('stories').querySelector('.deck'));
    go(state.index);

    $('shareImage').hidden = false;
    $('coverage').textContent = 'Wrapped covers only what your OTel export recorded: activity before OTel export was enabled, or from clients that ' +
      'export different telemetry, is not included. Days and hours use your local time zone.';
    $('coverage').hidden = false;
  }

  // ---------------------------------------------------------------------------
  // Shareable tour poster (rendered locally; never includes repository names)
  // ---------------------------------------------------------------------------

  function shareImage() {
    const w = state.wrapped;
    if (!w || w.empty) return;
    const a = act(w);
    const W = 1080, H = 1350;
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d');
    const font = (size, weight = 400) => `${weight} ${size}px -apple-system, "Segoe UI", Helvetica, Arial, sans-serif`;
    const gradient = ctx.createLinearGradient(0, 0, W * 0.4, H);
    gradient.addColorStop(0, '#12051f'); gradient.addColorStop(0.55, '#4a1069'); gradient.addColorStop(1, '#e8453c');
    ctx.fillStyle = gradient; ctx.fillRect(0, 0, W, H);
    const glow = ctx.createRadialGradient(W / 2, 0, 0, W / 2, 0, 700);
    glow.addColorStop(0, 'rgba(255,214,102,0.35)'); glow.addColorStop(1, 'rgba(255,214,102,0)');
    ctx.fillStyle = glow; ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = 'rgba(255,255,255,0.35)'; ctx.lineWidth = 4; ctx.strokeRect(40, 40, W - 80, H - 80);
    const fit = (text, max) => {
      let t = String(text);
      while (ctx.measureText(t).width > max && t.length > 1) t = t.slice(0, -2) + '…';
      return t;
    };
    const center = (text, y, size, weight, color, max = W - 200) => {
      ctx.font = font(size, weight); ctx.fillStyle = color; ctx.textAlign = 'center';
      ctx.fillText(fit(text, max), W / 2, y);
    };

    center(`NOW TOURING · ${tourYear(w)}`, 150, 32, 700, '#ffd666');
    center('THE COPILOT', 260, 96, 900, '#ffffff');
    center('WORLD TOUR', 360, 96, 900, '#ffffff');
    center(`${dateLabel(w.first)} – ${dateLabel(w.last)}`, 420, 32, 400, 'rgba(255,255,255,0.8)');
    center('STARRING', 520, 28, 700, '#ffd666');
    center(a.act, 590, 60, 800, '#ffffff');
    center(a.genre.toUpperCase(), 640, 28, 600, 'rgba(255,255,255,0.75)');

    const stats = [
      [fmt(w.sessions), w.sessions === 1 ? 'show' : 'shows'], [fmt(w.activeDays), 'tour days'], [fmt(w.longestStreak), 'night run'],
      [fmt(w.llmCalls), 'songs played'], [fmt(w.toolCalls), 'riffs'],
      w.linesAdded ? ['+' + fmt(w.linesAdded), 'lines recorded'] : [fmt(w.inputTokens + w.outputTokens), 'tokens'],
    ];
    stats.forEach(([value, label], i) => {
      const x = 200 + (i % 3) * 340, y = 790 + Math.floor(i / 3) * 170;
      ctx.textAlign = 'center';
      ctx.fillStyle = '#ffffff'; ctx.font = font(70, 800); ctx.fillText(fit(value, 300), x, y);
      ctx.fillStyle = 'rgba(255,255,255,0.75)'; ctx.font = font(28); ctx.fillText(label, x, y + 44);
    });

    if (w.models.length) {
      center('FEATURING', 1110, 28, 700, '#ffd666');
      center(w.models.slice(0, 3).map(m => m.name).join('  ·  '), 1165, 38, 600, '#ffffff');
    }
    center(`Prime time ${hourLabel(w.peakHour)} · Gig night ${w.favoriteWeekday}`, 1225, 28, 400, 'rgba(255,255,255,0.8)');
    center('From my GitHub Copilot OpenTelemetry export', H - 70, 22, 400, 'rgba(255,255,255,0.6)');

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

  $('shareImage').addEventListener('click', shareImage);
  motionPreference?.addEventListener?.('change', e => { if (e.matches) stopPlayback(); });
  document.addEventListener('keydown', e => {
    if ($('wrapped').hidden || !state.slides.length || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.target.closest && e.target.closest('input, textarea, select')) return;
    const moves = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity };
    if (!(e.key in moves)) return;
    e.preventDefault();
    const m = moves[e.key];
    go(Number.isFinite(m) ? state.index + m : m < 0 ? 0 : state.slides.length - 1);
  });

  window.WrappedView = { render, hide };
})();
