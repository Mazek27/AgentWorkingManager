//! Port of `packages/server/src/services/decisions.ts`: the decision log (CONTRACT "Decision log"): per-project ADRs
//! numbered 1, 2, ... in creation order (the number is assigned inside the create transaction, the unique index backs
//! it). Agents propose (`propose_decision`); the human accepts or rejects proposals, records decisions directly and
//! supersedes accepted ones by accepting a decision that names them in `supersedes_id`. Every mutation records
//! `decision.*` activity (`task_id` = the decision's task) and emits `decision.changed {projectId}` after commit.
//! SQL lives in `awm_db::repo::decisions`.
//!
//! The accepted decisions also appear in the `register` result: [`DecisionsService::register_short`] builds the
//! `project_notes` / `decisions` part of the agents service's `RegisterTail` (wiring: see the ticket report).

use super::access::AccessService;
use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::agents::AgentsService;
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::projects::{ProjectsService, utc_after};
use super::request_user::{current_user, human_user_columns};
use crate::errors::{AwmError, DELETED_TASK_HINT};
use crate::util::{new_id, now};
use awm_db::Tx;
use awm_db::repo::decisions as repo;
use awm_db::rows::{DecisionVotesRow, DecisionsRow};
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_a::{ActivityType, PROJECT_NOTES_SHORT_MAX, ProjectNotesShort};
use awm_shared::model_b::{
    CreateDecisionInput, CreateDecisionStatus, CreateGrantInput, DECISION_LINE_MAX,
    DECISIONS_SHORT_MIN, Decision, DecisionGrant, DecisionStatus, DecisionVerdict, DecisionVote,
    DecisionVoteCounts, DecisionVoter, GrantFilter, ListDecisionsQuery, ProjectDecisionsShort,
    ProposeDecisionInput, UpdateDecisionInput,
};
use awm_shared::model_d::{ServerEvent, ServerEventType};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::Arc;

// --- shared helpers (STAND-IN: not in `awm-shared` yet; they belong next to `shortenProjectNotes` there)

/// `ADR-<number>` (`decisionLabel`).
pub fn decision_label(number: i64) -> String {
    format!("ADR-{number}")
}

/// JS `text.length > max ? text.slice(0, max - 1) + '…' : text` over UTF-16 units.
fn clip_utf16(text: &str, max: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() <= max {
        return text.to_string();
    }
    format!(
        "{}…",
        String::from_utf16_lossy(&units[..max.saturating_sub(1)])
    )
}

/// The register_agent line of one accepted decision: `ADR-<n> <title>: <decision>` (whitespace collapsed, clipped).
pub fn decision_line(number: i64, title: &str, decision: &str) -> String {
    one_line(&format!("{} {title}: {decision}", decision_label(number)))
}

fn one_line(text: &str) -> String {
    clip_utf16(&collapse(text), DECISION_LINE_MAX)
}

fn collapse(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Start of a live grant's register_agent line. No other line can have it: those begin `ADR-<n> `.
pub const GRANT_MARKER: &str = "OWNER-GRANT";

const LINE_BREAKS: [char; 5] = ['\n', '\r', '\u{85}', '\u{2028}', '\u{2029}'];

/// Whether `line` could read as a grant line: the marker after any punctuation, spaces or invisible characters.
fn looks_like_grant(line: &str) -> bool {
    line.trim_start_matches(|c: char| !c.is_alphanumeric())
        .get(..GRANT_MARKER.len())
        .is_some_and(|s| s.eq_ignore_ascii_case(GRANT_MARKER))
}

/// Whether agent-written `text` has a line that imitates a grant line.
pub fn has_grant_line(text: &str) -> bool {
    text.split(LINE_BREAKS).any(looks_like_grant)
}

/// Quotes (`> `) such lines of agent-written text that is shown next to the decisions.
pub fn quote_grant_lines(text: &str) -> String {
    text.split_inclusive(LINE_BREAKS)
        .map(|l| {
            let quote = if looks_like_grant(l) { "> " } else { "" };
            format!("{quote}{l}")
        })
        .collect()
}

/// A live grant's register_agent line, from its structured fields only. The limits are whole or the line says that they
/// are missing: a clipped limit would read as a wider consent.
fn grant_line(number: i64, topic: &str, until: &str, limits: Option<&str>) -> String {
    let head = collapse(&format!(
        "{GRANT_MARKER} topic={topic} until {until} {}",
        decision_label(number)
    ));
    let full = collapse(&format!("{head} limits: {}", limits.unwrap_or("none")));
    if full.encode_utf16().count() <= DECISION_LINE_MAX {
        full
    } else {
        format!("{head} LIMITS TRUNCATED: call ask_human with this topic before acting")
    }
}

/// The title prefix of the grants the server writes; agents and ordinary decisions may not use it.
fn assert_title_not_reserved(title: &str) -> Result<(), AwmError> {
    let start = title.trim_start().get(..6);
    if start.is_some_and(|s| s.eq_ignore_ascii_case("grant:")) {
        return Err(AwmError::InvalidInput(
            "The title prefix \"Grant:\" is reserved for owner grants".into(),
        ));
    }
    Ok(())
}

/// `shortenProjectNotes`: at most `max` UTF-16 units, cut at a line break in the last third when there is one.
/// shortcut: a cut inside a surrogate pair yields U+FFFD instead of JS's lone surrogate.
pub fn shorten_project_notes(text: &str, max: usize) -> (String, bool) {
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() <= max {
        return (text.to_string(), false);
    }
    let nl = units[..max.min(units.len())].iter().rposition(|&c| c == 10);
    let cut = nl.filter(|n| n * 3 >= max * 2).unwrap_or(max);
    (
        String::from_utf16_lossy(&units[..cut])
            .trim_end()
            .to_string(),
        true,
    )
}

/// Result of [`shorten_notes_and_decisions`]: `(text, truncated)` of each part.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotesAndDecisionsShort {
    pub notes: Option<(String, bool)>,
    pub decisions: Option<(String, bool)>,
}

/// `shortenNotesAndDecisions`: register_agent's combined short form of the project notes and the accepted decisions:
/// together at most `max` chars. Both fit: both whole. Otherwise the decisions get what the notes leave, but at least
/// DECISIONS_SHORT_MIN (or all they need when less), and the notes get the rest. Decision lines are taken whole, in
/// the given order (newest first), while they fit.
pub fn shorten_notes_and_decisions(
    notes: Option<&str>,
    lines: &[String],
    max: usize,
) -> NotesAndDecisionsShort {
    let units = |s: &str| s.encode_utf16().count();
    let notes_text = notes.filter(|n| !n.is_empty());
    let mut decisions = None;
    if !lines.is_empty() {
        let full = units(&lines.join("\n"));
        let budget = full.min(
            max.saturating_sub(notes_text.map_or(0, units))
                .max(DECISIONS_SHORT_MIN),
        );
        let (mut shown, mut used) = (Vec::new(), 0);
        for line in lines {
            let cost = units(line) + usize::from(!shown.is_empty());
            if used + cost > budget {
                break;
            }
            shown.push(line.as_str());
            used += cost;
        }
        decisions = Some((shown.join("\n"), shown.len() < lines.len()));
    }
    let notes_budget = max.saturating_sub(decisions.as_ref().map_or(0, |d| units(&d.0)));
    NotesAndDecisionsShort {
        notes: notes_text.map(|n| shorten_project_notes(n, notes_budget)),
        decisions,
    }
}

// --- the service

fn obj(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

macro_rules! parse_enum {
    ($s:expr) => {
        serde_json::from_value(Value::String($s.to_string()))
            .map_err(|e| AwmError::Internal(format!("bad stored value {:?}: {e}", $s)))
    };
}

fn status_str(s: DecisionStatus) -> &'static str {
    match s {
        DecisionStatus::Proposed => "proposed",
        DecisionStatus::Accepted => "accepted",
        DecisionStatus::Rejected => "rejected",
        DecisionStatus::Superseded => "superseded",
    }
}

fn vote_str(v: DecisionVote) -> &'static str {
    match v {
        DecisionVote::For => "for",
        DecisionVote::Against => "against",
    }
}

/// `''` (after the schema's trim) clears an optional text.
fn or_null(s: Option<&str>) -> Option<String> {
    s.filter(|s| !s.is_empty()).map(str::to_string)
}

/// A decision row with the title of its task.
#[derive(Debug, Clone)]
struct Row {
    r: DecisionsRow,
    task_title: Option<String>,
}

/// Who a vote is cast as: the agent, else the request's user, else the anonymous UI owner (`user` / `ui`, no name).
struct Voter {
    kind: &'static str,
    id: String,
    name: Option<String>,
}

async fn voter_of(conn: &mut SqliteConnection, actor: &Actor) -> Result<Voter, AwmError> {
    if let Some(id) = &actor.agent_id {
        let name = awm_db::repo::activity::agent_name(conn, id).await?;
        return Ok(Voter {
            kind: "agent",
            id: id.clone(),
            name,
        });
    }
    Ok(match current_user() {
        Some(u) => Voter {
            kind: "user",
            id: u.id,
            name: Some(u.name),
        },
        None => Voter {
            kind: "user",
            id: "ui".into(),
            name: None,
        },
    })
}

async fn rows_of(conn: &mut SqliteConnection, project_id: &str) -> Result<Vec<Row>, AwmError> {
    let titles: HashMap<String, String> = repo::task_titles(conn, project_id)
        .await?
        .into_iter()
        .collect();
    Ok(repo::list(conn, project_id)
        .await?
        .into_iter()
        .map(|r| Row {
            task_title: r.task_id.as_ref().and_then(|t| titles.get(t).cloned()),
            r,
        })
        .collect())
}

async fn row_of(conn: &mut SqliteConnection, id: &str) -> Result<Option<Row>, AwmError> {
    let Some(r) = repo::find(conn, id).await? else {
        return Ok(None);
    };
    let task_title = match &r.task_id {
        Some(t) => awm_db::repo::activity::task_title(conn, t).await?,
        None => None,
    };
    Ok(Some(Row { r, task_title }))
}

/// Adds the numbers of the superseded / superseding decisions (`all` = every decision of the project) and the votes.
async fn enrich(
    conn: &mut SqliteConnection,
    rows: &[Row],
    all: &[Row],
    actor: &Actor,
) -> Result<Vec<Decision>, AwmError> {
    let Some(first) = rows.first() else {
        return Ok(Vec::new());
    };
    let project_id = first.r.project_id.clone();
    let mut counts: HashMap<String, (i64, i64)> = HashMap::new();
    for (id, vote, n) in repo::vote_counts(conn, &project_id).await? {
        let c = counts.entry(id).or_default();
        if vote == "for" {
            c.0 = n;
        } else {
            c.1 = n;
        }
    }
    let me = voter_of(conn, actor).await?;
    let mine: HashMap<String, String> = repo::votes_of_voter(conn, &project_id, me.kind, &me.id)
        .await?
        .into_iter()
        .collect();
    let by_id: HashMap<&str, &Row> = all.iter().map(|d| (d.r.id.as_str(), d)).collect();
    // Only an accepted or superseded decision has actually replaced its target.
    let mut superseded_by: HashMap<&str, &Row> = HashMap::new();
    for d in all {
        if let Some(t) = &d.r.supersedes_id
            && (d.r.status == "accepted" || d.r.status == "superseded")
        {
            superseded_by.insert(t.as_str(), d);
        }
    }
    let ts = now();
    rows.iter()
        .map(|d| {
            let r = &d.r;
            let by = (r.status == "superseded")
                .then(|| superseded_by.get(r.id.as_str()).copied())
                .flatten();
            let (f, a) = counts.get(&r.id).copied().unwrap_or_default();
            Ok(Decision {
                id: r.id.clone(),
                project_id: r.project_id.clone(),
                number: r.number,
                title: r.title.clone(),
                context: r.context.clone(),
                decision: r.decision.clone(),
                consequences: r.consequences.clone(),
                status: parse_enum!(&r.status)?,
                supersedes_id: r.supersedes_id.clone(),
                supersedes_number: r
                    .supersedes_id
                    .as_deref()
                    .and_then(|s| by_id.get(s))
                    .map(|t| t.r.number),
                superseded_by_id: by.map(|b| b.r.id.clone()),
                superseded_by_number: by.map(|b| b.r.number),
                task_id: r.task_id.clone(),
                task_title: d.task_title.clone(),
                agent_id: r.agent_id.clone(),
                agent_name: r.agent_name.clone(),
                user_id: r.user_id.clone(),
                user_name: r.user_name.clone(),
                created_at: r.created_at.clone(),
                updated_at: r.updated_at.clone(),
                decided_at: r.decided_at.clone(),
                votes: DecisionVoteCounts {
                    for_: f,
                    against: a,
                    mine: mine.get(&r.id).map(|v| parse_enum!(v)).transpose()?,
                },
                grant: match (&r.topic, &r.valid_until) {
                    (Some(topic), Some(valid_until)) => Some(DecisionGrant {
                        topic: topic.clone(),
                        limits: r.limits.clone(),
                        valid_until: valid_until.clone(),
                        revoked_at: r.revoked_at.clone(),
                        live: is_live_grant(r, &ts),
                    }),
                    _ => None,
                },
            })
        })
        .collect()
}

async fn get_on(
    conn: &mut SqliteConnection,
    id: &str,
    actor: &Actor,
) -> Result<Option<Decision>, AwmError> {
    let Some(row) = row_of(conn, id).await? else {
        return Ok(None);
    };
    let all = rows_of(conn, &row.r.project_id).await?;
    Ok(enrich(conn, &[row], &all, actor).await?.pop())
}

async fn must_get_on(
    conn: &mut SqliteConnection,
    id: &str,
    actor: &Actor,
) -> Result<Decision, AwmError> {
    get_on(conn, id, actor)
        .await?
        .ok_or_else(|| AwmError::not_found("Decision", id, None))
}

/// A decision of the project by id; NotFound for an unknown id or one of another project.
async fn must_get_row_in(
    conn: &mut SqliteConnection,
    project_id: &str,
    id: &str,
) -> Result<DecisionsRow, AwmError> {
    match repo::find(conn, id).await? {
        Some(r) if r.project_id == project_id => Ok(r),
        _ => Err(AwmError::not_found("Decision", id, None)),
    }
}

/// NotFound for a missing / deleted task, Conflict for a task of another project (`mustGetLiveTaskRef`, STAND-IN
/// task_queries, AWM-728).
async fn assert_task_in(
    conn: &mut SqliteConnection,
    project_id: &str,
    task_id: &str,
) -> Result<(), AwmError> {
    match repo::task_ref(conn, task_id).await? {
        None => Err(AwmError::not_found("Task", task_id, None)),
        Some((_, Some(_))) => Err(AwmError::not_found(
            "Task",
            task_id,
            Some(DELETED_TASK_HINT),
        )),
        Some((p, None)) if p != project_id => Err(AwmError::Conflict(format!(
            "Task {task_id} belongs to another project"
        ))),
        Some(_) => Ok(()),
    }
}

/// Conflict unless `target` is accepted (only an accepted decision can be superseded).
fn assert_supersedable(target: &DecisionsRow) -> Result<(), AwmError> {
    if target.status != "accepted" {
        return Err(AwmError::Conflict(format!(
            "{} is {}; only an accepted decision can be superseded",
            decision_label(target.number),
            target.status
        )));
    }
    Ok(())
}

/// Message of the 403 for a grant write by anyone but the owner (CONTRACT "Standing grants").
pub const GRANT_FORBIDDEN: &str =
    "Only a human who owns the project (or an admin) can create, change or revoke a grant";

/// Whether the decision is a grant that is accepted, not revoked and not expired at `now`.
fn is_live_grant(r: &DecisionsRow, now: &str) -> bool {
    r.topic.is_some()
        && r.status == "accepted"
        && r.revoked_at.is_none()
        && r.valid_until.as_deref().is_some_and(|u| utc_after(u, now))
}

/// The live grant on exactly `topic` in the project, inside the caller's transaction.
pub async fn live_grant_in(
    conn: &mut SqliteConnection,
    project_id: &str,
    topic: &str,
) -> Result<Option<Decision>, AwmError> {
    let ts = now();
    let row = repo::accepted(conn, project_id)
        .await?
        .into_iter()
        .find(|r| r.topic.as_deref() == Some(topic.trim()) && is_live_grant(r, &ts));
    match row {
        Some(r) => get_on(conn, &r.id, &Actor::default()).await,
        None => Ok(None),
    }
}

/// What makes a new decision a grant.
struct NewGrant {
    topic: String,
    limits: Option<String>,
    valid_until: String,
    question_id: Option<String>,
}

fn brief(d: &DecisionsRow) -> Map<String, Value> {
    obj(json!({ "decisionId": d.id, "number": d.number, "title": d.title }))
}

fn changed_event(project_id: &str) -> ServerEvent {
    ServerEvent::new(ServerEventType::DecisionChanged, project_id)
}

/// A cheap-clone handle (see the porting recipe).
#[derive(Clone)]
pub struct DecisionsService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    agents: Arc<AgentsService>,
    projects: Arc<ProjectsService>,
    access: Arc<AccessService>,
}

impl Service for DecisionsService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
            projects: svc.get::<ProjectsService>(),
            access: svc.get::<AccessService>(),
        }
    }
}

impl DecisionsService {
    /// Forbidden unless a human who may manage the project (its owner, an admin or the anonymous local owner) acts.
    /// Every write that creates, changes, replaces or revokes a grant passes here. `agent_request`: the REST request
    /// is no human one (it named an agent, even an unknown one, or came from no browser), which `actor` does not show.
    async fn assert_grantor(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        actor: &Actor,
        agent_request: bool,
    ) -> Result<(), AwmError> {
        if actor.is_agent() || agent_request {
            return Err(AwmError::Forbidden(GRANT_FORBIDDEN.into()));
        }
        self.access
            .assert_manage(tx.conn(), project_id, None)
            .await
            .map_err(|e| match e {
                AwmError::Forbidden(_) => AwmError::Forbidden(GRANT_FORBIDDEN.into()),
                e => e,
            })
    }

    async fn record(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        task_id: Option<String>,
        actor: &Actor,
        t: ActivityType,
        payload: Map<String, Value>,
    ) -> Result<(), AwmError> {
        let mut input = RecordActivityInput::new(project_id, t, payload);
        input.task_id = task_id;
        input.agent_id = actor.agent_id.clone();
        self.activity
            .record(tx, input, RecordActivityOptions::default())
            .await?;
        Ok(())
    }

    /// Marks `target` superseded by `by` (inside the caller's transaction).
    async fn supersede(
        &self,
        tx: &mut Tx<ServerEvent>,
        target: &DecisionsRow,
        by: &DecisionsRow,
        actor: &Actor,
        ts: &str,
    ) -> Result<(), AwmError> {
        repo::set_superseded(tx.conn(), &target.id, ts).await?;
        let mut payload = brief(target);
        payload.insert("byId".into(), json!(by.id));
        payload.insert("byNumber".into(), json!(by.number));
        self.record(
            tx,
            &target.project_id,
            target.task_id.clone(),
            actor,
            ActivityType::DecisionSuperseded,
            payload,
        )
        .await
    }

    /// Heartbeat of the acting agent, after the write committed.
    async fn touch(&self, actor: &Actor) -> Result<(), AwmError> {
        if let Some(id) = &actor.agent_id {
            self.agents.touch(id).await?;
        }
        Ok(())
    }

    /// Decisions of the project by number (oldest first), optionally one status / one task's; NotFound for an
    /// unknown project. `actor` decides the `votes.mine` field.
    pub async fn list(
        &self,
        project_id: &str,
        query: &ListDecisionsQuery,
        actor: &Actor,
    ) -> Result<Vec<Decision>, AwmError> {
        self.projects.must_get(project_id).await?;
        let mut c = self.ctx.db.pool().acquire().await?;
        let all = rows_of(&mut c, project_id).await?;
        let ts = now();
        let rows: Vec<Row> = all
            .iter()
            .filter(|d| {
                query.status.is_none_or(|s| d.r.status == status_str(s))
                    && query
                        .task_id
                        .as_ref()
                        .is_none_or(|t| d.r.task_id.as_ref() == Some(t))
                    && match query.grants {
                        None => true,
                        Some(GrantFilter::All) => d.r.topic.is_some(),
                        Some(GrantFilter::Live) => is_live_grant(&d.r, &ts),
                    }
            })
            .cloned()
            .collect();
        enrich(&mut c, &rows, &all, actor).await
    }

    pub async fn get(&self, id: &str, actor: &Actor) -> Result<Option<Decision>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        get_on(&mut c, id, actor).await
    }

    pub async fn must_get(&self, id: &str, actor: &Actor) -> Result<Decision, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        must_get_on(&mut c, id, actor).await
    }

    /// REST create (the human, or an agent via `x-awm-agent-id`): `proposed` by default, `accepted` records it decided
    /// (and supersedes `supersedes_id` at once). Unknown task / superseded decision: NotFound; a task of another
    /// project or a superseded decision that is not accepted: Conflict. Replacing a grant: see `assert_grantor`.
    pub async fn create(
        &self,
        project_id: &str,
        input: CreateDecisionInput,
        actor: &Actor,
        agent_request: bool,
    ) -> Result<Decision, AwmError> {
        let (this, pid, actor_c) = (self.clone(), project_id.to_string(), actor.clone());
        let d = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    this.create_in(tx, &pid, &input, None, &actor_c, agent_request)
                        .await
                })
            })
            .await?;
        self.touch(actor).await?;
        Ok(d)
    }

    /// `create` inside the caller's transaction (the caller touches the agent).
    async fn create_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        input: &CreateDecisionInput,
        grant: Option<&NewGrant>,
        actor: &Actor,
        agent_request: bool,
    ) -> Result<Decision, AwmError> {
        if awm_db::repo::projects::get(tx.conn(), project_id)
            .await?
            .is_none()
        {
            return Err(AwmError::not_found("Project", project_id, None));
        }
        if let Some(t) = &input.task_id {
            assert_task_in(tx.conn(), project_id, t).await?;
        }
        if grant.is_none() {
            assert_title_not_reserved(&input.title)?;
        }
        let target = match &input.supersedes_id {
            Some(s) => Some(must_get_row_in(tx.conn(), project_id, s).await?),
            None => None,
        };
        if let Some(t) = &target {
            assert_supersedable(t)?;
        }
        let accepted = input.status == Some(CreateDecisionStatus::Accepted);
        if accepted && target.as_ref().is_some_and(|t| t.topic.is_some()) {
            self.assert_grantor(tx, project_id, actor, agent_request)
                .await?;
        }
        let number = repo::max_number(tx.conn(), project_id).await?.unwrap_or(0) + 1;
        let ts = now();
        let (agent_id, agent_name) = match &actor.agent_id {
            Some(id) => (
                Some(id.clone()),
                awm_db::repo::activity::agent_name(tx.conn(), id).await?,
            ),
            None => (None, None),
        };
        let (user_id, user_name) = human_user_columns(actor.agent_id.as_deref());
        let row = DecisionsRow {
            id: new_id(),
            project_id: project_id.to_string(),
            number,
            title: input.title.clone(),
            context: or_null(input.context.as_deref()),
            decision: input.decision.clone(),
            consequences: or_null(input.consequences.as_deref()),
            status: status_str(if accepted {
                DecisionStatus::Accepted
            } else {
                DecisionStatus::Proposed
            })
            .to_string(),
            supersedes_id: target.as_ref().map(|t| t.id.clone()),
            task_id: input.task_id.clone(),
            agent_id,
            agent_name,
            created_at: ts.clone(),
            updated_at: ts.clone(),
            decided_at: accepted.then(|| ts.clone()),
            user_id,
            user_name,
            topic: grant.map(|g| g.topic.clone()),
            limits: grant.and_then(|g| g.limits.clone()),
            valid_until: grant.map(|g| g.valid_until.clone()),
            revoked_at: None,
        };
        repo::insert(tx.conn(), &row).await?;
        let mut payload = brief(&row);
        if accepted {
            payload.insert("created".into(), json!(true));
        }
        if let Some(t) = &target {
            payload.insert("supersedes".into(), json!(t.number));
        }
        if let Some(g) = grant {
            payload.insert("topic".into(), json!(g.topic));
            payload.insert("validUntil".into(), json!(g.valid_until));
            if let Some(l) = &g.limits {
                payload.insert("limits".into(), json!(l));
            }
            if let Some(q) = &g.question_id {
                payload.insert("questionId".into(), json!(q));
            }
        }
        self.record(
            tx,
            project_id,
            row.task_id.clone(),
            actor,
            if accepted {
                ActivityType::DecisionAccepted
            } else {
                ActivityType::DecisionProposed
            },
            payload,
        )
        .await?;
        if let (Some(t), true) = (&target, accepted) {
            self.supersede(tx, t, &row, actor, &ts).await?;
        }
        tx.emit(changed_event(project_id));
        must_get_on(tx.conn(), &row.id, &Actor::default()).await
    }

    /// Creates a grant (humans only, see `assert_grantor`): an accepted decision on `topic` until `valid_until`. It
    /// supersedes the live grant on the same topic, so there is at most one. With `question_id` the topic defaults to
    /// the question's, and the grant is linked to its task. InvalidInput without a topic or with a past `valid_until`.
    pub async fn create_grant(
        &self,
        project_id: &str,
        input: CreateGrantInput,
        actor: &Actor,
        agent_request: bool,
    ) -> Result<Decision, AwmError> {
        let (this, pid, actor_c) = (self.clone(), project_id.to_string(), actor.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    this.assert_grantor(tx, &pid, &actor_c, agent_request)
                        .await?;
                    let question = match &input.question_id {
                        Some(q) => match awm_db::repo::questions::get(tx.conn(), q).await? {
                            Some(v) if v.row.project_id == pid => Some(v.row),
                            _ => return Err(AwmError::not_found("Question", q, None)),
                        },
                        None => None,
                    };
                    let topic = or_null(input.topic.as_deref().map(str::trim))
                        .or_else(|| question.as_ref().and_then(|q| q.topic.clone()))
                        .ok_or_else(|| AwmError::InvalidInput("topic is required".into()))?;
                    if !utc_after(&input.valid_until, &now()) {
                        return Err(AwmError::InvalidInput(
                            "validUntil must be in the future".into(),
                        ));
                    }
                    let limits = or_null(input.limits.as_deref().map(str::trim));
                    let create = CreateDecisionInput {
                        title: format!("Grant: {topic}"),
                        context: question.as_ref().map(|q| q.question.clone()),
                        decision: format!(
                            "Agents may go ahead on \"{topic}\" without asking until {}.{}",
                            input.valid_until,
                            limits
                                .as_ref()
                                .map_or(String::new(), |l| format!(" Limits: {l}"))
                        ),
                        consequences: None,
                        task_id: question.map(|q| q.task_id),
                        supersedes_id: live_grant_in(tx.conn(), &pid, &topic).await?.map(|g| g.id),
                        status: Some(CreateDecisionStatus::Accepted),
                    };
                    let grant = NewGrant {
                        topic,
                        limits,
                        valid_until: input.valid_until,
                        question_id: input.question_id,
                    };
                    this.create_in(tx, &pid, &create, Some(&grant), &actor_c, agent_request)
                        .await
                })
            })
            .await
    }

    /// Revokes a live grant (humans only, see `assert_grantor`). Conflict when the decision is no live grant.
    pub async fn revoke_grant(
        &self,
        id: &str,
        actor: &Actor,
        agent_request: bool,
    ) -> Result<Decision, AwmError> {
        let (this, id_c, actor_c) = (self.clone(), id.to_string(), actor.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let cur = repo::find(tx.conn(), &id_c)
                        .await?
                        .ok_or_else(|| AwmError::not_found("Decision", &id_c, None))?;
                    this.assert_grantor(tx, &cur.project_id, &actor_c, agent_request)
                        .await?;
                    let ts = now();
                    if !is_live_grant(&cur, &ts) {
                        return Err(AwmError::Conflict(format!(
                            "{} is not a live grant",
                            decision_label(cur.number)
                        )));
                    }
                    repo::set_revoked(tx.conn(), &id_c, &ts).await?;
                    let mut payload = brief(&cur);
                    payload.insert("topic".into(), json!(cur.topic));
                    this.record(
                        tx,
                        &cur.project_id,
                        cur.task_id.clone(),
                        &actor_c,
                        ActivityType::DecisionRevoked,
                        payload,
                    )
                    .await?;
                    tx.emit(changed_event(&cur.project_id));
                    must_get_on(tx.conn(), &id_c, &actor_c).await
                })
            })
            .await
    }

    /// MCP `propose_decision`: always `proposed`; `supersedes` = the number of an accepted decision of the project.
    pub async fn propose(
        &self,
        input: ProposeDecisionInput,
        actor: &Actor,
    ) -> Result<Decision, AwmError> {
        let (this, actor_c) = (self.clone(), actor.clone());
        let d = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let pid = input.project_id.clone();
                    if awm_db::repo::projects::get(tx.conn(), &pid)
                        .await?
                        .is_none()
                    {
                        return Err(AwmError::not_found("Project", &pid, None));
                    }
                    let supersedes_id = match input.supersedes {
                        Some(n) => Some(Self::id_by_number_on(tx.conn(), &pid, n).await?),
                        None => None,
                    };
                    let create = CreateDecisionInput {
                        title: input.title,
                        context: input.context,
                        decision: input.decision,
                        consequences: input.consequences,
                        task_id: input.task_id,
                        supersedes_id,
                        status: Some(CreateDecisionStatus::Proposed),
                    };
                    this.create_in(tx, &pid, &create, None, &actor_c, true)
                        .await
                })
            })
            .await?;
        self.touch(actor).await?;
        Ok(d)
    }

    async fn id_by_number_on(
        conn: &mut SqliteConnection,
        project_id: &str,
        number: i64,
    ) -> Result<String, AwmError> {
        repo::id_by_number(conn, project_id, number)
            .await?
            .ok_or_else(|| AwmError::not_found("Decision", &decision_label(number), None))
    }

    /// `ADR-<number>` of the project -> its id; NotFound `Decision not found: ADR-<number>` otherwise.
    pub async fn id_by_number(&self, project_id: &str, number: i64) -> Result<String, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Self::id_by_number_on(&mut c, project_id, number).await
    }

    /// Text edits (not on an accepted decision: Conflict, supersede it instead) and the human's verdict: `status`
    /// accepted / rejected only from `proposed` (else Conflict); accepting a decision with `supersedes_id` supersedes
    /// that one (Conflict when it is no longer accepted). A no-op writes no activity and emits nothing. Changing or
    /// replacing a grant: see `assert_grantor`.
    pub async fn update(
        &self,
        id: &str,
        input: UpdateDecisionInput,
        actor: &Actor,
        agent_request: bool,
    ) -> Result<Decision, AwmError> {
        let (this, id_c, actor_c) = (self.clone(), id.to_string(), actor.clone());
        let d = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    this.update_in(tx, &id_c, &input, &actor_c, agent_request)
                        .await
                })
            })
            .await?;
        self.touch(actor).await?;
        Ok(d)
    }

    async fn update_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        id: &str,
        input: &UpdateDecisionInput,
        actor: &Actor,
        agent_request: bool,
    ) -> Result<Decision, AwmError> {
        let cur = repo::find(tx.conn(), id)
            .await?
            .ok_or_else(|| AwmError::not_found("Decision", id, None))?;
        if cur.topic.is_some() {
            self.assert_grantor(tx, &cur.project_id, actor, agent_request)
                .await?;
        }
        let mut next = cur.clone();
        // Field names in the order of Node's TEXT_FIELDS.
        let mut changed: Vec<&str> = Vec::new();
        if let Some(t) = input.title.as_ref().filter(|t| **t != cur.title) {
            if cur.topic.is_none() {
                assert_title_not_reserved(t)?;
            }
            next.title = t.clone();
            changed.push("title");
        }
        if let Some(v) = &input.context {
            let c = or_null(v.as_deref());
            if c != cur.context {
                next.context = c;
                changed.push("context");
            }
        }
        if let Some(d) = input.decision.as_ref().filter(|d| **d != cur.decision) {
            next.decision = d.clone();
            changed.push("decision");
        }
        if let Some(v) = &input.consequences {
            let c = or_null(v.as_deref());
            if c != cur.consequences {
                next.consequences = c;
                changed.push("consequences");
            }
        }
        if let Some(v) = &input.task_id
            && *v != cur.task_id
        {
            if let Some(t) = v {
                assert_task_in(tx.conn(), &cur.project_id, t).await?;
            }
            next.task_id = v.clone();
            changed.push("taskId");
        }
        if cur.status == "accepted" && !changed.is_empty() {
            return Err(AwmError::Conflict(format!(
                "{} is accepted; supersede it to change",
                decision_label(cur.number)
            )));
        }
        let verdict = input.status.map(|v| match v {
            DecisionVerdict::Accepted => DecisionStatus::Accepted,
            DecisionVerdict::Rejected => DecisionStatus::Rejected,
        });
        let verdict = verdict.filter(|v| status_str(*v) != cur.status);
        let mut target = None;
        if let Some(v) = verdict {
            if cur.status != "proposed" {
                return Err(AwmError::Conflict(format!(
                    "{} is {}; only a proposed decision can be accepted or rejected",
                    decision_label(cur.number),
                    cur.status
                )));
            }
            if let (DecisionStatus::Accepted, Some(s)) = (v, &cur.supersedes_id) {
                let t = must_get_row_in(tx.conn(), &cur.project_id, s).await?;
                assert_supersedable(&t)?;
                if t.topic.is_some() {
                    self.assert_grantor(tx, &cur.project_id, actor, agent_request)
                        .await?;
                }
                target = Some(t);
            }
        }
        if changed.is_empty() && verdict.is_none() {
            return must_get_on(tx.conn(), id, &Actor::default()).await;
        }
        let ts = now();
        next.updated_at = ts.clone();
        if let Some(v) = verdict {
            next.status = status_str(v).to_string();
            next.decided_at = Some(ts.clone());
        }
        repo::update(tx.conn(), &next).await?;
        if !changed.is_empty() {
            let mut payload = brief(&next);
            payload.insert("changed".into(), json!(changed));
            self.record(
                tx,
                &next.project_id,
                next.task_id.clone(),
                actor,
                ActivityType::DecisionUpdated,
                payload,
            )
            .await?;
        }
        if let Some(v) = verdict {
            let mut payload = brief(&next);
            if let Some(t) = &target {
                payload.insert("supersedes".into(), json!(t.number));
            }
            let t = if v == DecisionStatus::Accepted {
                ActivityType::DecisionAccepted
            } else {
                ActivityType::DecisionRejected
            };
            self.record(
                tx,
                &next.project_id,
                next.task_id.clone(),
                actor,
                t,
                payload,
            )
            .await?;
        }
        if let Some(t) = &target {
            self.supersede(tx, t, &next, actor, &ts).await?;
        }
        tx.emit(changed_event(&next.project_id));
        must_get_on(tx.conn(), id, &Actor::default()).await
    }

    /// The decision row, NotFound if unknown, Conflict unless it is `proposed` (votes are frozen once decided).
    async fn must_votable(conn: &mut SqliteConnection, id: &str) -> Result<DecisionsRow, AwmError> {
        let cur = repo::find(conn, id)
            .await?
            .ok_or_else(|| AwmError::not_found("Decision", id, None))?;
        if cur.status != "proposed" {
            return Err(AwmError::Conflict(format!(
                "{} is {}; only a proposed decision can be voted on",
                decision_label(cur.number),
                cur.status
            )));
        }
        Ok(cur)
    }

    async fn record_vote(
        &self,
        tx: &mut Tx<ServerEvent>,
        d: &DecisionsRow,
        actor: &Actor,
        vote: Option<&str>,
        previous: Option<&str>,
    ) -> Result<(), AwmError> {
        self.record(
            tx,
            &d.project_id,
            d.task_id.clone(),
            actor,
            ActivityType::DecisionVoted,
            obj(json!({
                "decisionId": d.id,
                "number": d.number,
                "title": d.title,
                "vote": vote,
                "previous": previous,
            })),
        )
        .await?;
        tx.emit(changed_event(&d.project_id));
        Ok(())
    }

    /// Casts or changes `actor`'s vote on a `proposed` decision (one vote per voter; the same vote again writes
    /// nothing). NotFound for an unknown decision, Conflict unless it is `proposed`. Records `decision.voted` and
    /// emits `decision.changed`.
    pub async fn set_vote(
        &self,
        id: &str,
        vote: DecisionVote,
        actor: &Actor,
    ) -> Result<Decision, AwmError> {
        let (this, id_c, actor_c) = (self.clone(), id.to_string(), actor.clone());
        let d = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let cur = Self::must_votable(tx.conn(), &id_c).await?;
                    let me = voter_of(tx.conn(), &actor_c).await?;
                    let existing = repo::find_vote(tx.conn(), &id_c, me.kind, &me.id).await?;
                    if existing.as_ref().is_some_and(|(_, v)| v == vote_str(vote)) {
                        return must_get_on(tx.conn(), &id_c, &actor_c).await;
                    }
                    let ts = now();
                    match &existing {
                        Some((vid, _)) => {
                            repo::update_vote(
                                tx.conn(),
                                vid,
                                vote_str(vote),
                                me.name.as_deref(),
                                &ts,
                            )
                            .await?
                        }
                        None => {
                            repo::insert_vote(
                                tx.conn(),
                                &DecisionVotesRow {
                                    id: new_id(),
                                    decision_id: id_c.clone(),
                                    project_id: cur.project_id.clone(),
                                    voter_kind: me.kind.to_string(),
                                    voter_id: me.id.clone(),
                                    voter_name: me.name.clone(),
                                    vote: vote_str(vote).to_string(),
                                    created_at: ts.clone(),
                                    updated_at: ts,
                                },
                            )
                            .await?
                        }
                    }
                    let previous = existing.as_ref().map(|(_, v)| v.as_str());
                    this.record_vote(tx, &cur, &actor_c, Some(vote_str(vote)), previous)
                        .await?;
                    must_get_on(tx.conn(), &id_c, &actor_c).await
                })
            })
            .await?;
        self.touch(actor).await?;
        Ok(d)
    }

    /// Withdraws `actor`'s vote on a `proposed` decision (no vote = no-op). Same errors as `set_vote`.
    pub async fn clear_vote(&self, id: &str, actor: &Actor) -> Result<Decision, AwmError> {
        let (this, id_c, actor_c) = (self.clone(), id.to_string(), actor.clone());
        let d = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let cur = Self::must_votable(tx.conn(), &id_c).await?;
                    let me = voter_of(tx.conn(), &actor_c).await?;
                    if let Some((vid, prev)) =
                        repo::find_vote(tx.conn(), &id_c, me.kind, &me.id).await?
                    {
                        repo::delete_vote(tx.conn(), &vid).await?;
                        this.record_vote(tx, &cur, &actor_c, None, Some(&prev))
                            .await?;
                    }
                    must_get_on(tx.conn(), &id_c, &actor_c).await
                })
            })
            .await?;
        self.touch(actor).await?;
        Ok(d)
    }

    /// Every vote on the decision, oldest first; NotFound for an unknown decision.
    pub async fn voters_of(&self, id: &str) -> Result<Vec<DecisionVoter>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        if repo::find(&mut c, id).await?.is_none() {
            return Err(AwmError::not_found("Decision", id, None));
        }
        repo::voters(&mut c, id)
            .await?
            .into_iter()
            .map(|v| {
                Ok(DecisionVoter {
                    voter_kind: parse_enum!(&v.voter_kind)?,
                    voter_id: v.voter_id,
                    voter_name: v.voter_name,
                    vote: parse_enum!(&v.vote)?,
                    created_at: v.created_at,
                    updated_at: v.updated_at,
                })
            })
            .collect()
    }

    /// The `project_notes` and `decisions` parts of a register result (`notesAndDecisionsShort` +
    /// `agents.register`): the project's notes and its accepted decisions (newest first) share one
    /// PROJECT_NOTES_SHORT_MAX budget. Grants that are no longer live are left out. `None` for a part with nothing to show. Used by the agents register tail.
    pub async fn register_short(
        &self,
        project_id: &str,
    ) -> Result<(Option<ProjectNotesShort>, Option<ProjectDecisionsShort>), AwmError> {
        let notes = self.projects.get_notes(project_id).await?;
        let mut c = self.ctx.db.pool().acquire().await?;
        let ts = now();
        let lines: Vec<String> = repo::accepted(&mut c, project_id)
            .await?
            .into_iter()
            .filter(|r| r.topic.is_none() || is_live_grant(r, &ts))
            .map(|r| match (&r.topic, &r.valid_until) {
                (Some(topic), Some(until)) => {
                    grant_line(r.number, topic, until, r.limits.as_deref())
                }
                _ => decision_line(r.number, &r.title, &r.decision),
            })
            .collect();
        // Agents write the notes; rows from before `set_notes` refused such lines are quoted here.
        let quoted = notes.notes.as_deref().map(quote_grant_lines);
        let short = shorten_notes_and_decisions(quoted.as_deref(), &lines, PROJECT_NOTES_SHORT_MAX);
        Ok((
            short.notes.map(|(text, truncated)| ProjectNotesShort {
                text,
                truncated,
                version: notes.version,
            }),
            short
                .decisions
                .map(|(text, truncated)| ProjectDecisionsShort {
                    text,
                    truncated,
                    count: lines.len() as i64,
                }),
        ))
    }

    /// Whether `register_agent` cuts the project's notes: they share PROJECT_NOTES_SHORT_MAX with the accepted
    /// decisions, so this is the combined budget, not the notes alone.
    pub async fn notes_truncated_in_register(&self, project_id: &str) -> Result<bool, AwmError> {
        Ok(self
            .register_short(project_id)
            .await?
            .0
            .is_some_and(|n| n.truncated))
    }
}

#[cfg(test)]
mod tests;
