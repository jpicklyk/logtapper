/**
 * Per-tool display title and behaviour hints (MCP tool annotations).
 *
 * Clients use the hints to decide which calls need a permission prompt, so a
 * read of the session list is not treated like a tool that deletes a
 * workspace. They are hints for the client's UI, never a security boundary —
 * what an agent may actually do is decided in the backend's
 * `services::policy`.
 *
 * Many tools take an `action` argument. Annotations are per tool, not per
 * action, so a multi-action tool is annotated for its most consequential
 * action: one `delete` makes the whole tool `destructiveHint: true`.
 *
 * `registerTools` refuses to register a tool with no entry here, and
 * `routes.test.ts` checks the table and the registered tools match exactly.
 */

import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

export interface ToolMeta {
  title: string;
  annotations: ToolAnnotations;
}

/** Only reads state. Everything stays on this machine. */
const READ: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };

/** Changes state, but only by adding or by replacing something with itself. */
const WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

/** Same as `WRITE`, and repeating the call with the same arguments changes nothing more. */
const WRITE_IDEMPOTENT: ToolAnnotations = { ...WRITE, idempotentHint: true };

/** At least one action deletes or overwrites something. */
const DESTRUCTIVE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

export const TOOL_META: Record<string, ToolMeta> = {
  // ── Read-only ──────────────────────────────────────────────────────────
  logtapper_get_status: { title: "Get LogTapper status", annotations: READ },
  logtapper_list_sessions: { title: "List log sessions", annotations: READ },
  logtapper_get_metadata: { title: "Get session metadata", annotations: READ },
  logtapper_get_sections: { title: "List bugreport sections", annotations: READ },
  logtapper_section_at: { title: "Find section at line", annotations: READ },
  logtapper_query: { title: "Sample log lines", annotations: READ },
  logtapper_search: { title: "Search log lines", annotations: READ },
  logtapper_search_with_context: { title: "Search log lines with context", annotations: READ },
  logtapper_get_lines_around: { title: "Get lines around a line", annotations: READ },
  logtapper_get_pipeline_results: { title: "Get pipeline results", annotations: READ },
  logtapper_get_events: { title: "Get state tracker events", annotations: READ },
  logtapper_get_processor_detail: { title: "Get processor result detail", annotations: READ },
  logtapper_get_state_at_line: { title: "Get tracker state at line", annotations: READ },
  logtapper_get_correlations: { title: "Get correlation events", annotations: READ },
  logtapper_get_processor_definitions: { title: "Get processor definitions", annotations: READ },
  logtapper_get_insights: { title: "Get pipeline insights", annotations: READ },
  logtapper_chart: { title: "Get chart data", annotations: READ },
  logtapper_timeline: { title: "Get timeline series", annotations: READ },
  logtapper_settings: { title: "Read LogTapper settings", annotations: READ },
  logtapper_activity: { title: "Read activity journal", annotations: READ },
  logtapper_themes: { title: "Read user themes", annotations: READ },

  // ── Additive or self-replacing writes ──────────────────────────────────
  logtapper_run_pipeline: { title: "Run analysis pipeline", annotations: WRITE_IDEMPOTENT },
  logtapper_open_file: { title: "Open log file", annotations: WRITE },
  // create / info / lines / cancel / close — only ever touches scans it created.
  logtapper_filters: { title: "Manage filter scans", annotations: WRITE },
  // devices / start / status / events / stop / save
  logtapper_stream: { title: "Manage ADB log stream", annotations: WRITE },
  // get / set / clear
  logtapper_focus: { title: "Manage focus context", annotations: WRITE_IDEMPOTENT },
  logtapper_navigate: { title: "Navigate the LogTapper UI", annotations: WRITE_IDEMPOTENT },

  // ── At least one deleting or overwriting action ────────────────────────
  // list / create / update / delete
  logtapper_bookmarks: { title: "Manage bookmarks", annotations: DESTRUCTIVE },
  // list / get / publish / update / delete / export (export writes a file)
  logtapper_analyses: { title: "Manage analyses", annotations: DESTRUCTIVE },
  // list / create / cancel
  logtapper_watches: { title: "Manage watches", annotations: DESTRUCTIVE },
  // get / set / add / remove — `set` replaces the chain wholesale
  logtapper_chain: { title: "Edit processor chain", annotations: DESTRUCTIVE },
  logtapper_close_session: { title: "Close log session", annotations: { ...DESTRUCTIVE, idempotentHint: true } },
  // list / current / load / save / autosave / rename / delete
  logtapper_workspace: { title: "Manage workspaces", annotations: DESTRUCTIVE },
  // info / run — `run` writes a bundle to a caller-chosen path
  logtapper_export: { title: "Export sessions", annotations: DESTRUCTIVE },
  // install / uninstall / packs
  logtapper_processors: { title: "Manage installed processors", annotations: DESTRUCTIVE },
  // sources / fetch / updates / install / update_all — fetches indexes and
  // processors from the configured marketplace sources over the network.
  logtapper_marketplace: {
    title: "Browse and install from marketplace",
    annotations: { ...DESTRUCTIVE, openWorldHint: true },
  },
};
