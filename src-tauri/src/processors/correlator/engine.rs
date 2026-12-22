//! Correlator engine — matches pairs (or groups) of log events across sources
//! within a configurable time/line window and emits a `CorrelationEvent` when
//! all non-trigger sources have at least one match.

use regex::Regex;
use serde_json::Value as JsonValue;
use std::collections::{HashMap, VecDeque};

use crate::core::line::{LineContext, PipelineContext};
// Arc<str> fields deref to &str, so most comparisons work via deref.
use super::schema::{CorrelatorDef, ExtractField, SourceDef};
use ts_rs::TS;

// ---------------------------------------------------------------------------
// Public output types
// ---------------------------------------------------------------------------

/// A single correlated observation: the trigger event plus the matching context
/// from every other source, all within the configured window.
#[derive(Debug, Clone, serde::Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CorrelationEvent {
    pub trigger_line_num: usize,
    #[ts(type = "number")]
    pub trigger_timestamp: i64,
    pub trigger_source_id: String,
    #[ts(type = "Record<string, unknown>")]
    pub trigger_fields: HashMap<String, JsonValue>,
    /// Raw log line text for the trigger line.
    pub trigger_raw_line: String,
    /// Non-trigger source matches available within the window at trigger time.
    // See the note on `StateTransition::changes`: a `#[ts(type)]` override drops
    // the import ts-rs would have emitted for the named value type.
    #[ts(type = "Record<string, Array<import('./SourceMatchRecord').SourceMatchRecord>>")]
    pub matched_sources: HashMap<String, Vec<ArcSourceMatchRecord>>,
    /// Human-readable message formatted from `CorrelateDef::emit` template.
    pub message: String,
}

/// A single match from a non-trigger source stored in the ring buffer.
#[derive(Debug, Clone, serde::Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SourceMatchRecord {
    pub line_num: usize,
    #[ts(type = "number")]
    pub timestamp: i64,
    #[ts(type = "Record<string, unknown>")]
    pub fields: HashMap<String, JsonValue>,
    /// Raw log line text for this matched source line.
    pub raw_line: String,
}

/// Shared ownership alias used in ring buffers and `CorrelationEvent::matched_sources`.
pub type ArcSourceMatchRecord = std::sync::Arc<SourceMatchRecord>;

// ---------------------------------------------------------------------------
// CorrelatorRun — stateful accumulator for one pass
// ---------------------------------------------------------------------------

/// Most matches kept per source when no `within_lines` bounds them. A trigger
/// that never fires would otherwise keep every match of the run in memory.
const MAX_BUFFERED_MATCHES: usize = 10_000;

pub struct CorrelatorRun<'a> {
    def: &'a CorrelatorDef,
    /// Ring buffers of recent matches per non-trigger source ID.
    source_buffers: HashMap<String, VecDeque<ArcSourceMatchRecord>>,
    /// Emitted correlation events.
    events: Vec<CorrelationEvent>,
    /// Compiled regex cache.
    regex_cache: HashMap<String, Regex>,
    /// Reusable Rhai engine for condition evaluation (avoids per-call allocation).
    rhai_engine: rhai::Engine,
}

impl<'a> CorrelatorRun<'a> {
    pub fn new(def: &'a CorrelatorDef) -> Self {
        let mut source_buffers = HashMap::new();
        for src in &def.sources {
            if src.id != def.correlate.trigger {
                source_buffers.insert(src.id.clone(), VecDeque::new());
            }
        }
        let mut rhai_engine = rhai::Engine::new();
        rhai_engine.set_max_operations(10_000);
        Self {
            def,
            source_buffers,
            events: Vec::new(),
            regex_cache: HashMap::new(),
            rhai_engine,
        }
    }

    /// Create a run seeded with previously saved state for continuous (streaming) processing.
    pub fn new_seeded(def: &'a CorrelatorDef, saved: ContinuousCorrelatorState) -> Self {
        let mut source_buffers = saved.source_buffers;
        // Ensure all non-trigger sources have a buffer entry
        for src in &def.sources {
            if src.id != def.correlate.trigger {
                source_buffers.entry(src.id.clone()).or_default();
            }
        }
        let mut rhai_engine = rhai::Engine::new();
        rhai_engine.set_max_operations(10_000);
        Self {
            def,
            source_buffers,
            events: saved.events,
            regex_cache: HashMap::new(),
            rhai_engine,
        }
    }

    /// Process one log line through all source definitions.
    pub fn process_line(&mut self, line: &LineContext, _pipeline_ctx: &PipelineContext) {
        let trigger_id = self.def.correlate.trigger.clone();

        // Snapshot which source IDs match this line (avoid borrow issues).
        let mut source_matches: Vec<(String, HashMap<String, JsonValue>)> = Vec::new();

        for src in &self.def.sources {
            if let Some(extracted) = self.try_match_source(src, line) {
                source_matches.push((src.id.clone(), extracted));
            }
        }

        // Process matches: non-triggers go into ring buffers; trigger checks correlations.
        for (src_id, fields) in source_matches {
            if src_id != trigger_id {
                let record = std::sync::Arc::new(SourceMatchRecord {
                    line_num: line.source_line_num,
                    timestamp: line.timestamp,
                    fields,
                    raw_line: line.raw.to_string(),
                });
                if let Some(buf) = self.source_buffers.get_mut(&src_id) {
                    buf.push_back(record);
                    // Line numbers only grow, so what is out of the line window
                    // now stays out. Timestamps can jump back (a reboot), so a
                    // time window is only checked when the trigger fires.
                    if let Some(window) = self.def.correlate.within_lines {
                        while buf.front().is_some_and(|r| {
                            line.source_line_num.saturating_sub(r.line_num) > window
                        }) {
                            buf.pop_front();
                        }
                    } else if buf.len() > MAX_BUFFERED_MATCHES {
                        buf.pop_front();
                    }
                }
            } else {
                // This is a trigger match: evict stale entries from all non-trigger buffers,
                // then check if every non-trigger source has at least one match within window.
                let within_lines = self.def.correlate.within_lines;
                let within_ms = self.def.correlate.within_ms;
                let trigger_line = line.source_line_num;
                let trigger_ts = line.timestamp;

                // Evict entries outside the window from all non-trigger buffers.
                for buf in self.source_buffers.values_mut() {
                    buf.retain(|r| {
                        let line_ok = within_lines.map_or(true, |wl| {
                            trigger_line.saturating_sub(r.line_num) <= wl
                        });
                        let ms_ok = within_ms.map_or(true, |wms| {
                            let window_nanos = wms as i64 * 1_000_000;
                            trigger_ts - r.timestamp <= window_nanos
                        });
                        line_ok && ms_ok
                    });
                }

                // Check if all non-trigger sources have at least one match.
                let all_matched = self.source_buffers.values().all(|buf| !buf.is_empty());

                if all_matched && !self.source_buffers.is_empty() {
                    // Collect the best (most recent) match from each non-trigger source.
                    let mut matched_sources: HashMap<String, Vec<ArcSourceMatchRecord>> =
                        HashMap::new();
                    for (sid, buf) in &self.source_buffers {
                        let records: Vec<ArcSourceMatchRecord> = buf.iter().cloned().collect();
                        matched_sources.insert(sid.clone(), records);
                    }

                    // Format the message template.
                    let message = self.format_message(
                        &self.def.correlate.emit.clone(),
                        &trigger_id,
                        &fields,
                        &matched_sources,
                    );

                    self.events.push(CorrelationEvent {
                        trigger_line_num: trigger_line,
                        trigger_timestamp: trigger_ts,
                        trigger_source_id: trigger_id.clone(),
                        trigger_fields: fields,
                        trigger_raw_line: line.raw.to_string(),
                        matched_sources,
                        message,
                    });

                    // Clear non-trigger buffers so subsequent triggers don't
                    // re-match the same records (prevents duplicate events).
                    for buf in self.source_buffers.values_mut() {
                        buf.clear();
                    }
                }
            }
        }
    }

    /// Consume the run and return results.
    pub fn finish(self) -> CorrelatorResult {
        CorrelatorResult {
            guidance: self.def.correlate.guidance.clone(),
            events: self.events,
        }
    }

    /// Non-consuming snapshot for streaming use.
    pub fn current_result(&self) -> CorrelatorResult {
        CorrelatorResult {
            guidance: self.def.correlate.guidance.clone(),
            events: self.events.clone(),
        }
    }

    /// Consume into persistent state for streaming batches.
    pub fn into_continuous_state(self) -> ContinuousCorrelatorState {
        ContinuousCorrelatorState {
            source_buffers: self.source_buffers,
            events: self.events,
        }
    }

    // ── Private helpers ──────────────────────────────────────────────────────

    /// Returns `Some(fields)` if the line passes the source's filter and condition.
    fn try_match_source(
        &mut self,
        src: &SourceDef,
        line: &LineContext,
    ) -> Option<HashMap<String, JsonValue>> {
        // AND-ed filter rules.
        for rule in &src.filter {
            if !crate::processors::filter::rule_matches(&mut self.regex_cache, rule, line, None).matched {
                return None;
            }
        }

        // Extract fields.
        let mut fields = HashMap::new();
        self.apply_extract(&src.extract, line, &mut fields);

        // Optional Rhai condition.
        if let Some(condition) = &src.condition {
            if !self.eval_condition(condition, &fields) {
                return None;
            }
        }

        Some(fields)
    }

    fn apply_extract(
        &mut self,
        fields: &[ExtractField],
        line: &LineContext,
        out: &mut HashMap<String, JsonValue>,
    ) {
        crate::processors::filter::apply_extract_fields(&mut self.regex_cache, fields, line, |name, val| {
            out.insert(name.to_string(), val);
        });
    }

    /// Evaluate a simple Rhai condition expression against extracted fields.
    /// Returns `true` if the expression evaluates to a truthy value.
    /// Returns `false` on evaluation failure (fail-closed — invalid conditions
    /// are rejected at install time, so runtime failures indicate data issues).
    fn eval_condition(&self, condition: &str, fields: &HashMap<String, JsonValue>) -> bool {
        let mut scope = rhai::Scope::new();

        // Push each field into scope.
        for (k, v) in fields {
            match v {
                JsonValue::Number(n) => {
                    if let Some(i) = n.as_i64() {
                        scope.push(k.clone(), i);
                    } else if let Some(f) = n.as_f64() {
                        scope.push(k.clone(), f);
                    }
                }
                JsonValue::Bool(b) => { scope.push(k.clone(), *b); }
                JsonValue::String(s) => { scope.push(k.clone(), s.clone()); }
                _ => {}
            }
        }

        self.rhai_engine.eval_expression_with_scope::<bool>(&mut scope, condition).unwrap_or(false)
    }

    /// Format the emit template by substituting `{{source_id.field_name}}` placeholders.
    fn format_message(
        &self,
        template: &str,
        trigger_id: &str,
        trigger_fields: &HashMap<String, JsonValue>,
        matched_sources: &HashMap<String, Vec<ArcSourceMatchRecord>>,
    ) -> String {
        let mut result = template.to_string();

        // Substitute trigger fields: {{trigger_id.field}}
        for (k, v) in trigger_fields {
            let placeholder = format!("{{{{{trigger_id}.{k}}}}}");
            let replacement = json_val_to_str(v);
            result = result.replace(&placeholder, &replacement);
        }

        // Substitute non-trigger source fields using the most recent match.
        for (sid, records) in matched_sources {
            if let Some(rec) = records.last() {
                for (k, v) in &rec.fields {
                    let placeholder = format!("{{{{{sid}.{k}}}}}");
                    let replacement = json_val_to_str(v);
                    result = result.replace(&placeholder, &replacement);
                }
            }
        }

        result
    }
}

// ---------------------------------------------------------------------------
// CorrelatorResult
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, serde::Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CorrelatorResult {
    /// Optional plain-English guidance from the YAML author, rendered in the panel header.
    pub guidance: Option<String>,
    pub events: Vec<CorrelationEvent>,
}

// ---------------------------------------------------------------------------
// ContinuousCorrelatorState — persisted between ADB streaming batches
// ---------------------------------------------------------------------------

pub struct ContinuousCorrelatorState {
    pub source_buffers: HashMap<String, VecDeque<ArcSourceMatchRecord>>,
    pub events: Vec<CorrelationEvent>,
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn json_val_to_str(v: &JsonValue) -> String {
    match v {
        JsonValue::String(s) => s.clone(),
        JsonValue::Number(n) => n.to_string(),
        JsonValue::Bool(b) => b.to_string(),
        _ => v.to_string(),
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::line::{LogLevel, PipelineContext};
    use crate::processors::correlator::schema::{CorrelateDef, CorrelatorDef, SourceDef};
    use crate::processors::reporter::schema::FilterRule;
    use std::sync::Arc;

    fn make_line(source_line_num: usize, tag: &str, message: &str) -> LineContext {
        LineContext {
            raw: Arc::from(message),
            timestamp: source_line_num as i64 * 1_000_000, // 1ms per line
            level: LogLevel::Info,
            tag: Arc::from(tag),
            pid: 0,
            tid: 0,
            message: Arc::from(message),
            source_id: Arc::from(""),
            source_line_num,
            fields: Default::default(),
            annotations: vec![],
        }
    }

    fn make_def(trigger_id: &str, non_trigger_id: &str) -> CorrelatorDef {
        CorrelatorDef {
            sources: vec![
                SourceDef {
                    id: trigger_id.to_string(),
                    filter: vec![FilterRule::MessageContains {
                        value: "TRIGGER".to_string(),
                    }],
                    extract: vec![],
                    condition: None,
                },
                SourceDef {
                    id: non_trigger_id.to_string(),
                    filter: vec![FilterRule::MessageContains {
                        value: "NON_TRIGGER".to_string(),
                    }],
                    extract: vec![],
                    condition: None,
                },
            ],
            correlate: CorrelateDef {
                trigger: trigger_id.to_string(),
                within_lines: None,
                within_ms: None,
                emit: "correlated".to_string(),
                guidance: None,
            },
            output: Default::default(),
        }
    }

    /// Two consecutive trigger lines should NOT produce duplicate events from
    /// the same non-trigger match.
    #[test]
    fn two_triggers_no_duplicate_events() {
        let def = make_def("trigger_src", "non_trigger_src");
        let ctx = PipelineContext::test_default();
        let mut run = CorrelatorRun::new(&def);

        // Non-trigger line comes in first.
        run.process_line(&make_line(1, "tag", "NON_TRIGGER match"), &ctx);

        // First trigger — should emit one event.
        run.process_line(&make_line(2, "tag", "TRIGGER fire"), &ctx);

        // Second trigger — buffers were cleared; should NOT emit another event.
        run.process_line(&make_line(3, "tag", "TRIGGER fire again"), &ctx);

        let result = run.finish();
        assert_eq!(
            result.events.len(),
            1,
            "Expected exactly 1 correlation event, got {}",
            result.events.len()
        );
    }

    /// A non-trigger match followed by two triggers, then a new non-trigger match
    /// followed by a third trigger should produce exactly 2 events.
    #[test]
    fn second_non_trigger_enables_second_event() {
        let def = make_def("trigger_src", "non_trigger_src");
        let ctx = PipelineContext::test_default();
        let mut run = CorrelatorRun::new(&def);

        // First non-trigger then trigger → 1 event.
        run.process_line(&make_line(1, "tag", "NON_TRIGGER first"), &ctx);
        run.process_line(&make_line(2, "tag", "TRIGGER first"), &ctx);

        // No non-trigger → trigger should not emit.
        run.process_line(&make_line(3, "tag", "TRIGGER second (no match)"), &ctx);

        // New non-trigger then trigger → 1 more event.
        run.process_line(&make_line(4, "tag", "NON_TRIGGER second"), &ctx);
        run.process_line(&make_line(5, "tag", "TRIGGER third"), &ctx);

        let result = run.finish();
        assert_eq!(
            result.events.len(),
            2,
            "Expected exactly 2 correlation events, got {}",
            result.events.len()
        );
    }

    // ── Gap 6: Window eviction ───────────────────────────────────────────────

    fn make_def_with_lines_window(trigger_id: &str, non_trigger_id: &str, within_lines: usize) -> CorrelatorDef {
        CorrelatorDef {
            sources: vec![
                SourceDef {
                    id: trigger_id.to_string(),
                    filter: vec![FilterRule::MessageContains { value: "TRIGGER".to_string() }],
                    extract: vec![],
                    condition: None,
                },
                SourceDef {
                    id: non_trigger_id.to_string(),
                    filter: vec![FilterRule::MessageContains { value: "NON_TRIGGER".to_string() }],
                    extract: vec![],
                    condition: None,
                },
            ],
            correlate: CorrelateDef {
                trigger: trigger_id.to_string(),
                within_lines: Some(within_lines),
                within_ms: None,
                emit: "correlated".to_string(),
                guidance: None,
            },
            output: Default::default(),
        }
    }

    fn make_def_with_ms_window(trigger_id: &str, non_trigger_id: &str, within_ms: u64) -> CorrelatorDef {
        CorrelatorDef {
            sources: vec![
                SourceDef {
                    id: trigger_id.to_string(),
                    filter: vec![FilterRule::MessageContains { value: "TRIGGER".to_string() }],
                    extract: vec![],
                    condition: None,
                },
                SourceDef {
                    id: non_trigger_id.to_string(),
                    filter: vec![FilterRule::MessageContains { value: "NON_TRIGGER".to_string() }],
                    extract: vec![],
                    condition: None,
                },
            ],
            correlate: CorrelateDef {
                trigger: trigger_id.to_string(),
                within_lines: None,
                within_ms: Some(within_ms),
                emit: "correlated".to_string(),
                guidance: None,
            },
            output: Default::default(),
        }
    }

    /// Non-trigger at line 10, trigger at line 20: gap is 10 lines > window of 5 → evicted, no event.
    #[test]
    fn within_lines_evicts_old_matches() {
        let def = make_def_with_lines_window("trigger_src", "non_trigger_src", 5);
        let ctx = PipelineContext::test_default();
        let mut run = CorrelatorRun::new(&def);

        run.process_line(&make_line(10, "tag", "NON_TRIGGER match"), &ctx);
        run.process_line(&make_line(20, "tag", "TRIGGER fire"), &ctx);

        let result = run.finish();
        assert_eq!(result.events.len(), 0, "Expected no event (non-trigger evicted), got {}", result.events.len());
    }

    /// Non-trigger at line 10, trigger at line 14: gap is 4 lines <= window of 5 → event emitted.
    #[test]
    fn within_lines_keeps_recent_matches() {
        let def = make_def_with_lines_window("trigger_src", "non_trigger_src", 5);
        let ctx = PipelineContext::test_default();
        let mut run = CorrelatorRun::new(&def);

        run.process_line(&make_line(10, "tag", "NON_TRIGGER match"), &ctx);
        run.process_line(&make_line(14, "tag", "TRIGGER fire"), &ctx);

        let result = run.finish();
        assert_eq!(result.events.len(), 1, "Expected 1 event (within window), got {}", result.events.len());
    }

    /// Non-trigger at T=0ms, trigger at T+10000ms: gap > window of 5000ms → evicted, no event.
    #[test]
    fn within_ms_evicts_old_matches() {
        let def = make_def_with_ms_window("trigger_src", "non_trigger_src", 5000);
        let ctx = PipelineContext::test_default();
        let mut run = CorrelatorRun::new(&def);

        // make_line sets timestamp = line_num * 1_000_000 (1ms per line)
        // Use explicit timestamps: non-trigger at 0, trigger at 10_000ms (10_000 * 1_000_000 ns)
        let mut non_trigger = make_line(1, "tag", "NON_TRIGGER match");
        non_trigger.timestamp = 0;
        let mut trigger = make_line(2, "tag", "TRIGGER fire");
        trigger.timestamp = 10_000i64 * 1_000_000; // 10000ms in nanos

        run.process_line(&non_trigger, &ctx);
        run.process_line(&trigger, &ctx);

        let result = run.finish();
        assert_eq!(result.events.len(), 0, "Expected no event (non-trigger evicted by ms window), got {}", result.events.len());
    }

    /// Non-trigger at T=0ms, trigger at T+3000ms: gap 3000ms <= window of 5000ms → event emitted.
    #[test]
    fn within_ms_keeps_recent_matches() {
        let def = make_def_with_ms_window("trigger_src", "non_trigger_src", 5000);
        let ctx = PipelineContext::test_default();
        let mut run = CorrelatorRun::new(&def);

        let mut non_trigger = make_line(1, "tag", "NON_TRIGGER match");
        non_trigger.timestamp = 0;
        let mut trigger = make_line(2, "tag", "TRIGGER fire");
        trigger.timestamp = 3_000i64 * 1_000_000; // 3000ms in nanos

        run.process_line(&non_trigger, &ctx);
        run.process_line(&trigger, &ctx);

        let result = run.finish();
        assert_eq!(result.events.len(), 1, "Expected 1 event (within ms window), got {}", result.events.len());
    }

    #[test]
    fn matches_do_not_pile_up_while_the_trigger_never_fires() {
        let ctx = PipelineContext::test_default();
        for (within_lines, kept) in [(Some(100), 101), (None, MAX_BUFFERED_MATCHES)] {
            let mut def = make_def("effect", "cause");
            def.sources[0].filter = vec![FilterRule::MessageContains { value: "FIRE".to_string() }];
            def.correlate.within_lines = within_lines;
            let mut run = CorrelatorRun::new(&def);
            let last = MAX_BUFFERED_MATCHES + 500;
            for n in 0..=last {
                run.process_line(&make_line(n, "T", "NON_TRIGGER"), &ctx);
            }
            assert_eq!(run.source_buffers["cause"].len(), kept, "{within_lines:?}");
            run.process_line(&make_line(last + 1, "T", "FIRE"), &ctx);
            let matched = &run.finish().events[0].matched_sources["cause"];
            assert_eq!(matched.last().unwrap().line_num, last);
        }
    }
}
