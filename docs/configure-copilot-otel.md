# Configure OpenTelemetry for GitHub Copilot

Export GitHub Copilot telemetry to a local JSON Lines (`.jsonl`) file that the dashboard can read. No OpenTelemetry collector is required.

Choose one method, depending on how you use Copilot: environment variables for any Copilot harness on the shared Copilot runtime (Copilot CLI, the GitHub Copilot app, and VS Code Agent Host sessions), or VS Code settings for Copilot Chat's Local harness.

## Environment variables (any Copilot harness)

### PowerShell

```powershell
mkdir -Force "$HOME/.copilot/otel" # Create the output directory.
$env:COPILOT_OTEL_ENABLED = "true" # Enable OpenTelemetry.
$env:COPILOT_OTEL_EXPORTER_TYPE = "file" # Export to a local file.
$env:COPILOT_OTEL_FILE_EXPORTER_PATH = "$HOME/.copilot/otel/copilot-otel.jsonl" # Set the output file.
```

### Bash

```bash
mkdir -p "$HOME/.copilot/otel" # Create the output directory.
export COPILOT_OTEL_ENABLED=true # Enable OpenTelemetry.
export COPILOT_OTEL_EXPORTER_TYPE=file # Export to a local file.
export COPILOT_OTEL_FILE_EXPORTER_PATH="$HOME/.copilot/otel/copilot-otel.jsonl" # Set the output file.
```

These commands apply to the current shell and anything started from it, such as `copilot` or `code`. For apps launched another way, set the variables in your user environment and restart the app. Prompt and response content isn't captured by default. See the [GitHub OpenTelemetry reference](https://docs.github.com/en/copilot/reference/enterprise-administrators/opentelemetry-reference) for all options.

OTel has no session title, so the dashboard labels sessions with the repo and branch when available. To label sessions by their title or first prompt instead, also set `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT=SPAN_ONLY` (or `github.copilot.chat.otel.captureContent: true` in VS Code). This also exports prompts, responses, and code; see the privacy note below.

## VS Code settings (Copilot Chat Local harness)

Run **Preferences: Open User Settings (JSON)** from the Command Palette and add these entries:

```json
{
  "github.copilot.chat.otel.enabled": true,
  "github.copilot.chat.otel.exporterType": "file",
  "github.copilot.chat.otel.outfile": "/absolute/path/copilot-otel.jsonl",
  "github.copilot.chat.otel.captureContent": false
}
```

Replace the example path with an absolute path in an existing directory, such as `/home/alex/.copilot/otel/copilot-otel.jsonl` on Linux or `C:\\Users\\Alex\\.copilot\\otel\\copilot-otel.jsonl` on Windows (double backslashes in JSON). Reload the VS Code window after saving. For Agent Host sessions, see the [VS Code monitoring guide](https://code.visualstudio.com/docs/agents/guides/monitoring-agents#_enable-otel-monitoring), which describes the separate Agent Host configuration.

## Open the export in the dashboard

1. Send a prompt in a new Copilot session and wait for the response. If the file hasn't appeared yet, give the exporter time to write. For the CLI, exit the session to let it flush.
2. Drag `copilot-otel.jsonl` onto the dashboard or choose **Open JSONL…**. The shell commands write to `%USERPROFILE%\.copilot\otel\copilot-otel.jsonl` on Windows and `~/.copilot/otel/copilot-otel.jsonl` on macOS and Linux. If you configured another path, select that file instead. You may need to show hidden folders in the file picker.

The dashboard processes the file locally. Keep content capture disabled unless you need it: exports can contain sensitive metadata, and enabling content capture can also include prompts, responses, and code. Don't commit or share the raw file. See [the data schema](otel-data-schema.md) for what the dashboard reads.
