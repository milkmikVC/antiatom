---
name: code-map
description: >-
  Generate and query a deterministic TypeScript/Monorepo code map under `.agents/code-map/`
  (reusable UI component & variant index, hooks/utilities index, module topology, and upstream
  blast-radius lookup with lazy auto-refresh). Use before creating new components or utilities,
  before editing shared/high-fan-in files, or when refreshing the map after structural changes.
---

# Code Map & Blast-Radius Lookup (`code-map`)

Deterministic, zero-dependency static analysis for single-package TS/JS repos and monorepos (`apps/*`, `packages/*`, `libs/*`, `services/*`). Uses each workspace's local `typescript` compiler API when present (graceful regex fallback otherwise).

## 1. Generate or Refresh `.agents/code-map/`

```bash
node "<this-skill-dir>/scripts/scan_map.mjs" "<repo-root>"
```

Writes to `<repo-root>/.agents/code-map/` (override with `--out <dir>`):
- `SUMMARY.md`: Workspace stats, top high-fan-in hubs, circular module pairs, and `.gitignore` status.
- `COMPONENTS.md`: Concise index of shared/reusable UI components with `variant` / `cva` / `tv` / `slot` props, custom hooks, high-fan-in utilities, and domain component directory counts.
- `graph.json`: Full file-level import graph, `importedBy` reverse edges, and Git freshness fingerprint.

> Ensure `.agents/code-map/` is in the repo's `.gitignore` (do **not** ignore `.agents/skills/` if the repo commits skills).

## 2. Check Blast Radius Before Editing Shared Code

```bash
node "<this-skill-dir>/scripts/blast.mjs" "<repo-root>" "<relative-path-or-substring>" --depth=2
```

- Automatically checks whether `graph.json` is missing or stale (comparing `git HEAD` and working-tree status) and refreshes it in ~1–2s before answering.
- Pass `--no-refresh` to skip freshness checks, or `--json` for machine-readable output.
- Returns direct upstream callers (depth 1), transitive callers (depth 2..N), direct downstream dependencies, and related test files.
