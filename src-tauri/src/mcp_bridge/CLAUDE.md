# mcp_bridge/ — HTTP Bridge for the MCP Server

A TypeScript MCP server process (stdio transport) talks to Claude Code/Desktop. That
process queries THIS local Axum HTTP server on `127.0.0.1:40404` to drive LogTapper on an
agent's behalf. Every handler is a thin adapter: build a `ServiceCtx` via `BridgeCtx::svc`,
call one `services::*` function, return `Result<Json<T>, ServiceError>` — see
`services/CLAUDE.md` for what lives on the other side of that call.

```
mcp_bridge/
  mod.rs        BridgeCtx, ROUTES, router(), start()
  middleware.rs record_activity (+ classify_request → the `agent-request` event), require_local (+ is_trusted_request)
  respond.rs    IntoResponse for ServiceError, client_name(), a few shared JSON helpers
  routes/*.rs   one file per domain
```

## `BridgeCtx`

```rust
pub struct BridgeCtx { pub state: Arc<AppState>, pub events: Arc<dyn EventSink>,
                        pub paths: Arc<dyn AppPaths>, pub spawner: Arc<dyn Spawner> }
BridgeCtx::new(app: AppHandle<Wry>) -> Self        // commands::mcp::start_mcp_bridge, the only caller
BridgeCtx::from_parts(state, events, paths, spawner) -> Self   // in-process router tests, no Tauri handle
BridgeCtx::svc(&self, client: &str) -> ServiceCtx  // one of exactly two places a Caller is built
```

**No `AppHandle` field — nothing may add one.** Reach for `state`, `events`, `paths`, or
`spawner`. This is what lets tests drive `router(ctx)` with `tower::ServiceExt::oneshot` and
no webview (`tests/support/mod.rs::app()`).

## `router()` / `start()`

`router(ctx)` builds the route table plus both middleware layers; `start(ctx, shutdown_rx)`
only binds, serves, and does port-flag bookkeeping (`mcp_bridge_port`,
`mcp_bridge_shutdown`), cloning `Arc<AppState>` out of `ctx` *before* `router(ctx)` consumes it.

**Middleware order is load-bearing.** In axum the *last* `.layer()` call is outermost and
runs first. `router()` adds `record_activity` before `require_local`, so `require_local`
rejects non-local requests before `record_activity` stamps `mcp_last_activity`. Reordering
lets untrusted traffic stamp activity.

**`record_activity` is also the presence orb's "reading" signal.** Reads are never
journaled, so the middleware emits `agent-request` (`services::events::AgentRequestEvent`)
twice per accepted request — `start` before the handler, `end` with the status after,
sharing one `id` — classified by `classify_request(method, MatchedPath)` into
`read | write | run`. Excluded (pinned in `tests/bridge_http.rs`): the sidecar's 10 s
`GET /mcp/status` heartbeat and anything with no `MatchedPath`. The payload carries the
route *template*, never a concrete path. A new long-running route belongs in
`classify_request`'s `Run` list.

**Agent anonymization is decided in `services::policy`, never here.** There is deliberately
**no write route** for the anonymizer mode or `agent_raw_access` (`routes/settings.rs`'s
module doc explains why), and nothing may add one. The Ui-only `anonymize_text` command has
no route either.

`require_local`'s `is_trusted_request` checks Host (exactly `127.0.0.1:40404` or
`localhost:40404`), Origin (must be absent — a browser always sets it), and Referer (if
present, must start with the bridge's own origin) — CSRF/DNS-rebind defense layered on top
of the policy gates.

## Route table — append-only

`ROUTES` near the top of `mod.rs` lists the expected routes in the order `router()`
registers them. The two lists are maintained by hand (axum needs each handler's concrete
type at the call site). Two tests guard drift:

- `route_table_matches_expected` (`mod.rs`) — pins `ROUTES` against a literal list.
- `route_table_probe_every_route_resolves_through_the_live_router` (`tests/bridge_http.rs`)
  — drives the real `router()` for every `ROUTES` entry and pins the total route count.

**To add a route:** append to `ROUTES`, append a `.route(...)` to `router()` in the same
relative position, update both pinned literals, and add the handler to the right
`routes/*.rs` (or a new file + `pub(super) mod` in `routes/mod.rs`). Never remove or reorder
an existing entry.

## Error handling — the one contract

`impl IntoResponse for ServiceError` lives in `respond.rs`. Every failing handler answers a
real HTTP status plus `services::wire::WireError { error: { code, message } }` — never a 200
with an ad hoc `{"error": ...}` body.

| variant | status | code |
|---|---|---|
| `NotFound` | 404 | `NOT_FOUND` |
| `InvalidArg` | 400 | `INVALID_ARGUMENT` \| `INVALID_PATH` \| `INVALID_REGEX` \| `INVALID_SOURCE_TYPE` \| `UNSUPPORTED_PROCESSOR_TYPE` |
| `Forbidden` | 403 | `NOT_ALLOWED` |
| `Conflict` | 409 | `CONFLICT` |
| `Cancelled` | 499 | `CANCELLED` |
| `LockPoisoned` | 500 | `LOCK_POISONED` |
| `Internal` | 500 | `INTERNAL` |

Every handler is `Result<Json<T>, ServiceError>` — `?` does the mapping. A denied and a
nonexistent open-file path render **byte-identically** because `into_response` is a pure
function of the error — never special-case a route to distinguish them.

The two routes that write a caller-chosen file share one status table (from
`policy::authorize_file_write` and the service lookup):

| route | 403 `NOT_ALLOWED` | 400 `INVALID_PATH` | 404 `NOT_FOUND` | 409 `CONFLICT` |
|---|---|---|---|---|
| `POST /mcp/export` | destination's parent outside the allowlist (or missing — indistinguishable) | relative path, no file name, NTFS ADS suffix | — | destination already exists |
| `POST /mcp/analyses/{artifact_id}/export` | same | same | unknown `artifact_id` | same |

Both answer `Ack`. The analysis export inlines raw log lines and only ever writes them to
disk: **no route returns the rendered document** (that would be a bulk raw-text response
outside the per-line cap). Redaction is `should_anonymize_for(External)`; nothing in the body
can influence it.

`GET /mcp/processors` and `GET /mcp/processors/{id}` still answer a hand-assembled
`Json<Value>` — typing them is a `services::processors` change, not a bridge one.

## `X-LogTapper-Client`

`respond::client_name(&HeaderMap) -> &str` reads it, defaulting to `"mcp"` (empty = absent).
It is the one copy; route handlers import it from `respond`. Never trusted for
authorization, only for the activity feed and journal.

## Test harness

- **`tests/support/mod.rs`** — shared by `bridge_http.rs` and `wire_parity.rs`: `app()`
  (real `router(ctx)` via `from_parts`), `ctx_only()`, `trusted_headers()` (minimum headers
  that pass `require_local`), `substitute_placeholders(template)`, `get`/`get_raw`,
  `send_json`/`send_json_raw` (`_raw` returns bytes for byte-identical assertions).
- **`tests/bridge_http.rs`** — CSRF wiring, the open-file 403/400 matrix, anonymization
  gating over every raw-line route (plus the exhaustiveness list that forces a decision for
  any new raw-text route), the route-table probe, and the status-code matrices.
- **`tests/wire_parity.rs`** — for each shared `services::wire` type, compares the service
  result with the route result (key set + full equality) and checks the generated `.ts`
  binding covers the JSON keys. The module doc lists the types without two producers yet.

**To add a route case:** for a pure passthrough, copy an existing full-equality case in
`wire_parity.rs`. If the route narrows or renames fields, compare only what it carries and
add a one-line comment saying why the rest is withheld.

## Windows test-binary manifest (`build.rs`)

On Windows, a test binary that links Wry's window-class code without a ComCtl32-v6 manifest
dies at load time (`STATUS_ENTRYPOINT_NOT_FOUND`, before `main()`, no output). `build.rs`
fixes this under `#[cfg(all(windows, target_env = "msvc"))]`:

- `cargo:rustc-link-arg-tests=/MANIFEST:EMBED` + `/MANIFESTINPUT:...` for integration test
  binaries (`[[test]]` targets);
- `cargo:rustc-link-arg=/MANIFEST` + `/MANIFESTDEPENDENCY:...Common-Controls...` for the lib's
  unit-test harness — an *external* manifest, because an embedded one would collide (CVT1100)
  with the manifest `tauri_build` embeds in the app binary.

Don't replace this with a workspace-wide `.cargo/config.toml` `rustflags` override — that
breaks dependencies' own build scripts.
