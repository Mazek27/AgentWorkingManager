//! Rust half of the Rust-vs-Node comparison of the read-model services on a real database copy
//! (`scripts/compare-rust-node/README.md`). Reads the clock, the windows and the task ids from the Node dump, calls the
//! same services and writes `rust.json` next to it. Never run on a live database: it opens the copy read-write.
//!
//!   node scripts/cargo.mjs test -p awm-core --test compare_node -- --ignored
//!
//! Directory: `AWM_COMPARE_DIR`, else `<repo>/target/compare` (holding `rust.db` and `node.json`).

use awm_core::events::EventBus;
use awm_core::services::Services;
use awm_core::services::access::VisibleProjects;
use awm_core::services::agent_cost::AgentCostService;
use awm_core::services::context::ServiceContext;
use awm_core::services::metrics::{MetricsOptions, MetricsService};
use awm_core::services::overview::{OverviewService, summarize_overview};
use awm_core::services::task_queries as tq;
use awm_core::services::tasks::{GetTaskOptions, TasksService};
use awm_core::services::timeline::{TimelineService, TimelineWindow};
use awm_core::services::trace::TraceService;
use awm_db::Db;
use awm_shared::helpers::model_prices::DEFAULT_MODEL_PRICES;
use serde_json::{Map, Value, json};
use std::path::PathBuf;

/// A service result as JSON; an error becomes `{ "error": ... }` (awm-core has no direct serde dependency).
macro_rules! to_json {
    ($r:expr) => {
        match $r {
            Ok(v) => serde_json::to_value(v).unwrap(),
            Err(e) => json!({ "error": format!("{e:?}") }),
        }
    };
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a database copy and the Node dump (scripts/compare-rust-node)"]
async fn compare_with_node_dump() {
    let dir = std::env::var_os("AWM_COMPARE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target/compare"));
    let node: Value =
        serde_json::from_slice(&std::fs::read(dir.join("node.json")).expect("node.json")).unwrap();
    let now = node["now"].as_i64().unwrap();
    let db = Db::open(dir.join("rust.db")).await.unwrap();
    let svc = Services::new(ServiceContext::new(db.clone(), EventBus::new())).start();

    let overview = svc
        .get::<OverviewService>()
        .get(Some(now), &VisibleProjects::All)
        .await
        .unwrap();
    let summary = summarize_overview(&overview);
    let mut out = Map::new();
    out.insert("now".into(), json!(now));
    out.insert("overview".into(), serde_json::to_value(&overview).unwrap());
    out.insert("summary".into(), serde_json::to_value(summary).unwrap());
    out.insert(
        "agentCosts".into(),
        to_json!(svc.get::<AgentCostService>().list().await),
    );

    let project_ids: Vec<String> = node["metrics"]
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect();
    let (mut metrics, mut timeline) = (Map::new(), Map::new());
    for pid in &project_ids {
        let mut m = Map::new();
        for (name, w) in node["metricsWindows"].as_object().unwrap() {
            let opts = MetricsOptions {
                from: w["from"].as_str().unwrap().into(),
                to: w["to"].as_str().unwrap().into(),
                include_subtasks: w["includeSubtasks"].as_bool().unwrap_or(false),
                include_archived: w["includeArchived"].as_bool().unwrap_or(false),
                weeks: w["weeks"].as_i64(),
            };
            let r = svc
                .get::<MetricsService>()
                .for_project_at(pid, &opts, now)
                .await;
            m.insert(name.clone(), to_json!(r));
        }
        metrics.insert(pid.clone(), Value::Object(m));
        let mut t = Map::new();
        for (name, w) in node["timelineWindows"].as_object().unwrap() {
            let win = TimelineWindow {
                from: w["from"].as_str().unwrap().into(),
                to: w["to"].as_str().unwrap().into(),
                gap_ms: w["gapMs"].as_i64().unwrap(),
            };
            let r = svc.get::<TimelineService>().get(pid, &win, Some(now)).await;
            t.insert(name.clone(), to_json!(r));
        }
        timeline.insert(pid.clone(), Value::Object(t));
    }
    out.insert("metrics".into(), Value::Object(metrics));
    out.insert("timeline".into(), Value::Object(timeline));

    let (mut trace, mut actual) = (Map::new(), Map::new());
    let mut conn = db.pool().acquire().await.unwrap();
    for id in node["taskIds"].as_array().unwrap() {
        let id = id.as_str().unwrap();
        trace.insert(
            id.into(),
            to_json!(svc.get::<TraceService>().get(id, Some(now)).await),
        );
        let detail = svc
            .get::<TasksService>()
            .get(
                id,
                GetTaskOptions {
                    include_deleted: false,
                    activity_limit: Some(0),
                },
            )
            .await;
        let v = match detail {
            Ok(Some(d)) => {
                let row = awm_db::repo::tasks::get(&mut conn, id)
                    .await
                    .unwrap()
                    .unwrap();
                let a = tq::actual_of_task_at(&mut conn, &row, now).await.unwrap();
                let subs = tq::subtask_actuals_at(&mut conn, id, &d.subtasks, now)
                    .await
                    .unwrap();
                json!({
                    "actualMinutes": a.as_ref().map(|(m, _)| *m),
                    "actualSource": a.map(|(_, s)| s),
                    "effort": tq::effort_totals(&d.subtasks, &DEFAULT_MODEL_PRICES),
                    "subtaskActualMinutes": subs,
                })
            }
            Ok(None) => Value::Null,
            Err(e) => json!({ "error": format!("{e:?}") }),
        };
        actual.insert(id.into(), v);
    }
    out.insert("trace".into(), Value::Object(trace));
    out.insert("actual".into(), Value::Object(actual));
    std::fs::write(
        dir.join("rust.json"),
        serde_json::to_vec(&Value::Object(out)).unwrap(),
    )
    .unwrap();
}
