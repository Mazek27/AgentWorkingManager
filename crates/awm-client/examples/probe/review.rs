//! review.rs, handoff.rs and resume.rs.

use awm_client::handoff::{self, Input};
use awm_client::{resume, review};
use serde_json::{Value, json};

use crate::Outcome;

pub fn call(name: &str, args: &[Value]) -> Option<Outcome> {
    let arg = |i: usize| args.get(i).cloned().unwrap_or_default();
    let s = |i: usize| args.get(i).and_then(Value::as_str).unwrap_or_default();
    let list = |i: usize| arg(i).as_array().cloned().unwrap_or_default();
    let value: Value = match name {
        "levelFor" => {
            let (level, model) = review::level_for(arg(0).as_u64().unwrap_or(0), arg(1).as_str());
            json!({ "level": level, "model": model })
        }
        "findingTitle" => review::finding_title(&arg(0)).into(),
        "parseReviewTitle" => review::parse_review_title(s(0)).map(|p| p.to_json()).into(),
        "normalizeSummary" => review::normalize_summary(s(0)).into(),
        "isDuplicate" => {
            review::is_duplicate(&review::Parsed::of(&arg(0)), &review::Parsed::of(&arg(1))).into()
        }
        "validateFindings" => {
            let (valid, invalid) = review::validate_findings(&arg(0));
            json!({ "valid": valid, "invalid": invalid })
        }
        "scenarioNote" => review::scenario_note(&arg(0)).into(),
        "computeVerdict" => {
            let max = arg(1);
            let filed = arg(2).as_u64().unwrap_or(0) as usize;
            review::compute_verdict(&list(0), max.as_str().unwrap_or("low"), filed)
        }
        "planApply" => review::plan_apply(&list(0), &arg(1)),
        "othersNote" => {
            let o = arg(0);
            let others = o["others"].as_array().cloned().unwrap_or_default();
            let count = |key: &str| o[key].as_u64().unwrap_or(0) as usize;
            review::others_note(
                o["level"].as_str(),
                o["baseSha"].as_str(),
                &others,
                count("createdCount"),
                count("skippedCount"),
            )
            .into()
        }
        "frictionFromCalls" => handoff::friction_from_calls(&arg(0), &arg(1)).into(),
        "buildHandoffDraft" => {
            let o = arg(0);
            let items = |key: &str| o[key].as_array().cloned().unwrap_or_default();
            handoff::build_draft(&Input {
                task: &o["task"],
                base: &o["base"],
                claimed_at: &o["claimedAt"],
                diff: &o["diff"],
                commits: &items("commits"),
                uncommitted: &items("uncommitted"),
                project_dod: &items("projectDod"),
                unpushed: o["unpushed"].as_array().map(Vec::as_slice),
                tool_calls: &o["toolCalls"],
            })
            .into()
        }
        // The second argument maps a path to its size; other paths do not exist.
        "pickFilesToOpen" => {
            let sizes = arg(1);
            let limit = arg(2).as_u64().map(|n| n as usize);
            resume::pick_files_to_open(&arg(0), |p| sizes[p].as_u64(), limit)
        }
        "nextStep" => resume::next_step(&arg(0)),
        "latestSessionTask" => resume::latest_session_task(s(0), s(1)).into(),
        "renderResume" => resume::render_resume(&arg(0)).into(),
        "parseWorktrees" => resume::parse_worktrees(s(0)).into(),
        "inspectWorktrees" => resume::inspect_worktrees(s(0)).into(),
        "buildRecovery" => resume::build_recovery(&arg(0), &list(1)),
        "renderRecovery" => resume::render_recovery(&arg(0)).into(),
        _ => return None,
    };
    Some(Ok(Some(value)))
}
