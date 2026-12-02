# copilot-otel-metrics

Explore and visualize the OpenTelemetry data that GitHub Copilot Chat emits in VS Code. This is step one toward a
VS Code extension. The `dashboard/` directory holds a dependency-free parser plus a fully static dashboard.

## 1. Export Copilot OTel data to a file

In VS Code `settings.json`:

```jsonc
"github.copilot.chat.otel.enabled": true,
"github.copilot.chat.otel.exporterType": "file",
"github.copilot.chat.otel.outfile": "<repo>/dashboard/data/copilot-otel.jsonl"
```

(or set `COPILOT_OTEL_FILE_EXPORTER_PATH`). See [docs/otel-data-schema.md](docs/otel-data-schema.md) for what the
file contains.

> ⚠️ With `captureContent` enabled the file can contain prompts and code. Don't commit it.

## 2. Open the dashboard

Open `dashboard/public/index.html` directly in your browser, or visit the deployed GitHub Pages site.
No local server, build, or installation is required. Use **Open JSONL…** or drag & drop an OTel export onto the page.

Websites cannot search your user profile or open local files without permission. On first use, select
`%USERPROFILE%\.copilot\otel\copilot-otel.jsonl` on Windows or
`~/.copilot/otel/copilot-otel.jsonl` on macOS/Linux (you may need to show hidden files in the picker).
In browsers supporting File System Access and IndexedDB (such as Chrome and Edge on HTTPS), the dashboard remembers
the selected file handle and loads that file on startup if read permission is still granted. If permission needs
renewing, click **Reload** to reconnect. Other browsers support manual selection and drag & drop.

The dashboard loads once without polling or watching the file. **Reload** reads fresh contents from the selected
handle; browsers without handles require selecting the file again. Missing files and denied permissions are shown
on the page, with any already-loaded data preserved. Clearing browser site data removes the saved handle.
Access and storage support may be limited when opening via `file://`; manual selection still works.

All telemetry is processed locally in your browser, never uploaded or persisted by the dashboard.
Only the selected file handle is stored in browser storage, scoped to the site's origin.

### Deploy to GitHub Pages

The `.github/workflows/dashboard-tests.yml` workflow runs `npm test` from `dashboard/` with Node.js 22
on pull requests that change `dashboard/` or either dashboard workflow.
It is also a reusable workflow called by the Pages pipeline, so both paths use the same test setup.
No dependency installation or build is needed. Unrelated project components do not trigger dashboard CI;
future components can have their own workflows.

In the repository's **Settings → Pages**, choose **GitHub Actions** as the source. The included
`.github/workflows/deploy-to-pages.yml` workflow calls the dashboard tests and deploys `dashboard/public/`
only after they pass, on pushes to `main` that change `dashboard/` or either dashboard workflow,
or through **Actions → Deploy dashboard to GitHub Pages → Run workflow**.
Feature-branch pushes do not trigger a second run alongside the pull request check.
The `main` push is tested inside the Pages pipeline rather than by a duplicate standalone CI run.
Tests run in a read-only job; only the dependent deployment job receives Pages write permissions.
All asset paths are relative, so repository Pages subpaths work. Only public app assets are deployed;
OTel exports, fixtures, and CLI scripts are not included. Other static hosts can serve the same directory.

Do not make this path-filtered workflow an unconditional required branch-protection check: GitHub leaves
skipped workflow checks pending on unrelated pull requests. If a project-wide required check is needed later,
use an always-triggered workflow with job-level change detection and an aggregate gate.
See GitHub's [reusable workflow documentation](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows)
and [path-filter documentation](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#onpushpull_requestpull_request_targetpathspaths-ignore).

### Optional terminal inspector

Requires Node.js 18+. No `npm install` needed.

```sh
cd dashboard
npm run inspect                 # text summary in the terminal (add --json for raw output)
```

The terminal inspector resolves its data file in this order: CLI argument → `COPILOT_OTEL_FILE` →
`.copilot/otel/copilot-otel.jsonl` in your user profile → `dashboard/data/copilot-otel.jsonl` →
`dashboard/data/sample-copilot-otel.jsonl`. The profile path is resolved with Node's `os.homedir()`:
`%USERPROFILE%\.copilot\otel\copilot-otel.jsonl` on Windows and
`~/.copilot/otel/copilot-otel.jsonl` on macOS/Linux.

## Dashboard features

Local files are streamed and decoded incrementally, avoiding whole-file buffers,
giant JavaScript strings and arrays of raw lines for large (including 1 GB+) JSONL exports. The loading
indicator shows bytes read and line counts; selecting another file cancels the previous read.
All normalized records are still kept in memory for analysis, session filtering and the record explorer.
To keep this bounded, repeated strings, resources and metric attributes are shared between records, and unused
histogram buckets are dropped (a real 1 GB export needs ~650–800 MB of JS heap). Each individual JSONL line must fit in memory.

The dashboard shows KPIs, activity over time, tokens/latency per model, finish reasons and errors, tool usage,
agent turns, agents/subagents/custom agents, skills, MCP servers and tool calls, permission requests, edits by
language and acceptance, edit survival, feedback, a data inventory (every event, metric, attribute and resource
attribute found) and a raw record explorer. Filter by VS Code window (`session.id`) or Copilot CLI session
(`gen_ai.conversation.id`, labeled using telemetry rather than the local CLI session store). CLI sessions containing only
start-up `session.*` spans (such as background processes the GitHub Copilot app launches without user activity) are
hidden from the selector unless **Show empty** is checked; they are still included in **All sessions** totals. Copilot Fusion
sessions are tagged `[Fusion]`; retired HydraFusion model names are tagged as legacy.

### Session details (Copilot Fusion)

Selecting a single session shows a **Session details** section directly below the KPIs, labelled **Copilot Fusion**
for sessions tagged `[Fusion]`. It is built from generic call telemetry, so it appears for any session that recorded
model calls (and for Fusion sessions without them). Parts with no recorded data, such as AI credits, the context chart
or cache/timing columns for VS Code sessions, are hidden. It is hidden for *All sessions* and is cleared when the
selection or file changes.

- **Classification.** For the Copilot CLI/app harness (`service.name=github-copilot`), a session is tagged when it
  contains a `chat auto` span (`gen_ai.request.model=auto`, zero duration, no token usage, no response model). Against
  a labelled validation set this had no false positives, but it does not identify a pattern or tier. Model handoffs,
  model diversity, Auto timing (`model_resolution`), prompt text and sessionless metrics never tag a session. Other
  harnesses such as VS Code (`copilot-chat`) do not emit this marker, so their sessions stay untagged. Retired
  `hydrafusion` / `hydrafusion-max` names are recognized only for historical exports and labelled `(legacy)`.
- **Charts.** Input tokens, output tokens and AI credits (Copilot's billing units) per model. Call counts per model are
  in *LLM calls by model*, grouped by the model that answered.
- **Model routing.** Summary chips plus a context-window chart (main-agent `usage_info` tokens against the token
  limit, compactions marked, served model shown as a band underneath). Tables list main-agent model switches with the
  tokens re-cached after each switch, calls served by a different model than requested (the reason is not exported),
  and per-model use: role (user turn, agent step, sub-agent, compaction), cache hit rate, re-cached and reasoning
  tokens, median duration and time to first token. Dot/dash spellings of one model (`5.5` / `5-5`) are not switches.
- **Chat turn timeline.** Compare when chat turns and model calls started on a shared local-time axis, with duration
  and estimated cost beside each row. Durations use seconds, minutes and seconds, or hours and minutes. Model colors
  and separate lanes show overlapping calls. Select a row to see its recorded result and details.
- **Chat turns.** Numbered in start order, with labelled model call ranges, the reported execution result (such as
  stopped, requested tools, failed, or cancelled), AI credits and estimated USD cost. Expand to see duration, tools,
  and each model call's type, result, tokens and cost. Cost uses $0.01 USD per AI credit, not the amount billed.
  When only call-level credits are available, the cost is based on those calls and marked partial if any are missing.
  Auto placeholders are excluded; prompts and tool arguments are not shown.
- **Limitations.** OTel does not record whether Fusion accepted, rejected, or escalated an answer; a model change
  is not a verdict. The export also lacks the pattern, participant roles, winner and routing scores (the panel shows a
  pattern only if exported). Tools are shown per request,
  not as actions of a particular model. Tools such as
  [rajbos/ai-engineering-fluency](https://github.com/rajbos/ai-engineering-fluency) get patterns (`single`,
  `cascade`, `critique`), phases and the winning model from the CLI's local `session-state/<id>/events.jsonl`
  (`session.fusion_resolved`, `assistant.fusion_phase_completed`, `session.fusion_completed`), not from OTel; this
  dashboard deliberately uses the OTel export only.
  See [docs](docs/otel-data-schema.md#copilot-fusion) for the rules and the telemetry needed for full support.

Agents, skills and MCP data come from Copilot CLI / VS Code agent host spans. MCP server names are SHA-256 hashed
in telemetry; known names and names found in the export are resolved by the parser, with unknown names shown as
short hashes. The static app cannot read local MCP configs, installed extensions, or CLI session metadata.
See [docs](docs/otel-data-schema.md#copilot-cli-and-vs-code-agent-host).

## Sample data

`dashboard/data/sample-copilot-otel.jsonl` is synthetic data (the real export was not available yet). Its shapes match real
file-exporter output, which was captured by running Copilot's exporter code with the same OpenTelemetry SDK versions
(`dashboard/test/fixtures/sdk-file-exporter.jsonl`, see [docs](docs/otel-data-schema.md#how-this-was-verified)). Regenerate the
sample with `npm run generate-sample` (`--seed`, `--out`, `--fixed-spans`). It includes one simulated Copilot CLI session
with agents, skills, (hashed) MCP tool calls and permissions.

## Layout

| Path | Purpose |
|---|---|
| `dashboard/public/otelParser.js` | UMD parser + analyzer (Node and browser / future webview) |
| `dashboard/public/` | Static dashboard page (no inline scripts, CSP-friendly, uses VS Code theme variables when available) |
| `dashboard/scripts/` | Inspector CLI, sample generator and local metadata utilities |
| `dashboard/test/` | `npm test` (node:test) |
| `dashboard/data/` | Sample data; put a local export here as `copilot-otel.jsonl` |
| `docs/` | OTel data schema notes |

## Roadmap

1. ✅ Identify the data and build a local dashboard.
2. Wrap the dashboard in a VS Code webview (reuse `otelParser.js`, `charts.js`), watch the export file live.
3. Status bar summary, per-workspace history, and span support once the exporter serializes spans.
