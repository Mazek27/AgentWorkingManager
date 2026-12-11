//! Port of `services/budget.ts` (CONTRACT "Budgets"): the effective budget of a task is its own `budgetUsd`, else its
//! project's; spent is the USD cost of its live subtasks' measured effort, computed exactly like TaskDetail
//! `effort.costUsd` (`effortTotals`, 4 decimals). Budgets only warn: never a pause, a question or a status change.

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::container::{Service, Services};
use super::context::Actor;
use super::note_entries::NoteEntriesService;
use super::task_events::emit_task_changed;
use crate::errors::AwmError;
use crate::util::now;
use awm_db::Tx;
use awm_db::repo::budget as repo;
use awm_db::sqlx::SqliteConnection;
use awm_shared::helpers::model_prices::{
    DEFAULT_MODEL_PRICES, EffortTokens, ModelPrices, effort_cost_usd, price_for_model,
};
use awm_shared::model_a::{ActivityType, BUDGET_WARN_THRESHOLDS, Effort, TaskBudget};
use awm_shared::model_d::ServerEvent;
use serde_json::{Map, Value, json};

/// Settings of the service (`Services::with_config`).
#[derive(Clone, Default)]
pub struct BudgetConfig {
    /// The price table (default `DEFAULT_MODEL_PRICES`; `getModelPrices()` is not ported yet).
    pub prices: Option<ModelPrices>,
}

#[derive(Clone)]
pub struct BudgetService {
    prices: ModelPrices,
    activity: std::sync::Arc<ActivityService>,
    note_entries: std::sync::Arc<NoteEntriesService>,
}

impl Service for BudgetService {
    fn build(svc: &Services) -> Self {
        Self {
            prices: svc
                .config::<BudgetConfig>()
                .prices
                .clone()
                .unwrap_or_else(|| DEFAULT_MODEL_PRICES.clone()),
            activity: svc.get::<ActivityService>(),
            note_entries: svc.get::<NoteEntriesService>(),
        }
    }
}

/// The effective budget in USD of a task; `None` when neither the task nor its project has one.
pub async fn effective_budget_usd(
    conn: &mut SqliteConnection,
    project_id: &str,
    task_budget_usd: Option<f64>,
) -> Result<Option<f64>, AwmError> {
    if task_budget_usd.is_some() {
        return Ok(task_budget_usd);
    }
    Ok(repo::project_budget(conn, project_id).await?)
}

/// The budget block for `limit` and `spent` (USD): pct rounded down, so it never reads 100 before the 100% warning.
pub fn budget_block(limit: f64, spent: f64) -> TaskBudget {
    TaskBudget {
        limit,
        spent,
        pct: ((spent * 100.0) / limit + 1e-9).floor().max(0.0) as i64,
    }
}

/// `budget` of a task (TaskDetail, MCP results); `None` when no budget applies. `cost_usd` = the task's effort cost.
pub async fn task_budget_of(
    conn: &mut SqliteConnection,
    project_id: &str,
    task_budget_usd: Option<f64>,
    cost_usd: Option<f64>,
) -> Result<Option<TaskBudget>, AwmError> {
    let limit = effective_budget_usd(conn, project_id, task_budget_usd).await?;
    Ok(limit.map(|l| budget_block(l, cost_usd.unwrap_or(0.0))))
}

/// JS `n.toFixed(2)` for a positive amount: Rust rounds an exact tie (`0.125`) to even, JS up.
fn to_fixed2(n: f64) -> String {
    let tie = (n * 8.0).fract() == 0.0 && ((n * 1000.0).round() as i64) % 10 == 5;
    if tie {
        format!("{:.2}", n + 0.001)
    } else {
        format!("{n:.2}")
    }
}

/// The note text of a budget warning (indexed for recall like any note entry).
pub fn budget_note_text(b: &TaskBudget, threshold: i64) -> String {
    format!(
        "budget: {}% of ${} used (${} spent, {threshold}% threshold reached)",
        b.pct,
        to_fixed2(b.limit),
        to_fixed2(b.spent)
    )
}

/// A JSON number as `JSON.stringify` writes it: `5`, not `5.0`, for a whole amount.
fn js_num(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 1e15 {
        json!(n as i64)
    } else {
        json!(n)
    }
}

fn round4(n: f64) -> f64 {
    (n * 10_000.0).round() / 10_000.0
}

// STAND-IN (task_queries, not ported yet): `effortTotals(subs)?.costUsd ?? 0` of the stored effort JSON of the live
// subtasks. Efforts without any token count are not priced; no priced entry (or no effort) gives 0.
fn effort_cost_of(efforts: &[Option<String>], prices: &ModelPrices) -> f64 {
    let (mut cost, mut priced) = (0.0, 0);
    for e in efforts
        .iter()
        .flatten()
        .filter_map(|j| serde_json::from_str::<Effort>(j).ok())
    {
        let i = &e.input;
        if i.input_tokens.is_none() && i.output_tokens.is_none() && i.cache_read_tokens.is_none() {
            continue;
        }
        if let Some((_, price)) = price_for_model(prices, i.model.as_deref()) {
            let tokens = |n: Option<i64>| n.map(|n| n.max(0) as u64);
            cost += effort_cost_usd(
                EffortTokens {
                    input_tokens: tokens(i.input_tokens),
                    output_tokens: tokens(i.output_tokens),
                    cache_read_tokens: tokens(i.cache_read_tokens),
                },
                &price,
            );
            priced += 1;
        }
    }
    if priced > 0 { round4(cost) } else { 0.0 }
}

impl BudgetService {
    /// The task's spent USD: the cost of its live subtasks' measured effort.
    async fn spent_of(&self, conn: &mut SqliteConnection, task_id: &str) -> Result<f64, AwmError> {
        let efforts = repo::live_subtask_efforts(conn, task_id).await?;
        Ok(effort_cost_of(&efforts, &self.prices))
    }

    /// `budget` of a task by id (cost computed from its live subtasks); `None` without a budget or for an unknown task.
    pub async fn task_budget_by_id(
        &self,
        conn: &mut SqliteConnection,
        task_id: &str,
    ) -> Result<Option<TaskBudget>, AwmError> {
        let Some((project_id, budget)) = repo::task_budget_row(conn, task_id).await? else {
            return Ok(None);
        };
        let Some(limit) = effective_budget_usd(conn, &project_id, budget).await? else {
            return Ok(None);
        };
        let spent = self.spent_of(conn, task_id).await?;
        Ok(Some(budget_block(limit, spent)))
    }

    // STAND-IN (AWM-7xx TasksService.addNoteEntry): the task-level note of `tasks.addNoteEntry` (note entry, `tasks`
    // stamp, `note.added`, `task.changed`) without a subtask and without the agent touch.
    async fn add_note_entry(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        task_id: &str,
        text: &str,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        let ts = now();
        let entry = self
            .note_entries
            .add(tx, task_id, text, None, actor, Some(&ts))
            .await?;
        repo::touch_task(tx.conn(), task_id, &ts).await?;
        let mut payload = Map::new();
        payload.insert("text".into(), json!(text));
        payload.insert("subtaskId".into(), Value::Null);
        payload.insert("entryId".into(), json!(entry.id));
        let mut input = RecordActivityInput::new(project_id, ActivityType::NoteAdded, payload);
        input.task_id = Some(task_id.to_string());
        input.agent_id = actor.agent_id.clone();
        self.activity
            .record(tx, input, RecordActivityOptions::default())
            .await?;
        emit_task_changed(tx, project_id, task_id, None, None).await
    }

    /// Evaluates the task's budget after its effort changed; call it inside the caller's `ctx.mutate`. For every
    /// threshold in `BUDGET_WARN_THRESHOLDS` (ascending) that spent has reached and that was never warned for this
    /// task: a task-level note entry (`budget_note_text`: `note.added`, `task.changed`) and a `task.budget_warned
    /// {pct, spentUsd, budgetUsd, threshold}` activity row. A jump past 100% writes both, 80 first. Once a threshold
    /// has its row it never fires again for the task, even after the budget is raised and spent falls below it.
    /// Returns the thresholds that fired.
    pub async fn evaluate_task_budget(
        &self,
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        actor: &Actor,
    ) -> Result<Vec<i64>, AwmError> {
        let Some((project_id, budget)) = repo::task_budget_row(tx.conn(), task_id).await? else {
            return Ok(vec![]);
        };
        let Some(limit) = effective_budget_usd(tx.conn(), &project_id, budget).await? else {
            return Ok(vec![]);
        };
        let spent = self.spent_of(tx.conn(), task_id).await?;
        let block = budget_block(limit, spent);
        let mut fired = vec![];
        for threshold in BUDGET_WARN_THRESHOLDS {
            // Integer-friendly comparison (spent / limit >= threshold%), no float division.
            if spent * 100.0 < limit * threshold as f64 {
                break;
            }
            if repo::already_warned(tx.conn(), task_id, threshold).await? {
                continue;
            }
            self.add_note_entry(
                tx,
                &project_id,
                task_id,
                &budget_note_text(&block, threshold),
                actor,
            )
            .await?;
            let mut payload = Map::new();
            payload.insert("pct".into(), json!(block.pct));
            payload.insert("spentUsd".into(), js_num(spent));
            payload.insert("budgetUsd".into(), js_num(limit));
            payload.insert("threshold".into(), json!(threshold));
            let mut input = RecordActivityInput::new(
                project_id.as_str(),
                ActivityType::TaskBudgetWarned,
                payload,
            );
            input.task_id = Some(task_id.to_string());
            input.agent_id = actor.agent_id.clone();
            self.activity
                .record(tx, input, RecordActivityOptions::default())
                .await?;
            fired.push(threshold);
        }
        Ok(fired)
    }
}

#[cfg(test)]
mod tests;
