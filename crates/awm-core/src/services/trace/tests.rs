//! Ported from `trace.test.ts` (and the service part of `http/trace.test.ts`). The service cases insert rows with SQL
//! because the tasks / subtasks / agents services are not ported yet.

use super::*;
use crate::events::EventBus;
use awm_db::Db;
use awm_shared::model_a::EffortInput;
use awm_shared::model_d::ServerEvent;

fn eff(f: impl FnOnce(&mut EffortInput)) -> Effort {
    let mut input = EffortInput {
        seconds: 60,
        input_tokens: None,
        output_tokens: None,
        cache_read_tokens: None,
        model: None,
    };
    f(&mut input);
    Effort {
        input,
        measured_at: "2026-01-01T00:10:00.000Z".into(),
        agent_id: None,
    }
}

fn row(
    subtask_id: Option<&str>,
    to: &str,
    at: &str,
    agent: Option<&str>,
    task_id: &str,
) -> TraceStatusRow {
    TraceStatusRow {
        subtask_id: subtask_id.map(str::to_string),
        task_id: task_id.into(),
        to: to.into(),
        agent_name: agent.map(str::to_string),
        created_at: format!("2026-01-01T{at}.000Z"),
    }
}

fn step(id: &str, title: &str, status: &str, effort: Option<Effort>) -> TraceStep {
    TraceStep {
        id: id.into(),
        title: title.into(),
        status: status.into(),
        effort,
    }
}

const NOW: &str = "2026-01-01T01:00:00.000Z";

fn input<'a>(
    steps: Vec<TraceStep>,
    children: Vec<TraceChild>,
    rows: Vec<TraceStatusRow>,
) -> TraceInput<'a> {
    TraceInput {
        steps,
        children,
        rows,
        agent_names: HashMap::new(),
        prices: &DEFAULT_MODEL_PRICES,
        now: NOW.into(),
    }
}

// Ported from trace.test.ts "sumEfforts sums, picks the dominant model and prices only priced entries"
#[test]
fn sums_picks_the_dominant_model_and_prices_only_priced_entries() {
    let r = sum_efforts(
        &[
            eff(|e| {
                e.seconds = 10;
                e.output_tokens = Some(1_000_000);
                e.model = Some("claude-opus-4-5".into());
            }),
            eff(|e| {
                e.seconds = 5;
                e.input_tokens = Some(4);
                e.output_tokens = Some(2);
                e.model = Some("unknown-model".into());
            }),
        ],
        &DEFAULT_MODEL_PRICES,
    )
    .unwrap();
    assert_eq!(
        (r.seconds, r.input_tokens, r.output_tokens),
        (15, 4, 1_000_002)
    );
    assert_eq!(r.model.as_deref(), Some("claude-opus-4-5"));
    // 1M output tokens at 25 USD per 1M
    assert_eq!(r.cost_usd, Some(25.0));
}

// Ported from trace.test.ts "sumEfforts is null without efforts and costUsd null without a price"
#[test]
fn is_none_without_efforts_and_cost_none_without_a_price() {
    assert_eq!(sum_efforts(&[], &DEFAULT_MODEL_PRICES), None);
    assert_eq!(
        sum_efforts(&[eff(|_| {})], &DEFAULT_MODEL_PRICES)
            .unwrap()
            .cost_usd,
        None
    );
}

// Ported from trace.test.ts "buildTrace spans from the first in_progress to the last terminal change; ..."
#[test]
fn spans_from_the_first_in_progress_to_the_last_terminal_change() {
    let r = |s, to, at| row(Some(s), to, at, Some("main"), "t1");
    let t = build_trace(
        "t1",
        input(
            vec![
                step(
                    "a",
                    "A",
                    "done",
                    Some(eff(|e| {
                        e.model = Some("claude-sonnet-4-5".into());
                        e.output_tokens = Some(10);
                    })),
                ),
                step("b", "B", "in_progress", None),
                step("c", "C", "todo", None),
                step("d", "D", "todo", None),
            ],
            vec![],
            vec![
                r("a", "in_progress", "00:00:00"),
                r("a", "blocked", "00:05:00"),
                r("a", "in_progress", "00:06:00"),
                r("a", "done", "00:10:00"),
                r("b", "in_progress", "00:11:00"),
                r("d", "in_progress", "00:12:00"),
                r("d", "todo", "00:13:00"),
            ],
        ),
    );
    let got: Vec<_> = t
        .nodes
        .iter()
        .map(|n| {
            (
                n.id.as_str(),
                &n.start[11..19],
                n.end.as_ref().map(|e| &e[11..19]),
            )
        })
        .collect();
    assert_eq!(
        got,
        [
            ("a", "00:00:00", Some("00:10:00")),
            ("b", "00:11:00", None),
            ("d", "00:12:00", Some("00:13:00")),
        ]
    );
    let effort = t.nodes[0].effort.as_ref().unwrap();
    assert_eq!(effort.model.as_deref(), Some("claude-sonnet-4-5"));
    assert_eq!(effort.output_tokens, 10);
}

// Ported from trace.test.ts "buildTrace nests subagent steps under the open parent step, flat when the parent is unknown"
#[test]
fn nests_subagent_steps_under_the_open_parent_step() {
    let r = |s, to, at, agent| row(Some(s), to, at, Some(agent), "t1");
    let t = build_trace(
        "t1",
        input(
            vec![
                step("p", "Parent", "done", None),
                step("s1", "Sub", "done", None),
                step("o", "Orphan sub", "done", None),
            ],
            vec![],
            vec![
                r("p", "in_progress", "00:00:00", "main"),
                r("s1", "in_progress", "00:01:00", "main/sub-1"),
                r("s1", "done", "00:02:00", "main/sub-1"),
                r("p", "done", "00:10:00", "main"),
                r("o", "in_progress", "00:20:00", "other/sub-9"),
                r("o", "done", "00:21:00", "other/sub-9"),
            ],
        ),
    );
    assert_eq!(
        t.nodes.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(),
        ["p", "o"]
    );
    assert_eq!(
        t.nodes[0]
            .children
            .iter()
            .map(|n| n.id.as_str())
            .collect::<Vec<_>>(),
        ["s1"]
    );
}

// Ported from trace.test.ts "buildTrace adds child tasks with their own span and summed effort"
#[test]
fn adds_child_tasks_with_their_own_span_and_summed_effort() {
    let t = build_trace(
        "t1",
        input(
            vec![],
            vec![TraceChild {
                id: "c1".into(),
                key: "AWM-2".into(),
                title: "Child".into(),
                status: "done".into(),
                efforts: vec![eff(|e| e.seconds = 7), eff(|e| e.seconds = 3)],
            }],
            vec![
                row(None, "in_progress", "00:00:00", Some("a"), "c1"),
                row(None, "done", "00:30:00", Some("a"), "c1"),
            ],
        ),
    );
    assert_eq!(t.nodes.len(), 1);
    let n = &t.nodes[0];
    assert_eq!(n.kind, TraceNodeKind::Task);
    assert_eq!(n.task_key.as_deref(), Some("AWM-2"));
    assert_eq!(n.end.as_deref(), Some("2026-01-01T00:30:00.000Z"));
    assert_eq!(n.effort.as_ref().unwrap().seconds, 10);
}

#[test]
fn sub_agent_names_follow_the_node_regex() {
    assert_eq!(sub_agent_parent("main/sub-1"), Some("main"));
    assert_eq!(sub_agent_parent("a/b/sub-x"), Some("a/b"));
    assert_eq!(sub_agent_parent("main/sub-"), None);
    assert_eq!(sub_agent_parent("main/sub-a/b"), None);
    assert_eq!(sub_agent_parent("/sub-a"), None);
    assert_eq!(sub_agent_parent("main"), None);
}

struct Fx {
    ctx: ServiceContext,
    svc: TraceService,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let svc = TraceService::build(&Services::new(ctx.clone()));
    Fx { ctx, svc }
}

impl Fx {
    async fn sql(&self, q: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(q))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }
}

// Ported from trace.test.ts "trace service unknown task throws NotFoundError"
#[tokio::test]
async fn unknown_task_is_not_found() {
    let f = fx().await;
    assert_eq!(
        f.svc.get("nope", None).await.unwrap_err(),
        AwmError::not_found("Task", "nope", None)
    );
}

// Ported from trace.test.ts "trace service builds steps from real status rows with effort and child tasks"
#[tokio::test]
async fn builds_steps_from_real_status_rows_with_effort_and_child_tasks() {
    let f = fx().await;
    let effort = r#"{"seconds":30,"inputTokens":100,"outputTokens":50,"model":"claude-opus-4-5","measuredAt":"2026-01-01T00:10:00.000Z","agentId":"a1"}"#;
    for sql in [
        "INSERT INTO projects (id, name, key, created_at, updated_at) VALUES ('p1', 'demo', 'AWM', 't', 't')",
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a1', 'alice', 'p1', 't', 't')",
        "INSERT INTO tasks (id, project_id, title, number, created_at, updated_at) VALUES ('epic', 'p1', 'Epic', 1, 't', 't')",
        "INSERT INTO tasks (id, project_id, title, number, parent_id, status, created_at, updated_at) VALUES ('kid', 'p1', 'Kid', 2, 'epic', 'in_progress', 't', 't')",
        "INSERT INTO subtasks (id, task_id, title, status, position, created_at, updated_at) VALUES ('one', 'epic', 'One', 'done', 0, 't', 't'), ('two', 'epic', 'Two', 'in_progress', 1, 't', 't')",
        &format!("UPDATE subtasks SET effort = '{effort}' WHERE id = 'one'"),
        "INSERT INTO activity (id, project_id, task_id, subtask_id, agent_id, agent_name, type, payload, created_at) VALUES \
         ('r1', 'p1', 'epic', 'one', 'a1', 'alice', 'subtask.status_changed', '{\"from\":\"todo\",\"to\":\"in_progress\"}', '2026-01-01T00:00:00.000Z'), \
         ('r2', 'p1', 'epic', 'one', 'a1', 'alice', 'subtask.status_changed', '{\"from\":\"in_progress\",\"to\":\"done\"}', '2026-01-01T00:05:00.000Z'), \
         ('r3', 'p1', 'epic', 'two', 'a1', 'alice', 'subtask.status_changed', '{\"to\":\"in_progress\"}', '2026-01-01T00:06:00.000Z'), \
         ('r4', 'p1', 'kid', NULL, 'a1', 'alice', 'task.status_changed', '{\"to\":\"in_progress\"}', '2026-01-01T00:07:00.000Z'), \
         ('r5', 'p1', 'epic', NULL, 'a1', 'alice', 'task.status_changed', '{\"to\":\"in_progress\"}', '2026-01-01T00:08:00.000Z')",
    ] {
        f.sql(sql).await;
    }
    let trace = f.svc.get("epic", Some(1_767_229_200_000)).await.unwrap();
    assert_eq!(trace.now, "2026-01-01T01:00:00.000Z");
    let got: Vec<_> = trace
        .nodes
        .iter()
        .map(|n| (n.kind, n.title.as_str(), n.status.as_str(), n.end.is_none()))
        .collect();
    assert_eq!(
        got,
        [
            (TraceNodeKind::Step, "One", "done", false),
            (TraceNodeKind::Step, "Two", "in_progress", true),
            (TraceNodeKind::Task, "Kid", "in_progress", true),
        ]
    );
    let one = &trace.nodes[0];
    assert_eq!(one.agent_name.as_deref(), Some("alice"));
    let e = one.effort.as_ref().unwrap();
    assert_eq!((e.seconds, e.input_tokens, e.output_tokens), (30, 100, 50));
    assert_eq!(e.model.as_deref(), Some("claude-opus-4-5"));
    assert!(e.cost_usd.unwrap() > 0.0);
    assert_eq!(trace.nodes[2].task_key.as_deref(), Some("AWM-2"));
    assert_eq!(f.svc.get("kid", None).await.unwrap().nodes, vec![]);
}

// Ported from http/trace.test.ts "a task in the trash is not found"
#[tokio::test]
async fn a_trashed_task_is_not_found() {
    let f = fx().await;
    f.sql(
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'demo', 't', 't')",
    )
    .await;
    f.sql("INSERT INTO tasks (id, project_id, title, deleted_at, created_at, updated_at) VALUES ('t1', 'p1', 'T', 't', 't', 't')")
        .await;
    assert!(matches!(
        f.svc.get("t1", None).await,
        Err(AwmError::NotFound(_))
    ));
}
