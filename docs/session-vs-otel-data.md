# Session data vs. OTel data

Copilot keeps local session data, for example `~/.copilot/session-state/<id>/` for Copilot CLI and GitHub Copilot app
sessions (`workspace.yaml`, `events.jsonl`). It also exports OpenTelemetry (OTel) data. This dashboard reads **only**
the OTel export, so the dashboard has no information that exists only in session data. This page lists the known
differences, so gaps in the dashboard are not mistaken for missing activity.

For the OTel formats and attributes themselves, see [otel-data-schema.md](./otel-data-schema.md).

## Not recorded in OTel

| Data | Session data | OTel | Dashboard behavior |
|---|---|---|---|
| **Session title** | Session name/summary in the session's `workspace.yaml` | No title attribute | Labels sessions with repo @ branch, then the most-edited file, then the shortened ID plus the most-used skill (see [sessions](./otel-data-schema.md#line-types)) |
| **Lines added/removed per session** | Derivable from the edit/create tool calls in the session's events | CLI and agent-host counters `github.copilot.code.lines_added` / `.lines_removed` carry only `gen_ai.request.model`: no session, no language | Counted in **All sessions** and **Unassigned telemetry (across sessions)** under the language `(not reported: Copilot CLI)`; the **Lines added / removed** KPI is hidden for a selected CLI session |
| **Lines per tool or file** | Tool calls with their file arguments | No tool or file attribute on CLI line counters; VS Code's `copilot_chat.lines_of_code.count` has only `type` and `copilot_chat.language_id` | Not shown |
| **Accepted lines/edits** (CLI, Copilot app, agent host) | Edits are applied by tool calls; there is no accept/reject step to record | Only VS Code reports edit acceptance (`copilot_chat.edit.*`, `copilot_chat.chat_edit.outcome.count`) | **Edit acceptance** KPI is hidden for a selected CLI session; **All sessions** reflects VS Code only |
| **Copilot Fusion routing and execution patterns** | `session.fusion_resolved` (pattern `single` / `cascade` / `critique`), `assistant.fusion_phase_completed` (phase, role, verdict), `session.fusion_handoff`, `session.fusion_completed` (`finalSourceModel`) in `events.jsonl` | No Fusion flag, pattern, participant role, verdict, winner, final source model or routing score | Sessions are tagged `[Fusion]` from a telemetry signature, and model switches are derived from recorded calls only; a switch is not an accept, reject or escalate decision (see [Copilot Fusion](./otel-data-schema.md#copilot-fusion)) |
| **Client** (CLI vs. GitHub Copilot app) | The session belongs to the client that created it | Both report `service.name=github-copilot` with no client attribute | Inferred: a session with SDK-host spans (for example `session.provisioning`) is the GitHub Copilot app, otherwise Copilot CLI; a custom `service.namespace` overrides this (see [client detection](./otel-data-schema.md#client-detection)) |
| **Prompts and responses** | Stored in the session's events | Not captured by default; opt-in content capture only | Never used for labels or metrics |

## Recorded differently

- **Session boundaries.** VS Code records have a resource `session.id` per **window**, not per chat, so several chats in
  one window are one dashboard session. CLI, app and agent-host records have no `session.id`. Their sessions come from
  `gen_ai.conversation.id`, which matches the `session-state/<id>` folder name.
- **Provisioning vs. first activity.** An agent-host session can emit provisioning spans a day before its first turn,
  then provision again before that turn. This proves earlier initialization, not that the VS Code window stayed open
  continuously. The dashboard retains that timestamp as **First seen**, but uses non-lifecycle records (including
  `session.first_turn`) for **First activity** and the selector date. A session's first-ever user turn is only known
  if it is in the imported export.
- **Metrics are not per session.** Cumulative and delta metrics (tokens, durations, lines, turns) are aggregated per
  service. Except for VS Code's window `session.id`, they can't be attributed to one session. Sessionless records are
  shown as **Unassigned telemetry (across sessions)** rather than counted as a session. An old cumulative metric
  collection epoch can make its coverage start much earlier than any recent chat.
- **Auto tier is not in OTel.** The selected Auto tier (`balance`, or a Fusion tier) is only in the local
  `session.model_change` / `session.auto_mode_resolved` events. A VS Code agent-host session can resolve to plain Auto
  `balance`, so Fusion does not run even if it was expected; OTel then shows only the concrete model's `chat` spans.
- **Chat sessions.** Only VS Code reports a chat session count. The **Chat sessions** KPI is hidden for a selected CLI
  session.
- **Repository and branch.** These come only from OTel attributes (`github.copilot.git.*` on CLI 1.0.115+, and
  `copilot_chat.repo.*` on VS Code edit events). Older CLI sessions have neither. Branch renames are inferred from the
  order of branch sightings, and are never read from the session's workspace metadata.
- **Startup-only sessions.** Background processes the GitHub Copilot app starts with no user activity appear in OTel as
  sessions that contain only `session.*` lifecycle spans. They are omitted from the session selector but still included
  in the **All sessions** analysis.
- **VS Code spans.** The VS Code file exporter writes spans as `{}`, so VS Code has no trace trees or per-request span
  durations.
