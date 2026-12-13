//! Typed REST client of `awm worker` (`worker/api.ts`) over the CLI [`Api`]. Every call names its agent explicitly
//! (the slot agent, or none = a human), so `AWM_AGENT_ID` in the environment never leaks into a request.

use crate::client::{
    Api, ApiRequest, CliContext, CliError, CommonOptions, DEFAULT_TIMEOUT, Method, resolve_token,
};
use awm_shared::model_a::{AgentControl, LabelWithCount, Project, TaskWithCounts};
use awm_shared::model_b::{
    ClaimTaskResult, ProjectWithCounts, RotateAgentSecretResult, TaskDetail,
};
use awm_shared::model_c::{
    RegisterWorkerInput, RegisterWorkerResult, StartWorkerRunInput, UpdateWorkerRunInput, Worker,
    WorkerRun,
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Mutex;

type R<T> = Result<T, CliError>;

/// `GET /api/health`. The preflight only needs the call to succeed; the fields mirror the answer.
#[allow(dead_code)]
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    pub status: String,
    pub name: String,
    pub server_version: Option<String>,
    pub protocol_version: Option<i64>,
}

pub struct WorkerApi {
    api: Api,
    /// The API token the worker uses (passed on to the Claude session as `AWM_TOKEN`).
    pub token: Option<String>,
    secrets: Mutex<HashMap<String, String>>,
}

/// HTTP status of a failed call, else `None` (network error, bug).
pub fn http_status(err: &CliError) -> Option<u16> {
    err.status
}

fn enc(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        // `encodeURIComponent` keeps A-Z a-z 0-9 - _ . ! ~ * ' ( )
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn body<T: serde::Serialize>(v: &T) -> Value {
    serde_json::to_value(v).unwrap_or(Value::Null)
}

impl WorkerApi {
    pub fn new(ctx: &CliContext, opts: &CommonOptions, timeout: std::time::Duration) -> Self {
        // No bound agent: `agent: Some("")` blanks AWM_AGENT_ID (like Node's `agent: undefined`).
        let opts = CommonOptions {
            agent: Some(String::new()),
            ..opts.clone()
        };
        Self {
            token: resolve_token(&opts, ctx),
            api: Api::new(ctx, &opts, timeout),
            secrets: Mutex::default(),
        }
    }

    /// The worker's client for this process (`--url` / `--token` / env, as every REST command).
    pub fn create(ctx: &CliContext, opts: &CommonOptions) -> Self {
        Self::new(ctx, opts, DEFAULT_TIMEOUT * 3)
    }

    pub fn base_url(&self) -> &str {
        &self.api.base_url
    }

    /// Remembers the secret of a slot agent: every later call naming it sends `x-awm-agent-secret`. Memory only.
    pub fn use_agent_secret(&self, agent_id: &str, secret: &str) {
        self.secrets
            .lock()
            .unwrap()
            .insert(agent_id.to_string(), secret.to_string());
    }

    async fn send<T: DeserializeOwned>(
        &self,
        method: Method,
        path: String,
        body: Option<Value>,
        agent: Option<&str>,
    ) -> R<T> {
        let agent_secret = agent.and_then(|a| self.secrets.lock().unwrap().get(a).cloned());
        self.api
            .call(ApiRequest {
                method,
                path,
                body,
                // None = a human: the bound agent of `self.api` is none (see `new`).
                agent_id: agent.map(str::to_string),
                agent_secret,
                timeout: None,
            })
            .await
    }

    async fn human<T: DeserializeOwned>(
        &self,
        method: Method,
        path: String,
        b: Option<Value>,
    ) -> R<T> {
        self.send(method, path, b, None).await
    }

    pub async fn health(&self) -> R<Health> {
        self.human(Method::Get, "/api/health".into(), None).await
    }

    pub async fn list_workers(&self, project_id: Option<&str>) -> R<Vec<Worker>> {
        let q = project_id.map_or(String::new(), |p| format!("?projectId={}", enc(p)));
        self.human(Method::Get, format!("/api/workers{q}"), None)
            .await
    }

    pub async fn projects(&self) -> R<Vec<ProjectWithCounts>> {
        self.human(Method::Get, "/api/projects".into(), None).await
    }

    pub async fn labels(&self, project_id: &str) -> R<Vec<LabelWithCount>> {
        self.human(
            Method::Get,
            format!("/api/projects/{}/labels", enc(project_id)),
            None,
        )
        .await
    }

    /// Turns the project's review gate on, as a human (no agent header).
    pub async fn set_review_gate(&self, project_id: &str) -> R<Project> {
        self.human(
            Method::Patch,
            format!("/api/projects/{}", enc(project_id)),
            Some(json!({"reviewRequired": true})),
        )
        .await
    }

    pub async fn register(&self, input: &RegisterWorkerInput) -> R<RegisterWorkerResult> {
        self.human(
            Method::Post,
            "/api/workers/register".into(),
            Some(body(input)),
        )
        .await
    }

    /// `POST /api/agents/:id/secret` as a human: a new secret when registration withheld it.
    pub async fn rotate_agent_secret(&self, agent_id: &str) -> R<RotateAgentSecretResult> {
        self.human(
            Method::Post,
            format!("/api/agents/{}/secret", enc(agent_id)),
            None,
        )
        .await
    }

    pub async fn stopped(&self, agent_id: &str, reason: &str) -> R<()> {
        let reason: String = reason.chars().take(500).collect();
        self.send::<Value>(
            Method::Post,
            format!("/api/workers/{}/stopped", enc(agent_id)),
            Some(json!({ "reason": reason })),
            Some(agent_id),
        )
        .await
        .map(drop)
    }

    /// The agent's pause / stop state; `None` when the server answers 204 (older than protocol 30).
    pub async fn heartbeat(&self, agent_id: &str) -> R<Option<AgentControl>> {
        self.send(
            Method::Post,
            format!("/api/agents/{}/heartbeat", enc(agent_id)),
            None,
            Some(agent_id),
        )
        .await
    }

    pub async fn stop_ack(&self, agent_id: &str, released_task_ids: &[String]) -> R<()> {
        self.send::<Value>(
            Method::Post,
            format!("/api/agents/{}/stop-ack", enc(agent_id)),
            Some(json!({ "releasedTaskIds": released_task_ids })),
            Some(agent_id),
        )
        .await
        .map(drop)
    }

    /// Live tasks of the project carrying the label, status todo or in_progress.
    pub async fn list_tasks(&self, project_id: &str, label_id: &str) -> R<Vec<TaskWithCounts>> {
        self.human(
            Method::Get,
            format!(
                "/api/projects/{}/tasks?label={}&status=todo,in_progress",
                enc(project_id),
                enc(label_id)
            ),
            None,
        )
        .await
    }

    pub async fn get_task(&self, task_id: &str) -> R<TaskDetail> {
        self.human(Method::Get, format!("/api/tasks/{}", enc(task_id)), None)
            .await
    }

    pub async fn claim(&self, agent_id: &str, task_id: &str) -> R<ClaimTaskResult> {
        self.send(
            Method::Post,
            format!("/api/tasks/{}/claim", enc(task_id)),
            None,
            Some(agent_id),
        )
        .await
    }

    pub async fn release(
        &self,
        agent_id: &str,
        task_id: &str,
        note: Option<&str>,
    ) -> R<TaskDetail> {
        let b = match note {
            Some(n) if !n.is_empty() => json!({ "note": n }),
            _ => json!({}),
        };
        self.send(
            Method::Post,
            format!("/api/tasks/{}/release", enc(task_id)),
            Some(b),
            Some(agent_id),
        )
        .await
    }

    pub async fn add_note(&self, agent_id: &str, task_id: &str, text: &str) -> R<()> {
        self.send::<Value>(
            Method::Post,
            format!("/api/tasks/{}/notes", enc(task_id)),
            Some(json!({ "text": text })),
            Some(agent_id),
        )
        .await
        .map(drop)
    }

    pub async fn update_task(&self, agent_id: &str, task_id: &str, patch: Value) -> R<TaskDetail> {
        self.send(
            Method::Patch,
            format!("/api/tasks/{}", enc(task_id)),
            Some(patch),
            Some(agent_id),
        )
        .await
    }

    pub async fn start_run(&self, agent_id: &str, input: &StartWorkerRunInput) -> R<WorkerRun> {
        self.send(
            Method::Post,
            format!("/api/workers/{}/runs", enc(agent_id)),
            Some(body(input)),
            Some(agent_id),
        )
        .await
    }

    pub async fn update_run(
        &self,
        agent_id: &str,
        run_id: &str,
        input: &UpdateWorkerRunInput,
    ) -> R<WorkerRun> {
        self.send(
            Method::Patch,
            format!("/api/worker-runs/{}", enc(run_id)),
            Some(body(input)),
            Some(agent_id),
        )
        .await
    }

    pub async fn runs_of(&self, task_id: &str) -> R<Vec<WorkerRun>> {
        self.human(
            Method::Get,
            format!("/api/tasks/{}/worker-runs", enc(task_id)),
            None,
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use awm_shared::model_c::WorkerPhase;
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// (method, path, agent header, secret header, authorization, body)
    type Sent = (
        String,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Value,
    );

    /// Mock server: records every request and answers with `respond(path)` = (status, json body).
    async fn mock(
        respond: impl Fn(&str) -> (u16, String) + Send + Sync + 'static,
    ) -> (String, Arc<Mutex<Vec<Sent>>>) {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        let sent: Arc<Mutex<Vec<Sent>>> = Arc::default();
        let log = sent.clone();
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
                    if n == 0 {
                        panic!("short request");
                    }
                };
                let mut lines = head.lines();
                let mut first = lines.next().unwrap().split(' ');
                let (method, path) = (
                    first.next().unwrap().to_string(),
                    first.next().unwrap().to_string(),
                );
                let header = |name: &str| {
                    head.lines().find_map(|l| {
                        let (k, v) = l.split_once(": ")?;
                        k.eq_ignore_ascii_case(name).then(|| v.to_string())
                    })
                };
                log.lock().unwrap().push((
                    method,
                    path.clone(),
                    header("x-awm-agent-id"),
                    header("x-awm-agent-secret"),
                    header("authorization"),
                    serde_json::from_str(&body).unwrap_or(Value::Null),
                ));
                let (status, text) = respond(&path);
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
        (url, sent)
    }

    fn client(url: &str, env: &[(&str, &str)]) -> WorkerApi {
        let mut ctx = CliContext::from_process();
        ctx.env = env
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        ctx.home_dir = Some("/nonexistent-awm-home".into());
        let opts = CommonOptions {
            url: Some(format!("{url}/")),
            ..Default::default()
        };
        WorkerApi::new(&ctx, &opts, std::time::Duration::from_secs(5))
    }

    const CONTROL: &str = r#"{"paused":true,"pauseReason":null,"pausedBy":null,"pausedAt":null,"stopRequested":false,"stopReason":null,"stopRequestedAt":null}"#;

    #[tokio::test]
    async fn agent_header_on_agent_routes_and_none_on_human_calls() {
        let (url, sent) = mock(|_| (200, "{}".into())).await;
        let api = client(&url, &[("AWM_AGENT_ID", "leaked"), ("AWM_TOKEN", "tok")]);
        // Responses are `{}`: only the requests matter, decode errors are ignored.
        let _ = api.claim("A1", "T1").await;
        let _ = api
            .start_run(
                "A2",
                &StartWorkerRunInput {
                    task_id: "T1".into(),
                    branch: Some("awm/T1".into()),
                    worktree: None,
                },
            )
            .await;
        let _ = api
            .update_run(
                "A2",
                "R1",
                &UpdateWorkerRunInput {
                    phase: Some(WorkerPhase::Agent),
                    last_output_at: None,
                    session_id: None,
                    branch: None,
                    worktree: None,
                    pr_url: None,
                    outcome: None,
                    error: None,
                    escalated: None,
                    exit_code: None,
                },
            )
            .await;
        let _ = api.stopped("A1", &"x".repeat(600)).await;
        let _ = api.stop_ack("A1", &["T1".into()]).await;
        let _ = api.release("A1", "T1", Some("bye")).await;
        let _ = api.list_tasks("P1", "L1").await;
        let _ = api.set_review_gate("P1").await;
        let _ = api
            .register(&RegisterWorkerInput {
                project: "P1".into(),
                host: "h".into(),
                slot: 1,
                version: "1".into(),
                pid: None,
                label: None,
                config: None,
                root_path: None,
                protocol_version: None,
                repo_url: None,
            })
            .await;
        let sent = sent.lock().unwrap();
        let got: Vec<_> = sent
            .iter()
            .map(|s| (s.0.as_str(), s.1.as_str(), s.2.as_deref()))
            .collect();
        assert_eq!(
            got,
            [
                ("POST", "/api/tasks/T1/claim", Some("A1")),
                ("POST", "/api/workers/A2/runs", Some("A2")),
                ("PATCH", "/api/worker-runs/R1", Some("A2")),
                ("POST", "/api/workers/A1/stopped", Some("A1")),
                ("POST", "/api/agents/A1/stop-ack", Some("A1")),
                ("POST", "/api/tasks/T1/release", Some("A1")),
                (
                    "GET",
                    "/api/projects/P1/tasks?label=L1&status=todo,in_progress",
                    None
                ),
                ("PATCH", "/api/projects/P1", None),
                ("POST", "/api/workers/register", None),
            ]
        );
        assert_eq!(sent[3].5["reason"].as_str().unwrap().len(), 500);
        assert_eq!(sent[7].5, json!({"reviewRequired": true}));
        assert!(sent.iter().all(|s| s.4.as_deref() == Some("Bearer tok")));
        assert_eq!(api.token.as_deref(), Some("tok"));
        assert_eq!(api.base_url(), url);
    }

    #[tokio::test]
    async fn remembered_secret_goes_to_that_slot_only() {
        let (url, sent) = mock(|p| {
            (
                200,
                if p.ends_with("/heartbeat") {
                    CONTROL
                } else {
                    "{}"
                }
                .to_string(),
            )
        })
        .await;
        let api = client(&url, &[("AWM_AGENT_SECRET", "leaked")]);
        let _ = api.claim("A1", "T1").await;
        api.use_agent_secret("A1", "s1");
        let _ = api.claim("A1", "T1").await;
        assert!(api.heartbeat("A1").await.unwrap().is_some());
        let _ = api.claim("A2", "T2").await;
        let _ = api.list_tasks("P1", "L1").await;
        let _ = api.rotate_agent_secret("A1").await;
        let got: Vec<_> = sent
            .lock()
            .unwrap()
            .iter()
            .map(|s| (s.1.clone(), s.2.clone(), s.3.clone()))
            .collect();
        let o = |s: &str| Some(s.to_string());
        assert_eq!(
            got,
            [
                ("/api/tasks/T1/claim".to_string(), o("A1"), None),
                ("/api/tasks/T1/claim".to_string(), o("A1"), o("s1")),
                ("/api/agents/A1/heartbeat".to_string(), o("A1"), o("s1")),
                ("/api/tasks/T2/claim".to_string(), o("A2"), None),
                (
                    "/api/projects/P1/tasks?label=L1&status=todo,in_progress".to_string(),
                    None,
                    None
                ),
                ("/api/agents/A1/secret".to_string(), None, None),
            ]
        );
    }

    #[tokio::test]
    async fn heartbeat_204_is_none_and_200_is_the_control() {
        let (url, _) = mock(|p| {
            if p.contains("A1") {
                (204, String::new())
            } else {
                (200, CONTROL.into())
            }
        })
        .await;
        let api = client(&url, &[]);
        assert!(api.heartbeat("A1").await.unwrap().is_none());
        assert!(api.heartbeat("A2").await.unwrap().unwrap().paused);
    }

    #[tokio::test]
    async fn exposes_the_http_status_of_a_failed_call() {
        let (url, _) = mock(|_| (409, r#"{"error":"Task is held by x"}"#.into())).await;
        let err = client(&url, &[]).claim("A1", "T1").await.unwrap_err();
        assert_eq!(http_status(&err), Some(409));
        assert_eq!(err.message, "Task is held by x");
        assert_eq!(http_status(&CliError::new("x")), None);
    }
}
