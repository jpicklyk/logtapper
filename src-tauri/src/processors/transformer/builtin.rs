use std::collections::HashMap;
use std::sync::Arc;
use crate::anonymizer::{LogAnonymizer, config::AnonymizerConfig};
use crate::core::line::LineContext;

/// Built-in PII Transformer that wraps LogAnonymizer.
pub struct PiiTransformer {
    pub anonymizer: LogAnonymizer,
}

impl PiiTransformer {
    /// Create a new PiiTransformer with default detector set.
    pub fn new() -> Self {
        PiiTransformer {
            anonymizer: LogAnonymizer::new(),
        }
    }

    /// Create a PiiTransformer using the user's configured detectors.
    pub fn from_config(config: &AnonymizerConfig) -> Self {
        PiiTransformer {
            anonymizer: LogAnonymizer::from_config(config),
        }
    }

    /// The user's configured detectors plus previously saved token mappings, so
    /// the same raw values continue to receive the same tokens across batches.
    pub fn from_config_with_mappings(
        config: &AnonymizerConfig,
        mappings: HashMap<String, String>,
    ) -> Self {
        use crate::anonymizer::mapping::PiiMappings;
        PiiTransformer {
            anonymizer: LogAnonymizer::from_config_with_mappings(
                config,
                PiiMappings::from_saved(mappings),
            ),
        }
    }

    /// Apply PII anonymization to a line in place.
    /// Updates `line.message` and `line.raw`: scripts and correlators read
    /// both, so redacting only the message would leave the original one field
    /// away. The anonymizer internal PiiMappings tracks raw_value to token
    /// mapping for consistency within a session.
    pub fn apply(&mut self, line: &mut LineContext) {
        let (anonymized, _spans) = self.anonymizer.anonymize(&line.message);
        line.message = Arc::from(anonymized.as_str());
        let (anonymized, _spans) = self.anonymizer.anonymize(&line.raw);
        line.raw = Arc::from(anonymized.as_str());
    }

    /// Snapshot of accumulated PII mappings (raw value to token).
    pub fn current_mappings(&self) -> HashMap<String, String> {
        self.anonymizer.mappings.all_mappings()
    }
}

impl Default for PiiTransformer {
    fn default() -> Self {
        Self::new()
    }
}
