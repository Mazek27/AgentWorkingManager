//! gates.rs and git.rs: what the skill commands share.

use awm_client::cli::CliError;
use awm_client::gates::{self, GitError};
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
    let known = Known::default();
    Some(match name {
        "matchesAny" => gates::matches_any(s(0), &list(1)).map(|b| Some(b.into())),
        "openReviewSubtasks" => Ok(Some(gates::open_review_subtasks(&arg(0)).into())),
        "reviewGateState" => {
            let open = arg(2).as_u64().unwrap_or_default() as usize;
            let state =
                gates::review_gate_state(&arg(0), &arg(1), open, arg(3).as_str(), arg(4) == true);
            Ok(Some(state))
        }
        "headSha" => git_result(gates::head_sha(s(0))),
        "isDirty" => git_result(gates::is_dirty(s(0))),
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
