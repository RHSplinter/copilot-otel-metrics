# copilot-otel-metrics

Explore and visualize the OpenTelemetry data that GitHub Copilot Chat emits in VS Code. This is step one toward a
VS Code extension. The `dashboard/` directory holds a dependency-free parser plus a standalone local dashboard.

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

## 2. Run the dashboard

Requires Node.js 18+. No `npm install` needed. Run these from the `dashboard/` directory.

```sh
cd dashboard
npm start                       # http://127.0.0.1:4747
node scripts/serve.js --port 5000 path/to/file.jsonl
npm run inspect                 # text summary in the terminal (add --json for raw output)
```

The data file is resolved in this order: CLI argument → `COPILOT_OTEL_FILE` →
`.copilot/otel/copilot-otel.jsonl` in your user profile → `dashboard/data/copilot-otel.jsonl` →
`dashboard/data/sample-copilot-otel.jsonl`. The profile path is resolved with Node's `os.homedir()`:
`%USERPROFILE%\.copilot\otel\copilot-otel.jsonl` on Windows and
`~/.copilot/otel/copilot-otel.jsonl` on macOS/Linux.

The dashboard loads the selected file once on opening, without polling or watching it.
**Reload** reads that same file again to show its current contents. You can also drag & drop any `.jsonl`
onto the page or use **Open JSONL…** to switch sources. Browsers supporting file-system handles can
reload these local files directly; other browsers ask you to select the file again on Reload.
Read failures are displayed on the page; an already-loaded dashboard is preserved.

Server responses and local files are streamed and decoded incrementally, avoiding whole-file buffers,
giant JavaScript strings and arrays of raw lines for large (including 1 GB+) JSONL exports. The loading
indicator shows bytes read and line counts; selecting another file cancels the previous read.
All normalized records are still kept in memory for analysis, session filtering and the record explorer.
To keep this bounded, repeated strings, resources and metric attributes are shared between records, and unused
histogram buckets are dropped (a real 1 GB export needs ~650–800 MB of JS heap). Each individual JSONL line must fit in memory.

The dashboard shows KPIs, activity over time, tokens/latency per model, finish reasons and errors, tool usage,
agent turns, agents/subagents/custom agents, skills, MCP servers and tool calls, permission requests, edits by
language and acceptance, edit survival, feedback, a data inventory (every event, metric, attribute and resource
attribute found) and a raw record explorer. Filter by VS Code window (`session.id`) or Copilot CLI session (`gen_ai.conversation.id`, titled from the local
CLI session store); sessions that used HydraFusion or HydraFusion Max are tagged.

Agents, skills and MCP data come from Copilot CLI / VS Code agent host spans. MCP server names are SHA-256 hashed
in telemetry; the server resolves them by reading MCP server *names only* (never commands, URLs or env values) from
your local Copilot CLI and VS Code MCP configs and installed VS Code extensions (`GET /api/names`). See [docs](docs/otel-data-schema.md#copilot-cli-and-vs-code-agent-host).

## Sample data

`dashboard/data/sample-copilot-otel.jsonl` is synthetic data (the real export was not available yet). Its shapes match real
file-exporter output, which was captured by running Copilot's exporter code with the same OpenTelemetry SDK versions
(`dashboard/test/fixtures/sdk-file-exporter.jsonl`, see [docs](docs/otel-data-schema.md#how-this-was-verified)). Regenerate the
sample with `npm run generate-sample` (`--seed`, `--out`, `--fixed-spans`). It includes one simulated Copilot CLI session
with agents, skills, (hashed) MCP tool calls and permissions.

## Layout

| Path | Purpose |
|---|---|
| `dashboard/src/parser/otelParser.js` | UMD parser + analyzer (Node and browser / future webview) |
| `dashboard/public/` | Static dashboard page (no inline scripts, CSP-friendly, uses VS Code theme variables when available) |
| `dashboard/scripts/` | Local server, inspector CLI and sample generator |
| `dashboard/test/` | `npm test` (node:test) |
| `dashboard/data/` | Sample data; put a local export here as `copilot-otel.jsonl` |
| `docs/` | OTel data schema notes |

## Roadmap

1. ✅ Identify the data and build a local dashboard.
2. Wrap the dashboard in a VS Code webview (reuse `otelParser.js`, `charts.js`), watch the export file live.
3. Status bar summary, per-workspace history, and span support once the exporter serializes spans.
