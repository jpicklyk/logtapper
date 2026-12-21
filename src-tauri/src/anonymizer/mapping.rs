use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};

use super::detectors::PiiCategory;

// ---------------------------------------------------------------------------
// Session-scoped mappings — never persisted
// ---------------------------------------------------------------------------

/// Holds all live PII → token mappings for a single analysis session.
/// Thread-safe via an internal `Mutex` so it can be shared across pipeline
/// threads without wrapping in an outer `Arc<Mutex<...>>`.
pub struct PiiMappings {
    /// raw_value → replacement token  (e.g. "user@foo.com" → "<EMAIL-3>")
    forward: Mutex<HashMap<String, String>>,
    /// replacement token → raw_value  (used for reversible mode)
    reverse: Mutex<HashMap<String, String>>,
    /// Per-category counters so we get stable sequential numbering.
    counters: Mutex<HashMap<PiiCategory, usize>>,
}

impl PiiMappings {
    pub fn new() -> Self {
        Self {
            forward: Mutex::new(HashMap::new()),
            reverse: Mutex::new(HashMap::new()),
            counters: Mutex::new(HashMap::new()),
        }
    }

    /// Restore a `PiiMappings` from a previously saved forward-mapping snapshot.
    ///
    /// The reverse map is rebuilt from the forward map. Counters are reconstructed
    /// by scanning token suffixes so new tokens continue from the right index.
    pub fn from_saved(forward_map: HashMap<String, String>) -> Self {
        let mut counters: HashMap<PiiCategory, usize> = HashMap::new();
        let mut reverse: HashMap<String, String> = HashMap::with_capacity(forward_map.len());

        for (raw, token) in &forward_map {
            reverse.insert(token.clone(), raw.clone());

            // Tokens have the form `<PREFIX-N>` — extract N to restore counter.
            // E.g. `<EMAIL-3>` → category Email, counter 3.
            if let Some(inner) = token.strip_prefix('<').and_then(|s| s.strip_suffix('>')) {
                if let Some(dash_pos) = inner.rfind('-') {
                    let prefix = &inner[..dash_pos];
                    let n_str = &inner[dash_pos + 1..];
                    if let Ok(n) = n_str.parse::<usize>() {
                        if let Some(cat) = PiiCategory::from_prefix(prefix) {
                            let entry = counters.entry(cat).or_insert(0);
                            if n > *entry {
                                *entry = n;
                            }
                        }
                    }
                }
            }
        }

        Self {
            forward: Mutex::new(forward_map),
            reverse: Mutex::new(reverse),
            counters: Mutex::new(counters),
        }
    }

    /// Return (or create) the token for `raw`, deterministically.
    ///
    /// Each of `forward` / `counters` / `reverse` is a flat, independently-keyed
    /// map with no cross-field invariant tying it to the others (mirroring the
    /// poison-recovery split documented at the top of `mcp_bridge.rs`), so a
    /// panicking holder cannot leave any single one of them torn — recover via
    /// `PoisonError::into_inner` rather than propagating the panic here too.
    pub fn token_for(&self, raw: &str, category: PiiCategory) -> String {
        let mut fwd: MutexGuard<HashMap<String, String>> =
            self.forward.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(token) = fwd.get(raw) {
            return token.clone();
        }

        // New value — assign next counter for this category.
        let mut counters = self
            .counters
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let n = counters.entry(category).or_insert(0);
        *n += 1;
        let token = format!("<{}-{}>", category.prefix(), n);

        fwd.insert(raw.to_string(), token.clone());
        drop(fwd); // release before acquiring reverse
        self.reverse
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(token.clone(), raw.to_string());

        token
    }

    /// The token already assigned to `raw`, if any. Never assigns one.
    pub fn existing_token(&self, raw: &str) -> Option<String> {
        self.forward
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(raw)
            .cloned()
    }

    /// Look up the original value for a token (reversible mode only).
    pub fn reveal(&self, token: &str) -> Option<String> {
        self.reverse
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(token)
            .cloned()
    }

    /// Snapshot of all forward mappings for display/export.
    pub fn all_mappings(&self) -> HashMap<String, String> {
        self.forward
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }
}

impl Default for PiiMappings {
    fn default() -> Self {
        Self::new()
    }
}
