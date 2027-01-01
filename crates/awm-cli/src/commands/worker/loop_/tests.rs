//! Port of `worker/loop.test.ts`: the real `WorkerApi` against a mock board (HTTP on an ephemeral port), a fake git,
//! a fake `exec`, a fake clock / sleep / timers / signals and a fake `run_task`.

use super::*;
use crate::commands::worker::git::{ExecFn, ExecResult, GitError, WorktreeInfo, worktree_path};
use crate::commands::worker::options::{WorkerFlags, parse_worker_options};
use crate::commands::worker::preflight::{WorkerFs, installed_plugins_path};
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::path::Path;
use std::sync::atomic::{AtomicI64, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const T0: i64 = 1_767_225_600_000; // 2026-01-01T00:00:00.000Z
const ROOT: &str = "/repo";
const HOME: &str = "/home/u";
const REGISTRY: &str =
    r#"{"version":2,"plugins":{"awm@awm":[{"scope":"user","installPath":"/x"}]}}"#;

fn control(over: Value) -> Value {
    let mut v = json!({"paused": false, "pauseReason": null, "pausedBy": null, "pausedAt": null,
        "stopRequested": false, "stopReason": null, "stopRequestedAt": null});
    for (k, x) in over.as_object().unwrap() {
        v[k] = x.clone();
    }
    v
}
fn normal() -> Option<Value> {
    Some(control(json!({})))
}
fn paused() -> Option<Value> {
    Some(control(
        json!({"paused": true, "pausedBy": "Karol", "pauseReason": "lunch"}),
    ))
}
fn stop() -> Option<Value> {
    Some(control(
        json!({"stopRequested": true, "stopReason": "enough"}),
    ))
}

fn merged(mut base: Value, over: Value) -> Value {
    for (k, x) in over.as_object().unwrap() {
        base[k] = x.clone();
    }
    base
}

fn task(id: &str, over: Value) -> Value {
    merged(
        json!({
            "id": id, "projectId": "P1", "key": null, "title": format!("Task {id}"), "description": null,
            "status": "todo", "assignedAgentId": null, "position": 1,
            "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z",
            "dodCheck": null, "archivedAt": null, "externalRef": null, "deletedAt": null, "milestoneId": null,
            "priority": "p2", "estimate": null, "gateCheck": null, "parentId": null, "dueDate": null,
            "sprintId": null, "hasNotes": false,
            "subtaskCounts": {"total":0,"todo":0,"in_progress":0,"done":0,"blocked":0},
            "assignedAgent": null, "blockedBy": [], "isReady": true, "orphaned": false, "openQuestions": 0,
            "prCount": 0, "labels": [], "actualMinutes": null,
            "criteriaCounts": {"total":0,"done":0}, "childCounts": {"total":0,"done":0},
        }),
        over,
    )
}

fn detail(id: &str, over: Value) -> Value {
    merged(
        merged(
            task(id, json!({})),
            json!({"notes": null, "summary": null, "files": [], "commits": [], "prs": [], "subtasks": [],
                "criteria": [], "activity": [], "blockedByTasks": [], "blocks": [], "relations": [],
                "questions": [], "noteEntries": [], "noteEntriesTotal": 0, "comments": [], "commentsTotal": 0,
                "documents": [], "effort": null, "actualSource": null, "subtaskActualMinutes": {},
                "ancestors": [], "children": []}),
        ),
        over,
    )
}

fn project(over: Value) -> Value {
    merged(
        json!({
            "id": "P1", "name": "proj", "rootPath": ROOT, "rootPaths": [], "repoUrl": null, "githubRepo": null,
            "description": null, "definitionOfDone": [],
            "agentCleanup": {"enabled": true, "idleMinutes": 10, "onTaskDone": true},
            "autoResume": {"enabled": false, "delayMin": 30, "maxAttempts": 2},
            "wipLimit": 0, "reviewRequired": true, "requireCriteria": false,
            "gates": serde_json::to_value(awm_shared::model_a::default_project_gates()).unwrap(),
            "visibility": "open", "prMergeAction": "none", "prKeyMatch": true,
            "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z",
            "taskCounts": {"total":0,"todo":0,"in_progress":0,"done":0,"blocked":0,"in_review":0},
            "archivedCount": 0, "openQuestions": 0,
        }),
        over,
    )
}

fn label() -> Value {
    json!({"id": "L1", "projectId": "P1", "name": "ready-for-agent", "color": "green",
        "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z", "taskCount": 1})
}

// ---- the mock board ----

#[derive(Debug, Clone)]
struct Req {
    method: String,
    path: String,
    agent: Option<String>,
    body: Value,
}

type TasksFn = Box<dyn Fn(usize) -> (u16, Value) + Send + Sync>;
type ClaimFn = Box<dyn Fn(&str, &str) -> (u16, Value) + Send + Sync>;
type GetTaskFn = Box<dyn Fn(&str) -> (u16, Value) + Send + Sync>;
type RegisterFn = Box<dyn Fn(i64) -> Value + Send + Sync>;
type Handler = Box<dyn Fn(&Req) -> Option<(u16, String)> + Send + Sync>;

#[derive(Default)]
struct Board {
    project: Mutex<Value>,
    labels: Mutex<Option<Vec<Value>>>,
    workers: Mutex<Vec<Value>>,
    workers_404: Mutex<bool>,
    /// Heartbeat answers in order; the last one repeats. None = 204.
    controls: Mutex<VecDeque<Option<Value>>>,
    /// Answer of the n-th task list (0-based); the default is an empty list.
    tasks: Mutex<Option<TasksFn>>,
    list_calls: Mutex<usize>,
    /// `claim(agent, task)`; the default claims for the agent.
    claim: Mutex<Option<ClaimFn>>,
    get_task: Mutex<Option<GetTaskFn>>,
    register: Mutex<Option<RegisterFn>>,
    rotate: Mutex<Option<(u16, Value)>>,
    reqs: Mutex<Vec<Req>>,
}

impl Board {
    fn answer(&self, r: &Req) -> (u16, String) {
        let ok = |v: Value| (200, v.to_string());
        let p = r.path.as_str();
        let seg: Vec<&str> = p.split('?').next().unwrap().split('/').collect();
        match (r.method.as_str(), seg.as_slice()) {
            ("GET", ["", "api", "health"]) => ok(json!({"status": "ok", "name": "awm"})),
            ("GET", ["", "api", "workers"]) => {
                if *self.workers_404.lock().unwrap() {
                    (404, json!({"error": "Not found"}).to_string())
                } else {
                    ok(Value::Array(self.workers.lock().unwrap().clone()))
                }
            }
            ("GET", ["", "api", "projects"]) => ok(json!([self.project.lock().unwrap().clone()])),
            ("GET", ["", "api", "projects", _, "labels"]) => ok(Value::Array(
                self.labels
                    .lock()
                    .unwrap()
                    .clone()
                    .unwrap_or_else(|| vec![label()]),
            )),
            ("PATCH", ["", "api", "projects", _]) => ok(merged(
                self.project.lock().unwrap().clone(),
                json!({"reviewRequired": true}),
            )),
            ("GET", ["", "api", "projects", _, "tasks"]) => {
                let n = {
                    let mut c = self.list_calls.lock().unwrap();
                    *c += 1;
                    *c - 1
                };
                match &*self.tasks.lock().unwrap() {
                    Some(f) => {
                        let (s, v) = f(n);
                        (s, v.to_string())
                    }
                    None => ok(json!([])),
                }
            }
            ("POST", ["", "api", "workers", "register"]) => {
                let slot = r.body["slot"].as_i64().unwrap();
                match &*self.register.lock().unwrap() {
                    Some(f) => ok(f(slot)),
                    None => ok(registration(slot, json!({}))),
                }
            }
            ("POST", ["", "api", "workers", _, "stopped"]) => ok(json!({})),
            ("POST", ["", "api", "agents", _, "heartbeat"]) => {
                let mut q = self.controls.lock().unwrap();
                let c = if q.len() > 1 {
                    q.pop_front().unwrap()
                } else {
                    q.front().cloned().flatten().map(Some).unwrap_or(None)
                };
                match c {
                    Some(c) => ok(c),
                    None => (204, String::new()),
                }
            }
            ("POST", ["", "api", "agents", _, "stop-ack"]) => ok(json!({})),
            ("POST", ["", "api", "agents", _, "secret"]) => match &*self.rotate.lock().unwrap() {
                Some((s, v)) => (*s, v.to_string()),
                None => (404, json!({"error": "no"}).to_string()),
            },
            ("GET", ["", "api", "tasks", id]) => match &*self.get_task.lock().unwrap() {
                Some(f) => {
                    let (s, v) = f(id);
                    (s, v.to_string())
                }
                None => (404, json!({"error": "Task not found"}).to_string()),
            },
            ("POST", ["", "api", "tasks", id, "claim"]) => {
                let agent = r.agent.clone().unwrap_or_default();
                match &*self.claim.lock().unwrap() {
                    Some(f) => {
                        let (s, v) = f(&agent, id);
                        (s, v.to_string())
                    }
                    None => ok(detail(
                        id,
                        json!({"assignedAgentId": agent, "status": "in_progress"}),
                    )),
                }
            }
            ("POST", ["", "api", "tasks", id, "release"]) => ok(detail(id, json!({}))),
            _ => (
                500,
                json!({"error": format!("unexpected {} {}", r.method, r.path)}).to_string(),
            ),
        }
    }

    fn reqs(&self) -> Vec<Req> {
        self.reqs.lock().unwrap().clone()
    }
    fn calls(&self, method: &str, suffix: &str) -> Vec<Req> {
        self.reqs()
            .into_iter()
            .filter(|r| r.method == method && r.path.split('?').next().unwrap().ends_with(suffix))
            .collect()
    }
}

fn registration(slot: i64, over: Value) -> Value {
    merged(
        json!({"agentId": format!("A{slot}"), "agentName": format!("worker-box-{slot}"), "projectId": "P1",
            "reviewRequired": true, "labelId": "L1"}),
        over,
    )
}

async fn serve(board: Arc<Board>, extra: Option<Handler>) -> String {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    tokio::spawn(async move {
        loop {
            let (mut s, _) = l.accept().await.unwrap();
            let mut buf = Vec::new();
            let (head, body) = loop {
                let mut chunk = [0u8; 4096];
                let n = s.read(&mut chunk).await.unwrap();
                buf.extend_from_slice(&chunk[..n]);
                let text = String::from_utf8_lossy(&buf).to_string();
                if let Some(i) = text.find("\r\n\r\n") {
                    let head = text[..i].to_lowercase();
                    let len = head
                        .lines()
                        .find_map(|l| l.strip_prefix("content-length: "))
                        .and_then(|v| v.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    if text.len() >= i + 4 + len {
                        break (text[..i].to_string(), text[i + 4..i + 4 + len].to_string());
                    }
                }
                assert!(n > 0, "short request");
            };
            let mut first = head.lines().next().unwrap().split(' ');
            let (method, path) = (
                first.next().unwrap().to_string(),
                first.next().unwrap().to_string(),
            );
            let agent = head.lines().find_map(|l| {
                let (k, v) = l.split_once(": ")?;
                k.eq_ignore_ascii_case("x-awm-agent-id")
                    .then(|| v.to_string())
            });
            let req = Req {
                method,
                path,
                agent,
                body: serde_json::from_str(&body).unwrap_or(Value::Null),
            };
            board.reqs.lock().unwrap().push(req.clone());
            let (status, text) = extra
                .as_ref()
                .and_then(|h| h(&req))
                .unwrap_or_else(|| board.answer(&req));
            let reason = if status == 204 { "No Content" } else { "X" };
            let _ = s
                .write_all(
                    format!(
                        "HTTP/1.1 {status} {reason}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}",
                        text.len()
                    )
                    .as_bytes(),
                )
                .await;
        }
    });
    url
}

// ---- fakes ----

#[derive(Default)]
struct GitCfg {
    is_repo: Option<bool>,
    objects: Option<Option<PathBuf>>,
    remote_has_branch: Option<bool>,
    worktrees: Vec<WorktreeInfo>,
    worker_dirs: Vec<PathBuf>,
    removed_wt: Vec<String>,
    removed_clones: Vec<String>,
    list_dirs_calls: usize,
}

#[derive(Default)]
struct FakeGit(Mutex<GitCfg>);

fn base(p: &Path) -> String {
    p.file_name().unwrap().to_string_lossy().into_owned()
}

impl WorkerGit for FakeGit {
    async fn is_repo(&self, _: &Path) -> bool {
        self.0.lock().unwrap().is_repo.unwrap_or(true)
    }
    async fn objects_dir(&self, dir: &Path) -> Option<PathBuf> {
        match &self.0.lock().unwrap().objects {
            Some(o) => o.clone(),
            None => Some(dir.join(".git/objects")),
        }
    }
    async fn has_remote(&self, _: &Path, _: &str) -> bool {
        true
    }
    async fn origin_url(&self, _: &Path) -> String {
        "git@github.com:o/r.git".into()
    }
    async fn remote_has_branch(&self, _: &Path, _: &str) -> Result<bool, GitError> {
        Ok(self.0.lock().unwrap().remote_has_branch.unwrap_or(true))
    }
    async fn add_worktree(
        &self,
        _: &Path,
        _: &Path,
        _: &str,
        _: &str,
        _: &str,
    ) -> Result<(), GitError> {
        Ok(())
    }
    async fn remove_worktree(&self, _: &Path, wt: &Path) -> Result<(), GitError> {
        self.0.lock().unwrap().removed_wt.push(base(wt));
        Ok(())
    }
    async fn add_clone(
        &self,
        _: &Path,
        _: &Path,
        _: &str,
        _: &str,
        _: &str,
    ) -> Result<(), GitError> {
        Ok(())
    }
    async fn remove_clone(&self, _: &Path, wt: &Path) -> Result<(), GitError> {
        self.0.lock().unwrap().removed_clones.push(base(wt));
        Ok(())
    }
    async fn adopt_worktree(
        &self,
        _: &Path,
        _: &Path,
        _: &str,
        _: &str,
        _: &str,
    ) -> Result<(), GitError> {
        Ok(())
    }
    async fn keep_dir(&self, _: &Path, _: &Path, _: bool) -> Result<(), GitError> {
        Ok(())
    }
    async fn list_worker_dirs(&self, _: &Path) -> Vec<PathBuf> {
        let mut c = self.0.lock().unwrap();
        c.list_dirs_calls += 1;
        c.worker_dirs.clone()
    }
    async fn prune(&self, _: &Path) -> Result<(), GitError> {
        Ok(())
    }
    async fn list_worktrees(&self, _: &Path) -> Result<Vec<WorktreeInfo>, GitError> {
        Ok(self.0.lock().unwrap().worktrees.clone())
    }
    async fn ahead_count(&self, _: &Path, _: &str) -> Result<i64, GitError> {
        Ok(0)
    }
}

struct FakeFs {
    registry: Option<String>,
    settings: Vec<(&'static str, String)>,
    exists: bool,
}
impl WorkerFs for FakeFs {
    fn exists(&self, _: &Path) -> bool {
        self.exists
    }
    fn read_text(&self, p: &Path) -> Option<String> {
        if let Some((_, text)) = self
            .settings
            .iter()
            .find(|(f, _)| p == Path::new(HOME).join(f))
        {
            return Some(text.clone());
        }
        (p == installed_plugins_path(&HashMap::new(), Path::new(HOME)))
            .then(|| self.registry.clone())
            .flatten()
    }
}

/// What the fake `run_task` was handed.
#[derive(Debug, Clone)]
struct Seen {
    slot: Slot,
    task: RunnerTask,
    control: Option<AgentControl>,
    aborted: bool,
    recover: bool,
    gh_token: Option<String>,
    git_objects: Option<PathBuf>,
}

type Ticks = Arc<Mutex<Vec<(u64, mpsc::UnboundedSender<super::super::runner::TickAck>)>>>;
type SigTx = Arc<Mutex<Option<mpsc::UnboundedSender<String>>>>;
type ExecHook = Box<dyn Fn(&str, &[String]) -> ExecResult + Send + Sync>;

struct F {
    deps: LoopDeps<FakeGit>,
    board: Arc<Board>,
    logs: Arc<Mutex<Vec<String>>>,
    out: Arc<Mutex<Vec<String>>>,
    sleeps: Arc<Mutex<Vec<u64>>>,
    ticks: Ticks,
    seen: Arc<Mutex<Vec<Seen>>>,
}

#[derive(Default)]
struct Setup {
    project: Option<Value>,
    run_task: Option<RunTaskFn>,
    exec: Option<ExecHook>,
    registry: Option<Option<String>>,
    /// Claude Code settings files: path (relative to HOME, or absolute) and text; `BOARD` = the test board's port.
    settings: Vec<(&'static str, &'static str)>,
    env: Vec<(&'static str, &'static str)>,
    now: Option<i64>,
    /// The fake sleep moves the clock.
    sleep_passes: bool,
    ticks: Option<Ticks>,
    sig_tx: Option<SigTx>,
    exits: Option<Arc<Mutex<Vec<i32>>>>,
}

fn ok_exec() -> ExecResult {
    ExecResult {
        code: Some(0),
        ..Default::default()
    }
}

async fn fake(setup: Setup, tune: impl FnOnce(&Board, &FakeGit)) -> F {
    let board = Arc::new(Board::default());
    *board.project.lock().unwrap() = setup.project.unwrap_or_else(|| project(json!({})));
    board.controls.lock().unwrap().push_back(normal());
    let git = FakeGit::default();
    tune(&board, &git);
    let url = serve(board.clone(), None).await;
    let port = url.rsplit(':').next().unwrap();
    let settings = setup.settings.iter();
    let settings = settings
        .map(|(p, t)| (*p, t.replace("BOARD", port)))
        .collect();
    let env: HashMap<String, String> = setup
        .env
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    let mut ctx = CliContext::from_process();
    ctx.env = env.clone();
    ctx.cwd = PathBuf::from(ROOT);
    ctx.home_dir = Some(PathBuf::from(HOME));
    let common = CommonOptions {
        url: Some(url),
        ..Default::default()
    };
    let api = Arc::new(WorkerApi::new(
        &ctx,
        &common,
        std::time::Duration::from_secs(5),
    ));
    let logs: Arc<Mutex<Vec<String>>> = Arc::default();
    let out: Arc<Mutex<Vec<String>>> = Arc::default();
    let sleeps: Arc<Mutex<Vec<u64>>> = Arc::default();
    let ticks: Ticks = setup.ticks.unwrap_or_default();
    let sig_tx: SigTx = setup.sig_tx.unwrap_or_default();
    let exits = setup.exits.unwrap_or_default();
    let seen: Arc<Mutex<Vec<Seen>>> = Arc::default();
    let exec_hook = setup.exec;
    let exec: ExecFn = Arc::new(move |cmd, args, _| {
        let r = exec_hook.as_ref().map_or_else(ok_exec, |h| h(&cmd, &args));
        Box::pin(async move { r })
    });
    let now = Arc::new(AtomicI64::new(setup.now.unwrap_or(T0)));
    let (l, s, t) = (logs.clone(), sleeps.clone(), ticks.clone());
    let passing = setup.sleep_passes.then(|| now.clone());
    let rd = Arc::new(RunnerDeps {
        api,
        git,
        exec,
        spawn: Arc::new(|_| Err("no spawn in tests".to_string())),
        clock: Arc::new(move || now.load(Ordering::SeqCst)),
        sleep: Arc::new(move |ms| {
            s.lock().unwrap().push(ms);
            if let Some(now) = &passing {
                now.fetch_add(ms as i64, Ordering::SeqCst);
            }
            Box::pin(tokio::task::yield_now())
        }),
        every: Arc::new(move |ms| {
            let (tx, rx) = mpsc::unbounded_channel();
            t.lock().unwrap().push((ms, tx));
            rx
        }),
        log: Arc::new(move |line| l.lock().unwrap().push(line.to_string())),
        env,
        homedir: PathBuf::from(HOME),
        fs: Arc::new(FakeFs {
            registry: setup.registry.unwrap_or_else(|| Some(REGISTRY.to_string())),
            settings,
            exists: true,
        }),
        sandbox: None,
    });
    let custom = setup.run_task;
    let seen2 = seen.clone();
    let run_task: RunTaskFn = Arc::new(move |slot, task, ctx| {
        seen2.lock().unwrap().push(Seen {
            slot: slot.clone(),
            task: task.clone(),
            control: (ctx.control)(),
            aborted: *ctx.signal.borrow(),
            recover: ctx.recover,
            gh_token: ctx.gh_token.clone(),
            git_objects: ctx.git_objects.clone(),
        });
        match &custom {
            Some(f) => f(slot, task, ctx),
            None => Box::pin(async { Ok(result(WorkerOutcome::InReview)) }),
        }
    });
    let (o, sg, ex) = (out.clone(), sig_tx.clone(), exits.clone());
    let deps = LoopDeps {
        rd,
        run_task,
        out: Arc::new(move |t| o.lock().unwrap().push(t.to_string())),
        host: "box".into(),
        pid: 42,
        version: "0.1.0".into(),
        on_signal: Arc::new(move || {
            let (tx, rx) = mpsc::unbounded_channel();
            *sg.lock().unwrap() = Some(tx);
            rx
        }),
        exit: Arc::new(move |c| ex.lock().unwrap().push(c)),
        ctx,
    };
    F {
        deps,
        board,
        logs,
        out,
        sleeps,
        ticks,
        seen,
    }
}

fn result(outcome: WorkerOutcome) -> RunTaskResult {
    RunTaskResult {
        outcome,
        run_id: None,
        pr_url: None,
        error: None,
        exit_worker: false,
        sleep_until: None,
    }
}

fn opts(f: impl FnOnce(&mut WorkerFlags)) -> WorkerOptions {
    let mut flags = WorkerFlags {
        root: Some(ROOT.into()),
        ..Default::default()
    };
    f(&mut flags);
    parse_worker_options(&flags, &Value::Null, &HashMap::new(), Path::new(ROOT)).unwrap()
}

fn tasks_of(v: Vec<Value>) -> TasksFn {
    Box::new(move |_| (200, Value::Array(v.clone())))
}

impl F {
    fn log(&self) -> String {
        self.logs.lock().unwrap().join("\n")
    }
    fn sleeps(&self) -> Vec<u64> {
        self.sleeps.lock().unwrap().clone()
    }
    fn seen(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }
    fn stopped_reason(&self, agent: &str) -> Option<String> {
        self.board
            .calls("POST", &format!("/workers/{agent}/stopped"))
            .first()
            .map(|r| r.body["reason"].as_str().unwrap().to_string())
    }
    async fn run(&self, o: &WorkerOptions) -> i32 {
        run_worker(o, &self.deps).await.unwrap()
    }
}

fn control_is(c: &Option<AgentControl>, paused: bool, stop_requested: bool) -> bool {
    c.as_ref()
        .is_some_and(|c| c.paused == paused && c.stop_requested == stop_requested)
}

// ---- runWorker --once ----

#[tokio::test]
async fn once_registers_one_slot_skips_a_conflicting_claim_runs_the_next_and_exits_0() {
    let f = fake(Setup::default(), |b, _| {
        *b.tasks.lock().unwrap() = Some(tasks_of(vec![
            task("t1", json!({"priority": "p0"})),
            task("t2", json!({})),
        ]));
        *b.claim.lock().unwrap() = Some(Box::new(|agent, id| {
            if id == "t1" {
                (409, json!({"error": "Task is held by someone"}))
            } else {
                (200, detail(id, json!({"assignedAgentId": agent})))
            }
        }));
    })
    .await;
    assert_eq!(
        f.run(&opts(|o| {
            o.once = true;
            o.concurrency = Some("3".into());
        }))
        .await,
        0
    );
    let regs = f.board.calls("POST", "/workers/register");
    assert_eq!(regs.len(), 1);
    let b = &regs[0].body;
    for (k, v) in [
        ("project", json!("P1")),
        ("host", json!("box")),
        ("slot", json!(1)),
        ("pid", json!(42)),
        ("version", json!("0.1.0")),
        ("label", json!("ready-for-agent")),
        ("rootPath", json!(ROOT)),
        ("repoUrl", json!("git@github.com:o/r.git")),
        ("protocolVersion", json!(AWM_PROTOCOL_VERSION)),
    ] {
        assert_eq!(b[k], v, "{k}");
    }
    let claims: Vec<String> = f
        .board
        .calls("POST", "/claim")
        .iter()
        .map(|r| r.path.clone())
        .collect();
    assert_eq!(claims, ["/api/tasks/t1/claim", "/api/tasks/t2/claim"]);
    let seen = f.seen();
    assert_eq!(seen.len(), 1);
    let s = &seen[0];
    assert_eq!(
        (
            s.slot.slot,
            s.slot.agent_id.as_str(),
            s.slot.agent_name.as_str()
        ),
        (1, "A1", "worker-box-1")
    );
    assert_eq!(
        (
            s.slot.project_id.as_str(),
            s.slot.label_id.as_str(),
            &s.slot.agent_secret
        ),
        ("P1", "L1", &None)
    );
    assert_eq!(s.task.id, "t2");
    assert!(!s.aborted && !s.recover);
    assert!(control_is(&s.control, false, false));
    assert_eq!(f.stopped_reason("A1").as_deref(), Some("--once: in_review"));
    assert!(f.log().contains("--concurrency ignored"));
}

#[tokio::test]
async fn once_exits_1_when_the_outcome_is_not_in_review() {
    let run_task: RunTaskFn = Arc::new(|_, _, _| {
        Box::pin(async {
            Ok(RunTaskResult {
                error: Some("tests red".into()),
                ..result(WorkerOutcome::Failed)
            })
        })
    });
    let f = fake(
        Setup {
            run_task: Some(run_task),
            ..Default::default()
        },
        |b, _| {
            *b.tasks.lock().unwrap() = Some(tasks_of(vec![task("t1", json!({}))]));
        },
    )
    .await;
    assert_eq!(f.run(&opts(|o| o.once = true)).await, 1);
    assert!(f.log().contains("t1 -> failed (tests red)"));
}

#[tokio::test]
async fn once_releases_the_task_and_exits_1_when_run_task_errors() {
    let run_task: RunTaskFn = Arc::new(|_, _, _| {
        Box::pin(async { Err("POST /api/workers/A1/runs: 409 open run exists".to_string()) })
    });
    let f = fake(
        Setup {
            run_task: Some(run_task),
            ..Default::default()
        },
        |b, _| {
            *b.tasks.lock().unwrap() = Some(tasks_of(vec![task("t1", json!({}))]));
        },
    )
    .await;
    assert_eq!(f.run(&opts(|o| o.once = true)).await, 1);
    let rel = f.board.calls("POST", "/tasks/t1/release");
    assert_eq!(rel.len(), 1);
    assert_eq!(rel[0].agent.as_deref(), Some("A1"));
    assert!(
        rel[0].body["note"]
            .as_str()
            .unwrap()
            .contains("the run failed before it finished: POST /api/workers/A1/runs")
    );
    assert_eq!(f.stopped_reason("A1").as_deref(), Some("--once: failed"));
}

#[tokio::test]
async fn once_polls_until_a_task_appears_tolerating_a_204_heartbeat_and_a_failed_poll() {
    let f = fake(Setup::default(), |b, _| {
        *b.controls.lock().unwrap() = VecDeque::from([None]);
        *b.tasks.lock().unwrap() = Some(Box::new(|n| match n {
            0 => (503, json!({"error": "AWM server not reachable"})),
            1 => (200, json!([])),
            _ => (200, json!([task("late", json!({}))])),
        }));
    })
    .await;
    assert_eq!(
        f.run(&opts(|o| {
            o.once = true;
            o.poll = Some("7".into());
        }))
        .await,
        0
    );
    assert_eq!(f.sleeps(), [7000, 7000]);
    assert!(f.log().contains("poll failed: AWM server not reachable"));
}

// ---- runWorker control ----

#[tokio::test]
async fn idles_while_paused_then_resumes() {
    let f = fake(Setup::default(), |b, _| {
        *b.controls.lock().unwrap() = VecDeque::from([paused(), paused(), normal()]);
        *b.tasks.lock().unwrap() = Some(tasks_of(vec![task("t1", json!({}))]));
    })
    .await;
    assert_eq!(f.run(&opts(|o| o.once = true)).await, 0);
    assert_eq!(*f.board.list_calls.lock().unwrap(), 1);
    assert_eq!(f.sleeps().len(), 2);
    let log = f.log();
    assert_eq!(log.matches("paused by Karol: lunch").count(), 1);
    assert!(log.contains("resumed"));
}

#[tokio::test]
async fn a_stop_request_releases_what_the_slot_holds_acknowledges_and_exits() {
    let f = fake(Setup::default(), |b, _| {
        *b.controls.lock().unwrap() = VecDeque::from([stop()]);
        *b.tasks.lock().unwrap() = Some(tasks_of(vec![
            task(
                "held",
                json!({"assignedAgentId": "A1", "status": "in_progress"}),
            ),
            task("free", json!({})),
        ]));
    })
    .await;
    assert_eq!(f.run(&opts(|_| {})).await, 0);
    assert!(f.seen().is_empty());
    let rel = f.board.calls("POST", "/release");
    assert_eq!(rel.len(), 1);
    assert_eq!(rel[0].path, "/api/tasks/held/release");
    assert_eq!(rel[0].body["note"], "stopped from the board: enough");
    assert_eq!(
        f.board.calls("POST", "/stop-ack")[0].body["releasedTaskIds"],
        json!(["held"])
    );
    assert_eq!(
        f.stopped_reason("A1").as_deref(),
        Some("stop requested: enough")
    );
}

#[tokio::test]
async fn heartbeats_every_60s_per_slot_and_drops_the_timers_on_exit() {
    // Two slots: each sees NORMAL / STOP in turn from the shared queue; the second ends on the repeated STOP.
    let f = fake(Setup::default(), |b, _| {
        *b.controls.lock().unwrap() = VecDeque::from([normal(), stop()]);
    })
    .await;
    assert_eq!(f.run(&opts(|o| o.concurrency = Some("2".into()))).await, 0);
    assert_eq!(f.board.calls("POST", "/workers/register").len(), 2);
    let ticks = f.ticks.lock().unwrap();
    assert_eq!(
        ticks.iter().map(|t| t.0).collect::<Vec<_>>(),
        [HEARTBEAT_MS, HEARTBEAT_MS]
    );
    assert!(ticks.iter().all(|t| t.1.is_closed()));
    let mut stopped: Vec<String> = f
        .board
        .calls("POST", "/stopped")
        .iter()
        .map(|r| r.path.clone())
        .collect();
    stopped.sort();
    assert_eq!(
        stopped,
        ["/api/workers/A1/stopped", "/api/workers/A2/stopped"]
    );
}

#[tokio::test]
async fn a_timer_tick_heartbeats_its_slot() {
    let ticks: Ticks = Arc::default();
    let t = ticks.clone();
    let run_task: RunTaskFn = Arc::new(move |_, _, _| {
        let tx = t.lock().unwrap()[0].1.clone();
        Box::pin(async move {
            let (ack, done) = oneshot::channel();
            tx.send(Some(ack)).unwrap();
            let _ = done.await; // dropped once the tick was handled
            Ok(result(WorkerOutcome::InReview))
        })
    });
    let f = fake(
        Setup {
            run_task: Some(run_task),
            ticks: Some(ticks),
            ..Default::default()
        },
        |b, _| *b.tasks.lock().unwrap() = Some(tasks_of(vec![task("t1", json!({}))])),
    )
    .await;
    assert_eq!(f.run(&opts(|o| o.once = true)).await, 0);
    // One beat at the top of the slot loop, one from the tick.
    assert_eq!(f.board.calls("POST", "/A1/heartbeat").len(), 2);
}

#[tokio::test]
async fn sigterm_aborts_the_signal_handed_to_run_task_and_a_second_signal_exits_at_once() {
    let sig_tx: SigTx = Arc::default();
    let exits: Arc<Mutex<Vec<i32>>> = Arc::default();
    let (st, ex) = (sig_tx.clone(), exits.clone());
    let run_task: RunTaskFn = Arc::new(move |_, _, mut ctx| {
        let (st, ex) = (st.clone(), ex.clone());
        Box::pin(async move {
            let tx = st.lock().unwrap().clone().unwrap();
            tx.send("SIGTERM".into()).unwrap();
            ctx.signal.wait_for(|a| *a).await.unwrap();
            tx.send("SIGTERM".into()).unwrap();
            while ex.lock().unwrap().is_empty() {
                tokio::task::yield_now().await;
            }
            Ok(result(WorkerOutcome::Interrupted))
        })
    });
    let f = fake(
        Setup {
            run_task: Some(run_task),
            sig_tx: Some(sig_tx),
            exits: Some(exits.clone()),
            ..Default::default()
        },
        |b, _| *b.tasks.lock().unwrap() = Some(tasks_of(vec![task("t1", json!({}))])),
    )
    .await;
    assert_eq!(f.run(&opts(|_| {})).await, 0);
    assert_eq!(*exits.lock().unwrap(), [130]);
    assert_eq!(f.stopped_reason("A1").as_deref(), Some("SIGTERM received"));
    assert_eq!(*f.board.list_calls.lock().unwrap(), 1);
    assert!(f.log().contains("SIGTERM again: exiting now"));
}

#[tokio::test]
async fn honours_sleep_until_and_exit_worker_from_the_runner() {
    let results = Arc::new(Mutex::new(VecDeque::from([
        RunTaskResult {
            sleep_until: Some(T0 + 70_000),
            ..result(WorkerOutcome::UsageLimit)
        },
        RunTaskResult {
            exit_worker: true,
            ..result(WorkerOutcome::Stopped)
        },
    ])));
    let run_task: RunTaskFn = Arc::new(move |_, _, _| {
        let r = results.lock().unwrap().pop_front().unwrap();
        Box::pin(async move { Ok(r) })
    });
    let f = fake(
        Setup {
            run_task: Some(run_task),
            sleep_passes: true,
            ..Default::default()
        },
        |b, _| {
            *b.tasks.lock().unwrap() = Some(tasks_of(vec![task("t1", json!({}))]));
        },
    )
    .await;
    assert_eq!(f.run(&opts(|_| {})).await, 0);
    assert_eq!(f.sleeps(), [30_000, 30_000, 10_000]);
    assert_eq!(f.log().matches("sleeping until").count(), 1);
    assert_eq!(
        f.stopped_reason("A1").as_deref(),
        Some("worker-box-1 asked the worker to exit (stopped)")
    );
}

/// The first run hits a usage limit that never resets here.
fn limited() -> RunTaskFn {
    Arc::new(|_, _, _| {
        Box::pin(async {
            Ok(RunTaskResult {
                sleep_until: Some(T0 + 60 * 60_000),
                ..result(WorkerOutcome::UsageLimit)
            })
        })
    })
}

#[tokio::test]
async fn a_stop_request_ends_the_usage_limit_sleep_within_one_poll() {
    let f = fake(
        Setup {
            run_task: Some(limited()),
            ..Default::default()
        },
        |b, _| {
            *b.controls.lock().unwrap() = VecDeque::from([normal(), normal(), paused(), stop()]);
            *b.tasks.lock().unwrap() = Some(tasks_of(vec![task("t1", json!({}))]));
        },
    )
    .await;
    assert_eq!(f.run(&opts(|_| {})).await, 0);
    assert_eq!(f.sleeps(), [30_000, 30_000]);
    assert!(f.log().contains("paused by Karol"));
    assert_eq!(f.board.calls("POST", "/stop-ack").len(), 1);
}

#[tokio::test]
async fn a_usage_limit_holds_every_slot_back() {
    let f = fake(
        Setup {
            run_task: Some(limited()),
            ..Default::default()
        },
        |b, _| {
            // Only one slot finds a task and runs into the limit.
            *b.tasks.lock().unwrap() = Some(Box::new(|n| match n {
                0 => (200, json!([task("t1", json!({}))])),
                _ => (200, json!([])),
            }));
            let mut c: VecDeque<_> = (0..12).map(|_| normal()).collect();
            c.push_back(stop());
            *b.controls.lock().unwrap() = c;
        },
    )
    .await;
    assert_eq!(f.run(&opts(|o| o.concurrency = Some("2".into()))).await, 0);
    assert_eq!(f.seen().len(), 1);
    for slot in ["worker-box-1", "worker-box-2"] {
        assert!(
            f.log().contains(&format!("{slot}: usage limit, sleeping")),
            "{}",
            f.log()
        );
    }
}

#[tokio::test]
async fn a_task_with_an_open_question_is_skipped_and_logged_once() {
    let f = fake(Setup::default(), |b, _| {
        *b.tasks.lock().unwrap() = Some(Box::new(|n| {
            let open = i64::from(n < 2);
            (200, json!([task("t1", json!({"openQuestions": open}))]))
        }));
    })
    .await;
    assert_eq!(f.run(&opts(|o| o.once = true)).await, 0);
    assert_eq!(f.sleeps().len(), 2);
    assert_eq!(f.log().matches("skipped, open question: t1").count(), 1);
}

// ---- --dry-run ----

#[tokio::test]
async fn dry_run_prints_the_candidates_of_this_host_and_writes_nothing() {
    let worker = |host: &str, id: &str| {
        json!({"agent": {"id": id, "name": id, "projectId": "P1", "registeredAt": "x", "lastSeenAt": "x"},
            "projectId": "P1", "host": host, "slot": 1, "version": "1", "config": {},
            "startedAt": "2026-01-01T00:00:00.000Z", "recentRuns": []})
    };
    let f = fake(
        Setup {
            project: Some(project(json!({"reviewRequired": false}))),
            ..Default::default()
        },
        |b, _| {
            *b.workers.lock().unwrap() = vec![worker("box", "A1"), worker("other", "B1")];
            *b.tasks.lock().unwrap() = Some(tasks_of(vec![
                task("free", json!({"key": "AWM-1", "priority": "p1"})),
                task(
                    "mine",
                    json!({"key": "AWM-2", "assignedAgentId": "A1", "status": "in_progress"}),
                ),
                task(
                    "theirs",
                    json!({"assignedAgentId": "B1", "status": "in_progress"}),
                ),
            ]));
        },
    )
    .await;
    assert_eq!(
        f.run(&opts(|o| {
            o.dry_run = true;
            o.set_review_gate = true;
        }))
        .await,
        0
    );
    let text = f.out.lock().unwrap().join("");
    assert!(
        text.contains("project proj, label ready-for-agent: 2 candidates"),
        "{text}"
    );
    assert!(text.find("AWM-2").unwrap() < text.find("AWM-1").unwrap());
    assert!(Regex::new(r"AWM-2 .*mine").unwrap().is_match(&text));
    assert!(!text.contains("theirs"));
    assert!(f.board.calls("POST", "/workers/register").is_empty());
    assert!(f.board.calls("POST", "/claim").is_empty());
    assert!(f.board.reqs().iter().all(|r| r.method != "PATCH"));
}

// ---- preflight (through the loop's wiring) ----

async fn pre(f: &F, o: &WorkerOptions) -> Result<PreflightResult, CliError> {
    let rd = &f.deps.rd;
    preflight(
        o,
        &PreflightDeps {
            api: &rd.api,
            git: &rd.git,
            exec: &rd.exec,
            fs: &*rd.fs,
            ctx: &f.deps.ctx,
            log: &*rd.log,
        },
    )
    .await
}

async fn failure(f: &F, o: &WorkerOptions) -> String {
    let e = pre(f, o).await.err().expect("preflight should fail");
    assert_eq!(e.exit_code, 2);
    e.message
}

#[tokio::test]
async fn preflight_passes_and_returns_the_project_and_label() {
    let f = fake(Setup::default(), |_, _| {}).await;
    let res = pre(&f, &opts(|_| {})).await.unwrap();
    assert_eq!(res.project.project.id, "P1");
    assert_eq!(res.label.id, "L1");
    assert!(!res.review_gate_set);
}

#[tokio::test]
async fn preflight_refuses_a_server_without_the_workers_routes() {
    let f = fake(Setup::default(), |b, _| {
        *b.workers_404.lock().unwrap() = true
    })
    .await;
    assert!(
        failure(&f, &opts(|_| {}))
            .await
            .contains("no /api/workers route")
    );
}

#[tokio::test]
async fn preflight_refuses_an_unknown_project_and_a_missing_label() {
    let f = fake(Setup::default(), |_, _| {}).await;
    let m = failure(&f, &opts(|o| o.project = Some("nope".into()))).await;
    assert!(
        m.contains("Unknown AWM project \"nope\". Known: proj"),
        "{m}"
    );
    let f = fake(Setup::default(), |b, _| {
        *b.labels.lock().unwrap() = Some(vec![])
    })
    .await;
    let m = failure(&f, &opts(|_| {})).await;
    assert!(
        m.contains("Label \"ready-for-agent\" does not exist in project proj"),
        "{m}"
    );
}

#[tokio::test]
async fn preflight_passes_without_the_review_gate_and_sets_it_only_on_request() {
    let off = || Setup {
        project: Some(project(json!({"reviewRequired": false}))),
        ..Default::default()
    };
    let f = fake(off(), |_, _| {}).await;
    assert!(!pre(&f, &opts(|_| {})).await.unwrap().review_gate_set);
    assert!(f.board.reqs().iter().all(|r| r.method != "PATCH"));
    let f = fake(off(), |_, _| {}).await;
    assert!(
        pre(&f, &opts(|o| o.set_review_gate = true))
            .await
            .unwrap()
            .review_gate_set
    );
    assert_eq!(f.board.calls("PATCH", "/projects/P1").len(), 1);
}

#[tokio::test]
async fn stops_on_a_server_that_needs_the_project_gate_for_in_review() {
    let f = fake(
        Setup {
            project: Some(project(json!({"reviewRequired": false}))),
            ..Default::default()
        },
        |b, _| {
            *b.register.lock().unwrap() = Some(Box::new(|slot| {
                registration(slot, json!({"reviewRequired": false}))
            }));
        },
    )
    .await;
    let e = run_worker(&opts(|_| {}), &f.deps).await.unwrap_err();
    assert_eq!(e.exit_code, 2);
    assert!(e.message.contains("too old"), "{}", e.message);
    assert_eq!(f.board.calls("POST", "/stopped").len(), 1);
    assert!(f.board.calls("POST", "/claim").is_empty());
}

#[tokio::test]
async fn preflight_collects_the_local_problems_into_one_message() {
    let exec: ExecHook = Box::new(|cmd, _| {
        if cmd == "claude" {
            ExecResult {
                code: None,
                stderr: "spawn claude ENOENT".into(),
                ..Default::default()
            }
        } else {
            ExecResult {
                code: Some(1),
                stderr: "You are not logged into any GitHub hosts.".into(),
                ..Default::default()
            }
        }
    });
    let f = fake(
        Setup {
            exec: Some(exec),
            registry: Some(None),
            ..Default::default()
        },
        |_, g| {
            g.0.lock().unwrap().remote_has_branch = Some(false);
        },
    )
    .await;
    let m = failure(&f, &opts(|_| {})).await;
    assert!(m.contains("origin has no branch \"main\""), "{m}");
    assert!(
        m.contains("\"claude --version\" failed: spawn claude ENOENT"),
        "{m}"
    );
    assert!(m.contains("awm@awm) is not installed"), "{m}");
    assert!(
        m.contains("\"gh auth status\" failed: You are not logged into any GitHub hosts"),
        "{m}"
    );
}

#[tokio::test]
async fn preflight_skips_gh_with_pr_none_and_uses_plugin_dir_instead_of_the_registry() {
    let execs: Arc<Mutex<Vec<String>>> = Arc::default();
    let e = execs.clone();
    let exec: ExecHook = Box::new(move |cmd, _| {
        e.lock().unwrap().push(cmd.to_string());
        ok_exec()
    });
    let f = fake(
        Setup {
            exec: Some(exec),
            registry: Some(None),
            ..Default::default()
        },
        |_, _| {},
    )
    .await;
    pre(
        &f,
        &opts(|o| {
            o.pr = Some("none".into());
            o.plugin_dir = Some("/plugins/awm".into());
        }),
    )
    .await
    .unwrap();
    assert_eq!(*execs.lock().unwrap(), ["claude"]);
}

/// Claude Code's settings beat the board address the worker gives the session, so they must name the same board.
#[tokio::test]
async fn preflight_refuses_claude_settings_that_name_another_board() {
    const USER: &str = ".claude/settings.json";
    const OTHER: &str = r#"{"env": {"AWM_MCP_URL": "http://other.test:4000/mcp"}}"#;
    const SAME: &str = r#"{"env": {"AWM_MCP_URL": "http://localhost:BOARD/mcp/"}}"#;
    let project: &str = Box::leak(format!("{ROOT}/.claude/settings.json").into_boxed_str());
    let with = |settings| Setup {
        settings,
        env: vec![("ANTHROPIC_API_KEY", "k"), ("GH_TOKEN", "t")],
        ..Default::default()
    };

    let hooks = r#"{"env": {"AWM_URL": "http://other.test:4000"}}"#;
    for settings in [
        vec![(USER, OTHER)],
        vec![(USER, hooks)],
        vec![(USER, SAME), (project, OTHER)],
    ] {
        let f = fake(with(settings.clone()), |_, _| {}).await;
        let m = failure(&f, &opts(|_| {})).await;
        assert!(m.contains("http://other.test:4000"), "{settings:?}: {m}");
        assert!(m.contains(f.deps.rd.api.base_url()), "{settings:?}: {m}");
        assert!(m.contains(".claude/settings.json"), "{settings:?}: {m}");
    }
    // The project's settings beat the user's.
    for settings in [
        vec![(USER, SAME)],
        vec![(USER, "{}")],
        vec![(USER, OTHER), (project, SAME)],
    ] {
        let f = fake(with(settings.clone()), |_, _| {}).await;
        assert!(pre(&f, &opts(|_| {})).await.is_ok(), "{settings:?}");
    }
    // The container does not see the user's settings.
    let f = fake(with(vec![(USER, OTHER)]), |_, _| {}).await;
    assert!(
        pre(&f, &opts(|o| o.sandbox = Some("docker".into())))
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn preflight_reports_a_root_that_is_not_a_git_repo() {
    let f = fake(Setup::default(), |_, g| {
        g.0.lock().unwrap().is_repo = Some(false)
    })
    .await;
    assert!(
        failure(&f, &opts(|_| {}))
            .await
            .contains("is not a git repository")
    );
}

mod docker {
    use super::*;

    fn dock(exec: ExecHook, env: &[(&'static str, &'static str)]) -> Setup {
        Setup {
            exec: Some(exec),
            env: env.to_vec(),
            ..Default::default()
        }
    }
    fn out(stdout: &str) -> ExecResult {
        ExecResult {
            code: Some(0),
            stdout: stdout.into(),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn passes_skips_claude_version_and_gh_auth_status_resolves_the_token_via_gh_auth_token() {
        let calls: Arc<Mutex<Vec<Vec<String>>>> = Arc::default();
        let c = calls.clone();
        let exec: ExecHook = Box::new(move |cmd, args| {
            c.lock()
                .unwrap()
                .push([vec![cmd.to_string()], args.to_vec()].concat());
            out("tok")
        });
        let f = fake(dock(exec, &[("ANTHROPIC_API_KEY", "k")]), |_, _| {}).await;
        let res = pre(&f, &opts(|o| o.sandbox = Some("docker".into())))
            .await
            .unwrap();
        assert_eq!(res.gh_token.as_deref(), Some("tok"));
        let want: Vec<Vec<String>> = [
            vec!["docker", "version"],
            vec!["docker", "image", "inspect", "awm-worker:local"],
            vec!["gh", "auth", "token"],
        ]
        .iter()
        .map(|v| v.iter().map(|s| s.to_string()).collect())
        .collect();
        assert_eq!(*calls.lock().unwrap(), want);
    }

    #[tokio::test]
    async fn takes_gh_token_from_the_environment_without_calling_gh() {
        let calls: Arc<Mutex<Vec<String>>> = Arc::default();
        let c = calls.clone();
        let exec: ExecHook = Box::new(move |cmd, _| {
            c.lock().unwrap().push(cmd.to_string());
            ok_exec()
        });
        let f = fake(
            dock(
                exec,
                &[("CLAUDE_CODE_OAUTH_TOKEN", "o"), ("GH_TOKEN", "env-gh")],
            ),
            |_, _| {},
        )
        .await;
        let res = pre(&f, &opts(|o| o.sandbox = Some("docker".into())))
            .await
            .unwrap();
        assert_eq!(res.gh_token.as_deref(), Some("env-gh"));
        assert!(!calls.lock().unwrap().contains(&"gh".to_string()));
    }

    #[tokio::test]
    async fn collects_docker_image_claude_credential_and_github_token_problems() {
        let exec: ExecHook = Box::new(|cmd, _| ExecResult {
            code: Some(1),
            stderr: if cmd == "docker" {
                "Cannot connect to the Docker daemon".into()
            } else {
                "nope".into()
            },
            ..Default::default()
        });
        let f = fake(dock(exec, &[]), |_, _| {}).await;
        let m = failure(&f, &opts(|o| o.sandbox = Some("docker".into()))).await;
        assert!(
            m.contains("\"docker version\" failed: Cannot connect to the Docker daemon"),
            "{m}"
        );
        assert!(
            Regex::new(r"needs a Claude credential.*claude setup-token")
                .unwrap()
                .is_match(&m),
            "{m}"
        );
        assert!(m.contains("needs a GitHub token for --pr github"), "{m}");
        assert!(!m.contains("claude --version"));
    }

    #[tokio::test]
    async fn names_the_build_command_when_the_image_is_missing() {
        let exec: ExecHook = Box::new(|cmd, args| {
            if cmd == "docker" && args[0] == "image" {
                ExecResult {
                    code: Some(1),
                    ..Default::default()
                }
            } else {
                out("tok")
            }
        });
        let f = fake(dock(exec, &[("ANTHROPIC_API_KEY", "k")]), |_, _| {}).await;
        let m = failure(&f, &opts(|o| o.sandbox = Some("docker".into()))).await;
        assert!(m.contains("image awm-worker:local not found"), "{m}");
        assert!(
            m.contains("docker build -f deploy/Dockerfile.worker -t awm-worker:local deploy"),
            "{m}"
        );
    }

    #[tokio::test]
    async fn accepts_a_linked_worktree_as_root_and_fails_early_without_an_object_database() {
        let f = fake(
            dock(Box::new(|_, _| out("tok")), &[("ANTHROPIC_API_KEY", "k")]),
            |_, g| {
                g.0.lock().unwrap().objects =
                    Some(Some(PathBuf::from("/main/checkout/.git/objects")));
            },
        )
        .await;
        let res = pre(&f, &opts(|o| o.sandbox = Some("docker".into())))
            .await
            .unwrap();
        assert_eq!(
            res.git_objects,
            Some(PathBuf::from("/main/checkout/.git/objects"))
        );
        let f = fake(
            dock(Box::new(|_, _| out("tok")), &[("ANTHROPIC_API_KEY", "k")]),
            |_, g| {
                g.0.lock().unwrap().objects = Some(None);
            },
        )
        .await;
        let m = failure(&f, &opts(|o| o.sandbox = Some("docker".into()))).await;
        assert!(
            m.contains("is not a git repository with an object database"),
            "{m}"
        );
    }

    #[tokio::test]
    async fn needs_no_github_token_with_pr_none_and_checks_the_image_and_docker_bin_flags() {
        let calls: Arc<Mutex<Vec<Vec<String>>>> = Arc::default();
        let c = calls.clone();
        let exec: ExecHook = Box::new(move |cmd, args| {
            c.lock()
                .unwrap()
                .push([vec![cmd.to_string()], args.to_vec()].concat());
            if cmd == "gh" {
                ExecResult {
                    code: Some(1),
                    ..Default::default()
                }
            } else {
                ok_exec()
            }
        });
        let f = fake(dock(exec, &[("ANTHROPIC_API_KEY", "k")]), |_, _| {}).await;
        let res = pre(
            &f,
            &opts(|o| {
                o.sandbox = Some("docker".into());
                o.pr = Some("none".into());
                o.sandbox_image = Some("my/img".into());
                o.docker_bin = Some("podman".into());
            }),
        )
        .await
        .unwrap();
        assert_eq!(res.gh_token, None);
        let calls = calls.lock().unwrap();
        assert_eq!(calls[0], ["podman", "version"]);
        assert_eq!(calls[1], ["podman", "image", "inspect", "my/img"]);
    }

    #[tokio::test]
    async fn run_worker_hands_the_token_and_object_database_to_the_runner_context() {
        let f = fake(
            dock(
                Box::new(|_, _| out("ghp_from_gh")),
                &[("ANTHROPIC_API_KEY", "k")],
            ),
            |b, _| {
                *b.tasks.lock().unwrap() = Some(tasks_of(vec![task("t1", json!({}))]));
            },
        )
        .await;
        assert_eq!(
            f.run(&opts(|o| {
                o.once = true;
                o.sandbox = Some("docker".into());
            }))
            .await,
            0
        );
        let s = &f.seen()[0];
        assert_eq!(s.gh_token.as_deref(), Some("ghp_from_gh"));
        assert_eq!(s.git_objects, Some(PathBuf::from("/repo/.git/objects")));
    }
}

// ---- cleanup ----

fn wt(id: &str) -> WorktreeInfo {
    WorktreeInfo {
        path: worktree_path(Path::new(ROOT), id)
            .to_string_lossy()
            .into_owned(),
        branch: Some(format!("awm/{id}")),
    }
}

fn task_states(states: &[(&'static str, Value)]) -> GetTaskFn {
    let states: Vec<(String, Value)> = states
        .iter()
        .map(|(k, v)| (k.to_string(), v.clone()))
        .collect();
    Box::new(move |id| match states.iter().find(|(k, _)| k == id) {
        Some((_, v)) => (200, detail(id, v.clone())),
        None => (404, json!({"error": "Task not found"})),
    })
}

#[tokio::test]
async fn cleanup_removes_worktrees_not_held_by_a_slot_of_this_host_keeps_held_and_blocked_ones() {
    let f = fake(Setup::default(), |b, g| {
        *b.get_task.lock().unwrap() = Some(task_states(&[
            (
                "held",
                json!({"status": "in_progress", "assignedAgentId": "A1"}),
            ),
            ("blocked", json!({"status": "blocked"})),
            ("done", json!({"status": "done", "assignedAgentId": "A1x"})),
            (
                "other",
                json!({"status": "in_progress", "assignedAgentId": "B1"}),
            ),
        ]));
        g.0.lock().unwrap().worktrees = vec![
            WorktreeInfo {
                path: ROOT.into(),
                branch: Some("main".into()),
            },
            wt("held"),
            wt("blocked"),
            wt("done"),
            wt("other"),
            wt("gone"),
        ];
    })
    .await;
    cleanup_worktrees(&opts(|_| {}), &f.deps, &HashSet::from(["A1".to_string()])).await;
    assert_eq!(
        f.deps.rd.git.0.lock().unwrap().removed_wt,
        ["awm-worker-done", "awm-worker-other", "awm-worker-gone"]
    );
}

#[tokio::test]
async fn cleanup_docker_also_removes_unregistered_clone_dirs_by_the_same_rules() {
    let f = fake(Setup::default(), |b, g| {
        *b.get_task.lock().unwrap() = Some(task_states(&[
            (
                "held",
                json!({"status": "in_progress", "assignedAgentId": "A1"}),
            ),
            ("blocked", json!({"status": "blocked"})),
            ("done", json!({"status": "done", "assignedAgentId": "A1x"})),
            ("reg", json!({"status": "done"})),
        ]));
        let mut c = g.0.lock().unwrap();
        c.worktrees = vec![
            WorktreeInfo {
                path: ROOT.into(),
                branch: Some("main".into()),
            },
            wt("reg"),
        ];
        c.worker_dirs = ["held", "blocked", "done", "gone", "reg"]
            .iter()
            .map(|id| worktree_path(Path::new(ROOT), id))
            .collect();
    })
    .await;
    cleanup_worktrees(
        &opts(|o| o.sandbox = Some("docker".into())),
        &f.deps,
        &HashSet::from(["A1".to_string()]),
    )
    .await;
    let g = f.deps.rd.git.0.lock().unwrap();
    assert_eq!(g.removed_clones, ["awm-worker-done", "awm-worker-gone"]);
    assert_eq!(g.removed_wt, ["awm-worker-reg"]);
}

#[tokio::test]
async fn cleanup_does_not_scan_directories_in_none_mode() {
    let f = fake(Setup::default(), |_, g| {
        g.0.lock().unwrap().worker_dirs = vec![worktree_path(Path::new(ROOT), "x")];
    })
    .await;
    cleanup_worktrees(&opts(|_| {}), &f.deps, &HashSet::new()).await;
    assert_eq!(f.deps.rd.git.0.lock().unwrap().list_dirs_calls, 0);
}

#[test]
fn short_hostname_keeps_the_part_before_the_first_dot() {
    assert_eq!(short_hostname("box.local"), "box");
    assert_eq!(short_hostname("box"), "box");
    assert_eq!(short_hostname(""), "host");
    assert_eq!(short_hostname(".x"), ".x");
}

// ---- slot credentials ----

#[tokio::test]
async fn slot_credentials_keep_an_issued_secret_ask_for_a_new_one_when_withheld_and_hand_it_to_the_slot()
 {
    for credential in ["issued", "withheld", "withheld-denied"] {
        let f = fake(Setup::default(), |b, _| {
            *b.tasks.lock().unwrap() = Some(tasks_of(vec![task("t1", json!({}))]));
            *b.register.lock().unwrap() = Some(Box::new(move |slot| {
                registration(
                    slot,
                    if credential == "issued" {
                        json!({"credential": "issued", "agentSecret": "S1", "agentCredential": "A1.S1"})
                    } else {
                        json!({"credential": "withheld"})
                    },
                )
            }));
            *b.rotate.lock().unwrap() = Some(if credential == "withheld-denied" {
                (403, json!({"error": "Forbidden: only an admin can issue an agent secret"}))
            } else {
                (200, json!({"agentId": "A1", "agentSecret": "S2", "agentCredential": "A1.S2"}))
            });
        })
        .await;
        assert_eq!(f.run(&opts(|o| o.once = true)).await, 0, "{credential}");
        let slot = f.seen()[0].slot.clone();
        let rotated = f.board.calls("POST", "/secret").len();
        match credential {
            "issued" => {
                assert_eq!(slot.agent_secret.as_deref(), Some("S1"));
                assert_eq!(rotated, 0);
            }
            "withheld" => {
                assert_eq!(slot.agent_secret.as_deref(), Some("S2"));
                assert_eq!(rotated, 1);
            }
            _ => {
                assert_eq!(slot.agent_secret, None);
                assert!(f.log().contains(
                    "worker-box-1: the board withheld the agent secret and issuing a new one failed: Forbidden"
                ));
            }
        }
    }
}

#[tokio::test]
async fn a_registration_failure_reports_stopped_for_the_slots_already_registered() {
    let f = fake(Setup::default(), |b, _| {
        *b.register.lock().unwrap() = None;
    })
    .await;
    // Slot 2's registration is refused by an extra handler layered over the board's answers.
    let url = serve(
        f.board.clone(),
        Some(Box::new(|r| {
            (r.path == "/api/workers/register" && r.body["slot"] == 2)
                .then(|| (409, json!({"error": "slot taken"}).to_string()))
        })),
    )
    .await;
    let mut f = f;
    f.deps.rd = Arc::new(RunnerDeps {
        api: Arc::new(WorkerApi::new(
            &f.deps.ctx,
            &CommonOptions {
                url: Some(url),
                ..Default::default()
            },
            std::time::Duration::from_secs(5),
        )),
        git: FakeGit::default(),
        exec: f.deps.rd.exec.clone(),
        spawn: f.deps.rd.spawn.clone(),
        clock: f.deps.rd.clock.clone(),
        sleep: f.deps.rd.sleep.clone(),
        every: f.deps.rd.every.clone(),
        log: f.deps.rd.log.clone(),
        env: HashMap::new(),
        homedir: PathBuf::from(HOME),
        fs: Arc::new(FakeFs {
            settings: vec![],
            registry: Some(REGISTRY.into()),
            exists: true,
        }),
        sandbox: None,
    });
    let err = run_worker(&opts(|o| o.concurrency = Some("2".into())), &f.deps)
        .await
        .unwrap_err();
    assert_eq!(err.message, "slot taken");
    assert_eq!(
        f.stopped_reason("A1").as_deref(),
        Some("registration failed: slot taken")
    );
}

#[test]
fn the_default_deps_name_the_host_and_wire_the_sandbox_options() {
    let ctx = CliContext::from_process();
    let o = opts(|o| {
        o.sandbox = Some("docker".into());
        o.sandbox_image = Some("img:1".into());
    });
    let deps = default_worker_deps(&ctx, &CommonOptions::default(), &o);
    assert!(!deps.host.is_empty() && !deps.host.contains('.'));
    assert_eq!(deps.pid, i64::from(std::process::id()));
    assert!(deps.rd.sandbox.is_some());
}

use regex::Regex;
use tokio::sync::oneshot;
