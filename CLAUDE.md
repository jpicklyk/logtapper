# CLAUDE.md

## Architecture

Tauri 2.x desktop app, developed on both Windows and Linux. All IPC goes through typed
`invoke()` calls and Tauri events — the frontend has no direct filesystem or network access.
See `design_docs/log-viewer-architecture.md` for the full design spec.

- `src-solid/` — the shipped frontend (Solid).
- `src-shared/` — framework-free modules shared with the backend's generated bindings. Nothing
  there may import a UI framework, and `src-solid/` reaches it only through the aliases in
  `solid.aliases.ts`; `eslint.config.js` enforces both directions.
- `src-tauri/src/` — the Rust backend.

`src-solid/`, `src-shared/`, `src-tauri/src/`, its module directories and `marketplace/` each
have a `CLAUDE.md` (architecture, public API, gotchas) — read it before changing code under
that directory.

## Implementation Plans

Feature and performance implementation plans live in `plans/` at the project root (`.gitignore`d,
local working docs only), named `plans/<feature-name>-<tier-or-phase>.md`. When asked to plan a
feature or create an implementation plan, write it there.

## Agent Discipline Rules

### Search before creating
Before writing any new function, helper, or utility, search the codebase for an existing
implementation — adjacent files, shared modules, utility directories. Duplication is caught in
every review. If you find a near-match, extend or reuse it.

### Trace flags through all consumers
When adding a flag or mode that controls behavior (e.g., `timeline: false`), find every code path
that consumes the underlying data — backend commands and frontend components. A flag only works
if every path checks it.

## Commands

Run from the project root (not `src-tauri/`). The commands are the same on Windows and Linux,
but the backend's path-policy tests target Windows (drive-letter paths, case-insensitive
matching) and fail on Linux. CI runs the full Rust suite on Windows only
(`.github/workflows/ci.yml`). On Linux, run a single test by name, or treat path-policy
failures as expected rather than caused by your change.

```bash
# Full app in dev mode (Solid UI: Vite on :1421 + Rust backend together)
npx tauri dev

# Frontend only
npm run build          # TypeScript check + Vite bundle -> dist-solid/
npm run dev            # Vite dev server standalone
npm test               # vitest suite

# Rust backend
cargo test --manifest-path src-tauri/Cargo.toml          # all tests
cargo test --manifest-path src-tauri/Cargo.toml <name>   # single test by name
cargo clippy --manifest-path src-tauri/Cargo.toml -- -D warnings
```

**Don't prefix shell commands with `cd <path> &&`.** The working directory is already the
project root, and a `cd` prefix breaks permission pattern matching, which causes unnecessary
prompts. Use paths relative to the root, or flags like `--manifest-path`.

**MSYS2 (Windows):** `cargo build` can exit with code 1 even on success — check the output for
"Finished".

## Security invariants

These hold from every directory. The mechanics and the rationale live next to the code:
`src-tauri/src/services/CLAUDE.md` (policy), `src-tauri/src/mcp_bridge/CLAUDE.md` (routes and
the error table), `src-tauri/src/processors/CLAUDE.md` (pre-filter, source types), and
`design_docs/MCP_SECURITY_DESIGN.md` (history, incl. "Issue 1").

- **Raw log text** (`AppState::sessions`, read only via `source.raw_line(n)` / `source.meta_at(n)`,
  never by direct indexing) leaves the backend only through `services/*`. Pipeline results
  never carry raw text. The frontend cache (`src-shared/cache/`) is never an external pathway.
- **Every service call carries a `services::Caller`** (`Ui` from a Tauri command, `Agent` from
  the bridge) and `services::policy` is the single place identity becomes a decision. Never
  branch on transport ("am I in `mcp_bridge/`").
- **Agents read anonymized text** unless the anonymizer mode is `None` or `agent_raw_access`
  is on; both are `Ui`-only persisted settings (`AnonymizerConfig::mode`, `agent_raw_access`)
  and nothing else may write them. No session state and no pipeline chain participates.
  `Ui` redaction is decided per pathway (`services::policy::should_anonymize_for`): in-app
  surfaces only under `All`, everything that leaves the tool (export, stream save, clipboard)
  under `All`/`External` — there are no per-surface checkboxes.
- **Agents cannot mutate their own gates**: the open-file allowlist, the anonymizer config,
  raw access, marketplace sources. Denied and nonexistent paths are indistinguishable so an
  agent cannot probe the filesystem.
- **Every bridge failure is a real HTTP status**, never `200 + {"error"}`; `mcp-server/` treats
  any non-2xx as `isError`.
- **Transformers skip the pre-filter but not `source_types` enforcement**; the built-in
  `__pii_anonymizer` declares no schema and is never skipped (pinned by a test).
