//! Structured logging (`packages/server/src/log.ts`): one record per line, JSON or a short pretty form, filtered by
//! `AWM_LOG_LEVEL` (debug | info | warn | error | silent, default info). Same record shape as the Node server:
//! `{"time":ISO,"level":"info","subsystem":"http","msg":"...", ...fields}`; the fixed keys are never overridden by a field.
//! debug / info go to stdout, warn / error to stderr. Hand-written on purpose (like the Node logger): the fields and their
//! order are part of what log tooling reads, which a tracing JSON layer would change.
//!
//! Per-request fields (`requestId`, ...) are bound with [`Logger::child`].

use crate::util::iso;
use chrono::{DateTime, Local, Timelike, Utc};
use serde_json::{Map, Value};
use std::io::Write;
use std::sync::{Arc, OnceLock, RwLock};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Level {
    Debug,
    Info,
    Warn,
    Error,
    /// Only as a threshold: turns logging off.
    Silent,
}

impl Level {
    pub fn parse(s: &str) -> Option<Self> {
        match s.trim().to_lowercase().as_str() {
            "debug" => Some(Self::Debug),
            "info" => Some(Self::Info),
            "warn" => Some(Self::Warn),
            "error" => Some(Self::Error),
            "silent" => Some(Self::Silent),
            _ => None,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Debug => "debug",
            Self::Info => "info",
            Self::Warn => "warn",
            _ => "error",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Json,
    Pretty,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LoggerConfig {
    pub level: Level,
    pub format: Format,
    /// ANSI colours in the pretty format.
    pub colors: bool,
}

impl LoggerConfig {
    /// `AWM_LOG_LEVEL` (unknown = info), `AWM_LOG_FORMAT` json | pretty (default pretty on a TTY, else json); colours only
    /// on a TTY, in the pretty format and without `NO_COLOR`.
    pub fn from_env(get: impl Fn(&str) -> Option<String>, is_tty: bool) -> Self {
        let level = get("AWM_LOG_LEVEL")
            .and_then(|v| Level::parse(&v))
            .unwrap_or(Level::Info);
        let format = match get("AWM_LOG_FORMAT")
            .map(|v| v.trim().to_lowercase())
            .as_deref()
        {
            Some("json") => Format::Json,
            Some("pretty") => Format::Pretty,
            _ if is_tty => Format::Pretty,
            _ => Format::Json,
        };
        Self {
            level,
            format,
            colors: format == Format::Pretty && is_tty && get("NO_COLOR").is_none(),
        }
    }
}

type Sink = Arc<dyn Fn(Level, &str) + Send + Sync>;

static GLOBAL: OnceLock<RwLock<LoggerConfig>> = OnceLock::new();

fn global() -> &'static RwLock<LoggerConfig> {
    GLOBAL.get_or_init(|| {
        let tty = std::io::IsTerminal::is_terminal(&std::io::stderr());
        RwLock::new(LoggerConfig::from_env(|k| std::env::var(k).ok(), tty))
    })
}

/// Replaces the global logger config (every logger without a config of its own reads it per record).
pub fn configure_logger(cfg: LoggerConfig) {
    *global().write().unwrap_or_else(|e| e.into_inner()) = cfg;
}

#[derive(Clone)]
pub struct Logger {
    bound: Map<String, Value>,
    config: Option<LoggerConfig>,
    sink: Option<Sink>,
}

impl Logger {
    /// The root logger (no subsystem), reading the global config.
    pub fn root() -> Self {
        Self {
            bound: Map::new(),
            config: None,
            sink: None,
        }
    }

    /// A logger with its own config writing every record to `sink` (tests).
    pub fn with_sink(
        config: LoggerConfig,
        sink: impl Fn(Level, &str) + Send + Sync + 'static,
    ) -> Self {
        Self {
            bound: Map::new(),
            config: Some(config),
            sink: Some(Arc::new(sink)),
        }
    }

    /// A logger whose records carry `fields` too (the record's own fields win on a clash).
    pub fn child(&self, fields: Value) -> Self {
        let mut c = self.clone();
        if let Value::Object(m) = fields {
            c.bound.extend(m);
        }
        c
    }

    pub fn subsystem(&self, name: &str) -> Self {
        self.child(serde_json::json!({ "subsystem": name }))
    }

    fn config(&self) -> LoggerConfig {
        self.config
            .unwrap_or_else(|| *global().read().unwrap_or_else(|e| e.into_inner()))
    }

    /// Whether a record of `level` would be written now (skip building expensive fields otherwise).
    pub fn is_level_enabled(&self, level: Level) -> bool {
        level >= self.config().level
    }

    pub fn debug(&self, msg: &str, fields: Value) {
        self.write(Level::Debug, msg, fields, Utc::now());
    }
    pub fn info(&self, msg: &str, fields: Value) {
        self.write(Level::Info, msg, fields, Utc::now());
    }
    pub fn warn(&self, msg: &str, fields: Value) {
        self.write(Level::Warn, msg, fields, Utc::now());
    }
    pub fn error(&self, msg: &str, fields: Value) {
        self.write(Level::Error, msg, fields, Utc::now());
    }

    /// Writes one record with an explicit clock (tests); never panics or fails the caller.
    pub fn write(&self, level: Level, msg: &str, fields: Value, time: DateTime<Utc>) {
        let cfg = self.config();
        if level < cfg.level {
            return;
        }
        let mut merged = self.bound.clone();
        if let Value::Object(m) = fields {
            merged.extend(m);
        }
        let line = match cfg.format {
            Format::Json => format_json(level, msg, merged, time),
            Format::Pretty => format_pretty(level, msg, merged, time, cfg.colors),
        };
        match &self.sink {
            Some(sink) => sink(level, &line),
            None if level >= Level::Warn => {
                let _ = writeln!(std::io::stderr(), "{line}");
            }
            None => {
                let _ = writeln!(std::io::stdout(), "{line}");
            }
        }
    }
}

/// The logger of a subsystem (`server`, `http`, `mcp`, `ws`, `sweeper`, ...).
pub fn logger(subsystem: &str) -> Logger {
    Logger::root().subsystem(subsystem)
}

fn format_json(
    level: Level,
    msg: &str,
    mut merged: Map<String, Value>,
    time: DateTime<Utc>,
) -> String {
    let subsystem = merged.shift_remove("subsystem");
    let mut record = Map::new();
    record.insert("time".into(), iso(time).into());
    record.insert("level".into(), level.name().into());
    if let Some(s) = subsystem.filter(|s| !s.is_null()) {
        record.insert("subsystem".into(), s);
    }
    record.insert("msg".into(), msg.into());
    for (k, v) in merged {
        record.entry(k).or_insert(v); // fixed keys are never overridden
    }
    Value::Object(record).to_string()
}

fn pretty_value(v: &Value) -> String {
    match v {
        Value::String(s)
            if !s.is_empty()
                && !s.contains(|c: char| c.is_whitespace() || c == '"' || c == '=') =>
        {
            s.clone()
        }
        _ => v.to_string(),
    }
}

/// `HH:MM:SS.mmm LEVEL [subsystem] msg key=value ...` (local time).
fn format_pretty(
    level: Level,
    msg: &str,
    mut merged: Map<String, Value>,
    time: DateTime<Utc>,
    colors: bool,
) -> String {
    let t = time.with_timezone(&Local);
    let clock = format!(
        "{:02}:{:02}:{:02}.{:03}",
        t.hour(),
        t.minute(),
        t.second(),
        t.timestamp_subsec_millis()
    );
    let name = format!("{:<5}", level.name().to_uppercase());
    let name = if colors {
        let color = match level {
            Level::Debug => "\x1b[90m",
            Level::Info => "\x1b[36m",
            Level::Warn => "\x1b[33m",
            _ => "\x1b[31m",
        };
        format!("{color}{name}\x1b[0m")
    } else {
        name
    };
    let mut line = format!("{clock} {name}");
    if let Some(s) = merged.shift_remove("subsystem") {
        line.push_str(&format!(
            " [{}]",
            s.as_str().map_or_else(|| s.to_string(), str::to_string)
        ));
    }
    line.push(' ');
    line.push_str(msg);
    for (k, v) in &merged {
        line.push_str(&format!(" {k}={}", pretty_value(v)));
    }
    line
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Mutex;

    type Lines = Arc<Mutex<Vec<(Level, String)>>>;

    fn collector(cfg: LoggerConfig) -> (Logger, Lines) {
        let out = Arc::new(Mutex::new(Vec::new()));
        let o = out.clone();
        (
            Logger::with_sink(cfg, move |l, s| o.lock().unwrap().push((l, s.to_string()))),
            out,
        )
    }

    const JSON: LoggerConfig = LoggerConfig {
        level: Level::Info,
        format: Format::Json,
        colors: false,
    };
    const T: i64 = 1_700_000_000_123;

    #[test]
    fn json_record_shape_and_fixed_keys() {
        let (log, out) = collector(JSON);
        let log = log.subsystem("http").child(json!({"requestId": "r1"}));
        log.write(
            Level::Warn,
            "slow",
            json!({"ms": 5, "msg": "evil", "level": "x"}),
            DateTime::from_timestamp_millis(T).unwrap(),
        );
        let (level, line) = out.lock().unwrap()[0].clone();
        assert_eq!(level, Level::Warn);
        assert_eq!(
            line,
            r#"{"time":"2023-11-14T22:13:20.123Z","level":"warn","subsystem":"http","msg":"slow","requestId":"r1","ms":5}"#
        );
    }

    #[test]
    fn level_filter_and_silent() {
        let (log, out) = collector(JSON);
        log.debug("no", json!({}));
        log.info("yes", json!({}));
        assert_eq!(out.lock().unwrap().len(), 1);
        assert!(!log.is_level_enabled(Level::Debug) && log.is_level_enabled(Level::Error));
        let (silent, out) = collector(LoggerConfig {
            level: Level::Silent,
            ..JSON
        });
        silent.error("no", json!({}));
        assert!(out.lock().unwrap().is_empty());
    }

    #[test]
    fn pretty_form() {
        let cfg = LoggerConfig {
            format: Format::Pretty,
            ..JSON
        };
        let (log, out) = collector(cfg);
        log.subsystem("mcp")
            .info("hello", json!({"a": "x y", "n": 3, "b": "ok"}));
        let line = out.lock().unwrap()[0].1.clone();
        assert!(
            line.contains(" INFO  [mcp] hello a=\"x y\" n=3 b=ok"),
            "{line}"
        );
    }

    #[test]
    fn config_from_env() {
        let env = |pairs: &'static [(&str, &str)]| {
            move |k: &str| pairs.iter().find(|p| p.0 == k).map(|p| p.1.to_string())
        };
        let c = LoggerConfig::from_env(env(&[]), false);
        assert_eq!(
            (c.level, c.format, c.colors),
            (Level::Info, Format::Json, false)
        );
        let c = LoggerConfig::from_env(env(&[("AWM_LOG_LEVEL", " DEBUG ")]), true);
        assert_eq!(
            (c.level, c.format, c.colors),
            (Level::Debug, Format::Pretty, true)
        );
        let c = LoggerConfig::from_env(
            env(&[
                ("AWM_LOG_LEVEL", "loud"),
                ("AWM_LOG_FORMAT", "json"),
                ("NO_COLOR", "1"),
            ]),
            true,
        );
        assert_eq!(
            (c.level, c.format, c.colors),
            (Level::Info, Format::Json, false)
        );
        assert!(!LoggerConfig::from_env(env(&[("NO_COLOR", "")]), true).colors);
    }
}
