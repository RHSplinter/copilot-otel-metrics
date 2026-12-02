---
applyTo: ".github/workflows/**"
---

# Workflow Development Guidelines

## Permissions

- Always use the least-privilege principle when defining permissions.
- Add top-level, always use required read-only permissions.
- If additional permissions are required (e.g.: write, or access to pages) do this at the jobs where required.

## Actions Version Pinning

When using Actions, always use the full commit hash to pin a specific version and add a comment with the corresponding version number.  
E.g.: `- uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 #v7.0.1`

Always check the recent releases to get the latest version of the action.
