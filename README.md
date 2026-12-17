# GitHub Copilot OpenTelemetry Metrics

This repository provides a dependency-free parser and static browser dashboard for exploring OpenTelemetry (OTel) JSONL
exports from GitHub Copilot. It supports VS Code Copilot Chat and Copilot runtime clients, including GitHub Copilot CLI,
GitHub Copilot App, and VS Code Agent Host. The dashboard analyzes the telemetry in the selected export; the data
available varies by client and what it records.

## Use the dashboard

1. **Enable OTel file export.** Follow the [setup guide](docs/configure-copilot-otel.md) for your Copilot client. No
   collector is required.
2. **Open the dashboard.** Visit the [hosted dashboard](https://rhsplinter.github.io/copilot-otel-metrics), or open
   [`dashboard/public/index.html`](dashboard/public/index.html) in a browser. Choose **Open telemetry export…** or drag the export
   onto the page. The setup guide's example export path is `%USERPROFILE%\.copilot\otel\copilot-otel.jsonl` on Windows
   and `~/.copilot/otel/copilot-otel.jsonl` on macOS and Linux; select the path you configured if it differs.
3. **Explore the recorded activity.** Review usage, model, tool, agent, edit, and other telemetry in the dashboard.
   Missing values can mean the client did not export that telemetry, and some metrics cannot be attributed to an
   individual session. See the [OTel data schema](docs/otel-data-schema.md) and
   [session data comparison](docs/session-vs-otel-data.md) for details.

## Privacy

The dashboard processes the selected export locally in your browser and does not upload or persist the telemetry.
Supported browsers may remember the selected file handle, but the file contents are not saved by the dashboard.
Exports can contain sensitive metadata; do not commit or share raw export files.

## Documentation

- [Configure Copilot OTel export](docs/configure-copilot-otel.md)
- [OTel data schema and limitations](docs/otel-data-schema.md)
- [Session data vs. OTel data](docs/session-vs-otel-data.md)
- [Dashboard details and development](dashboard/README.md)
