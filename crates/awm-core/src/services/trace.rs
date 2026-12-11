//! Port of `packages/server/src/services/trace.ts`: the read-only task trace (CONTRACT "Task trace"). `build_trace` is
//! pure over the loaded rows; `TraceService::get` loads them. The price table is `AgentCostConfig::prices` (the
//! `getModelPrices()` of Node), default `DEFAULT_MODEL_PRICES`.

use super::agent_cost::AgentCostConfig;
use super::container::{Service, Services};
use super::context::ServiceContext;
use crate::errors::AwmError;
use awm_db::repo::trace as repo;
use awm_shared::helpers::model_prices::{
    DEFAULT_MODEL_PRICES, EffortTokens, ModelPrices, effort_cost_usd, price_for_model,
};
use awm_shared::helpers::task_key::format_task_key;
use awm_shared::helpers::trace::{TaskTrace, TraceEffort, TraceNode, TraceNodeKind};
use awm_shared::model_a::Effort;
use chrono::{DateTime, Utc};
use serde_json::Value;
use std::collections::HashMap;

/// A status change as `build_trace` needs it (ordered by `created_at`, then insertion).
#[derive(Debug, Clone, PartialEq)]
pub struct TraceStatusRow {
    /// Subtask id for `subtask.status_changed`, None for a (child) task row.
    pub subtask_id: Option<String>,
    pub task_id: String,
    pub to: String,
    pub agent_name: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TraceStep {
    pub id: String,
    pub title: String,
    pub status: String,
    pub effort: Option<Effort>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TraceChild {
    pub id: String,
    pub key: String,
    pub title: String,
    pub status: String,
    /// Efforts of the child's live subtasks.
    pub efforts: Vec<Effort>,
}

pub struct TraceInput<'a> {
    pub steps: Vec<TraceStep>,
    pub children: Vec<TraceChild>,
    pub rows: Vec<TraceStatusRow>,
    pub agent_names: HashMap<String, String>,
    pub prices: &'a ModelPrices,
    /// ISO-8601.
    pub now: String,
}

/// JS `Math.round(n * 10_000) / 10_000` (halves round up, also for negatives).
fn round4(n: f64) -> f64 {
    (n * 10_000.0 + 0.5).floor() / 10_000.0
}

fn tokens(n: Option<i64>) -> Option<u64> {
    n.map(|n| n.max(0) as u64)
}

/// `Date.parse` of an ISO string in ms (0 where JS gives NaN; rows come from the database).
fn parse_ms(s: &str) -> i64 {
    DateTime::parse_from_rfc3339(s).map_or(0, |d| d.timestamp_millis())
}

/// Sums efforts (token counts of the entries that have them); cost over the priced ones, None when none.
pub fn sum_efforts(efforts: &[Effort], prices: &ModelPrices) -> Option<TraceEffort> {
    if efforts.is_empty() {
        return None;
    }
    // Insertion-ordered, like the JS Map: the first model with the most output tokens wins.
    let mut by_model: Vec<(&str, i64)> = Vec::new();
    let (mut cost, mut priced) = (0.0, 0u32);
    let (mut seconds, mut input, mut output, mut cache) = (0i64, 0i64, 0i64, 0i64);
    for e in efforts {
        let i = &e.input;
        seconds += i.seconds;
        input += i.input_tokens.unwrap_or(0);
        output += i.output_tokens.unwrap_or(0);
        cache += i.cache_read_tokens.unwrap_or(0);
        if let Some(m) = i.model.as_deref().filter(|m| !m.is_empty()) {
            let out = i.output_tokens.unwrap_or(0);
            match by_model.iter_mut().find(|(k, _)| *k == m) {
                Some(slot) => slot.1 += out,
                None => by_model.push((m, out)),
            }
        }
        if let Some((_, price)) = price_for_model(prices, i.model.as_deref()) {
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
    let (mut model, mut best) = (None, -1);
    for (m, out) in by_model {
        if out > best {
            model = Some(m.to_string());
            best = out;
        }
    }
    Some(TraceEffort {
        seconds: seconds.max(0) as u64,
        input_tokens: input.max(0) as u64,
        output_tokens: output.max(0) as u64,
        cache_read_tokens: cache.max(0) as u64,
        model,
        cost_usd: (priced > 0).then(|| round4(cost)),
    })
}

struct Span {
    start: String,
    end: Option<String>,
    agent: Option<String>,
}

/// First `in_progress` change and the end of the span (None = open) from one row's status changes (oldest first).
fn span(rows: &[&TraceStatusRow], status: &str) -> Option<Span> {
    let first = rows.iter().position(|r| r.to == "in_progress")?;
    let start = rows[first];
    let agent = start.agent_name.clone();
    if status == "in_progress" {
        return Some(Span {
            start: start.created_at.clone(),
            end: None,
            agent,
        });
    }
    let after = &rows[first + 1..];
    let last = after
        .iter()
        .rev()
        .find(|r| r.to == "done" || r.to == "blocked")
        .or(after.last());
    Some(Span {
        start: start.created_at.clone(),
        end: last.map(|r| r.created_at.clone()),
        agent,
    })
}

/// Parent name of a subagent (`<parent>/sub-x`), the `^(.+)\/sub-[^/]+$` of Node.
fn sub_agent_parent(name: &str) -> Option<&str> {
    let i = name.rfind("/sub-")?;
    let (parent, rest) = (&name[..i], &name[i + 5..]);
    let line_end = |c: char| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}');
    (!parent.is_empty() && !parent.contains(line_end) && !rest.is_empty() && !rest.contains('/'))
        .then_some(parent)
}

fn group(rows: &[TraceStatusRow], steps: bool) -> HashMap<&str, Vec<&TraceStatusRow>> {
    let mut map: HashMap<&str, Vec<&TraceStatusRow>> = HashMap::new();
    for r in rows {
        // A subtask row is keyed by its subtask, a task row by its task.
        match (&r.subtask_id, steps) {
            (Some(s), true) => map.entry(s).or_default().push(r),
            (None, false) => map.entry(&r.task_id).or_default().push(r),
            _ => {}
        }
    }
    map
}

/// The trace of one task (CONTRACT "Task trace"): pure over the loaded rows.
pub fn build_trace(task_id: &str, input: TraceInput) -> TaskTrace {
    let prices = input.prices;
    let step_rows = group(&input.rows, true);
    let task_rows = group(&input.rows, false);

    let mut steps: Vec<TraceNode> = Vec::new();
    for st in &input.steps {
        let Some(sp) = span(
            step_rows.get(st.id.as_str()).map_or(&[][..], |v| v),
            &st.status,
        ) else {
            continue;
        };
        let agent_name = sp.agent.or_else(|| {
            st.effort
                .as_ref()
                .and_then(|e| e.agent_id.as_deref())
                .filter(|a| !a.is_empty())
                .and_then(|a| input.agent_names.get(a).cloned())
        });
        steps.push(TraceNode {
            id: st.id.clone(),
            kind: TraceNodeKind::Step,
            title: st.title.clone(),
            status: st.status.clone(),
            task_key: None,
            agent_name,
            start: sp.start,
            end: sp.end,
            effort: st
                .effort
                .as_ref()
                .and_then(|e| sum_efforts(std::slice::from_ref(e), prices)),
            children: vec![],
        });
    }
    steps.sort_by_key(|n| parse_ms(&n.start)); // stable, like Array.sort

    // Subagent steps (agent `<parent>/sub-x`) nest under the parent step run by `<parent>` that was open at their start.
    let mut kids: Vec<Vec<usize>> = vec![vec![]; steps.len()];
    let mut top_idx: Vec<usize> = Vec::new();
    for (si, s) in steps.iter().enumerate() {
        let parent_name = s.agent_name.as_deref().and_then(sub_agent_parent);
        let mut parent: Option<usize> = None;
        if let Some(pn) = parent_name {
            let at = parse_ms(&s.start);
            for (ci, c) in steps.iter().enumerate() {
                if ci == si || c.agent_name.as_deref() != Some(pn) || parse_ms(&c.start) > at {
                    continue;
                }
                if c.end.as_deref().is_some_and(|e| parse_ms(e) < at) {
                    continue;
                }
                if parent.is_none_or(|p| parse_ms(&c.start) >= parse_ms(&steps[p].start)) {
                    parent = Some(ci);
                }
            }
        }
        match parent {
            Some(p) => kids[p].push(si),
            None => top_idx.push(si),
        }
    }
    // Nodes only reachable through a parent cycle are dropped, as in Node.
    let mut slots: Vec<Option<TraceNode>> = steps.into_iter().map(Some).collect();
    fn assemble(i: usize, slots: &mut [Option<TraceNode>], kids: &[Vec<usize>]) -> TraceNode {
        let mut node = slots[i].take().expect("each step has one parent");
        node.children = kids[i].iter().map(|&k| assemble(k, slots, kids)).collect();
        node
    }
    let mut top: Vec<TraceNode> = top_idx
        .into_iter()
        .map(|i| assemble(i, &mut slots, &kids))
        .collect();

    for ch in &input.children {
        let Some(sp) = span(
            task_rows.get(ch.id.as_str()).map_or(&[][..], |v| v),
            &ch.status,
        ) else {
            continue;
        };
        top.push(TraceNode {
            id: ch.id.clone(),
            kind: TraceNodeKind::Task,
            title: ch.title.clone(),
            status: ch.status.clone(),
            task_key: Some(ch.key.clone()),
            agent_name: sp.agent,
            start: sp.start,
            end: sp.end,
            effort: sum_efforts(&ch.efforts, prices),
            children: vec![],
        });
    }
    top.sort_by_key(|n| parse_ms(&n.start));
    TaskTrace {
        task_id: task_id.to_string(),
        now: input.now,
        nodes: top,
    }
}

#[derive(Clone)]
pub struct TraceService {
    ctx: ServiceContext,
    prices: ModelPrices,
}

impl Service for TraceService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            prices: svc
                .config::<AgentCostConfig>()
                .prices
                .clone()
                .unwrap_or_else(|| DEFAULT_MODEL_PRICES.clone()),
        }
    }
}

impl TraceService {
    /// `GET /api/tasks/:id/trace`: no activity rows, no events. `now_ms` defaults to the clock.
    pub async fn get(&self, task_id: &str, now_ms: Option<i64>) -> Result<TaskTrace, AwmError> {
        let now_ms = now_ms.unwrap_or_else(|| Utc::now().timestamp_millis());
        let mut tx = self.ctx.db.pool().begin().await?;
        let c = &mut *tx;
        let (project_id, deleted_at) = repo::task_head(c, task_id)
            .await?
            .ok_or_else(|| AwmError::not_found("Task", task_id, None))?;
        if deleted_at.is_some() {
            return Err(AwmError::not_found("Task", task_id, None));
        }
        let project_key = repo::project_key(c, &project_id)
            .await?
            .filter(|k| !k.is_empty());
        let child_rows = repo::children(c, task_id).await?;
        let mut ids = vec![task_id.to_string()];
        ids.extend(child_rows.iter().map(|r| r.0.clone()));
        let ids_json = Value::from(ids).to_string();
        let sub_rows = repo::subtasks(c, &ids_json).await?;
        let rows = repo::status_rows(c, &ids_json).await?;

        let mut status_rows = Vec::new();
        for (typ, row_task, row_sub, agent_name, payload, created_at) in rows {
            let Ok(Value::Object(p)) = serde_json::from_str::<Value>(&payload) else {
                continue;
            };
            let to = match p.get("to") {
                Some(v) if !v.is_null() => Some(v),
                _ => p.get("status"),
            };
            let (Some(row_task), Some(Value::String(to))) =
                (row_task.filter(|t| !t.is_empty()), to)
            else {
                continue;
            };
            let is_sub = typ == "subtask.status_changed";
            if is_sub && row_sub.as_deref().is_none_or(str::is_empty) {
                continue;
            }
            // The task's own status rows are not rendered; a child task's rows give its span.
            if typ == "task.status_changed" && row_task == task_id {
                continue;
            }
            status_rows.push(TraceStatusRow {
                subtask_id: if is_sub { row_sub } else { None },
                task_id: row_task,
                to: to.clone(),
                agent_name,
                created_at,
            });
        }

        let efforts: Vec<(&str, Option<Effort>)> = sub_rows
            .iter()
            .map(|s| {
                let e = s
                    .effort
                    .as_deref()
                    .and_then(|j| serde_json::from_str::<Effort>(j).ok());
                (s.task_id.as_str(), e)
            })
            .collect();
        let mut agent_ids: Vec<&str> = Vec::new();
        for a in efforts
            .iter()
            .filter_map(|(_, e)| e.as_ref()?.agent_id.as_deref().filter(|a| !a.is_empty()))
        {
            if !agent_ids.contains(&a) {
                agent_ids.push(a);
            }
        }
        let agent_names: HashMap<String, String> = if agent_ids.is_empty() {
            HashMap::new()
        } else {
            repo::agent_names(c, &Value::from(agent_ids).to_string())
                .await?
                .into_iter()
                .collect()
        };

        let steps = sub_rows
            .iter()
            .zip(&efforts)
            .filter(|(s, _)| s.task_id == task_id)
            .map(|(s, (_, e))| TraceStep {
                id: s.id.clone(),
                title: s.title.clone(),
                status: s.status.clone(),
                effort: e.clone(),
            })
            .collect();
        let children = child_rows
            .iter()
            .map(|(id, number, title, status)| TraceChild {
                id: id.clone(),
                key: match (&project_key, number) {
                    (Some(k), Some(n)) => format_task_key(k, *n as u64),
                    _ => format!("#{}", number.map_or_else(|| id.clone(), |n| n.to_string())),
                },
                title: title.clone(),
                status: status.clone(),
                efforts: efforts
                    .iter()
                    .filter(|(t, _)| *t == id)
                    .filter_map(|(_, e)| e.clone())
                    .collect(),
            })
            .collect();
        Ok(build_trace(
            task_id,
            TraceInput {
                steps,
                children,
                rows: status_rows,
                agent_names,
                prices: &self.prices,
                now: crate::util::iso(
                    DateTime::<Utc>::from_timestamp_millis(now_ms).unwrap_or_default(),
                ),
            },
        ))
    }
}

#[cfg(test)]
mod tests;
