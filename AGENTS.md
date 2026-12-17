# GitHub Copilot OTel Metrics

Top-level guidance for AI agents in this repository.

This repository explores GitHub Copilot telemetry emitted through OpenTelemetry (OTel), including metrics, events, and
spans. Dashboard features and findings must be based on OTel exports; local session files are for comparison only and
must not drive implementations.

## Repository Structure

Review the top-level entries when updating this diagram.

```markdown
/
├── AGENTS.md		← This file / Agents entry point
├── dashboard/		← Static web-app used to analyze GitHub Copilot OTel data
├── docs/			← Shared documentation (docs/README.md is the index)
├── scripts/		← Helper scripts
└── .github/		← instructions/, workflows/, copilot-instructions.md
```

## Testing

From `dashboard/`:
- `npm test` runs all test cases for the dashboard.

From the repository root, `python -m unittest discover -s scripts` runs the Python tool tests.

## Development Guidelines

Make minimal focused changes: only touch files the task needs and don't refactor or reorganize unless essential

### Keep This File's Structure Diagram and Title in Sync

Adding or removing a top-level directory, or renaming the product, updates this file's structure diagram and H1 title in the same PR.

### Pre-PR Self-Review Checklist

- **Close the whole class, not just the cited instance.** When review flags one case (one race, one edge case, one unguarded call site), enumerate every case of that kind and fix them all in the same pass.
- **Batch a full round into one push.** Address every open review comment, then push once, not one commit per comment.

### Documentation

Document useful findings about Copilot OTel in `docs/`. Record known limitations and differences between OTel exports
and local Copilot session data in [session-vs-otel-data.md](./docs/session-vs-otel-data.md).
