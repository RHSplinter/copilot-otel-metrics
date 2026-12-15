/* Tiny dependency-free chart helpers (HTML/SVG) so the dashboard also works inside a VS Code webview with a strict CSP. */
(function (root) {
  'use strict';

  const COLORS = ['var(--c1)', 'var(--c2)', 'var(--c3)', 'var(--c4)', 'var(--c5)', 'var(--c6)', 'var(--c7)', 'var(--c8)'];

  function esc(s) {
    return String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function fmt(n, digits) {
    if (n === undefined || n === null || Number.isNaN(n)) return '–';
    if (typeof n !== 'number') return String(n);
    const abs = Math.abs(n);
    if (abs >= 1e9) return (n / 1e9).toFixed(2) + 'B';
    if (abs >= 1e6) return (n / 1e6).toFixed(2) + 'M';
    if (abs >= 1e4) return (n / 1e3).toFixed(1) + 'k';
    return n.toLocaleString('en-US', { maximumFractionDigits: digits === undefined ? 2 : digits });
  }

  function niceStep(raw, whole) {
    const power = Math.pow(10, Math.floor(Math.log10(raw)));
    const choices = whole && power < 10 ? [1, 2, 5, 10] : [1, 2, 2.5, 5, 10];
    return Math.max(whole ? 1 : 0, choices.find(n => n * power >= raw) * power);
  }

  function tickLabel(value, step, percent) {
    const factor = percent ? 100 : 1;
    const scaledStep = step * factor;
    const digits = Math.min(20, Math.max(0, -Math.floor(Math.log10(scaledStep)) + (scaledStep / Math.pow(10, Math.floor(Math.log10(scaledStep))) % 1 ? 1 : 0)));
    const scaled = Number((value * factor).toFixed(digits));
    return (percent ? scaled.toLocaleString('en-US', { maximumFractionDigits: digits }) : fmt(scaled, digits)) + (percent ? '%' : '');
  }

  function legend(series) {
    return '<div class="legend">' + series.map((s, i) => `<span><i style="background:${s.color || COLORS[i % COLORS.length]}"></i>${esc(s.legend || s.label)}</span>`).join('') + '</div>';
  }

  function none(text) {
    return `<div class="none">${esc(text || 'No data in this file')}</div>`;
  }

  /**
   * Rich hover tooltips. tip: { title?, rows?: [{ label, value, color? , strong? }], note? }
   * Elements carry the tip as JSON in data-tip; SVG <title> children elsewhere are upgraded lazily on hover.
   */
  function tipText(tip) {
    return [tip.title].concat((tip.rows || []).map(r => `${r.label}: ${r.value}`), tip.note ? [tip.note] : []).filter(Boolean).join(', ');
  }

  // aria-label keeps the accessible name the native <title> tooltips used to provide.
  function tipAttr(tip) {
    return ` role="img" aria-label="${esc(tipText(tip))}" data-tip="${esc(JSON.stringify(tip))}"`;
  }

  function tipFromText(text) {
    const lines = String(text).split('\n').filter(Boolean);
    const tip = { title: lines.shift() || '', rows: [], note: [] };
    for (const l of lines) {
      const m = /^([^:]{1,60}):\s+(.+)$/.exec(l);
      if (m) tip.rows.push({ label: m[1], value: m[2] }); else tip.note.push(l);
    }
    tip.note = tip.note.join('\n');
    return tip;
  }

  function renderTip(tip) {
    let h = tip.title ? `<div class="tip-title">${esc(tip.title)}</div>` : '';
    if (tip.rows && tip.rows.length) {
      h += '<div class="tip-rows">' + tip.rows.map(r =>
        `<span class="tip-key${r.strong ? ' strong' : ''}">${r.color ? `<i style="background:${esc(r.color)}"></i>` : ''}${esc(r.label)}</span>` +
        `<span class="tip-val${r.strong ? ' strong' : ''}">${esc(r.value)}</span>`).join('') + '</div>';
    }
    if (tip.note) h += `<div class="tip-note">${esc(tip.note)}</div>`;
    return h;
  }

  function initTooltips(doc) {
    if (!doc || !doc.addEventListener || doc.__chartTips) return;
    doc.__chartTips = true;
    let box = null, current = null;
    const hide = () => { current = null; if (box) box.hidden = true; };
    const place = e => {
      if (!box || box.hidden) return;
      const gap = 14, vw = doc.documentElement.clientWidth, vh = doc.documentElement.clientHeight;
      const { offsetWidth: w, offsetHeight: h } = box;
      let x = e.clientX + gap, y = e.clientY + gap;
      if (x + w > vw - 4) x = Math.max(4, e.clientX - gap - w);
      if (y + h > vh - 4) y = Math.max(4, e.clientY - gap - h);
      box.style.transform = `translate(${x}px, ${y}px)`;
    };
    const findTarget = node => {
      for (let n = node; n && n !== doc && n.nodeType === 1; n = n.parentNode) {
        if (n.hasAttribute('data-tip')) return n;
        if (n.namespaceURI === 'http://www.w3.org/2000/svg') {
          const t = Array.prototype.find.call(n.children || [], c => c.tagName === 'title');
          if (t) {
            const tip = tipFromText(t.textContent);
            n.setAttribute('data-tip', JSON.stringify(tip));
            if (!n.hasAttribute('aria-label')) n.setAttribute('aria-label', tipText(tip));
            t.remove();
            return n;
          }
          if (n.tagName === 'svg') return null;
        }
      }
      return null;
    };
    doc.addEventListener('mouseover', e => {
      const target = findTarget(e.target);
      if (!target) { hide(); return; }
      if (target === current) return;
      let tip;
      try { tip = JSON.parse(target.getAttribute('data-tip')); } catch (_) { hide(); return; }
      if (!box) { box = doc.createElement('div'); box.className = 'chart-tip'; box.setAttribute('role', 'tooltip'); doc.body.appendChild(box); }
      current = target;
      box.innerHTML = renderTip(tip);
      box.hidden = false;
      place(e);
    });
    doc.addEventListener('mousemove', e => { if (current) place(e); });
    doc.addEventListener('mouseout', e => { if (current && !(e.relatedTarget && current.contains(e.relatedTarget))) hide(); });
    root.addEventListener && root.addEventListener('scroll', hide, true);
  }

  /**
   * Horizontal (optionally stacked) bar chart.
   * rows: [{ label, values: number[] , text?: string }]; series: [{ label, color? }]
   */
  function hbar(el, rows, series, opts) {
    const o = opts || {};
    if (!rows.length || rows.every(r => r.values.every(v => !v))) { el.innerHTML = none(o.empty); return; }
    const max = Math.max(...rows.map(r => r.values.reduce((s, v) => s + (v || 0), 0))) || 1;
    // independent: one bar per series, each scaled to that series' own maximum (for values of very different magnitude)
    const seriesMax = series.map((_, i) => Math.max(...rows.map(r => r.values[i] || 0)) || 1);
    let html = series.length > 1 ? legend(series) : '';
    if (o.independent) html += `<div class="muted scale-note">Separate scales · full bar = ${series.map((s, i) => `${esc(fmt(seriesMax[i]))} ${esc((w => (w === w.toUpperCase() ? w : w.toLowerCase()))(s.label.split(' ')[0]))}`).join(' / ')}</div>`;
    html += '<div class="hbar">';
    for (const r of rows) {
      const total = r.values.reduce((s, v) => s + (v || 0), 0);
      if (o.independent) {
        const bars = r.values.map((v, i) => `<div class="track sub"><div class="seg"${tipAttr({ title: r.label, rows: [{ label: series[i].label, value: fmt(v), color: series[i].color || COLORS[i % COLORS.length] }] })} style="width:${(100 * (v || 0)) / seriesMax[i]}%;background:${series[i].color || COLORS[i % COLORS.length]}"></div></div>`).join('');
        html += `<div class="lbl" title="${esc(r.label)}">${esc(r.label)}</div><div class="tracks">${bars}</div><div class="val">${r.text !== undefined ? r.text : esc(fmt(total))}</div>`;
        continue;
      }
      const segs = r.values.map((v, i) => {
        const rows = series.map((s, si) => ({ label: s.label, value: fmt(r.values[si] || 0), color: s.color || COLORS[si % COLORS.length], strong: si === i && series.length > 1 }));
        if (series.length > 1) rows.push({ label: 'Total', value: fmt(total), strong: true });
        const tip = tipAttr({ title: r.label, rows });
        return `<div class="seg"${tip} style="width:${(100 * (v || 0)) / max}%;background:${series[i].color || COLORS[i % COLORS.length]}"></div>`;
      }).join('');
      html += `<div class="lbl" title="${esc(r.label)}">${esc(r.label)}</div><div class="track">${segs}</div><div class="val">${esc(r.text !== undefined ? r.text : fmt(total))}</div>`;
    }
    el.innerHTML = html + '</div>';
  }

  /** Simple key -> count map rendered as single-series hbar. */
  function countBars(el, map, opts) {
    const o = opts || {};
    const rows = Object.entries(map || {}).sort((a, b) => b[1] - a[1]).slice(0, o.limit || 15).map(([label, v]) => ({ label, values: [v] }));
    hbar(el, rows, [{ label: o.label || 'count', color: o.color }], o);
  }

  /** Donut chart with legend. items: [{ label, value }] */
  function donut(el, items, opts) {
    const o = opts || {};
    const data = items.filter(i => i.value > 0);
    const total = data.reduce((s, i) => s + i.value, 0);
    if (!total) { el.innerHTML = none(o.empty); return; }
    const R = 60, r = 38, cx = 70, cy = 70;
    let a0 = -Math.PI / 2;
    let paths = '';
    data.forEach((d, i) => {
      const frac = d.value / total;
      const a1 = a0 + frac * Math.PI * 2;
      const color = d.color || COLORS[i % COLORS.length];
      if (frac >= 0.9999) {
        paths += `<circle cx="${cx}" cy="${cy}" r="${(R + r) / 2}" style="fill:none;stroke:${color};stroke-width:${R - r}"${tipAttr({ rows: [{ label: d.label, value: `${fmt(d.value)} (100%)`, color }] })}></circle>`;
      } else {
        const large = a1 - a0 > Math.PI ? 1 : 0;
        const p = (rad, ang) => `${cx + rad * Math.cos(ang)},${cy + rad * Math.sin(ang)}`;
        paths += `<path d="M${p(R, a0)} A${R},${R} 0 ${large} 1 ${p(R, a1)} L${p(r, a1)} A${r},${r} 0 ${large} 0 ${p(r, a0)} Z" style="fill:${color}"${tipAttr({ rows: [{ label: d.label, value: `${fmt(d.value)} (${(frac * 100).toFixed(1)}%)`, color }] })}></path>`;
      }
      a0 = a1;
    });
    const center = o.center !== undefined ? o.center : fmt(total);
    const svg = `<svg viewBox="0 0 140 140">${paths}<text x="70" y="74" text-anchor="middle" style="font-size:16px;fill:var(--fg);font-weight:600">${esc(center)}</text></svg>`;
    const leg = '<div class="stat-list">' + data.map((d, i) => `<div><i style="display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px;background:${d.color || COLORS[i % COLORS.length]}"></i>${esc(d.label)}</div><div>${fmt(d.value)} <span class="muted">${((d.value / total) * 100).toFixed(0)}%</span></div>`).join('') + '</div>';
    el.innerHTML = `<div class="donut-wrap">${svg}${leg}</div>`;
  }

  /**
   * Stacked column chart over time with an optional line overlay on a secondary axis.
   * buckets: [{ t, ... }]; bars: [{ key, label, color? }]; line?: { key, label, color }
   */
  function columns(el, buckets, bars, opts) {
    const o = opts || {};
    if (!buckets.length) { el.innerHTML = none(o.empty); return; }
    const W = 1000, H = 240, padL = 50, padR = o.line ? 50 : 10, padT = 10, padB = 34;
    const iw = W - padL - padR, ih = H - padT - padB;
    const barPeak = Math.max(1, ...buckets.map(b => bars.reduce((s, s2) => s + (b[s2.key] || 0), 0)));
    const linePeak = o.line ? Math.max(1, ...buckets.map(b => b[o.line.key] || 0)) : 1;
    const barStep = niceStep(barPeak / Math.min(4, Math.ceil(barPeak)), true);
    // Stop at the first tick above the tallest bar; the line axis shares the same gridlines.
    const intervals = Math.ceil(barPeak / barStep);
    const lineStep = niceStep(linePeak / intervals, true);
    const maxBar = barStep * intervals, maxLine = lineStep * intervals;
    const bw = iw / buckets.length;
    let svg = '';
    for (let i = 0; i <= intervals; i++) {
      const y = padT + ih - (ih * i) / intervals;
      svg += `<line class="grid-line" x1="${padL}" x2="${W - padR}" y1="${y}" y2="${y}" /><text x="${padL - 6}" y="${y + 3}" text-anchor="end">${tickLabel(barStep * i, barStep)}</text>`;
      if (o.line) svg += `<text x="${W - padR + 6}" y="${y + 3}">${tickLabel(lineStep * i, lineStep)}</text>`;
    }
    const labelEvery = Math.ceil(buckets.length / 10);
    const lineY = b => padT + ih - (ih * (b[o.line.key] || 0)) / maxLine;
    let hits = '';
    buckets.forEach((b, i) => {
      let y = padT + ih;
      const x = padL + i * bw + bw * 0.12;
      const w = Math.max(1, bw * 0.76);
      const rows = bars.map((s, si) => ({ label: s.label, value: fmt(b[s.key] || 0), color: s.color || COLORS[si % COLORS.length] })).reverse();
      if (bars.length > 1) rows.push({ label: 'Total', value: fmt(bars.reduce((sum, s) => sum + (b[s.key] || 0), 0)), strong: true });
      if (o.line) rows.push({ label: o.line.tipLabel || o.line.label, value: fmt(b[o.line.key] || 0), color: o.line.color });
      bars.forEach((s, si) => {
        const h = (ih * (b[s.key] || 0)) / maxBar;
        y -= h;
        if (h > 0) svg += `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="1" style="fill:${s.color || COLORS[si % COLORS.length]}" />`;
      });
      // Transparent hit area on top of everything so the whole column (bars + line point) shares one tooltip.
      hits += `<g class="col"${tipAttr({ title: o.formatX(b.t), rows })}><rect x="${padL + i * bw}" y="${padT}" width="${bw}" height="${ih}" fill="transparent" />` +
        (o.line ? `<circle class="col-dot" cx="${padL + i * bw + bw / 2}" cy="${lineY(b)}" r="4.5" style="fill:${o.line.color}" />` : '') + '</g>';
      if (i % labelEvery === 0) svg += `<text x="${padL + i * bw + bw / 2}" y="${H - padB + 14}" text-anchor="middle">${esc(o.formatTick ? o.formatTick(b.t) : o.formatX(b.t))}</text>`;
    });
    if (o.line) {
      const pts = buckets.map((b, i) => `${padL + i * bw + bw / 2},${lineY(b)}`).join(' ');
      svg += `<polyline points="${pts}" style="fill:none;stroke:${o.line.color};stroke-width:2" pointer-events="none" />`;
    }
    svg += hits;
    const series = bars.concat(o.line ? [o.line] : []);
    el.innerHTML = legend(series) + `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${svg}</svg>`;
  }

  /**
   * Line chart for small series. points: [{ x, label, sub?, tipRows?, values: number[] }] (values in 0..1 when opts.percent)
   * sub is a second, muted x-axis label line; tipRows are appended to that point's tooltip.
   */
  function lines(el, points, series, opts) {
    const o = opts || {};
    if (!points.length) { el.innerHTML = none(o.empty); return; }
    const hasSub = points.some(p => p.sub);
    const W = 600, H = hasSub ? 214 : 200, padL = 40, padR = 24, padT = 10, padB = hasSub ? 42 : 28;
    const iw = W - padL - padR, ih = H - padT - padB;
    const dataMax = o.max !== undefined ? o.max : Math.max(1e-9, ...points.flatMap(p => p.values));
    const dataMin = o.min !== undefined ? o.min : 0;
    const step = niceStep((dataMax - dataMin || 1) / 4, false);
    const minV = Math.floor(dataMin / step) * step;
    const maxV = Math.ceil(dataMax / step) * step || minV + step;
    const x = i => padL + (points.length === 1 ? iw / 2 : (iw * i) / (points.length - 1));
    const y = v => padT + ih - (ih * (v - minV)) / (maxV - minV || 1);
    let svg = '';
    const tickCount = Math.round((maxV - minV) / step);
    for (let i = 0; i <= tickCount; i++) {
      const v = minV + step * i;
      svg += `<line class="grid-line" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}" /><text x="${padL - 6}" y="${y(v) + 3}" text-anchor="end">${tickLabel(v, step, o.percent)}</text>`;
    }
    points.forEach((p, i) => {
      svg += `<text x="${x(i)}" y="${padT + ih + 20}" text-anchor="middle">${esc(p.label)}</text>`;
      if (p.sub) svg += `<text x="${x(i)}" y="${padT + ih + 34}" text-anchor="middle" style="opacity:.75">${esc(p.sub)}</text>`;
    });
    series.forEach((s, si) => {
      const color = s.color || COLORS[si % COLORS.length];
      svg += `<polyline points="${points.map((p, i) => `${x(i)},${y(p.values[si])}`).join(' ')}" style="fill:none;stroke:${color};stroke-width:2" />`;
      points.forEach((p, i) => { svg += `<circle cx="${x(i)}" cy="${y(p.values[si])}" r="3.5" style="fill:${color}" />`; });
    });
    const fv = v => (o.percent ? (v * 100).toFixed(1) + '%' : fmt(v));
    const xStep = points.length === 1 ? iw : iw / (points.length - 1);
    points.forEach((p, i) => {
      const x0 = Math.max(padL, x(i) - xStep / 2), x1 = Math.min(W - padR, x(i) + xStep / 2);
      const rows = series.map((s, si) => ({ label: s.label, value: fv(p.values[si]), color: s.color || COLORS[si % COLORS.length] })).concat(p.tipRows || []);
      svg += `<g class="col"${tipAttr({ title: p.label, rows })}><rect x="${x0}" y="${padT}" width="${x1 - x0}" height="${ih}" fill="transparent" />` +
        series.map((s, si) => `<circle class="col-dot" cx="${x(i)}" cy="${y(p.values[si])}" r="5" style="fill:${s.color || COLORS[si % COLORS.length]}" />`).join('') + '</g>';
    });
    el.innerHTML = legend(series) + `<div class="chart"><svg viewBox="0 0 ${W} ${H}">${svg}</svg></div>`;
  }

  /**
   * Vertical histogram for a discrete distribution.
   * bins: [{ label, count, values?: [{ value, count }] }] in axis order; opts: { unit, xLabel, color, empty }
   */
  function histogram(el, bins, opts) {
    const o = opts || {};
    const total = bins.reduce((s, b) => s + (b.count || 0), 0);
    if (!total) { el.innerHTML = none(o.empty); return; }
    const H = 240, padT = 10, padB = o.xLabel ? 38 : 20;
    const ih = H - padT - padB;
    const peak = Math.max(...bins.map(b => b.count || 0));
    const tickStep = niceStep(peak / 4, true);
    const max = Math.ceil(peak / tickStep) * tickStep;
    const bw = 100 / bins.length;
    const color = o.color || COLORS[0];
    const share = v => `${((100 * v) / total).toFixed(1)}%`;
    let axis = '', plot = '';
    for (let tick = 0; tick <= max; tick += tickStep) {
      const y = padT + ih - (ih * tick) / max;
      plot += `<line class="grid-line" x1="0" x2="100%" y1="${y}" y2="${y}" />`;
      axis += `<text x="100%" y="${y + 4}" dx="-6" text-anchor="end">${fmt(tick, 0)}</text>`;
    }
    bins.forEach((b, i) => {
      const h = (ih * (b.count || 0)) / max;
      const x = i * bw;
      const rows = [{ label: o.unit || 'Count', value: fmt(b.count || 0), color, strong: true }, { label: 'Share', value: share(b.count || 0) }];
      const note = b.values && b.values.length ? b.values.map(v => `${v.value}: ${fmt(v.count)}`).join(' · ') : '';
      plot += `<g class="col"${tipAttr({ title: o.formatX ? o.formatX(b) : b.label, rows, note })}><rect x="${x}%" y="${padT}" width="${bw}%" height="${ih}" fill="transparent" />` +
        (h > 0 ? `<rect x="${x + bw * 0.1}%" y="${padT + ih - Math.max(h, 1)}" width="${bw * 0.8}%" height="${Math.max(h, 1)}" rx="1.5" style="fill:${color}" />` : '') + '</g>';
      plot += `<text x="${x + bw / 2}%" y="${padT + ih + 16}" text-anchor="middle">${esc(b.label)}</text>`;
    });
    if (o.xLabel) plot += `<text x="50%" y="${H - 4}" text-anchor="middle">${esc(o.xLabel)}</text>`;
    el.innerHTML = `<div class="histogram"><svg width="100%" height="${H}">${axis}</svg><svg width="100%" height="${H}">${plot}</svg></div>`;
  }

  /** columns: [{ key, label, num?, render?(row) }] */
  function table(el, cols, rows, opts) {
    const o = opts || {};
    if (!rows.length) { el.innerHTML = none(o.empty); return; }
    const head = '<tr>' + cols.map(c => `<th class="${c.num ? 'num' : ''}">${esc(c.label)}</th>`).join('') + '</tr>';
    const body = rows.map(r => '<tr>' + cols.map(c => `<td class="${c.num ? 'num' : ''}">${c.render ? c.render(r) : esc(c.num ? fmt(r[c.key]) : r[c.key])}</td>`).join('') + '</tr>').join('');
    el.innerHTML = `<table><thead>${head}</thead><tbody>${body}</tbody></table>`;
  }

  function statList(el, pairs) {
    el.innerHTML = '<div class="stat-list">' + pairs.map(([k, v]) => `<div>${esc(k)}</div><div>${esc(v)}</div>`).join('') + '</div>';
  }

  root.Charts = { hbar, countBars, donut, columns, lines, histogram, table, statList, fmt, esc, none, tipAttr, COLORS };
  if (typeof document !== 'undefined') initTooltips(document);
})(typeof self !== 'undefined' ? self : this);
