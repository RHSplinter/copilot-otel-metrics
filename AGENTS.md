# GitHub Copilot OTel Metrics

Top-level guidance for AI agents in this repository.

## Repository Structure

Run \`la -a\` for the live top level

```markdown
/
├── AGENTS.md		← This file / Agents entry point
├── dashboard/		← Static web-app used to analyze GitHub Copilot OTel data
├── docs/			← Shared documentation (docs/README.md is the index)
└── .github/		← instructions/, workflows/, copilot-instructions.md
```

## Testing

From `dashboard/`:
- `npm test` runs all test cases for the dashboard.

## Development Guidelines

Make minimal focused changes: only touch files the task needs and don't refactor or reorganize unless essential

### Keep This File's Structure Diagram and Title in Sync

Adding or removing a top-level directory, or renaming the product, updates this file's structure diagram and H1 title in the same PR.

### Pre-PR Self-Review Checklist

- **Close the whole class, not just the cited instance.** When review flags one case (one race, one edge case, one unguarded call site), enumerate every case of that kind and fix them all in the same pass.
- **Batch a full round into one push.** Address every open review comment, then push once, not one commit per comment.
