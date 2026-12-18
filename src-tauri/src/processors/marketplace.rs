//! Schema contract types for the processor marketplace.
//!
//! The `schema:` section in processor YAML declares emission fields
//! and MCP agent exposure (signals, summaries). These types parse
//! and hold that contract at install time.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

// ---------------------------------------------------------------------------
// Source configuration types
// ---------------------------------------------------------------------------

fn default_git_ref() -> String {
    "main".to_string()
}

/// Bug ee4ddb0b: two defects, both fixed here.
///
/// 1. This struct previously had no `rename_all = "camelCase"`, unlike every
///    other IPC struct, so the wire was `auto_update` / `last_checked` while
///    `src-shared/bridge/types.ts::Source` was hand-written against
///    `autoUpdate` / `lastChecked`. `autoUpdate` silently dropped to `false`
///    on every `add_source` call (masked by `#[serde(default)]`) and
///    `lastChecked` never round-tripped back to the UI.
/// 2. `source_type` was a plain (non-flattened) field renamed to `"type"`,
///    so it serialized as a *nested* object — `{"type": {"type": "github",
///    "repo": ..., "git_ref": ...}}` — instead of the flat `{"type": "github",
///    "repo": ..., "ref": ...}` `types.ts::Source` already modeled.
///    `#[serde(flatten)]` merges `SourceType`'s own internally-tagged fields
///    (its `tag = "type"` already supplies the outer `"type"` key) directly
///    onto `Source`.
///
/// The `alias` attributes below let a `sources.json` written by the old
/// snake_case, nested-`type` wire format still deserialize — see
/// `old_format_sources_json_still_loads`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    pub name: String,
    #[serde(flatten)]
    #[ts(flatten)]
    pub source_type: SourceType,
    pub enabled: bool,
    #[serde(default, alias = "auto_update")]
    pub auto_update: bool,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "last_checked")]
    #[ts(optional)]
    pub last_checked: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "lowercase")]
// Renamed for the TS surface only: `src-shared/bridge/types.ts` already exports a
// `SourceType` — the *log* source union mirroring `core::session::SourceType`.
// Two unrelated types cannot share a name in the generated barrel.
#[ts(rename = "MarketplaceSourceType")]
pub enum SourceType {
    Github {
        repo: String,
        /// Bug ee4ddb0b: renamed `git_ref` -> `ref` on the wire to match the
        /// flat `{type, repo, ref, path}` shape `types.ts::Source` already
        /// modeled (and to avoid the confusing `gitRef` a bare
        /// `rename_all = "camelCase"` on this enum would have produced). The
        /// `alias` lets an old-format `sources.json` (`git_ref`) still load.
        #[serde(default = "default_git_ref", rename = "ref", alias = "git_ref")]
        git_ref: String,
    },
    Local {
        path: String,
    },
}

// ---------------------------------------------------------------------------
// Marketplace index v2 types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct MarketplaceIndex {
    pub name: String,
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub owner: Option<MarketplaceOwner>,
    pub processors: Vec<MarketplaceEntry>,
    #[serde(default)]
    pub packs: Vec<MarketplacePackEntry>,
}

/// Marketplace index entry for a processor pack.
#[derive(Debug, Clone, Deserialize, Serialize, TS)]
pub struct MarketplacePackEntry {
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub description: Option<String>,
    pub path: String,
    pub tags: Vec<String>,
    pub sha256: String,
    #[serde(default)]
    pub category: Option<String>,
    /// Processor IDs that belong to this pack.
    pub processor_ids: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct MarketplaceOwner {
    pub name: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct MarketplaceEntry {
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub description: Option<String>,
    pub path: String,
    pub tags: Vec<String>,
    pub sha256: String,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub license: Option<String>,
    #[serde(default)]
    pub processor_type: Option<String>,
    #[serde(default)]
    pub source_types: Vec<String>,
    #[serde(default)]
    pub deprecated: bool,
}

/// Top-level schema contract parsed from the `schema:` YAML section.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SchemaContract {
    /// Which log source types this processor targets.
    #[serde(default)]
    pub source_types: Vec<String>,

    /// Declared emission fields with name, type, and description.
    #[serde(default)]
    pub emissions: Vec<EmissionSchema>,

    /// MCP exposure configuration (summary template + signals).
    #[serde(default)]
    pub mcp: Option<McpSchema>,
}

/// A declared emission field.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EmissionSchema {
    pub name: String,
    /// Semantic type: "int", "float", "string", "bool".
    #[serde(rename = "type", default)]
    pub field_type: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

/// MCP agent exposure configuration.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpSchema {
    /// Summary template with `{{var_name}}` placeholders rendered from vars.
    #[serde(default)]
    pub summary: Option<McpSummary>,
    /// Per-emission or aggregate signals with severity classification.
    #[serde(default)]
    pub signals: Vec<SignalDef>,
}

/// Summary template for MCP responses.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpSummary {
    /// Mustache-style template: `"{{sample_count}} heap samples. Peak: {{peak_heap_pct}}%."`.
    pub template: String,
    /// Var names to include in the summary. If empty, all vars are available.
    #[serde(default)]
    pub include_vars: Vec<String>,
}

/// Severity classification for MCP signals.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Critical,
    Warning,
    #[default]
    Info,
}

/// Signal type: per-emission or aggregate (computed from vars).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SignalType {
    #[default]
    Emission,
    Aggregate,
}

/// A signal definition for MCP agent consumption.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SignalDef {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    /// Severity classification.
    #[serde(default)]
    pub severity: Severity,
    /// Condition expression evaluated against emission fields (e.g. "heap_pct >= 90").
    #[serde(default)]
    pub condition: Option<String>,
    /// Pre-parsed condition state, populated by `SchemaContract::prepare_conditions()`.
    /// Skipped during serialization — in-memory only. `None` means conditions
    /// have not been prepared yet; after preparation this is always `Some`.
    #[serde(skip)]
    pub parsed_condition: Option<super::signals::ParsedCondition>,
    /// Emission fields to include in signal output.
    #[serde(default)]
    pub fields: Vec<String>,
    /// Display format with `{{field}}` placeholders.
    #[serde(default)]
    pub format: Option<String>,
    /// Per-emission (default) or aggregate (computed from vars).
    #[serde(rename = "type", default)]
    pub signal_type: SignalType,
}

impl SchemaContract {
    /// Pre-parse signal conditions into ASTs for efficient repeated evaluation.
    /// Called once at install/load time so `h_insights` skips parsing on every call.
    ///
    /// A signal with no `condition` string is recorded as `ParsedCondition::Always`
    /// (fires on every emission/aggregate check, unchanged from before). A signal
    /// whose `condition` string fails to parse is recorded as `ParsedCondition::Never`
    /// so it can never fire — this must NOT be silently dropped back to "no condition",
    /// which would make a malformed condition (e.g. a typo like `1_000`) behave as
    /// always-true instead of never-true. See `signals::eval_parsed_condition()`.
    pub fn prepare_conditions(&mut self) {
        use super::signals::{parse_condition, ParsedCondition};
        if let Some(ref mut mcp) = self.mcp {
            for signal in &mut mcp.signals {
                signal.parsed_condition = Some(match &signal.condition {
                    None => ParsedCondition::Always,
                    Some(cond_str) => match parse_condition(cond_str) {
                        Ok(None) => ParsedCondition::Always,
                        Ok(Some(expr)) => ParsedCondition::Expr(expr),
                        Err(e) => {
                            log::warn!(
                                "[marketplace] signal '{}' has malformed condition {cond_str:?}: {e} — it will never fire",
                                signal.name
                            );
                            ParsedCondition::Never
                        }
                    },
                });
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Provenance fields (stored in persisted YAML, not in schema contract)
// ---------------------------------------------------------------------------

/// Provenance metadata stored as underscore-prefixed fields in persisted YAML.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Provenance {
    #[serde(rename = "_source", default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(rename = "_installed_version", default, skip_serializing_if = "Option::is_none")]
    pub installed_version: Option<String>,
    #[serde(rename = "_installed_at", default, skip_serializing_if = "Option::is_none")]
    pub installed_at: Option<String>,
    #[serde(rename = "_sha256", default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    /// Who installed this processor: `"ui"` or `"agent:<client>"`. `None` for
    /// a processor persisted before this field existed.
    #[serde(rename = "_installed_by", default, skip_serializing_if = "Option::is_none")]
    pub installed_by: Option<String>,
}

// ---------------------------------------------------------------------------
// Namespace helpers
// ---------------------------------------------------------------------------

/// The separator used in qualified processor IDs: `id@source`.
pub const NAMESPACE_SEP: char = '@';

/// On-disk filename replacement for `@` (Windows filesystem safety).
pub const NAMESPACE_DISK_ESC: &str = "__at__";

/// Namespace prefix for session-scoped processors imported from .lts files.
/// IDs take the form `{bare_id}@lts-{session_uuid}`.
pub const LTS_NS_PREFIX: &str = "lts-";

/// Returns `true` if the qualified ID is a session-scoped .lts processor.
pub fn is_lts_scoped(qid: &str) -> bool {
    let (_, ns) = split_qualified_id(qid);
    ns.is_some_and(|n| n.starts_with(LTS_NS_PREFIX))
}

/// Category taxonomy — standardized values for `meta.category`.
pub const CATEGORIES: &[&str] = &[
    "memory", "network", "battery", "process", "storage",
    "security", "system", "privacy", "performance", "vendor",
];

/// Validate that a bare processor ID (without source qualifier) does not
/// contain the namespace separator `@`, path separators, traversal
/// sequences, or otherwise resemble a filesystem path.
///
/// This is the primary defense against path traversal / arbitrary-file-write:
/// the validated ID is later escaped by `id_to_filename()` and joined onto
/// the app's `processors/` directory to form the on-disk YAML path, so it
/// must never be able to name a file outside that directory.
pub fn validate_processor_id(id: &str) -> Result<(), String> {
    if id.contains(NAMESPACE_SEP) {
        return Err(format!(
            "Processor ID '{id}' must not contain '{NAMESPACE_SEP}' — that character is reserved for namespace qualification (id@source)"
        ));
    }
    if id.is_empty() {
        return Err("Processor ID must not be empty".to_string());
    }
    if id.contains('/') || id.contains('\\') {
        return Err(format!(
            "Processor ID '{id}' must not contain path separators ('/' or '\\\\')"
        ));
    }
    if id.contains("..") {
        return Err(format!(
            "Processor ID '{id}' must not contain '..'"
        ));
    }
    if id.starts_with('~') {
        return Err(format!(
            "Processor ID '{id}' must not start with '~'"
        ));
    }
    // Reject drive-letter / absolute-path patterns such as "C:" or "C:\foo".
    let bytes = id.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(format!(
            "Processor ID '{id}' must not look like an absolute path"
        ));
    }
    if id.chars().any(char::is_control) {
        return Err(format!(
            "Processor ID '{id}' must not contain control characters"
        ));
    }
    Ok(())
}

/// Build a qualified ID: `{id}@{source}`.
pub fn qualified_id(id: &str, source: &str) -> String {
    format!("{id}{NAMESPACE_SEP}{source}")
}

/// Split a qualified ID into `(bare_id, Some(source))` or `(id, None)`.
pub fn split_qualified_id(qid: &str) -> (&str, Option<&str>) {
    match qid.rsplit_once(NAMESPACE_SEP) {
        Some((id, source)) => (id, Some(source)),
        None => (qid, None),
    }
}

/// Non-`.lts`-scoped keys in `store` whose bare id equals `id`, used by both
/// [`resolve_processor_id`] and [`resolve_processor_id_checked`] so their
/// notions of "what matches" cannot drift apart.
fn bare_id_matches<'a, V>(
    store: &'a std::collections::HashMap<String, V>,
    id: &str,
) -> Vec<&'a String> {
    store
        .keys()
        .filter(|key| {
            let (bare, ns) = split_qualified_id(key);
            bare == id && !ns.is_some_and(|n| n.starts_with(LTS_NS_PREFIX))
        })
        .collect()
}

/// Resolve a processor ID that may be bare (e.g. `"wifi-state"`) or already
/// qualified (e.g. `"wifi-state@official"`). Tries exact key match first,
/// then scans for `{bare_id}@*`.
///
/// **Deterministic tie-break:** if the bare id matches more than one
/// installed source (e.g. `wifi-state@official` and `wifi-state@my-team`),
/// resolution previously iterated a `HashMap`'s keys and returned whichever
/// one the (unspecified) iteration order produced first — nondeterministic
/// across runs and even across calls in the same run. This now sorts the
/// matches and returns the lexicographically smallest qualified id
/// (`{bare}@{source}`), so the same store always resolves the same way.
///
/// This tie-break exists so every existing caller of this exact signature
/// (several go through `Option<String>` today, e.g. the MCP bridge) keeps
/// compiling and gets deterministic behavior for free. It still silently
/// picks a winner, though — callers that should instead reject an ambiguous
/// bare id outright (surfacing it to the user rather than guessing) should
/// use [`resolve_processor_id_checked`], e.g. `run_pipeline`'s processor
/// resolution in `commands/pipeline.rs`.
pub fn resolve_processor_id<V>(store: &std::collections::HashMap<String, V>, id: &str) -> Option<String> {
    if store.contains_key(id) {
        return Some(id.to_string());
    }
    let mut matches = bare_id_matches(store, id);
    matches.sort();
    matches.into_iter().next().cloned()
}

/// Like [`resolve_processor_id`], but reports ambiguity instead of silently
/// applying the tie-break: if the bare id matches more than one installed
/// source, returns `Err` describing every match rather than picking one.
///
/// Prefer this over `resolve_processor_id` at call sites where resolving to
/// the "wrong" one of two same-named processors would be a correctness
/// problem worth surfacing (e.g. before running a pipeline against installed
/// processors) rather than a UX nuisance to paper over with a tie-break.
pub fn resolve_processor_id_checked<V>(
    store: &std::collections::HashMap<String, V>,
    id: &str,
) -> Result<Option<String>, String> {
    if store.contains_key(id) {
        return Ok(Some(id.to_string()));
    }
    let mut matches = bare_id_matches(store, id);
    match matches.len() {
        0 => Ok(None),
        1 => Ok(Some(matches.remove(0).clone())),
        _ => {
            matches.sort();
            let candidates = matches
                .iter()
                .map(|s| s.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            Err(format!(
                "Processor id '{id}' is ambiguous — it matches multiple installed sources: {candidates}. Use a qualified id (id@source) to disambiguate."
            ))
        }
    }
}

/// Escape a processor ID for use as a filename on disk.
/// Replaces `@` with `__at__` for Windows filesystem compatibility.
pub fn id_to_filename(id: &str) -> String {
    id.replace(NAMESPACE_SEP, NAMESPACE_DISK_ESC)
}

/// Defense-in-depth: verify a filename derived from a processor ID (typically
/// the output of `id_to_filename()`, including qualified `id@source` forms
/// that `validate_processor_id()` does not see directly) contains no path
/// separators, traversal sequences, or control characters before it is
/// joined onto the on-disk `processors/` directory.
///
/// `validate_processor_id()` is the primary defense for bare IDs parsed from
/// YAML; this is a last-line-of-defense check at the actual filesystem join
/// sites, since some callers (marketplace install, auto-update) build the
/// on-disk filename from a qualified ID that is assembled outside that path.
pub fn ensure_filename_safe(filename: &str) -> Result<(), String> {
    if filename.is_empty()
        || filename.contains('/')
        || filename.contains('\\')
        || filename.contains("..")
        || filename.chars().any(char::is_control)
    {
        return Err(format!(
            "Refusing to write processor file with unsafe name derived from ID: '{filename}'"
        ));
    }
    Ok(())
}

/// Reverse the filename escaping to recover the original processor ID.
pub fn filename_to_id(filename: &str) -> String {
    filename.replace(NAMESPACE_DISK_ESC, &NAMESPACE_SEP.to_string())
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_id_rejects_at_sign() {
        assert!(validate_processor_id("system-server-heap").is_ok());
        assert!(validate_processor_id("__pii_anonymizer").is_ok());
        assert!(validate_processor_id("heap@official").is_err());
        assert!(validate_processor_id("").is_err());
    }

    #[test]
    fn validate_id_rejects_path_traversal() {
        assert!(validate_processor_id("../../evil").is_err());
        assert!(validate_processor_id("..\\..\\evil").is_err());
        assert!(validate_processor_id("a/b").is_err());
        assert!(validate_processor_id("a\\b").is_err());
        assert!(validate_processor_id("C:/Users/x/foo").is_err());
        assert!(validate_processor_id("/etc/passwd").is_err());
    }

    #[test]
    fn validate_id_accepts_legitimate_ids() {
        // validate_processor_id operates on the *bare* ID (see doc comment on
        // is_lts_scoped / from_yaml call site) — qualified `id@source` forms
        // are assembled separately via qualified_id() and are never passed
        // to this function directly, so '@' remains rejected by design.
        assert!(validate_processor_id("wifi-state").is_ok());
        assert!(validate_processor_id("system-server-heap").is_ok());
    }

    #[test]
    fn ensure_filename_safe_rejects_traversal_and_separators() {
        assert!(ensure_filename_safe("../../evil").is_err());
        assert!(ensure_filename_safe("a/b").is_err());
        assert!(ensure_filename_safe("a\\b").is_err());
        assert!(ensure_filename_safe("").is_err());
    }

    #[test]
    fn ensure_filename_safe_accepts_escaped_qualified_id() {
        // id_to_filename() output for a legitimate qualified id.
        let filename = id_to_filename("wifi-state@official");
        assert!(ensure_filename_safe(&filename).is_ok());
    }

    #[test]
    fn qualified_id_roundtrip() {
        let qid = qualified_id("system-server-heap", "official");
        assert_eq!(qid, "system-server-heap@official");
        let (id, source) = split_qualified_id(&qid);
        assert_eq!(id, "system-server-heap");
        assert_eq!(source, Some("official"));
    }

    #[test]
    fn split_unqualified_id() {
        let (id, source) = split_qualified_id("system-server-heap");
        assert_eq!(id, "system-server-heap");
        assert_eq!(source, None);
    }

    #[test]
    fn filename_escaping_roundtrip() {
        let id = "system-server-heap@official";
        let filename = id_to_filename(id);
        assert_eq!(filename, "system-server-heap__at__official");
        assert!(!filename.contains('@'));
        let recovered = filename_to_id(&filename);
        assert_eq!(recovered, id);
    }

    #[test]
    fn parse_schema_contract() {
        let yaml = r#"
source_types: ["logcat"]
emissions:
  - name: heap_pct
    type: int
    description: "Java heap usage percentage"
mcp:
  summary:
    template: "{{sample_count}} heap samples. Peak: {{peak_heap_pct}}%."
    include_vars: [sample_count, peak_heap_pct]
  signals:
    - name: heap_critical
      severity: critical
      condition: "heap_pct >= 90"
      fields: [heap_pct, heap_used, heap_max]
      format: "Heap at {{heap_pct}}% ({{heap_used}}/{{heap_max}} MB)"
"#;
        let schema: SchemaContract = serde_yaml::from_str(yaml).unwrap();
        assert_eq!(schema.source_types, vec!["logcat"]);
        assert_eq!(schema.emissions.len(), 1);
        assert_eq!(schema.emissions[0].name, "heap_pct");
        let mcp = schema.mcp.unwrap();
        assert!(mcp.summary.is_some());
        assert_eq!(mcp.signals.len(), 1);
        assert_eq!(mcp.signals[0].name, "heap_critical");
        assert_eq!(mcp.signals[0].severity, Severity::Critical);
    }

    #[test]
    fn parse_empty_schema() {
        let yaml = "source_types: []\n";
        let schema: SchemaContract = serde_yaml::from_str(yaml).unwrap();
        assert!(schema.emissions.is_empty());
        assert!(schema.mcp.is_none());
    }

    #[test]
    fn parse_marketplace_index_with_packs() {
        // Test that MarketplaceIndex correctly deserializes a JSON with both processors and packs arrays
        let json = r#"{
            "name": "test",
            "version": 2,
            "processors": [
                {"id": "wifi-state", "name": "WiFi State", "version": "1.0.0", "path": "processors/wifi_state.yaml", "tags": ["wifi"], "sha256": "", "deprecated": false}
            ],
            "packs": [
                {"id": "wifi-pack", "name": "WiFi Pack", "version": "1.0.0", "path": "packs/wifi.pack.yaml", "tags": ["wifi"], "sha256": "", "processor_ids": ["wifi-state"]}
            ]
        }"#;
        let index: MarketplaceIndex = serde_json::from_str(json).expect("should parse");
        assert_eq!(index.processors.len(), 1);
        assert_eq!(index.packs.len(), 1);
        assert_eq!(index.packs[0].id, "wifi-pack");
        assert_eq!(index.packs[0].processor_ids, vec!["wifi-state"]);
    }

    #[test]
    fn parse_marketplace_index_without_packs() {
        // Backward compatibility: packs array is optional (serde default)
        let json = r#"{
            "name": "test",
            "version": 2,
            "processors": [
                {"id": "wifi-state", "name": "WiFi State", "version": "1.0.0", "path": "processors/wifi_state.yaml", "tags": ["wifi"], "sha256": "", "deprecated": false}
            ]
        }"#;
        let index: MarketplaceIndex = serde_json::from_str(json).expect("should parse");
        assert_eq!(index.processors.len(), 1);
        assert!(index.packs.is_empty());
    }

    #[test]
    fn marketplace_pack_entry_fields() {
        let json = r#"{
            "id": "telephony-suite",
            "name": "Telephony Suite",
            "version": "1.0.0",
            "description": "All telephony processors",
            "path": "packs/telephony-suite.pack.yaml",
            "tags": ["telephony", "cellular"],
            "sha256": "",
            "category": "telephony",
            "processor_ids": ["cellular-reg", "radio-state", "sim-identity"]
        }"#;
        let entry: MarketplacePackEntry = serde_json::from_str(json).expect("should parse");
        assert_eq!(entry.id, "telephony-suite");
        assert_eq!(entry.category, Some("telephony".to_string()));
        assert_eq!(entry.processor_ids.len(), 3);
    }

    #[test]
    fn parse_bundled_marketplace_json() {
        // Verify the actual marketplace.json in the repo is valid
        let json = include_str!("../../../marketplace/marketplace.json");
        let index: MarketplaceIndex = serde_json::from_str(json).expect("bundled marketplace.json should parse");
        assert!(!index.processors.is_empty(), "should have processors");
        assert!(!index.packs.is_empty(), "should have packs");
        // Verify all pack processor_ids reference existing processor IDs
        let proc_ids: std::collections::HashSet<&str> = index.processors.iter().map(|p| p.id.as_str()).collect();
        for pack in &index.packs {
            for pid in &pack.processor_ids {
                assert!(proc_ids.contains(pid.as_str()), "pack '{}' references unknown processor '{}'", pack.id, pid);
            }
        }
    }

    #[test]
    fn resolve_processor_id_excludes_lts_scoped() {
        let mut store: std::collections::HashMap<String, ()> = std::collections::HashMap::new();
        store.insert("wifi-state@lts-abc-123".to_string(), ());

        // Bare lookup should NOT match lts-scoped entry.
        assert_eq!(resolve_processor_id(&store, "wifi-state"), None);

        // Exact lookup should still work.
        assert_eq!(
            resolve_processor_id(&store, "wifi-state@lts-abc-123"),
            Some("wifi-state@lts-abc-123".to_string())
        );
    }

    #[test]
    fn resolve_processor_id_prefers_non_lts_over_lts() {
        let mut store: std::collections::HashMap<String, ()> = std::collections::HashMap::new();
        store.insert("wifi-state@lts-abc-123".to_string(), ());
        store.insert("wifi-state@official".to_string(), ());

        // Bare lookup should resolve to the non-lts entry.
        assert_eq!(
            resolve_processor_id(&store, "wifi-state"),
            Some("wifi-state@official".to_string())
        );
    }

    #[test]
    fn resolve_processor_id_deterministic_across_duplicate_sources() {
        // Same bare id installed from two non-lts sources — previously this
        // scanned a HashMap's keys and returned whichever the (unspecified)
        // iteration order produced first, which could vary call to call.
        // It must now always resolve to the same (lexicographically
        // smallest) qualified id, regardless of insertion order.
        let mut store_a: std::collections::HashMap<String, ()> = std::collections::HashMap::new();
        store_a.insert("wifi-state@official".to_string(), ());
        store_a.insert("wifi-state@my-team".to_string(), ());

        let mut store_b: std::collections::HashMap<String, ()> = std::collections::HashMap::new();
        store_b.insert("wifi-state@my-team".to_string(), ());
        store_b.insert("wifi-state@official".to_string(), ());

        let resolved_a = resolve_processor_id(&store_a, "wifi-state");
        let resolved_b = resolve_processor_id(&store_b, "wifi-state");
        assert_eq!(resolved_a, resolved_b, "resolution must not depend on insertion/iteration order");
        assert_eq!(resolved_a, Some("wifi-state@my-team".to_string()), "must pick the lexicographically smallest qualified id");
    }

    #[test]
    fn resolve_processor_id_checked_errors_on_ambiguous_bare_id() {
        let mut store: std::collections::HashMap<String, ()> = std::collections::HashMap::new();
        store.insert("wifi-state@official".to_string(), ());
        store.insert("wifi-state@my-team".to_string(), ());

        let result = resolve_processor_id_checked(&store, "wifi-state");
        assert!(result.is_err(), "ambiguous bare id must be reported, not silently resolved");
        let msg = result.unwrap_err();
        assert!(msg.contains("wifi-state@official") && msg.contains("wifi-state@my-team"),
            "error should name every candidate: {msg}");
    }

    #[test]
    fn resolve_processor_id_checked_resolves_unambiguous_bare_id() {
        let mut store: std::collections::HashMap<String, ()> = std::collections::HashMap::new();
        store.insert("wifi-state@official".to_string(), ());
        store.insert("other-proc@official".to_string(), ());

        assert_eq!(
            resolve_processor_id_checked(&store, "wifi-state"),
            Ok(Some("wifi-state@official".to_string()))
        );
        assert_eq!(resolve_processor_id_checked(&store, "no-such-proc"), Ok(None));
        // Exact qualified match still resolves even with duplicates present.
        assert_eq!(
            resolve_processor_id_checked(&store, "wifi-state@official"),
            Ok(Some("wifi-state@official".to_string()))
        );
    }

    #[test]
    fn prepare_conditions_populates_parsed_ast() {
        let yaml = r#"
source_types: ["logcat"]
mcp:
  signals:
    - name: heap_critical
      severity: critical
      condition: "heap_pct >= 90"
      fields: [heap_pct]
    - name: heap_warning
      severity: warning
      condition: "heap_pct >= 80 && heap_pct < 90"
      fields: [heap_pct]
    - name: no_condition
      severity: info
      fields: [heap_pct]
"#;
        let mut schema: SchemaContract = serde_yaml::from_str(yaml).unwrap();
        // Before prepare: all parsed_condition should be None (serde skip)
        let mcp = schema.mcp.as_ref().unwrap();
        assert!(mcp.signals[0].parsed_condition.is_none());
        assert!(mcp.signals[1].parsed_condition.is_none());
        assert!(mcp.signals[2].parsed_condition.is_none());

        schema.prepare_conditions();

        let mcp = schema.mcp.as_ref().unwrap();
        assert!(
            matches!(mcp.signals[0].parsed_condition, Some(super::super::signals::ParsedCondition::Expr(_))),
            "heap_critical should have parsed AST"
        );
        assert!(
            matches!(mcp.signals[1].parsed_condition, Some(super::super::signals::ParsedCondition::Expr(_))),
            "heap_warning should have parsed AST"
        );
        assert!(
            matches!(mcp.signals[2].parsed_condition, Some(super::super::signals::ParsedCondition::Always)),
            "no_condition should be recorded as Always (fires unconditionally), not None"
        );
    }

    /// Regression test for item 2dee8668: a malformed MCP signal condition must
    /// evaluate to "never fires", not "always fires". Before the fix,
    /// `prepare_conditions()` discarded the `Err` from `parse_condition()` and
    /// left `parsed_condition = None`, which `eval_parsed_condition()` treated
    /// as "no condition" (always true) — the opposite of `eval_condition()`'s
    /// fail-closed contract for the same malformed string.
    #[test]
    fn prepare_conditions_malformed_condition_never_fires() {
        use super::super::signals::eval_parsed_condition;

        let yaml = r#"
source_types: ["logcat"]
mcp:
  signals:
    - name: malformed
      severity: warning
      condition: "duration_ms > 1_000"
      fields: [duration_ms]
    - name: no_condition
      severity: info
      fields: [duration_ms]
    - name: valid
      severity: warning
      condition: "duration_ms > 1000"
      fields: [duration_ms]
"#;
        let mut schema: SchemaContract = serde_yaml::from_str(yaml).unwrap();
        schema.prepare_conditions();
        let mcp = schema.mcp.as_ref().unwrap();

        let mut high = std::collections::HashMap::new();
        high.insert("duration_ms".to_string(), serde_json::json!(5000));
        let mut low = std::collections::HashMap::new();
        low.insert("duration_ms".to_string(), serde_json::json!(100));

        // (a) malformed condition ("1_000" fails f64 parsing) must NEVER fire,
        // even though the field value would satisfy the intended comparison.
        assert!(
            !eval_parsed_condition(mcp.signals[0].parsed_condition.as_ref(), &high),
            "malformed condition must never fire"
        );

        // (b) no condition at all must still ALWAYS fire — unchanged behavior.
        assert!(
            eval_parsed_condition(mcp.signals[1].parsed_condition.as_ref(), &high),
            "signal with no condition should always fire"
        );
        assert!(
            eval_parsed_condition(mcp.signals[1].parsed_condition.as_ref(), &low),
            "signal with no condition should always fire regardless of field values"
        );

        // (c) a valid condition must still evaluate correctly both ways.
        assert!(
            eval_parsed_condition(mcp.signals[2].parsed_condition.as_ref(), &high),
            "valid condition should fire when satisfied"
        );
        assert!(
            !eval_parsed_condition(mcp.signals[2].parsed_condition.as_ref(), &low),
            "valid condition should not fire when unsatisfied"
        );
    }

    // -----------------------------------------------------------------------
    // Bug ee4ddb0b — Source camelCase wire fix + old-format migration
    // -----------------------------------------------------------------------

    #[test]
    fn source_serializes_camelcase_with_flat_ref() {
        let source = Source {
            name: "official".to_string(),
            source_type: SourceType::Github {
                repo: "jpicklyk/logtapper".to_string(),
                git_ref: "develop".to_string(),
            },
            enabled: true,
            auto_update: true,
            last_checked: Some("12345Z".to_string()),
        };
        let json: serde_json::Value = serde_json::to_value(&source).unwrap();
        assert_eq!(json["autoUpdate"], serde_json::json!(true));
        assert_eq!(json["lastChecked"], serde_json::json!("12345Z"));
        assert_eq!(json["type"], serde_json::json!("github"));
        assert_eq!(json["repo"], serde_json::json!("jpicklyk/logtapper"));
        assert_eq!(json["ref"], serde_json::json!("develop"));
        // The old snake_case field names must not appear on the wire anymore.
        assert!(json.get("auto_update").is_none());
        assert!(json.get("last_checked").is_none());
        assert!(json.get("git_ref").is_none());
    }

    /// A `sources.json` written by a pre-fix build (snake_case `auto_update` /
    /// `last_checked` / `git_ref`) must still deserialize after this fix, or
    /// every existing user's configured marketplace sources vanish on upgrade.
    #[test]
    fn old_format_sources_json_still_loads() {
        let old_format = r#"[
            {
                "name": "official",
                "type": "github",
                "repo": "jpicklyk/logtapper",
                "git_ref": "main",
                "enabled": true,
                "auto_update": true,
                "last_checked": "99999Z"
            },
            {
                "name": "local-dev",
                "type": "local",
                "path": "/some/path/marketplace",
                "enabled": true,
                "auto_update": false
            }
        ]"#;
        let sources: Vec<Source> = serde_json::from_str(old_format)
            .expect("old snake_case sources.json must still deserialize");
        assert_eq!(sources.len(), 2);
        assert_eq!(sources[0].name, "official");
        assert!(sources[0].auto_update);
        assert_eq!(sources[0].last_checked.as_deref(), Some("99999Z"));
        match &sources[0].source_type {
            SourceType::Github { repo, git_ref } => {
                assert_eq!(repo, "jpicklyk/logtapper");
                assert_eq!(git_ref, "main");
            }
            other => panic!("expected Github, got {other:?}"),
        }
        assert!(!sources[1].auto_update);
        assert_eq!(sources[1].last_checked, None);
    }

    /// The new camelCase wire format must also round-trip (the format any
    /// build after this fix actually writes to disk).
    #[test]
    fn new_format_sources_json_round_trips() {
        let json = r#"[{
            "name": "official",
            "type": "github",
            "repo": "jpicklyk/logtapper",
            "ref": "main",
            "enabled": true,
            "autoUpdate": true,
            "lastChecked": "12345Z"
        }]"#;
        let sources: Vec<Source> = serde_json::from_str(json).expect("new camelCase format must load");
        assert_eq!(sources.len(), 1);
        assert!(sources[0].auto_update);
        assert_eq!(sources[0].last_checked.as_deref(), Some("12345Z"));
    }
}
