# Session data vs. OTel data

Copilot keeps local session data, for example `~/.copilot/session-state/<id>/` for GitHub Copilot CLI and GitHub Copilot App
sessions (`workspace.yaml`, `events.jsonl`). It also exports OpenTelemetry (OTel) data. This dashboard reads **only**
the OTel export, so the dashboard has no information that exists only in session data. This page lists the known
differences, so gaps in the dashboard are not mistaken for missing activity.

For the OTel formats and attributes themselves, see [otel-data-schema.md](./otel-data-schema.md).

## Metrics, traces, and session records are different layers

OTel **metrics** are aggregated counters and histograms; OTel **spans and span events** retain operation-level
measurements and relationships. A metric without a conversation dimension cannot be assigned to a conversation, even
when spans from that conversation are available. VS Code metrics carry the window's resource `session.id`, so the
dashboard can assign them to that window but not to a chat within it. CLI and app metrics have no session identifier
and remain unassigned. The dashboard reads both kinds of OTel evidence.

Local session events are also more than a transcript. `session.usage_record.usage` can contain input/output,
cache-read/write and reasoning tokens, credits, API duration, reasoning effort, request identifiers, and streaming
latency measurements. Token usage, credits, and latency are **available in both sources**, though individual fields
and timing definitions can differ.

| Capability | OTel advantage | Local session advantage |
|---|---|---|
| Usage and credits | Standard instruments and session-linked span values | Per-provider-call accounting identities, price components and checkpoints |
| Latency | Trace start/end times, overlap, parentage and detailed startup timings | Per-call API/first-token/output/inter-token measurements, sometimes with better field coverage |
| Tools | Trace context, status and elapsed time; arguments/results only as opt-in content capture, where the client supports it | Persisted arguments/results, exact edit requests and change summaries |
| Context and compaction | Context span events and separately tagged compaction calls | Compaction checkpoints, detailed token estimates and completion state |
| Fusion | Observed orchestration and a detection heuristic | Explicit plans, phases, roles, verdicts, handoffs, scores and final source |
| Editor outcomes | VS Code Local acceptance, survival and feedback instrumentation | Not established by an app/CLI transcript of applied edits |

OTel-specific strengths in this comparison are primarily the execution graph, detailed provisioning/host/runtime
timings, operational metric streams, and cross-client observability. Local state does not expose an equivalent
timing-span tree. Availability varies by client, runtime version, exporter and capture settings; an absent field is
unknown, not zero.

## Missing or limited in OTel

| Data | Session data | OTel | Dashboard behavior |
|---|---|---|---|
| **Session title** | Session name/summary in the session's `workspace.yaml` | No title attribute | Labels sessions with repo @ branch, then the most-edited file, then the shortened ID plus the most-used skill (see [sessions](./otel-data-schema.md#line-types)) |
| **Lines added/removed per session** | Can be recorded in `session.shutdown.codeChanges`; successful edit calls can support reconstruction when no snapshot exists | CLI and agent-host line counters have provider/model dimensions, not session or language. A session-linked shutdown span event can carry line totals when exported. | Aggregate counters remain in the detailed **Edits** view, but are not presented as an overview KPI because they cannot be attributed to individual CLI sessions |
| **Lines per tool or file** | Tool calls with their file arguments | No tool or file attribute on CLI line counters; VS Code's `copilot_chat.lines_of_code.count` has only `type` and `copilot_chat.language_id` | Not shown |
| **Accepted lines/edits** (GitHub Copilot CLI, GitHub Copilot App, VS Code Agent Host) | Edits are applied by tool calls; there is no accept/reject step to record | Only VS Code reports edit acceptance (`copilot_chat.edit.*`, `copilot_chat.chat_edit.outcome.count`) | VS Code outcomes remain in the detailed **Edits** view, but are not presented as an overview KPI |
| **Copilot Fusion routing and execution patterns** | `session.fusion_resolved` (pattern `single` / `cascade` / `critique`), `assistant.fusion_phase_completed` (phase, role, verdict), `session.fusion_handoff`, `session.fusion_completed` (`finalSourceModel`) in `events.jsonl` | No Fusion flag, pattern, participant role, verdict, winner, final source model or routing score | The dashboard tags sessions `[Fusion]` when it sees the CLI/app Fusion signature or a retired `hydrafusion` or `hydrafusion-max` model name (see [Copilot Fusion](./otel-data-schema.md#copilot-fusion)) |
| **Client** (CLI vs. GitHub Copilot App) | The session belongs to the client that created it | Both report `service.name=github-copilot` with no client attribute | Inferred: SDK-host spans (for example `session.provisioning` or `external_tool <name>`) from an un-namespaced process identify the GitHub Copilot App; the same `service.instance.id` evidence applies to its other conversations. Without either signal, the client defaults to GitHub Copilot CLI. VS Code Agent Host SDK spans don't count, and a custom `service.namespace` overrides this (see [client detection](./otel-data-schema.md#client-detection)) |
| **Prompts and responses** | Stored in the session's events | Not captured by default; opt-in content capture only | Never used for labels or metrics |
| **VS Code agent names** (agent host) | Not applicable | `github.copilot.context.custom_agent_names` can contain opaque `vscode-agent-<hex>` IDs and `VS Code Synced Data:` names | Grouped under **VS Code host entries (N)** in **Custom agents**; N counts distinct reported entries, not all VS Code agents |

## Recorded differently

- **Session boundaries.** VS Code records have a resource `session.id` per **window**, not per chat, so several chats in
  one window are one dashboard session. CLI, app and agent-host records have no `session.id`. Their sessions come from
  `gen_ai.conversation.id`, which matches the `session-state/<id>` folder name.
- **Provisioning vs. first activity.** An agent-host session can emit provisioning spans before its first turn,
  then provision again before that turn. This proves earlier initialization, not that the VS Code window stayed open
  continuously. The dashboard retains that timestamp as **First seen**, but uses non-lifecycle records (including
  `session.first_turn`) for **First activity**. For a date preset, the selector shows the first qualifying activity in that range.
  A session's first-ever user turn is only known if it is in the imported export.
- **Metrics are not per session.** Cumulative and delta metrics (tokens, durations, lines, turns) are aggregated per
  service. Except for VS Code's window `session.id`, they can't be attributed to one session. Sessionless records are
  shown as **Unassigned telemetry (across sessions)** rather than counted as a session. An old cumulative metric
  collection epoch can make its coverage start much earlier than any recent chat.
- **Auto tier is not in OTel.** The selected Auto tier (`balance`, or a Fusion tier) is only in the local
  `session.model_change` / `session.auto_mode_resolved` events. A VS Code agent-host session can resolve to plain Auto
  `balance`, so Fusion does not run even if it was expected; OTel then shows only the concrete model's `chat` spans.
- **Session counts.** The session selector includes each identified, non-empty VS Code window or CLI, app, or agent-host
  session once, even if it spans multiple clients. **Sessions by client** counts it once for each client. A VS Code
  window can contain multiple chats. Unassigned telemetry is not counted as a session.
- **Overview latency and cache cards.** Time to first response is averaged from the available first-token/first-chunk
  metrics or chat-span attributes and shows how many calls reported it. Cached input is the reported cache-read token
  share of input tokens for calls or aggregate metric series with both values; it is not a cost-savings estimate.
- **Agent time.** The overview shows average and longest invocation duration, not a summed total: nested agent
  invocations can overlap, so adding their durations would overstate elapsed work.
- **Repository and branch.** These come only from OTel attributes (`github.copilot.git.*` on CLI 1.0.115+, and
  `copilot_chat.repo.*` on VS Code edit events). Older CLI sessions have neither. Branch renames are inferred from the
  order of branch sightings, and are never read from the session's workspace metadata.
- **Startup-only sessions.** Background processes the GitHub Copilot app starts with no user activity appear in OTel as
  sessions that contain only `session.*` lifecycle spans. These are excluded from the selector, **Sessions** KPI, and
  **Sessions by client** chart, but their telemetry remains in the **All sessions** analysis.
- **VS Code spans.** Affected VS Code file exporters write spans as `{}`, losing trace trees and per-request span
  durations in those exports. This is version/exporter-specific: the historical issue
  [microsoft/vscode#319993](https://github.com/microsoft/vscode/issues/319993) was closed by merged
  [microsoft/vscode#337373](https://github.com/microsoft/vscode/pull/337373). Check the actual export rather than assuming
  every current client still has this limitation.

## Comparing counts and totals

- **Counts measure different things.** User messages, agent invocations, Fusion phases, provider calls, and
  exported chat spans are not interchangeable. A zero-duration Auto placeholder is not an inference call.
- **Tool calls can outnumber attributed calls.** The tool usage panel includes calls even when their turns are
  unavailable. The per-turn histogram needs turn events or [correlatable spans](./otel-data-schema.md#copilot-cli-and-vs-code-agent-host);
  an invocation's aggregate turn count alone cannot tell which turns used tools.
- **Edit totals are not a final diff.** Local `codeChanges` can record added/removed lines and modified files.
  The [runtime reference](https://docs.github.com/en/copilot/reference/enterprise-administrators/opentelemetry-reference#span-events)
  also defines an OTel shutdown event with line totals. Neither is necessarily the final Git net diff.
- **Foreground and background work can have different scopes.** `github.copilot.request.type=compaction` identifies
  compaction calls in traces. A background compaction can complete after its foreground invocation ends, so a missing
  completion event on the invocation does not establish that compaction failed. Check credit and token coverage
  separately when comparing invocation totals, Fusion rollups, or shutdown snapshots.
- **Do not double-count.** The [runtime reference](https://docs.github.com/en/copilot/reference/enterprise-administrators/opentelemetry-reference#execute_tool-span-attributes)
  recommends root-only credit accounting to avoid adding parent and child usage. Account for separate background
  work only when it is not already included. Likewise, don't add up cumulative local checkpoints or shutdown
  snapshots. Credits are nano-AIU divided by 1,000,000,000; `github.copilot.cost` is a model multiplier, not USD
  or a provider-call count.

## Copilot Fusion-specific metrics

GitHub describes Fusion as a [router and orchestrator](https://docs.github.com/en/copilot/concepts/models/copilot-fusion):
it chooses patterns and models per prompt. A run using just one model can still be Fusion. Historical
`hydrafusion` compatibility fields should not be force-mapped onto today's effort-level labels.

| Fusion metric | Local session fields |
|---|---|
| Runs, pattern distribution, and router latency | `session.fusion_resolved`: `fusionId`, `pattern`, `policy`, `scores`, `routingLatencyMs` |
| Planned versus executed phases | `phasePlan` compared with `assistant.fusion_phase_completed` |
| Usage and duration by phase, role, or model | Phase `role`, `model`, `conversationScope`, `usage`, and `durationMs` |
| Judge verdicts and escalations | Phase `verdict` and `session.fusion_handoff` |
| Final answer provenance and degraded outcomes | `session.fusion_completed`: `finalSourcePhaseId`, `finalSourceModel`, `outcome`, and `degradedReason` |

OTel's `chat auto` placeholder is a detection heuristic, not a routing decision or a count of Fusion runs.
It cannot distinguish single-model Fusion from plain Auto when there is no marker. Explicit Fusion run and phase
IDs, roles, verdicts, and final-source fields would close this instrumentation gap without capturing content.

### Compound spans can misattribute per-model usage

In a Copilot CLI runtime `1.0.115-7` Fusion export compared with local session data, some compound-turn chat spans
combined usage from multiple provider calls (`session.usage_record` entries) under one response-model label. This
was observed in one runtime version only; the cause is not documented, and other versions are unverified. Where it
happens, overall token and credit totals can still agree while counting spans undercounts provider calls, and
grouping by response model attributes usage to the wrong model. A requested/response-model mismatch is therefore
not proof of provider substitution.

To check another version, match each `chat` span to session usage records by conversation and time window, then
compare call counts and per-model token totals.

Reviewer-scope spend counts only review phases. Non-final-source spend can also include a superseded draft or
primary phase. Neither measure alone establishes waste, savings, or quality improvement.

### Interpretation rules

- Count actual phases, provider calls, user messages and routing decisions separately.
- Never infer a judge verdict or delivered answer from a model switch or stop reason.
- Treat explicit `finalSourceModel` as provenance, not evidence that other models did no work.
- Compare credits and tokens only after checking foreground/compaction scope and snapshot timing.
- Keep OTel-only dashboard implementations OTel-only; use session records as validation evidence, not an invisible fallback.

The community [Fusion event schema and parser](https://github.com/rajbos/ai-engineering-fluency/blob/738849ed3e17ffd97d8d3b1592965b23eb267139/docs/logFilesSchema/hydrafusion-routing-events.md)
document the local event names, but are not a stable official contract.
