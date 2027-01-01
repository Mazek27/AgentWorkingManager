//! MCP tools of the `questions` group (AWM-751): ask_human, wait_for_answer, cancel_question.
//!
//! `wait_for_answer` holds the request open for at most `WAIT_FOR_ANSWER_MAX_SEC`; it ends early with the normal
//! timed-out result when the client goes away or the server shuts down (`ToolCtx::cancel`).

use crate::mcp::registry::{Args, ToolCtx, ToolError, ToolFn, ToolResult, input, tool};
use awm_core::services::agents::AgentsService;
use awm_core::services::context::Actor;
use awm_core::services::questions::{
    AskOutcome, AskResult, CancelReason, QuestionsService, WAIT_FOR_ANSWER_POLL,
};
use awm_shared::model_a::{
    MAX_QUESTION_OPTION_LENGTH, Question, WAIT_FOR_ANSWER_DEFAULT_SEC, WAIT_FOR_ANSWER_MAX_SEC,
};
use awm_shared::model_c::{
    AskHumanInput, WaitForAnswerInput, validate_ask_human_input, validate_wait_for_answer_input,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;

pub fn tools() -> Vec<(&'static str, ToolFn)> {
    vec![
        ("ask_human", tool(ask_human)),
        ("wait_for_answer", tool(wait_for_answer)),
        ("cancel_question", tool(cancel_question)),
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

/// `{questionId, taskId, status}`.
fn question_result(q: &Question) -> Value {
    json!({ "questionId": q.id, "taskId": q.task_id, "status": q.status })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ask {
    task_id: String,
    #[serde(flatten)]
    rest: AskHumanInput,
}

const AWAY_HINT: &str =
    "The owner is away: no answer soon. Go on with work that does not depend on it.";

async fn ask_human(c: ToolCtx, mut a: Args) -> ToolResult {
    a.remove("agentId");
    let i: Ask = input(&a)?;
    // The schema's message has no length, so the agent cannot tell how much to cut.
    for (n, option) in i.rest.options.iter().flatten().enumerate() {
        let len = option.encode_utf16().count();
        if len > MAX_QUESTION_OPTION_LENGTH {
            return Err(ToolError::Invalid(format!(
                "Too big: options[{n}] has {len} characters, the cap is {MAX_QUESTION_OPTION_LENGTH}"
            )));
        }
    }
    validate_ask_human_input(&i.rest)?;
    let asked = c
        .services
        .get::<QuestionsService>()
        .ask_or_grant(&i.task_id, i.rest, &actor(&c))
        .await?;
    let AskResult {
        question: q,
        away,
        duplicate,
    } = match asked {
        AskOutcome::Asked(r) => *r,
        AskOutcome::Granted(d) => return Ok(json!({ "granted": true, "grant": d.grant })),
    };
    let mut out = question_result(&q);
    if duplicate {
        out["duplicateOf"] = json!(q.id);
    }
    if away {
        out["away"] = json!(true);
        if q.provisional.is_some() {
            out["proceedWith"] = json!(q.recommended);
        } else {
            out["hint"] = json!(AWAY_HINT);
        }
    }
    Ok(out)
}

async fn wait_for_answer(c: ToolCtx, mut a: Args) -> ToolResult {
    a.remove("agentId");
    let i: WaitForAnswerInput = input(&a)?;
    validate_wait_for_answer_input(&i)?;
    touch(&c).await?;
    let secs = i
        .timeout_sec
        .unwrap_or(WAIT_FOR_ANSWER_DEFAULT_SEC)
        .min(WAIT_FOR_ANSWER_MAX_SEC);
    let cancel = c.cancel.clone();
    let r = c
        .services
        .get::<QuestionsService>()
        .wait_for_answer(
            &i.question_id,
            Duration::from_secs(secs as u64),
            async move { cancel.cancelled().await },
            WAIT_FOR_ANSWER_POLL,
        )
        .await?;
    touch(&c).await?;
    let mut out = question_result(&r.question);
    out["answer"] = json!(r.question.answer);
    out["timedOut"] = json!(r.timed_out);
    if let Some(p) = r.question.provisional {
        out["provisional"] = json!(p);
    }
    Ok(out)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Cancel {
    question_id: String,
    reason: Option<String>,
}

async fn cancel_question(c: ToolCtx, mut a: Args) -> ToolResult {
    a.remove("agentId");
    let i: Cancel = input(&a)?;
    let reason = i.reason.as_deref().map(str::trim);
    if let Some(r) = reason {
        if r.is_empty() {
            return Err(ToolError::Invalid(
                "Too small: expected string to have >=1 characters at reason".into(),
            ));
        }
        if r.chars().count() > 500 {
            return Err(ToolError::Invalid(
                "Too big: expected string to have <=500 characters at reason".into(),
            ));
        }
    }
    let q = c
        .services
        .get::<QuestionsService>()
        .cancel(&i.question_id, &actor(&c), CancelReason::Cancelled, reason)
        .await?;
    Ok(question_result(&q))
}

/// Tests of all AWM-751 groups except messages (shared fixture).
#[cfg(test)]
mod tests;
