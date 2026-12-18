# src-shared/bridge/ — Frontend IPC Layer

All Tauri communication goes through this directory: `commands.ts` (one `invoke()` wrapper per
Rust `#[tauri::command]`) and `events.ts` (typed `listen()` wrappers) are the only authorized
callers. `externalLinks.ts` and `updater.ts` are the framework-free faces of the opener and
updater plugins. `generated/` is ts-rs output — **never hand-edit it**.

## Codegen workflow

```
npm run gen:types    # cargo test --test export_bindings — the ONLY export trigger
npm run check:types  # gen:types && git diff --exit-code -- generated/ && tsc --noEmit
npm run lint:all     # lint && lint:rust && check:types
```

`gen:types` regenerates `generated/` and its barrel from `ROOT_TYPES!`
(`src-tauri/tests/export_bindings.rs`). `check:types` is wired into `lint:all`, **not**
`build` — a plain `npm run build` will not catch drift. CI runs the same three steps
(regenerate, `git diff --exit-code`, `tsc --noEmit`) separately.

**Adding a Rust IPC struct:** derive `TS` (add a `ROOT_TYPES!` line only for a direct root —
a command return, an event payload, or a `services::wire` envelope), run `npm run gen:types`,
then re-export it from `types.ts`. The override rules (`Record<string,T>`, `unknown`,
`number` for `u64`/`i64`, `#[ts(optional)]`) are in `services/CLAUDE.md`.

**Stale files:** `export_all()` never deletes. When you delete or rename a root type, delete
its `generated/*.ts` by hand and re-run `gen:types` — `check:types` does not catch the orphan.

`generated.contract.test.ts` pins the highest-traffic generated shapes, so a Rust-side shape
regression fails `npm test`, not just `tsc`.

## `types.ts` — the re-export surface

Three categories, in this order:

1. **Straight re-exports** from `./generated` — the default.
2. **Aliased re-exports** (`Foo as Bar`) — only when the generated name collides with an
   established call-site name, after checking the generated file that the shapes really match.
3. **Hand-written / narrowed types**, each with a one-line justification comment: types with
   no Rust struct (e.g. `SourceType`), and narrowing aliases
   (`Omit<Generated.Foo, 'field'> & { field: 'a' | 'b' }`) for Rust `String` fields that are
   really a fixed set of literals. Delete a narrowing alias as soon as the Rust side becomes
   an enum with its own `#[derive(TS)]`.

Narrowing doesn't thread through nested generated types: a narrowed `ProcessorSummary` still
resolves `varsMeta` to the generated `VarMeta`. An exhaustive `switch` on a nested field
needs the Rust field promoted to an enum or a second `Omit<>` at the point of use.

## `T | null` policy

`Option<T>` without `#[serde(skip_serializing_if = ...)]` generates `T | null` — required and
nullable, not `?: T`. When that breaks a call site, **fix the call site** (build from an
all-null base and spread real values in, as `src-solid/query/queryStore.ts`'s
`EMPTY_CRITERIA` and `src-solid/watches/CreateWatchForm.tsx`'s `buildCriteria()` do). Never
loosen a generated type back to optional.

## Events (`events.ts`)

Consumers register every listener through their store's `track()` helper, so a dispose that
races the `listen()` promise still unsubscribes (`src-solid/CLAUDE.md` rule 1). Semantics
worth knowing:

- `SessionClosedEvent` fires for **every** session close, UI-initiated included.
- `activity` — one `ActivityEntry` per journaled mutation from either transport. Consumers
  (`src-solid/presence/`) fetch `getActivity(200)` once, then append by `id`.
- `agent-request` — the bridge middleware's `start`/`end` pair per accepted agent request,
  reads included, never the sidecar heartbeat; the only signal that an agent is *reading*.
- `chain-update` — the WHOLE new chain (disabled members included) plus `caller`; not
  emitted for a no-op write.
- `pipeline-complete` — once per run from either caller; exactly one of `result`/`error` is
  non-null; a cancel is a `result` with empty `summaries`.
- `catalog-update` — install/uninstall/update from either caller; the single refresh path for
  the analyzer catalog and the packs store.

## Chain resolution is backend-owned

The effective chain (requested override, or the session's active-minus-disabled set,
filtered to installed/`@lts-` ids, with `__pii_anonymizer` force-included when anonymization
applies) is resolved only in `services::pipeline::resolve_effective_chain`. The frontend
never recomputes it:

```ts
await setSessionPipelineMeta(sessionId, chain, disabled);  // push the raw inputs first
const result = await runPipeline(sessionId, null);          // null = "resolve for me"
// result: PipelineRunResult { sessionId, effectiveProcessorIds, summaries }
```

**Push `setSessionPipelineMeta` immediately before every run** — `src-solid/analyzers/analyzerStore.ts`
coalesces its own push, so a chain edit followed quickly by Run would otherwise resolve
against the previous chain. Anonymization is never a frontend argument: the backend decides
via `services::policy`; `anonymizeText(sessionId, text)` is the one frontend redaction hook,
for locally assembled text about to leave the tool.

An empty effective chain returns `InvalidArg("no pipeline chain configured for session {id}")`;
the frontend matches it by substring and treats it as a silent no-op (`run:stopped`, not
`run:failed`).
