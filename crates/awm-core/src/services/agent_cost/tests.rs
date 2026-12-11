//! Ported from `agent-cost.test.ts` and `http/agent-cost.test.ts` (service level: the route only serves `list`).

use super::*;
use crate::events::EventBus;
use awm_db::Db;
use awm_shared::helpers::model_prices::DEFAULT_MODEL_PRICES;
use awm_shared::model_d::ServerEvent;
use serde_json::{Value, json};
use std::sync::Arc;

fn eff(v: Value) -> Effort {
    let mut base =
        json!({"seconds": 60, "measuredAt": "2026-01-01T00:10:00.000Z", "agentId": "a1"});
    base.as_object_mut()
        .unwrap()
        .extend(v.as_object().unwrap().clone());
    serde_json::from_value(base).unwrap()
}

fn row(effort: Effort) -> AgentCostRow {
    AgentCostRow {
        project_id: "p".into(),
        effort,
    }
}

// Ported from agent-cost.test.ts "sums time and priced cost per agent, skips efforts without an agent, null cost when nothing is priced"
#[test]
fn sums_time_and_priced_cost_per_agent_skips_efforts_without_an_agent() {
    let r = build_agent_costs(
        &[
            row(eff(
                json!({"seconds": 10, "outputTokens": 1_000_000, "model": "claude-opus-4-5"}),
            )),
            row(eff(
                json!({"seconds": 5, "outputTokens": 1_000_000, "model": "claude-opus-4-5"}),
            )),
            row(eff(json!({"agentId": "a2", "seconds": 7}))),
            row(eff(json!({"agentId": null, "seconds": 99}))),
        ],
        &DEFAULT_MODEL_PRICES,
    );
    assert_eq!(
        r.iter().map(|x| x.agent_id.as_str()).collect::<Vec<_>>(),
        vec!["a1", "a2"]
    );
    assert_eq!((r[0].entries, r[0].seconds), (2, 15));
    assert!(r[0].cost_usd.unwrap() > 0.0);
    assert_eq!((r[1].entries, r[1].seconds, r[1].cost_usd), (1, 7, None));
}

// Ported from agent-cost.test.ts "sums time and priced cost per agent, ..." (the sort of `agentId.localeCompare`; the expected orders come from `node -e` with `localeCompare`)
#[test]
fn locale_compare_orders_mixed_case_ids_like_node() {
    fn sorted<'a>(ids: &[&'a str]) -> Vec<&'a str> {
        let mut v = ids.to_vec();
        v.sort_by(|a, b| locale_compare(a, b));
        v
    }
    assert_eq!(
        sorted(&[
            "a1", "A1", "a2", "b", "B", "a_1", "a-1", "a10", "A-1", "Zed", "zed", "1a", "_x", "-x",
            "x", "X"
        ]),
        vec![
            "_x", "-x", "1a", "a_1", "a-1", "A-1", "a1", "A1", "a10", "a2", "b", "B", "x", "X",
            "zed", "Zed"
        ]
    );
    assert_eq!(
        sorted(&[
            "agent-b", "agent_b", "Agent-a", "agent-A", "a", "A", "aB", "Ab", "ab", "aa", "AA"
        ]),
        vec![
            "a", "A", "aa", "AA", "ab", "aB", "Ab", "agent_b", "agent-A", "Agent-a", "agent-b"
        ]
    );
    assert_eq!(locale_compare("a", "a"), Ordering::Equal);
}

// Ported from agent-cost.test.ts "sums time and priced cost per agent, ..." (the project of an agent is the one of its first effort)
#[test]
fn an_agent_carries_the_project_of_its_first_effort() {
    let mut rows = vec![row(eff(json!({})))];
    rows[0].project_id = "p1".into();
    rows.push(row(eff(json!({"seconds": 1}))));
    rows[1].project_id = "p2".into();
    let r = build_agent_costs(&rows, &DEFAULT_MODEL_PRICES);
    assert_eq!(
        (r.len(), r[0].project_id.as_str(), r[0].entries),
        (1, "p1", 2)
    );
}

async fn fx() -> (ServiceContext, Arc<AgentCostService>) {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.pool()).await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let svc = Services::new(ctx.clone()).start().get::<AgentCostService>();
    for sql in [
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'demo', 't', 't')",
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('alice-id', 'alice', 'p1', 't', 't')",
        "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t1', 'p1', 'T', 't', 't')",
        "INSERT INTO tasks (id, project_id, title, created_at, updated_at, deleted_at) VALUES ('t2', 'p1', 'T', 't', 't', 't')",
    ] {
        sql_exec(&ctx, sql).await;
    }
    (ctx, svc)
}

async fn sql_exec(ctx: &ServiceContext, q: &str) {
    awm_db::sqlx::query(awm_db::sqlx::AssertSqlSafe(q))
        .execute(ctx.db.pool())
        .await
        .unwrap();
}

async fn subtask(ctx: &ServiceContext, id: &str, task: &str, effort: Option<&str>, deleted: bool) {
    let effort = effort.map_or("NULL".to_string(), |e| format!("'{e}'"));
    let deleted = if deleted { "'t'" } else { "NULL" };
    sql_exec(
        ctx,
        &format!(
            "INSERT INTO subtasks (id, task_id, title, created_at, updated_at, effort, deleted_at) \
             VALUES ('{id}', '{task}', 'One', 't', 't', {effort}, {deleted})"
        ),
    )
    .await;
}

// Ported from http/agent-cost.test.ts "lists the measured effort of each agent (and is not shadowed by /api/agents/:id)"
#[tokio::test]
async fn lists_the_measured_effort_of_each_agent() {
    let (ctx, svc) = fx().await;
    subtask(
        &ctx,
        "s1",
        "t1",
        Some(r#"{"seconds":30,"inputTokens":10,"outputTokens":1000000,"model":"claude-opus-4-5","measuredAt":"2026-01-01T00:00:00.000Z","agentId":"alice-id"}"#),
        false,
    )
    .await;
    let rows = svc.list().await.unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(
        (
            rows[0].agent_id.as_str(),
            rows[0].project_id.as_str(),
            rows[0].entries,
            rows[0].seconds
        ),
        ("alice-id", "p1", 1, 30)
    );
    assert!(rows[0].cost_usd.unwrap() > 0.0);
}

// Ported from agent-cost.test.ts "sums time and priced cost per agent, ..." (only the efforts of live subtasks of live tasks count)
#[tokio::test]
async fn ignores_unmeasured_deleted_and_unparseable_efforts() {
    let (ctx, svc) = fx().await;
    let e = |agent: &str, secs: i64| {
        format!(
            r#"{{"seconds":{secs},"measuredAt":"2026-01-01T00:00:00.000Z","agentId":"{agent}"}}"#
        )
    };
    subtask(&ctx, "s1", "t1", Some(&e("alice-id", 10)), false).await;
    subtask(&ctx, "s2", "t1", Some(&e("alice-id", 5)), false).await;
    subtask(&ctx, "s3", "t1", None, false).await;
    subtask(&ctx, "s4", "t1", Some(&e("alice-id", 100)), true).await;
    subtask(&ctx, "s5", "t2", Some(&e("alice-id", 100)), false).await;
    subtask(&ctx, "s6", "t1", Some("not json"), false).await;
    let rows = svc.list().await.unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(
        (rows[0].entries, rows[0].seconds, rows[0].cost_usd),
        (2, 15, None)
    );
}
