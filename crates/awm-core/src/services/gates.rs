//! Port of `packages/server/src/services/gates.ts`: gate checks (CONTRACT "Gates"). The plugin evaluates the gates
//! locally and records the outcome here. The server computes `ok`, keeps the latest check on `tasks.gate_check`,
//! writes a note entry and a `task.gate_checked` activity. SQL lives in `awm_db::repo::gates`.
//!
//! The stored `gate_check` JSON is built as a `Map` in the Node key order (`JSON.stringify` of the Node object), so the
//! row text matches byte for byte; `GateCheck` (declaration order `checkedAt` first) is only the returned value.
//!
//! STAND-IN (awm-shared helpers not ported): `formatGateNote` / `formatReviewNote` of `packages/shared` are below.

use super::activity::{ActivityService, RecordActivityInput};
use super::agents::AgentsService;
use super::checks::must_get_live_task_ref;
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::note_entries::NoteEntriesService;
use super::task_events::emit_task_changed;
use crate::errors::AwmError;
use crate::util::now;
use awm_db::Tx;
use awm_db::repo::gates as repo;
use awm_shared::model_a::{
    ActivityType, GATE_LIMITS, GateCheck, GateCheckStep, GateCommands, GateResult,
    GateResultStatus, RecordGateCheckInput, ReviewRecord, ReviewRecordInput, ReviewVerdict,
};
use awm_shared::model_d::ServerEvent;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

#[derive(Debug, Clone, PartialEq)]
pub struct RecordGateCheckResult {
    pub gate_check: GateCheck,
    /// True when the stored check already had the same sha, step, dirty flag, results and commands: nothing was written.
    pub unchanged: bool,
    /// The note entry written for this check; `None` when `unchanged`.
    pub note_entry_id: Option<String>,
}

/// Same shape as `RecordGateCheckResult` (`gateCheck` = the task's gate check with the review; a stub check when the
/// task had none).
pub type RecordReviewResult = RecordGateCheckResult;

#[derive(Clone)]
pub struct GatesService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    agents: Arc<AgentsService>,
    note_entries: Arc<NoteEntriesService>,
}

impl Service for GatesService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
            note_entries: svc.get::<NoteEntriesService>(),
        }
    }
}

// --- pure helpers (formatGateNote / formatReviewNote of packages/shared)

macro_rules! enum_str {
    ($v:expr) => {
        serde_json::to_value($v)
            .ok()
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_default()
    };
}

macro_rules! val {
    ($v:expr) => {
        serde_json::to_value($v).unwrap_or(Value::Null)
    };
}

/// JS `String.prototype.trimEnd` whitespace.
fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

/// A code fence longer than any backtick run in `text` (at least three).
fn fence_for(text: &str) -> String {
    let (mut longest, mut run) = (0usize, 0usize);
    for c in text.chars() {
        if c == '`' {
            run += 1;
            longest = longest.max(run);
        } else {
            run = 0;
        }
    }
    "`".repeat(3.max(longest + 1))
}

/// Counts of a gate check: `(passed, failed, skipped)` (`gateSummary`).
fn gate_summary(results: &[GateResult]) -> (usize, usize, usize) {
    results
        .iter()
        .fold((0, 0, 0), |(p, f, s), r| match r.status {
            GateResultStatus::Pass => (p + 1, f, s),
            GateResultStatus::Skip => (p, f, s + 1),
            GateResultStatus::Fail => (p, f + 1, s),
        })
}

fn sha7(sha: &str) -> String {
    sha.chars().take(7).collect()
}

/// The note entry of a recorded gate check (Markdown): a summary line, one line per result, then the output tail of
/// each failing gate in `outputs` (fenced; at most `GATE_LIMITS.note_outputs_max` UTF-16 units in total, the end of
/// each kept).
pub fn format_gate_note(check: &GateCheck, outputs: Option<&BTreeMap<String, String>>) -> String {
    let (passed, failed, skipped) = gate_summary(&check.results);
    let mut counts = format!("{passed} passed, {failed} failed");
    if skipped > 0 {
        counts.push_str(&format!(", {skipped} skipped"));
    }
    let dirty = if check.dirty {
        ", uncommitted changes"
    } else {
        ""
    };
    let mut lines = vec![
        format!(
            "gates: {counts} — HEAD {} vs {} ({}, mode {}){dirty}",
            sha7(&check.sha),
            check.base,
            enum_str!(check.step),
            enum_str!(check.mode)
        ),
        String::new(),
    ];
    for r in &check.results {
        let st = match r.status {
            GateResultStatus::Pass => "ok",
            GateResultStatus::Fail => "FAIL",
            GateResultStatus::Skip => "skip",
        };
        lines.push(format!("- {st} {}: {}", r.gate, r.detail));
    }
    let mut budget = GATE_LIMITS.note_outputs_max;
    for r in &check.results {
        if r.status != GateResultStatus::Fail || budget <= 1 {
            continue;
        }
        let Some(raw) = outputs.and_then(|o| o.get(&r.gate)) else {
            continue;
        };
        let raw = raw.trim_end_matches(is_js_space);
        if raw.is_empty() {
            continue;
        }
        let units: Vec<u16> = raw.encode_utf16().collect();
        // shortcut: a cut inside a surrogate pair gives U+FFFD (JS keeps the lone surrogate), harmless in a note.
        let tail = if units.len() > budget {
            format!(
                "…{}",
                String::from_utf16_lossy(&units[units.len() - budget + 1..])
            )
        } else {
            raw.to_string()
        };
        budget -= tail.encode_utf16().count();
        let fence = fence_for(&tail);
        lines.extend([
            String::new(),
            format!("{} output:", r.gate),
            String::new(),
            fence.clone(),
            tail,
            fence,
        ]);
    }
    lines.join("\n")
}

/// The note entry of a recorded review (Markdown): `review: pass|FAIL — HEAD <sha7> (<focus> focus, <model>, level
/// <level>)[, uncommitted changes]`, then the counts lines.
pub fn format_review_note(r: &ReviewRecord) -> String {
    let c = &r.counts;
    let dirty = if r.dirty { ", uncommitted changes" } else { "" };
    let verdict = if r.verdict == ReviewVerdict::Pass {
        "pass"
    } else {
        "FAIL"
    };
    [
        format!(
            "review: {verdict} — HEAD {} ({} focus, {}, level {}){dirty}",
            sha7(&r.sha),
            enum_str!(r.focus),
            enum_str!(r.model),
            enum_str!(r.level)
        ),
        String::new(),
        format!(
            "- {} confirmed ({} filed as review: subtasks), {} uncertain, {} rejected",
            c.confirmed, c.filed, c.uncertain, c.rejected
        ),
        format!(
            "- highest confirmed severity: {}",
            enum_str!(r.max_severity)
        ),
    ]
    .join("\n")
}

/// The fields that make two review records the same review (the no-op rule of `recordReview`).
fn same_review(a: &ReviewRecord, b: &ReviewRecordInput) -> bool {
    a.sha == b.sha
        && a.dirty == b.dirty
        && a.verdict == b.verdict
        && a.focus == b.focus
        && a.model == b.model
        && a.max_severity == b.max_severity
        && a.counts == b.counts
}

fn same_results(a: &[GateResult], b: &[GateResult]) -> bool {
    a == b
}

/// Same recorded commands (absent on both counts as the same).
fn same_commands(a: Option<&GateCommands>, b: Option<&GateCommands>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => a.build == b.build && a.test == b.test,
        _ => false,
    }
}

type Stored = Option<(Map<String, Value>, GateCheck)>;

fn parse_stored(raw: Option<String>) -> Result<Stored, AwmError> {
    let Some(raw) = raw else { return Ok(None) };
    let map: Map<String, Value> =
        serde_json::from_str(&raw).map_err(|e| AwmError::Internal(e.to_string()))?;
    let check: GateCheck = serde_json::from_value(Value::Object(map.clone()))
        .map_err(|e| AwmError::Internal(e.to_string()))?;
    Ok(Some((map, check)))
}

fn to_check(map: Map<String, Value>) -> Result<GateCheck, AwmError> {
    serde_json::from_value(Value::Object(map)).map_err(|e| AwmError::Internal(e.to_string()))
}

fn dump(map: &Map<String, Value>) -> Result<String, AwmError> {
    serde_json::to_string(map).map_err(|e| AwmError::Internal(e.to_string()))
}

impl GatesService {
    /// Records the check. An identical repeat (same sha, step, dirty, results and commands) is a no-op. Otherwise
    /// stores it, adds a note entry (on `subtask_id` when given), records `task.gate_checked` and emits
    /// `task.changed`. `updatedAt` is not bumped (a gate observation is not a change of the task; push retries must
    /// not reorder or revive tasks). The stored `review` is carried over (the input has none).
    pub async fn record_check(
        &self,
        task_id: &str,
        input: RecordGateCheckInput,
        actor: &Actor,
    ) -> Result<RecordGateCheckResult, AwmError> {
        let (this, task_id_c, actor_c) = (self.clone(), task_id.to_string(), actor.clone());
        let result = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move { this.record_check_in(tx, &task_id_c, input, &actor_c).await })
            })
            .await?;
        // A replayed hook write must not make its agent look live.
        if let Some(id) = &actor.agent_id
            && !actor.replayed
        {
            self.agents.touch(id).await?;
        }
        Ok(result)
    }

    async fn record_check_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        input: RecordGateCheckInput,
        actor: &Actor,
    ) -> Result<RecordGateCheckResult, AwmError> {
        let project_id = must_get_live_task_ref(tx.conn(), task_id).await?;
        let stored = parse_stored(repo::gate_check_of(tx.conn(), task_id).await?)?;
        if let Some((_, s)) = &stored
            && s.sha == input.sha
            && s.step == input.step
            && s.dirty == input.dirty
            && same_results(&s.results, &input.results)
            && same_commands(s.commands.as_ref(), input.commands.as_ref())
        {
            return Ok(RecordGateCheckResult {
                gate_check: s.clone(),
                unchanged: true,
                note_entry_id: None,
            });
        }
        let ok = !input
            .results
            .iter()
            .any(|r| r.status == GateResultStatus::Fail);
        let checked_at = now();
        // Node key order: the input's keys (step ... results, commands), then ok, checkedAt, review.
        let mut m = Map::new();
        m.insert("step".into(), val!(&input.step));
        m.insert("sha".into(), json!(input.sha));
        m.insert("base".into(), json!(input.base));
        m.insert("dirty".into(), json!(input.dirty));
        m.insert("mode".into(), val!(&input.mode));
        m.insert("results".into(), val!(&input.results));
        if let Some(c) = &input.commands {
            m.insert("commands".into(), val!(c));
        }
        m.insert("ok".into(), json!(ok));
        m.insert("checkedAt".into(), json!(checked_at));
        // Carry-over: a gate check never wipes the review (only record_review writes it).
        if let Some((smap, s)) = &stored
            && s.review.is_some()
            && let Some(r) = smap.get("review")
        {
            m.insert("review".into(), r.clone());
        }
        let check = to_check(m.clone())?;
        // The note first: it validates `subtask_id` (NotFound) before anything is written.
        let entry = self
            .note_entries
            .add(
                tx,
                task_id,
                &format_gate_note(&check, input.outputs.as_ref()),
                input.subtask_id.as_deref(),
                actor,
                None,
            )
            .await?;
        repo::set_gate_check(tx.conn(), task_id, &dump(&m)?).await?;
        let failed: Vec<&str> = check
            .results
            .iter()
            .filter(|r| r.status == GateResultStatus::Fail)
            .map(|r| r.gate.as_str())
            .collect();
        let mut payload = Map::new();
        payload.insert("ok".into(), json!(check.ok));
        payload.insert("step".into(), val!(&check.step));
        payload.insert("sha".into(), json!(sha7(&check.sha)));
        payload.insert("base".into(), json!(check.base));
        payload.insert("failed".into(), json!(failed));
        self.activity
            .record(
                tx,
                RecordActivityInput {
                    task_id: Some(task_id.to_string()),
                    subtask_id: entry.subtask_id.clone(),
                    agent_id: actor.agent_id.clone(),
                    ..RecordActivityInput::new(
                        project_id.clone(),
                        ActivityType::TaskGateChecked,
                        payload,
                    )
                },
                Default::default(),
            )
            .await?;
        emit_task_changed(tx, &project_id, task_id, None, None).await?;
        Ok(RecordGateCheckResult {
            gate_check: check,
            unchanged: false,
            note_entry_id: Some(entry.id),
        })
    }

    /// Records a second-model review on `gateCheck.review` (CONTRACT "Gates", "Second-model review"). An identical
    /// repeat (`same_review`) is a no-op. Otherwise stores it (`reviewedAt` now, `agentId` the actor's), creating a
    /// stub gate check when the task has none (`results: []`, step `manual`, ok true, sha / dirty of the review, base
    /// '', the project's gate mode), adds a note entry, records `task.review_recorded` and emits `task.changed`.
    /// `updatedAt` is not bumped (like `record_check`).
    pub async fn record_review(
        &self,
        task_id: &str,
        input: ReviewRecordInput,
        actor: &Actor,
    ) -> Result<RecordReviewResult, AwmError> {
        let (this, task_id_c, actor_c) = (self.clone(), task_id.to_string(), actor.clone());
        let result = self
            .ctx
            .mutate(|tx| {
                Box::pin(
                    async move { this.record_review_in(tx, &task_id_c, input, &actor_c).await },
                )
            })
            .await?;
        if let Some(id) = &actor.agent_id
            && !actor.replayed
        {
            self.agents.touch(id).await?;
        }
        Ok(result)
    }

    async fn record_review_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        input: ReviewRecordInput,
        actor: &Actor,
    ) -> Result<RecordReviewResult, AwmError> {
        let project_id = must_get_live_task_ref(tx.conn(), task_id).await?;
        let stored = parse_stored(repo::gate_check_of(tx.conn(), task_id).await?)?;
        if let Some((_, s)) = &stored
            && let Some(r) = &s.review
            && same_review(r, &input)
        {
            return Ok(RecordReviewResult {
                gate_check: s.clone(),
                unchanged: true,
                note_entry_id: None,
            });
        }
        let review = ReviewRecord {
            reviewed_at: now(),
            sha: input.sha,
            dirty: input.dirty,
            verdict: input.verdict,
            focus: input.focus,
            model: input.model,
            level: input.level,
            counts: input.counts,
            max_severity: input.max_severity,
            agent_id: actor.agent_id.clone(),
        };
        let m = match stored {
            // `{...stored, review}`: an existing `review` key keeps its place, a new one goes last.
            Some((mut smap, _)) => {
                smap.insert("review".into(), val!(&review));
                smap
            }
            None => {
                let mode = repo::project_gates(tx.conn(), &project_id)
                    .await?
                    .and_then(|g| serde_json::from_str::<Value>(&g).ok())
                    .and_then(|g| g.get("mode").and_then(Value::as_str).map(str::to_string));
                let mut m = Map::new();
                m.insert("checkedAt".into(), json!(review.reviewed_at));
                m.insert("step".into(), val!(&GateCheckStep::Manual));
                m.insert("sha".into(), json!(review.sha));
                m.insert("base".into(), json!(""));
                m.insert("dirty".into(), json!(review.dirty));
                m.insert(
                    "mode".into(),
                    json!(if mode.as_deref() == Some("block") {
                        "block"
                    } else {
                        "warn"
                    }),
                );
                m.insert("ok".into(), json!(true));
                m.insert("results".into(), json!([]));
                m.insert("review".into(), val!(&review));
                m
            }
        };
        let check = to_check(m.clone())?;
        let entry = self
            .note_entries
            .add(tx, task_id, &format_review_note(&review), None, actor, None)
            .await?;
        repo::set_gate_check(tx.conn(), task_id, &dump(&m)?).await?;
        let mut payload = Map::new();
        payload.insert("verdict".into(), val!(&review.verdict));
        payload.insert("sha".into(), json!(sha7(&review.sha)));
        payload.insert("focus".into(), val!(&review.focus));
        payload.insert("model".into(), val!(&review.model));
        payload.insert("confirmed".into(), json!(review.counts.confirmed));
        payload.insert("filed".into(), json!(review.counts.filed));
        self.activity
            .record(
                tx,
                RecordActivityInput {
                    task_id: Some(task_id.to_string()),
                    agent_id: actor.agent_id.clone(),
                    ..RecordActivityInput::new(
                        project_id.clone(),
                        ActivityType::TaskReviewRecorded,
                        payload,
                    )
                },
                Default::default(),
            )
            .await?;
        emit_task_changed(tx, &project_id, task_id, None, None).await?;
        Ok(RecordReviewResult {
            gate_check: check,
            unchanged: false,
            note_entry_id: Some(entry.id),
        })
    }
}

#[cfg(test)]
mod tests;
