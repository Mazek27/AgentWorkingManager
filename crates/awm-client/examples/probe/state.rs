//! state.rs, settings.rs, secrets.rs, identity.rs, subagent.rs. `sequence [[name, args], ...]` runs several calls in one
//! process, as plugin/test/helpers/client-state.mjs does for Node.

use awm_client::identity::{self, Identity};
use awm_client::js;
use awm_client::{secrets, settings, state, subagent};
use serde_json::{Map, Value, json};

use crate::Outcome;

pub fn object(v: &Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

pub fn identity_json(i: &Identity) -> Value {
    let mut out = json!({ "name": i.name, "rootPath": i.root_path });
    if let Some(url) = &i.repo_url {
        out["repoUrl"] = url.as_str().into();
    }
    if i.from_settings {
        out["fromSettings"] = true.into();
    }
    out
}

/// A file error only counts as such: Node words it differently.
pub fn io<T>(r: std::io::Result<T>, value: impl Fn(T) -> Option<Value>) -> Outcome {
    r.map(value).map_err(|_| "fs".to_owned())
}

pub fn call(name: &str, args: &[Value]) -> Option<Outcome> {
    let arg = |i: usize| args.get(i).unwrap_or(&Value::Null);
    let s = |i: usize| arg(i).as_str().unwrap_or("");
    let n = |i: usize| arg(i).as_i64().unwrap_or(0);
    let meta = |i: usize| arg(i).as_object();
    // null in Node, not undefined.
    let or_null = |v: Option<Value>| v.unwrap_or(Value::Null);
    let value: Value = match name {
        "sequence" => arg(0)
            .as_array()?
            .iter()
            .map(|c| {
                let name = c[0].as_str().unwrap_or("");
                let args = c[1].as_array().map_or(&[][..], Vec::as_slice);
                match crate::board::call(name, args)
                    .or_else(|| call(name, args))
                    .unwrap_or_else(|| panic!("unknown function {name}"))
                {
                    Ok(Some(value)) => json!({ "value": value }),
                    Ok(None) => json!({}),
                    Err(message) => json!({ "error": message }),
                }
            })
            .collect(),

        "loadState" => state::load_state(s(0)).into(),
        "saveState" => {
            return Some(io(state::save_state(s(0), object(arg(1))), |m| {
                Some(m.into())
            }));
        }
        "agentName" => state::agent_name(s(0)).into(),
        "statePath" => state::state_path(s(0)).into(),
        "subagentDir" => state::subagent_dir(s(0)).into(),
        "pendingDir" => state::pending_dir(s(0)).into(),
        "pendingPath" => state::pending_path(s(0), s(1)).into(),
        "credsDir" => state::creds_dir(s(0)).into(),
        "beatsDir" => state::beats_dir(s(0)).into(),
        "timerDir" => state::timer_dir(s(0)).into(),
        "loadSubagent" => or_null(state::load_subagent(s(0), s(1)).map(Into::into)),
        "saveSubagent" => {
            return Some(io(
                state::save_subagent(s(0), s(1), &object(arg(2))),
                |()| None,
            ));
        }
        "removeSubagent" => {
            state::remove_subagent(s(0), s(1));
            return Some(Ok(None));
        }
        "loadSubagentCredential" => {
            or_null(state::load_subagent_credential(s(0), s(1)).map(Into::into))
        }
        "saveSubagentCredential" => {
            let c = arg(2);
            let f = |k: &str| c[k].as_str().unwrap_or("");
            state::save_subagent_credential(
                s(0),
                s(1),
                f("agentId"),
                f("agentName"),
                f("agentSecret"),
            );
            return Some(Ok(None));
        }
        "loadSubagentStep" => or_null(state::load_subagent_step(s(0), s(1)).map(Into::into)),
        "saveSubagentStep" => {
            let f = |k: &str| arg(2)[k].as_str().unwrap_or("");
            state::save_subagent_step(s(0), s(1), f("taskId"), f("subtaskId"));
            return Some(Ok(None));
        }
        "holdStepLock" => {
            let held = state::acquire_step_lock(s(0), s(1));
            let file = js::join(&[&state::subagent_dir(s(0)), &format!("{}.step.lock", s(1))]);
            json!({ "taken": held.is_some(), "file": std::path::Path::new(&file).exists() })
        }
        "subagentSubtaskIds" => state::subagent_subtask_ids(s(0)).into_iter().collect(),
        "startTimer" => {
            state::start_timer(s(0), s(1), &object(arg(2)));
            return Some(Ok(None));
        }
        "takeTimer" => {
            state::take_timer(s(0), s(1));
            return Some(Ok(None));
        }
        "tookTimer" => state::take_timer(s(0), s(1)).into(),
        "migrateLegacyTimers" => {
            let current = state::load_state(s(0));
            return Some(io(
                state::migrate_legacy_timers(s(0), &current, n(1)),
                |()| None,
            ));
        }
        "loadSubtaskTimers" => state::load_subtask_timers(s(0), meta(1), n(2)).into(),
        "pruneLocks" => {
            state::prune_locks(n(0));
            return Some(Ok(None));
        }
        "pruneSubagentFiles" => {
            state::prune_subagent_files(n(0));
            return Some(Ok(None));
        }
        "pruneSessionState" => {
            state::prune_session_state(n(0));
            return Some(Ok(None));
        }

        "readRepoSettings" => settings::read_repo_settings(s(0)).into(),
        "validateSettings" => {
            let v = settings::validate_settings(arg(0));
            json!({ "settings": v.settings, "warnings": v.warnings })
        }
        "loadSettings" => settings::load_settings(s(0)).settings.clone().into(),
        "settingsWarnings" => settings::load_settings(s(0)).warnings.clone().into(),
        "inboxDigestMin" => settings::inbox_digest_min(s(0)).into(),
        "hookEnabled" => settings::hook_enabled(s(0), s(1)).into(),
        "hookDefaults" => {
            Map::from_iter(settings::HOOK_SWITCHES.map(|(k, v)| (k.to_owned(), v.into()))).into()
        }
        "pickAutoClaimTask" => or_null(settings::pick_auto_claim_task(arg(0), s(1)).cloned()),
        "autoClaimLine" => settings::auto_claim_line(arg(0)).into(),

        "plainAgentId" => secrets::plain_agent_id(s(0)).into(),
        "secretOfCredential" => secrets::secret_of_credential(s(0)).into(),
        "setCurrentSession" => {
            secrets::set_current_session(s(0));
            return Some(Ok(None));
        }
        "rememberSecret" => {
            secrets::remember_secret(s(0), s(1));
            return Some(Ok(None));
        }
        "agentSecretFor" => secrets::agent_secret_for(s(0), s(1)).into(),
        "agentCredentialOf" => secrets::agent_credential_of(s(0), s(1)).into(),
        "agentHeaders" => Map::from_iter(
            secrets::agent_headers(s(0), s(1))
                .into_iter()
                .map(|(k, v)| (k.to_owned(), v.into())),
        )
        .into(),
        "secretPatch" => secrets::secret_patch(arg(0)).into(),

        "projectNameFromCwd" => identity::project_name_from_cwd(s(0)).into(),
        "validProjectName" => identity::valid_project_name(arg(0))
            .unwrap_or_default()
            .into(),
        "normalizePath" => identity::normalize_path(s(0)).into(),
        "identityFromGit" => or_null(identity::identity_from_git(s(0)).map(|i| identity_json(&i))),
        "gitRevParse" => identity::git_rev_parse(s(0)).into(),
        "gitOriginUrl" => identity::git_origin_url(s(0)).into(),
        "canonicalRepoUrl" => identity::canonical_repo_url(s(0)).into(),
        "sameRepoUrl" => identity::same_repo_url(s(0), s(1)).into(),
        "projectIdentity" => identity_json(&identity::project_identity(s(0))),
        "findProject" => {
            let id = arg(1);
            let identity = Identity {
                name: id["name"].as_str().unwrap_or("").to_owned(),
                root_path: id["rootPath"].as_str().unwrap_or("").to_owned(),
                repo_url: js::text(&id["repoUrl"]).map(str::to_owned),
                from_settings: js::truthy(&id["fromSettings"]),
            };
            return Some(Ok(identity::find_project(arg(0), &identity, s(2)).cloned()));
        }

        "lightAgentType" => subagent::light_agent_type(s(0)).into(),
        "isDelegateAgentType" => subagent::is_delegate_agent_type(s(0)).into(),
        "isToollessAgentType" => subagent::is_toolless_agent_type(s(0)).into(),
        "sameAgentType" => subagent::same_agent_type(s(0), s(1)).into(),
        "inboxAdvice" => subagent::inbox_advice(n(0), n(1), s(3), s(4)).into(),
        "normalizeRole" => subagent::normalize_role(s(0)).into(),
        "isDelegateMarkerLine" => subagent::is_delegate_marker_line(s(0)).into(),
        "delegateMarker" => {
            let f = |k: &str| arg(0)[k].as_str().unwrap_or("");
            return Some(
                subagent::delegate_marker(f("taskId"), f("subtaskId"), f("role"))
                    .map(|line| Some(line.into())),
            );
        }
        "parseDelegateMarker" => or_null(
            subagent::parse_delegate_marker(s(0))
                .map(|m| json!({ "taskId": m.task_id, "subtaskId": m.subtask_id, "role": m.role })),
        ),
        "subagentFiles" => or_null(
            subagent::subagent_files(arg(0))
                .map(|f| json!({ "transcript": f.transcript, "meta": f.meta })),
        ),
        "readSubagentMeta" => or_null(subagent::read_subagent_meta(arg(0)).map(Into::into)),
        "subagentPrompt" => subagent::subagent_prompt(arg(0)).into(),
        "verifySubagent" => subagent::verify_subagent(arg(0), object(arg(1))).into(),
        "subtaskTitle" => {
            let f = |k: &str| arg(0)[k].as_str().unwrap_or("");
            subagent::subtask_title(f("description"), f("prompt"), s(1)).into()
        }
        "parentSubagentId" => subagent::parent_subagent_id(arg(0), meta(1), s(2)).into(),
        "parentSubagent" => {
            or_null(subagent::parent_subagent(arg(0), meta(1), s(2)).map(Into::into))
        }
        "ancestorAgentIds" => subagent::ancestor_agent_ids(arg(0), &object(arg(1))).into(),
        "sessionActor" => {
            let a = subagent::session_actor(arg(0), &object(arg(1)));
            json!({
                "agentId": a.agent_id,
                "taskId": a.task_id,
                "subtaskId": a.subtask_id,
                "inSubagent": a.in_subagent,
            })
        }
        _ => return None,
    };
    Some(Ok(Some(value)))
}
