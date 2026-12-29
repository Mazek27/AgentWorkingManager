//! gates.rs and git.rs: what the skill commands share.

use awm_client::cli::CliError;
use awm_client::gates::{self, FileStat, GitError};
use awm_client::git::{self, Known};
use serde_json::{Value, json};

use crate::Outcome;

fn git_result<T: Into<Value>>(r: Result<T, GitError>) -> Outcome {
    r.map(|v| Some(v.into())).map_err(|e| e.0)
}

pub fn call(name: &str, args: &[Value]) -> Option<Outcome> {
    let arg = |i: usize| args.get(i).cloned().unwrap_or_default();
    let s = |i: usize| args.get(i).and_then(Value::as_str).unwrap_or_default();
    let list = |i: usize| arg(i).as_array().cloned().unwrap_or_default();
    let timeout = |i: usize| {
        arg(i)["timeoutMs"]
            .as_u64()
            .unwrap_or(gates::GATE_GIT_TIMEOUT_MS)
    };
    let known = Known::default();
    Some(match name {
        "matchesAny" => gates::matches_any(s(0), &list(1)).map(|b| Some(b.into())),
        "isFullSha" => Ok(Some(gates::is_full_sha(s(0)).into())),
        "reviewState" => {
            let open = arg(1).as_u64().unwrap_or_default() as usize;
            let state = gates::review_state(&arg(0), open, arg(2).as_str(), arg(3) == true);
            Ok(Some(state.into()))
        }
        "openReviewSubtasks" => Ok(Some(gates::open_review_subtasks(&arg(0)).into())),
        "reviewGateState" => {
            let open = arg(2).as_u64().unwrap_or_default() as usize;
            let state =
                gates::review_gate_state(&arg(0), &arg(1), open, arg(3).as_str(), arg(4) == true);
            Ok(Some(state))
        }
        "headSha" => git_result(gates::head_sha_within(s(0), timeout(1))),
        "isDirty" => git_result(gates::is_dirty_within(s(0), timeout(1))),
        "resolveGateBase" => {
            let base = gates::resolve_gate_base(s(0), &arg(1), timeout(2));
            Ok(Some(base.map_or(
                Value::Null,
                |b| json!({ "ref": b.name, "sha": b.sha }),
            )))
        }
        "diffStats" => git_result(gates::diff_stats(s(0), s(1), timeout(2)).map(|files| {
            let json = |f: FileStat| json!({ "path": f.path, "added": f.added, "deleted": f.deleted, "binary": f.binary });
            files.into_iter().map(json).collect::<Vec<_>>()
        })),
        "aheadCount" => git_result(gates::ahead_count(s(0), s(1), timeout(2))),
        "staticGateResults" => {
            let stats: Vec<FileStat> = list(1)
                .iter()
                .map(|f| FileStat {
                    path: f["path"].as_str().unwrap_or_default().to_owned(),
                    added: f["added"].as_u64().unwrap_or_default(),
                    deleted: f["deleted"].as_u64().unwrap_or_default(),
                    binary: f["binary"] == true,
                })
                .collect();
            gates::static_gate_results(&arg(0), &stats).map(|r| Some(r.into()))
        }
        "gateCommands" => Ok(Some(gates::gate_commands(&arg(0)))),
        "ranWithOtherCommand" => {
            let other = gates::ran_with_other_command(&arg(0), s(1), arg(2).as_str());
            Ok(Some(other.into()))
        }
        "gateFindingLines" => Ok(Some(gates::gate_finding_lines(&list(0)).into())),
        "commandGateFindings" => {
            Ok(Some(gates::command_gate_findings(&arg(0), &arg(1), s(2)).into()))
        }
        "reviewGateFindings" => {
            let o = arg(2);
            let found = gates::review_gate_findings(
                &arg(0),
                &arg(1),
                o["sha"].as_str(),
                o["dirty"] == true,
                o["kind"].as_str().unwrap_or_default(),
                o["ahead"].as_u64().unwrap_or(1),
            );
            Ok(Some(found.into()))
        }
        "outputTail" => Ok(Some(gates::output_tail(s(0)).into())),
        "runCommandGate" => {
            let o = arg(2);
            let cwd = o["cwd"].as_str().unwrap_or(".");
            Ok(Some(gates::run_command_gate(s(0), s(1), cwd, o["timeoutSec"].as_f64()).0))
        }
        "repoRoot" => Ok(Some(git::repo_root(s(0)).into())),
        "claimTime" => Ok(Some(git::claim_time(&arg(0), &arg(1)))),
        "linkedCommitsOf" => Ok(Some(git::linked_commits_of(&arg(0)).into())),
        "resolveBase" => {
            let o = arg(0);
            let linked = o["linkedCommits"].as_array().cloned().unwrap_or_default();
            let base = git::resolve_base(
                o["cwd"].as_str().unwrap_or_default(),
                o["argBase"].as_str(),
                o["since"].as_str(),
                &linked,
                o["head"].as_bool(),
            );
            base.map(|b| Some(b.to_json()))
                .map_err(|e: CliError| e.to_string())
        }
        "parseNumstatZ" => Ok(Some(git::parse_numstat_z(s(0)).into())),
        "diffFiles" => git_result(git::diff_files(s(0), s(1), &known)),
        "uncommittedFiles" => git_result(git::uncommitted_files(s(0), &known, None)),
        "commitsSince" => {
            let max = arg(2).as_u64().unwrap_or(50) as usize;
            git_result(git::commits_since(s(0), s(1), max, &known))
        }
        "unpushedCommits" => git_result(git::unpushed_commits(s(0), 50, &known).map(|v| json!(v))),
        _ => return None,
    })
}
