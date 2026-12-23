//! Port of `packages/server/src/services/projects.ts`: create, find by name / key / repository URL, update (settings,
//! gates, Definition of Done, roots), register-time resolution, project notes and the listing with counts.
//!
//! SQL lives in `awm_db::repo::projects`. Not here (other tickets): archive of tasks (`tasks` service), project
//! visibility and members (`access`, AWM-725). The two bits of `AccessService` that `projects.ts` calls
//! (`canSeeProject`, `addCreator`) and the pure path / repo-URL helpers of `links.ts` are stubbed below, minimal and
//! marked with the Node source; swap them for the real ones when those services land.

use super::access::AccessService;
use super::activity::{ActivityService, RecordActivityInput};
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::decisions::has_grant_line;
use super::links::{is_absolute_path, is_under_root, normalize_repo_url, same_path};
use super::request_user::current_user;
use crate::errors::AwmError;
use crate::log::logger;
use crate::util::{new_id, now};
use awm_db::Tx;
use awm_db::repo::projects as repo;
use awm_db::rows::{ProjectNotesRow, ProjectsRow};
use awm_shared::helpers::repo_url::{canonical_repo_url, same_repo_url};
use awm_shared::helpers::task_key::derive_project_key;
use awm_shared::model_a::{
    ActivityType, AgentCleanup, AutoResumeSettings, DEFAULT_AGENT_CLEANUP, DEFAULT_AUTO_RESUME,
    DodItem, DodItemInput, DodPhase, PROJECT_NOTES_MAX, PrMergeAction, Project, ProjectGates,
    ProjectNotes, ROOT_PATHS_MAX, SetProjectNotesInput, TaskCounts, default_project_gates,
};
use awm_shared::model_b::{CreateProjectInput, ProjectWithCounts, UpdateProjectInput};
use awm_shared::model_d::{ServerEvent, ServerEventType, UserRole};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::Arc;

/// 409 of `prMergeAction: 'in_review'` in a project without the review gate (CONTRACT "PR status").
pub const PR_MERGE_IN_REVIEW_OFF_MESSAGE: &str = "This project has no review gate: the in_review merge action needs it (turn the gate on in the project Settings, or use done)";
/// Message of the 403 for a gate command change by an agent or a non-admin user (CONTRACT "Gates").
pub const GATE_COMMANDS_FORBIDDEN: &str = "Forbidden: only an admin can change gate commands";
/// Message of the 403 for an `ownerAway` change by an agent (CONTRACT "Owner away").
pub const OWNER_AWAY_FORBIDDEN: &str = "Only a human can change ownerAway";
/// Length of the appended text kept as `excerpt` in the `project.notes_updated` payload.
pub const NOTES_EXCERPT_MAX: usize = 120;
/// The Definition of Done a new project starts with (and an existing project with an empty one is seeded with once).
pub const DEFAULT_DEFINITION_OF_DONE: [(&str, DodPhase); 3] = [
    ("Merged to the default branch via PR", DodPhase::AfterMerge),
    (
        "Typecheck and tests green on the merged main",
        DodPhase::AfterMerge,
    ),
    (
        "No commits left on an unpushed branch",
        DodPhase::BeforeMerge,
    ),
];

/// What `register_agent` / worker register resolve a project from (CONTRACT "Project identity").
#[derive(Debug, Clone, Default)]
pub struct ProjectIdentityInput {
    pub name: String,
    pub root_path: Option<String>,
    /// Any git remote form; canonicalised, an unparseable one counts as absent.
    pub repo_url: Option<String>,
}

/// `update`'s `opts`. `agent_request`: the REST request named an agent (`x-awm-agent-id`), even an unknown one; gate
/// command changes are then refused like an agent's. `local`: the request came from a local peer; `Some(false)`
/// refuses an anonymous gate command change; `None` = no REST request (CLI, tests).
#[derive(Debug, Clone, Copy, Default)]
pub struct UpdateOpts {
    pub agent_request: bool,
    pub local: Option<bool>,
}

#[derive(Clone)]
pub struct ProjectsService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    access: Arc<AccessService>,
}

impl Service for ProjectsService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            access: svc.get::<AccessService>(),
        }
    }
}

// --- pure helpers

/// JS `String.prototype.trim`.
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// JS `String.prototype.trimEnd`.
fn js_trim_end(s: &str) -> &str {
    s.trim_end_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

fn empty_update() -> UpdateProjectInput {
    serde_json::from_str("{}").expect("an empty patch")
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// JS `s.slice(0, n)` on whole chars (a cut inside a surrogate pair is dropped instead of kept as a lone surrogate).
fn slice_utf16(s: &str, n: usize) -> String {
    let mut units = 0;
    let mut out = String::new();
    for c in s.chars() {
        units += c.len_utf16();
        if units > n {
            break;
        }
        out.push(c);
    }
    out
}

/// The new Definition of Done for `items` (texts trimmed, in order): an item whose text equals an existing item's text
/// keeps that item's id, and its phase unless the input sets one; every other text gets a new id.
pub fn build_definition_of_done(current: &[DodItem], items: &[DodItemInput]) -> Vec<DodItem> {
    let mut existing: HashMap<&str, &DodItem> =
        current.iter().map(|i| (i.text.as_str(), i)).collect();
    items
        .iter()
        .map(|item| {
            let text = js_trim(item.text()).to_string();
            let old = existing.remove(text.as_str());
            let phase = match item {
                DodItemInput::Text(_) => old.and_then(|o| o.phase),
                DodItemInput::Item { phase, .. } => Some(*phase),
            };
            DodItem {
                id: old.map_or_else(new_id, |o| o.id.clone()),
                text,
                // Stored only when it is not the default, so an equal list stays a no-op.
                phase: phase.filter(|p| *p != DodPhase::BeforeMerge),
            }
        })
        .collect()
}

fn default_definition_of_done() -> Vec<DodItem> {
    let items = DEFAULT_DEFINITION_OF_DONE.map(|(text, phase)| DodItemInput::Item {
        text: text.into(),
        phase,
    });
    build_definition_of_done(&[], &items)
}

/// The stored `rootPaths` for `input` (CONTRACT "Root paths"): trimmed, blank entries, duplicates and the primary
/// `root_path` dropped (same comparison as `same_path`), at most ROOT_PATHS_MAX.
pub fn clean_root_paths(input: &[String], root_path: Option<&str>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for raw in input {
        let p = js_trim(raw);
        if p.is_empty()
            || root_path.is_some_and(|r| !r.is_empty() && same_path(p, r))
            || out.iter().any(|o| same_path(o, p))
        {
            continue;
        }
        out.push(p.to_string());
    }
    out.truncate(ROOT_PATHS_MAX);
    out
}

/// `projectRoots`: `root_path` first, then `root_paths`, blank and duplicate entries dropped.
fn project_roots(p: &Project) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for r in p.root_path.iter().chain(p.root_paths.iter()) {
        let t = js_trim(r);
        if !t.is_empty() && !out.iter().any(|o| o == t) {
            out.push(t.to_string());
        }
    }
    out
}

// --- row <-> entity

fn bad(what: &str, e: impl std::fmt::Display) -> AwmError {
    AwmError::Internal(format!("project: bad {what}: {e}"))
}

// The crate has no direct `serde` dependency, so these are macros instead of generic functions.
macro_rules! from_json {
    ($what:expr, $s:expr) => {
        serde_json::from_str($s).map_err(|e| bad($what, e))?
    };
}

macro_rules! to_json {
    ($v:expr) => {
        serde_json::to_string($v).map_err(|e| AwmError::Internal(e.to_string()))?
    };
}

macro_rules! enum_of {
    ($what:expr, $s:expr) => {
        serde_json::from_value(Value::String($s.to_string())).map_err(|e| bad($what, e))?
    };
}

fn to_project(r: ProjectsRow) -> Result<Project, AwmError> {
    Ok(Project {
        id: r.id,
        key: r.key,
        name: r.name,
        root_path: r.root_path,
        root_paths: from_json!("root_paths", &r.root_paths),
        repo_url: r.repo_url,
        github_repo: r.github_repo,
        description: r.description,
        definition_of_done: from_json!("definition_of_done", &r.definition_of_done),
        agent_cleanup: from_json!("agent_cleanup", &r.agent_cleanup),
        auto_resume: from_json!("auto_resume", &r.auto_resume),
        wip_limit: r.wip_limit,
        review_required: r.review_required,
        require_criteria: r.require_criteria,
        gates: from_json!("gates", &r.gates),
        visibility: enum_of!("visibility", &r.visibility),
        pr_merge_action: enum_of!("pr_merge_action", &r.pr_merge_action),
        pr_key_match: r.pr_key_match,
        tool_trace: Some(r.tool_trace),
        owner_away: match &r.owner_away {
            Some(o) => Some(from_json!("owner_away", o)),
            None => None,
        },
        budget_usd: r.budget_usd,
        created_at: r.created_at,
        updated_at: r.updated_at,
    })
}

/// Copies the settings of `p` into the columns `repo::update` writes.
fn fill_row(row: &mut ProjectsRow, p: &Project) -> Result<(), AwmError> {
    row.name = p.name.clone();
    row.key = p.key.clone();
    row.root_path = p.root_path.clone();
    row.root_paths = to_json!(&p.root_paths);
    row.repo_url = p.repo_url.clone();
    row.github_repo = p.github_repo.clone();
    row.description = p.description.clone();
    row.definition_of_done = to_json!(&p.definition_of_done);
    row.agent_cleanup = to_json!(&p.agent_cleanup);
    row.auto_resume = to_json!(&p.auto_resume);
    row.wip_limit = p.wip_limit;
    row.review_required = p.review_required;
    row.require_criteria = p.require_criteria;
    row.pr_key_match = p.pr_key_match;
    row.tool_trace = p.tool_trace.unwrap_or(false);
    row.budget_usd = p.budget_usd;
    row.owner_away = match &p.owner_away {
        Some(o) => Some(to_json!(o)),
        None => None,
    };
    row.pr_merge_action = serde_json::to_value(p.pr_merge_action)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default();
    row.gates = to_json!(&p.gates);
    Ok(())
}

/// Whether the UTC timestamp `a` is later than `b`.
pub(super) fn utc_after(a: &str, b: &str) -> bool {
    // Both end in `Z` (checked on input): without the suffix the text order is the time order at any precision.
    a.trim_end_matches('Z') > b.trim_end_matches('Z')
}

/// Whether the project's owner is away at `now` (an ISO timestamp); a past `until` means nothing any more.
pub fn owner_away_active(p: &Project, now: &str) -> bool {
    p.owner_away
        .as_ref()
        .is_some_and(|a| a.until.as_deref().is_none_or(|u| utc_after(u, now)))
}

fn payload(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

fn project_changed(tx: &mut Tx<ServerEvent>, id: &str) {
    tx.emit(ServerEvent::new(ServerEventType::ProjectChanged, id));
}

/// Who may change `buildCommand` / `testCommand` (they run on the agents' machines): a human, never an agent, and only
/// an admin or the anonymous local owner; no request user at all (CLI, tests) passes too.
fn can_change_gate_commands(actor: &Actor, opts: UpdateOpts) -> bool {
    if actor.is_agent() || opts.agent_request {
        return false;
    }
    match current_user() {
        None => opts.local != Some(false),
        Some(u) => u.role == UserRole::Admin,
    }
}

impl ProjectsService {
    // --- reads

    pub async fn get(&self, id: &str) -> Result<Option<Project>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        repo::get(&mut c, id).await?.map(to_project).transpose()
    }

    /// Case-insensitive (the column is COLLATE NOCASE).
    pub async fn get_by_name(&self, name: &str) -> Result<Option<Project>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        repo::get_by_name(&mut c, name)
            .await?
            .map(to_project)
            .transpose()
    }

    /// The project holding `key` (case-insensitive, like the unique index), or None.
    pub async fn get_by_key(&self, key: &str) -> Result<Option<Project>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        repo::get_by_key(&mut c, key)
            .await?
            .map(to_project)
            .transpose()
    }

    /// NotFound (404) when missing.
    pub async fn must_get(&self, id: &str) -> Result<Project, AwmError> {
        self.get(id)
            .await?
            .ok_or_else(|| AwmError::not_found("Project", id, None))
    }

    /// Every project by name, with its task counts (`archivedCount` counts archived tasks, `taskCounts` excludes them).
    pub async fn list(&self) -> Result<Vec<ProjectWithCounts>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let rows = repo::list(&mut c).await?;
        let mut counts: HashMap<String, TaskCounts> = HashMap::new();
        for (pid, status, n) in repo::task_counts(&mut c).await? {
            let t = counts.entry(pid).or_insert_with(empty_counts);
            match status.as_str() {
                "todo" => t.todo += n,
                "in_progress" => t.in_progress += n,
                "in_review" => t.in_review += n,
                "done" => t.done += n,
                "blocked" => t.blocked += n,
                _ => {}
            }
            t.total += n;
        }
        let archived: HashMap<_, _> = repo::archived_counts(&mut c).await?.into_iter().collect();
        let open: HashMap<_, _> = repo::open_question_counts(&mut c)
            .await?
            .into_iter()
            .collect();
        let owner: HashMap<_, _> = repo::owner_action_counts(&mut c)
            .await?
            .into_iter()
            .collect();
        let orphaned: HashMap<_, _> = repo::orphaned_counts(&mut c).await?.into_iter().collect();
        let members: HashMap<_, _> = repo::member_counts(&mut c).await?.into_iter().collect();
        rows.into_iter()
            .map(|r| {
                let id = r.id.clone();
                Ok(ProjectWithCounts {
                    project: to_project(r)?,
                    task_counts: counts.get(&id).copied().unwrap_or_else(empty_counts),
                    archived_count: archived.get(&id).copied().unwrap_or(0),
                    open_questions: open.get(&id).copied().unwrap_or(0),
                    waiting_count: Some(
                        open.get(&id).copied().unwrap_or(0) + owner.get(&id).copied().unwrap_or(0),
                    ),
                    member_count: Some(members.get(&id).copied().unwrap_or(0)),
                    orphaned_count: Some(orphaned.get(&id).copied().unwrap_or(0)),
                })
            })
            .collect()
    }

    // --- helpers inside a transaction

    async fn get_in(tx: &mut Tx<ServerEvent>, id: &str) -> Result<Option<Project>, AwmError> {
        repo::get(tx.conn(), id).await?.map(to_project).transpose()
    }

    pub(crate) async fn must_get_in(
        tx: &mut Tx<ServerEvent>,
        id: &str,
    ) -> Result<Project, AwmError> {
        Self::get_in(tx, id)
            .await?
            .ok_or_else(|| AwmError::not_found("Project", id, None))
    }

    /// The project whose stored `repo_url` is the same repository as `repo_url` (any remote form, case-insensitive),
    /// other than `except_id`. Projects are few, so this scans them in memory.
    async fn find_by_repo_url(
        tx: &mut Tx<ServerEvent>,
        repo_url: &str,
        except_id: Option<&str>,
    ) -> Result<Option<Project>, AwmError> {
        let hit = repo::repo_urls(tx.conn())
            .await?
            .into_iter()
            .find(|(id, url)| {
                Some(id.as_str()) != except_id && same_repo_url(Some(url), Some(repo_url))
            });
        match hit {
            Some((id, _)) => Self::get_in(tx, &id).await,
            None => Ok(None),
        }
    }

    /// A repository identifies one project (CONTRACT "Project identity"): 409 when another project already has it.
    async fn assert_repo_url_free(
        tx: &mut Tx<ServerEvent>,
        repo_url: Option<&str>,
        except_id: Option<&str>,
    ) -> Result<(), AwmError> {
        let Some(url) = repo_url.filter(|u| !u.is_empty()) else {
            return Ok(());
        };
        if let Some(other) = Self::find_by_repo_url(tx, url, except_id).await? {
            return Err(AwmError::Conflict(format!(
                "Repository already linked to project \"{}\": {url}",
                other.name
            )));
        }
        Ok(())
    }

    fn key_taken(key: &str) -> AwmError {
        AwmError::Conflict(format!("Project key already exists: {key}"))
    }

    /// `AccessService.canSeeProject` for the request's user (access.ts `canSee`); false for an unknown project.
    async fn can_see_project(tx: &mut Tx<ServerEvent>, project_id: &str) -> Result<bool, AwmError> {
        let Some(visibility) = repo::visibility(tx.conn(), project_id).await? else {
            return Ok(false);
        };
        let Some(u) = current_user() else {
            return Ok(true);
        };
        if u.project_scope
            .as_ref()
            .is_some_and(|s| !s.iter().any(|p| p == project_id))
        {
            return Ok(false);
        }
        if u.role == UserRole::Admin || visibility == "open" {
            return Ok(true);
        }
        Ok(repo::is_member(tx.conn(), project_id, &u.id).await?)
    }

    /// `AccessService.addCreator` for a new project: the request's named user becomes owner (a viewer a member).
    async fn add_creator(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        actor: &Actor,
    ) -> Result<(), AwmError> {
        let Some(u) = current_user() else {
            return Ok(());
        };
        let Some((name, role, deactivated)) = repo::user(tx.conn(), &u.id).await? else {
            return Ok(());
        };
        if deactivated {
            return Ok(());
        }
        let role = if role == "viewer" { "member" } else { "owner" };
        repo::insert_member(tx.conn(), project_id, &u.id, role, &now()).await?;
        let input = RecordActivityInput {
            agent_id: actor.agent_id.clone(),
            ..RecordActivityInput::new(
                project_id,
                ActivityType::ProjectMemberAdded,
                payload(json!({"userId": u.id, "userName": name, "role": role})),
            )
        };
        self.activity.record(tx, input, Default::default()).await?;
        project_changed(tx, project_id);
        Ok(())
    }

    async fn record(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        agent_id: Option<String>,
        t: ActivityType,
        p: Value,
    ) -> Result<(), AwmError> {
        let input = RecordActivityInput {
            agent_id,
            ..RecordActivityInput::new(project_id, t, payload(p))
        };
        self.activity.record(tx, input, Default::default()).await?;
        Ok(())
    }

    // --- create

    /// Creates a project (name unique case-insensitively; an explicit `key` must be free, else one is derived from the
    /// name). Records `project.created`; a named creator becomes owner; emits `project.changed`.
    pub async fn create(
        &self,
        input: CreateProjectInput,
        actor: &Actor,
    ) -> Result<Project, AwmError> {
        let (this, actor) = (self.clone(), actor.clone());
        self.ctx
            .mutate(|tx| Box::pin(async move { this.create_in(tx, input, &actor).await }))
            .await
    }

    /// `create` inside the caller's transaction.
    pub async fn create_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        input: CreateProjectInput,
        actor: &Actor,
    ) -> Result<Project, AwmError> {
        if repo::get_by_name(tx.conn(), &input.name).await?.is_some() {
            return Err(AwmError::Conflict(format!(
                "Project name already exists: {}",
                input.name
            )));
        }
        // CONTRACT "Task keys": an explicit key must be free; otherwise one is derived from the name.
        if let Some(k) = &input.key
            && repo::get_by_key(tx.conn(), k).await?.is_some()
        {
            return Err(Self::key_taken(k));
        }
        let key = match &input.key {
            Some(k) => k.clone(),
            None => derive_project_key(&input.name, repo::keys(tx.conn()).await?),
        };
        let repo_url = input
            .repo_url
            .as_deref()
            .filter(|u| !u.is_empty())
            .map(normalize_repo_url);
        Self::assert_repo_url_free(tx, repo_url.as_deref(), None).await?;
        let ts = now();
        let row = ProjectsRow {
            id: new_id(),
            name: input.name,
            root_path: input.root_path,
            description: input.description,
            created_at: ts.clone(),
            updated_at: ts,
            repo_url,
            definition_of_done: to_json!(&default_definition_of_done()),
            github_repo: input.github_repo,
            agent_cleanup: to_json!(&DEFAULT_AGENT_CLEANUP),
            review_required: false,
            wip_limit: 0,
            root_paths: "[]".into(),
            key: Some(key),
            next_task_number: 1,
            visibility: "open".into(),
            pr_merge_action: "none".into(),
            pr_key_match: true,
            pr_sync_etag: None,
            gates: to_json!(&default_project_gates()),
            require_criteria: false,
            auto_resume: to_json!(&DEFAULT_AUTO_RESUME),
            budget_usd: None,
            tool_trace: false,
            owner_away: None,
        };
        repo::insert(tx.conn(), &row).await?;
        let project = to_project(row)?;
        self.record(
            tx,
            &project.id,
            actor.agent_id.clone(),
            ActivityType::ProjectCreated,
            json!({"name": project.name}),
        )
        .await?;
        // A named creator becomes the owner (CONTRACT "Project access"); anonymous creation adds no member.
        self.add_creator(tx, &project.id, actor).await?;
        project_changed(tx, &project.id);
        Ok(project)
    }

    // --- update

    /// Applies `input` (only the fields that differ; none = no-op, no activity, no event). Records `project.updated`
    /// `{changed: [..]}` and emits `project.changed`.
    pub async fn update(
        &self,
        id: &str,
        input: UpdateProjectInput,
        actor: &Actor,
        opts: UpdateOpts,
    ) -> Result<Project, AwmError> {
        let (this, id, actor) = (self.clone(), id.to_string(), actor.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move { this.update_in(tx, &id, input, &actor, opts).await })
            })
            .await
    }

    /// `update` inside the caller's transaction.
    pub async fn update_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        id: &str,
        input: UpdateProjectInput,
        actor: &Actor,
        opts: UpdateOpts,
    ) -> Result<Project, AwmError> {
        let cur = Self::must_get_in(tx, id).await?;
        let mut next = cur.clone();
        let mut changed: Vec<&str> = Vec::new();
        if let Some(name) = &input.name
            && *name != cur.name
        {
            if let Some(o) = repo::get_by_name(tx.conn(), name).await?
                && o.id != id
            {
                return Err(AwmError::Conflict(format!(
                    "Project name already exists: {name}"
                )));
            }
            next.name = name.clone();
            changed.push("name");
        }
        // A new key changes every task key of the project; the old keys stop resolving (CONTRACT "Task keys").
        if let Some(key) = &input.key
            && Some(key) != cur.key.as_ref()
        {
            if let Some(o) = repo::get_by_key(tx.conn(), key).await?
                && o.id != id
            {
                return Err(Self::key_taken(key));
            }
            next.key = Some(key.clone());
            changed.push("key");
        }
        let mut root_changed = false;
        if let Some(rp) = &input.root_path
            && *rp != cur.root_path
        {
            next.root_path = rp.clone();
            root_changed = true;
            changed.push("rootPath");
        }
        // A new primary that was one of the other roots leaves that list (the old primary is not kept).
        if input.root_paths.is_some() || root_changed {
            let src = input.root_paths.as_ref().unwrap_or(&cur.root_paths);
            let clean = clean_root_paths(src, next.root_path.as_deref());
            if clean != cur.root_paths {
                next.root_paths = clean;
                changed.push("rootPaths");
            }
        }
        if let Some(ru) = &input.repo_url {
            let url = ru
                .as_deref()
                .filter(|u| !u.is_empty())
                .map(normalize_repo_url);
            if url != cur.repo_url {
                Self::assert_repo_url_free(tx, url.as_deref(), Some(id)).await?;
                next.repo_url = url;
                changed.push("repoUrl");
            }
        }
        if let Some(g) = &input.github_repo
            && *g != cur.github_repo
        {
            next.github_repo = g.clone();
            changed.push("githubRepo");
        }
        if let Some(d) = &input.description
            && *d != cur.description
        {
            next.description = d.clone();
            changed.push("description");
        }
        if let Some(items) = &input.definition_of_done {
            let dod = build_definition_of_done(&cur.definition_of_done, items);
            if dod != cur.definition_of_done {
                next.definition_of_done = dod;
                changed.push("definitionOfDone");
            }
        }
        if let Some(p) = &input.agent_cleanup {
            // Merged: omitted fields keep their value (CONTRACT "Agent cleanup").
            let c = cur.agent_cleanup;
            let merged = AgentCleanup {
                enabled: p.enabled.unwrap_or(c.enabled),
                idle_minutes: p.idle_minutes.unwrap_or(c.idle_minutes),
                on_task_done: p.on_task_done.unwrap_or(c.on_task_done),
            };
            if merged != c {
                next.agent_cleanup = merged;
                changed.push("agentCleanup");
            }
        }
        if let Some(p) = &input.auto_resume {
            let c = cur.auto_resume;
            let merged = AutoResumeSettings {
                enabled: p.enabled.unwrap_or(c.enabled),
                delay_min: p.delay_min.unwrap_or(c.delay_min),
                max_attempts: p.max_attempts.unwrap_or(c.max_attempts),
            };
            if merged != c {
                next.auto_resume = merged;
                changed.push("autoResume");
            }
        }
        if let Some(n) = input.wip_limit
            && n != cur.wip_limit
        {
            next.wip_limit = n;
            changed.push("wipLimit");
        }
        if let Some(b) = input.review_required
            && b != cur.review_required
        {
            next.review_required = b;
            changed.push("reviewRequired");
        }
        if let Some(b) = input.require_criteria
            && b != cur.require_criteria
        {
            next.require_criteria = b;
            changed.push("requireCriteria");
        }
        if let Some(b) = input.pr_key_match
            && b != cur.pr_key_match
        {
            next.pr_key_match = b;
            changed.push("prKeyMatch");
        }
        if let Some(b) = input.tool_trace
            && Some(b) != cur.tool_trace
        {
            next.tool_trace = Some(b);
            changed.push("toolTrace");
        }
        if let Some(b) = &input.budget_usd
            && *b != cur.budget_usd
        {
            next.budget_usd = *b;
            changed.push("budgetUsd");
        }
        if let Some(o) = &input.owner_away {
            // An agent must not switch its own questions to "answered with my recommendation".
            if actor.is_agent() || opts.agent_request {
                return Err(AwmError::Forbidden(OWNER_AWAY_FORBIDDEN.into()));
            }
            if *o != cur.owner_away {
                next.owner_away = o.clone();
                changed.push("ownerAway");
            }
        }
        if let Some(a) = input.pr_merge_action
            && a != cur.pr_merge_action
        {
            // `in_review` needs the review gate (after this update); `done` under the gate is applied as in_review.
            if a == PrMergeAction::InReview && !next.review_required {
                return Err(AwmError::Conflict(PR_MERGE_IN_REVIEW_OFF_MESSAGE.into()));
            }
            next.pr_merge_action = a;
            changed.push("prMergeAction");
        }
        if let Some(p) = &input.gates {
            // Merged: omitted fields keep their value, arrays replace (CONTRACT "Gates").
            let mut g: ProjectGates = cur.gates.clone();
            if let Some(v) = p.enabled {
                g.enabled = v;
            }
            if let Some(v) = p.mode {
                g.mode = v;
            }
            if let Some(v) = &p.steps {
                g.steps = v.clone();
            }
            if let Some(v) = &p.base_branch {
                g.base_branch = v.clone();
            }
            if let Some(v) = p.max_lines {
                g.max_lines = v;
            }
            if let Some(v) = p.max_files {
                g.max_files = v;
            }
            if let Some(v) = &p.ignore_paths {
                g.ignore_paths = v.clone();
            }
            if let Some(v) = &p.protected_paths {
                g.protected_paths = v.clone();
            }
            if let Some(v) = p.require_test_change {
                g.require_test_change = v;
            }
            if let Some(v) = &p.test_path_patterns {
                g.test_path_patterns = v.clone();
            }
            if let Some(v) = &p.build_command {
                g.build_command = v.clone();
            }
            if let Some(v) = &p.test_command {
                g.test_command = v.clone();
            }
            if let Some(v) = p.command_timeout_sec {
                g.command_timeout_sec = v;
            }
            if let Some(v) = &p.review {
                g.review = Some(v.clone());
            }
            let commands_changed = g.build_command != cur.gates.build_command
                || g.test_command != cur.gates.test_command;
            if commands_changed && !can_change_gate_commands(actor, opts) {
                return Err(AwmError::Forbidden(GATE_COMMANDS_FORBIDDEN.into()));
            }
            if g != cur.gates {
                next.gates = g;
                changed.push("gates");
            }
        }
        if changed.is_empty() {
            return Ok(cur);
        }
        next.updated_at = now();
        let mut row = repo::get(tx.conn(), id)
            .await?
            .ok_or_else(|| AwmError::not_found("Project", id, None))?;
        fill_row(&mut row, &next)?;
        row.updated_at = next.updated_at.clone();
        repo::update(tx.conn(), &row).await?;
        self.record(
            tx,
            id,
            actor.agent_id.clone(),
            ActivityType::ProjectUpdated,
            json!({"changed": changed}),
        )
        .await?;
        project_changed(tx, id);
        Self::must_get_in(tx, id).await
    }

    // --- resolve

    /// The project an agent or worker registers into (CONTRACT "Project identity"), in one transaction:
    /// 1. with a parseable `repo_url`, the project linked to that repository, whatever its name;
    /// 2. else the project named `name`; when it has no `repo_url` the canonical one is stored;
    /// 3. else a new project `name` with the canonical `repo_url`.
    ///
    /// On the project found, `root_path` is filled in when missing, a non-absolute one is repaired by an absolute one,
    /// and an absolute one outside every known root is added to `root_paths` while there is room. A project the
    /// request user cannot see is Forbidden.
    pub async fn resolve_project(&self, input: ProjectIdentityInput) -> Result<Project, AwmError> {
        let this = self.clone();
        self.ctx
            .mutate(|tx| Box::pin(async move { this.resolve_project_in(tx, input).await }))
            .await
    }

    /// `resolve_project` inside the caller's transaction (`agents.register`).
    pub async fn resolve_project_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        input: ProjectIdentityInput,
    ) -> Result<Project, AwmError> {
        let ProjectIdentityInput {
            name,
            root_path,
            repo_url,
        } = input;
        let root_path = root_path.filter(|r| !r.is_empty());
        let canonical = canonical_repo_url(repo_url.as_deref());
        let by_repo = match &canonical {
            Some(c) => Self::find_by_repo_url(tx, c, None).await?,
            None => None,
        };
        let found_by_repo = by_repo.is_some();
        let existing = match by_repo {
            Some(p) => Some(p),
            None => repo::get_by_name(tx.conn(), &name)
                .await?
                .map(to_project)
                .transpose()?,
        };
        let Some(existing) = existing else {
            let create = CreateProjectInput {
                name,
                key: None,
                root_path,
                repo_url: canonical,
                github_repo: None,
                description: None,
            };
            return self.create_in(tx, create, &Actor::default()).await;
        };
        if !Self::can_see_project(tx, &existing.id).await? {
            let shown = if found_by_repo { &existing.name } else { &name };
            return Err(AwmError::Forbidden(format!(
                "No access to project \"{shown}\"; ask a project owner or an admin to add you"
            )));
        }
        let mut patch = empty_update();
        if let Some(rp) = &root_path {
            let existing_root = existing.root_path.as_deref().filter(|r| !r.is_empty());
            if existing_root.is_none()
                || (is_absolute_path(rp) && !existing_root.is_some_and(is_absolute_path))
            {
                patch.root_path = Some(Some(rp.clone()));
            } else if is_absolute_path(rp)
                && existing.root_paths.len() < ROOT_PATHS_MAX
                && !project_roots(&existing)
                    .iter()
                    .any(|r| is_under_root(rp, r))
            {
                let mut v = existing.root_paths.clone();
                v.push(js_trim(rp).to_string());
                patch.root_paths = Some(v);
            }
        }
        if canonical.is_some() && existing.repo_url.is_none() {
            patch.repo_url = Some(canonical);
        }
        let patched = self
            .update_in(
                tx,
                &existing.id,
                patch,
                &Actor::default(),
                UpdateOpts::default(),
            )
            .await?;
        self.seed_default_dod(tx, patched).await
    }

    /// `resolve_project` by name only (no repository).
    pub async fn get_or_create_by_name(
        &self,
        name: &str,
        root_path: Option<&str>,
    ) -> Result<Project, AwmError> {
        self.resolve_project(ProjectIdentityInput {
            name: name.into(),
            root_path: root_path.map(Into::into),
            repo_url: None,
        })
        .await
    }

    /// Seeds the default Definition of Done once into a project whose DoD is empty (CONTRACT "Definition of done"):
    /// not when the activity log has a `project.dod_seeded` row or a `project.updated` row that changed
    /// `definitionOfDone` (a cleared DoD stays empty). Records `project.dod_seeded`, emits `project.changed`.
    async fn seed_default_dod(
        &self,
        tx: &mut Tx<ServerEvent>,
        project: Project,
    ) -> Result<Project, AwmError> {
        if !project.definition_of_done.is_empty() {
            return Ok(project);
        }
        let blocked = repo::dod_history(tx.conn(), &project.id)
            .await?
            .into_iter()
            .any(|(t, p)| {
                t == "project.dod_seeded"
                    || serde_json::from_str::<Value>(&p).ok().is_some_and(|v| {
                        v.get("changed")
                            .and_then(Value::as_array)
                            .is_some_and(|a| a.iter().any(|x| x == "definitionOfDone"))
                    })
            });
        if blocked {
            return Ok(project);
        }
        let mut seeded = project;
        seeded.definition_of_done = default_definition_of_done();
        seeded.updated_at = now();
        let mut row = repo::get(tx.conn(), &seeded.id)
            .await?
            .ok_or_else(|| AwmError::not_found("Project", &seeded.id, None))?;
        fill_row(&mut row, &seeded)?;
        row.updated_at = seeded.updated_at.clone();
        repo::update(tx.conn(), &row).await?;
        self.record(
            tx,
            &seeded.id,
            None,
            ActivityType::ProjectDodSeeded,
            json!({"items": DEFAULT_DEFINITION_OF_DONE.len()}),
        )
        .await?;
        project_changed(tx, &seeded.id);
        Self::must_get_in(tx, &seeded.id).await
    }

    // --- notes

    fn notes_of(project_id: &str, row: Option<ProjectNotesRow>) -> ProjectNotes {
        ProjectNotes {
            project_id: project_id.into(),
            notes: row
                .as_ref()
                .filter(|r| !r.text.is_empty())
                .map(|r| r.text.clone()),
            version: row.as_ref().map_or(0, |r| r.version),
            updated_at: row.as_ref().map(|r| r.updated_at.clone()),
            updated_by_name: row.and_then(|r| r.updated_by_name),
        }
    }

    /// NotFound for an unknown project. No row or cleared text: `version` 0 / `notes` None.
    pub async fn get_notes(&self, project_id: &str) -> Result<ProjectNotes, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        if repo::get(&mut c, project_id).await?.is_none() {
            return Err(AwmError::not_found("Project", project_id, None));
        }
        Ok(Self::notes_of(
            project_id,
            repo::notes(&mut c, project_id).await?,
        ))
    }

    /// Replaces or appends to the project's notes (CONTRACT "Project notes"). A stale `base_version` or an append past
    /// PROJECT_NOTES_MAX is a Conflict; an identical replace or an empty append is a no-op (no activity, no event).
    /// Records `project.notes_updated` and emits `project.changed`.
    pub async fn set_notes(
        &self,
        project_id: &str,
        input: SetProjectNotesInput,
        actor: &Actor,
    ) -> Result<ProjectNotes, AwmError> {
        let (project_id, actor, this) = (project_id.to_string(), actor.clone(), self.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move { this.set_notes_in(tx, &project_id, input, &actor).await })
            })
            .await
    }

    async fn set_notes_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        input: SetProjectNotesInput,
        actor: &Actor,
    ) -> Result<ProjectNotes, AwmError> {
        if repo::get(tx.conn(), project_id).await?.is_none() {
            return Err(AwmError::not_found("Project", project_id, None));
        }
        let current = Self::notes_of(project_id, repo::notes(tx.conn(), project_id).await?);
        if let Some(base) = input.base_version
            && base != current.version
        {
            return Err(AwmError::Conflict(format!(
                "Project notes changed (now v{}, you sent baseVersion {base}); re-read with get_project_notes",
                current.version
            )));
        }
        if has_grant_line(&input.text) {
            return Err(AwmError::InvalidInput(
                "Lines starting with OWNER-GRANT are reserved for the server".into(),
            ));
        }
        let append = input.mode == Some(awm_shared::model_a::NotesMode::Append);
        let cur = current.notes.clone().unwrap_or_default();
        let next: String;
        let mut excerpt: Option<String> = None;
        if !append {
            next = js_trim_end(&input.text).to_string();
        } else {
            let added = js_trim(&input.text);
            if added.is_empty() {
                return Ok(current);
            }
            next = if cur.is_empty() {
                added.to_string()
            } else {
                format!("{cur}\n\n{added}")
            };
            excerpt = Some(slice_utf16(added, NOTES_EXCERPT_MAX));
        }
        if utf16_len(&next) > PROJECT_NOTES_MAX {
            return Err(AwmError::Conflict(format!(
                "Project notes would be {} chars (max {PROJECT_NOTES_MAX}); condense them with mode \"replace\"",
                utf16_len(&next)
            )));
        }
        if next == cur {
            return Ok(current);
        }
        let agent = match &actor.agent_id {
            Some(id) => repo::agent(tx.conn(), id).await?,
            None => None,
        };
        let version = current.version + 1;
        let row = ProjectNotesRow {
            project_id: project_id.into(),
            text: next.clone(),
            version,
            updated_by_agent_id: agent.as_ref().map(|a| a.0.clone()),
            updated_by_name: agent.map(|a| a.1),
            updated_at: now(),
        };
        repo::upsert_notes(tx.conn(), &row).await?;
        let mut p = Map::new();
        p.insert(
            "mode".into(),
            json!(if append { "append" } else { "replace" }),
        );
        p.insert("version".into(), json!(version));
        p.insert("length".into(), json!(utf16_len(&next)));
        p.insert("prevLength".into(), json!(utf16_len(&cur)));
        if let Some(e) = excerpt {
            p.insert("excerpt".into(), json!(e));
        }
        self.record(
            tx,
            project_id,
            actor.agent_id.clone(),
            ActivityType::ProjectNotesUpdated,
            Value::Object(p),
        )
        .await?;
        project_changed(tx, project_id);
        Ok(ProjectNotes {
            project_id: project_id.into(),
            notes: if next.is_empty() { None } else { Some(next) },
            version,
            updated_at: Some(row.updated_at),
            updated_by_name: row.updated_by_name,
        })
    }

    // --- delete

    /// Deletes an empty project with every row that names it, and emits `project.deleted {projectId}`. NotFound when
    /// unknown or hidden from the request's user; Forbidden for an agent or a user who may not manage it (`access`
    /// `assert_manage`: admin, owner or the anonymous local owner); Conflict naming what is left when it has a task that is not in the
    /// trash (archived ones count), project notes or a decision of any status. Trashed tasks go with it. No activity
    /// row (the log goes too), only a server log line. Irreversible.
    pub async fn delete(&self, project_id: &str, actor: &Actor) -> Result<(), AwmError> {
        let (id, is_agent) = (project_id.to_string(), actor.is_agent());
        let access = self.access.clone();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    access.assert_manage(tx.conn(), &id, None).await?;
                    if is_agent {
                        return Err(AwmError::Forbidden("Agents cannot delete projects".into()));
                    }
                    let project = Self::must_get_in(tx, &id).await?;
                    let (tasks, archived, decisions) =
                        repo::delete_blockers(tx.conn(), &id).await?;
                    let notes = Self::notes_of(&id, repo::notes(tx.conn(), &id).await?).notes;
                    let mut left = Vec::new();
                    if tasks > 0 {
                        left.push(format!("tasks ({tasks}, {archived} of them archived)"));
                    }
                    if notes.is_some() {
                        left.push("project notes".to_string());
                    }
                    if decisions > 0 {
                        left.push(format!("decisions ({decisions})"));
                    }
                    if !left.is_empty() {
                        return Err(AwmError::Conflict(format!(
                            "Project \"{}\" is not empty, it still has: {}",
                            project.name,
                            left.join(", ")
                        )));
                    }
                    repo::delete(tx.conn(), &id).await?;
                    tx.emit(ServerEvent::new(ServerEventType::ProjectDeleted, &id));
                    let user = current_user().map(|u| u.name);
                    tx.after_commit(move || {
                        logger("server").info(
                            "project deleted",
                            json!({"projectId": id, "name": project.name, "user": user}),
                        );
                    });
                    Ok(())
                })
            })
            .await
    }
}

fn empty_counts() -> TaskCounts {
    TaskCounts {
        total: 0,
        todo: 0,
        in_progress: 0,
        done: 0,
        blocked: 0,
        in_review: 0,
    }
}

#[cfg(test)]
mod tests;
