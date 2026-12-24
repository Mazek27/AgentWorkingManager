//! Prometheus metrics (`packages/server/src/metrics/`): names, help texts, labels, buckets and the text exposition of
//! `GET /metrics` match the Node server, which dashboards and alerts read. State is in memory and per process.
//!
//! Differences from Node (nothing is invented): `nodejs_heap_used_bytes`, `nodejs_heap_total_bytes` and
//! `nodejs_external_memory_bytes` describe V8 and are not exposed; `process_resident_memory_bytes` is the real RSS
//! (`/proc/self/statm`, 0 where that does not exist). The four `awm_embeddings_*` gauges stay, always 0, as on a Node
//! server with `AWM_EMBED=off` (ADR-8: the Rust server has no embeddings).

use awm_shared::model_b::AGENT_AUTH_OUTCOMES;
use std::collections::BTreeMap;
use std::fmt::Write;
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Instant;

/// Content type of the Prometheus text exposition format 0.0.4.
pub const METRICS_CONTENT_TYPE: &str = "text/plain; version=0.0.4; charset=utf-8";

pub const HTTP_DURATION_BUCKETS: [f64; 11] = [
    0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0,
];

pub const UNHANDLED_SOURCES: [&str; 3] = ["http", "unhandledRejection", "uncaughtException"];

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn labels(pairs: &[(&str, &str)]) -> String {
    if pairs.is_empty() {
        return String::new();
    }
    let inner: Vec<String> = pairs
        .iter()
        .map(|(k, v)| {
            let v = v
                .replace('\\', "\\\\")
                .replace('"', "\\\"")
                .replace('\n', "\\n");
            format!("{k}=\"{v}\"")
        })
        .collect();
    format!("{{{}}}", inner.join(","))
}

fn head(out: &mut String, name: &str, help: &str, ty: &str) {
    let _ = writeln!(out, "# HELP {name} {help}\n# TYPE {name} {ty}");
}

fn gauge(out: &mut String, name: &str, help: &str, value: impl std::fmt::Display) {
    head(out, name, help, "gauge");
    let _ = writeln!(out, "{name} {value}");
}

fn counter(out: &mut String, name: &str, help: &str, value: u64) {
    head(out, name, help, "counter");
    let _ = writeln!(out, "{name} {value}");
}

#[derive(Default)]
struct Series {
    counts: [u64; HTTP_DURATION_BUCKETS.len()],
    sum: f64,
    count: u64,
}

/// What one stale-sweeper tick did (`SweepReport` of `stale-sweeper.ts`).
#[derive(Debug, Clone, Copy, Default)]
pub struct SweepReport {
    pub failed: bool,
    pub agents_marked_stale: u64,
    pub tasks_orphaned: u64,
    pub agents_removed: u64,
}

pub struct AppMetrics {
    start: Instant,
    http: Mutex<Vec<([String; 3], Series)>>,
    ws_clients: Mutex<Box<dyn Fn() -> i64 + Send + Sync>>,
    leader: Mutex<Option<Box<dyn Fn() -> bool + Send + Sync>>>,
    db_path: Mutex<Option<PathBuf>>,
    /// `[mail pending, mail failed, webhook pending, webhook failed]`, refreshed by the scrape handler.
    outbox: [AtomicI64; 4],
    sweeps: Mutex<[u64; 5]>,
    last_sweep: Mutex<f64>,
    last_backup_ok: Mutex<f64>,
    /// `[in use, idle, max]`, refreshed by the scrape handler; `None` on SQLite (no pool metrics).
    db_pool: Mutex<Option<[u64; 3]>>,
    agent_auth: Mutex<BTreeMap<String, u64>>,
    unhandled: Mutex<BTreeMap<String, u64>>,
}

impl Default for AppMetrics {
    fn default() -> Self {
        Self::new()
    }
}

impl AppMetrics {
    pub fn new() -> Self {
        Self {
            start: Instant::now(),
            http: Mutex::new(Vec::new()),
            ws_clients: Mutex::new(Box::new(|| 0)),
            leader: Mutex::new(None),
            db_path: Mutex::new(None),
            outbox: Default::default(),
            sweeps: Mutex::new([0; 5]),
            last_sweep: Mutex::new(0.0),
            last_backup_ok: Mutex::new(0.0),
            db_pool: Mutex::new(None),
            agent_auth: Mutex::new(
                AGENT_AUTH_OUTCOMES
                    .iter()
                    .map(|o| (o.to_string(), 0))
                    .collect(),
            ),
            unhandled: Mutex::new(
                UNHANDLED_SOURCES
                    .iter()
                    .map(|s| (s.to_string(), 0))
                    .collect(),
            ),
        }
    }

    /// One finished HTTP request; `route` is the low-cardinality pattern.
    pub fn observe_http(&self, method: &str, route: &str, status: u16, seconds: f64) {
        let key = [method.to_string(), route.to_string(), status.to_string()];
        let mut all = lock(&self.http);
        let i = match all.iter().position(|(k, _)| *k == key) {
            Some(i) => i,
            None => {
                all.push((key, Series::default()));
                all.len() - 1
            }
        };
        let s = &mut all[i].1;
        if let Some(b) = HTTP_DURATION_BUCKETS.iter().position(|b| seconds <= *b) {
            s.counts[b] += 1;
        }
        s.sum += seconds;
        s.count += 1;
    }

    /// Late binding of the sources the app owns (the WebSocket hub size, the database file, the leader lease).
    pub fn set_ws_clients(&self, f: impl Fn() -> i64 + Send + Sync + 'static) {
        *lock(&self.ws_clients) = Box::new(f);
    }

    pub fn set_db_path(&self, path: Option<PathBuf>) {
        *lock(&self.db_path) = path;
    }

    pub fn set_leader(&self, f: impl Fn() -> bool + Send + Sync + 'static) {
        *lock(&self.leader) = Some(Box::new(f));
    }

    pub fn leader(&self) -> bool {
        lock(&self.leader).as_ref().is_some_and(|f| f())
    }

    /// Outbox gauges `(pending, failed)` of mail and webhooks, read from the database at scrape time.
    pub fn set_outbox(&self, mail: (i64, i64), webhook: (i64, i64)) {
        for (slot, v) in self
            .outbox
            .iter()
            .zip([mail.0, mail.1, webhook.0, webhook.1])
        {
            slot.store(v, Ordering::Relaxed);
        }
    }

    pub fn record_sweep(&self, r: SweepReport) {
        let mut s = lock(&self.sweeps);
        s[0] += 1;
        s[1] += u64::from(r.failed);
        s[2] += r.agents_marked_stale;
        s[3] += r.tasks_orphaned;
        s[4] += r.agents_removed;
        *lock(&self.last_sweep) = chrono::Utc::now().timestamp_millis() as f64 / 1000.0;
    }

    /// Unix seconds of a successful backup run; only moves forward (the state file keeps just the last run, so a
    /// later failure must not erase it). shortcut: lost on restart while the last run is a failure, 0 then alerts too.
    pub fn note_backup_success(&self, secs: f64) {
        let mut v = lock(&self.last_backup_ok);
        *v = v.max(secs);
    }

    pub fn record_agent_auth(&self, outcome: &str) {
        *lock(&self.agent_auth).entry(outcome.into()).or_default() += 1;
    }

    pub fn record_unhandled_error(&self, source: &str) {
        *lock(&self.unhandled).entry(source.into()).or_default() += 1;
    }

    /// Text exposition, metrics in the registration order of `createAppMetrics`.
    /// The PostgreSQL pool at scrape time.
    pub fn set_db_pool(&self, size: u64, idle: u64, max: u64) {
        *lock(&self.db_pool) = Some([size.saturating_sub(idle), idle, max]);
    }

    pub fn render(&self) -> String {
        let mut o = String::new();
        head(
            &mut o,
            "awm_http_request_duration_seconds",
            "HTTP request duration in seconds.",
            "histogram",
        );
        for ([method, route, status], s) in lock(&self.http).iter() {
            let base = [
                ("method", method.as_str()),
                ("route", route.as_str()),
                ("status", status.as_str()),
            ];
            let mut cum = 0;
            for (b, n) in HTTP_DURATION_BUCKETS.iter().zip(s.counts) {
                cum += n;
                let le = b.to_string();
                let l = labels(&[base[0], base[1], base[2], ("le", &le)]);
                let _ = writeln!(o, "awm_http_request_duration_seconds_bucket{l} {cum}");
            }
            let l = labels(&[base[0], base[1], base[2], ("le", "+Inf")]);
            let _ = writeln!(o, "awm_http_request_duration_seconds_bucket{l} {}", s.count);
            let l = labels(&base);
            let _ = writeln!(o, "awm_http_request_duration_seconds_sum{l} {}", s.sum);
            let _ = writeln!(o, "awm_http_request_duration_seconds_count{l} {}", s.count);
        }
        let ws = (lock(&self.ws_clients))();
        gauge(
            &mut o,
            "awm_websocket_clients",
            "Open WebSocket clients.",
            ws,
        );
        let db = lock(&self.db_path).clone();
        let size = |p: Option<PathBuf>| {
            p.and_then(|p| std::fs::metadata(p).ok())
                .map_or(0, |m| m.len())
        };
        let wal = db.clone().map(|p| {
            let mut s = p.into_os_string();
            s.push("-wal");
            PathBuf::from(s)
        });
        gauge(
            &mut o,
            "awm_sqlite_db_bytes",
            "Size of the SQLite database file in bytes.",
            size(db),
        );
        gauge(
            &mut o,
            "awm_sqlite_wal_bytes",
            "Size of the SQLite WAL file in bytes.",
            size(wal),
        );
        gauge(
            &mut o,
            "process_resident_memory_bytes",
            "Resident memory size in bytes.",
            rss_bytes(),
        );
        gauge(
            &mut o,
            "process_uptime_seconds",
            "Process uptime in seconds.",
            self.start.elapsed().as_secs_f64(),
        );
        head(
            &mut o,
            "awm_build_info",
            "Build information (value is always 1).",
            "gauge",
        );
        let v = labels(&[("version", crate::util::SERVER_VERSION)]);
        let _ = writeln!(o, "awm_build_info{v} 1");
        let ob = |i: usize| self.outbox[i].load(Ordering::Relaxed);
        gauge(
            &mut o,
            "awm_mail_outbox_pending",
            "Email deliveries waiting to be sent.",
            ob(0),
        );
        gauge(
            &mut o,
            "awm_mail_outbox_failed",
            "Email deliveries that failed for good.",
            ob(1),
        );
        gauge(
            &mut o,
            "awm_webhook_outbox_pending",
            "Webhook deliveries waiting or in flight (pending + sending).",
            ob(2),
        );
        gauge(
            &mut o,
            "awm_webhook_outbox_failed",
            "Webhook deliveries that failed.",
            ob(3),
        );
        gauge(
            &mut o,
            "awm_embeddings_enabled",
            "Semantic search embeddings are enabled (0/1).",
            0,
        );
        gauge(
            &mut o,
            "awm_embeddings_ready",
            "The embeddings model answered and vectors are served (0/1).",
            0,
        );
        gauge(
            &mut o,
            "awm_embeddings_pending",
            "Items still waiting for an embedding.",
            0,
        );
        gauge(
            &mut o,
            "awm_embeddings_embedded",
            "Items that have an embedding.",
            0,
        );
        gauge(
            &mut o,
            "awm_leader",
            "This instance holds the leader lease (0/1); background loops run only on the leader.",
            u8::from(self.leader()),
        );
        let s = *lock(&self.sweeps);
        counter(
            &mut o,
            "awm_stale_sweeps_total",
            "Stale-sweeper ticks run by this instance.",
            s[0],
        );
        counter(
            &mut o,
            "awm_stale_sweep_errors_total",
            "Stale-sweeper ticks in which a step threw.",
            s[1],
        );
        counter(
            &mut o,
            "awm_agents_marked_stale_total",
            "Agents marked stale by the sweeper.",
            s[2],
        );
        counter(
            &mut o,
            "awm_tasks_orphaned_total",
            "Open tasks orphaned by the stale sweep.",
            s[3],
        );
        counter(
            &mut o,
            "awm_agents_removed_total",
            "Idle agents removed by the cleanup sweep.",
            s[4],
        );
        labelled(
            &mut o,
            "awm_agent_auth_total",
            "Verifications of the acting agent by outcome (ok, missing, mismatch, legacy).",
            "outcome",
            &self.agent_auth,
            &AGENT_AUTH_OUTCOMES,
        );
        labelled(
            &mut o,
            "awm_unhandled_errors_total",
            "Unhandled errors caught (route handler, unhandled rejection, uncaught exception).",
            "source",
            &self.unhandled,
            &UNHANDLED_SOURCES,
        );
        let last = *lock(&self.last_sweep);
        gauge(
            &mut o,
            "awm_stale_sweep_last_run_timestamp_seconds",
            "Unix time of the last stale-sweeper tick (0 = none yet on this instance).",
            last,
        );
        gauge(
            &mut o,
            "awm_backup_last_success_timestamp_seconds",
            "Unix time of the last successful backup run seen by this instance (0 = none yet).",
            *lock(&self.last_backup_ok),
        );
        if let Some([in_use, idle, max]) = *lock(&self.db_pool) {
            head(
                &mut o,
                "awm_db_pool_connections",
                "PostgreSQL connections of this instance's pool.",
                "gauge",
            );
            let _ = writeln!(
                o,
                "awm_db_pool_connections{{state=\"in_use\"}} {in_use}\nawm_db_pool_connections{{state=\"idle\"}} {idle}"
            );
            gauge(
                &mut o,
                "awm_db_pool_max_connections",
                "Upper limit of the PostgreSQL pool.",
                max,
            );
        }
        o
    }
}

/// `((mail pending, mail failed), (webhook pending, webhook failed))`; `sending` webhook rows count as pending. A
/// failing query reports 0 (the scrape must answer).
pub async fn outbox_counts(pool: &awm_db::Pool) -> ((i64, i64), (i64, i64)) {
    async fn counts(pool: &awm_db::Pool, sql: &'static str) -> (i64, i64) {
        let rows: Vec<(String, i64)> = awm_db::query_as(sql)
            .fetch_all(pool)
            .await
            .unwrap_or_default();
        let n = |s: &str| rows.iter().find(|r| r.0 == s).map_or(0, |r| r.1);
        (n("pending") + n("sending"), n("failed"))
    }
    const MAIL: &str = "SELECT status, COUNT(*) FROM mail_deliveries GROUP BY status";
    const HOOKS: &str = "SELECT status, COUNT(*) FROM webhook_deliveries GROUP BY status";
    (counts(pool, MAIL).await, counts(pool, HOOKS).await)
}

/// A labelled counter: the known label values first (in `order`, 0 until seen), then any other seen value.
fn labelled(
    o: &mut String,
    name: &str,
    help: &str,
    key: &str,
    m: &Mutex<BTreeMap<String, u64>>,
    order: &[&str],
) {
    head(o, name, help, "counter");
    let m = lock(m);
    let extra = m
        .keys()
        .filter(|k| !order.contains(&k.as_str()))
        .map(String::as_str);
    for k in order.iter().copied().chain(extra) {
        let n = m.get(k).copied().unwrap_or(0);
        let _ = writeln!(o, "{name}{} {n}", labels(&[(key, k)]));
    }
}

/// Resident set size from `/proc/self/statm` (pages of 4 KiB); 0 where it is not available.
fn rss_bytes() -> u64 {
    std::fs::read_to_string("/proc/self/statm")
        .ok()
        .and_then(|s| s.split_whitespace().nth(1)?.parse::<u64>().ok())
        .map_or(0, |pages| pages * 4096)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pool_metrics_only_after_a_pool_was_set() {
        let m = AppMetrics::new();
        assert!(!m.render().contains("awm_db_pool"));
        m.set_db_pool(5, 3, 10);
        let text = m.render();
        assert!(text.contains("awm_db_pool_connections{state=\"in_use\"} 2\n"));
        assert!(text.contains("awm_db_pool_connections{state=\"idle\"} 3\n"));
        assert!(text.ends_with("awm_db_pool_max_connections 10\n"));
    }

    #[test]
    fn renders_node_shaped_text() {
        let m = AppMetrics::new();
        m.observe_http("GET", "/api/health", 200, 0.003);
        m.observe_http("GET", "/api/health", 200, 20.0);
        m.record_agent_auth("ok");
        m.record_unhandled_error("http");
        m.set_leader(|| true);
        m.set_outbox((1, 2), (3, 4));
        let t = m.render();
        let series = "method=\"GET\",route=\"/api/health\",status=\"200\"";
        for l in [
            "# HELP awm_http_request_duration_seconds HTTP request duration in seconds."
                .to_string(),
            "# TYPE awm_http_request_duration_seconds histogram".to_string(),
            format!("awm_http_request_duration_seconds_bucket{{{series},le=\"0.005\"}} 1"),
            format!("awm_http_request_duration_seconds_bucket{{{series},le=\"10\"}} 1"),
            format!("awm_http_request_duration_seconds_bucket{{{series},le=\"+Inf\"}} 2"),
            format!("awm_http_request_duration_seconds_sum{{{series}}} 20.003"),
            format!("awm_http_request_duration_seconds_count{{{series}}} 2"),
            "awm_agent_auth_total{outcome=\"ok\"} 1".to_string(),
            "awm_agent_auth_total{outcome=\"legacy\"} 0".to_string(),
            "awm_unhandled_errors_total{source=\"http\"} 1".to_string(),
            "awm_unhandled_errors_total{source=\"uncaughtException\"} 0".to_string(),
            "awm_leader 1".to_string(),
            "awm_mail_outbox_failed 2".to_string(),
            "awm_webhook_outbox_pending 3".to_string(),
            "awm_stale_sweeps_total 0".to_string(),
            "awm_stale_sweep_last_run_timestamp_seconds 0".to_string(),
        ] {
            assert!(t.lines().any(|x| x == l), "missing {l}\n{t}");
        }
        let v = crate::util::SERVER_VERSION;
        assert!(t.contains(&format!("awm_build_info{{version=\"{v}\"}} 1")));
        assert!(!t.contains("nodejs_"));
        assert!(t.ends_with('\n'));
    }

    #[test]
    fn sweep_updates_counters() {
        let m = AppMetrics::new();
        m.record_sweep(SweepReport {
            failed: true,
            agents_marked_stale: 2,
            tasks_orphaned: 1,
            agents_removed: 3,
        });
        let t = m.render();
        assert!(t.contains("awm_stale_sweeps_total 1\n"));
        assert!(t.contains("awm_stale_sweep_errors_total 1\n"));
        assert!(t.contains("awm_agents_marked_stale_total 2\n"));
        assert!(!t.contains("awm_stale_sweep_last_run_timestamp_seconds 0\n"));
    }
}
