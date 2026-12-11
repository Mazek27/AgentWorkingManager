//! Port of `packages/server/src/services/github.ts` (issue import / export, unlink; CONTRACT "GitHub integration").
//! Network first, outside any transaction; then one `ctx.mutate`. The GitHub client is `awm-integrations::github`;
//! the service reaches it through the [`IssueSource`] seam (as pr_status / pr_key_sync / commit_meta do through
//! theirs), passed per call.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use awm_db::repo::github as repo;
use awm_db::{BoxFut, Tx};
use awm_shared::model_a::{ActivityType, validate_github_repo};
use awm_shared::model_b::TaskDetail;
use awm_shared::model_c::CreateTaskInput;
use awm_shared::model_d::{
    ExternalRef, GITHUB_BODY_MAX, GITHUB_TITLE_MAX, GithubImportError, GithubImportRef,
    GithubIssueState, GithubIssueStateFilter, GithubIssueSummary, GithubStatus,
    ImportGithubIssuesInput, ImportGithubIssuesResult, ListGithubIssuesQuery, ServerEvent,
};
use serde_json::{Map, Value, json};

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::agents::AgentsService;
use super::commit_meta::{GhError, effective_github_repo};
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::pr_status::gh_to_awm;
use super::projects::ProjectsService;
use super::task_events::emit_task_changed;
use super::tasks::{CreateOpts, GetTaskOptions, TasksService};
use crate::errors::{AwmError, DELETED_TASK_HINT};
use crate::util::now;

/// Max issue body length GitHub accepts is 65536; the export body is cut well below it.
pub const EXPORT_BODY_MAX: usize = 60_000;
/// Commit SHAs listed in the export footer.
pub const EXPORT_COMMITS_MAX: usize = 50;

/// Errors of one requested issue number that go to `errors[]`; anything else aborts the import.
const PER_ISSUE_CODES: [&str; 3] = ["not_found", "gone", "pull_request"];

/// An issue as AWM uses it (pull requests are filtered out by `list_issues`, rejected by `get_issue`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GhIssue {
    pub number: i64,
    pub title: String,
    pub body: Option<String>,
    /// `open` | `closed`.
    pub state: String,
    pub labels: Vec<String>,
    /// Issue page (`html_url`).
    pub url: String,
    pub updated_at: String,
    /// `owner/repo` as GitHub spells it (from `html_url`), else the requested repo.
    pub repo: String,
}

#[derive(Debug, Clone)]
pub struct ListIssuesOptions {
    /// `open` | `closed` | `all`.
    pub state: String,
    /// All must match.
    pub labels: Vec<String>,
    pub limit: u32,
}

/// The issue calls of the service (`listIssues`, `getIssue`, `createIssue`, `status` of the client).
pub trait IssueSource: Send + Sync {
    fn github_status(&self) -> BoxFut<'_, GithubStatus>;
    fn list_issues<'a>(
        &'a self,
        repo: &'a str,
        opts: ListIssuesOptions,
    ) -> BoxFut<'a, Result<Vec<GhIssue>, GhError>>;
    fn get_issue<'a>(&'a self, repo: &'a str, number: i64) -> BoxFut<'a, Result<GhIssue, GhError>>;
    fn create_issue<'a>(
        &'a self,
        repo: &'a str,
        title: &'a str,
        body: &'a str,
    ) -> BoxFut<'a, Result<GhIssue, GhError>>;
}

// --- pure helpers

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `s.slice(0, n)` (UTF-16 units).
fn slice16(s: &str, n: usize) -> String {
    let u: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&u)
}

/// `github:owner/repo#123` for a repo and issue number.
pub fn format_github_ref(repo: &str, number: i64) -> String {
    format!("github:{repo}#{number}")
}

/// Parses a task's `externalRef`; None for an unknown format.
pub fn parse_external_ref(r: &str) -> Option<ExternalRef> {
    let rest = r.strip_prefix("github:")?;
    let (repo, num) = rest.split_once('#')?;
    let ok_num = (1..=10).contains(&num.len())
        && !num.starts_with('0')
        && num.bytes().all(|b| b.is_ascii_digit());
    let ok_repo = validate_github_repo(repo).is_ok() && !repo.contains(char::is_whitespace);
    (ok_num && ok_repo).then(|| ExternalRef {
        provider: "github".into(),
        repo: repo.into(),
        number: num.parse().unwrap_or_default(),
        url: format!("https://github.com/{repo}/issues/{num}"),
    })
}

/// Imported task title: trimmed, cut to GITHUB_TITLE_MAX with `…`; an empty title becomes `Issue #n`.
pub fn import_title(issue: &GhIssue) -> String {
    let t = issue.title.trim();
    let title = if t.is_empty() {
        format!("Issue #{}", issue.number)
    } else {
        t.to_string()
    };
    if utf16_len(&title) > GITHUB_TITLE_MAX {
        format!("{}…", slice16(&title, GITHUB_TITLE_MAX - 1))
    } else {
        title
    }
}

/// Imported description: the body (None when empty), cut to GITHUB_BODY_MAX with a `[truncated, see <url>]` line.
pub fn import_description(issue: &GhIssue) -> Option<String> {
    let body = issue.body.as_deref().unwrap_or("").trim();
    if body.is_empty() {
        return None;
    }
    if utf16_len(body) <= GITHUB_BODY_MAX {
        return Some(body.to_string());
    }
    let suffix = format!("\n\n[truncated, see {}]", issue.url);
    Some(format!(
        "{}{suffix}",
        slice16(body, GITHUB_BODY_MAX - utf16_len(&suffix))
    ))
}

/// Issue body for an exported task: description, subtasks as a checklist, then a footer with the AWM marker
/// `[awm:<taskId>]` and the linked commit SHAs (task + subtasks) when there are any.
pub fn export_body(task: &TaskDetail) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(d) = task.task.description.as_deref().map(str::trim)
        && !d.is_empty()
    {
        parts.push(d.to_string());
    }
    if !task.subtasks.is_empty() {
        parts.push(
            task.subtasks
                .iter()
                .map(|s| {
                    let mark = if json!(s.status) == json!("done") {
                        'x'
                    } else {
                        ' '
                    };
                    format!("- [{mark}] {}", s.title)
                })
                .collect::<Vec<_>>()
                .join("\n"),
        );
    }
    let mut commits: Vec<&String> = Vec::new();
    for c in task
        .commits
        .iter()
        .chain(task.subtasks.iter().flat_map(|s| &s.commits))
    {
        if !commits.contains(&c) {
            commits.push(c);
        }
    }
    let mut footer = vec![
        "---".to_string(),
        format!("Exported from AWM [awm:{}]", task.task.id),
    ];
    if !commits.is_empty() {
        let shown: Vec<&str> = commits
            .iter()
            .take(EXPORT_COMMITS_MAX)
            .map(|c| c.as_str())
            .collect();
        let more = commits.len() - shown.len();
        let plus = if more > 0 {
            format!(" (+{more} more)")
        } else {
            String::new()
        };
        footer.push(format!("Commits: {}{plus}", shown.join(" ")));
    }
    let tail = footer.join("\n");
    let mut head = parts.join("\n\n");
    let room = EXPORT_BODY_MAX.saturating_sub(utf16_len(&tail) + 2);
    if utf16_len(&head) > room {
        head = format!("{}…", slice16(&head, room.saturating_sub(1)));
    }
    if head.is_empty() {
        tail
    } else {
        format!("{head}\n\n{tail}")
    }
}

fn split_labels(labels: Option<&str>) -> Vec<String> {
    labels
        .unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(str::to_string)
        .collect()
}

fn filter_str(f: GithubIssueStateFilter) -> &'static str {
    match f {
        GithubIssueStateFilter::Open => "open",
        GithubIssueStateFilter::Closed => "closed",
        GithubIssueStateFilter::All => "all",
    }
}

fn payload(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

// --- the service

#[derive(Clone)]
pub struct GithubService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    agents: Arc<AgentsService>,
    projects: Arc<ProjectsService>,
    tasks: Arc<TasksService>,
    /// Tasks with an export in flight (double click / two tabs -> 409).
    exporting: Arc<Mutex<HashSet<String>>>,
}

impl Service for GithubService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
            projects: svc.get::<ProjectsService>(),
            tasks: svc.get::<TasksService>(),
            exporting: Arc::default(),
        }
    }
}

/// Removes the task from the in-flight set when the export ends, however it ends.
struct ExportLock(Arc<Mutex<HashSet<String>>>, String);

impl Drop for ExportLock {
    fn drop(&mut self) {
        self.0.lock().expect("export lock").remove(&self.1);
    }
}

impl GithubService {
    async fn touch(&self, actor: &Actor) -> Result<(), AwmError> {
        if let Some(id) = &actor.agent_id {
            self.agents.touch(id).await?;
        }
        Ok(())
    }

    /// The project's repository; NotFound for an unknown project, Conflict when it has none.
    async fn repo_of(&self, project_id: &str) -> Result<String, AwmError> {
        let p = self.projects.must_get(project_id).await?;
        effective_github_repo(p.github_repo.as_deref(), p.repo_url.as_deref()).ok_or_else(|| {
            AwmError::Conflict(
                "Project has no githubRepo (set it to owner/repo, or set a github.com repoUrl)"
                    .into(),
            )
        })
    }

    /// Task id per externalRef among `refs` in the project.
    async fn linked_tasks(
        conn: &mut awm_db::sqlx::SqliteConnection,
        project_id: &str,
        refs: &[String],
    ) -> Result<HashMap<String, String>, AwmError> {
        if refs.is_empty() {
            return Ok(HashMap::new());
        }
        let rows = repo::linked_tasks(conn, project_id, &json!(refs).to_string()).await?;
        Ok(rows.into_iter().map(|(id, r)| (r, id)).collect())
    }

    pub async fn status(&self, source: &dyn IssueSource) -> GithubStatus {
        source.github_status().await
    }

    /// Issues of the project's repository (no PRs), each with the task already linked to it (or None).
    pub async fn list_issues(
        &self,
        project_id: &str,
        query: &ListGithubIssuesQuery,
        source: &dyn IssueSource,
    ) -> Result<Vec<GithubIssueSummary>, AwmError> {
        let repo_name = self.repo_of(project_id).await?;
        let issues = source
            .list_issues(
                &repo_name,
                ListIssuesOptions {
                    state: filter_str(query.state).into(),
                    labels: split_labels(query.labels.as_deref()),
                    limit: query.limit,
                },
            )
            .await
            .map_err(gh_to_awm)?;
        let refs: Vec<String> = issues
            .iter()
            .map(|i| format_github_ref(&i.repo, i.number))
            .collect();
        let mut conn = self.ctx.db.pool().acquire().await?;
        let linked = Self::linked_tasks(&mut conn, project_id, &refs).await?;
        Ok(issues
            .into_iter()
            .map(|i| GithubIssueSummary {
                task_id: linked.get(&format_github_ref(&i.repo, i.number)).cloned(),
                number: i.number,
                title: i.title,
                state: if i.state == "closed" {
                    GithubIssueState::Closed
                } else {
                    GithubIssueState::Open
                },
                labels: i.labels,
                url: i.url,
                updated_at: i.updated_at,
            })
            .collect())
    }

    /// Imports issues as unassigned tasks (open -> todo, closed -> done) with `externalRef`; issues already linked in
    /// the project are skipped. `numbers` fetches each issue (404 / PR / gone go to `errors`), else the filtered list
    /// is used. All tasks are written in one transaction after the GitHub calls.
    pub async fn import_issues(
        &self,
        project_id: &str,
        input: &ImportGithubIssuesInput,
        actor: &Actor,
        source: &dyn IssueSource,
    ) -> Result<ImportGithubIssuesResult, AwmError> {
        let repo_name = self.repo_of(project_id).await?;
        let mut errors: Vec<GithubImportError> = Vec::new();
        let issues: Vec<GhIssue> = match input.numbers.as_ref().filter(|n| !n.is_empty()) {
            Some(numbers) => {
                let mut out = Vec::new();
                let mut seen = HashSet::new();
                for &number in numbers {
                    if !seen.insert(number) {
                        continue;
                    }
                    match source.get_issue(&repo_name, number).await {
                        Ok(i) => out.push(i),
                        Err(e) if PER_ISSUE_CODES.contains(&e.code.as_str()) => {
                            errors.push(GithubImportError {
                                number,
                                error: e.message,
                            });
                        }
                        Err(e) => return Err(gh_to_awm(e)),
                    }
                }
                out
            }
            None => source
                .list_issues(
                    &repo_name,
                    ListIssuesOptions {
                        state: filter_str(input.state.unwrap_or_default()).into(),
                        labels: input.labels.clone().unwrap_or_default(),
                        limit: input.limit.unwrap_or(50),
                    },
                )
                .await
                .map_err(gh_to_awm)?,
        };
        let (this, pid, actor_c) = (self.clone(), project_id.to_string(), actor.clone());
        let result = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move { this.write_import(tx, &pid, issues, errors, &actor_c).await })
            })
            .await?;
        self.touch(actor).await?;
        Ok(result)
    }

    async fn write_import(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        issues: Vec<GhIssue>,
        errors: Vec<GithubImportError>,
        actor: &Actor,
    ) -> Result<ImportGithubIssuesResult, AwmError> {
        awm_db::repo::projects::get(tx.conn(), project_id)
            .await?
            .ok_or_else(|| AwmError::not_found("Project", project_id, None))?;
        let (mut created, mut skipped) = (Vec::new(), Vec::new());
        let refs: Vec<String> = issues
            .iter()
            .map(|i| format_github_ref(&i.repo, i.number))
            .collect();
        let mut linked = Self::linked_tasks(tx.conn(), project_id, &refs).await?;
        for issue in &issues {
            let r = format_github_ref(&issue.repo, issue.number);
            if let Some(existing) = linked.get(&r) {
                skipped.push(GithubImportRef {
                    number: issue.number,
                    task_id: existing.clone(),
                });
                continue;
            }
            let mut fields = json!({
                "projectId": project_id,
                "title": import_title(issue),
                "status": if issue.state == "closed" { "done" } else { "todo" },
            });
            if let Some(d) = import_description(issue) {
                fields["description"] = json!(d);
            }
            let input: CreateTaskInput =
                serde_json::from_value(fields).map_err(|e| AwmError::Internal(e.to_string()))?;
            // closed issues are `done` even under the review gate (reviewed upstream)
            let opts = CreateOpts {
                external_ref: Some(r.clone()),
                skip_review_gate: true,
                ..CreateOpts::default()
            };
            let id = self.tasks.create_in(tx, input, actor, opts).await?;
            linked.insert(r, id.clone());
            created.push(GithubImportRef {
                number: issue.number,
                task_id: id,
            });
        }
        Ok(ImportGithubIssuesResult {
            created,
            skipped,
            errors,
        })
    }

    /// Creates a GitHub issue from the task and links it (`task.linked`). Conflict when the task is already linked,
    /// its project has no repository, or an export of it is in flight. GitHub is called before the write; if the task
    /// got linked or deleted meanwhile, the new issue is left unlinked and named in the Conflict.
    pub async fn export_task(
        &self,
        task_id: &str,
        actor: &Actor,
        source: &dyn IssueSource,
    ) -> Result<TaskDetail, AwmError> {
        let task = self
            .tasks
            .must_get(task_id, GetTaskOptions::default())
            .await?;
        if let Some(r) = &task.task.external_ref {
            return Err(AwmError::Conflict(format!("Task is already linked to {r}")));
        }
        let project_id = task.task.project_id.clone();
        let repo_name = self.repo_of(&project_id).await?;
        if !self
            .exporting
            .lock()
            .expect("export lock")
            .insert(task_id.to_string())
        {
            return Err(AwmError::Conflict(
                "An export of this task is already in progress".into(),
            ));
        }
        let _lock = ExportLock(self.exporting.clone(), task_id.to_string());
        let issue = source
            .create_issue(&repo_name, &task.task.title, &export_body(&task))
            .await
            .map_err(gh_to_awm)?;
        let r = format_github_ref(&issue.repo, issue.number);
        let (this, tid, actor_c, url) = (
            self.clone(),
            task_id.to_string(),
            actor.clone(),
            issue.url.clone(),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    match repo::link_state(tx.conn(), &tid).await? {
                        Some((_, Some(ext), None)) => {
                            return Err(AwmError::Conflict(format!(
                                "Task got linked to {ext} during the export; issue {url} is not linked"
                            )));
                        }
                        Some((_, None, None)) => {}
                        _ => {
                            return Err(AwmError::Conflict(format!(
                                "Task was deleted during the export; issue {url} is not linked"
                            )));
                        }
                    }
                    repo::set_external_ref(tx.conn(), &tid, Some(&r), &now()).await?;
                    let p = payload(json!({"externalRef": r, "url": url, "via": "export"}));
                    this.record_link(tx, &tid, &actor_c, ActivityType::TaskLinked, p)
                        .await
                })
            })
            .await?;
        self.touch(actor).await?;
        self.tasks
            .must_get(task_id, GetTaskOptions::default())
            .await
    }

    /// Clears the task's `externalRef` (`task.unlinked`); a no-op without activity / event when not linked.
    pub async fn unlink(&self, task_id: &str, actor: &Actor) -> Result<TaskDetail, AwmError> {
        let (this, tid, actor_c) = (self.clone(), task_id.to_string(), actor.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let Some((_, ext, deleted)) = repo::link_state(tx.conn(), &tid).await? else {
                        return Err(AwmError::not_found("Task", &tid, None));
                    };
                    if deleted.is_some() {
                        return Err(AwmError::not_found("Task", &tid, Some(DELETED_TASK_HINT)));
                    }
                    let Some(ext) = ext else { return Ok(()) };
                    repo::set_external_ref(tx.conn(), &tid, None, &now()).await?;
                    let mut p = payload(json!({"externalRef": ext}));
                    if let Some(parsed) = parse_external_ref(&ext) {
                        p.insert("url".into(), json!(parsed.url));
                    }
                    this.record_link(tx, &tid, &actor_c, ActivityType::TaskUnlinked, p)
                        .await
                })
            })
            .await?;
        self.touch(actor).await?;
        self.tasks
            .must_get(task_id, GetTaskOptions::default())
            .await
    }

    /// Activity row + `task.changed` of a link change.
    async fn record_link(
        &self,
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        actor: &Actor,
        activity_type: ActivityType,
        p: Map<String, Value>,
    ) -> Result<(), AwmError> {
        let project_id = repo::link_state(tx.conn(), task_id)
            .await?
            .map(|s| s.0)
            .ok_or_else(|| AwmError::not_found("Task", task_id, None))?;
        let mut rec = RecordActivityInput::new(project_id.clone(), activity_type, p);
        rec.task_id = Some(task_id.to_string());
        rec.agent_id = actor.agent_id.clone();
        self.activity
            .record(tx, rec, RecordActivityOptions::default())
            .await?;
        emit_task_changed(tx, &project_id, task_id, None, None).await
    }
}

#[cfg(test)]
mod tests;
