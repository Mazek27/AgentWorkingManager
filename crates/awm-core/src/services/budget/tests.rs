//! Ported from `budget.test.ts` ("budget evaluation"). The cases that set budgets through `projects.update` /
//! `tasks.update` / `subtasks.update` write the columns with SQL here; those services' parts belong to their tickets.

use super::*;
use crate::events::EventBus;
use crate::services::container::Services;
use crate::services::context::ServiceContext;
use awm_db::Db;
use std::sync::Arc;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<BudgetService>,
}

async fn exec(ctx: &ServiceContext, sql: &str) {
    awm_db::sqlx::query(awm_db::sqlx::AssertSqlSafe(sql))
        .execute(ctx.db.pool())
        .await
        .unwrap();
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.pool()).await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    for sql in [
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'one', 't', 't')",
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a1', 'alice', 'p1', 't', 't')",
        "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t1', 'p1', 'T', 't', 't')",
        "INSERT INTO subtasks (id, task_id, title, position, created_at, updated_at) VALUES ('s1', 't1', 'a', 1, 't', 't'), ('s2', 't1', 'b', 2, 't', 't'), ('s3', 't1', 'c', 3, 't', 't')",
    ] {
        exec(&ctx, sql).await;
    }
    let svc = Services::new(ctx.clone()).start().get::<BudgetService>();
    Fx { ctx, svc }
}

impl Fx {
    // claude-opus-4-5: $5 / 1M input tokens, so 100k input tokens = $0.50.
    async fn effort(&self, sub: &str, input_tokens: i64) {
        let json = format!(
            r#"{{"seconds":60,"inputTokens":{input_tokens},"model":"claude-opus-4-5","measuredAt":"t","agentId":null}}"#
        );
        awm_db::sqlx::query("UPDATE subtasks SET effort = ? WHERE id = ?")
            .bind(json)
            .bind(sub)
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn project_budget(&self, usd: Option<f64>) {
        awm_db::sqlx::query("UPDATE projects SET budget_usd = ? WHERE id = 'p1'")
            .bind(usd)
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn task_budget(&self, usd: Option<f64>) {
        awm_db::sqlx::query("UPDATE tasks SET budget_usd = ? WHERE id = 't1'")
            .bind(usd)
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn evaluate(&self) -> Vec<i64> {
        let svc = self.svc.clone();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    svc.evaluate_task_budget(tx, "t1", &Actor::agent("a1"))
                        .await
                })
            })
            .await
            .unwrap()
    }

    async fn budget(&self) -> Option<TaskBudget> {
        let mut c = self.ctx.db.pool().acquire().await.unwrap();
        self.svc.task_budget_by_id(&mut c, "t1").await.unwrap()
    }

    /// `(threshold, payload text)` of the `task.budget_warned` rows, oldest first.
    async fn warned(&self) -> Vec<(i64, String)> {
        let rows: Vec<String> = awm_db::sqlx::query_scalar(
            "SELECT payload FROM activity WHERE type = 'task.budget_warned' ORDER BY created_at, rowid",
        )
        .fetch_all(self.ctx.db.pool())
        .await
        .unwrap();
        rows.into_iter()
            .map(|p| {
                let v: Value = serde_json::from_str(&p).unwrap();
                (v["threshold"].as_i64().unwrap(), p)
            })
            .collect()
    }

    async fn notes(&self) -> Vec<String> {
        awm_db::sqlx::query_scalar(
            "SELECT body FROM note_entries WHERE task_id = 't1' AND body LIKE 'budget: %' ORDER BY created_at, rowid",
        )
        .fetch_all(self.ctx.db.pool())
        .await
        .unwrap()
    }
}

// Ported from budget.test.ts "no budget: no budget block, no warning"
#[tokio::test]
async fn no_budget_no_block_no_warning() {
    let f = fx().await;
    f.effort("s1", 10_000_000).await;
    assert_eq!(f.evaluate().await, Vec::<i64>::new());
    assert_eq!(f.budget().await, None);
    assert!(f.warned().await.is_empty());
    assert!(f.notes().await.is_empty());
}

// Ported from budget.test.ts "the project default applies; the task override wins"
#[tokio::test]
async fn the_project_default_applies_and_the_task_override_wins() {
    let f = fx().await;
    f.project_budget(Some(10.0)).await;
    f.effort("s1", 100_000).await;
    let b = |limit, pct| {
        Some(TaskBudget {
            limit,
            spent: 0.5,
            pct,
        })
    };
    assert_eq!(f.budget().await, b(10.0, 5));
    f.task_budget(Some(2.0)).await;
    assert_eq!(f.budget().await, b(2.0, 25));
}

// Ported from budget.test.ts "crossing 80% warns once: one note and one activity row, further updates add none"
#[tokio::test]
async fn crossing_80_percent_warns_once() {
    let f = fx().await;
    f.task_budget(Some(5.0)).await;
    f.effort("s1", 700_000).await; // $3.50 = 70%
    assert_eq!(f.evaluate().await, Vec::<i64>::new());
    assert!(f.warned().await.is_empty());
    f.effort("s2", 120_000).await; // $4.10 = 82%
    assert_eq!(f.evaluate().await, vec![80]);
    f.effort("s2", 130_000).await; // $4.15 = 83%
    f.evaluate().await;
    f.effort("s3", 10_000).await; // $4.20 = 84%
    f.evaluate().await;
    let rows = f.warned().await;
    assert_eq!(rows.len(), 1);
    assert_eq!(
        rows[0].1,
        r#"{"pct":82,"spentUsd":4.1,"budgetUsd":5,"threshold":80}"#
    );
    assert_eq!(
        f.notes().await,
        ["budget: 82% of $5.00 used ($4.10 spent, 80% threshold reached)"]
    );
    let sub: Option<String> =
        awm_db::sqlx::query_scalar("SELECT subtask_id FROM note_entries WHERE task_id = 't1'")
            .fetch_one(f.ctx.db.pool())
            .await
            .unwrap();
    assert_eq!(sub, None);
}

// Ported from budget.test.ts "a jump past 100% writes both thresholds, 80 first; raising the budget never re-emits"
#[tokio::test]
async fn a_jump_past_100_percent_writes_both_80_first_and_never_re_emits() {
    let f = fx().await;
    f.project_budget(Some(1.0)).await;
    f.effort("s1", 300_000).await; // $1.50 = 150%
    assert_eq!(f.evaluate().await, vec![80, 100]);
    assert_eq!(
        f.warned().await.iter().map(|r| r.0).collect::<Vec<_>>(),
        [80, 100]
    );
    assert_eq!(
        f.notes().await,
        [
            "budget: 150% of $1.00 used ($1.50 spent, 80% threshold reached)",
            "budget: 150% of $1.00 used ($1.50 spent, 100% threshold reached)",
        ]
    );
    f.task_budget(Some(100.0)).await;
    f.effort("s2", 100_000).await;
    assert_eq!(f.evaluate().await, Vec::<i64>::new());
    f.task_budget(Some(1.0)).await;
    f.effort("s3", 100_000).await;
    assert_eq!(f.evaluate().await, Vec::<i64>::new());
    assert_eq!(f.warned().await.len(), 2);
    assert_eq!(f.notes().await.len(), 2);
}

// Ported from budget.test.ts "never asks a question, pauses the agent or changes the task status"
#[tokio::test]
async fn never_asks_a_question_pauses_the_agent_or_changes_the_status() {
    let f = fx().await;
    f.task_budget(Some(1.0)).await;
    f.effort("s1", 1_000_000).await;
    f.evaluate().await;
    let status: String = awm_db::sqlx::query_scalar("SELECT status FROM tasks WHERE id = 't1'")
        .fetch_one(f.ctx.db.pool())
        .await
        .unwrap();
    assert_eq!(status, "todo");
    let types: Vec<String> = awm_db::sqlx::query_scalar("SELECT type FROM activity ORDER BY rowid")
        .fetch_all(f.ctx.db.pool())
        .await
        .unwrap();
    assert_eq!(
        types,
        [
            "note.added",
            "task.budget_warned",
            "note.added",
            "task.budget_warned"
        ]
    );
    let questions: i64 = awm_db::sqlx::query_scalar("SELECT count(*) FROM questions")
        .fetch_one(f.ctx.db.pool())
        .await
        .unwrap();
    assert_eq!(questions, 0);
}

// Ported from budget.test.ts "budgetUsd (CONTRACT "Budgets")": the pure part (pct rounded down, note text)
#[test]
fn block_and_note_text() {
    assert_eq!(budget_block(5.0, 4.95).pct, 99);
    assert_eq!(budget_block(5.0, 5.0).pct, 100);
    assert_eq!(budget_block(3.0, 0.0).pct, 0);
    let b = budget_block(0.125, 0.0);
    assert!(budget_note_text(&b, 80).starts_with("budget: 0% of $0.13 used ($0.00 spent"));
}
