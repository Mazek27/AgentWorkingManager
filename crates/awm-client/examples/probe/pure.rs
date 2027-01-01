//! Probe area of text.rs, version.rs, git_command.rs, paths.rs and transcript.rs. Function names are those of the
//! JavaScript; `batch(name, [args, ...])` answers many calls in one process.

use awm_client::{
    agents, delegate, gates, git as awm_git, orchestrate, resume, settings, subagent,
};
use awm_client::{env, git_command as git, js, paths, text, transcript, version};
use serde_json::{Value, json};

use crate::Outcome;

pub fn call(name: &str, args: &[Value]) -> Option<Outcome> {
    if name == "batch" {
        let name = args.first()?.as_str()?;
        let rows = args.get(1)?.as_array()?;
        let out: Option<Vec<Value>> = rows
            .iter()
            .map(|row| one(name, row.as_array()?).map(Option::unwrap_or_default))
            .collect();
        return out.map(|out| Ok(Some(Value::Array(out))));
    }
    one(name, args).map(Ok)
}

/// `None` = unknown function, `Some(None)` = undefined.
fn one(name: &str, args: &[Value]) -> Option<Option<Value>> {
    let arg = |i: usize| args.get(i).cloned().unwrap_or_default();
    let s = |i: usize| args.get(i).and_then(Value::as_str).unwrap_or_default();
    let n = |i: usize, default: u64| args.get(i).and_then(Value::as_u64).unwrap_or(default);
    let max = |i: usize, default: usize| n(i, default as u64) as usize;
    let list = |i: usize| {
        args.get(i)
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    };
    let proto = |i: usize| {
        args.get(i)
            .and_then(Value::as_i64)
            .unwrap_or(text::PROTOCOL_VERSION)
    };
    let or = |i: usize, default: &str| {
        args.get(i)
            .and_then(Value::as_str)
            .unwrap_or(default)
            .to_owned()
    };
    let v: Value = match name {
        "constants" => json!({
            "OPEN_STATUSES": text::OPEN_STATUSES,
            "FINISHED_STATUSES": text::FINISHED_STATUSES,
            "PROTOCOL_VERSION": text::PROTOCOL_VERSION,
            "CLI_TEMPLATE": text::CLI_TEMPLATE,
            "CLI_LINE": text::cli_line(),
            "AGENT_STALE_AFTER_MS": text::AGENT_STALE_AFTER_MS,
            "NOTES_SHORT_MAX": text::NOTES_SHORT_MAX,
            "TEMPLATE_NAMES_MAX": text::TEMPLATE_NAMES_MAX,
            "GATE_STEP_LABELS": text::GATE_STEP_LABELS
                .iter()
                .map(|(k, v)| ((*k).to_owned(), json!(v)))
                .collect::<serde_json::Map<_, _>>(),
            "ANCESTOR_HEARTBEAT_MS": agents::ANCESTOR_HEARTBEAT_MS,
            "LIGHT_AGENT_TYPES": subagent::LIGHT_AGENT_TYPES,
            "TOOLLESS_AGENT_TYPES": subagent::TOOLLESS_AGENT_TYPES,
            "INBOX_DIGEST_AGENT_TYPE": subagent::INBOX_DIGEST_AGENT_TYPE,
            "BOARD_REVIEW_AGENT_TYPE": subagent::BOARD_REVIEW_AGENT_TYPE,
            "AGENT_ROLES": subagent::AGENT_ROLES,
            "AGENT_RULES": delegate::AGENT_RULES,
            "DEFAULT_MAX": orchestrate::DEFAULT_MAX,
            "HARNESS_SUBAGENT_CAP": orchestrate::HARNESS_SUBAGENT_CAP,
            "DIRTY_THRESHOLD": resume::DIRTY_THRESHOLD,
            "REVIEW_MODELS": gates::REVIEW_MODELS,
            "OPUS_WARN_LIMIT": orchestrate::OPUS_WARN_LIMIT,
            "NESTED_MIN_SUBTASKS": orchestrate::NESTED_MIN_SUBTASKS as u32,
            "NESTED_MIN_MINUTES": orchestrate::NESTED_MIN_MINUTES as u32,
            "SUBTASK_MODELS": delegate::SUBTASK_MODELS,
            "REPO_BRIEF_MAX_CHARS": awm_client::repo_brief::REPO_BRIEF_MAX_CHARS,
            "LIMITS": {
                "files": resume::FILES,
                "filesListed": resume::FILES_LISTED,
                "commits": resume::COMMITS,
                "commitLines": resume::COMMIT_LINES,
                "taskNotes": resume::TASK_NOTES,
                "noteEntries": resume::NOTE_ENTRIES,
                "noteEntry": resume::NOTE_ENTRY,
                "subtaskNote": resume::SUBTASK_NOTE,
            },
            "LEVELS": awm_client::review::LEVELS.map(|(level, model, max)| (level, model, (max < u64::MAX).then_some(max))),
            "EMPTY_TREE": awm_git::EMPTY_TREE,
            "HOOK_SWITCHES": settings::HOOK_SWITCHES.map(|(k, _)| k),
        }),
        "baseUrl" => env::base_url().into(),
        "authToken" => env::auth_token().into(),
        "isStale" => text::is_stale(
            &arg(0),
            args.get(1)
                .and_then(Value::as_i64)
                .unwrap_or_else(js::now_ms),
        )
        .into(),
        "shortenNotes" => {
            let (t, truncated) = text::shorten_notes(s(0), max(1, text::NOTES_SHORT_MAX));
            json!({"text": t, "truncated": truncated})
        }
        "templatesLine" => text::templates_line(&arg(0), max(1, text::TEMPLATE_NAMES_MAX)).into(),
        "labelsLine" => text::labels_line(&arg(0), max(1, 10)).into(),
        "fieldsLine" => text::fields_line(&arg(0), max(1, 10)).into(),
        "priorityRank" => text::priority_rank(&arg(0)).into(),
        "reviewGateLine" => text::review_gate_line(&arg(0)).into(),
        "gatesLine" => {
            let o = arg(1);
            let get = |k: &str| o[k].as_str().unwrap_or_default().to_owned();
            let cli = o["cli"].as_str().unwrap_or(text::CLI_TEMPLATE);
            text::gates_line(&arg(0), &get("taskId"), &get("agentId"), cli).into()
        }
        "inReviewLine" => text::in_review_line(&arg(0), max(1, 10)).into(),
        "dodLines" => text::dod_lines(&arg(0)).into(),
        "protocolLines" => text::protocol_lines(s(0), &or(1, text::CLI_TEMPLATE)).into(),
        "protocolMismatchLine" => text::protocol_mismatch_line(proto(0), proto(1)).into(),
        "normalizeControl" => text::normalize_control(&arg(0)).unwrap_or_default(),
        "controlLine" => text::control_line(&arg(0)).into(),
        "controlDenyReason" => text::control_deny_reason(&arg(0)).into(),
        "isAwmTool" => text::is_awm_tool(s(0)).into(),
        "messagePreview" => text::message_preview(&arg(0), max(1, 60)).into(),
        "isDirectMessage" => text::is_direct_message(&arg(0)).into(),
        "inboxSummary" => text::inbox_summary(&arg(0)).unwrap_or_default(),
        "broadcastDigest" => text::broadcast_digest(&arg(0)).into(),
        "deliveredAnswers" => text::delivered_answers(&arg(0), &list(1)).into(),
        "clipText" => text::clip_text(&arg(0), max(1, 0)).into(),
        // {value} = fulfilled; {status} = an ApiError; {} = another failure.
        "metaFromSettled" => {
            let o = arg(0);
            let settled = match o.get("value") {
                Some(v) => Ok(v),
                None => Err(o["status"].as_u64().and_then(|s| u16::try_from(s).ok())),
            };
            text::meta_from_settled(settled).unwrap_or_default()
        }
        "outputText" => text::output_text(&arg(0)).into(),
        "compareVersions" => version::compare_versions(s(0), s(1)).into(),
        "pluginVersion" => version::plugin_version(&or(0, &env::plugin_root())).into(),
        "installedPluginVersion" => version::installed_plugin_version(s(0)).into(),
        "pluginBehindLine" => version::plugin_behind_line(s(0), s(1), s(2)).into(),
        "versionsLine" => version::versions_line(s(0), &arg(1), proto(2)).into(),
        "versionChanges" => {
            let o = arg(0);
            let get = |k: &str| o[k].as_str().unwrap_or_default().to_owned();
            let protocol = o["pluginProtocol"]
                .as_i64()
                .unwrap_or(text::PROTOCOL_VERSION);
            version::version_changes(
                &get("running"),
                &get("installed"),
                &o["meta"],
                &o["baseline"],
                protocol,
            )
            .into()
        }
        "lowInitHookTimeouts" => version::low_init_hook_timeouts(&arg(0), &arg(1)).into(),
        "initHookTimeoutLine" => {
            version::init_hook_timeout_line(s(0), &or(1, &env::plugin_root())).into()
        }
        "isGitCommit" => git::is_git_commit(s(0)).into(),
        "gateCommand" => git::gate_command(s(0)).into(),
        "blankQuoted" => git::blank_quoted(s(0)).into(),
        "isGhPrCreate" => git::is_gh_pr_create(s(0)).into(),
        "isGhPrMerge" => git::is_gh_pr_merge(s(0)).into(),
        "ghPrMergeTarget" | "ghPrMergeTargets" => {
            let targets: Vec<Value> = git::gh_pr_merge_targets(s(0))
                .into_iter()
                .map(|t| json!({"arg": t.arg, "repo": t.repo, "auto": t.auto}))
                .collect();
            if name == "ghPrMergeTarget" {
                targets.into_iter().next().unwrap_or_default()
            } else {
                targets.into()
            }
        }
        "prUrlFrom" => git::pr_url_from(s(0)).into(),
        "prNumberFrom" => git::pr_number_from(s(0)).into(),
        "commitMarker" => git::commit_marker(s(0)).into(),
        "commitShaFrom" => git::commit_sha_from(s(0)).into(),
        "normalizePathPattern" => paths::normalize_path_pattern(s(0)).into(),
        "isGlobPattern" => paths::is_glob_pattern(s(0)).into(),
        "pathMatchesPattern" => paths::path_matches_pattern(s(0), s(1)).into(),
        "otherReservations" => json!(paths::other_reservations(&list(0), s(1))),
        "reservationsLine" => {
            paths::reservations_line(&list(0), s(1), max(2, paths::MAX_RESERVATION_ENTRIES)).into()
        }
        "findConflict" => json!(paths::find_conflict(s(0), &list(1), s(2))),
        "repoRelativePath" => json!(paths::repo_relative_path(s(0), s(1))),
        "transcriptUsage" => {
            let o = arg(3);
            json!(transcript::transcript_usage(
                s(0),
                args.get(1).and_then(Value::as_str),
                args.get(2).and_then(Value::as_str),
                o["maxBytes"]
                    .as_u64()
                    .unwrap_or(transcript::TRANSCRIPT_MAX_BYTES),
                o["sidechain"].as_bool().unwrap_or(false),
            ))
        }
        "readTurn" => {
            let offset = args.get(1).cloned().unwrap_or(json!(0));
            let max_bytes = arg(2)["maxBytes"]
                .as_u64()
                .unwrap_or(transcript::TURN_MAX_BYTES);
            transcript::read_turn(s(0), &offset, max_bytes)
                .map(|(lines, offset)| json!({"lines": lines, "offset": offset}))
                .unwrap_or_default()
        }
        "effortOf" => json!(transcript::effort_of(
            s(0),
            args.get(1),
            args.get(2)
                .and_then(Value::as_i64)
                .unwrap_or_else(js::now_ms),
        )),
        "syncedTransitions" => transcript::synced_transitions(&arg(0), &arg(1)).into(),
        "measuredDuringRun" => transcript::measured_during_run(&arg(0), &arg(1)).into(),
        _ => return None,
    };
    Some(Some(v))
}
