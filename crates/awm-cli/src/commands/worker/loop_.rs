//! `awm worker` main loop (`worker/loop.ts`, plan.md §3): preflight, one board agent per slot
//! (`POST /api/workers/register`), startup worktree cleanup, then per slot: heartbeat / control check -> poll -> pick
//! -> claim -> `run_task` -> repeat. Pause / stop follow the CONTRACT "Agent pause and stop" worker contract;
//! SIGTERM / SIGINT turn the abort signal handed to `run_task` (the runner stops its child), a second signal exits at
//! once. Every slot reports `stopped` on exit.
//!
//! The slots run on one task (no `spawn`): the futures of a generic [`WorkerGit`] are not `Send`-checked, and the
//! work is I/O bound.

use super::api::{WorkerApi, http_status};
use super::git::{Git, WorkerGit, node_exec, resolve, worktree_task_id};
use super::options::display_config;
use super::pick::{candidate_reason, claim_next, pick_candidates, waiting_for_answer};
use super::preflight::{PreflightDeps, PreflightResult, RealFs, preflight};
use super::runner::{
    BoxFut, RunTaskContext, RunTaskResult, RunnerConfig, RunnerDeps, RunnerTask, Slot, aborted,
    default_every, default_sleep, default_spawn, run_task,
};
use super::sandbox::{DockerSandbox, remove_sandbox_dir, sandbox_dir};
use super::types::WorkerOptions;
use crate::client::{CliContext, CliError, CommonOptions};
use awm_client::park::{Mapping, Redactor};
use awm_shared::model_a::{AWM_PROTOCOL_VERSION, AgentControl, Status};
use awm_shared::model_b::AgentCredentialState;
use awm_shared::model_c::{RegisterWorkerInput, RegisterWorkerResult, WorkerOutcome};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use tokio::sync::{mpsc, watch};

/// Heartbeat interval of every slot agent (well inside the 2-minute live window).
pub const HEARTBEAT_MS: u64 = 60_000;

/// `deps.runTask`: runs one claimed task (the real runner, or a fake in tests).
pub type RunTaskFn = Arc<
    dyn Fn(Slot, RunnerTask, RunTaskContext) -> BoxFut<Result<RunTaskResult, String>> + Send + Sync,
>;
/// `deps.onSignal`: a receiver of the names of the SIGTERM / SIGINT signals that arrive; dropped on exit.
pub type SignalFn = Arc<dyn Fn() -> mpsc::UnboundedReceiver<String> + Send + Sync>;

/// `WorkerDeps`: the runner's dependencies plus what only the loop uses.
pub struct LoopDeps<G: WorkerGit> {
    pub rd: Arc<RunnerDeps<Arc<WorkerApi>, G>>,
    pub run_task: RunTaskFn,
    /// stdout (`--dry-run` listing).
    pub out: Arc<dyn Fn(&str) + Send + Sync>,
    pub host: String,
    pub pid: i64,
    pub version: String,
    pub on_signal: SignalFn,
    pub exit: Arc<dyn Fn(i32) + Send + Sync>,
    /// The CLI context the preflight reads (environment, home directory, working directory).
    pub ctx: CliContext,
}

struct SlotState {
    slot: Slot,
    control: Arc<Mutex<Option<AgentControl>>>,
}

struct Shared {
    opts: WorkerOptions,
    project_id: String,
    project_name: String,
    abort: watch::Sender<bool>,
    /// Set when a signal arrived (its name).
    signal_name: Mutex<Option<String>>,
    /// Set when a slot asked the whole worker to wind down (no new work; running tasks finish).
    wind_down: Mutex<Option<String>>,
    /// Epoch ms until which no slot takes a task: the slots share one Claude account and its usage limit.
    limited_until: Mutex<i64>,
    gh_token: Option<String>,
    git_objects: Option<PathBuf>,
}

struct SlotEnd {
    reason: String,
    /// `--once` only: 0 = the task reached in_review, 1 = anything else.
    exit_code: Option<i32>,
}

fn task_ref(key: Option<&str>, id: &str) -> String {
    key.filter(|k| !k.is_empty()).unwrap_or(id).to_string()
}

fn enum_str<T: serde::Serialize>(v: &T) -> String {
    serde_json::to_value(v)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

/// Heartbeats `agent_id`, remembers the answer (None = 204 / failure keeps the last one) and returns it.
async fn beat(
    api: &WorkerApi,
    log: &(dyn Fn(&str) + Send + Sync),
    agent_id: &str,
    agent_name: &str,
    control: &Mutex<Option<AgentControl>>,
) -> Option<AgentControl> {
    match api.heartbeat(agent_id).await {
        Ok(c) => *control.lock().unwrap() = c,
        Err(e) => log(&format!("{agent_name}: heartbeat failed: {}", e.message)),
    }
    control.lock().unwrap().clone()
}

/// Removes the `awm-worker-*` worktrees left by an earlier process whose task is no longer held by one of this
/// host's slot agents. Kept: tasks a slot still holds (the runner recreates the worktree on the next attempt) and
/// blocked tasks (an escalation keeps the last attempt's worktree for debugging).
pub async fn cleanup_worktrees<G: WorkerGit>(
    opts: &WorkerOptions,
    deps: &LoopDeps<G>,
    slot_agent_ids: &HashSet<String>,
) -> Vec<String> {
    let rd = &deps.rd;
    let log = &rd.log;
    let mut removed = Vec::new();
    let result: Result<(), String> = async {
        rd.git.prune(&opts.root).await.map_err(|e| e.message)?;
        // (path, is a clone rather than a registered worktree)
        let mut worktrees: Vec<(PathBuf, bool)> = rd
            .git
            .list_worktrees(&opts.root)
            .await
            .map_err(|e| e.message)?
            .into_iter()
            .map(|w| (PathBuf::from(w.path), false))
            .collect();
        if opts.sandbox == "docker" {
            // Sandbox checkouts are shared clones, not registered worktrees: scan the directories too.
            let known: HashSet<PathBuf> = worktrees.iter().map(|(p, _)| resolve(p)).collect();
            for dir in rd.git.list_worker_dirs(&opts.root).await {
                if !known.contains(&resolve(&dir)) {
                    worktrees.push((dir, true));
                }
            }
        }
        for (path, clone) in worktrees {
            let Some(task_id) = worktree_task_id(&opts.root, &path) else {
                continue;
            };
            let task = match rd.api.get_task(&task_id).await {
                Ok(t) => Some(t.task),
                Err(e) if http_status(&e) == Some(404) => None,
                Err(e) => {
                    log(&format!(
                        "cleanup: cannot read task {task_id}: {}",
                        e.message
                    ));
                    continue;
                }
            };
            if task
                .as_ref()
                .and_then(|t| t.assigned_agent_id.as_ref())
                .is_some_and(|a| slot_agent_ids.contains(a))
                || task.as_ref().is_some_and(|t| t.status == Status::Blocked)
            {
                continue;
            }
            let res = if clone {
                rd.git.remove_clone(&opts.root, &path).await
            } else {
                rd.git.remove_worktree(&opts.root, &path).await
            };
            match res {
                Ok(()) => {
                    if opts.sandbox == "docker" {
                        remove_sandbox_dir(&sandbox_dir(&rd.env, &rd.homedir, &task_id));
                    }
                    removed.push(path.to_string_lossy().into_owned());
                    let why = match &task {
                        Some(t) => format!(
                            " (task {} is {}, not held by this worker)",
                            task_ref(t.key.as_deref(), &t.id),
                            enum_str(&t.status)
                        ),
                        None => " (task gone)".to_string(),
                    };
                    log(&format!(
                        "cleanup: removed worktree {}{why}",
                        path.display()
                    ));
                }
                Err(e) => log(&format!(
                    "cleanup: cannot remove {}: {}",
                    path.display(),
                    e.message
                )),
            }
        }
        Ok(())
    }
    .await;
    if let Err(e) = result {
        log(&format!("cleanup: {e}"));
    }
    removed
}

/// `--dry-run`: the candidates every slot of this host would pick from, best first. Writes nothing.
async fn dry_run<G: WorkerGit>(
    opts: &WorkerOptions,
    deps: &LoopDeps<G>,
    pre: &PreflightResult,
) -> Result<i32, CliError> {
    let api = &deps.rd.api;
    let workers = api
        .list_workers(Some(&pre.project.project.id))
        .await
        .unwrap_or_default();
    let mine: HashSet<String> = workers
        .iter()
        .filter(|w| w.host == deps.host)
        .map(|w| w.agent.id.clone())
        .collect();
    let tasks = api
        .list_tasks(&pre.project.project.id, &pre.label.id)
        .await?;
    let candidates = pick_candidates(&tasks, &mine);
    let n = candidates.len();
    let mut lines = vec![format!(
        "project {}, label {}: {n} candidate{}",
        pre.project.project.name,
        pre.label.name,
        if n == 1 { "" } else { "s" }
    )];
    for t in &candidates {
        lines.push(format!(
            "  {:<12} {} {:<11} {:<10} {}",
            task_ref(t.key.as_deref(), &t.id),
            enum_str(&t.priority),
            enum_str(&t.status),
            candidate_reason(t, &mine).map_or("", |r| r.as_str()),
            t.title
        ));
    }
    for t in waiting_for_answer(&tasks, &mine) {
        lines.push(format!("  {t} skipped: open question"));
    }
    if opts.set_review_gate && !pre.project.project.review_required {
        lines.push(
            "(review gate off: --set-review-gate turns it on when the worker starts)".to_string(),
        );
    }
    if opts.concurrency > 1 {
        lines.push(format!(
            "({} slots would take them in this order)",
            opts.concurrency
        ));
    }
    (deps.out)(&format!("{}\n", lines.join("\n")));
    Ok(0)
}

/// Tasks the slot agent still holds in the label list, released on a stop request (worker contract (3)).
async fn release_held<G: WorkerGit>(deps: &LoopDeps<G>, st: &SlotState, note: &str) -> Vec<String> {
    let (api, log) = (&deps.rd.api, &deps.rd.log);
    let slot = &st.slot;
    let mut released = Vec::new();
    match api.list_tasks(&slot.project_id, &slot.label_id).await {
        Ok(tasks) => {
            for t in tasks
                .iter()
                .filter(|t| t.assigned_agent_id.as_deref() == Some(&slot.agent_id))
            {
                match api.release(&slot.agent_id, &t.id, Some(note)).await {
                    Ok(_) => released.push(t.id.clone()),
                    Err(e) => log(&format!(
                        "{}: release {} failed: {}",
                        slot.agent_name,
                        task_ref(t.key.as_deref(), &t.id),
                        e.message
                    )),
                }
            }
        }
        Err(e) => log(&format!("{}: {}", slot.agent_name, e.message)),
    }
    released
}

async fn run_one<G: WorkerGit>(
    deps: &LoopDeps<G>,
    shared: &Shared,
    st: &SlotState,
    task: RunnerTask,
    recover: bool,
) -> RunTaskResult {
    let rd = &deps.rd;
    let slot = &st.slot;
    let refresh_state = (
        rd.api.clone(),
        rd.log.clone(),
        slot.agent_id.clone(),
        slot.agent_name.clone(),
        st.control.clone(),
    );
    let control = st.control.clone();
    let ctx = RunTaskContext {
        opts: shared.opts.clone(),
        signal: shared.abort.subscribe(),
        control: Arc::new(move || control.lock().unwrap().clone()),
        refresh_control: Arc::new(move || {
            let (api, log, id, name, control) = refresh_state.clone();
            Box::pin(async move { beat(&api, &*log, &id, &name, &control).await })
        }),
        recover,
        gh_token: shared.gh_token.clone(),
        git_objects: shared.git_objects.clone(),
    };
    let tref = task_ref(task.key.as_deref(), &task.id);
    (rd.log)(&format!(
        "{}: claimed {tref} \"{}\"",
        slot.agent_name, task.title
    ));
    let result = match (deps.run_task)(slot.clone(), task.clone(), ctx).await {
        Ok(r) => r,
        Err(msg) => {
            let msg = Redactor::new("", &Mapping::default()).redact(&msg);
            (rd.log)(&format!("{}: run of {tref} failed: {msg}", slot.agent_name));
            let note = format!(
                "awm worker {}: the run failed before it finished: {msg}",
                slot.agent_name
            );
            if let Err(e) = rd.api.release(&slot.agent_id, &task.id, Some(&note)).await {
                (rd.log)(&format!(
                    "{}: release {tref} failed: {}",
                    slot.agent_name, e.message
                ));
            }
            RunTaskResult {
                outcome: WorkerOutcome::Failed,
                run_id: None,
                pr_url: None,
                error: Some(msg),
                exit_worker: false,
                sleep_until: None,
            }
        }
    };
    (rd.log)(&format!(
        "{}: {tref} -> {}{}{}",
        slot.agent_name,
        enum_str(&result.outcome),
        result
            .pr_url
            .as_ref()
            .map_or(String::new(), |u| format!(" {u}")),
        result
            .error
            .as_ref()
            .map_or(String::new(), |e| format!(" ({e})")),
    ));
    result
}

/// Sleeps `ms`, or until the abort signal turns.
async fn nap<G: WorkerGit>(deps: &LoopDeps<G>, shared: &Shared, ms: u64) {
    let mut rx = shared.abort.subscribe();
    tokio::select! {
        () = (deps.rd.sleep)(ms) => {}
        () = aborted(&mut rx) => {}
    }
}

async fn slot_loop<G: WorkerGit>(deps: &LoopDeps<G>, shared: &Shared, st: &SlotState) -> SlotEnd {
    let (rd, opts, slot) = (&deps.rd, &shared.opts, &st.slot);
    let (api, log) = (&rd.api, &rd.log);
    let poll_ms = u64::try_from(opts.poll_sec.max(0)).unwrap_or(0) * 1000;
    let fail = if opts.once { Some(1) } else { None };
    let (mut paused_shown, mut idle_shown) = (false, false);
    let (mut limit_shown, mut asked_shown) = (0, Vec::new());
    loop {
        if *shared.abort.borrow() {
            let name = shared.signal_name.lock().unwrap().clone();
            return SlotEnd {
                reason: format!("{} received", name.as_deref().unwrap_or("signal")),
                exit_code: fail,
            };
        }
        if let Some(reason) = shared.wind_down.lock().unwrap().clone() {
            return SlotEnd {
                reason,
                exit_code: fail,
            };
        }
        let control = beat(api, &**log, &slot.agent_id, &slot.agent_name, &st.control).await;
        if let Some(c) = control.as_ref().filter(|c| c.stop_requested) {
            let why = c
                .stop_reason
                .as_ref()
                .map_or(String::new(), |r| format!(": {r}"));
            log(&format!("{}: stop requested{why}", slot.agent_name));
            let released = release_held(deps, st, &format!("stopped from the board{why}")).await;
            if let Err(e) = api.stop_ack(&slot.agent_id, &released).await {
                log(&format!(
                    "{}: stop-ack failed: {}",
                    slot.agent_name, e.message
                ));
            }
            return SlotEnd {
                reason: format!("stop requested{why}"),
                exit_code: fail,
            };
        }
        if let Some(c) = control.as_ref().filter(|c| c.paused) {
            if !paused_shown {
                log(&format!(
                    "{}: paused{}{}",
                    slot.agent_name,
                    c.paused_by
                        .as_ref()
                        .map_or(String::new(), |p| format!(" by {p}")),
                    c.pause_reason
                        .as_ref()
                        .map_or(String::new(), |r| format!(": {r}")),
                ));
            }
            paused_shown = true;
            nap(deps, shared, poll_ms).await;
            continue;
        }
        if paused_shown {
            log(&format!("{}: resumed", slot.agent_name));
        }
        paused_shown = false;

        // One poll at a time, so a stop or a pause is seen during the limit.
        let until = *shared.limited_until.lock().unwrap();
        let left = u64::try_from(until - (rd.clock)()).unwrap_or(0);
        if left > 0 {
            if limit_shown != until {
                log(&format!(
                    "{}: usage limit, sleeping until {}",
                    slot.agent_name,
                    awm_core::leader::iso(until)
                ));
            }
            limit_shown = until;
            nap(deps, shared, left.min(poll_ms)).await;
            continue;
        }

        let claimed = match api.list_tasks(&slot.project_id, &slot.label_id).await {
            Ok(tasks) => {
                let mine = HashSet::from([slot.agent_id.clone()]);
                let asked = waiting_for_answer(&tasks, &mine);
                if asked != asked_shown && !asked.is_empty() {
                    log(&format!(
                        "{}: skipped, open question: {}",
                        slot.agent_name,
                        asked.join(", ")
                    ));
                }
                asked_shown = asked;
                claim_next(
                    &**api,
                    &slot.agent_id,
                    &pick_candidates(&tasks, &mine),
                    &|l| {
                        log(&format!("{}: {l}", slot.agent_name));
                    },
                )
                .await
            }
            Err(e) => Err(e),
        };
        let claimed = match claimed {
            Ok(c) => c,
            Err(e) => {
                log(&format!("{}: poll failed: {}", slot.agent_name, e.message));
                nap(deps, shared, poll_ms).await;
                continue;
            }
        };
        let Some(claimed) = claimed else {
            if !idle_shown {
                log(&format!(
                    "{}: no task to take; polling every {}s",
                    slot.agent_name, opts.poll_sec
                ));
            }
            idle_shown = true;
            nap(deps, shared, poll_ms).await;
            continue;
        };
        idle_shown = false;
        let t = &claimed.task.detail.task;
        let task = RunnerTask {
            id: t.id.clone(),
            key: t.key.clone(),
            title: t.title.clone(),
        };
        let result = run_one(deps, shared, st, task, claimed.recover).await;
        let outcome = enum_str(&result.outcome);
        if opts.once {
            return SlotEnd {
                reason: format!("--once: {outcome}"),
                exit_code: Some(i32::from(result.outcome != WorkerOutcome::InReview)),
            };
        }
        if result.exit_worker {
            let reason = shared
                .wind_down
                .lock()
                .unwrap()
                .get_or_insert_with(|| {
                    format!("{} asked the worker to exit ({outcome})", slot.agent_name)
                })
                .clone();
            return SlotEnd {
                reason,
                exit_code: None,
            };
        }
        if let Some(until) = result.sleep_until {
            let mut shared_until = shared.limited_until.lock().unwrap();
            *shared_until = until.max(*shared_until);
        } else if result.outcome != WorkerOutcome::InReview {
            nap(deps, shared, poll_ms).await;
        }
    }
}

/// The slot agent's secret (CONTRACT "Agent credentials"): the one registration issued, else (withheld: the agent is
/// still live from an earlier process) a new one from `POST /api/agents/:id/secret`, which needs an admin token or the
/// local owner. Remembered by the API client for every later call of the slot. None when there is none (an older
/// server, or no right to rotate: the board's `AWM_AGENT_AUTH` decides whether calls without it still pass).
async fn slot_secret<G: WorkerGit>(
    deps: &LoopDeps<G>,
    reg: &RegisterWorkerResult,
) -> Option<String> {
    let api = &deps.rd.api;
    let mut secret = reg.credentials.agent_secret.clone();
    if secret.is_none() && reg.credentials.credential == Some(AgentCredentialState::Withheld) {
        match api.rotate_agent_secret(&reg.agent_id).await {
            Ok(r) => secret = Some(r.agent_secret),
            Err(e) => (deps.rd.log)(&format!(
                "{}: the board withheld the agent secret and issuing a new one failed: {}",
                reg.agent_name, e.message
            )),
        }
    }
    if let Some(s) = &secret {
        api.use_agent_secret(&reg.agent_id, s);
    }
    secret
}

type Fut<'a, T> = Pin<Box<dyn Future<Output = T> + 'a>>;

/// Polls every future to completion on the current task and returns their outputs in order.
async fn join_all<'a, T>(futs: Vec<Fut<'a, T>>) -> Vec<T> {
    let mut slots: Vec<(Fut<'a, T>, Option<T>)> = futs.into_iter().map(|f| (f, None)).collect();
    std::future::poll_fn(|cx| {
        let mut pending = false;
        for (f, out) in &mut slots {
            if out.is_none() {
                match f.as_mut().poll(cx) {
                    std::task::Poll::Ready(v) => *out = Some(v),
                    std::task::Poll::Pending => pending = true,
                }
            }
        }
        if pending {
            std::task::Poll::Pending
        } else {
            std::task::Poll::Ready(())
        }
    })
    .await;
    slots.into_iter().filter_map(|(_, o)| o).collect()
}

/// Runs the worker until a signal, a stop request on every slot, or (`--once`) one task. Returns the exit code.
pub async fn run_worker<G: WorkerGit>(
    opts: &WorkerOptions,
    deps: &LoopDeps<G>,
) -> Result<i32, CliError> {
    let rd = &deps.rd;
    let log = &rd.log;
    let pre = preflight(
        opts,
        &PreflightDeps {
            api: &rd.api,
            git: &rd.git,
            exec: &rd.exec,
            fs: &*rd.fs,
            ctx: &deps.ctx,
            log: &**log,
        },
    )
    .await?;
    if opts.dry_run {
        return dry_run(opts, deps, &pre).await;
    }
    let (abort, _) = watch::channel(false);
    let shared = Shared {
        opts: opts.clone(),
        project_id: pre.project.project.id.clone(),
        project_name: pre.project.project.name.clone(),
        abort,
        signal_name: Mutex::new(None),
        wind_down: Mutex::new(None),
        limited_until: Mutex::new(0),
        gh_token: pre.gh_token.clone(),
        git_objects: pre.git_objects.clone(),
    };

    let slot_count = if opts.once { 1 } else { opts.concurrency };
    if opts.once && opts.concurrency > 1 {
        log("--once runs a single slot; --concurrency ignored");
    }
    let mut states: Vec<SlotState> = Vec::new();
    let stop_all = |reasons: &HashMap<String, String>, states: &[SlotState]| {
        let reasons = reasons.clone();
        let ids: Vec<(String, String)> = states
            .iter()
            .map(|s| (s.slot.agent_id.clone(), s.slot.agent_name.clone()))
            .collect();
        async move {
            for (id, name) in ids {
                let why = reasons.get(&id).map_or("worker exited", String::as_str);
                if let Err(e) = rd.api.stopped(&id, why).await {
                    log(&format!("{name}: stopped call failed: {}", e.message));
                }
            }
        }
    };
    let repo_url = rd.git.origin_url(&opts.root).await.trim().to_string();
    for n in 1..=slot_count {
        let reg = rd
            .api
            .register(&RegisterWorkerInput {
                project: shared.project_id.clone(),
                host: deps.host.clone(),
                slot: n,
                pid: Some(deps.pid),
                version: deps.version.clone(),
                label: Some(pre.label.name.clone()),
                config: Some(display_config(opts).into_iter().collect()),
                root_path: Some(opts.root.to_string_lossy().into_owned()),
                protocol_version: Some(AWM_PROTOCOL_VERSION),
                repo_url: (!repo_url.is_empty()).then(|| repo_url.clone()),
            })
            .await;
        let reg = match reg {
            Ok(r) => r,
            Err(e) => {
                let reasons = states
                    .iter()
                    .map(|s| {
                        (
                            s.slot.agent_id.clone(),
                            format!("registration failed: {}", e.message),
                        )
                    })
                    .collect();
                stop_all(&reasons, &states).await;
                return Err(e);
            }
        };
        let agent_secret = slot_secret(deps, &reg).await;
        let review_required = reg.review_required;
        states.push(SlotState {
            slot: Slot {
                slot: n,
                agent_id: reg.agent_id,
                agent_name: reg.agent_name,
                project_id: reg.project_id,
                label_id: reg.label_id.unwrap_or_else(|| pre.label.id.clone()),
                agent_secret,
            },
            control: Arc::new(Mutex::new(None)),
        });
        // An AWM server from before the worker rule: in_review still needs the project's gate there.
        if !review_required {
            let reasons = states
                .iter()
                .map(|s| (s.slot.agent_id.clone(), "no review gate".to_string()))
                .collect();
            stop_all(&reasons, &states).await;
            return Err(CliError::usage(format!(
                "Project {} has no review gate, and this AWM server is too old to hold a worker's tasks at in_review without it: update the server, turn the gate on in Settings > Review gate, or pass --set-review-gate.",
                shared.project_name
            )));
        }
    }
    log(&format!(
        "awm worker {} on {}: project {}, label {}, {slot_count} slot{} ({}), root {}",
        deps.version,
        deps.host,
        shared.project_name,
        pre.label.name,
        if slot_count == 1 { "" } else { "s" },
        states
            .iter()
            .map(|s| s.slot.agent_name.as_str())
            .collect::<Vec<_>>()
            .join(", "),
        opts.root.display()
    ));

    cleanup_worktrees(
        opts,
        deps,
        &states.iter().map(|s| s.slot.agent_id.clone()).collect(),
    )
    .await;

    let ends: Vec<SlotEnd> = {
        // Background work: the signal handler and one heartbeat timer per slot. Dropped (= unsubscribed) on exit.
        let mut bg: Vec<Fut<'_, ()>> = Vec::new();
        let shared = &shared;
        let mut sig_rx = (deps.on_signal)();
        bg.push(Box::pin(async move {
            let mut signals = 0;
            while let Some(sig) = sig_rx.recv().await {
                signals += 1;
                if signals > 1 {
                    log(&format!("{sig} again: exiting now"));
                    (deps.exit)(130);
                    continue;
                }
                log(&format!(
                    "{sig}: finishing (running tasks are interrupted and requeued); send it again to exit at once"
                ));
                *shared.signal_name.lock().unwrap() = Some(sig);
                shared.abort.send_replace(true);
            }
            std::future::pending::<()>().await;
        }));
        for s in &states {
            let mut ticks = (rd.every)(HEARTBEAT_MS);
            bg.push(Box::pin(async move {
                while let Some(_ack) = ticks.recv().await {
                    beat(
                        &rd.api,
                        &**log,
                        &s.slot.agent_id,
                        &s.slot.agent_name,
                        &s.control,
                    )
                    .await;
                }
                std::future::pending::<()>().await;
            }));
        }
        let slots: Vec<Fut<'_, SlotEnd>> = states
            .iter()
            .map(|s| -> Fut<'_, SlotEnd> { Box::pin(slot_loop(deps, shared, s)) })
            .collect();
        tokio::select! {
            ends = join_all(slots) => ends,
            _ = join_all(bg) => Vec::new(),
        }
    };
    let reasons: HashMap<String, String> = states
        .iter()
        .zip(&ends)
        .map(|(s, e)| (s.slot.agent_id.clone(), e.reason.clone()))
        .collect();
    stop_all(&reasons, &states).await;
    if opts.once {
        return Ok(ends.first().and_then(|e| e.exit_code).unwrap_or(1));
    }
    Ok(i32::from(ends.iter().any(|e| e.exit_code == Some(1))))
}

/// Short host name (before the first dot): the `<host>` in the slot agents' names `worker-<host>-<slot>`.
pub fn short_hostname(name: &str) -> String {
    let first = name.split('.').next().unwrap_or("");
    let n = if first.is_empty() { name } else { first };
    let n = if n.is_empty() { "host" } else { n };
    n.chars().take(100).collect()
}

fn os_hostname(env: &HashMap<String, String>) -> String {
    std::fs::read_to_string("/proc/sys/kernel/hostname")
        .ok()
        .map(|h| h.trim().to_string())
        .filter(|h| !h.is_empty())
        .or_else(|| env.get("HOSTNAME").or(env.get("COMPUTERNAME")).cloned())
        .unwrap_or_default()
}

/// Wires the worker to the process: REST over the CLI client, real git and child processes, stderr log lines.
/// `opts` feeds the docker sandbox (image, network, proxy, plugin dir), which Node reads per call instead.
pub fn default_worker_deps(
    ctx: &CliContext,
    common: &CommonOptions,
    opts: &WorkerOptions,
) -> LoopDeps<Git> {
    let exec = node_exec();
    let homedir = ctx.home_dir.clone().unwrap_or_default();
    let fs: Arc<dyn super::preflight::WorkerFs + Send + Sync> = Arc::new(RealFs);
    let stderr = ctx.stderr.clone();
    let rd = Arc::new(RunnerDeps {
        api: Arc::new(WorkerApi::create(ctx, common)),
        git: Git::new(exec.clone(), ctx.env.clone(), "git"),
        exec,
        spawn: default_spawn(),
        clock: Arc::new(awm_core::leader::now_ms),
        sleep: default_sleep(),
        every: default_every(),
        log: Arc::new(move |line| {
            stderr(&format!(
                "{} {line}\n",
                awm_core::leader::iso(awm_core::leader::now_ms())
            ));
        }),
        env: ctx.env.clone(),
        homedir: homedir.clone(),
        fs: fs.clone(),
        sandbox: Some(Arc::new(DockerSandbox {
            image: opts.sandbox_image.clone(),
            network: opts.sandbox_network.clone(),
            proxy: opts.sandbox_proxy.clone(),
            plugin_dir: opts.plugin_dir.clone(),
            env: ctx.env.clone(),
            homedir,
            fs,
        })),
    });
    let runner_deps = rd.clone();
    LoopDeps {
        rd,
        run_task: Arc::new(move |slot, task, rctx| {
            let rd = runner_deps.clone();
            Box::pin(
                async move { run_task(&RunnerConfig::default(), &rd, &slot, &task, &rctx).await },
            )
        }),
        out: ctx.stdout.clone(),
        host: short_hostname(&os_hostname(&ctx.env)),
        pid: i64::from(std::process::id()),
        version: awm_core::util::SERVER_VERSION.to_string(),
        on_signal: Arc::new(os_signals),
        exit: Arc::new(|code| std::process::exit(code)),
        ctx: ctx.clone(),
    }
}

#[cfg(unix)]
fn os_signals() -> mpsc::UnboundedReceiver<String> {
    use tokio::signal::unix::{SignalKind, signal};
    let (tx, rx) = mpsc::unbounded_channel();
    for (kind, name) in [
        (SignalKind::terminate(), "SIGTERM"),
        (SignalKind::interrupt(), "SIGINT"),
    ] {
        let Ok(mut s) = signal(kind) else { continue };
        let tx = tx.clone();
        tokio::spawn(async move {
            while s.recv().await.is_some() {
                if tx.send(name.to_string()).is_err() {
                    break;
                }
            }
        });
    }
    rx
}

#[cfg(not(unix))]
fn os_signals() -> mpsc::UnboundedReceiver<String> {
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        while tokio::signal::ctrl_c().await.is_ok() {
            if tx.send("SIGINT".to_string()).is_err() {
                break;
            }
        }
    });
    rx
}

#[cfg(test)]
mod tests;
