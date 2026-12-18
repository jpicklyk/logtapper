# src-tauri/src/ — Rust Backend

**All business logic lives in `services/`** — read `services/CLAUDE.md` before changing
anything under `commands/` or `mcp_bridge/`, both of which are thin adapters over it.

## Gotchas

- `app.emit()` requires `use tauri::Emitter` — it is a trait method, not inherent on `AppHandle`.
- The Rust `regex` crate does **not** support look-ahead (`(?!...)`). `get_or_compile()` returns `Option<&Regex>` (None on invalid) and callers skip — the symptom is 0 matches, not an error.
- `LineContext` string fields (`raw`, `tag`, `message`, `source_id`) are `Arc<str>`, not `String`.
- **`TS_RS_EXPORT_DIR` resolves against the invoking shell's cwd, not `--manifest-path`.**
  A cargo command run against a worktree's `Cargo.toml` from a shell whose cwd is the main
  repo writes generated bindings into the main repo's `src-shared/bridge/generated/`. In a
  worktree, set `TS_RS_EXPORT_DIR` to the worktree's absolute `src-shared/bridge/generated`
  path first (`export TS_RS_EXPORT_DIR=...` in bash, `$env:TS_RS_EXPORT_DIR="..."` in
  PowerShell); an explicitly set variable wins over `.cargo/config.toml`'s default.
- **Windows only:** `AppHandle<Wry>` referenced from a plain `cargo test` binary kills the
  process at load time (`STATUS_ENTRYPOINT_NOT_FOUND`, no output) unless `build.rs`'s
  manifest directives apply — see `mcp_bridge/CLAUDE.md`, "Windows test-binary manifest".
- **Windows only:** while `npx tauri dev` runs it holds `target/debug/log-tapper.exe` open,
  so `cargo test`/`cargo build`/`npm run check:types` can fail to relink. Pass
  `--target-dir src-tauri/target-it` (or set `CARGO_TARGET_DIR`) for the duration.

## Content Security Policy (`tauri.conf.json`'s `app.security`)

`app.security.csp` (production) and `app.security.devCsp` (dev) are directive-map objects.
The frontend (`dist-solid/`) and the bench configs (`scripts/bench/*.bench.conf.json`) share
one policy: overlays only override `build`, never `app` — pinned by
`overlays_do_not_override_security` in `src-tauri/tests/csp_config.rs`.

**Current policy** (identical in `csp` and `devCsp` except `connect-src`):

```
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
img-src 'self' data: asset: http://asset.localhost; font-src 'self' data:;
connect-src 'self' ipc: http://ipc.localhost [+ ws://localhost:1421
  http://localhost:1421 in devCsp only];
object-src 'none'; base-uri 'self'; frame-ancestors 'none';
```

Pinned by `src-tauri/tests/csp_config.rs` (`cargo test --test csp_config`). Deviate from
`'self'`/`'none'` only where app code actually needs it:

- **`style-src 'unsafe-inline'`** — CodeMirror's `style-mod` injects `<style>` elements at
  runtime, and `src-solid/theme/applyTheme.ts` sets user-theme colors via
  `style.setProperty()`; neither can be covered by a build-time nonce or hash.
- **`script-src 'self'`, no exception** — the theme bootstrap is the external file
  `src-solid/public/theme-bootstrap.js` precisely so no inline-script exception is needed.
  Never add an inline `<script>`.
- **`img-src`/`font-src`** — fonts are bundled from fontsource into the app's own assets;
  `asset:`/`http://asset.localhost` are there for the Tauri asset protocol (currently disabled).
- **`connect-src 'self' ipc: http://ipc.localhost`** — Tauri IPC (`http://ipc.localhost` on
  Windows, `ipc:` elsewhere). The frontend never calls `fetch`/`WebSocket`/`XMLHttpRequest`.
  The MCP bridge (`127.0.0.1:40404`) is a separate transport the frontend never calls and is
  deliberately **not** in `connect-src`. `devCsp` adds the Solid Vite dev server's HMR port (1421).
- Never add `'unsafe-eval'` or a bare `*` source to any directive — pinned by `csp_config.rs`.

**`devCsp` is not enforced by `npx tauri dev` on desktop** (the webview loads the Vite
server directly, so no CSP header is sent). During desktop dev the markdown sanitizer
(`src-solid/editor/sanitizeSchema.ts`, applied in `renderMarkdown.ts`) is the only thing
between markdown content and the DOM —
never relax it on the assumption "CSP will catch it in dev". The CSP header **is** sent once
the `custom-protocol` feature is active (`npx tauri build`, or
`npx tauri build --debug --no-bundle`).

**To extend the policy**: add the source to both `csp` and `devCsp` (unless dev-only), update
the directive's required-sources list in `src-tauri/tests/csp_config.rs`, and add a bullet
here naming the code path that needs it.
