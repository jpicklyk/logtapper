use rhai::{Dynamic, Engine, Map as RhaiMap, OptimizationLevel, Scope, AST};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use crate::core::line::LineContext;
use super::bridge::BridgeInput;

/// Emission fields as returned by script execution (Vec of key-value pairs).
pub type EmissionFields = Vec<(String, serde_json::Value)>;

/// Result of a script execution: updated vars, new emissions, and field enrichments.
pub struct ScriptResult {
    pub updated_vars: Dynamic,
    pub emissions: Vec<EmissionFields>,
    /// New or changed fields from the script (delta only).
    /// Empty when the script didn't modify `fields`.
    pub field_enrichments: Vec<(String, serde_json::Value)>,
}

// ---------------------------------------------------------------------------
// ScriptEngine
// ---------------------------------------------------------------------------

/// Wraps a Rhai `Engine` configured with safety limits and an AST cache.
/// One instance lives for the duration of a processor run.
///
/// History population is lazy: instead of copying up to 1000 `LineContext`
/// entries on every invocation, the copy is skipped when the previous
/// invocation did not call `history_get()` or `history_len()`. An
/// `AtomicBool` (`history_accessed`) is set to `true` whenever either
/// function is called and reset to `false` at the start of each `run_script`
/// call after the copy decision is made.
pub struct ScriptEngine {
    engine: Engine,
    ast_cache: Mutex<HashMap<String, AST>>,
    /// Shared history buffer swapped in before each `run_script()` call
    /// (only when `history_accessed` was true on the previous invocation).
    shared_history: Arc<Mutex<Vec<LineContext>>>,
    /// Set to `true` by `history_get`/`history_len` closures to signal that
    /// history was accessed during the last invocation.
    history_accessed: Arc<AtomicBool>,
    /// Persistent scope reused across `run_script()` calls.
    /// On the first call, built from scratch via `build_scope()` and stored here.
    /// On subsequent calls, only `line`, `fields`, and `_emits` are updated in-place;
    /// `vars` persists from the previous execution (accumulates across lines).
    scope: Option<Scope<'static>>,
}

impl ScriptEngine {
    pub fn new() -> Self {
        let shared_history: Arc<Mutex<Vec<LineContext>>> = Arc::new(Mutex::new(Vec::new()));
        let history_accessed: Arc<AtomicBool> = Arc::new(AtomicBool::new(false));
        let mut engine = Engine::new();

        // Safety limits (per spec)
        engine.set_max_operations(1_000_000);
        engine.set_max_string_size(500_000);
        engine.set_max_array_size(100_000);
        engine.set_max_map_size(10_000);
        engine.set_max_call_levels(32);
        engine.set_optimization_level(OptimizationLevel::Simple);

        // Register lazy history access functions.
        // Scripts call history_get(i) to fetch a single entry on demand,
        // and history_len() to get the buffer size. Both functions set
        // `history_accessed` so the next invocation knows to populate
        // `shared_history` (skipping the clone when history is unused).
        let hist_ref = Arc::clone(&shared_history);
        let accessed_ref = Arc::clone(&history_accessed);
        engine.register_fn("history_get", move |idx: i64| -> Dynamic {
            accessed_ref.store(true, Ordering::Relaxed);
            let history = hist_ref.lock().unwrap();
            match history.get(idx as usize) {
                Some(lc) => {
                    let mut m = RhaiMap::new();
                    m.insert("timestamp".into(), Dynamic::from(lc.timestamp));
                    m.insert("level".into(), Dynamic::from(lc.level.to_string()));
                    m.insert("tag".into(), Dynamic::from(lc.tag.to_string()));
                    m.insert("message".into(), Dynamic::from(lc.message.to_string()));
                    m.insert("pid".into(), Dynamic::from(lc.pid as i64));
                    m.insert("tid".into(), Dynamic::from(lc.tid as i64));
                    Dynamic::from(m)
                }
                None => Dynamic::UNIT,
            }
        });

        let hist_ref2 = Arc::clone(&shared_history);
        let accessed_ref2 = Arc::clone(&history_accessed);
        engine.register_fn("history_len", move || -> i64 {
            accessed_ref2.store(true, Ordering::Relaxed);
            hist_ref2.lock().unwrap().len() as i64
        });

        Self {
            engine,
            ast_cache: Mutex::new(HashMap::new()),
            shared_history,
            history_accessed,
            scope: None,
        }
    }

    /// Compile a script (or return cached AST).
    fn compile(&self, src: &str) -> Result<AST, String> {
        let mut cache = self.ast_cache.lock().unwrap();
        if let Some(ast) = cache.get(src) {
            return Ok(ast.clone());
        }
        let ast = self.engine.compile(src).map_err(|e| e.to_string())?;
        cache.insert(src.to_string(), ast.clone());
        Ok(ast)
    }

    /// Execute a script against the given bridge input.
    ///
    /// Returns `(updated_vars_map, new_emissions)`.
    ///
    /// On the first call the full scope is built from `input` (including `vars`
    /// seeded from `VarStore`).  On subsequent calls only `line`, `fields`, and
    /// `_emits` are overwritten; `vars` persists in the scope from the previous
    /// execution so accumulations carry across lines without an extra
    /// build→serialize→deserialize round-trip.
    pub fn run_script(
        &mut self,
        src: &str,
        input: &BridgeInput<'_>,
    ) -> Result<ScriptResult, String> {
        use crate::scripting::bridge::{build_scope, update_scope, drain_emissions, drain_fields};

        let ast = self.compile(src)?;

        // Populate shared_history only when necessary to avoid cloning up to
        // 1000 LineContext entries on every invocation:
        //   - On the first call (`scope` is None), populate unconditionally so
        //     scripts that access history on line 1 get correct results.
        //   - On subsequent calls, only populate when the *previous* invocation
        //     called history_get() or history_len() (flag set by the closures).
        // The flag is reset here so each invocation starts with a clean slate.
        let history_was_accessed = self.history_accessed.swap(false, Ordering::Relaxed);
        let is_first_call = self.scope.is_none();
        if is_first_call || history_was_accessed {
            let mut h = self.shared_history.lock().unwrap();
            h.clear();
            h.extend_from_slice(input.history);
        }

        // Reuse the persistent scope if available; otherwise build from scratch.
        let scope = match self.scope.as_mut() {
            Some(scope) => {
                update_scope(scope, input);
                scope
            }
            None => {
                self.scope = Some(build_scope(input));
                self.scope.as_mut().unwrap()
            }
        };

        // A script's top-level `let`s stay in the scope after it returns. They
        // must go before the next line, or the scope grows with every line and
        // each run gets slower than the last.
        let base_len = scope.len();
        let outcome = self.engine.run_ast_with_scope(scope, &ast);
        if let Err(e) = outcome {
            scope.rewind(base_len);
            return Err(e.to_string());
        }

        let updated_vars = scope
            .get_value::<Dynamic>("vars")
            .unwrap_or(Dynamic::UNIT);

        let emissions = drain_emissions(scope);
        let field_enrichments = drain_fields(scope, input.fields);
        scope.rewind(base_len);

        Ok(ScriptResult { updated_vars, emissions, field_enrichments })
    }
}

impl Default for ScriptEngine {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::line::{LineContext, PipelineContext};
    use crate::processors::vars::VarStore;

    fn line(n: usize) -> LineContext {
        LineContext {
            source_line_num: n,
            tag: Arc::from("T"),
            message: Arc::from("m"),
            raw: Arc::from("m"),
            pid: 0,
            tid: 0,
            timestamp: 0,
            level: crate::core::line::LogLevel::Info,
            source_id: Arc::from("s"),
            fields: Default::default(),
            annotations: vec![],
        }
    }

    fn run(engine: &mut ScriptEngine, src: &str, n: usize) -> Result<ScriptResult, String> {
        let (line, vars, ctx) = (line(n), VarStore::new(&[]), PipelineContext {
            source_type: crate::core::session::SourceType::Logcat,
            source_name: Arc::from("s"),
            is_streaming: false,
            sections: Arc::from([]),
        });
        engine.run_script(
            src,
            &BridgeInput { line: &line, fields: &[], vars: &vars, history: &[], pipeline_ctx: &ctx },
        )
    }

    /// Leftover locals made every line slower than the one before it.
    #[test]
    fn script_locals_do_not_pile_up_while_vars_still_accumulate() {
        let mut engine = ScriptEngine::new();
        let src = r#"let a = 1; let b = a + 1; vars.total = (vars.total ?? 0) + b;"#;
        for n in 0..50 {
            run(&mut engine, src, n).unwrap();
        }
        assert_eq!(engine.scope.as_ref().unwrap().len(), 4, "line, fields, vars, _emits");
        let last = run(&mut engine, src, 50).unwrap();
        let vars = last.updated_vars.cast::<rhai::Map>();
        assert_eq!(vars["total"].as_int().unwrap(), 102);
    }

    #[test]
    fn a_failing_script_leaves_no_locals_behind() {
        let mut engine = ScriptEngine::new();
        for n in 0..5 {
            assert!(run(&mut engine, r#"let a = 1; throw "no";"#, n).is_err());
        }
        assert_eq!(engine.scope.as_ref().unwrap().len(), 4);
    }
}
