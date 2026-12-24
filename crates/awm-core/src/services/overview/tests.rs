//! Ported from `overview.test.ts`. Node drives the services under a fake clock; here the rows are inserted with
//! their timestamps (the activity rows are what the throughput replay reads) and `get` takes `now_ms`.

use super::*;
use crate::events::EventBus;
use awm_db::Db;
use awm_shared::model_d::ServerEvent;

fn ms(iso: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(iso)
        .unwrap()
        .timestamp_millis()
}

async fn fx() -> (ServiceContext, Arc<OverviewService>) {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let svc = Services::new(ctx.clone()).start().get::<OverviewService>();
    (ctx, svc)
}

async fn run(ctx: &ServiceContext, sql: &str) {
    awm_db::query(awm_db::sqlx::AssertSqlSafe(sql.to_string()))
        .execute(ctx.db.pool())
        .await
        .unwrap();
}

/// A task created at `created` and, for `done_at`, moved to done then (one `-> done` activity row).
async fn task(
    ctx: &ServiceContext,
    id: &str,
    project: &str,
    created: &str,
    done_at: &[&str],
    status: &str,
) {
    run(
        ctx,
        &format!(
            "INSERT INTO tasks (id, project_id, title, status, created_at, updated_at) VALUES ('{id}', '{project}', '{id}', '{status}', '{created}', '{created}')"
        ),
    )
    .await;
    for (i, at) in done_at.iter().enumerate() {
        run(
            ctx,
            &format!(
                "INSERT INTO activity (id, project_id, task_id, type, payload, created_at) VALUES ('{id}-{i}', '{project}', '{id}', 'task.status_changed', '{{\"from\":\"todo\",\"to\":\"done\"}}', '{at}')"
            ),
        )
        .await;
    }
}

async fn projects(ctx: &ServiceContext) {
    run(
        ctx,
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('pa', 'alpha', 't', 't'), ('pb', 'beta', 't', 't')",
    )
    .await;
}

// Ported from overview.test.ts "counts created/completed per ISO week across projects, once per task, ignoring deleted tasks"
#[tokio::test]
async fn weekly_throughput() {
    let (ctx, svc) = fx().await;
    projects(&ctx).await;
    task(&ctx, "old", "pa", "2026-02-25T10:00:00.000Z", &[], "todo").await;
    // reopened: done on 02-26, reopened, done again on 03-17: only the latest `-> done` counts.
    task(
        &ctx,
        "reopened",
        "pb",
        "2026-02-25T10:00:00.000Z",
        &["2026-02-26T10:00:00.000Z", "2026-03-17T10:00:00.000Z"],
        "done",
    )
    .await;
    task(
        &ctx,
        "doomed",
        "pa",
        "2026-02-25T10:00:00.000Z",
        &["2026-02-26T10:00:00.000Z"],
        "done",
    )
    .await;
    run(
        &ctx,
        "UPDATE tasks SET deleted_at = '2026-03-17T10:00:00.000Z' WHERE id = 'doomed'",
    )
    .await;
    task(
        &ctx,
        "fresh",
        "pb",
        "2026-03-17T10:00:00.000Z",
        &["2026-03-17T10:00:00.000Z"],
        "done",
    )
    .await;

    let o = svc
        .get(Some(ms("2026-03-18T12:00:00Z")), &VisibleProjects::All)
        .await
        .unwrap();
    assert_eq!(o.throughput.len(), 8);
    let by = |w: &str| {
        o.throughput
            .iter()
            .find(|b| b.week_start == w)
            .unwrap()
            .clone()
    };
    let w = by("2026-02-23");
    assert_eq!((w.created, w.completed, w.partial), (2, 0, false)); // old + reopened (doomed deleted)
    let w = by("2026-03-16");
    assert_eq!((w.created, w.completed, w.partial), (1, 2, true)); // fresh; reopened (latest done) + fresh
    assert_eq!(o.throughput.iter().map(|b| b.completed).sum::<u64>(), 2);
    // The JSON round-trips through the schema type.
    let v = serde_json::to_value(&o).unwrap();
    assert_eq!(serde_json::from_value::<Overview>(v.clone()).unwrap(), o);
    assert_eq!(v["throughput"][0]["weekStart"], "2026-01-26");
}

// Ported from overview.test.ts "buckets completions per UTC day: 7 zero-filled days, today partial, old ones ignored, absent in summary"
#[tokio::test]
async fn daily_throughput() {
    let (ctx, svc) = fx().await;
    projects(&ctx).await;
    task(
        &ctx,
        "old",
        "pa",
        "2026-03-10T08:00:00.000Z",
        &["2026-03-10T08:00:00.000Z"],
        "done",
    )
    .await;
    task(
        &ctx,
        "yest",
        "pa",
        "2026-03-10T08:00:00.000Z",
        &["2026-03-17T23:30:00.000Z"],
        "done",
    )
    .await;
    task(
        &ctx,
        "today",
        "pa",
        "2026-03-10T08:00:00.000Z",
        &["2026-03-18T01:00:00.000Z"],
        "done",
    )
    .await;

    let o = svc
        .get(Some(ms("2026-03-18T12:00:00Z")), &VisibleProjects::All)
        .await
        .unwrap();
    let d = o.throughput_daily.clone().unwrap();
    let dates: Vec<&str> = d.iter().map(|x| x.date.as_str()).collect();
    assert_eq!(
        dates,
        [
            "2026-03-12",
            "2026-03-13",
            "2026-03-14",
            "2026-03-15",
            "2026-03-16",
            "2026-03-17",
            "2026-03-18"
        ]
    );
    assert_eq!(
        d.iter().map(|x| x.completed).collect::<Vec<_>>(),
        [0, 0, 0, 0, 0, 1, 1]
    );
    assert_eq!(
        d.iter().map(|x| x.partial).collect::<Vec<_>>(),
        [false, false, false, false, false, false, true]
    );
    let s = serde_json::to_value(summarize_overview(&o, &HashMap::new())).unwrap();
    assert!(s.get("throughputDaily").is_none());
}

// Added: ordering, visibility, agents and the summary projection (no vitest case in overview.test.ts).
#[tokio::test]
async fn tasks_agents_and_summary() {
    let (ctx, svc) = fx().await;
    projects(&ctx).await;
    run(
        &ctx,
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES \
         ('a1', 'alice', 'pa', 't', '2026-03-18T11:59:00.000Z'), ('a2', 'old', 'pa', 't', '2026-03-01T00:00:00.000Z'), \
         ('a3', 'assignee', 'pa', 't', '2026-03-01T00:00:00.000Z'), ('a4', 'other', 'pb', 't', '2026-03-18T11:59:30.000Z')",
    )
    .await;
    for (id, p, status, upd) in [
        ("r1", "pa", "in_review", "2026-03-18T10:00:00.000Z"),
        ("b1", "pa", "blocked", "2026-03-18T10:00:00.000Z"),
        ("b2", "pa", "blocked", "2026-03-18T09:00:00.000Z"),
        ("w1", "pa", "in_progress", "2026-03-18T08:00:00.000Z"),
        ("w2", "pa", "in_progress", "2026-03-18T09:00:00.000Z"),
        ("q1", "pa", "todo", "2026-03-18T07:00:00.000Z"),
        ("d1", "pa", "done", "2026-03-18T07:00:00.000Z"),
        ("x1", "pb", "in_review", "2026-03-18T07:00:00.000Z"),
    ] {
        task(&ctx, id, p, "2026-03-01T00:00:00.000Z", &[], status).await;
        run(
            &ctx,
            &format!("UPDATE tasks SET updated_at = '{upd}' WHERE id = '{id}'"),
        )
        .await;
    }
    run(
        &ctx,
        "UPDATE tasks SET assigned_agent_id = 'a3' WHERE id = 'b2'",
    )
    .await;
    run(
        &ctx,
        "INSERT INTO questions (id, task_id, project_id, question, status, created_at, updated_at) VALUES ('qq', 'q1', 'pa', 'why?', 'open', 't', 't')",
    )
    .await;

    let now = Some(ms("2026-03-18T12:00:00Z"));
    let o = svc.get(now, &VisibleProjects::All).await.unwrap();
    let ids: Vec<&str> = o.tasks.iter().map(|t| t.task.id.as_str()).collect();
    // needs_input, in_review (newest, id), blocked, in_progress (newest first); todo/done without question are out.
    assert_eq!(ids, ["q1", "r1", "x1", "b1", "b2", "w2", "w1"]);
    assert_eq!(o.tasks[0].project_name, "alpha");
    assert_eq!(o.tasks[2].project_name, "beta");
    let names: Vec<&str> = o.agents.iter().map(|a| a.agent.name.as_str()).collect();
    assert_eq!(names, ["other", "alice", "assignee"]);

    // claimedAt: the latest claim / assignment of an assigned task; other updates and unassigned tasks give none.
    run(
        &ctx,
        "UPDATE tasks SET assigned_agent_id = 'a3' WHERE id IN ('w1', 'w2')",
    )
    .await;
    for (i, (id, kind, payload, at)) in [
        ("b2", "task.updated", r#"{"changed":["title"]}"#, "01"),
        ("w1", "task.claimed", "{}", "02"),
        (
            "w1",
            "task.updated",
            r#"{"changed":["assignedAgentId"]}"#,
            "03",
        ),
        ("w1", "task.updated", r#"{"changed":["notes"]}"#, "04"),
        ("w2", "task.claimed", "{}", "05"),
        ("r1", "task.claimed", "{}", "06"),
    ]
    .into_iter()
    .enumerate()
    {
        run(
            &ctx,
            &format!(
                "INSERT INTO activity (id, project_id, task_id, type, payload, created_at) VALUES ('c{i}', 'pa', '{id}', '{kind}', '{payload}', '2026-03-{at}T00:00:00.000Z')"
            ),
        )
        .await;
    }
    let o = svc.get(now, &VisibleProjects::All).await.unwrap();
    let s = summarize_overview(&o, &svc.claimed_at(&o).await.unwrap());
    let claimed: Vec<(&str, &str)> = s
        .tasks
        .iter()
        .filter_map(|t| Some((t.id.as_str(), t.claimed_at.as_deref()?)))
        .collect();
    assert_eq!(
        claimed,
        [
            ("w2", "2026-03-05T00:00:00.000Z"),
            ("w1", "2026-03-03T00:00:00.000Z")
        ]
    );
    assert_eq!(
        (
            s.counts.needs_input,
            s.counts.in_review,
            s.counts.blocked,
            s.counts.in_progress
        ),
        (1, 2, 2, 2)
    );
    let sids: Vec<&str> = s.tasks.iter().map(|t| t.id.as_str()).collect();
    assert_eq!(sids, ["q1", "r1", "x1", "b2", "w2", "w1"]); // unassigned blocked b1 is left out

    let only_a = VisibleProjects::Some(["pa".to_string()].into_iter().collect());
    let o = svc.get(now, &only_a).await.unwrap();
    assert!(o.tasks.iter().all(|t| t.task.project_id == "pa"));
    assert!(o.agents.iter().all(|a| a.agent.project_id == "pa"));
}
