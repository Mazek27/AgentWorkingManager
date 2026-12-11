//! Port of `packages/server/src/services/agent-cost.ts`: measured effort per agent over all time, from the live subtasks
//! of live tasks (CONTRACT "Agent effort"). `getModelPrices()` (the `AWM_MODEL_PRICES` table, not ported yet) is the
//! `AgentCostConfig::prices` setting; the default is `DEFAULT_MODEL_PRICES`.

use super::container::{Service, Services};
use super::context::ServiceContext;
use crate::errors::AwmError;
use awm_db::repo::agent_cost as repo;
use awm_shared::helpers::model_prices::{
    DEFAULT_MODEL_PRICES, EffortTokens, ModelPrice, ModelPrices, effort_cost_usd, price_for_model,
};
use awm_shared::model_a::Effort;
use awm_shared::model_c::AgentCost;
use std::cmp::Ordering;
use std::collections::BTreeMap;

fn round4(n: f64) -> f64 {
    (n * 10_000.0).round() / 10_000.0
}

/// A stored effort with the project of its task.
pub struct AgentCostRow {
    pub project_id: String,
    pub effort: Effort,
}

/// Sort key of `localeCompare` (ICU root collation) for the characters of an id (`A-Za-z0-9_-`): punctuation (`_` before
/// `-`) < digits < letters, letters case-insensitively; anything else by code point after those.
fn primary(c: char) -> (u8, u32) {
    match c {
        '_' => (0, 0),
        '-' => (0, 1),
        '0'..='9' => (1, c as u32),
        _ if c.is_alphabetic() => (2, c.to_lowercase().next().map_or(c as u32, |l| l as u32)),
        _ => (3, c as u32),
    }
}

/// `a.localeCompare(b)` for ids: primary weights first, then lower case before upper case at the first difference.
pub fn locale_compare(a: &str, b: &str) -> Ordering {
    let by_primary = a.chars().map(primary).cmp(b.chars().map(primary));
    by_primary.then_with(|| {
        a.chars()
            .zip(b.chars())
            .find(|(x, y)| x != y)
            .map_or(Ordering::Equal, |(x, y)| {
                // lower case sorts before upper case
                y.is_lowercase().cmp(&x.is_lowercase())
            })
    })
}

/// Sums the efforts per measuring agent (efforts without an agent are skipped); cost over the priced entries only.
pub fn build_agent_costs(rows: &[AgentCostRow], prices: &ModelPrices) -> Vec<AgentCost> {
    struct G {
        project_id: String,
        entries: u64,
        seconds: i64,
        usd: f64,
        priced: u64,
    }
    let mut by: BTreeMap<&str, G> = BTreeMap::new();
    for AgentCostRow {
        project_id,
        effort: e,
    } in rows
    {
        let Some(agent_id) = e.agent_id.as_deref().filter(|a| !a.is_empty()) else {
            continue;
        };
        let g = by.entry(agent_id).or_insert_with(|| G {
            project_id: project_id.clone(),
            entries: 0,
            seconds: 0,
            usd: 0.0,
            priced: 0,
        });
        g.entries += 1;
        g.seconds += e.input.seconds;
        if let Some((_, price)) = price_for_model(prices, e.input.model.as_deref()) {
            let tokens = |n: Option<i64>| n.map(|n| n.max(0) as u64);
            g.usd += effort_cost_usd(
                EffortTokens {
                    input_tokens: tokens(e.input.input_tokens),
                    output_tokens: tokens(e.input.output_tokens),
                    cache_read_tokens: tokens(e.input.cache_read_tokens),
                },
                &price,
            );
            g.priced += 1;
        }
    }
    let mut out: Vec<AgentCost> = by
        .into_iter()
        .map(|(agent_id, g)| AgentCost {
            agent_id: agent_id.to_string(),
            project_id: g.project_id,
            entries: g.entries,
            seconds: g.seconds.max(0) as u64,
            cost_usd: (g.priced > 0).then(|| round4(g.usd)),
        })
        .collect();
    out.sort_by(|a, b| locale_compare(&a.agent_id, &b.agent_id));
    out
}

fn js_type(v: &serde_json::Value) -> &'static str {
    use serde_json::Value::*;
    match v {
        Null => "null",
        Bool(_) => "boolean",
        Number(_) => "number",
        String(_) => "string",
        Array(_) => "array",
        Object(_) => "object",
    }
}

/// `ModelPricesSchema.safeParse`: the table, or the first zod issue as `message at path` (the Node warning text).
fn parse_price_table(v: &serde_json::Value) -> Result<ModelPrices, String> {
    use serde_json::{Map, Value};
    let Value::Object(map) = v else {
        return Err(format!(
            "Invalid input: expected record, received {} at ",
            js_type(v)
        ));
    };
    let num = |o: &Map<String, Value>, k: &str, key: &str, optional: bool| match o.get(k) {
        None if optional => Ok(None),
        Some(n) if n.is_number() => match n.as_f64() {
            Some(f) if f >= 0.0 => Ok(Some(f)),
            _ => Err(format!("Too small: expected number to be >=0 at {key}.{k}")),
        },
        other => Err(format!(
            "Invalid input: expected number, received {} at {key}.{k}",
            other.map_or("undefined", js_type)
        )),
    };
    let mut out = ModelPrices::new();
    for (key, p) in map {
        let Value::Object(o) = p else {
            return Err(format!(
                "Invalid input: expected object, received {} at {key}",
                js_type(p)
            ));
        };
        let input = num(o, "input", key, false)?.unwrap_or(0.0);
        let output = num(o, "output", key, false)?.unwrap_or(0.0);
        let cache_read = num(o, "cacheRead", key, true)?;
        out.insert(
            key.clone(),
            ModelPrice {
                input,
                output,
                cache_read,
            },
        );
    }
    Ok(out)
}

/// Port of `parseModelPrices`: the defaults merged with `AWM_MODEL_PRICES` (JSON, keys trimmed + lower-cased); invalid
/// JSON / schema = one `warn` call and the defaults. Returns `(prices, from_env)`. The caller reads the env var.
/// shortcut: `str::trim` lacks JS's U+FEFF, and the first issue follows serde_json's (sorted) key order.
pub fn effective_model_prices(raw: Option<&str>, warn: impl FnOnce(&str)) -> (ModelPrices, bool) {
    let defaults = || (DEFAULT_MODEL_PRICES.clone(), false);
    let Some(raw) = raw.filter(|r| !r.trim().is_empty()) else {
        return defaults();
    };
    let json = match serde_json::from_str::<serde_json::Value>(raw) {
        Ok(j) => j,
        Err(e) => {
            warn(&format!("AWM_MODEL_PRICES ignored: invalid JSON ({e})"));
            return defaults();
        }
    };
    match parse_price_table(&json) {
        Ok(parsed) => {
            let mut merged = DEFAULT_MODEL_PRICES.clone();
            for (k, v) in parsed {
                merged.insert(k.trim().to_lowercase(), v);
            }
            (merged, true)
        }
        Err(msg) => {
            warn(&format!("AWM_MODEL_PRICES ignored: {msg}"));
            defaults()
        }
    }
}

/// Settings of the service (`Services::with_config`).
#[derive(Clone, Default)]
pub struct AgentCostConfig {
    /// The price table (default `DEFAULT_MODEL_PRICES`).
    pub prices: Option<ModelPrices>,
}

#[derive(Clone)]
pub struct AgentCostService {
    ctx: ServiceContext,
    prices: ModelPrices,
}

impl Service for AgentCostService {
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

impl AgentCostService {
    /// `GET /api/agents/effort`: measured effort per agent over all time.
    pub async fn list(&self) -> Result<Vec<AgentCost>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let rows: Vec<AgentCostRow> = repo::efforts(&mut c)
            .await?
            .into_iter()
            .filter_map(|(project_id, json)| {
                let effort = serde_json::from_str::<Effort>(&json).ok()?;
                Some(AgentCostRow { project_id, effort })
            })
            .collect();
        Ok(build_agent_costs(&rows, &self.prices))
    }
}

#[cfg(test)]
mod tests;
