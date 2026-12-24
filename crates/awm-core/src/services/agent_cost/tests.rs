//! Ported from `agent-cost.test.ts` and `http/agent-cost.test.ts` (service level: the route only serves `list`).

use super::*;
use crate::events::EventBus;
use awm_db::Db;
use awm_shared::helpers::model_prices::DEFAULT_MODEL_PRICES;
use awm_shared::model_d::ServerEvent;
use serde_json::{Value, json};
use std::sync::Arc;

// Ported from model-prices.test.ts "empty / unset = defaults, no warning"
#[test]
fn empty_or_unset_is_the_defaults_without_a_warning() {
    for raw in [None, Some("  ")] {
        let (p, from_env) = effective_model_prices(raw, |m| panic!("warned: {m}"));
        assert!(!from_env);
        assert_eq!(p, *DEFAULT_MODEL_PRICES);
    }
}

// Ported from model-prices.test.ts "merges valid entries over the defaults (override and add), keys lower-cased"
#[test]
fn merges_valid_entries_over_the_defaults_with_lower_cased_keys() {
    let (p, from_env) = effective_model_prices(
        Some(
            r#"{"claude-opus-5":{"input":1,"output":2},"My-Model":{"input":3,"output":4,"cacheRead":0.5}}"#,
        ),
        |m| panic!("warned: {m}"),
    );
    assert!(from_env);
    let mp = |input, output, cache_read| ModelPrice {
        input,
        output,
        cache_read,
    };
    assert_eq!(p["claude-opus-5"], mp(1.0, 2.0, None));
    assert_eq!(p["my-model"], mp(3.0, 4.0, Some(0.5)));
    assert_eq!(
        p["claude-sonnet-5"],
        DEFAULT_MODEL_PRICES["claude-sonnet-5"]
    );
    assert_eq!(
        DEFAULT_MODEL_PRICES["claude-opus-5"],
        mp(5.0, 25.0, Some(0.5))
    );
}

// Ported from model-prices.test.ts "invalid JSON or schema = one warning and the defaults" (+ the zod texts)
#[test]
fn invalid_json_or_schema_is_one_warning_and_the_defaults() {
    for (raw, msg) in [
        ("{nope", "AWM_MODEL_PRICES ignored: invalid JSON ("),
        (
            r#"{"x":{"input":-1,"output":1}}"#,
            "AWM_MODEL_PRICES ignored: Too small: expected number to be >=0 at x.input",
        ),
        (
            r#"{"x":{"input":"a"}}"#,
            "AWM_MODEL_PRICES ignored: Invalid input: expected number, received string at x.input",
        ),
        (
            r#"{"x":{"input":1}}"#,
            "AWM_MODEL_PRICES ignored: Invalid input: expected number, received undefined at x.output",
        ),
        (
            r#"{"x":1}"#,
            "AWM_MODEL_PRICES ignored: Invalid input: expected object, received number at x",
        ),
        (
            "[]",
            "AWM_MODEL_PRICES ignored: Invalid input: expected record, received array at ",
        ),
    ] {
        let mut warns = vec![];
        let (p, from_env) = effective_model_prices(Some(raw), |m| warns.push(m.to_string()));
        assert!(!from_env);
        assert_eq!(p, *DEFAULT_MODEL_PRICES);
        assert_eq!(warns.len(), 1);
        assert!(warns[0].starts_with(msg), "{raw}: {}", warns[0]);
    }
}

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
    db.migrate().await.unwrap();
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
    awm_db::query(awm_db::sqlx::AssertSqlSafe(q))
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
    if crate::on_pg() {
        return; // SQLite-only: stores invalid JSON, which jsonb refuses.
    }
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
