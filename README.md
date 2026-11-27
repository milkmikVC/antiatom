# antiatom

A lightweight, single-agent TypeScript engineering plugin for **Google Antigravity** (with portable `skills/` and `rules/AGENTS.md` reusable in Claude Code and Codex).

Designed around a clean two-part split:

1. **One-time / periodic diagnosis & hardening (`skills/repo-audit`)**
   - Deterministically scans TS/JS single repos and monorepos (`apps/*`, `packages/*`) for:
     - Repeated UI component families (`*Empty*`, `*Error*`, `*Modal*`, `*Dialog*`, `*Skeleton*`, etc.)
     - Overlapping / singular-plural sibling directories
     - UI adapter layer bypasses (distinguishing real bypassed wrappers from legitimate unique primitives)
     - Circular module dependencies & top blast-radius hubs
     - Documentation entrypoints, broken local links, and existing lint/AST guardrails
   - Guides pragmatic hardening: gitignored `.agents/code-map/`, ratchet lint/AST guardrails (allowlist-only-shrinks), and a thin project-specific `AGENTS.md`.

2. **Ongoing lightweight runtime (`rules/AGENTS.md` + `hooks.json` + `skills/code-map`)**
   - `rules/AGENTS.md`: ~16 lines of always-on communication, reuse, anti-dual-track, and on-demand docs rules.
   - `hooks.json` (`SessionStart`): <20ms workspace detector injecting `.agents/code-map/` and `docs/README.md` pointers with zero tool-turn overhead.
   - `skills/code-map`: Deterministic TS AST scanner (`scan_map.mjs`) + instant upstream blast-radius CLI (`blast.mjs`) with lazy auto-refresh when Git HEAD or working tree changes.

## Install into Google Antigravity

```bash
git clone https://github.com/milkmikVC/antiatom.git ~/projects/antiatom
ln -s ~/projects/antiatom ~/.gemini/config/plugins/antiatom
```

## Reuse in Claude Code / Codex

- Symlink `skills/repo-audit` and `skills/code-map` into your skills directory (or install via `npx skills add milkmikVC/antiatom`).
- Include `rules/AGENTS.md` in your global agent instructions.

## License

[MIT](./LICENSE)
