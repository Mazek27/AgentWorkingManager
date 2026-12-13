//! MCP tools of the `board_review` group (AWM-752): get_board_review.

use crate::mcp::registry::{Args, ToolCtx, ToolError, ToolFn, ToolResult, input, tool};
use awm_core::errors::AwmError;
use awm_core::services::agents::AgentsService;
use awm_core::services::review::{ReviewService, ThresholdOverrides};
use awm_core::services::review_markdown::{REVIEW_FINDING_KINDS, kind_str};
use awm_shared::model_d::ReviewFindingKind;
use serde::Deserialize;
use serde_json::{Value, json};

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![("get_board_review", tool(get_board_review))]
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    project_id: Option<String>,
    kinds: Option<Vec<ReviewFindingKind>>,
}

async fn get_board_review(c: ToolCtx, a: Args) -> ToolResult {
    let i: Input = input(&a)?;
    if i.kinds.as_ref().is_some_and(Vec::is_empty) {
        return Err(ToolError::Invalid(
            "Too small: expected array to have >=1 items at kinds".into(),
        ));
    }
    let agents = c.services.get::<AgentsService>();
    if let Some(id) = &c.agent_id {
        agents.touch(id).await?;
    }
    let pid = match (i.project_id, &c.agent_id) {
        (Some(p), _) => p,
        (None, Some(id)) => agents.must_get(id).await?.project_id,
        (None, None) => {
            return Err(AwmError::InvalidInput("Pass projectId or agentId".into()).into());
        }
    };
    let review = c.services.get::<ReviewService>();
    let report = review
        .build(&pid, ThresholdOverrides::default(), None)
        .await?;
    let mut report = json!(report);
    // Node's key order: counts in kind order, `taskKey` right after `taskId` (before `kind`).
    let counts = REVIEW_FINDING_KINDS.map(|k| {
        let k = kind_str(k);
        (k.to_owned(), report["counts"][k].clone())
    });
    report["counts"] = Value::Object(counts.into_iter().collect());
    if let Some(items) = report["findings"]["items"].as_array_mut() {
        for item in items {
            let Some(o) = item.as_object_mut() else {
                continue;
            };
            if let (Some(id), Some(key)) = (o.get("taskId").cloned(), o.get("taskKey").cloned()) {
                // Not `Map::remove` (it swap-removes and shuffles the order of the rest).
                let rest = std::mem::take(o);
                o.extend([("taskId".into(), id), ("taskKey".into(), key)]);
                o.extend(
                    rest.iter()
                        .filter(|(k, _)| *k == "kind")
                        .map(|(k, v)| (k.clone(), v.clone())),
                );
                o.extend(
                    rest.into_iter()
                        .filter(|(k, _)| !matches!(k.as_str(), "taskId" | "taskKey" | "kind")),
                );
            }
        }
    }
    if let Some(kinds) = &i.kinds {
        let wanted: std::collections::BTreeSet<String> = kinds
            .iter()
            .map(|k| json!(k).as_str().unwrap_or_default().to_owned())
            .collect();
        let total: u64 = wanted
            .iter()
            .map(|k| report["counts"][k].as_u64().unwrap_or(0))
            .sum();
        let items: Vec<Value> = report["findings"]["items"]
            .as_array()
            .map(|v| {
                v.iter()
                    .filter(|f| f["kind"].as_str().is_some_and(|k| wanted.contains(k)))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        report["findings"] = json!({ "total": total, "items": items });
    }
    let allow = review.get_settings(&pid).await?.allow_proposals;
    Ok(json!({ "report": report, "settings": { "allowProposals": allow } }))
}

#[cfg(test)]
#[path = "board_review_tests.rs"]
mod tests;
