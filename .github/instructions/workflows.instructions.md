---
applyTo: ".github/workflows/**"
---

# Workflow Development Guidelines

Use the following rules when working on GitHub Actions workflows.  

- Use consistent, descriptive names for workflow files (e.g.: `deploy-to-pages.yml`).
- Give steps a consistent clear, descriptive, but concise name (e.g.: `- name: Setup Node`).

## Permissions

- Always use the least-privilege principle when defining permissions.
- Add top-level, always use required read-only permissions.
- If additional permissions are required (e.g.: write, or access to pages) do this at the jobs where required.
- Write useful information and results to the step summary.

## Actions Version Pinning

When using Actions, always use the full commit hash to pin a specific version and add a comment with the corresponding version number.  E.g.:
```yaml
- name: Checkout
  uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
```

Always check the recent releases to get the latest version of the action.
