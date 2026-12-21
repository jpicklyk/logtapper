# commands/ — Tauri IPC Adapters

Every public function in this directory is a `#[tauri::command]` registered in
`src-tauri/src/lib.rs`'s `generate_handler!` list; the frontend calls it via `invoke()` in
`src-shared/bridge/commands.ts`. **A command not registered in `lib.rs` silently fails at
runtime.**

**All business logic lives in `services/` — see `services/CLAUDE.md`.** A command should be
three lines: build a `ServiceCtx`, call one service function, `Ok(result?)`. If you're
writing real logic in a command body, it belongs in `services/`.

```rust
#[tauri::command]
pub async fn some_command(app: AppHandle, arg: Foo) -> Result<Bar, String> {
    Ok(services::domain::do_thing(&crate::commands::adapters::ui_ctx(&app), arg)?)
}
```

## `commands/adapters.rs` — where Tauri meets the service traits

- `TauriSink` — `EventSink` via `AppHandle::emit`. Emission failures are logged and
  swallowed (a dropped notification must not fail the operation that produced it).
- `TauriProgressSink` — `ProgressSink`, emits under `ProgressEvent::event_name()`.
- `ChannelSink<T>` / `AdbChannelSink` — `Sink<T>` over a Tauri IPC `Channel<T>`, one pane,
  not a broadcast (`RingSink<T>` in `services/events.rs` is the agent half).
- `TauriPaths` — `AppPaths` via `AppHandle::path().app_data_dir()`.
- `TauriSpawner` — `Spawner` via `tauri::async_runtime::spawn`, not `tokio::spawn` (the file
  indexer and the ADB reader task depend on that runtime).
- `ui_ctx(&AppHandle) -> ServiceCtx` — the one place `Caller::Ui` is constructed.

## What still needs a live `AppHandle` (cannot move to `services/`)

- **Autosave flushing** (`workspace/autosave.rs`) — the debounce timer/flush machinery;
  `schedule_autosave(&AppState)` itself is handle-free.
- **Window, dialog, decorations, single-instance, file associations, `open-file`**
  (sent only through `files::deliver_open_file`) — in
  `lib.rs`'s `setup()`.
- **MCP bridge start/stop** (`commands/mcp.rs::start_mcp_bridge`) — the one caller of
  `BridgeCtx::new(app)`.
- **In-app update** (`commands/app_update.rs`) — builds the updater so `lib.rs::on_app_exit`
  runs in its `on_before_exit` (Windows exits from inside the plugin, bypassing
  `RunEvent::Exit`), and calls `app.restart()` after a macOS/Linux install. The frontend never
  calls `plugin:updater` directly (`src-shared/bridge/updater.test.ts` fails if it does);
  `tests/nsis_hooks.rs` pins the installer-side fallback.

## AppState locking

`AppState` uses `std::sync::Mutex` (not async) and is held as `Arc<AppState>`.

1. **Never hold a lock across an `.await`.**
2. **Never hold `sessions` while acquiring `pipeline_results`** (or vice versa) — the order
   is undefined and could deadlock.
3. Lock with `lock_or_err(&state.foo, "foo")?` (`mod.rs`), never an inline
   `.lock().map_err(...)`. Services use `lock_svc` (same message, returns `ServiceError`).

## Filter commands work for every source type

`create_filter`, `get_filtered_lines`, `cancel_filter`, `close_filter` (over
`services::filters`) dispatch through the `LogSource` trait for both `FileLogSource` and
`StreamLogSource`; there are no source-type guards.

- `raw_line(n)` / `meta_at(n)` are transparent to stream eviction; `total_lines()` includes
  evicted lines. Never index lines directly.
- **Never reimplement filter logic in the frontend.** Always call `create_filter` for the
  historical scan — a frontend scan over `CacheManager`/`getLines` misses evicted lines.
- `total_lines` is snapshotted at filter creation; lines arriving later are handled
  incrementally by the frontend (`appendMatches` in `src-solid/query/filterScan.ts`). A
  filter's `cancel`/`close` never touches session history or other filters.
- Streaming-only commands: `save_live_capture`, `start_adb_stream`, `stop_adb_stream`,
  `flush_batch`. Everything else (lines, filters, pipeline) is universal.

## ADB streaming

Orchestration lives in `services::stream`; `commands/adb.rs` is the thin adapter
(`start_adb_stream`, `stop_adb_stream`, `flush_batch`,
`update_stream_{processors,trackers,transformers}`, `get_stream_status`).

- **UI batches arrive over a Tauri IPC `Channel<AdbStreamEvent>`, not broadcast events**
  (`AdbChannelSink`). An agent-started stream gets a `RingSink` (cap 2000) it polls via
  `?since=`. The `adb-stream-stopped` broadcast survives only as a fallback from
  `services::stream::stop`. On the frontend, `channelActiveRef` in
  `src-solid/viewer/createStreamSession.ts` guards against late channel messages after
  stop or detach.
- **`AdbStreamEvent::ProcessorsExcluded`** carries the active processors a live stream's
  `schema.source_types` check excludes — the streaming equivalent of
  `PipelineRunSummary.skipped`. `flush_batch` recomputes eligibility every batch, dedups
  against `AppState::stream_excluded_processors`, and sends the event only when the set first
  becomes non-empty or changes. The frontend folds it into the analyzer store's per-session
  results (`applyExcludedProcessors` in `src-solid/analyzers/analyzerStore.ts`) so the
  analyzer cards render the same n/a row for either path.
- `ChunksTimeout` (tokio-stream) is **not** `Unpin` — `tokio::pin!(stream)` before `select!`.
