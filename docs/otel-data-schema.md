# Copilot OTel data schema (file exporter)

What a Copilot OTel file export (for example `~/.copilot/otel/copilot-otel.jsonl`) contains and how the dashboard reads it.
See [Configure OpenTelemetry for GitHub Copilot](configure-copilot-otel.md) to create one. VS Code Copilot Chat writes a
different line format from Copilot runtime clients (GitHub Copilot CLI, GitHub Copilot App, VS Code Agent Host); both
formats are covered below. Reference: the
[Copilot Chat agent monitoring docs](https://github.com/microsoft/vscode-copilot-chat/blob/main/docs/monitoring/agent_monitoring.md).

## How this was verified

The historical VS Code format was checked against the Copilot Chat source
([`fileExporters.ts`](https://github.com/microsoft/vscode-copilot-chat/blob/main/src/platform/otel/node/fileExporters.ts),
`otelServiceImpl.ts`, `genAiEvents.ts`, `genAiMetrics.ts`) and by running that exporter code with the same SDK versions
(`@opentelemetry/sdk-logs` 0.212, `sdk-metrics`/`sdk-trace-node`/`resources` 2.x). The resulting output is committed as
[`dashboard/test/fixtures/sdk-file-exporter.jsonl`](../dashboard/test/fixtures/sdk-file-exporter.jsonl) and covered by `npm test`
(regenerate with [`dashboard/scripts/generate-sdk-fixture.js`](../dashboard/scripts/generate-sdk-fixture.js)). To inspect your own
export, open it in the dashboard and use **Data inventory** and **Record explorer**.

## Line types

VS Code writes JSONL with SDK-shaped logs/metrics and, in fixed exports, serialized span snapshots. These are **not**
OTLP/JSON envelopes:

This describes the VS Code exporter implementation verified above, not every current build. The historical
empty-span issue was closed by [microsoft/vscode#337373](https://github.com/microsoft/vscode/pull/337373); inspect
the actual export to determine whether that limitation applies. CLI/app runtime exports use the separate format below.

| Shape | Recognised by | Meaning |
|---|---|---|
| Serialized span | `traceId`, `spanId`, `name`, `startTime`, `endTime`, `attributes` | Full span metadata in observed fixed exports, including duration and any recorded relationships/content. |
| `{}` | empty object | Historical broken **span** serialization. `JSON.stringify` throws on the SDK span (circular reference) and the exporter falls back to `{}` ([microsoft/vscode#319993](https://github.com/microsoft/vscode/issues/319993)). Trace trees, span durations and captured prompt/response content are lost in affected exports. |
| LogRecord | `hrTime`, `body` or `_body`, `attributes['event.name']` | An **event**. Name in `attributes['event.name']`, timestamp in `hrTime` `[sec, ns]`, trace link in `spanContext` when present. |
| ResourceMetrics | `scopeMetrics[]` | One **metric export** (every 10 s and on shutdown). Contains *cumulative* data points: every export repeats running totals. |

Records carry a `resource` (`_rawAttributes: [[key, value], …]` on SDK logs/metrics, or `attributes` on serialized spans):
`service.name` (`copilot-chat`), `service.version` (extension version), `session.id` (one per VS Code window), plus
anything from `OTEL_RESOURCE_ATTRIBUTES`.

Copilot CLI / VS Code agent host records (`service.name` `github-copilot`) have no resource `session.id`. Their spans
carry `gen_ai.conversation.id` (the CLI session id, also the `~/.copilot/session-state/<id>` folder name); child spans
without it inherit it through their `traceId`. The dashboard lists each conversation as its own session. The static
app cannot read that folder's `workspace.yaml`, so OTel has no session title. The dashboard labels each session with
the first of the following. It never uses captured prompt/response content.

1. Repo @ latest branch, from `github.copilot.git.repository` / `github.copilot.git.branch` (CLI 1.0.115+) or
   `copilot_chat.repo.remote_url` / `copilot_chat.repo.head_branch_name` (VS Code edit events), plus the most-edited
   `copilot_chat.file.relative_path`. When timestamped spans show one session's old branch directly before a new one,
   other sessions last seen on the old name get the new one. This applies only if the session called the
   `rename_branch` tool (`gen_ai.tool.name` only, not its arguments) or the old name is a generated worktree branch
   (`<prefix>-<word>-<word>`) and the new name keeps its prefix. Other branch switches, undated sightings, and
   switches away from `main`, `master`, `trunk` or `develop` are not treated as renames.
2. The most-edited file, else the shortened session ID with the most-used `gen_ai.skill.name`.

Older CLI sessions (before 1.0.115) often have only the ID.
Metrics are aggregated across sessions and stay under the internal key `(no session.id)`. The selector shows these
records separately as **Unassigned telemetry (across sessions)**, without a session date, and excludes this bucket from
session counts. It remains selectable for inspecting aggregate metrics and is included in **All sessions**. Its coverage
can span months because cumulative metric start times are collection epochs, not session creation dates.

Sessions are ordered by their latest recorded activity, newest first; sessions without timestamps appear last.
Span completion times count towards latest activity, not just span starts. The dropdown date uses the session's first
non-lifecycle activity (`firstActivity`); **Sessions by client** uses the first activity on each client. Both fall back
to the earliest telemetry timestamp when no activity timestamp is available.
`session.first_turn` counts as activity; other `session.*` and `vscode.agent_host.session` spans
do not. Metrics with a window ID use their observation/end time for first activity, not their cumulative start epoch.
The selected session shows **First seen** and **First activity** separately; **Activity span** runs from first activity
to last recorded activity and does not imply continuous work.
CLI sessions whose records are all lifecycle spans (start-up only, such as idle background processes) are marked
empty and omitted from the selector, **Sessions** counter, and **Sessions by client**; their telemetry is still
included in the **All sessions** analysis.
VS Code windows are marked empty the same way when none of their records are Copilot telemetry (no `gen_ai.*`,
`copilot_chat.*`, `github.copilot*`, `copilot.*` or `vscode.chat.*` name or attribute). Other extensions in the same
extension host share the Copilot Chat OTel exporter and resource `session.id`; for example, C# Dev Kit writes
`csdevkit.*` spans and the `csdevkit.activity.duration` metric, so a window where only Dev Kit ran still gets a session.

The session dropdown adds a `[Fusion]` tag (and pill badges for the selected session) for Copilot Fusion
sessions (see below), and `[HydraFusion (legacy)]` / `[HydraFusion Max (legacy)]` for retired model names; see
[Copilot Fusion](#copilot-fusion).

The parser also accepts plain span snapshots (`traceId`, `spanId`, `name`, `startTime`, `endTime`, `attributes`, …)
and OTLP/JSON (`resourceSpans` / `resourceLogs` / `resourceMetrics`) in case the exporter is fixed or another
collector is used.

## Events (log records)

| Event | Key attributes |
|---|---|
| `gen_ai.client.inference.operation.details` | `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.response.finish_reasons`, `error.type` |
| `copilot_chat.session.start` | `gen_ai.request.model`, `gen_ai.agent.name` |
| `copilot_chat.agent.turn` | `turn.index`, input/output tokens, `tool_call_count` |
| `copilot_chat.tool.call` | `gen_ai.tool.name`, `duration_ms`, `success`, `error.type` |
| `copilot_chat.edit.feedback` / `copilot_chat.edit.hunk.action` / `copilot_chat.inline.done` | accept / reject outcomes, `language_id` |
| `copilot_chat.edit.survival` | `edit_source` (the edit tool, e.g. `apply_patch`, `replace_string`), `survival_rate_four_gram`, `survival_rate_no_revert`, `time_delay_ms` (0 s – 15 min) |
| `copilot_chat.user.feedback` | `rating` (positive / negative) |
| `copilot_chat.cloud.session.invoke` | cloud agent invocations |

## Metrics

Copilot creates every instrument without a unit or description, so `descriptor.unit` is always `""`. Units below come
from the source code. `recordMetric` → histogram, `incrementCounter` → counter (sum).

| Metric | Type / unit | Attributes |
|---|---|---|
| `gen_ai.client.operation.duration` | histogram, s | `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`, `error.type` |
| `gen_ai.client.token.usage` | histogram, tokens | `gen_ai.token.type` (input/output), model, provider |
| `copilot_chat.time_to_first_token` | histogram, s | `gen_ai.request.model` |
| `copilot_chat.tool.call.count` / `.duration` | counter / histogram ms | `gen_ai.tool.name`, `success` |
| `copilot_chat.agent.invocation.duration` | histogram, s | `gen_ai.agent.name` |
| `copilot_chat.agent.turn.count` | histogram | `gen_ai.agent.name` |
| `copilot_chat.session.count` | counter | |
| `copilot_chat.edit.acceptance.count`, `copilot_chat.chat_edit.outcome.count` | counter | `copilot_chat.edit.source`, `copilot_chat.edit.outcome`, `copilot_chat.language_id` |
| `copilot_chat.edit.survival.four_gram` / `.no_revert` | histogram (0–1) | `copilot_chat.edit.source`, `copilot_chat.time_delay_ms` |
| `copilot_chat.lines_of_code.count` | counter | `type` (added/removed), `copilot_chat.language_id` |
| `github.copilot.code.lines_added` / `.lines_removed` (Copilot CLI / agent host) | counter, lines | Provider/model dimensions (`gen_ai.provider.name`, `gen_ai.request.model`), but no language or session in inspected exports, so the dashboard counts them in **All sessions** (and the `(no session.id)` bucket) under the language `(not reported: Copilot CLI)` |
| `gen_ai.client.inference.time_to_first_chunk` (CLI 1.0.100+) / `gen_ai.client.operation.time_to_first_chunk` | histogram, s | model. Used as TTFT only for services that don't emit `copilot_chat.time_to_first_token` (VS Code emits both, so it would double count). Without metrics (e.g. a CLI session is selected), the chat span attribute `gen_ai.response.time_to_first_chunk` is used. |
| `github.copilot.agent.turn.count` (CLI) | histogram | `gen_ai.operation.name`. Turns per invocation fallback when the CLI's `invoke_agent` spans (`github.copilot.turn_count`) are absent. |
| `copilot_chat.user.action.count`, `copilot_chat.user.feedback.count` | counter | `action` / `rating` |
| `copilot_chat.agent.edit_response.count`, `copilot_chat.agent.summarization.count` | counter | `outcome` |
| `copilot_chat.pull_request.count`, `copilot_chat.cloud.session.count`, `copilot_chat.cloud.pr_ready.count` | counter | `partner_agent` (cloud session) |

Metrics use **cumulative** temporality (SDK enum `aggregationTemporality: 1`). To get totals the parser keeps the
latest point per *(resource, metric, attributes, startTime)* and sums across resources (windows/restarts) of the same
service: `service.name` plus `service.namespace` when set, so the CLI and the VS Code agent host (both
`github-copilot`) stay separate. Earlier points of a series with matching instrument metadata are folded while the file
is read, keeping their count, export lines and earliest end time for record counts and first-activity dates. Changes in
type, unit, description or monotonicity start a new folding run without changing how totals are calculated. Agent invocations combine
`copilot_chat.agent.invocation.duration` (services that emit it) with
`invoke_agent` spans from other services (the CLI); unnamed main-agent CLI spans are listed as `Copilot CLI`.
Delta-temporality points, if present, are summed directly.

## Copilot CLI and VS Code agent host

The Copilot CLI (`service.name` `github-copilot`, also used by the VS Code agent host with
`service.namespace=vscode.agent-host`) writes to the same file with a different, fully serialized format:

| Shape | Meaning |
|---|---|
| `{"type":"span", traceId, spanId, parentSpanId, name, startTime, endTime, attributes, status, events, resource: {attributes}}` | Full spans (no `{}` problem). |
| `{"type":"metric", name, unit, dataPoints: [{attributes, startTime, endTime, value}], resource: {attributes}}` | One metric per line, cumulative (constant `startTime`, growing value). No `session.id` on the resource. |

Agents, skills, MCP servers and related data only exist in these spans:

| Span | Key attributes |
|---|---|
| `invoke_agent` / `invoke_agent <name>` | `gen_ai.agent.name` (absent for the main CLI agent), `github.copilot.agent.type`, `gen_ai.conversation.id`, token usage, `github.copilot.turn_count`, `github.copilot.cost`; a parent `invoke_agent` span marks a **subagent** (e.g. `explore`). Capability snapshot: `github.copilot.context.skills`, `.custom_agent_names`, `.mcp_server_names` (JSON string arrays). |
| `execute_tool skill <name>` | `gen_ai.skill.name` — a skill invocation. |
| `execute_tool <hash>/<hash>` | MCP tool call. `gen_ai.tool.name` is `sha256(server)/sha256(tool)`, `github.copilot.tool.parameters.mcp_server_name_hash` is the server hash. |
| `execute_tool <hash>`, `external_tool <hash>` | Host-provided (external) tool, name hashed. |
| `permission` | `github.copilot.permission.kind` (read/shell/write/url/custom-tool), `github.copilot.permission.result` (`approved`, `denied-…`). |
| `session.timing.<phase>` | Startup phases, e.g. `mcp_startup_wait`, `skills_loading`, `custom_agent_loading`. |
| metric `github.copilot.mcp.server.connection.count` | `outcome` (success/failure). |

Span events on CLI spans that the dashboard reads for **Prompts by source**, **Prompts by agent mode** and
**Skill triggers & session aborts**:

| Span event | Key attributes |
|---|---|
| `github.copilot.user.message` | `.source` (`user`, `autopilot`, `automation-…`, `memory`, `system`), `.agent_mode` (`autopilot`, `plan`; absent for interactive prompts), `.interaction_id`, `.turn_id`. |
| `github.copilot.skill.invoked` | `gen_ai.skill.name`, `github.copilot.skill.invocation_trigger` (`user-invoked`/`agent-invoked`), `github.copilot.skill.source` (`project`, `personal-copilot`, `plugin`, …). |
| `github.copilot.session.abort` | `github.copilot.abort_reason` (e.g. `user_initiated`). |

**Availability, use, and context cost.** In **Custom agents**, **Skills**, and **MCP servers**, **Last loaded** is
the local date of the latest `invoke_agent` span start whose capability snapshot lists the item. The **Agents**
table shows **Last used** only: agent invocations record use, but the snapshots don't list built-in agents.
For skills and MCP servers, **Last used** is the local date of the latest recorded skill invocation or MCP tool call.
Skill invocation events and logs can supply this date without changing the tool-span invocation count.
An MCP connection alone isn't use. A dash means no date was recorded.

`gen_ai.usage.input_tokens` counts the whole model request on a `chat` span or all turns on an `invoke_agent` span.
It doesn't attribute input tokens to individual agents, skills, or MCP tool schemas. [Optional content capture](https://docs.github.com/en/copilot/reference/enterprise-administrators/opentelemetry-reference#content-capture)
can help inspect which content was sent and estimate its size where it can be identified, but it does not report
an exact per-capability token count and can include sensitive content.

**VS Code host entries.** In **Custom agents**, the dashboard groups opaque `vscode-agent-<hex>` IDs and
`VS Code Synced Data:` names from the capability snapshots. VS Code agent host `invoke_agent` spans name a custom
agent by its opaque ID, but `gen_ai.agent.description` starts with `<name>: `. When a capability snapshot in the
loaded export also lists that name, the dashboard attributes invocations and availability for both forms to the named
agent, even when viewing a single session. Counts and dates still reflect the selected session. Otherwise,
the opaque ID is kept. The `VS Code Synced Data:` names come from a plugin VS Code generates
to sync customizations to the agent host, which can include extension-contributed agents. The number in
parentheses counts distinct reported entries, not all VS Code agents or the agents available in the picker.
**Loaded in** counts each conversation only once for the group.

**Custom-agent origin.** In the inspected OTel export, capability snapshots list names or opaque IDs only.
Invocations can report the agent type and description, but not whether its definition came from a repository,
an extension, or a user folder. Git repository attributes describe where the session ran, not where the agent
was defined. The `custom_agent_local`, `custom_agent_plugins`, and `custom_agent_remote` startup spans time discovery
phases without identifying individual agents. A `VS Code Synced Data:` entry identifies the sync mechanism, not the
original source.

VS Code (`copilot-chat`) chat spans can also carry `gen_ai.agent.name` (e.g. `panel/editAgent`, `XtabProvider`).
Affected historical file exporters lose these spans as `{}`; observed fixed exports preserve them. VS Code MCP
tools appear in tool events as `mcp_<server>_<tool>`.

**Next Edit Suggestions models.** `XtabProvider` is VS Code's inline code suggestion provider. Its calls use
`copilot-nes-*` models (observed: `copilot-nes-lysithea-24` in extension 0.70–0.71, then `copilot-nes-pandia-25` from
0.75), with roughly 2,000 input and 40–60 output tokens each. The inference events for these calls carry no agent name, so the
dashboard recognizes NES calls by the `copilot-nes-` model prefix and shows them separately from the chat models. The
Copilot CLI does not use these models.

**Resolving hashed names.** MCP server, tool and external tool names are SHA-256 hashes. The parser hashes candidate
names and matches them: well-known names (including Copilot app and VS Code browser tool IDs), plain tool names and
tool definitions found in the file. The static dashboard does not read local MCP configs or installed VS Code
extensions. Unresolved names are shown as a short hash.

When a file contains both VS Code events and spans for the same service, only events are counted for LLM calls and
tools (to avoid double counting); services that emit only spans (the CLI) are counted from spans.

**Tool calls per agent turn.** The histogram uses VS Code turn events where available, preferring tool span starts
over tool-call logs in the same trace and falling back to the event's `tool_call_count` without attributable tools.
For CLI, Copilot app, and agent-host traces without turn events, it groups spans by their shared `invoke_agent`
parent and assigns a tool to the completed `chat` turn before it, provided the chat spans have distinct turn IDs
and don't overlap. When Fusion emits zero-duration Auto markers at the start of replayed tooling, those markers
can supply the turn boundaries instead. The chart includes only observed boundaries; it does not turn an
invocation's aggregate turn count into additional zero-tool turns or count tools with no matching turn.
Values 0–9 get one column each (empty values shown as zero-height gaps); the sparse long tail is folded into a
`10+` column whose tooltip lists the exact counts. Median, mean, p90, max and the share of zero-tool turns are
computed from the unbinned per-turn counts.

### Client detection

Each session gets a client from its resource attributes:

| Resource | Client |
|---|---|
| `service.name=copilot-chat` | VS Code (Copilot Chat) |
| `service.namespace=vscode.agent-host` | VS Code (Agent Host) |
| any other `service.namespace` (e.g. set via `OTEL_RESOURCE_ATTRIBUTES`) | the namespace as-is |
| `service.name=github-copilot`, no namespace | GitHub Copilot App if an un-namespaced `github-copilot` process of the session emitted SDK-host spans (`session.provisioning`, `session.timing.host_callback`, `session.timing.canvas_registration`) or host-provided `external_tool <name>` spans. The same evidence is attributed to other conversations sharing its `service.instance.id`. Without either signal, GitHub Copilot CLI |

The terminal CLI and the app can share the same resource attributes, so the dashboard uses SDK-host spans and
`service.instance.id` to distinguish them when no namespace is set. App evidence is carried across conversations that
share the instance ID. The VS Code agent host emits the same SDK-host spans, so only spans from
un-namespaced processes count: a session started in VS Code and resumed in the terminal CLI (same
`gen_ai.conversation.id`, different processes) is **VS Code (Agent Host) + GitHub Copilot CLI**, not the app. Such a session
is listed once per client, with that client's service version and time range, in **Sessions by client**, and counts
once for each of its clients in that chart and Wrapped's client ranking.

Limitations: an app process that resumes a session emits no provisioning spans, so the app label is inferred for that
process from the instance ID of another app conversation. When an app session is resumed in the terminal CLI, the
shared conversation ID does not let the dashboard split that session into separate app and CLI activity.

## Copilot Fusion

OTel has no explicit Fusion flag. The dashboard classifies sessions from the imported JSONL only; it never reads local
session-state or chat-session files.

See [Fusion metrics in session data](./session-vs-otel-data.md#copilot-fusion-specific-metrics) for fields OTel does
not expose. Compound-turn chat spans can combine usage from multiple provider calls under one response-model
label, so span counts and per-model totals may be incomplete or misattributed. Foreground invocation credits
can also exclude separately exported background compaction.

| Evidence | Harness | Result |
|---|---|---|
| `chat auto` span: `gen_ai.request.model=auto`, explicitly recorded zero duration, no `gen_ai.usage.*`, no `gen_ai.response.model` | `service.name=github-copilot` (CLI/app) | `[Fusion]` and the Copilot Fusion label on Session details |
| `gen_ai.request.model` / `gen_ai.response.model` = `hydrafusion` / `hydrafusion-max` (retired) | any | `[Fusion]` plus `[HydraFusion (legacy)]` / `[HydraFusion Max (legacy)]`, historical exports only |
| Other `auto` requests (e.g. non-zero duration) | any | not tagged |
| Model handoffs within an invocation, several models in a session, `model_resolution` timing, prompt text, metrics | any | not evidence; never tag |
| No marker | other harnesses, e.g. `copilot-chat` (VS Code) | unclassified; selection mode unknown |

The tag is a heuristic, not a complete count of Fusion activity. If a run chooses a single model and emits no
marker, it can look like plain Auto in OTel. Detection checks `service.name` before applying the placeholder rule.

**Relationships.** Model calls (`chat` spans, or inference events where a service emits them) are grouped under their
nearest `invoke_agent` ancestor using trace ID + span ID, regardless of file order (parents are usually written after
their children). An inference event can link to the invocation directly or through its matching span. It only uses
call timing from an exact, concrete `chat` span match. Re-exported spans with the same trace/span ID are counted once.
A `chat` span nested under another span (for example a `github.copilot.request.type=compaction` request whose parent is
a `chat` span) is a separate provider call with its own usage: it is listed in its invocation with its request type
and direct parent, so an invocation can show more calls than its direct `chat` children. Calls whose parent chain
cannot be resolved are listed as *Unlinked*. `github.copilot.turn_id` can repeat across calls, so the panel orders
calls by start time within their request instead of by turn ID. Auto placeholder records are
not counted as calls and are never matched to concrete calls. Tools are shown as invocation context because no explicit tool-to-call
correlation is exported. The invocation's own `gen_ai.usage.*` and `github.copilot.nano_aiu` are shown as recorded.
The panel shows this field as **AI credits** (`github.copilot.nano_aiu` ÷ 10⁹): Copilot's billing units for model use,
separate from tokens. **Estimated cost** converts at [GitHub's published rate](https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing)
of $0.01 USD per AI credit. The field-to-credit conversion is not an invoice reconciliation. Request estimates use
invocation-level credits when present, otherwise the sum of available concrete-call credits. Missing call credits make
the sum partial; absent credit data is not zero. Invocation and call estimates are never added together.

The dashboard's **Overall est. cost** covers the loaded export; selecting a session changes it to **Session est. cost**.
Totals prefer an invocation's recorded credits over its descendants, and otherwise add recorded child-invocation and
call credits. Unlinked or incomplete trace data, empty spans, parse errors, and missing credits can mean the estimate
omits some cost; potentially overlapping unlinked credits are excluded. These estimates reflect exported data, not
invoices.

**Panel.** **Session details** offers **Download session** in its header for any selected session. Model details
are shown for sessions with model calls or Fusion telemetry (labelled Copilot Fusion when tagged); parts without
recorded values are hidden.
Tokens and credits per model, and a numbered list of agent requests in start order.
The timeline charts requests and their model calls at recorded start times on a shared local-time axis. Bars show
duration, overlapping calls use separate lanes, and calls without a recorded start stay in the details. Estimated
cost and duration appear beside each chat turn; results stay in the details. Duration uses seconds below a minute,
minutes and seconds below an hour, and hours and minutes otherwise. Selecting a row opens the matching details.
The UI calls each `invoke_agent` group a **Chat turn**; this does not
reconstruct user-message boundaries or change recorded turn-ID attribution.
The list includes invocations that did not make a model call, such as cancellations. Consecutive calls to the same
model appear as labelled ranges in start order, not stacked by duration. Each request shows its own recorded result
from the invocation's finish reasons or status, not from its child calls. The expanded table shows per-call results,
including request types such as compaction. Internal provenance (source lines, span and turn IDs) is not shown.

**Model routing.** Derived from recorded fields only:

| Element | Source |
|---|---|
| Model switches | consecutive main-agent `chat` calls (excluding `github.copilot.initiator=sub-agent` and `request.type=compaction`) whose served model changes; re-cached tokens from `gen_ai.usage.cache_write.input_tokens` |
| Served by another model | `gen_ai.response.model` differs from `gen_ai.request.model` after normalizing case and `5-5`→`5.5`; this is a label comparison, not proof of provider substitution |
| Per-model use | `github.copilot.initiator`, `gen_ai.usage.cache_read.input_tokens` ÷ input tokens (calls recording both), `gen_ai.usage.reasoning.output_tokens`, span duration, `gen_ai.response.time_to_first_chunk` |
| Context window | `github.copilot.session.usage_info` span events on main-agent `invoke_agent` spans (`current_tokens`, `token_limit`, `messages_length`) |
| Compactions | `github.copilot.session.compaction_start` / `compaction_complete` events paired by `compaction.attempt_id` (`pre_tokens`, `post_tokens`, `messages_removed`) |

The context line is not colored by model because `token_limit` does not reliably follow the served model.

**Not exported today:** Fusion pattern name, participant role/stage (judge, critic, repair, …), verdict or winner,
final source model and routing scores. In particular, a stop or model switch is not an acceptance, rejection, or
escalation decision. If a future export adds an explicit pattern/role
attribute (key containing `fusion`), the pattern is shown. For comparison,
[rajbos/ai-engineering-fluency](https://github.com/rajbos/ai-engineering-fluency) (`src/hydrafusion.ts`) reads them from
the CLI's local `session-state/<id>/events.jsonl`: `session.fusion_resolved` (pattern `single` / `cascade` /
`critique`), `assistant.fusion_phase_completed` (phase kind primary/draft/judge/critic/repair/revision, role, verdict),
`session.fusion_handoff` and `session.fusion_completed` (`finalSourceModel`). Those events are not in OTel.

**Proposed upstream telemetry contract** (requirements, not fields known to exist):

- a session-linked Fusion run ID on `invoke_agent` and each participating `chat` span;
- explicit pattern and variant/tier;
- interaction and turn ID that are unique within the run;
- participant model and role/stage per call;
- request/span correlation between the Auto selection record and the calls it produced;
- outcome: selected/winning output, cancellation and selection reason;
- optional usage and duration per participant, with documented units (including `github.copilot.nano_aiu`).

These identifiers should not require prompt/response content capture. A trace labelled with the actual UI mode would
help validate which signals are specific to Fusion.

## What is (and isn't) available

- ✅ Usage per model, tokens, LLM latency and time-to-first-token, tool usage/failures/durations, agent turns,
  edit acceptance, lines of code by language, edit survival, versions and windows.
- ❌ Response ratings and user actions are not shown. Only VS Code Copilot Chat's Local harness defines them
  (`copilot_chat.user.feedback`, `copilot_chat.user.feedback.count`, `copilot_chat.user.action.count`), and no
  inspected export, including one from a rated session, contained them.
- ✅ From Copilot CLI / agent host spans: agents and subagents, custom agents, skills (available vs. invoked), MCP servers
  and tool calls, MCP connection outcomes, permission requests and capability startup timings.
- ✅ Span durations and recorded trace relationships in serialized CLI/app and fixed VS Code exports.
- ❌ Span hierarchy and per-request span durations in affected historical VS Code file exports that write spans as `{}`.

See [session-vs-otel-data.md](./session-vs-otel-data.md) for data that exists in local Copilot session data but not in
OTel.
