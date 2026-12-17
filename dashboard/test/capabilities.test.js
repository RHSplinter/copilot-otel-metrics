'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const P = require('../public/otelParser.js');
const { readMcpServerNames } = require('../scripts/mcpNames.js');

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const res = { attributes: { 'service.name': 'github-copilot', 'service.version': '1.0.95-0' } };
const scope = { name: 'github.copilot' };
let n = 0;
const span = (name, attributes, extra = {}) => ({
  type: 'span', traceId: 't1', spanId: 's' + n++, name, kind: 0, startTime: [1790000000, 0], endTime: [1790000002, 0],
  attributes, status: { code: extra.failed ? 2 : 0 }, events: [], resource: res, instrumentationScope: scope, ...extra.fields,
});
const jsonl = lines => lines.map(l => JSON.stringify(l)).join('\n');

test('sha256Hex matches node:crypto', () => {
  for (const s of ['', 'abc', 'github-mcp-server', 'é ünïcode ✓', 'x'.repeat(1000)]) assert.equal(P.sha256Hex(s), sha(s));
});

test('parses Copilot CLI metric lines as cumulative sums', () => {
  const metric = value => ({ type: 'metric', name: 'github.copilot.mcp.server.connection.count', unit: '{attempt}', dataPoints: [{ attributes: { outcome: 'success' }, startTime: [1790000000, 0], endTime: [1790000000 + value, 0], value }], resource: res, instrumentationScope: scope });
  const a = P.analyzeJsonl(jsonl([metric(2), metric(5)]));
  assert.equal(a.summary.unknown, 0);
  assert.deepEqual(a.capabilities.mcp.connections, { success: 5 });
});

test('analyzes agents, skills, custom agents, hashed MCP servers and permissions', () => {
  const ctx = {
    'github.copilot.context.skills': JSON.stringify(['review', 'unused-skill']),
    'github.copilot.context.custom_agent_names': JSON.stringify(['docs-writer', 'vscode-agent-' + 'a'.repeat(40), 'vscode-agent-' + 'b'.repeat(40)]),
    'github.copilot.context.mcp_server_names': JSON.stringify([sha('github-mcp-server'), sha('my-private-server')]),
  };
  const tool = `${sha('github-mcp-server')}/${sha('search_code')}`;
  const priv = `${sha('my-private-server')}/${sha('do_thing')}`;
  const at = seconds => ({ startTime: [1790000000 + seconds, 0], endTime: [1790000001 + seconds, 0] });
  const lines = [
    span('invoke_agent', { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.conversation.id': 'c1', ...ctx, 'gen_ai.usage.input_tokens': 100, 'gen_ai.usage.output_tokens': 10, 'github.copilot.turn_count': 2 }, { fields: { spanId: 'root' } }),
    span('invoke_agent explore', { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'explore', 'gen_ai.conversation.id': 'c1' }, { fields: { spanId: 'sub', parentSpanId: 'root' } }),
    span('invoke_agent docs-writer', { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'docs-writer', 'gen_ai.conversation.id': 'c2', ...ctx }, { fields: at(20) }),
    span('execute_tool skill review', { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'skill', 'gen_ai.skill.name': 'review' }, { fields: { ...at(30), parentSpanId: 'root' } }),
    span(`execute_tool ${tool}`, { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': tool, 'github.copilot.tool.parameters.mcp_server_name_hash': sha('github-mcp-server') }, { fields: { ...at(40), parentSpanId: 'root' } }),
    span(`execute_tool ${tool}`, { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': tool, 'github.copilot.tool.parameters.mcp_server_name_hash': sha('github-mcp-server'), 'error.type': 'McpError' }, { failed: true, fields: { ...at(50), parentSpanId: 'root' } }),
    span(`execute_tool ${priv}`, { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': priv, 'github.copilot.tool.parameters.mcp_server_name_hash': sha('my-private-server') }, { fields: { ...at(60), parentSpanId: 'root' } }),
    span('permission', { 'github.copilot.permission.kind': 'shell', 'github.copilot.permission.result': 'approved' }),
    span('permission', { 'github.copilot.permission.kind': 'shell', 'github.copilot.permission.result': 'denied-interactively-by-user' }),
    span('session.timing.skills_loading', { 'github.copilot.session.timing.phase': 'skills_loading' }),
    span('session.timing.unrelated_phase', {}),
  ];
  const c = P.analyzeJsonl(jsonl(lines)).capabilities;

  assert.equal(c.contextConversations, 2);
  const agents = Object.fromEntries(c.agents.map(a => [a.name, a]));
  assert.equal(agents.explore.subagent, true);
  assert.equal(agents['docs-writer'].custom, true);
  assert.equal(agents['Copilot CLI'].inputTokens, 100);
  assert.equal(agents['docs-writer'].lastLoaded, 1790000020000);
  assert.equal(agents['docs-writer'].lastUsed, 1790000020000);

  const skills = Object.fromEntries(c.skills.map(s => [s.name, s]));
  assert.equal(skills.review.count, 1);
  assert.equal(skills.review.availableIn, 2);
  assert.equal(skills.review.lastLoaded, 1790000020000);
  assert.equal(skills.review.lastUsed, 1790000030000);
  assert.equal(skills['unused-skill'].count, 0);
  assert.equal(skills['unused-skill'].lastLoaded, 1790000020000);
  assert.equal(skills['unused-skill'].lastUsed, undefined);
  assert.deepEqual(c.customAgents.map(x => [x.name, x.invocations, x.availableIn]), [
    ['docs-writer', 1, 2], ['VS Code host entries (2)', 0, 2],
  ]);
  assert.equal(c.customAgents[0].lastLoaded, 1790000020000);
  assert.equal(c.customAgents[0].lastUsed, 1790000020000);

  const gh = c.mcp.servers.find(s => s.name === 'github-mcp-server');
  assert.ok(gh.resolved);
  assert.equal(gh.calls, 2);
  assert.equal(gh.failures, 1);
  assert.equal(gh.lastLoaded, 1790000020000);
  assert.equal(gh.lastUsed, 1790000050000);
  assert.deepEqual(gh.tools.map(t => t.name), ['search_code']);
  const unresolved = c.mcp.servers.find(s => s.id === sha('my-private-server'));
  assert.equal(unresolved.resolved, false);
  assert.equal(unresolved.lastLoaded, 1790000020000);
  assert.equal(unresolved.lastUsed, 1790000060000);
  assert.match(unresolved.name, /^[0-9a-f]{8}…$/);

  assert.deepEqual(c.permissions, [{ kind: 'shell', approved: 1, denied: 1, other: 0 }]);
  assert.deepEqual(c.startupTimings.map(t => t.name), ['skills_loading']);

  const resolved = P.analyzeJsonl(jsonl(lines), { knownNames: ['my-private-server'] }).capabilities;
  const priv2 = resolved.mcp.servers.find(s => s.id === sha('my-private-server'));
  assert.equal(priv2.name, 'my-private-server');
  assert.equal(priv2.resolved, true);
});

test('resolves hashed MCP names from tool definitions with separators in server and tool names', () => {
  const defs = JSON.stringify([{ name: 'my-private-server-do_thing' }, { name: 'mcp_other_srv_list_items' }]);
  const tool = `${sha('my-private-server')}/${sha('do_thing')}`;
  const vsTool = `${sha('other_srv')}/${sha('list_items')}`;
  const lines = [
    span('chat', { 'gen_ai.operation.name': 'chat', 'gen_ai.tool.definitions': defs }),
    span(`execute_tool ${tool}`, { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': tool, 'github.copilot.tool.parameters.mcp_server_name_hash': sha('my-private-server') }),
    span(`execute_tool ${vsTool}`, { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': vsTool, 'github.copilot.tool.parameters.mcp_server_name_hash': sha('other_srv') }),
  ];
  const c = P.analyzeJsonl(jsonl(lines)).capabilities;
  const server = c.mcp.servers.find(s => s.id === sha('my-private-server'));
  assert.equal(server.name, 'my-private-server');
  assert.deepEqual(server.tools.map(t => t.name), ['do_thing']);
  assert.deepEqual(c.mcp.servers.find(s => s.id === sha('other_srv')).tools.map(t => t.name), ['list_items']);
});

test('groups opaque and synced VS Code host entries without double counting conversations', () => {
  const opaque = `vscode-agent-${'a'.repeat(40)}`;
  const synced = 'VS Code Synced Data:docs-review';
  const otherSynced = 'VS Code Synced Data:tests';
  const named = 'vscode-agent-review';
  const invoke = (agent, conversation, names) => span('invoke_agent', {
    'gen_ai.agent.name': agent,
    'gen_ai.conversation.id': conversation,
    'github.copilot.context.custom_agent_names': JSON.stringify(names),
  });
  const { customAgents } = P.analyzeJsonl(jsonl([
    invoke(opaque, 'c1', [opaque, synced, named]),
    invoke(synced, 'c1', [opaque, synced]),
    invoke(otherSynced, 'c2', [synced, otherSynced]),
  ])).capabilities;

  assert.deepEqual(customAgents, [
    { name: 'VS Code host entries (3)', availableIn: 2, invocations: 3, lastLoaded: 1790000000000, lastUsed: 1790000000000 },
    { name: named, availableIn: 1, invocations: 0, lastLoaded: 1790000000000, lastUsed: undefined },
  ]);
});

test('resolves opaque VS Code agent IDs to listed custom agent names from the invocation description', () => {
  const opaque = `vscode-agent-${'4a'.repeat(20)}`;
  const unlisted = `vscode-agent-${'5b'.repeat(20)}`;
  const invoke = (agent, description, names, id, { conversation = 'c1', ...fields } = {}) => span(`invoke_agent ${agent}`, {
    'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': agent, 'gen_ai.agent.description': description,
    'github.copilot.agent.type': 'custom', 'gen_ai.conversation.id': conversation,
    'github.copilot.context.custom_agent_names': JSON.stringify(names),
  }, { fields: { spanId: id, ...fields } });
  const text = jsonl([
    invoke(opaque, undefined, [opaque], 'later', {
      conversation: 'c2', startTime: [1790000100, 0], endTime: [1790000101, 0],
    }),
    invoke(opaque, 'ghostwriter-reviewer: Reviews content against editorial guidelines', [opaque, unlisted, 'ghostwriter-reviewer'], 'r'),
    invoke(unlisted, 'not-listed: Something else', [opaque, unlisted, 'ghostwriter-reviewer'], 'u'),
  ]);
  const a = P.analyzeJsonl(text);
  const c = a.capabilities;
  const agents = Object.fromEntries(c.agents.map(x => [x.name, x]));
  assert.equal(agents['ghostwriter-reviewer'].count, 2);
  assert.equal(agents['ghostwriter-reviewer'].custom, true);
  assert.equal(agents[opaque], undefined);
  assert.equal(agents[unlisted].count, 1, 'a description name that no snapshot lists is not trusted');
  assert.deepEqual(c.customAgents.map(x => [x.name, x.invocations, x.availableIn]), [
    ['ghostwriter-reviewer', 2, 2], ['VS Code host entries (1)', 1, 1],
  ]);
  assert.equal(c.customAgents[0].lastLoaded, 1790000100000);
  assert.equal(a.agent.byAgent['ghostwriter-reviewer'], 2);

  const selected = P.analyzeJsonl(text, { sessionId: 'c2' });
  assert.deepEqual(selected.capabilities.agents.map(({ name, count }) => [name, count]), [['ghostwriter-reviewer', 1]]);
  assert.deepEqual(selected.capabilities.customAgents, [{
    name: 'ghostwriter-reviewer', invocations: 1, availableIn: 1, lastLoaded: 1790000100000, lastUsed: 1790000100000,
  }]);
  assert.deepEqual(selected.agent.byAgent, { 'ghostwriter-reviewer': 1 });

  const metric = {
    type: 'metric', name: 'copilot_chat.agent.invocation.duration', resource: { attributes: { 'service.name': 'copilot-chat' } },
    dataPoints: [{ attributes: { 'gen_ai.agent.name': opaque }, startTime: [1790000000, 0], endTime: [1790000001, 0], value: { count: 2, sum: 3 } }],
  };
  const withMetric = P.analyzeJsonl(jsonl([
    invoke(opaque, 'ghostwriter-reviewer: Reviews content against editorial guidelines', [opaque, 'ghostwriter-reviewer'], 'r'),
    metric,
  ]));
  assert.equal(withMetric.agent.byAgent['ghostwriter-reviewer'], 3, 'invocation metrics use the same name mapping as spans');
  assert.equal(withMetric.agent.byAgent[opaque], undefined);
});

test('counts CLI spans alongside VS Code events without double counting VS Code spans', () => {
  const vscodeRes = { _rawAttributes: [['service.name', 'copilot-chat'], ['session.id', 'w']], _asyncAttributesPending: false };
  const log = attrs => ({ hrTime: [1790000000, 0], resource: vscodeRes, instrumentationScope: { name: 'copilot-chat' }, attributes: attrs, _body: '' });
  const vscodeSpan = { resource: { attributes: { 'service.name': 'copilot-chat', 'session.id': 'w' } }, instrumentationScope: { name: 'copilot-chat' }, traceId: 'v', spanId: 'v1', name: 'execute_tool read_file', kind: 0, startTime: [1790000000, 0], endTime: [1790000001, 0], attributes: { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'read_file' }, status: { code: 0 } };
  const lines = [
    log({ 'event.name': 'copilot_chat.tool.call', 'gen_ai.tool.name': 'read_file', duration_ms: 5, success: true }),
    vscodeSpan,
    span('execute_tool view', { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'view' }),
  ];
  const a = P.analyzeJsonl(jsonl(lines));
  assert.equal(a.sources.tools, 'events + spans');
  assert.deepEqual(a.tools.list.map(t => [t.name, t.calls]).sort(), [['read_file', 1], ['view', 1]]);
});

test('readMcpServerNames returns only server names from Copilot CLI and VS Code configs', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpnames-'));
  try {
    fs.mkdirSync(path.join(home, '.copilot', 'pkg', 'win32-x64', '1.0.0', 'plugins', 'computer-use'), { recursive: true });
    fs.writeFileSync(path.join(home, '.copilot', 'mcp-config.json'), JSON.stringify({ mcpServers: { 'cli-server': { command: 'x', env: { TOKEN: 'secret' } } } }));
    fs.writeFileSync(path.join(home, '.copilot', 'pkg', 'win32-x64', '1.0.0', 'plugins', 'computer-use', 'mcp.json'), JSON.stringify({ mcpServers: { 'computer-use': {} } }));
    const user = path.join(home, '.config', 'Code', 'User');
    fs.mkdirSync(user, { recursive: true });
    fs.writeFileSync(path.join(user, 'mcp.json'), '{\n // comment with "quotes"\n "servers": { "vscode-server": { "url": "https://x//y" }, },\n}');
    fs.writeFileSync(path.join(home, 'broken.json'), '{');
    const ext = path.join(home, '.vscode', 'extensions', 'pub.azure-1.0.0');
    fs.mkdirSync(ext, { recursive: true });
    fs.writeFileSync(path.join(ext, 'package.json'), JSON.stringify({ contributes: { mcpServerDefinitionProviders: [{ id: 'a', label: '%mcp.label%' }, { id: 'b', label: 'Plain Label' }] } }));
    fs.writeFileSync(path.join(ext, 'package.nls.json'), JSON.stringify({ 'mcp.label': 'Copilot Azure Resources Extension Tools' }));
    const names = readMcpServerNames({ home, platform: 'linux', env: {}, cwd: home });
    assert.deepEqual(names, ['cli-server', 'computer-use', 'Copilot Azure Resources Extension Tools', 'Plain Label', 'vscode-server'].sort());
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('counts prompt sources, agent modes, skill triggers and aborts from span events', () => {
  const ev = (name, attributes) => ({ name, attributes, time: [1790000001, 0] });
  const lines = [
    span('invoke_agent', { 'gen_ai.operation.name': 'invoke_agent' }, { fields: { events: [
      ev('github.copilot.user.message', { 'github.copilot.user.message.source': 'user', 'github.copilot.user.message.agent_mode': 'autopilot' }),
      ev('github.copilot.user.message', { 'github.copilot.user.message.source': 'autopilot', 'github.copilot.user.message.agent_mode': 'autopilot' }),
      ev('github.copilot.user.message', { 'github.copilot.user.message.source': 'user' }),
      ev('github.copilot.skill.invoked', { 'gen_ai.skill.name': 'review', 'github.copilot.skill.invocation_trigger': 'user-invoked', 'github.copilot.skill.source': 'project' }),
      ev('github.copilot.session.abort', { 'github.copilot.abort_reason': 'user_initiated' }),
      { name: 'github.copilot.user.message', time: [1790000001, 0] },
    ] } }),
  ];
  const ix = P.analyzeJsonl(jsonl(lines)).interactions;
  assert.equal(ix.prompts, 4);
  assert.deepEqual(ix.promptSources, { user: 2, autopilot: 1, unknown: 1 });
  assert.deepEqual(ix.agentModes, { autopilot: 2, 'not set (interactive)': 2 });
  assert.deepEqual(ix.skillTriggers, { 'user-invoked': 1 });
  assert.deepEqual(ix.skillSources, { project: 1 });
  assert.deepEqual(ix.aborts, { user_initiated: 1 });
});
