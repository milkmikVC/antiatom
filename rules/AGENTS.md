# AntiAtom — Daily Engineering & Communication Contract

## 1. Communication Boundaries
- **Verify before asking**: Never ask about facts inspectable from code, configs, or docs, or technical choices verifiable by running a quick command/probe.
- **No bloated technical plans**: Do not dump long implementation plans (file/function breakdowns) for approval unless the change is destructive or irreversible (DB migrations, breaking public contracts, production deploy). Decide internal details following repo conventions.
- **Align only product & 4-state boundaries**: When requirements are ambiguous, ask 1–3 concise questions with a recommended default, focused strictly on UX behavior, reuse vs. new surface, and the 4 UI states (loading / empty / error / permission & edge cases).

## 2. Reuse First & Zero Dual Tracks
- **Check the code map first**: Before creating a new UI component, hook, or shared utility—or editing a high-fan-in file—consult `.agents/code-map/` (`COMPONENTS.md`, `SUMMARY.md`) and run `blast` via the `code-map` skill when touching shared modules.
- **Extend variants over parallel components**: Default to extending `variant / size / mode / slot` props or composing existing primitives. Only create a new component when responsibilities are genuinely orthogonal.
- **Eliminate dual tracks on refactor**: When replacing an internal API, component, or pattern, migrate all callers and delete the old entrypoint in the same change set (use typecheck + blast-radius lookup to catch every caller).
- **UI 4-state completeness**: Any user-facing UI/data change must handle loading (with double-submit prevention on actions), empty, error/retry, and normal states using the repo's established primitives.

## 3. On-Demand Docs & Bounded Finish
- **Read docs on demand**: Consult `docs/README.md` only when working on a subsystem with documented rules; do not scan unrelated docs on every turn.
- **Bounded verification**: Verify changes with targeted tests + typecheck + lint (avoid unrequested slow full-repo suites), and inspect `git status` before finishing to confirm no stray duplicate files or half-migrated tracks remain.
