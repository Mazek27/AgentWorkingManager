//! Trello board JSON import (`services/project-import/trello.ts`, plan 3.5): a board export (`lists`, `cards`,
//! `checklists`, `labels`; `actions` ignored) into the normalised draft. Pure, no DB access. Lists become statuses
//! (`options.listStatus`, then the status synonyms; unknown lists -> todo and listed in `status_values` with
//! `maps_to: None`), checklists become subtasks or acceptance criteria (`options.checklists`), labels keep their name
//! (else their colour name), `due` becomes `due_date`, `shortUrl` the original external ref.

use super::draft::{
    DraftCriterion, DraftLabel, DraftSubtask, ImportDraft, draft_subtask, draft_task, empty_draft,
    fail, ignore_field, warn,
};
use super::plan::{js_trim, parse_enum};
use super::value_maps::{Parsed, map_status, parse_timestamp};
use crate::errors::AwmError;
use awm_shared::model_a::{LabelColor, Status, SubtaskStatus};
use awm_shared::model_d::{ChecklistMode, ImportOptions, ImportStatusValue};
use chrono::{DateTime, SecondsFormat};
use regex::Regex;
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::sync::LazyLock;

/// A parsed Trello board: the draft plus the list names with the status they map to.
#[derive(Debug, Clone)]
pub struct TrelloImportDraft {
    pub draft: ImportDraft,
    pub status_values: Vec<ImportStatusValue>,
}

type Obj = Map<String, Value>;

const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

fn as_obj(v: &Value) -> Option<&Obj> {
    v.as_object()
}
fn s(v: Option<&Value>) -> &str {
    v.and_then(Value::as_str).unwrap_or("")
}
fn arr(v: Option<&Value>) -> &[Value] {
    v.and_then(Value::as_array).map_or(&[], Vec::as_slice)
}
/// A finite number, else `Number.MAX_SAFE_INTEGER` (sorts last).
fn num(v: Option<&Value>) -> f64 {
    v.and_then(Value::as_f64)
        .filter(|f| f.is_finite())
        .unwrap_or(MAX_SAFE)
}
fn cmp(a: f64, b: f64) -> std::cmp::Ordering {
    a.partial_cmp(&b).unwrap_or(std::cmp::Ordering::Equal)
}

static TONE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"_(dark|light|subtle)$").unwrap());
/// `auto` mode: a checklist named like acceptance criteria (accept..., criteri..., definition of done, DoD, AC as a
/// whole word; JS `\b` is ASCII).
static CRITERIA_NAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)accept|criteri|definition of done|(?-u:\b)dod(?-u:\b)|(?-u:\b)ac(?-u:\b)")
        .unwrap()
});
static TRELLO_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[0-9a-f]{24}$").unwrap());

fn base_color(raw: &str) -> String {
    TONE.replace(&js_trim(raw).to_lowercase(), "").into_owned()
}

/// Trello colour (`green`, `blue_dark`, `sky_light`, ...) to a label colour; None = unknown / none.
fn label_color(raw: &str) -> Option<LabelColor> {
    let base = base_color(raw);
    if base.is_empty() {
        return None;
    }
    let mapped = match base.as_str() {
        "purple" => "violet",
        "sky" => "cyan",
        "black" | "none" => "gray",
        b => b,
    };
    parse_enum::<LabelColor>(mapped)
}

/// ISO datetime to the UTC `YYYY-MM-DD`; None when it is not a date.
fn due_day(raw: &str) -> Option<String> {
    match parse_timestamp(raw) {
        Parsed::Value(t) => Some(t[..10].to_string()),
        _ => None,
    }
}

/// Trello object ids start with the creation time (8 hex digits, unix seconds).
fn created_from_id(id: &str) -> Option<String> {
    if !TRELLO_ID.is_match(id) {
        return None;
    }
    let secs = i64::from_str_radix(&id[..8], 16).ok()?;
    if secs <= 0 {
        return None;
    }
    Some(DateTime::from_timestamp(secs, 0)?.to_rfc3339_opts(SecondsFormat::Millis, true))
}

/// The named check items of a checklist in `pos` order.
fn items_of(cl: &Obj) -> Vec<&Obj> {
    let mut v: Vec<&Obj> = arr(cl.get("checkItems"))
        .iter()
        .filter_map(as_obj)
        .filter(|it| !js_trim(s(it.get("name"))).is_empty())
        .collect();
    v.sort_by(|a, b| cmp(num(a.get("pos")), num(b.get("pos"))));
    v
}

struct List {
    id: String,
    name: String,
    closed: bool,
    pos: f64,
    i: usize,
}

/// Parses a Trello board export into a draft. InvalidInput (400) for a file that is not a board export.
pub fn parse_trello(content: &str, options: &ImportOptions) -> Result<TrelloImportDraft, AwmError> {
    let json: Value = serde_json::from_str(content.strip_prefix('\u{feff}').unwrap_or(content))
        .map_err(|_| AwmError::InvalidInput("The file is not valid JSON".into()))?;
    let root = json
        .as_object()
        .filter(|o| o.get("cards").is_some_and(Value::is_array))
        .ok_or_else(|| {
            AwmError::InvalidInput("Not a Trello board export (no \"cards\" array)".into())
        })?;

    let mut draft = empty_draft();
    let mode = options.checklists.unwrap_or(ChecklistMode::Auto);
    let include_closed = options.include_closed == Some(true);
    let list_status: Option<HashMap<String, Status>> = options
        .list_status
        .as_ref()
        .map(|m| m.iter().map(|(k, v)| (k.clone(), *v)).collect());

    // Lists in board order (`pos`, then file order).
    let mut lists: Vec<List> = arr(root.get("lists"))
        .iter()
        .filter_map(as_obj)
        .enumerate()
        .map(|(i, l)| {
            let name = js_trim(s(l.get("name")));
            List {
                id: s(l.get("id")).to_string(),
                name: if name.is_empty() {
                    "(unnamed list)".into()
                } else {
                    name.to_string()
                },
                closed: l.get("closed") == Some(&Value::Bool(true)),
                pos: num(l.get("pos")),
                i,
            }
        })
        .collect();
    lists.sort_by(|a, b| cmp(a.pos, b.pos).then(a.i.cmp(&b.i)));
    // Later lists with the same id win (JS `Map`).
    let list_index: HashMap<&str, usize> = lists
        .iter()
        .enumerate()
        .map(|(i, l)| (l.id.as_str(), i))
        .collect();

    let mut board_labels: HashMap<String, (String, String)> = HashMap::new();
    for l in arr(root.get("labels")).iter().filter_map(as_obj) {
        board_labels.insert(
            s(l.get("id")).to_string(),
            (
                js_trim(s(l.get("name"))).to_string(),
                s(l.get("color")).to_string(),
            ),
        );
    }

    // Checklists by identity (index): the id map keeps the last one per id, the per-card list every one.
    let all_checklists: Vec<&Obj> = arr(root.get("checklists"))
        .iter()
        .filter_map(as_obj)
        .collect();
    let mut checklist_by_id: HashMap<&str, usize> = HashMap::new();
    let mut checklists_of_card: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, c) in all_checklists.iter().enumerate() {
        checklist_by_id.insert(s(c.get("id")), i);
        checklists_of_card
            .entry(s(c.get("idCard")))
            .or_default()
            .push(i);
    }

    let mut label_seen: HashMap<String, usize> = HashMap::new(); // lower-case name -> index in draft.labels
    // Status per list name in first-seen order: (name, count, maps_to).
    let mut status_counts: Vec<(String, i64, Option<Status>)> = Vec::new();
    let status_of = |name: &str, counts: &mut Vec<(String, i64, Option<Status>)>| -> usize {
        match counts.iter().position(|(n, _, _)| n == name) {
            Some(i) => i,
            None => {
                counts.push((name.to_string(), 0, map_status(name, list_status.as_ref())));
                counts.len() - 1
            }
        }
    };
    for l in &lists {
        if include_closed || !l.closed {
            status_of(&l.name, &mut status_counts);
        }
    }

    let raw_cards = arr(root.get("cards"));
    draft.rows = raw_cards.len();
    let mut cards: Vec<(&Obj, i64)> = Vec::new();
    for (i, c) in raw_cards.iter().enumerate() {
        match as_obj(c) {
            Some(o) => cards.push((o, i as i64 + 1)),
            None => {
                draft.skipped += 1;
                warn(
                    &mut draft,
                    "Card is not an object, skipped",
                    Some(i as i64 + 1),
                );
            }
        }
    }
    let list_of = |c: &Obj| list_index.get(s(c.get("idList"))).copied();
    cards.sort_by(|a, b| {
        let (la, lb) = (
            list_of(a.0).map_or(MAX_SAFE, |i| i as f64),
            list_of(b.0).map_or(MAX_SAFE, |i| i as f64),
        );
        cmp(la, lb)
            .then(cmp(num(a.0.get("pos")), num(b.0.get("pos"))))
            .then(a.1.cmp(&b.1))
    });

    let mut seen_refs: Vec<String> = Vec::new();
    for (c, row) in cards {
        let list = list_of(c).map(|i| &lists[i]);
        let title = js_trim(s(c.get("name")));
        let card_closed = c.get("closed") == Some(&Value::Bool(true));
        let archived = card_closed || list.is_some_and(|l| l.closed);
        if archived && !include_closed {
            draft.skipped += 1;
            let what = if card_closed { "card" } else { "list" };
            let tail = if title.is_empty() {
                String::new()
            } else {
                format!(": {title}")
            };
            warn(
                &mut draft,
                &format!("Closed {what} skipped{tail}"),
                Some(row),
            );
            continue;
        }
        let entry = status_of(
            list.map_or("(no list)", |l| l.name.as_str()),
            &mut status_counts,
        );
        status_counts[entry].1 += 1;
        let maps_to = status_counts[entry].2;

        let mut r#ref = Some(s(c.get("id")).to_string()).filter(|r| !r.is_empty());
        if let Some(id) = &r#ref {
            if seen_refs.contains(id) {
                warn(
                    &mut draft,
                    &format!("Duplicate card id {id}, ref dropped"),
                    Some(row),
                );
                r#ref = None;
            } else {
                seen_refs.push(id.clone());
            }
        }

        // Labels: the card's own, else the board's by id; name, else the colour name.
        let mut raw_labels: Vec<(String, String)> = arr(c.get("labels"))
            .iter()
            .filter_map(as_obj)
            .map(|l| {
                (
                    js_trim(s(l.get("name"))).to_string(),
                    s(l.get("color")).to_string(),
                )
            })
            .collect();
        if raw_labels.is_empty() {
            for id in arr(c.get("idLabels")) {
                if let Some(l) = board_labels.get(s(Some(id))) {
                    raw_labels.push(l.clone());
                }
            }
        }
        let mut labels: Vec<String> = Vec::new();
        for (lname, lcolor) in &raw_labels {
            let name = if lname.is_empty() {
                base_color(lcolor)
            } else {
                lname.clone()
            };
            if name.is_empty() {
                continue;
            }
            if !labels
                .iter()
                .any(|x| x.to_lowercase() == name.to_lowercase())
            {
                labels.push(name.clone());
            }
            let color = label_color(lcolor);
            match label_seen.get(&name.to_lowercase()) {
                None => {
                    label_seen.insert(name.to_lowercase(), draft.labels.len());
                    draft.labels.push(DraftLabel { name, color });
                }
                Some(&at) => {
                    if color.is_some() && draft.labels[at].color.is_none() {
                        draft.labels[at].color = color;
                    }
                }
            }
        }

        // Checklists in the card's order, then any that only point at the card.
        let mut ordered: Vec<usize> = Vec::new();
        for id in arr(c.get("idChecklists")) {
            if let Some(&i) = checklist_by_id.get(s(Some(id)))
                && !ordered.contains(&i)
            {
                ordered.push(i);
            }
        }
        for &i in checklists_of_card
            .get(s(c.get("id")))
            .map_or(&[][..], Vec::as_slice)
        {
            if !ordered.contains(&i) {
                ordered.push(i);
            }
        }
        let with_items: Vec<usize> = ordered
            .into_iter()
            .filter(|&i| !items_of(all_checklists[i]).is_empty())
            .collect();
        let as_criteria = |i: usize| {
            mode == ChecklistMode::Criteria
                || (mode == ChecklistMode::Auto
                    && CRITERIA_NAME.is_match(s(all_checklists[i].get("name"))))
        };
        let mut criteria: Vec<DraftCriterion> = Vec::new();
        for &i in with_items.iter().filter(|&&i| as_criteria(i)) {
            for it in items_of(all_checklists[i]) {
                criteria.push(DraftCriterion {
                    text: js_trim(s(it.get("name"))).to_string(),
                    done: s(it.get("state")) == "complete",
                });
            }
        }
        let subtask_lists: Vec<usize> = with_items
            .iter()
            .copied()
            .filter(|&i| !as_criteria(i))
            .collect();
        let mut subtasks: Vec<DraftSubtask> = Vec::new();
        for &i in &subtask_lists {
            let cl = all_checklists[i];
            let prefix = if subtask_lists.len() > 1 {
                let n = js_trim(s(cl.get("name")));
                format!("{}: ", if n.is_empty() { "Checklist" } else { n })
            } else {
                String::new()
            };
            for it in items_of(cl) {
                let mut st = draft_subtask(format!("{prefix}{}", js_trim(s(it.get("name")))));
                st.status = if s(it.get("state")) == "complete" {
                    SubtaskStatus::Done
                } else {
                    SubtaskStatus::Todo
                };
                subtasks.push(st);
            }
        }

        let mut due_date = None;
        let due = s(c.get("due"));
        if !due.is_empty() {
            due_date = due_day(due);
            if due_date.is_none() {
                warn(
                    &mut draft,
                    &format!("Invalid due date \"{due}\", ignored"),
                    Some(row),
                );
            }
        }

        let mut task = draft_task(row, title);
        task.original.created_at = created_from_id(s(c.get("id")));
        let url = if s(c.get("shortUrl")).is_empty() {
            s(c.get("url"))
        } else {
            s(c.get("shortUrl"))
        };
        if !url.is_empty() {
            task.original.external_ref = Some(url.to_string());
        }
        if !arr(c.get("idMembers")).is_empty() {
            ignore_field(&mut draft, "members", 1);
        }
        if !arr(c.get("attachments")).is_empty() {
            ignore_field(&mut draft, "attachments", 1);
        }
        task.r#ref = r#ref;
        task.description =
            (!js_trim(s(c.get("desc"))).is_empty()).then(|| s(c.get("desc")).to_string());
        task.status = maps_to.unwrap_or(Status::Todo);
        task.archived = archived;
        task.labels = labels;
        task.subtasks = subtasks;
        task.criteria = criteria;
        task.due_date = due_date;
        draft.tasks.push(task);
    }

    if draft.tasks.is_empty() && draft.skipped == 0 {
        fail(&mut draft, "The board has no cards", None);
    }
    let status_values = status_counts
        .into_iter()
        .map(|(value, count, maps_to)| ImportStatusValue {
            value,
            count,
            maps_to,
        })
        .collect();
    Ok(TrelloImportDraft {
        draft,
        status_values,
    })
}
