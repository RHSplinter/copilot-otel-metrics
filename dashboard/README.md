# GitHub Copilot OpenTelemetry Dashboard

The dashboard analyzes GitHub Copilot OpenTelemetry (OTel) file exports in your browser. It summarizes activity, model usage,
tokens and latency, tool and agent activity, edits, and the events, metrics, spans, and attributes present in the
export. It is a static app: there is no installation, build, server, or telemetry upload required.

## Open an export

Open [`public/index.html`](public/index.html) in a browser, or use the [deployed GitHub Pages dashboard](https://rhsplinter.github.io/copilot-otel-metrics). Drop a `.jsonl` export onto the page or choose **Open telemetry export…**.
Use a `.jsonl` file with one complete JSON object per line, not a `.json` document. If some lines contain invalid JSON or malformed OTel records, the dashboard reports how many it skipped and analyzes the remaining records.
Multiline JSON documents renamed to `.jsonl` and unsupported non-telemetry files return the dashboard to its start page with an error explaining why the file was rejected, rather than empty charts. Previously loaded data and the remembered file are cleared.
To create an export, follow the [Copilot OTel setup guide](../docs/configure-copilot-otel.md). 
The setup guide's example file path is `~/copilot-otel/copilot-otel.jsonl` on macOS/Linux and
`%USERPROFILE%\copilot-otel\copilot-otel.jsonl` on Windows. For VS Code settings or a custom path, select the location
you configured.

The dashboard processes the selected file locally. In browsers that support file handles, it can remember the selected file
and reload it later; otherwise, select or drop the file again when you want to refresh the data. **Reload** reads the latest
contents from the selected file. The dashboard does not watch the file continuously.

If Chrome or Edge says it cannot open the file because the folder contains system files, the export is probably in a hidden
dot-folder directly under your home folder, such as `~/.copilot/otel`. These browsers block such folders. Point the exporter at
a regular folder as described in the [setup guide](../docs/configure-copilot-otel.md#open-the-export-in-the-dashboard).
If a load stalls, choose **Cancel load** to return to the dashboard or select a different export.

### Large exports

The dashboard streams and decodes JSONL incrementally instead of buffering the entire raw file. Repeated cumulative
metric points are folded while reading: each run of matching points in a series keeps only its latest point, plus its
observation count and earliest time. A change in instrument metadata starts a new run, preserving distinct readings
without changing totals, counts or session dates. Other normalized records remain in memory for analysis;
a 1.5 GB export dominated by metric snapshots needs roughly 300 MB of JavaScript heap. Each individual JSONL line must
fit in memory.

## Read the dashboard

- Open **Record explorer** to filter raw telemetry by name or attribute value. Its records are rendered on demand;
  open the panel before using Browser Find to search their JSON. Folded cumulative metrics show the latest value
  for each run of matching points.
- Every date preset matches sessions with recorded Copilot log or span activity in the selected period, even if they started
  earlier. Ranges use local calendar days and include today; **Current month** is the default.
  Startup/lifecycle spans and metric snapshots alone do not qualify. Choose **All time** to remove the date filter.
  The dashboard keeps each matching session's full exported telemetry, including earlier chat turn records when present;
  the dates next to the file name still describe the whole export.
- **All sessions** combines the sessions in the selected period. Use the session dropdown to narrow the dashboard to one VS Code
  window or Copilot conversation.
- **Unassigned telemetry (across sessions)** is a separate selector option for records without a session identifier, not
  an additional session. Its coverage can span the whole export; these records are included only with **All time**.
- The session dropdown shows the first qualifying activity in the selected date range. **All time** shows first activity
  without a date range. Session dates exclude provisioning/startup spans. **First seen** retains the earliest
  telemetry timestamp, which can precede the first turn. **Activity span** is elapsed time, not continuous working time.
- **Sessions by client** counts each non-empty session once per client, at its first recorded activity there within the
  selected period (**All time** uses its first recorded use). The **Sessions** counter counts it only once, even if it
  spans multiple clients. With **All sessions** selected, **Today** gives both charts the same local hourly buckets and
  **Last 7 days** gives both charts the same seven local calendar days. Activity
  outside those chart windows still counts in the matching sessions' totals. For other periods, **Sessions by client**
  uses local calendar days, switching to weekly bars for ranges longer than 60 days, while **Activity over time** uses
  UTC boundaries. Both headings show the time covered by each bar, and both charts group weeks Monday through Sunday.
- The KPIs and charts summarize recorded activity: activity over time, tokens and calls by model, latency, finish reasons,
  errors, tools, agents, skills, MCP servers, permissions, prompt sources and agent modes, skill triggers, session
  aborts, and edits. These reflect what the selected harness
  exported, not necessarily every action in a Copilot session.
- VS Code uses Next Edit Suggestions models (`copilot-nes-*`, e.g. `copilot-nes-pandia-25`) to generate inline code
  suggestions. They are shown in a separate **Next Edit Suggestions models** card instead of the per-model charts.
  When usage records provide no call count for an NES model, call totals use duration metric counts. These counts do
  not contribute to tokens per call or to the activity timeline, which requires individual call timestamps.
- **Tokens by model** omits the routing names `auto`, `hydrafusion`, and `hydrafusion-max`. A concrete response model
  still appears when reported, and the token totals are unchanged.
- A missing chart or value usually means that the export did not include that telemetry; it does not by itself mean the
  activity never occurred. VS Code Copilot Chat and the Copilot CLI/VS Code Agent Host emit different data formats and
  details. See the [data schema](../docs/otel-data-schema.md) for what is available and how records are interpreted.
- Startup-only sessions are omitted from the selector, the **Sessions** counter, and **Sessions by client**. Their
  telemetry is still included in the **All sessions** analysis.
- **Session details** shows the selected session ID, recorded tokens and credits by model, main-agent context,
  model usage and timing, and a timeline with expandable chat turns. Sections depend on the OTel fields present;
  the card works for sessions with or without a Fusion tag.
  The context and chat-turn charts compress idle gaps of at least one hour behind a `//` marker. Only gaps that
  continue into a later local date get time labels on their edges. Every active period uses the same time scale, so
  bar lengths are comparable across breaks, and the model band shows only recorded call intervals. Time labels share
  one row: the session start and end, plus both edges of breaks into a later date, show the local date and time
  (`hh:mm`); an end time on the same date as its period's start shows only `hh:mm`. Same-day breaks show only the
  `//` marker, a label that would overlap another is omitted, and every break is listed below the chart with its
  duration in days, hours, and minutes. For sessions spanning multiple local dates, both charts and the model activity tables
  include dates with their local times.
- The **Copilot Fusion** badge in **Session details** and `[Fusion]` dropdown tag are heuristics indicating
  that the export contains the CLI/app Fusion signature or a retired `hydrafusion` or `hydrafusion-max` model name.
  They do not identify routing decisions or which model's answer was accepted.
- Select a specific session and choose **Download session** in **Session details** to save its OTel events, spans and metric points as JSONL.
  The download uses the already-loaded snapshot, so changes to the source file do not affect it, and can be reopened in
  the dashboard. It contains SDK-style records with the fields retained by the dashboard, not original exporter envelopes,
  histogram buckets, exemplars or earlier snapshots of cumulative metrics. Unassigned telemetry, including CLI metrics aggregated across sessions, is excluded
  because it cannot be attributed to that session.
- AI credits are Copilot's usage units. Any USD cost shown is an estimate based on `$0.01` per credit, not the amount
  billed. Don't add parent and subagent usage together: parent totals may already include subagent usage. **Turns** sums model
  round-trips reported on invocation spans (`github.copilot.turn_count`); a dash means there is no nonzero reported
  total, not necessarily that the agent made no model calls. Edit-survival data is only shown when recorded.
- **Edit decisions** shows one bar per edit source. It uses OTel counters where available, and OTel edit event counts
  otherwise, without adding the two together.
- **Edit survival over time** is VS Code-only and shows one compact chart per edit tool (for example `apply_patch`
  or `replace_string`), side by side when space allows. Each source shows the range of
  survival samples per delay; few samples make a point unreliable. Survival measures how much of an edit's text was
  kept, not whether it was correct.
- **Data inventory** lists the telemetry in the current selection. **Record explorer** lets you filter and inspect individual
  records. Both debug sections are collapsed by default; expand their headings to view them. MCP names may appear as
  short hashes when the export does not contain enough information to resolve them.

Exports can contain sensitive metadata; the dashboard does not need prompt or response content. Do not commit or share raw export files. 
Only the selected file handle is stored by supported browsers; the telemetry itself stays in the browser.

## Copilot Wrapped

Select **Explore Copilot Wrapped** in the card above **Data inventory**, or open `index.html#wrapped`, for a swipeable,
music-tour themed summary of the full export, regardless of the dashboard filters. Each slide is one moment of "The Copilot World Tour":

| Slide | Shows |
|---|---|
| Tour poster | Shows (model calls), tour days (active days) and bandmates (models) |
| Tour days | Active days, longest run of nights in a row, a tour calendar and the sold-out night (busiest day) |
| Showtime | Activity by hour, prime-time slot and gig night (busiest weekday) |
| The lineup | Models as a band lineup, headliner first, with songs (calls) and setlist share |
| Turn it up to 11 | Songs (model calls), riffs (tool calls), tokens heard and sung back |
| The instruments | Most-used tools and the clean-note (success) rate |
| In the studio | Lines laid down, lines cut and the final mix (net lines) |
| Playing style | Requests from the crowd (prompts) and modes: backing track, rehearsal, jam session |
| The crew | Skills as signature licks and subagents as session musicians |
| Venues | Up to five repositories, ranked by session count, and clients as stages |
| Encore | Your band act and genre, with the evidence behind it |

Slides without data are skipped. Swipe, tap the left or right edge, use the arrow, Home and End keys, the progress pips
or the previous and next buttons to move through the deck. Stage lights, reveals and counters replay whenever you
revisit a slide or select **Play it again** on the Encore slide. With reduced motion enabled, slides show their final
values immediately and switch without animation. Wrapped reuses the loaded file without reading it again;
select **Dashboard** to return. `/wrapped/` redirects to Wrapped.

- The summary always covers the whole export, regardless of the selected session. Activity counts model and tool calls
  with timestamps, including the lineup and tool rankings. Aggregate token totals can still appear, but metrics-only
  exports show no Wrapped. Times use the browser's local time zone. Models starting with `copilot-nes-` are left out
  of the lineup.
- **Download tour poster** creates a PNG in the browser for sharing. It never includes repository names.

## Development

The dashboard has no npm dependencies. From this directory, run `npm test` with Node.js 18 or later to run its tests.
