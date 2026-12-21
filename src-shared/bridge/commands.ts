import { invoke, Channel } from '@tauri-apps/api/core';
import type {
  LineRequest,
  ChainState,
  LinePage,
  LoadResult,
  SourceType,
  SearchQuery,
  SearchSummary,
  ProcessorSummary,
  PackSummary,
  PipelineRunResult,
  MatchedLine,
  RegistryEntry,
  DumpstateMetadata,
  AdbDevice,
  AdbStreamEvent,
  AnonymizerConfig,
  AnonymizerTestResult,
  StateSnapshot,
  StateTransition,
  McpStatus,
  CorrelatorResult,
  TimelineSeriesData,
  FilterCriteria,
  FilterCreateResult,
  FilteredLinesResult,
  FilterInfo,
  SessionMetadata,
  Bookmark,
  CreatedBy,
  AnalysisArtifact,
  AnalysisMarkdownOptions,
  AnalysisSection,
  WatchInfo,
  SectionInfo,
  Source,
  MarketplaceFetchResult,
  SourcesLoadNotice,
  UpdateCheckResult,
  UpdateResult,
  UpdateAvailable,
  PackUpdateAvailable,
  ExportAllSessionsInfo,
  ExportAllOptions,
  FileAssocEntry,
  McpOpenAllowlist,
  McpBundleInfo,
  McpHttpInfo,
  AppUpdateInfo,
  AppUpdateProgress,
  AppUpdatePolicy,
  SaveWorkspaceV4Options,
  SyncWorkspaceEnvelopeOptions,
  LoadWorkspaceV4Result,
  LtwEditorTab,
  AppStateFile,
  RestoreSessionOptions,
  UnopenedSession,
  ActivityEntry,
  FocusContext,
  FocusContextInput,
  NavRequest,
  NavRequestInput,
  ThemeSummary,
  UserTheme,
  RenameWorkspaceRequest,
  DeleteWorkspaceRequest,
  WorkspaceEntry,
} from './types';

// ---------------------------------------------------------------------------
// ADB streaming
// ---------------------------------------------------------------------------

export function listAdbDevices(): Promise<AdbDevice[]> {
  return invoke('list_adb_devices');
}

export function startAdbStream(
  deviceId?: string,
  packageFilter?: string,
  activeProcessorIds: string[] = [],
  maxRawLines?: number,
  onEvent?: (event: AdbStreamEvent) => void,
): Promise<LoadResult> {
  const channel = new Channel<AdbStreamEvent>();
  if (onEvent) {
    channel.onmessage = onEvent;
  }
  return invoke('start_adb_stream', {
    deviceId: deviceId ?? null,
    packageFilter: packageFilter ?? null,
    activeProcessorIds,
    maxRawLines: maxRawLines ?? null,
    onEvent: channel,
  });
}

export function stopAdbStream(sessionId: string): Promise<void> {
  return invoke('stop_adb_stream', { sessionId });
}

export function updateStreamProcessors(
  sessionId: string,
  processorIds: string[],
): Promise<void> {
  return invoke('update_stream_processors', { sessionId, processorIds });
}

export function updateStreamTrackers(
  sessionId: string,
  trackerIds: string[],
): Promise<void> {
  return invoke('update_stream_trackers', { sessionId, trackerIds });
}

export function updateStreamTransformers(
  sessionId: string,
  transformerIds: string[],
): Promise<void> {
  return invoke('update_stream_transformers', { sessionId, transformerIds });
}

/** Pids of `packageName` on the device `sessionId` captures from. Rejects for a
 *  session that is not a device capture. */
export function getPackagePids(
  sessionId: string,
  packageName: string,
): Promise<number[]> {
  return invoke('get_package_pids', { sessionId, packageName });
}

// ---------------------------------------------------------------------------
// Phase 1 — File / Session
// ---------------------------------------------------------------------------

/**
 * Open a log file as a session.
 *
 * `sourceType` overrides content detection. Detection decides both which parser
 * builds the line index and which processors are eligible to run, and it cannot
 * be corrected after the fact — the index is already built with the wrong
 * parser — so correcting a misdetection means reopening the path with an
 * explicit type. Omit it for normal opens.
 */
export function loadLogFile(path: string, sourceType?: SourceType): Promise<LoadResult[]> {
  return invoke('load_log_file', sourceType ? { path, sourceType } : { path });
}

export function closeSession(sessionId: string): Promise<void> {
  return invoke('close_session', { sessionId });
}

/**
 * Read a window of lines. Returns the backend's `LinePage`: `totalLines` and
 * `lines` as before, plus `offset`/`count`/`truncated` and (when the backend
 * had to *choose* the lines rather than page them) `strategy`.
 */
export function getLines(request: LineRequest): Promise<LinePage> {
  return invoke('get_lines', { request });
}

export function searchLogs(
  sessionId: string,
  query: SearchQuery,
): Promise<SearchSummary> {
  return invoke('search_logs', { sessionId, query });
}

// ---------------------------------------------------------------------------
// Phase 2 — Pipeline / Processors
// ---------------------------------------------------------------------------

/**
 * Run a processor chain over one session.
 *
 * Pass `null` for `processorIds` to run the session's OWN chain — the backend
 * resolves `active − disabled` from the `session_pipeline_meta` that
 * {@link setSessionPipelineMeta} pushes, filters it to installed processors and
 * appends `__pii_anonymizer` when the anonymizer mode redacts the in-app view
 * (`all`; agents also under `external`). An
 * explicit list overrides that resolution and rejects uninstalled ids.
 *
 * The result's `effectiveProcessorIds` is the chain the backend actually ran,
 * so a `null` caller learns what it got instead of re-deriving it.
 */
export function runPipeline(
  sessionId: string,
  processorIds: string[] | null,
): Promise<PipelineRunResult> {
  return invoke('run_pipeline', { sessionId, processorIds });
}

export function stopPipeline(): Promise<void> {
  return invoke('stop_pipeline');
}

export function setSessionPipelineMeta(
  sessionId: string,
  activeProcessorIds: string[],
  disabledProcessorIds: string[],
): Promise<void> {
  return invoke('set_session_pipeline_meta', { sessionId, activeProcessorIds, disabledProcessorIds });
}

/** The chain the backend holds for a session — the same shape the bridge's
 *  `GET /mcp/sessions/{id}/chain` returns. Read it when a session becomes
 *  known: a reopen-of-the-same-file rescue re-keys the saved chain without an
 *  event, and an agent may have edited it before the tab existed. */
export function getSessionChain(sessionId: string): Promise<ChainState> {
  return invoke('get_session_chain', { sessionId });
}

export function listProcessors(): Promise<ProcessorSummary[]> {
  return invoke('list_processors');
}

export function loadProcessorYaml(yaml: string): Promise<ProcessorSummary> {
  return invoke('load_processor_yaml', { yaml });
}

export function loadProcessorFromFile(path: string): Promise<ProcessorSummary> {
  return invoke('load_processor_from_file', { path });
}

export function uninstallProcessor(processorId: string): Promise<void> {
  return invoke('uninstall_processor', { processorId });
}

export function getProcessorVars(
  sessionId: string,
  processorId: string,
): Promise<Record<string, unknown>> {
  return invoke('get_processor_vars', { sessionId, processorId });
}

export function getMatchedLines(
  sessionId: string,
  processorId: string,
): Promise<MatchedLine[]> {
  return invoke('get_matched_lines', { sessionId, processorId });
}

export function getTimelineData(
  sessionId: string,
  processorIds: string[],
): Promise<TimelineSeriesData[]> {
  return invoke('get_timeline_data', { sessionId, processorIds });
}

// ---------------------------------------------------------------------------
// Phase 5 — Dumpstate metadata + section index
// ---------------------------------------------------------------------------

export function getDumpstateMetadata(sessionId: string): Promise<DumpstateMetadata> {
  return invoke('get_dumpstate_metadata', { sessionId });
}

export function getSections(sessionId: string): Promise<SectionInfo[]> {
  return invoke('get_sections', { sessionId });
}


// ---------------------------------------------------------------------------
// Phase 4 — Registry
// ---------------------------------------------------------------------------

export function fetchRegistry(registryUrl?: string): Promise<RegistryEntry[]> {
  return invoke('fetch_registry', { registryUrl: registryUrl ?? null });
}

export function installFromRegistry(entry: RegistryEntry): Promise<ProcessorSummary> {
  return invoke('install_from_registry', { entry });
}

// ---------------------------------------------------------------------------
// PII Anonymizer
// ---------------------------------------------------------------------------

export function getAnonymizerConfig(): Promise<AnonymizerConfig> {
  return invoke('get_anonymizer_config');
}

export function setAnonymizerConfig(config: AnonymizerConfig): Promise<void> {
  return invoke('set_anonymizer_config', { config });
}

export function testAnonymizer(text: string): Promise<AnonymizerTestResult> {
  return invoke('test_anonymizer', { text });
}

/**
 * Redact frontend-assembled text (clipboard copy, bookmark Markdown) before it
 * leaves the tool, using `sessionId`'s cached anonymizer so tokens match the
 * viewer and `.lts` exports. The backend applies the anonymizer mode's
 * `External` decision and returns `text` unchanged under `None` — call it
 * regardless of mode, one code path. Ui-only: there is no bridge route.
 */
export function anonymizeText(sessionId: string, text: string): Promise<string> {
  return invoke('anonymize_text', { sessionId, text });
}

export function getPiiMappings(sessionId: string): Promise<Record<string, string>> {
  return invoke('get_pii_mappings', { sessionId });
}

// ---------------------------------------------------------------------------
// StateTracker query commands
// ---------------------------------------------------------------------------

export function getStateAtLine(
  sessionId: string,
  trackerId: string,
  lineNum: number,
): Promise<StateSnapshot> {
  return invoke('get_state_at_line', { sessionId, trackerId, lineNum });
}

export function getStateTransitions(
  sessionId: string,
  trackerId: string,
): Promise<StateTransition[]> {
  return invoke('get_state_transitions', { sessionId, trackerId });
}

export function getAllTransitionLines(
  sessionId: string,
): Promise<Record<string, number[]>> {
  return invoke('get_all_transition_lines', { sessionId });
}

export function getMcpStatus(): Promise<McpStatus> {
  return invoke('get_mcp_status');
}

// ---------------------------------------------------------------------------
// Correlator query commands
// ---------------------------------------------------------------------------

export function getCorrelatorEvents(
  sessionId: string,
  correlatorId: string,
): Promise<CorrelatorResult> {
  return invoke('get_correlator_events', { sessionId, correlatorId });
}

/**
 * Pushes the currently-focused pane session id to the backend (`null` when no
 * pane is focused). Surfaced over the MCP bridge as `focused` on each entry
 * of `GET /mcp/sessions` — lets an agent tell which of several open sessions
 * the user is actually looking at. Fire-and-forget; callers should not block
 * UI focus changes on this resolving.
 */
export function setFocusedSession(sessionId: string | null): Promise<void> {
  return invoke('set_focused_session', { sessionId });
}

// ---------------------------------------------------------------------------
// Filter commands (Phase 1)
// ---------------------------------------------------------------------------

export function createFilter(
  sessionId: string,
  criteria: FilterCriteria,
): Promise<FilterCreateResult> {
  return invoke('create_filter', { sessionId, criteria });
}

export function getFilteredLines(
  filterId: string,
  offset: number,
  count: number,
): Promise<FilteredLinesResult> {
  return invoke('get_filtered_lines', { filterId, offset, count });
}

export function cancelFilter(filterId: string): Promise<void> {
  return invoke('cancel_filter', { filterId });
}

export function getFilterInfo(filterId: string): Promise<FilterInfo> {
  return invoke('get_filter_info', { filterId });
}

export function closeFilter(filterId: string): Promise<void> {
  return invoke('close_filter', { filterId });
}

// ---------------------------------------------------------------------------
// Session metadata (Phase 1B)
// ---------------------------------------------------------------------------

export function getSessionMetadata(sessionId: string): Promise<SessionMetadata> {
  return invoke('get_session_metadata', { sessionId });
}

// ---------------------------------------------------------------------------
// Bookmark commands (Phase 2)
// ---------------------------------------------------------------------------

export async function createBookmark(
  sessionId: string,
  lineNumber: number,
  label: string,
  note: string,
  createdBy: CreatedBy,
  lineNumberEnd?: number,
  snippet?: string[],
  category?: string,
  tags?: string[],
): Promise<Bookmark> {
  return invoke('create_bookmark', {
    sessionId,
    lineNumber,
    label,
    note,
    createdBy,
    lineNumberEnd: lineNumberEnd ?? null,
    snippet: snippet ?? null,
    category: category ?? null,
    tags: tags ?? null,
  });
}

export function listBookmarks(sessionId: string): Promise<Bookmark[]> {
  return invoke('list_bookmarks', { sessionId });
}

export async function updateBookmark(
  sessionId: string,
  bookmarkId: string,
  label?: string,
  note?: string,
  category?: string,
  tags?: string[],
): Promise<Bookmark> {
  return invoke('update_bookmark', {
    sessionId,
    bookmarkId,
    label: label ?? null,
    note: note ?? null,
    category: category ?? null,
    tags: tags ?? null,
  });
}

export function deleteBookmark(sessionId: string, bookmarkId: string): Promise<void> {
  return invoke('delete_bookmark', { sessionId, bookmarkId });
}

// ---------------------------------------------------------------------------
// Analysis commands (Phase 2)
// ---------------------------------------------------------------------------

export function publishAnalysis(
  title: string,
  sections: AnalysisSection[],
  sessionId?: string | null,
): Promise<AnalysisArtifact> {
  return invoke('publish_analysis', { sessionId: sessionId ?? null, title, sections });
}

export function updateAnalysis(
  artifactId: string,
  title?: string,
  sections?: AnalysisSection[],
): Promise<AnalysisArtifact> {
  return invoke('update_analysis', {
    artifactId,
    title: title ?? null,
    sections: sections ?? null,
  });
}

/** Workspace-owned analyses list. Pass a sessionId to filter to analyses that
 *  reference that session; omit (or pass null/undefined) for the full list. */
export function listAnalyses(sessionId?: string | null): Promise<AnalysisArtifact[]> {
  return invoke('list_analyses', { sessionId: sessionId ?? null });
}

export function getAnalysis(artifactId: string): Promise<AnalysisArtifact> {
  return invoke('get_analysis', { artifactId });
}

export function deleteAnalysis(artifactId: string): Promise<void> {
  return invoke('delete_analysis', { artifactId });
}

/** Wholesale replace the workspace analyses store (used by workspace restore).
 *  Does not schedule an autosave flush. */
export function setWorkspaceAnalyses(analyses: AnalysisArtifact[]): Promise<void> {
  return invoke('set_workspace_analyses', { analyses });
}

// ---------------------------------------------------------------------------
// Watch commands (Phase 4)
// ---------------------------------------------------------------------------

export function createWatch(
  sessionId: string,
  criteria: FilterCriteria,
): Promise<WatchInfo> {
  return invoke('create_watch', { sessionId, criteria });
}

export function cancelWatch(sessionId: string, watchId: string): Promise<void> {
  return invoke('cancel_watch', { sessionId, watchId });
}

export function listWatches(sessionId: string): Promise<WatchInfo[]> {
  return invoke('list_watches', { sessionId });
}

// ---------------------------------------------------------------------------
// Source management (Phase 2 Marketplace)
// ---------------------------------------------------------------------------

export function listSources(): Promise<Source[]> {
  return invoke('list_sources');
}

export function addSource(source: Source): Promise<void> {
  return invoke('add_source', { source });
}

export function removeSource(sourceName: string): Promise<void> {
  return invoke('remove_source', { sourceName });
}

/** Re-add or reset the built-in `official` source; other sources are untouched. */
export function restoreDefaultSources(): Promise<void> {
  return invoke('restore_default_sources');
}

/** What went wrong loading sources.json at startup, or `null` if it loaded cleanly. */
export function getSourcesLoadNotice(): Promise<SourcesLoadNotice | null> {
  return invoke('get_sources_load_notice');
}

export function dismissSourcesLoadNotice(): Promise<void> {
  return invoke('dismiss_sources_load_notice');
}

export function fetchMarketplace(sourceName: string): Promise<MarketplaceFetchResult> {
  return invoke('fetch_marketplace_for_source', { sourceName });
}

export function checkUpdates(): Promise<UpdateCheckResult> {
  return invoke('check_updates');
}

export function updateProcessor(
  processorId: string,
  entry: { name: string; path: string; version: string; sha256: string },
): Promise<UpdateResult> {
  return invoke('update_processor', {
    processorId,
    entryName: entry.name,
    entryPath: entry.path,
    entryVersion: entry.version,
    entrySha256: entry.sha256,
  });
}

export function updateAllFromSource(sourceName: string): Promise<UpdateResult[]> {
  return invoke('update_all_from_source', { sourceName });
}

export function getPendingUpdates(): Promise<UpdateAvailable[]> {
  return invoke('get_pending_updates');
}

export function getPendingPackUpdates(): Promise<PackUpdateAvailable[]> {
  return invoke('get_pending_pack_updates');
}

export function saveSourcesToDisk(): Promise<void> {
  return invoke('save_sources_to_disk');
}

export function installFromMarketplace(
  sourceName: string,
  entry: { id: string; name: string; path: string; version: string; sha256: string },
): Promise<ProcessorSummary> {
  return invoke('install_from_marketplace', {
    sourceName,
    entryId: entry.id,
    entryName: entry.name,
    entryPath: entry.path,
    entryVersion: entry.version,
    entrySha256: entry.sha256,
  });
}

// ---------------------------------------------------------------------------
// Text file I/O
// ---------------------------------------------------------------------------

export function readTextFile(path: string): Promise<string> {
  return invoke('read_text_file', { path });
}

export function writeTextFile(path: string, content: string): Promise<void> {
  return invoke('write_text_file', { path, content });
}

// ---------------------------------------------------------------------------
// File associations
// ---------------------------------------------------------------------------

export function getFileAssociationStatus(): Promise<FileAssocEntry[]> {
  return invoke('get_file_association_status');
}

export function setFileAssociation(ext: string, enabled: boolean): Promise<void> {
  return invoke('set_file_association', { ext, enabled });
}

export function openDefaultAppsSettings(): Promise<void> {
  return invoke('open_default_apps_settings');
}

export function getStartupFile(): Promise<string | null> {
  return invoke('get_startup_file');
}

// ---------------------------------------------------------------------------
// Capture save (Phase 4)
// ---------------------------------------------------------------------------

export function saveLiveCapture(
  sessionId: string,
  outputPath: string,
): Promise<number> {
  return invoke('save_live_capture', { sessionId, outputPath });
}

// ---------------------------------------------------------------------------
// Export commands (T4 + T5)
// ---------------------------------------------------------------------------

export function getExportAllSessionsInfo(): Promise<ExportAllSessionsInfo> {
  return invoke('get_export_all_sessions_info');
}

export function exportAllSessions(options: ExportAllOptions): Promise<void> {
  return invoke('export_all_sessions', { options });
}

/**
 * One analysis rendered as a self-contained Markdown hand-off document (the
 * narrative plus the referenced log lines, read from the live session). Feeds
 * the reader's Copy. Redaction follows the anonymizer mode's `External`
 * decision — there is no per-export flag. Ui-only: no bridge route returns
 * the rendered text.
 */
export function renderAnalysisMarkdown(opts: AnalysisMarkdownOptions): Promise<string> {
  return invoke('render_analysis_markdown', { opts });
}

/** Write {@link renderAnalysisMarkdown}'s document to `destPath` (Save as). */
export function exportAnalysisMarkdown(opts: AnalysisMarkdownOptions, destPath: string): Promise<void> {
  return invoke('export_analysis_markdown', { opts, destPath });
}

// ---------------------------------------------------------------------------
// Pack commands
// ---------------------------------------------------------------------------

export function listPacks(): Promise<PackSummary[]> {
  return invoke('list_packs');
}

export function installPackFromMarketplace(
  sourceName: string,
  packEntry: {
    id: string;
    name: string;
    version: string;
    description: string | null;
    path: string;
    tags: string[];
    sha256: string;
    category: string | null;
    processor_ids: string[];
  },
): Promise<PackSummary> {
  return invoke('install_pack_from_marketplace', { sourceName, packEntry });
}

export function uninstallPackFromMarketplace(
  sourceName: string,
  packId: string,
): Promise<void> {
  return invoke('uninstall_pack_from_marketplace', { sourceName, packId });
}

export function uninstallPack(packId: string): Promise<void> {
  return invoke('uninstall_pack', { packId });
}

// ---------------------------------------------------------------------------
// Workspace v4 commands
// ---------------------------------------------------------------------------

export function saveWorkspaceV4(options: SaveWorkspaceV4Options): Promise<void> {
  return invoke('save_workspace_v4', { options });
}

export interface AutoSaveWorkspaceOptions {
  /** Stable workspace id — keys the auto-save filename (`workspaces/{id}.ltw`)
   *  so two workspaces sharing a name no longer overwrite each other. */
  workspaceId: string;
  workspaceName: string;
  editorTabs: LtwEditorTab[];
  layout: unknown | null;
  pipelineChain: string[];
  disabledChainIds: string[];
}

export function autoSaveWorkspace(options: AutoSaveWorkspaceOptions): Promise<string> {
  return invoke('auto_save_workspace', { options });
}

/** Refresh the backend workspace-envelope cache without writing a file. Pushed
 *  after a workspace open/switch (so the envelope exists before any MCP artifact
 *  write) and when the active workspace's identity changes (rename / path). */
export function syncWorkspaceEnvelope(options: SyncWorkspaceEnvelopeOptions): Promise<void> {
  return invoke('sync_workspace_envelope', { options });
}

/** Arm the backend autosave switch-suppression window at the start of a
 *  workspace teardown (new / open / switch). While armed, the backend's
 *  debounced auto-save flusher skips — so an MCP-triggered flush landing
 *  mid-teardown cannot clobber the complete `.ltw` written at switch start.
 *  Cleared automatically when the restore re-caches the envelope, or after a
 *  short deadline if the transition dies mid-way. */
export function beginWorkspaceSwitch(): Promise<void> {
  return invoke('begin_workspace_switch');
}

export function loadWorkspaceV4(path: string): Promise<LoadWorkspaceV4Result> {
  return invoke('load_workspace_v4', { path });
}

export function restoreWorkspaceSession(options: RestoreSessionOptions): Promise<void> {
  return invoke('restore_workspace_session', { options });
}

/** Tell the backend which of the workspace's logs could not be opened, so that
 *  saves keep them. An empty list drops them from the workspace. */
export function setUnopenedWorkspaceSessions(sessions: UnopenedSession[]): Promise<void> {
  return invoke('set_unopened_workspace_sessions', { sessions });
}

export function getAppState(): Promise<AppStateFile> {
  return invoke('get_app_state');
}

export function saveAppState(state: AppStateFile): Promise<void> {
  return invoke('save_app_state_cmd', { state });
}

/** Rename a workspace's `app-state.json` entry. Returns the updated entry.
 *  The `.ltw` manifest's own name is unaffected until the workspace is next
 *  saved or auto-saved — see `services::workspace::rename_workspace`. */
export function renameWorkspace(request: RenameWorkspaceRequest): Promise<WorkspaceEntry> {
  return invoke('rename_workspace', { request });
}

/** Remove a workspace from `app-state.json` (and its auto-save file, if any);
 *  optionally also delete its explicit `.ltw`. Refused for the active
 *  workspace unless `force` is set, in which case its open sessions are
 *  closed first — see `services::workspace::delete_workspace`. */
export function deleteWorkspace(request: DeleteWorkspaceRequest): Promise<void> {
  return invoke('delete_workspace', { request });
}

// ---------------------------------------------------------------------------
// Activity feed (shared UI + agent journal)
// ---------------------------------------------------------------------------

/**
 * Journaled actions, newest LAST.
 *
 * One feed for both callers: a UI mutation and an agent mutation land in the
 * same journal, each tagged with its `caller`. The backing store is a bounded
 * ring (500 entries), so poll incrementally with `sinceId` (the `id` of the
 * newest entry already seen) rather than refetching; ids are monotonic for the
 * life of the process, which makes a dropped range detectable instead of
 * silent. Live appends also arrive as the `activity` Tauri event
 * (`onActivity`), so the normal pattern is one fetch on mount plus the
 * listener.
 */
export function getActivity(limit?: number, sinceId?: number): Promise<ActivityEntry[]> {
  return invoke('get_activity', { limit: limit ?? null, sinceId: sinceId ?? null });
}

// ---------------------------------------------------------------------------
// MCP bridge control
// ---------------------------------------------------------------------------

export function startMcpBridge(): Promise<void> {
  return invoke('start_mcp_bridge');
}

export function stopMcpBridge(): Promise<void> {
  return invoke('stop_mcp_bridge');
}

// ---------------------------------------------------------------------------
// MCP open-file allowlist
// ---------------------------------------------------------------------------

export function getMcpOpenAllowlist(): Promise<McpOpenAllowlist> {
  return invoke('get_mcp_open_allowlist');
}

export function setMcpOpenAllowlist(dirs: string[], allowAll: boolean): Promise<void> {
  return invoke('set_mcp_open_allowlist', { dirs, allowAll });
}

// ---------------------------------------------------------------------------
// Agent raw-log access
// ---------------------------------------------------------------------------

/**
 * Whether agents reading over the MCP bridge receive raw (un-anonymized) log
 * text. `false` — the default — means every agent-facing raw-line pathway is
 * anonymized, for every session, whatever the pipeline chain contains.
 */
export function getAgentRawAccess(): Promise<boolean> {
  return invoke('get_agent_raw_access');
}

/**
 * Persist the agent raw-access opt-out. This is the only writer: the backend
 * refuses the equivalent call from an agent, and the MCP bridge exposes no
 * write route for it.
 */
export function setAgentRawAccess(enabled: boolean): Promise<void> {
  return invoke('set_agent_raw_access', { enabled });
}

/**
 * Absolute path to the bundled `logtapper-mcp` sidecar, or `null` when there is
 * none — the normal case in dev builds, where the TypeScript server is run
 * directly instead.
 */
export function getMcpSidecarPath(): Promise<string | null> {
  return invoke('get_mcp_sidecar_path');
}

/**
 * The MCP-over-HTTP endpoint the app serves while the bridge is on: its URL
 * when up (`null` when the bridge is off, the build ships no sidecar, or the
 * last start failed), the configured port, and the last start failure's
 * reason. Any harness that speaks Streamable HTTP connects to the URL; the
 * Claude Desktop bundle relays to it.
 */
export function getMcpHttpInfo(): Promise<McpHttpInfo> {
  return invoke('get_mcp_http_info');
}

// ── In-app update ───────────────────────────────────────────────────────────
// Driven from Rust (`commands/app_update.rs`) rather than the updater plugin's
// JS API, so the app's own exit cleanup — killing the MCP sidecar whose exe the
// installer overwrites — runs before the installer takes over.

/**
 * Whether this install is managed by a package manager (currently only
 * Scoop) — the frontend uses this to decide whether to offer the in-app
 * updater at all before ever calling `checkAppUpdate`/`installAppUpdate`.
 */
export function getAppUpdatePolicy(): Promise<AppUpdatePolicy> {
  return invoke('get_app_update_policy');
}

/** Ask the release endpoint for a newer version; `null` when current. The found update is held backend-side for `installAppUpdate`. */
export function checkAppUpdate(): Promise<AppUpdateInfo | null> {
  return invoke('check_app_update');
}

/**
 * Download, verify, install and hand off to the new build. Resolves only on
 * failure paths worth showing (the success path exits this process); a
 * rejected install keeps the update on hand so calling again is a retry.
 */
export function installAppUpdate(onEvent: (event: AppUpdateProgress) => void): Promise<void> {
  const channel = new Channel<AppUpdateProgress>();
  channel.onmessage = onEvent;
  return invoke('install_app_update', { onEvent: channel });
}

/**
 * Change the HTTP port (1024–65535, not the bridge's own). Restarts the server
 * on the new port immediately when the bridge is on; otherwise it applies on
 * the next bridge start. Rejects with the validation message.
 */
export function setMcpHttpPort(port: number): Promise<void> {
  return invoke('set_mcp_http_port', { port });
}

/**
 * The bundled `.mcpb`, or `null` when this build ships none (dev builds stage
 * no resources).
 *
 * `installable` is false when no application is registered to open `.mcpb`
 * files — notably the Microsoft Store build of Claude Desktop, which does not
 * claim the extension. Handing the file to the shell there raises Windows'
 * "How do you want to open this file?" chooser, so callers must offer saving a
 * copy instead.
 */
export function getMcpBundlePath(): Promise<McpBundleInfo | null> {
  return invoke('get_mcp_bundle_path');
}

/** Hand the bundled `.mcpb` to the OS, triggering Claude Desktop's installer. */
export function openMcpBundle(): Promise<void> {
  return invoke('open_mcp_bundle');
}

/** Copy the bundled `.mcpb` to `dest` — the fallback when Claude Desktop is absent. */
export function saveMcpBundle(dest: string): Promise<void> {
  return invoke('save_mcp_bundle', { dest });
}

// ---------------------------------------------------------------------------
// Shared focus context + agent navigation requests (B1)
// ---------------------------------------------------------------------------

/**
 * Set (non-`null` input) or clear (`null`) the shared focus context — an
 * explicit "ask about this" handoff between the UI and an agent, distinct
 * from `setFocusedSession` (which pane's session the UI has open). Returns
 * the stamped context that was stored, or `null` when clearing. `setBy`/`ts`
 * are always stamped by the backend, never taken from `input`.
 */
export function setFocus(input: FocusContextInput | null): Promise<FocusContext | null> {
  return invoke('set_focus', { input });
}

/** Read the current focus context, or `null` when nothing is focused. */
export function getFocus(): Promise<FocusContext | null> {
  return invoke('get_focus');
}

/**
 * Exercise the identical path an agent's `POST /mcp/navigate` uses: validates
 * the session, journals `nav.request`, and emits `navigate-request`. Never
 * applies the jump itself — the UI decides whether to apply it immediately or
 * hold it for confirmation.
 */
export function requestNavigation(input: NavRequestInput): Promise<NavRequest> {
  return invoke('request_navigation', { input });
}

// ---------------------------------------------------------------------------
// User theme storage (B2)
// ---------------------------------------------------------------------------

/** List every stored user theme (slug/name/base only — call `readTheme` for the full token map). */
export function listThemes(): Promise<ThemeSummary[]> {
  return invoke('list_themes');
}

/** Read one stored theme by slug. Rejects with a `NOT_FOUND`-style message for an unknown slug. */
export function readTheme(slug: string): Promise<UserTheme> {
  return invoke('read_theme', { slug });
}

/**
 * Create or replace a stored theme. Ui-only on the backend — there is no
 * corresponding write route over the MCP bridge; an agent's write is always
 * refused.
 */
export function writeTheme(slug: string, theme: UserTheme): Promise<void> {
  return invoke('write_theme', { slug, theme });
}

/** Delete a stored theme by slug. Ui-only on the backend, same as `writeTheme`. */
export function deleteTheme(slug: string): Promise<void> {
  return invoke('delete_theme', { slug });
}

// ---------------------------------------------------------------------------
// External links (tauri-plugin-opener)
// ---------------------------------------------------------------------------

/**
 * Hand a URL to the OS default handler (browser, mail client).
 *
 * The one command wrapper here that is not one of our own `#[tauri::command]`s:
 * it targets `tauri-plugin-opener`'s `open_url`, registered in `lib.rs` and
 * scoped in `capabilities/default.json` to `http`/`https`/`mailto` only — any
 * other scheme is refused by the backend scope check, so this rejects rather
 * than opening it. `plugin:opener|open_url` with an `{ url, with }` payload is
 * the plugin's IPC contract; `@tauri-apps/plugin-opener`'s `openUrl()` is the
 * same one-line `invoke` and is not a dependency of this project.
 *
 * Callers should go through `bridge/externalLinks.ts` rather than calling this
 * directly — that is where the scheme allow-list lives on the frontend side.
 */
export function openExternalUrl(url: string): Promise<void> {
  return invoke('plugin:opener|open_url', { url });
}
