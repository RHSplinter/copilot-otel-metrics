/*
 * Copilot Wrapped: a "year in review" style summary of the recorded activity in a Copilot OTel export.
 * Builds on the shared parser's analyze() and adds activity patterns (active days, streaks, rhythm, persona).
 * Works in Node (require) and in the browser (window.CopilotWrapped, after otelParser.js).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./otelParser.js'));
  } else {
    root.CopilotWrapped = factory(root.CopilotOtel);
  }
})(typeof self !== 'undefined' ? self : this, function (Otel) {
  'use strict';

  const OP = 'gen_ai.operation.name';
  const DAY_MS = 86400000;
  const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  // Model labels that are selection placeholders, not models that answered.
  const NOT_A_MODEL = new Set(['unknown', 'auto']);
  // Next edit suggestion models serve inline completions, not chat or agent work.
  const isListedModel = name => {
    const model = String(name).toLowerCase();
    return !NOT_A_MODEL.has(model) && !model.startsWith('copilot-nes-');
  };

  const serviceOf = r => Otel.serviceKey(r.resource);
  const top = (obj, n) => Object.entries(obj).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n)
    .map(([name, count]) => ({ name, count }));

  /**
   * Timestamps of model and tool calls. Like analyze(), events take precedence over spans for the same
   * service name and namespace, so the same call is not counted twice. Auto placeholder records are not calls.
   */
  function activityItems(records) {
    const logs = records.filter(r => r.kind === 'log' && Number.isFinite(r.time));
    const spans = records.filter(r => r.kind === 'span' && Number.isFinite(r.start));
    const items = [];
    const add = (kind, events, spanOp) => {
      const eventServices = new Set(events.map(serviceOf));
      for (const e of events) items.push({ kind, t: e.time, record: e });
      for (const s of spans) {
        if (s.attributes[OP] !== spanOp || eventServices.has(serviceOf(s)) || Otel.isAutoPlaceholder(s)) continue;
        items.push({ kind, t: s.start, record: s });
      }
    };
    add('llm', logs.filter(l => l.name === 'gen_ai.client.inference.operation.details'), 'chat');
    add('tool', logs.filter(l => l.name === 'copilot_chat.tool.call'), 'execute_tool');
    return items;
  }

  function longestStreak(dayNumbers) {
    let best = 0, run = 0, prev;
    for (const d of dayNumbers) {
      run = prev !== undefined && d === prev + 1 ? run + 1 : 1;
      best = Math.max(best, run);
      prev = d;
    }
    return best;
  }

  function persona(w) {
    const share = (part, total) => (total ? part / total : 0);
    const autopilot = share(w.modes.autopilot || 0, w.prompts);
    const night = share([22, 23, 0, 1, 2, 3, 4].reduce((s, h) => s + w.hours[h], 0), w.actions);
    const early = share([5, 6, 7, 8].reduce((s, h) => s + w.hours[h], 0), w.actions);
    const weekend = share(w.weekdays[0] + w.weekdays[6], w.actions);
    if (w.prompts >= 5 && autopilot >= 0.5) return { name: 'Autopilot Pilot', description: 'You hand Copilot the controls and let it fly.' };
    if (night >= 0.3) return { name: 'Night Owl', description: 'Your best work with Copilot happens after dark.' };
    if (early >= 0.3) return { name: 'Early Bird', description: 'You and Copilot get going before most people have coffee.' };
    if (weekend >= 0.3) return { name: 'Weekend Warrior', description: 'Weekends are for shipping.' };
    if (w.models.length >= 4) return { name: 'Model Explorer', description: 'You try different models to find the right one for the job.' };
    if (w.llmCalls && w.toolCalls / w.llmCalls >= 2) return { name: 'Tool Wrangler', description: 'Copilot runs a lot of tools for you.' };
    return { name: 'Steady Builder', description: 'Consistent, focused work with Copilot.' };
  }

  /**
   * Summarizes all records of an export. options.utc uses UTC instead of the local time zone for days and hours.
   * Returns { empty: true } when the export has no timestamped model or tool calls.
   */
  function computeWrapped(records, options) {
    const opts = options || {};
    const items = activityItems(records);
    if (!items.length) return { empty: true };

    const parts = t => {
      const d = new Date(t);
      return opts.utc
        ? { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate(), h: d.getUTCHours(), wd: d.getUTCDay() }
        : { y: d.getFullYear(), m: d.getMonth(), d: d.getDate(), h: d.getHours(), wd: d.getDay() };
    };
    const hours = new Array(24).fill(0);
    const weekdays = new Array(7).fill(0);
    const days = new Map();
    const callRecords = new Set();
    let first = Infinity, last = -Infinity;
    for (const it of items) {
      callRecords.add(it.record);
      const p = parts(it.t);
      hours[p.h]++;
      weekdays[p.wd]++;
      const dayNumber = Date.UTC(p.y, p.m, p.d) / DAY_MS;
      const day = days.get(dayNumber) || { date: new Date(dayNumber * DAY_MS).toISOString().slice(0, 10), actions: 0, llmCalls: 0 };
      day.actions++;
      if (it.kind === 'llm') day.llmCalls++;
      days.set(dayNumber, day);
      first = Math.min(first, it.t);
      last = Math.max(last, it.t);
    }
    const dayNumbers = [...days.keys()].sort((a, b) => a - b);
    const busiestDay = [...days.values()].sort((a, b) => b.actions - a.actions || a.date.localeCompare(b.date))[0];

    const a = Otel.analyze(records, { callRecords });
    const sessions = a.sessions.filter(s => s.id !== Otel.NO_SESSION_ID && !s.empty);
    const repoSessions = {}, clientSessions = {};
    for (const s of sessions) {
      for (const repo of s.repos) repoSessions[repo] = (repoSessions[repo] || 0) + 1;
      for (const c of s.clientDetails || []) clientSessions[c.client] = (clientSessions[c.client] || 0) + 1;
    }
    const models = a.llm.byModel.filter(m => isListedModel(m.model) && m.calls > 0);
    const modelCalls = models.reduce((s, m) => s + m.calls, 0);
    const modes = {};
    for (const [mode, n] of Object.entries(a.interactions.agentModes)) {
      const key = mode === 'not set (interactive)' ? 'interactive' : mode;
      modes[key] = (modes[key] || 0) + n;
    }

    const w = {
      empty: false,
      first,
      last,
      daysCovered: dayNumbers[dayNumbers.length - 1] - dayNumbers[0] + 1,
      activeDays: days.size,
      longestStreak: longestStreak(dayNumbers),
      busiestDay,
      days: dayNumbers.map(n => days.get(n)),
      hours,
      weekdays,
      peakHour: hours.indexOf(Math.max(...hours)),
      favoriteWeekday: WEEKDAYS[weekdays.indexOf(Math.max(...weekdays))],
      actions: items.length,
      sessions: sessions.length,
      prompts: a.interactions.prompts,
      modes,
      llmCalls: a.summary.llmCalls,
      inputTokens: a.summary.inputTokens,
      outputTokens: a.summary.outputTokens,
      models: models.map(m => ({ name: m.model, calls: m.calls, share: modelCalls ? m.calls / modelCalls : 0 })),
      toolCalls: a.summary.toolCalls,
      toolSuccessRate: a.summary.toolCalls ? (a.summary.toolCalls - a.summary.toolFailures) / a.summary.toolCalls : undefined,
      tools: a.tools.list.filter(t => t.name !== 'skill' && t.calls > 0).slice(0, 5).map(t => ({ name: t.name, calls: t.calls })),
      skills: a.capabilities.skills.filter(s => s.count > 0).slice(0, 5).map(s => ({ name: s.name, count: s.count })),
      subagents: a.capabilities.agents.filter(x => x.subagent).slice(0, 5).map(x => ({ name: x.name, count: x.count })),
      linesAdded: a.summary.linesAdded,
      linesRemoved: a.summary.linesRemoved,
      repos: top(repoSessions, 5),
      repoCount: Object.keys(repoSessions).length,
      clients: top(clientSessions, 5),
    };
    w.persona = persona(w);
    return w;
  }

  return { computeWrapped, WEEKDAYS };
});
