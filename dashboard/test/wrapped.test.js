'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const P = require('../public/otelParser.js');
const { computeWrapped } = require('../public/wrapped.js');

const res = { attributes: { 'service.name': 'github-copilot', 'service.version': '1.0.115-0' } };
const scope = { name: 'github.copilot' };
let n = 0;
const at = iso => { const ms = Date.parse(iso); return [Math.floor(ms / 1000), (ms % 1000) * 1e6]; };
const span = (name, startIso, attributes, extra = {}) => ({
  type: 'span', traceId: 't' + (extra.conv || 'c1'), spanId: 's' + n++, name, kind: 0, startTime: at(startIso),
  endTime: extra.zeroDuration ? at(startIso) : at(new Date(Date.parse(startIso) + 2000).toISOString()),
  attributes: { 'gen_ai.conversation.id': extra.conv || 'c1', ...attributes }, status: { code: 0 }, events: extra.events || [],
  resource: res, instrumentationScope: scope,
});
const chat = (iso, model, conv) => span(`chat ${model}`, iso, { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': model, 'gen_ai.response.model': model, 'gen_ai.usage.input_tokens': 100, 'gen_ai.usage.output_tokens': 10 }, { conv });
const tool = (iso, name, conv) => span(`execute_tool ${name}`, iso, { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': name, 'github.copilot.git.repository': 'https://github.com/octo/app' }, { conv });
const wrap = lines => computeWrapped(P.parseJsonl(lines.map(l => JSON.stringify(l)).join('\n')).records, { utc: true });

// Two consecutive late-night days, a gap, then one more day.
const nightLines = () => [
  chat('2026-03-02T23:00:00Z', 'claude-sonnet-5'),
  tool('2026-03-02T23:01:00Z', 'bash'),
  chat('2026-03-03T23:30:00Z', 'claude-sonnet-5'),
  chat('2026-03-03T23:40:00Z', 'gpt-6-sol'),
  tool('2026-03-03T23:41:00Z', 'bash'),
  tool('2026-03-03T23:42:00Z', 'view'),
  chat('2026-03-05T23:10:00Z', 'claude-sonnet-5', 'c2'),
  chat('2026-03-05T23:12:00Z', 'copilot-nes-oct', 'c2'),
  // Auto selection placeholder: not a model call
  span('chat auto', '2026-03-05T23:09:00Z', { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'auto' }, { conv: 'c2', zeroDuration: true }),
];

test('summarizes active days, streaks, rhythm, models, tools and repos', () => {
  const w = wrap(nightLines());
  assert.equal(w.empty, false);
  assert.equal(w.activeDays, 3);
  assert.equal(w.daysCovered, 4);
  assert.equal(w.longestStreak, 2);
  assert.deepEqual(w.busiestDay, { date: '2026-03-03', actions: 4, llmCalls: 2 });
  assert.deepEqual(w.days.map(d => [d.date, d.actions]), [['2026-03-02', 2], ['2026-03-03', 4], ['2026-03-05', 2]]);
  assert.equal(w.peakHour, 23);
  assert.equal(w.favoriteWeekday, 'Tuesday');
  assert.equal(w.llmCalls, 5);
  assert.deepEqual(w.models.map(m => [m.name, m.calls, m.share]), [['claude-sonnet-5', 3, 0.75], ['gpt-6-sol', 1, 0.25]]);
  assert.deepEqual(w.tools, [{ name: 'bash', calls: 2 }, { name: 'view', calls: 1 }]);
  assert.equal(w.sessions, 2);
  assert.deepEqual(w.repos, [{ name: 'octo/app', count: 1 }]);
  assert.equal(w.persona.name, 'Night Owl');
});

test('deduplicates model and tool activity only within the same service namespace', () => {
  const cliTime = '2026-03-02T15:00:00Z';
  const hostTime = '2026-03-03T15:00:00Z';
  const host = { attributes: { ...res.attributes, 'service.namespace': 'vscode.agent-host' } };
  const log = (name, attributes) => ({
    hrTime: at(hostTime), resource: host, instrumentationScope: scope, _body: '',
    attributes: { 'event.name': name, ...attributes },
  });
  const w = wrap([
    chat(cliTime, 'gpt-6-sol', 'cli'),
    tool(cliTime, 'view', 'cli'),
    { ...chat(hostTime, 'gpt-6-sol', 'host'), resource: host },
    { ...tool(hostTime, 'view', 'host'), resource: host },
    log('gen_ai.client.inference.operation.details', { 'gen_ai.request.model': 'gpt-6-sol' }),
    log('copilot_chat.tool.call', { 'gen_ai.tool.name': 'view', success: true }),
  ]);
  assert.deepEqual(w.days, [
    { date: '2026-03-02', actions: 2, llmCalls: 1 },
    { date: '2026-03-03', actions: 2, llmCalls: 1 },
  ]);
  assert.equal(w.llmCalls, 2);
  assert.equal(w.toolCalls, 2);
});

test('aggregate token usage does not add an undated model to the lineup', () => {
  const time = '2026-03-02T15:00:00Z';
  const w = wrap([
    tool(time, 'view'),
    {
      type: 'metric', name: 'gen_ai.client.token.usage', resource: res,
      dataPoints: [{
        attributes: { 'gen_ai.request.model': 'gpt-6-sol', 'gen_ai.token.type': 'input' },
        startTime: at(time), endTime: at(time), value: { count: 7, sum: 700 },
      }],
    },
  ]);
  assert.equal(w.llmCalls, 0);
  assert.deepEqual(w.models, []);
  assert.equal(w.inputTokens, 700);
});

test('aggregate tool metrics do not add undated calls to the instruments', () => {
  const time = '2026-03-02T15:00:00Z';
  const w = wrap([
    chat(time, 'gpt-6-sol'),
    {
      type: 'metric', name: 'copilot_chat.tool.call.count', resource: res,
      dataPoints: [{
        attributes: { 'gen_ai.tool.name': 'view', success: false },
        startTime: at(time), endTime: at(time), value: 7,
      }],
    },
  ]);
  assert.equal(w.toolCalls, 0);
  assert.deepEqual(w.tools, []);
  assert.equal(w.toolSuccessRate, undefined);
});

test('untimed events do not replace timestamped model and tool spans in Wrapped', () => {
  const time = '2026-03-02T15:00:00Z';
  const w = wrap([
    chat(time, 'gpt-6-sol'),
    tool(time, 'view'),
    { resource: res, attributes: { 'event.name': 'gen_ai.client.inference.operation.details', 'gen_ai.request.model': 'undated-model' } },
    { resource: res, attributes: { 'event.name': 'copilot_chat.tool.call', 'gen_ai.tool.name': 'undated-tool', success: false } },
  ]);
  assert.deepEqual(w.models, [{ name: 'gpt-6-sol', calls: 1, share: 1 }]);
  assert.deepEqual(w.tools, [{ name: 'view', calls: 1 }]);
  assert.equal(w.toolSuccessRate, 1);
});

test('prompt modes drive the Autopilot persona', () => {
  const prompt = mode => ({ name: 'github.copilot.user.message', time: at('2026-03-02T23:00:00Z'), attributes: mode ? { 'github.copilot.user.message.agent_mode': mode } : {} });
  const lines = nightLines();
  lines.push(span('invoke_agent', '2026-03-02T22:59:00Z', { 'gen_ai.operation.name': 'invoke_agent' },
    { events: [prompt('autopilot'), prompt('autopilot'), prompt('autopilot'), prompt('plan'), prompt(), prompt('interactive')] }));
  const w = wrap(lines);
  assert.equal(w.prompts, 6);
  assert.deepEqual(w.modes, { autopilot: 3, plan: 1, interactive: 2 });
  assert.equal(w.persona.name, 'Autopilot Pilot');
});

test('reports an empty result without timestamped model or tool calls', () => {
  assert.deepEqual(wrap([span('session.start', '2026-03-02T10:00:00Z', {})]), { empty: true });
});

test('counts VS Code SDK file exports', () => {
  const text = fs.readFileSync(path.join(__dirname, 'fixtures', 'sdk-file-exporter.jsonl'), 'utf8');
  const w = computeWrapped(P.parseJsonl(text).records, { utc: true });
  assert.equal(w.llmCalls, 1);
  assert.equal(w.toolCalls, 1);
  assert.equal(w.linesAdded, 15);
  assert.deepEqual(w.clients, [{ name: 'VS Code (Copilot Chat)', count: 1 }]);
});

function tourPlayer() {
  const nodes = new Map(), frames = new Map();
  const node = key => {
    if (!nodes.has(key)) nodes.set(key, {
      style: {}, dataset: {}, classList: { toggle(name, on) { this[name] = on; } }, setAttribute() {},
      addEventListener(event, fn) { this[event] = fn; },
    });
    return nodes.get(key);
  };
  const summary = wrap(nightLines());
  const slides = [];
  const deck = node('deck');
  deck.querySelector = s => s === '.is-active' ? slides.find(slide => !slide.inert) || null : node(s);
  deck.querySelectorAll = s => s === '.slide' ? slides : [];
  const stories = node('stories');
  stories.querySelector = () => deck;
  const animationTarget = () => ({ effects: [], animate(keyframes) {
    const effect = { keyframes, cancelled: false, cancel() { this.cancelled = true; } };
    this.effects.push(effect);
    return effect;
  } });
  Object.defineProperty(stories, 'innerHTML', { set(html) {
    slides.length = 0;
    for (const [, index] of html.matchAll(/data-go="(\d+)"/g)) {
      const counter = { dataset: { count: '120', prefix: '+' }, textContent: '+120' };
      const lights = animationTarget();
      slides.push({ ...node(index), ...animationTarget(), inert: true, counter, lights,
        querySelector: () => lights,
        querySelectorAll: selector => selector === '[data-count]' ? [counter] : [],
      });
    }
  } });
  let nextFrame = 0;
  const preference = { ...node('motion'), matches: false };
  const window = {
    Charts: { fmt: String, esc: String }, CopilotWrapped: { computeWrapped: () => summary },
    matchMedia: () => preference,
    requestAnimationFrame: fn => { frames.set(++nextFrame, fn); return nextFrame; },
    cancelAnimationFrame: id => frames.delete(id),
  };
  const document = { ...node('document'), getElementById: node };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/wrappedView.js'), 'utf8'), {
    document, window, performance: { now: () => 0 },
  });
  window.WrappedView.render([], 'tour');
  return { node, deck, document, slides, frames, preference, view: window.WrappedView, advance(ms) {
    for (const [id, fn] of [...frames]) { frames.delete(id); fn(ms); }
  } };
}

test('back and restart replay a slide, but staying on the current slide does not', () => {
  const { node, deck, document, slides, frames, advance } = tourPlayer();
  const { counter: poster, lights } = slides[0];
  advance(2000);
  assert.equal(poster.textContent, '+120');
  node('.deck-next').click();
  node('.deck-prev').click();
  assert.equal(poster.textContent, '+0');
  assert.equal(lights.effects[0].cancelled, true);
  assert.equal(lights.effects.length, 2);
  assert.equal(frames.size, 1);
  advance(400);
  const midway = poster.textContent;
  assert.ok(+midway > 0 && +midway < 120);
  document.keydown({ key: 'Home', target: {}, preventDefault() {} });
  assert.equal(poster.textContent, midway);
  assert.equal(lights.effects.length, 2);
  for (let i = 1; i < slides.length; i++) node('.deck-next').click();
  deck.click({ target: { closest: () => ({ dataset: { action: 'restart' } }) } });
  assert.equal(poster.textContent, '+0');
  assert.equal(lights.effects.length, 3);
  assert.equal(frames.size, 1);
  advance(2000);
  assert.equal(poster.textContent, '+120');
});

test('a long jump fades the outgoing slide over the destination until navigation interrupts it', () => {
  const { node, document, slides } = tourPlayer();
  const track = node('.deck-track');
  const first = slides[0], last = slides.at(-1), offset = (slides.length - 1) * 100;
  document.keydown({ key: 'End', target: {}, preventDefault() {} });

  assert.equal(track.classList.glide, false);
  assert.equal(track.style.transform, `translateX(-${offset}%)`);
  assert.deepEqual(slides.filter(slide => !slide.inert), [last]);
  assert.ok(slides.slice(1, -1).every(slide => !slide.lights.effects.length));
  assert.equal(first.lights.effects[0].cancelled, true);
  assert.equal(last.counter.textContent, '+0');
  const [fade] = first.effects;
  assert.equal(fade.cancelled, false);
  assert.deepEqual(Array.from(fade.keyframes, f => [f.transform, f.opacity]), [
    [`translateX(${offset}%)`, 1], [`translateX(${offset}%)`, 0],
  ]);

  node('.deck-prev').click();
  assert.equal(fade.cancelled, true);
  assert.equal(track.classList.glide, true);
  assert.equal(slides.at(-2).inert, false);
});

test('leaving Wrapped or enabling reduced motion settles an interrupted count', () => {
  const { node, slides, frames, preference, view } = tourPlayer();
  view.hide();
  assert.equal(frames.size, 0);
  assert.equal(slides[0].counter.textContent, '+120');
  view.render([], 'tour');
  assert.equal(slides[0].counter.textContent, '+0');
  preference.matches = true;
  preference.change(preference);
  assert.equal(slides[0].counter.textContent, '+120');
  node('.deck-next').click();
  node('.deck-prev').click();
  assert.equal(slides[0].counter.textContent, '+120');
  assert.equal(slides[1].lights.effects.length, 0);
  assert.equal(frames.size, 0);
});
