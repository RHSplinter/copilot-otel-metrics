# Validating the "Measuring Copilot Value" framework against OTel exports

This page checks the *Measuring Copilot Value* framework and its *GitHub Copilot Metrics Catalogue* against signals
observed in real Copilot OTel file exports. The test export was about 1.25 GB, with about 371k Copilot CLI/app
records (`service.name=github-copilot`, including `service.namespace=vscode.agent-host`) and about 7k VS Code Copilot
Chat records (`copilot-chat`). It covers what the framework can measure from OTel and which catalogue entries need
correcting.

## Verdict

The framework still holds up. Its five layers, the DevEx and repository AI-readiness tracks, department-level
correlation, and guardrails match what OTel can and can't measure. OTel strongly supports **L1 Consumption & cost**,
**L2 Adoption**, and **L3 Fluency & efficiency**. It provides only weak proxies for **L4 Delivery** and nothing for
**L5 Business outcomes**, **DevEx surveys**, or **repository readiness**, which the framework already assigns to
other sources.

The catalogue needs these corrections:

1. Several OTel rows list the wrong emitting surface.
2. Several high-value signals that exist today are missing.
3. A few framework metrics assume VS Code-only signals that don't exist for the Copilot CLI or app.
4. The MVP acceptance-rate metric conflicts with guardrail 2.

## Catalogue corrections (existing rows)

| Catalogue ID | Current | Observed | Suggested change |
|---|---|---|---|
| OT-052 `github.copilot.agent.type` | VS Code only | On `invoke_agent` for both surfaces (`builtin`, `custom`) | Emitted by: **Both** |
| OT-071..074 `github.copilot.git.*`, `github.org` | VS Code only | Also on CLI `invoke_agent` spans | Emitted by: **Both** |
| OT-076 `enduser.pseudo.id` | CLI only | Present on CLI spans; also seen alongside VS Code records | Emitted by: **Both** (verify per client version) |
| OT-084 MCP server hash/source/transport | VS Code only | On CLI `execute_tool` spans too | Emitted by: **Both** |
| Skill invocation event | `skill.name`, `skill.path`, `skill.plugin_name` | `gen_ai.skill.name`, `github.copilot.skill.invocation_trigger`, `github.copilot.skill.source` | Update key fields |
| Operation exception event | `error_type`, `error_status_code` | `exception.type`, `github.copilot.error_code` (`failure`, `denied`, `cancelled`) | Update key fields |
| `session.shutdown` | Listed | Not observed anywhere in the test export (Copilot CLI/app, VS Code agent host or VS Code Copilot Chat). Deleting a VS Code chat session and marking another as done emitted no OTel signal. The only end-of-session signal is the `sessionEnd` hook (`github.copilot.hook.start/end` events, `session.timing.hook_session_end_callback` span), seen on CLI/app and agent-host spans until 2026-10-23 and not in later data | Mark as "not observed; verify". Don't derive session completion, archiving or deletion from OTel |
| Content attributes (`gen_ai.input/output.messages`, tool arguments) | Opt-in | Present when content capture is on | Privacy: flag as **Personal/confidential; must be off in org collection** |

## Signals to add (proposed OT-120+)

| Proposed ID | Signal | Type / carrier | Emitted by | Feeds | Why |
|---|---|---|---|---|---|
| OT-120 | `github.copilot.user.message` (`source`, `agent_mode`, `interaction_id`, `turn_id`) | Span event | CLI/app | L2-01, L3-01, L2-S2 | Counts prompts in OTel; separates human prompts (`source=user`) from autopilot/automation prompts; mode mix (`autopilot`, `plan`, interactive). |
| OT-121 | `github.copilot.session.abort` (`abort_reason`) | Span event | CLI/app | L3-05, L3-S4 | User interruption is the CLI's main correction signal (there is no accept/reject step). |
| OT-122 | `permission` span (`permission.kind`, `permission.result`) | Span | CLI/app | L3-05, guardrails | Denied permission requests are a friction/trust signal. |
| OT-123 | `github.copilot.context.skills` / `.custom_agent_names` / `.mcp_server_names` | `invoke_agent` attributes | CLI/app | L3-03, L3-S5, RR-S1 | Capability snapshot: *available vs used* customizations from OTel instead of repository scans only. |
| OT-124 | `github.copilot.initiator` (`user`, `agent`, `sub-agent`) | `chat` span attribute | CLI/app | L3-01, L3-S3 | Share of LLM calls driven by the agent vs the user. |
| OT-125 | `copilot_chat.copilot_usage_nano_aiu` | `chat` span attribute | VS Code | L1-02 | VS Code AI-credit usage per call (CLI equivalent: `github.copilot.nano_aiu`). |
| OT-126 | `gen_ai.client.operation.time_to_first_chunk`, `time_per_output_chunk` | Histogram metrics | Both | DX-S1, L3-S2 | Perceived latency; complements `copilot_chat.time_to_first_token`. |
| OT-127 | `copilot_chat.cloud.error.count` | Counter | VS Code | L3-S2 | Cloud-agent error rate. |
| OT-128 | `session.timing.*`, `session.provisioning` | Spans | CLI/app, agent host | L2-S2, DX | Startup cost; also identifies SDK-hosted (app) sessions. |
| OT-129 | `gen_ai.request.reasoning.level` | `chat` span attribute | CLI/app | L1-S1 | Reasoning effort mix as a cost driver. |
| OT-130 | `github.copilot.mcp.server.lifecycle` (`state`, `source`) | Span event | CLI/app | L3-03, RR-S1 | MCP servers discovered/initialized/errored. |

## Framework metric caveats

| Metric | Issue | Suggestion |
|---|---|---|
| **L3-02 Acceptance rate** (MVP) | Guardrail 2 says "never use acceptance rate or LOC as value", but L3-02 is an MVP metric defined on LOC. `copilot_chat.edit.acceptance.count` is agent-edit acceptance in VS Code, not code-completion acceptance. | Define on accepted/rejected *activity counts*, separate completions (API) from agent edits (OTel), and mark it as a fluency indicator paired with L3-S1 survival. Consider moving it to Supporting. |
| **L3-04 / L3-05** edit-based correction | Copilot CLI and app emit no accept/reject edit events. | CLI correction signals: `session.abort`, denied permissions, tool failures (`tool.call.count{success=false}`), hook errors. Label edit-based parts "VS Code only". |
| **L3-01 Agentic share** | The main CLI agent has no `gen_ai.agent.name`; all CLI work is agentic. | Use `user.message.agent_mode` (CLI) and `copilot_chat.intent`/`location` (VS Code); count `source=user` prompts only. |
| **L2-01 Active users / L2-S2 Surface mix** | `service.name` can't separate CLI, Copilot app and VS Code agent host. | Add `service.namespace` (`vscode.agent-host`) and SDK-host spans (`session.provisioning`) as surface keys. Prefer the Usage Metrics API for user counts; OTel `enduser.pseudo.id` is only a pseudonymous join key. |
| **L1-S1 Tokens by model** | With Auto/Fusion, compound `chat` spans can misattribute per-model usage, and the zero-duration `chat auto` placeholder isn't a real call. | Add a caveat; see [session-vs-otel-data.md](./session-vs-otel-data.md). |
| **L1-02 AI credits** | `github.copilot.cost` is a multiplier, not USD; `nano_aiu` is root-only accounting. | Caveat: sum `nano_aiu` from root spans only; billing reports are the source of truth for cost. |
| **Correlation engine (department)** | No `department` (or team) resource attribute is emitted by default. | Add a required setup step: set `OTEL_RESOURCE_ATTRIBUTES=department=<id>` in managed environments; without it OTel can't be joined at department level. |
| **Per-session metrics** | Metrics are cumulative and CLI metrics carry no session id; VS Code `session.id` is the window, not the chat. | Compute per-session values from spans/events, not metrics. |
| **Content capture** | Exports with content capture on contain prompts, responses, file paths and commands. | Guardrail: content capture off for organizational collection. |

## Framework document (PDF) edits

- Slide 8: typo "OptenTelemetry" → "OpenTelemetry".
- L3 is named "Efficiency" on slides 6 and 8 but "Fluency & efficiency" on slide 17 and in the catalogue; use one name.
- Data sources: state that OTel needs per-client opt-in (`COPILOT_OTEL_ENABLED`, exporter settings) plus a `department`
  resource attribute for correlation, and that schemas differ per surface and client version.
- Guardrail 2: clarify how L3-02 fits (see above).

## Role of this dashboard in the framework

The dashboard is a single-user, local exploration tool. It doesn't meet the framework's aggregation rule (≥5 people
per reported group), so it isn't a reporting tool. It does help to:

- **Validate signals per client version** (catalogue OT-116): check which signals a Copilot release actually emits
  before relying on them in an organizational pipeline.
- **Support self-reflection**: individual developers can see their own agentic share, tool success and corrections.

Suggested Source Register entry: *Local signal validation — Copilot OTel file exporter + this dashboard; per-client
signal verification; not for reporting.*

### Dashboard coverage of framework metrics

| Framework metric | Dashboard view |
|---|---|
| L1-S1 Tokens by model | Tokens and calls by model |
| L1-02 AI credits (proxy) | Fusion/cost views (`nano_aiu`, estimated at $0.01 per AI credit) |
| L2-01 / L3-01 Prompts and agentic share | **Prompts by source**, **Prompts by agent mode** (new) |
| L3-03 / L3-S5 Customization use | Skills, custom agents, MCP servers (loaded vs used); **Skill triggers** (new) |
| L3-S2 Tool success | Tool calls, MCP tool calls |
| L3-S3 Agent depth | Agent invocations, subagents, tool calls per turn |
| L3-05 Correction signals | Edit decisions (VS Code), permission denials, **session aborts** (new) |
| L3-S1 Code survival | Edit survival (VS Code) |
| DX-S1 Feedback | Feedback donut (VS Code, when emitted) |
| L4, L5, DX surveys, RR | Not available from OTel |
