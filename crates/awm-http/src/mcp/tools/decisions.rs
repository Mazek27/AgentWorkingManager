//! MCP tools of the `decisions` group (AWM-751): propose_decision, list_decisions, vote_decision.

use crate::mcp::registry::{Args, ToolCtx, ToolError, ToolFn, ToolResult, input, tool};
use awm_core::services::agents::AgentsService;
use awm_core::services::context::Actor;
use awm_core::services::decisions::DecisionsService;
use awm_shared::model_b::{
    DecisionStatus, DecisionVote, ListDecisionsQuery, ProposeDecisionInput, VoteChoice,
    VoteDecisionInput, validate_propose_decision_input, validate_vote_decision_input,
};
use serde::Deserialize;
use serde_json::json;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![
        ("propose_decision", tool(propose_decision)),
        ("list_decisions", tool(list_decisions)),
        ("vote_decision", tool(vote_decision)),
    ]
}

fn actor(c: &ToolCtx) -> Actor {
    Actor {
        agent_id: c.agent_id.clone(),
        via_mcp: true,
        ..Actor::default()
    }
}

async fn touch(c: &ToolCtx) -> Result<(), ToolError> {
    if let Some(id) = &c.agent_id {
        c.services.get::<AgentsService>().touch(id).await?;
    }
    Ok(())
}

async fn propose_decision(c: ToolCtx, mut a: Args) -> ToolResult {
    a.remove("agentId");
    let i: ProposeDecisionInput = input(&a)?;
    validate_propose_decision_input(&i)?;
    let d = c
        .services
        .get::<DecisionsService>()
        .propose(i, &actor(&c))
        .await?;
    Ok(json!({ "decisionId": d.id, "number": d.number, "status": d.status }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct List {
    project_id: String,
    status: Option<DecisionStatus>,
}

async fn list_decisions(c: ToolCtx, a: Args) -> ToolResult {
    let i: List = input(&a)?;
    touch(&c).await?;
    let query = ListDecisionsQuery {
        status: i.status,
        task_id: None,
        grants: None,
    };
    let list = c
        .services
        .get::<DecisionsService>()
        .list(&i.project_id, &query, &actor(&c))
        .await?;
    let decisions: Vec<_> = list
        .into_iter()
        .map(|d| {
            let mut out = json!({
                "number": d.number,
                "title": d.title,
                "status": d.status,
                "context": d.context,
                "decision": d.decision,
                "consequences": d.consequences,
                "supersedes": d.supersedes_number,
                "supersededBy": d.superseded_by_number,
                "taskId": d.task_id,
                "agentName": d.agent_name,
                "userName": d.user_name,
                "createdAt": d.created_at,
                "decidedAt": d.decided_at,
                "votes": d.votes,
            });
            // An expired or revoked grant is still `accepted`: `live` says whether it counts.
            if let Some(g) = d.grant {
                out["grant"] = json!(g);
            }
            out
        })
        .collect();
    Ok(json!({ "decisions": decisions }))
}

async fn vote_decision(c: ToolCtx, mut a: Args) -> ToolResult {
    a.remove("agentId");
    touch(&c).await?;
    let i: VoteDecisionInput = input(&a)?;
    validate_vote_decision_input(&i)?;
    let svc = c.services.get::<DecisionsService>();
    let id = svc.id_by_number(&i.project_id, i.number).await?;
    let actor = actor(&c);
    let d = match i.vote {
        VoteChoice::None => svc.clear_vote(&id, &actor).await?,
        VoteChoice::For => svc.set_vote(&id, DecisionVote::For, &actor).await?,
        VoteChoice::Against => svc.set_vote(&id, DecisionVote::Against, &actor).await?,
    };
    Ok(json!({ "number": d.number, "status": d.status, "votes": d.votes }))
}
