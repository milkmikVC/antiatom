---
name: repo-audit
description: >-
  One-time or periodic repository diagnosis and hardening skill for TS/JS repos and monorepos.
  Deterministically audits duplicate component families, sibling directory splits, UI adapter
  bypasses (dual tracks), circular module dependencies, documentation drift/broken links, and
  missing lint/AST guardrails—then helps land ratchet guardrails, `.agents/code-map/`, and a
  thin project AGENTS.md. Do not use for ordinary feature work.
---

# Repository Audit & Hardening (`repo-audit`)

Combines deterministic code-level entropy detection with pragmatic documentation and guardrail governance. Run once when onboarding onto an existing repo, or periodically when entropy accumulates.

## Workflow

### Step 1: Run Deterministic Read-Only Audit

```bash
node "<this-skill-dir>/scripts/audit_repo.mjs" "<repo-root>"
```

*(Pass `--out /tmp/audit-map` if you want a completely zero-write dry run before adding `.agents/code-map/` to `.gitignore`.)*

The script refreshes the code map and inspects five areas:
1. **Architecture & Blast Hotspots**: Workspace layout, file counts, top Fan-In hubs, circular module edges.
2. **Duplication & Split Directories**: Repeated UI component families outside core `ui/` (`*Empty*`, `*Error*`, `*Modal*`, `*Dialog*`, `*Drawer*`, `*Sheet*`, `*Skeleton*`, `*Confirm*`, etc.) and overlapping/singular-plural sibling directories.
3. **UI Dual-Track / Adapter Bypass**: When both a public `ui/` adapter layer and an internal primitive layer (e.g. `soft-ui/`, `primitives/`) exist, separates **true bypassed wrappers** (business code importing an internal primitive that `ui/` already wraps) from **legitimate unique primitives**.
4. **Docs & Entrypoint Health**: `AGENTS.md` size/presence, `docs/README.md` structure, and **broken local file links** in `AGENTS.md` and `docs/README.md`.
5. **Hard Guardrails Inventory**: ESLint/Biome configs, `no-restricted-imports` usage, existing custom AST/lint check scripts, and `.gitignore` coverage for `.agents/code-map/`.

### Step 2: Verify Top Findings & Present a 1-Page Diagnosis

Spot-check the highest-signal findings directly in source files to eliminate false positives, then present a concise report:
- **Already strong**: Existing guardrails and docs to preserve.
- **Top 3–5 real problems**: Concrete counts and file paths.
- **Recommended hardening actions** (ordered by leverage):
  1. **Ratchet hard guardrails**: Add ESLint `no-restricted-imports` or a small AST check script with a shrinking legacy allowlist, wired into `lint` (stop new dual tracks without risky big-bang rewrites).
  2. **Code map setup**: Add `.agents/code-map/` to `.gitignore` and generate the local map.
  3. **Thin project `AGENTS.md`**: Keep only project-specific rules and doc pointers (no generic boilerplate already covered by personal rules).
  4. **Docs hygiene**: Fix broken links and mark obsolete docs as `Current` / `Draft` / `Archived` (never delete docs until useful facts have a clear new home or the user confirms).

### Step 3: Confirm Scope, Land Approved Changes, Verify

Confirm with the user which hardening items to apply before editing repository files. Execute only approved changes, run the repo's `lint` and `typecheck` to confirm green status, and summarize what is now enforced.
