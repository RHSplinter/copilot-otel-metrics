# Configure OpenTelemetry for GitHub Copilot

Export GitHub Copilot telemetry to a local JSON Lines (`.jsonl`) file that the dashboard can read. No OpenTelemetry collector is required.

Choose one method, depending on how you use Copilot: environment variables for any Copilot harness on the shared Copilot runtime (GitHub Copilot CLI, GitHub Copilot App, and VS Code Agent Host sessions), or VS Code settings for Copilot Chat's Local harness.

## Environment variables (any Copilot harness)

### PowerShell

```powershell
mkdir -Force "$HOME/copilot-otel" # Create the output directory.
$env:COPILOT_OTEL_ENABLED = "true" # Enable OpenTelemetry.
$env:COPILOT_OTEL_EXPORTER_TYPE = "file" # Export to a local file.
$env:COPILOT_OTEL_FILE_EXPORTER_PATH = "$HOME/copilot-otel/copilot-otel.jsonl" # Set the output file.
```

### Bash

```bash
mkdir -p "$HOME/copilot-otel" # Create the output directory.
export COPILOT_OTEL_ENABLED=true # Enable OpenTelemetry.
export COPILOT_OTEL_EXPORTER_TYPE=file # Export to a local file.
export COPILOT_OTEL_FILE_EXPORTER_PATH="$HOME/copilot-otel/copilot-otel.jsonl" # Set the output file.
```

These commands apply to the current shell and anything started from it, such as `copilot` or `code`. For apps launched another way, set the variables in your user environment and restart the app. Prompt and response content isn't captured by default. See the [GitHub OpenTelemetry reference](https://docs.github.com/en/copilot/reference/enterprise-administrators/opentelemetry-reference) for all options.

OTel has no session title, so the dashboard labels sessions with the repo and branch when available.

Optionally, tag a client explicitly with `OTEL_RESOURCE_ATTRIBUTES` (for example `$env:OTEL_RESOURCE_ATTRIBUTES = "service.namespace=terminal"`). The dashboard shows a custom `service.namespace` as the session's client; without it, the client is detected automatically (see [client detection](otel-data-schema.md#client-detection)).

## VS Code settings (Copilot Chat Local harness)

Run **Preferences: Open User Settings (JSON)** from the Command Palette and add these entries:

```json
{
  "github.copilot.chat.otel.enabled": true,
  "github.copilot.chat.otel.exporterType": "file",
  "github.copilot.chat.otel.outfile": "/absolute/path/copilot-otel.jsonl"
}
```

Replace the example path with an absolute path in an existing directory, such as `/home/alex/copilot-otel/copilot-otel.jsonl` on Linux or `C:\\Users\\Alex\\copilot-otel\\copilot-otel.jsonl` on Windows (double backslashes in JSON). Reload the VS Code window after saving. For Agent Host sessions, see the [VS Code monitoring guide](https://code.visualstudio.com/docs/agents/guides/monitoring-agents#_enable-otel-monitoring), which describes the separate Agent Host configuration.

## Open the export in the dashboard

1. Send a prompt in a new Copilot session and wait for the response. If the file hasn't appeared yet, give the exporter time to write. For the CLI, exit the session to let it flush.
2. Drag `copilot-otel.jsonl` onto the dashboard or choose **Open telemetry export…**. The shell commands write to `%USERPROFILE%\copilot-otel\copilot-otel.jsonl` on Windows and `~/copilot-otel/copilot-otel.jsonl` on macOS and Linux. If you configured another path, select that file instead.

Keep the export out of hidden dot-folders directly under your home folder, such as `~/.copilot`. Chrome and Edge block File System Access API reads from these folders and everything below them, including when the dashboard reopens a remembered file. The picker shows "can't open files in this folder because it contains system files". Earlier versions of this guide used `~/.copilot/otel`; change `COPILOT_OTEL_FILE_EXPORTER_PATH` or the VS Code setting to the path above, restart Copilot, and move any existing export there. Dot-folders inside a normal folder, such as `~/copilot-otel/.archive`, are still allowed.

The dashboard processes the file locally and doesn't need prompt or response content. Exports can contain sensitive metadata. Don't commit or share the raw file. See [the data schema](otel-data-schema.md) for what the dashboard reads.

## Compact an export for metric totals

Copilot periodically exports cumulative metrics even when their values haven't changed. The dashboard folds these repeated points while loading, so compaction isn't needed to view the export. To create a smaller copy to store or share, run the Python script from the repository root:

```powershell
python .\scripts\compact_otel_metrics.py "$HOME\copilot-otel\copilot-otel.jsonl" "$HOME\copilot-otel\copilot-otel-compacted.jsonl"
```

The script needs Python 3 and no third-party packages. It keeps the first and latest cumulative point per series and reset epoch for Copilot runtime and VS Code SDK file exports, so the dashboard shows the same totals. It keeps raw and resolved SDK resources separate, and leaves points with nested attribute values, delta metrics, gauges, unsupported formats such as OTLP/JSON, spans, and logs untouched. The source is not edited, the destination must not exist, and its filesystem must support hard links for safe publication.

An actively written file is read up to its starting size. New appends are excluded, an incomplete final line is skipped with a warning, and invalid JSON on a complete line prevents output. Open the new JSONL file normally in the dashboard. Keep the raw export for timelines and activity dates: dropping earlier metric points can change observation counts, time ranges, and first-activity dates. The compacted file still contains sensitive telemetry, including any captured content.
