pub mod config;
pub mod detectors;
pub mod mapping;

use config::{AnonymizerConfig, category_for_id};
use detectors::{
    AndroidIdDetector, ApiKeyDetector, BearerTokenDetector, CustomDetector, EmailDetector,
    GaidDetector, ImeiDetector, Ipv4Detector, Ipv6Detector, JwtDetector, MacDetector,
    PhoneDetector, PiiDetector, PiiMatch, SerialDetector, SessionIdDetector,
    UrlCredentialsDetector, default_detectors,
};
use mapping::PiiMappings;

// ---------------------------------------------------------------------------
// LogAnonymizer
// ---------------------------------------------------------------------------

/// Sits between the parser and the processor pipeline.
/// Replaces PII spans with deterministic tokens and records `HighlightSpan`s
/// so the viewer can show the user where substitutions occurred.
pub struct LogAnonymizer {
    detectors: Vec<Box<dyn PiiDetector>>,
    pub mappings: PiiMappings,
}

impl LogAnonymizer {
    /// Build with the default detector set.
    pub fn new() -> Self {
        Self {
            detectors: default_detectors(),
            mappings: PiiMappings::new(),
        }
    }

    /// Build with a custom detector set.
    pub fn with_detectors(detectors: Vec<Box<dyn PiiDetector>>) -> Self {
        Self {
            detectors,
            mappings: PiiMappings::new(),
        }
    }

    /// [`Self::from_config`], continuing the token numbering of an earlier run.
    pub fn from_config_with_mappings(config: &AnonymizerConfig, mappings: PiiMappings) -> Self {
        Self {
            mappings,
            ..Self::from_config(config)
        }
    }

    /// Build with detectors selected by `AnonymizerConfig`.
    pub fn from_config(config: &AnonymizerConfig) -> Self {
        let mut detectors: Vec<Box<dyn PiiDetector>> = Vec::new();
        for entry in &config.detectors {
            if !entry.enabled {
                continue;
            }
            // Push built-in struct for known IDs
            match entry.id.as_str() {
                "email" => detectors.push(Box::new(EmailDetector)),
                "mac" => detectors.push(Box::new(MacDetector)),
                "ipv4" => detectors.push(Box::new(Ipv4Detector)),
                "ipv6" => detectors.push(Box::new(Ipv6Detector)),
                "imei" => detectors.push(Box::new(ImeiDetector)),
                "android_id" => detectors.push(Box::new(AndroidIdDetector)),
                "serial" => detectors.push(Box::new(SerialDetector)),
                "phone" => detectors.push(Box::new(PhoneDetector)),
                "jwt" => detectors.push(Box::new(JwtDetector)),
                "api_keys" => detectors.push(Box::new(ApiKeyDetector)),
                "bearer_token" => detectors.push(Box::new(BearerTokenDetector)),
                "gaid" => detectors.push(Box::new(GaidDetector)),
                "session_id" => detectors.push(Box::new(SessionIdDetector)),
                "url_credentials" => detectors.push(Box::new(UrlCredentialsDetector)),
                _ => {} // user-defined entry — no built-in struct
            }
            // Add user-added (non-builtin) enabled patterns for this entry
            for pattern in &entry.patterns {
                if !pattern.builtin && pattern.enabled {
                    if let Ok(det) =
                        CustomDetector::with_category(&pattern.regex, category_for_id(&entry.id))
                    {
                        detectors.push(Box::new(det));
                    }
                }
            }
        }
        Self {
            detectors,
            mappings: PiiMappings::new(),
        }
    }

    /// Anonymize `text` in-place and return the byte ranges that were replaced.
    ///
    /// Matches are deduplicated and sorted longest-first to prevent partial
    /// replacements when patterns overlap.
    pub fn anonymize(&self, text: &str) -> (String, Vec<ReplacedSpan>) {
        let used = self.select_matches(text);
        if used.is_empty() {
            return (text.to_string(), Vec::new());
        }

        // Build the replacement string and collect span info
        let mut result = String::with_capacity(text.len());
        let mut replaced_spans: Vec<ReplacedSpan> = Vec::with_capacity(used.len());
        let mut cursor = 0usize;

        for m in &used {
            if m.range.start > cursor {
                result.push_str(&text[cursor..m.range.start]);
            }
            let token = self.mappings.token_for(&m.raw_value, m.category);
            let span_start = result.len();
            result.push_str(&token);
            replaced_spans.push(ReplacedSpan {
                start: span_start,
                end: result.len(),
            });
            cursor = m.range.end;
        }
        if cursor < text.len() {
            result.push_str(&text[cursor..]);
        }

        (result, replaced_spans)
    }

    /// The part of `text` in `range`, anonymized with the whole of `text` as
    /// context. A PII value that only partly falls inside `range` is replaced
    /// by its whole token, so slicing a value into pieces never reveals them.
    pub fn anonymize_slice(&self, text: &str, range: std::ops::Range<usize>) -> String {
        let mut result = String::with_capacity(range.len());
        let mut cursor = range.start;
        for m in self.select_matches(text) {
            if m.range.end <= range.start || m.range.start >= range.end {
                continue;
            }
            if m.range.start > cursor {
                result.push_str(&text[cursor..m.range.start]);
            }
            result.push_str(&self.mappings.token_for(&m.raw_value, m.category));
            cursor = m.range.end;
        }
        if cursor < range.end {
            result.push_str(&text[cursor..range.end]);
        }
        result
    }

    /// Non-overlapping PII matches in `text`, longest preferred, in text order.
    fn select_matches(&self, text: &str) -> Vec<PiiMatch> {
        // Collect all matches
        let mut all_matches: Vec<PiiMatch> = Vec::new();
        for det in &self.detectors {
            if !det.quick_screen(text) {
                continue;
            }
            all_matches.extend(det.find_all(text));
        }

        // Sort longest-first, tie-break by start position
        all_matches.sort_by(|a, b| {
            let len_a = a.range.end - a.range.start;
            let len_b = b.range.end - b.range.start;
            len_b.cmp(&len_a).then(a.range.start.cmp(&b.range.start))
        });

        // Greedy non-overlapping selection
        let mut used: Vec<PiiMatch> = Vec::new();
        'outer: for m in all_matches {
            for u in &used {
                if m.range.start < u.range.end && m.range.end > u.range.start {
                    continue 'outer; // overlaps
                }
            }
            used.push(m);
        }

        // Sort by start position for left-to-right replacement
        used.sort_by_key(|m| m.range.start);
        used
    }

    /// Anonymize every string inside a structured value (a processor's var,
    /// emission field or tracker field), including nested map keys.
    ///
    /// A value cut out of its line has lost the context some detectors need
    /// (`serial: R5CT…` is recognised, a bare `R5CT…` is not), so a string or
    /// integer that *is* an already-tokenized value takes that token first.
    pub fn anonymize_value(&self, value: &mut serde_json::Value) {
        use serde_json::Value;
        match value {
            Value::String(s) => *s = self.anonymize_known(s),
            // e.g. an IMEI extracted with `cast: int`.
            Value::Number(n) => {
                if let Some(token) = self.mappings.existing_token(&n.to_string()) {
                    *value = Value::String(token);
                }
            }
            Value::Array(items) => items.iter_mut().for_each(|v| self.anonymize_value(v)),
            Value::Object(map) => {
                *map = std::mem::take(map)
                    .into_iter()
                    .map(|(k, mut v)| {
                        self.anonymize_value(&mut v);
                        (self.anonymize_known(&k), v)
                    })
                    .collect();
            }
            Value::Null | Value::Bool(_) => {}
        }
    }

    /// Anonymize text a person or an agent wrote *about* a log: a note, a label,
    /// an analysis. Prose quotes a serial without the label [`Self::anonymize`]
    /// needs, so values the log lines already gave a token are replaced first.
    pub fn anonymize_prose(&self, text: &str) -> String {
        self.anonymize(&self.mappings.replace_known_unlabelled(text)).0
    }

    /// The existing token for `text` when it is a known PII value as a whole,
    /// otherwise [`Self::anonymize`].
    pub fn anonymize_known(&self, text: &str) -> String {
        self.mappings
            .existing_token(text)
            .unwrap_or_else(|| self.anonymize(text).0)
    }
}

impl Default for LogAnonymizer {
    fn default() -> Self {
        Self::new()
    }
}

/// A byte range within the *output* string where a PII token was placed.
/// Used to generate `HighlightKind::PiiReplaced` spans for the viewer.
#[derive(Debug, Clone)]
pub struct ReplacedSpan {
    pub start: usize,
    pub end: usize,
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaces_email() {
        let anon = LogAnonymizer::new();
        let (out, spans) = anon.anonymize("send to user@example.com please");
        assert!(!out.contains("user@example.com"), "email not replaced: {out}");
        assert_eq!(spans.len(), 1);
    }

    #[test]
    fn replaces_ipv4() {
        let anon = LogAnonymizer::new();
        let (out, spans) = anon.anonymize("connecting to 192.168.1.100:8080");
        assert!(!out.contains("192.168.1.100"), "IPv4 not replaced: {out}");
        assert_eq!(spans.len(), 1);
    }

    #[test]
    fn replaces_mac() {
        let anon = LogAnonymizer::new();
        let (out, spans) = anon.anonymize("MAC address: AA:BB:CC:DD:EE:FF connected");
        assert!(!out.contains("AA:BB"), "MAC not replaced: {out}");
        assert_eq!(spans.len(), 1);
    }

    #[test]
    fn deterministic_tokens() {
        let anon = LogAnonymizer::new();
        let (out1, _) = anon.anonymize("email=test@test.com");
        let (out2, _) = anon.anonymize("from test@test.com again");
        // Both occurrences should get the same token
        let tok1 = out1
            .split('=')
            .nth(1)
            .unwrap_or("")
            .trim();
        let tok2 = out2
            .split_whitespace()
            .nth(1)
            .unwrap_or("")
            .trim();
        assert_eq!(tok1, tok2, "tokens should be deterministic across calls");
    }

    #[test]
    fn no_false_positives_on_plain_text() {
        let anon = LogAnonymizer::new();
        let text = "Normal log line with no PII content here";
        let (out, spans) = anon.anonymize(text);
        assert_eq!(out, text);
        assert!(spans.is_empty());
    }

    #[test]
    fn replaces_serials_in_every_labelled_form() {
        for line in [
            "[ro.serialno]: [R5CT10ABCDE]",
            "[ril.serialnumber]: [R5CT10ABCDE]",
            "Kernel command line: androidboot.serialno=R5CT10ABCDE quiet",
            "usb 1-1: SerialNumber: R5CT10ABCDE",
            "Serial Number: R5CT10ABCDE",
            "Serial No. : R5CT10ABCDE",
            r#"{"serial":"R5CT10ABCDE"}"#,
            r#"{\"serialNumber\": \"R5CT10ABCDE\"}"#,
            "serial: R5CT10ABCDE",
            "sn:R5CT10ABCDE",
            "device_sn=R5CT10ABCDE",
            "SN R5CT10ABCDE",
            "PSN:R5CT10ABCDE",
        ] {
            let (out, _) = LogAnonymizer::new().anonymize(line);
            assert!(!out.contains("R5CT10ABCDE"), "{line} became {out}");
            assert!(out.contains("<SERIAL-1>"), "{line} became {out}");
        }
        let long = "A1".repeat(16);
        let (out, _) = LogAnonymizer::new().anonymize(&format!("serial={long}"));
        assert_eq!(out, "serial=<SERIAL-1>", "no tail may be left over");
    }

    #[test]
    fn serial_labels_inside_other_words_are_left_alone() {
        for line in ["dsn: abcdef123", "serialize: done", "serialVersionUID changed", "isn=123456789", "transmission sn unknown"] {
            assert_eq!(LogAnonymizer::new().anonymize(line).0, line);
        }
    }

    #[test]
    fn prose_reuses_the_tokens_of_values_quoted_without_their_label() {
        let anon = LogAnonymizer::new();
        anon.anonymize("[ro.serialno]: [R5CT10ABCDE]");
        anon.anonymize("SN mismatch");
        assert_eq!(
            anon.anonymize_prose("(R5CT10ABCDE) and xR5CT10ABCDE: mismatch, mail a@example.com"),
            "(<SERIAL-1>) and xR5CT10ABCDE: mismatch, mail <EMAIL-1>"
        );
    }

    /// All 12 patterns observed as email false positives in real Android logs.
    #[test]
    fn no_email_false_positives_from_android_logs() {
        let anon = LogAnonymizer::new();
        let cases = [
            "SettingsProvider@SettingsProvider.apk",
            "CallLogBackup@CallLogBackup.apk",
            "apex@com.android.appsearch",
            "dump_report_55@86911.drpt",
            "apex@com.samsung.android.shell",
            "javalib@service-uwb.jar",
            "javalib@service-lifeguard.jar",
            "DualOutFocusViewer_S.apk@classes.dex",
            "android.hardware.usb@1.3-service.coral",
            "android.hardware.graphics.mapper@2.1.so",
            "androidx.work.systemjobscheduler@com.google.android",
            "android.hardware.sensors@2.0-service.multihal",
        ];
        for &case in &cases {
            let (out, spans) = anon.anonymize(case);
            assert!(
                spans.is_empty(),
                "Email false positive on: {case}\n  became: {out}"
            );
        }
    }

    /// Real email addresses must still be detected.
    #[test]
    fn email_true_positives_still_work() {
        let anon = LogAnonymizer::new();
        let cases = [
            "user@example.com",
            "user@sub.example.co.uk",
            "report@company.io",
            "alert@service.dev",
            "no-reply@mail.example.org",
        ];
        for &case in &cases {
            let (out, _spans) = anon.anonymize(case);
            assert!(
                !out.contains('@'),
                "Email true positive missed: {case}"
            );
        }
    }

    /// Java class-reference patterns (Class@Class.method) must not be treated as emails.
    /// EAP-SIM anonymous NAI must not be treated as an email.
    #[test]
    fn no_email_false_positives_java_and_eap() {
        let anon = LogAnonymizer::new();
        let cases = [
            "Auth@TokenRepository.init",
            "Auth@RestClientAccessTokenManager.initialize",
            "DomainLayer@ExperienceMigration.load",
            "DomainRepo@LocationDataSource.init",
            "anonymous@samsung.openroaming.net",
        ];
        for &case in &cases {
            let (out, spans) = anon.anonymize(case);
            assert!(
                spans.is_empty(),
                "Email false positive on: {case}\n  became: {out}"
            );
        }
    }

    /// Version strings with leading-zero octets must not be treated as IPv4 addresses.
    #[test]
    fn no_ipv4_false_positives_version_strings() {
        let anon = LogAnonymizer::new();
        let cases = [
            "15.0.00.15",
            "01.02.10.38",
            "026.4.00.00",
            "08.04.2.00",
            "3.1.03.16",
            "14.1.00.71",
            "2.5.01.2",
            "4.0.04.23",
        ];
        for &case in &cases {
            let (_, spans) = anon.anonymize(case);
            let ipv4_hits: Vec<_> = spans
                .iter()
                .filter(|_| true) // any span means the whole string was replaced
                .collect();
            // The string should produce 0 or 0 IP spans.
            // We check by confirming the output still contains the original text
            // (i.e. no replacement happened for the IP detector specifically).
            let (out, _) = anon.anonymize(case);
            assert!(
                !out.contains("<IPv4-"),
                "IPv4 false positive on version string: {case}\n  became: {out}"
            );
            let _ = ipv4_hits;
        }
    }

    /// Standard IPv4 addresses (no leading zeros) must still be detected.
    #[test]
    fn ipv4_true_positives_still_work() {
        let anon = LogAnonymizer::new();
        let cases = [
            ("192.168.1.1", "private"),
            ("10.0.0.1", "private"),
            ("8.8.8.8", "dns"),
            ("127.0.0.1", "loopback"),
            ("0.0.0.0", "any"),
            ("255.255.255.255", "broadcast"),
        ];
        for &(ip, label) in &cases {
            let (out, _spans) = anon.anonymize(ip);
            assert!(
                out.contains("<IPv4-"),
                "IPv4 true positive missed ({label}): {ip}"
            );
        }
    }

    /// 64-bit memory addresses (many leading zeros) must not be treated as Android IDs.
    #[test]
    fn no_aid_false_positives_memory_addresses() {
        let anon = LogAnonymizer::new();
        let cases = [
            "000000000001b184",
            "0000000000226a38",
            "000000000001056c",
            "00000000000877e0",
            "0000000000000000",
        ];
        for &case in &cases {
            let (out, _spans) = anon.anonymize(case);
            assert!(
                !out.contains("<AID-"),
                "AID false positive on memory address: {case}\n  became: {out}"
            );
        }
    }

    /// Random-looking 16-char hex values (real Android IDs) must still be detected.
    #[test]
    fn aid_true_positives_still_work() {
        let anon = LogAnonymizer::new();
        let cases = [
            "7afc833662d63194",
            "8938bd824975bfb2",
            "d384dae7306a9a75",
            "3000d44e908d6011",
        ];
        for &case in &cases {
            let (out, _spans) = anon.anonymize(case);
            assert!(
                out.contains("<AID-"),
                "AID true positive missed: {case}"
            );
        }
    }

    /// Capitalized domains must be detected — EmailDetector's quick_screen previously
    /// required an ASCII-lowercase byte immediately after '@', so "Gmail.com" style
    /// domains (matched by EMAIL_RE's [a-zA-Z] domain class) were silently skipped.
    #[test]
    fn email_uppercase_domain_detected() {
        let anon = LogAnonymizer::new();
        let (out, spans) = anon.anonymize("contact@Gmail.com");
        assert!(
            !out.contains("contact@Gmail.com"),
            "capitalized-domain email not replaced: {out}"
        );
        assert_eq!(spans.len(), 1);
    }

    /// JSESSIONID / PHPSESSID cookies in their real-world ALL-CAPS casing must be
    /// detected — SessionIdDetector's quick_screen previously used a case-sensitive
    /// contains() against a lowercase literal set, even though SESSION_ID_RE is (?i).
    #[test]
    fn session_id_uppercase_cookie_detected() {
        let anon = LogAnonymizer::new();
        let (out, _spans) = anon.anonymize(
            "Set-Cookie: JSESSIONID=3F2A9C1B7E4D8A6F0B2C5E9D1A4F7B3C; Path=/",
        );
        assert!(
            !out.contains("3F2A9C1B7E4D8A6F0B2C5E9D1A4F7B3C"),
            "JSESSIONID value not replaced: {out}"
        );

        let (out2, _spans2) = anon.anonymize("PHPSESSID=abcdef0123456789abcdef0123456789");
        assert!(
            !out2.contains("abcdef0123456789abcdef0123456789"),
            "PHPSESSID value not replaced: {out2}"
        );
    }

    /// Dash-separated MAC addresses (Windows ipconfig style) must be detected —
    /// MacDetector's quick_screen previously only checked for ':', even though MAC_RE
    /// supports both '[:\-]' separators.
    #[test]
    fn mac_dash_separated_detected() {
        let anon = LogAnonymizer::new();
        let (out, spans) = anon.anonymize("Physical Address: 00-1A-2B-3C-4D-5E");
        assert!(
            !out.contains("00-1A-2B-3C-4D-5E"),
            "dash-separated MAC not replaced: {out}"
        );
        assert_eq!(spans.len(), 1);
    }

    #[test]
    fn a_slice_through_a_pii_value_yields_its_token_not_the_fragment() {
        let anon = LogAnonymizer::new();
        let text = "login user=alice@example.com ok";
        let start = text.find("alice").unwrap();

        let fragment = anon.anonymize_slice(text, start..start + "alice".len());
        assert_eq!(fragment, "<EMAIL-1>");
        // Text outside the value is untouched, and so are its boundaries.
        assert_eq!(anon.anonymize_slice(text, 0..start), "login user=");
    }

    #[test]
    fn a_value_cut_from_its_line_keeps_the_token_the_line_gave_it() {
        let anon = LogAnonymizer::new();
        let (line, _) = anon.anonymize("imei: 490154203237518");
        let token = line.trim_start_matches("imei: ").to_string();
        assert_ne!(token, "490154203237518", "fixture must contain a detected IMEI");

        let mut value = serde_json::json!({
            "n": 490_154_203_237_518_u64,
            "list": ["490154203237518", 7],
            "bob@example.com": true,
        });
        anon.anonymize_value(&mut value);
        assert_eq!(value["n"], serde_json::json!(token));
        assert_eq!(value["list"], serde_json::json!([token, 7]));
        assert!(!value.to_string().contains("bob@example.com"), "{value}");
    }
}
