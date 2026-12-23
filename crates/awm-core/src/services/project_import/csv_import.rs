//! CSV import parser (`services/project-import/csv-import.ts`, plan 3.4): column mapping, the awm / jira / asana /
//! trello-csv / generic presets and the value maps.
//!
//! Columns are mapped by header name (preset synonyms) or by `options.columns` (per column INDEX, null = ignore, wins
//! over the detection). Several columns may feed one multi-valued field (Jira repeats `Labels`); for single-valued
//! fields the first non-empty cell wins. Row numbers in issues are the record ordinal in the file, the header being
//! row 1 (blank lines are not counted, embedded newlines are).

use super::draft::{
    DraftSubtask, DraftTask, FieldCells, ImportDraft, draft_subtask, draft_task, empty_draft, fail,
    warn,
};
use super::presets::{ColumnSpec, detect_preset, preset_spec};
use super::value_maps::{
    Parsed, map_priority, map_status, normalise_value, parse_bool, parse_date_only, parse_estimate,
    parse_timestamp,
};
use crate::errors::AwmError;
use crate::services::csv::{CsvDelimiter, parse_csv, split_list, unguard_cell};
use awm_shared::model_a::{Priority, Status, SubtaskStatus};
use awm_shared::model_d::{
    ImportColumn, ImportDelimiter, ImportDetected, ImportOptions, ImportPreset, ImportStatusValue,
};
use regex::Regex;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

/// A parsed CSV file: the draft plus the preview extras the service copies into `ImportResult`.
#[derive(Debug, Clone)]
pub struct CsvImportDraft {
    pub draft: ImportDraft,
    /// One entry per column: header, the mapped field (None = ignored) and up to 3 sample values.
    pub columns: Vec<ImportColumn>,
    pub detected: ImportDetected,
    /// Distinct values of the status column and what they map to (None = unmapped: todo + warning).
    pub status_values: Vec<ImportStatusValue>,
}

const MAX_COLUMNS: usize = 500;
const SAMPLE_VALUES: usize = 3;
const SAMPLE_CHARS: usize = 100;
/// Fields several columns may feed (merged in column order).
const MULTI_FIELDS: &[&str] = &[
    "labels",
    "blocked_by",
    "subtasks",
    "files",
    "commits",
    "prs",
    "criteria",
];
const FIELD_PREFIX: &str = "field:";

static SUBTASK_LINE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*(?:[-*]\s+)?\[([ ~xX!])\]\s*(.*)$").expect("valid regex"));
static CRITERION_ITEM: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)^\s*\[( |x|X)\] ?(.*)$").expect("valid regex"));

fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// JS `s.slice(0, n)` on UTF-16 units (a pair is never split: Rust strings hold no lone surrogates).
fn slice_utf16(s: &str, max: usize) -> String {
    let mut units = 0;
    let mut out = String::new();
    for c in s.chars() {
        units += c.len_utf16();
        if units > max {
            break;
        }
        out.push(c);
    }
    out
}

fn subtask_mark(m: char) -> SubtaskStatus {
    match m {
        '~' => SubtaskStatus::InProgress,
        'x' | 'X' => SubtaskStatus::Done,
        '!' => SubtaskStatus::Blocked,
        _ => SubtaskStatus::Todo,
    }
}

/// `subtasks` cell: one subtask per line, `[ ] title` / `[~]` / `[x]` / `[!]`; a plain line is a todo subtask.
fn parse_subtask_lines(cell: &str) -> Vec<DraftSubtask> {
    let mut out = Vec::new();
    for line in cell.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let m = SUBTASK_LINE.captures(line);
        let title = js_trim(
            m.as_ref()
                .map_or(line, |c| c.get(2).map_or("", |x| x.as_str())),
        );
        if title.is_empty() {
            continue;
        }
        let status = m
            .and_then(|c| c[1].chars().next())
            .map_or(SubtaskStatus::Todo, subtask_mark);
        out.push(DraftSubtask {
            status,
            ..draft_subtask(title)
        });
    }
    out
}

/// `criteria` cell: items `[x] text` / `[ ] text`. An AWM export joins them with `; ` (`split_list`, guarded cell);
/// other files split on `;` / newlines. An item without a mark is an unticked criterion (the whole item is the text).
fn parse_criteria_cell(cell: &str, is_awm: bool) -> Vec<(String, bool)> {
    let items: Vec<String> = if is_awm {
        split_list(&unguard_cell(cell))
    } else {
        cell.split([';', '\r', '\n']).map(str::to_string).collect()
    };
    items
        .into_iter()
        .filter_map(|item| {
            let m = CRITERION_ITEM.captures(&item);
            let text = js_trim(m.as_ref().map_or(item.as_str(), |c| &c[2])).to_string();
            if text.is_empty() {
                None
            } else {
                Some((text, m.is_some_and(|c| &c[1] != " ")))
            }
        })
        .collect()
}

fn uniq(items: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    items
        .into_iter()
        .filter(|i| seen.insert(i.clone()))
        .collect()
}

fn delimiter_of(d: Option<ImportDelimiter>) -> Option<CsvDelimiter> {
    d.map(|d| match d {
        ImportDelimiter::Comma => CsvDelimiter::Comma,
        ImportDelimiter::Semicolon => CsvDelimiter::Semicolon,
        ImportDelimiter::Tab => CsvDelimiter::Tab,
    })
}

/// Parses a CSV file into a draft. InvalidInput (400) for a file it cannot read.
pub fn parse_csv_import(
    content: &str,
    options: &ImportOptions,
) -> Result<CsvImportDraft, AwmError> {
    let rows = parse_csv(content, delimiter_of(options.delimiter));
    if rows.is_empty() {
        return Err(AwmError::InvalidInput("The CSV file is empty".into()));
    }
    let has_header = options.has_header != Some(false);
    let empty: Vec<String> = Vec::new();
    let header_row = if has_header { &rows[0] } else { &empty };
    let data_rows = if has_header { &rows[1..] } else { &rows[..] };
    let row_base: i64 = if has_header { 2 } else { 1 }; // row number of data_rows[0]
    let width = data_rows
        .iter()
        .map(Vec::len)
        .max()
        .unwrap_or(0)
        .max(header_row.len());
    if width > MAX_COLUMNS {
        return Err(AwmError::InvalidInput(format!(
            "Too many columns (max {MAX_COLUMNS})"
        )));
    }

    let headers: Vec<String> = (0..width)
        .map(|i| {
            let h = header_row.get(i).map_or("", |h| js_trim(h));
            if h.is_empty() {
                format!("Column {}", i + 1)
            } else {
                h.to_string()
            }
        })
        .collect();
    let preset = if has_header {
        detect_preset(header_row)
    } else {
        ImportPreset::Generic
    };
    let is_awm = preset == ImportPreset::Awm;

    // Column -> spec: the user's mapping wins, else the preset's synonyms (first column of a single-valued field).
    let mut specs: Vec<Option<ColumnSpec>> = Vec::with_capacity(width);
    let mut taken: HashSet<String> = HashSet::new();
    for i in 0..width {
        let over = options.columns.as_ref().and_then(|c| c.get(i));
        let by_header = if has_header {
            header_row.get(i).and_then(|h| preset_spec(preset, h))
        } else {
            None
        };
        match over {
            Some(Some(field)) => specs.push(Some(ColumnSpec {
                field: field.clone(),
                hint: by_header
                    .as_ref()
                    .filter(|b| &b.field == field)
                    .and_then(|b| b.hint),
            })),
            Some(None) => specs.push(None),
            None => match by_header {
                Some(b)
                    if b.hint.is_some()
                        || MULTI_FIELDS.contains(&b.field.as_str())
                        || !taken.contains(&b.field) =>
                {
                    if b.hint.is_none() {
                        taken.insert(b.field.clone());
                    }
                    specs.push(Some(b));
                }
                _ => specs.push(None),
            },
        }
    }

    let mut draft = empty_draft();
    draft.field_cells = Some(if is_awm {
        FieldCells::Awm
    } else {
        FieldCells::Loose
    });
    draft.rows = data_rows.len();
    let columns: Vec<ImportColumn> = headers
        .iter()
        .enumerate()
        .map(|(index, header)| ImportColumn {
            index: index as i64,
            header: header.clone(),
            field: specs[index].as_ref().map(|s| s.field.clone()),
            sample: data_rows
                .iter()
                .map(|r| js_trim(r.get(index).map_or("", String::as_str)).to_string())
                .filter(|v| !v.is_empty())
                .take(SAMPLE_VALUES)
                .map(|v| slice_utf16(&v, SAMPLE_CHARS))
                .collect(),
        })
        .collect();
    let detected = ImportDetected { preset };
    let done = |draft: ImportDraft, status_values: Vec<ImportStatusValue>| CsvImportDraft {
        draft,
        columns: columns.clone(),
        detected,
        status_values,
    };

    if !specs
        .iter()
        .any(|s| s.as_ref().is_some_and(|s| s.field == "title"))
    {
        fail(
            &mut draft,
            if has_header {
                "No column is mapped to the title: map one"
            } else {
                "The file has no header row: map the columns (the title at least)"
            },
            None,
        );
        return Ok(done(draft, vec![]));
    }
    if data_rows.is_empty() {
        fail(&mut draft, "The file has no data rows", None);
        return Ok(done(draft, vec![]));
    }

    let status_map: Option<HashMap<String, Status>> = options
        .status_map
        .as_ref()
        .map(|m| m.iter().map(|(k, v)| (k.clone(), *v)).collect());
    let priority_map: Option<HashMap<String, Priority>> = options
        .priority_map
        .as_ref()
        .map(|m| m.iter().map(|(k, v)| (k.clone(), *v)).collect());
    // Distinct status values in first-seen order: (value, count).
    let mut status_counts: Vec<(String, usize)> = Vec::new();
    let mut status_index: HashMap<String, usize> = HashMap::new();
    let text = |v: &str| -> String {
        if is_awm {
            unguard_cell(v)
        } else {
            v.to_string()
        }
    };
    let split_cell = |v: &str| -> Vec<String> {
        if is_awm {
            split_list(v)
        } else {
            v.split([',', ';'])
                .map(|s| js_trim(s).to_string())
                .filter(|s| !s.is_empty())
                .collect()
        }
    };

    for (r, cells) in data_rows.iter().enumerate() {
        let row = row_base + r as i64;
        let mut single: HashMap<&str, &str> = HashMap::new();
        let mut multi: HashMap<&str, Vec<&str>> = HashMap::new();
        let mut field_cells: Map<String, Value> = Map::new();
        let mut seconds = false;

        for (i, spec) in specs.iter().enumerate() {
            let Some(spec) = spec else { continue };
            let raw = cells.get(i).map_or("", String::as_str);
            if js_trim(raw).is_empty() {
                continue;
            }
            let field = spec.field.as_str();
            if field == "key" {
                continue;
            }
            if let Some(name) = field.strip_prefix(FIELD_PREFIX) {
                // Custom field column: the first non-empty cell per field name wins; the service resolves it by type.
                let name = js_trim(name);
                if !name.is_empty() && !field_cells.contains_key(name) {
                    field_cells.insert(name.to_string(), Value::String(text(raw)));
                }
                continue;
            }
            if MULTI_FIELDS.contains(&field) {
                multi.entry(field).or_default().push(raw);
                continue;
            }
            if !single.contains_key(field) {
                single.insert(field, raw);
                if spec.hint.is_some() {
                    seconds = true;
                }
            }
        }
        let trimmed = |k: &str| js_trim(single.get(k).copied().unwrap_or("")).to_string();
        let status_raw = trimmed("status");
        let completed_raw = trimmed("completed_at");

        let title = js_trim(&text(single.get("title").copied().unwrap_or(""))).to_string();
        if title.is_empty() {
            warn(&mut draft, "Empty title: row skipped", Some(row));
            draft.skipped += 1;
            continue;
        }

        let mut task: DraftTask = draft_task(row, title);
        task.fields = field_cells;
        let or_null = |k: &str| -> Option<String> {
            let t = text(single.get(k).copied().unwrap_or(""));
            let t = js_trim(&t);
            (!t.is_empty()).then(|| t.to_string())
        };
        task.r#ref = or_null("ref");
        let description = text(single.get("description").copied().unwrap_or(""));
        task.description = (!js_trim(&description).is_empty()).then_some(description);
        task.milestone = or_null("milestone");
        task.sprint = or_null("sprint");
        task.parent_ref = or_null("parent");
        let notes = text(single.get("notes").copied().unwrap_or(""));
        task.notes = (!js_trim(&notes).is_empty()).then_some(notes);
        if let Some(e) = or_null("external_ref") {
            task.original.external_ref = Some(e);
        }

        // Status: a completion date (`completed_at`: Asana `Completed At`, the AWM export) wins; an unknown value is
        // todo + a warning (status_values lists it).
        let mut status = Status::Todo;
        if !status_raw.is_empty() {
            let mapped = map_status(&status_raw, status_map.as_ref());
            let key = normalise_value(&status_raw);
            match status_index.get(&key) {
                Some(&i) => status_counts[i].1 += 1,
                None => {
                    status_index.insert(key, status_counts.len());
                    status_counts.push((status_raw.clone(), 1));
                }
            }
            match mapped {
                Some(s) => status = s,
                None if completed_raw.is_empty() => warn(
                    &mut draft,
                    &format!("Status \"{status_raw}\" is not recognised: imported as todo"),
                    Some(row),
                ),
                None => {}
            }
        }
        if !completed_raw.is_empty() {
            status = Status::Done;
            if let Parsed::Value(at) = parse_timestamp(&completed_raw) {
                task.original.completed_at = Some(at);
            }
        }
        task.status = status;

        let priority_raw = trimmed("priority");
        if !priority_raw.is_empty() {
            match map_priority(&priority_raw, priority_map.as_ref()) {
                Some(p) => task.priority = p,
                None => warn(
                    &mut draft,
                    &format!("Priority \"{priority_raw}\" is not recognised: imported as p2"),
                    Some(row),
                ),
            }
        }

        if let Some(estimate_raw) = single.get("estimate") {
            match parse_estimate(estimate_raw, seconds) {
                Parsed::Invalid => fail(
                    &mut draft,
                    &format!(
                        "Invalid estimate \"{}\" (use S, M, L, XL, minutes, 30m, 2h or 1d)",
                        js_trim(estimate_raw)
                    ),
                    Some(row),
                ),
                Parsed::Value(e) => task.estimate = Some(e),
                Parsed::Blank => {}
            }
        }

        if let Some(archived_raw) = single.get("archived") {
            match parse_bool(archived_raw) {
                None => warn(
                    &mut draft,
                    &format!(
                        "Archived \"{}\" is not true / false: imported unarchived",
                        js_trim(archived_raw)
                    ),
                    Some(row),
                ),
                Some(b) => task.archived = b,
            }
        }

        if let Some(created_raw) = single.get("created_at") {
            match parse_timestamp(created_raw) {
                Parsed::Invalid => warn(
                    &mut draft,
                    &format!(
                        "Created date \"{}\" is not a date: dropped",
                        js_trim(created_raw)
                    ),
                    Some(row),
                ),
                Parsed::Value(at) => task.original.created_at = Some(at),
                Parsed::Blank => {}
            }
        }
        let changed = text(single.get("summary_changed").copied().unwrap_or(""));
        let remaining = text(single.get("summary_remaining").copied().unwrap_or(""));
        if !js_trim(&changed).is_empty() || !js_trim(&remaining).is_empty() {
            task.summary = Some(super::draft::DraftSummary {
                changed,
                remaining,
                lists: Default::default(),
            });
        }
        let list = |k: &str| -> Vec<String> {
            uniq(
                multi
                    .get(k)
                    .map(|cs| cs.iter().flat_map(|c| split_cell(&text(c))).collect())
                    .unwrap_or_default(),
            )
        };
        task.links = super::draft::DraftLinks {
            files: list("files"),
            commits: list("commits"),
            prs: list("prs"),
        };
        if let Some(due_raw) = single.get("due_date") {
            match parse_date_only(due_raw) {
                Parsed::Invalid => warn(
                    &mut draft,
                    &format!("Due date \"{}\" is not a date: dropped", js_trim(due_raw)),
                    Some(row),
                ),
                Parsed::Value(d) => task.due_date = Some(d),
                Parsed::Blank => {}
            }
        }

        task.labels = list("labels");
        task.blocked_by = list("blocked_by");
        task.subtasks = multi
            .get("subtasks")
            .map(|cs| {
                cs.iter()
                    .flat_map(|c| parse_subtask_lines(&text(c)))
                    .collect()
            })
            .unwrap_or_default();
        task.criteria = multi
            .get("criteria")
            .map(|cs| {
                cs.iter()
                    .flat_map(|c| parse_criteria_cell(c, is_awm))
                    .map(|(text, done)| super::draft::DraftCriterion { text, done })
                    .collect()
            })
            .unwrap_or_default();
        draft.tasks.push(task);
    }

    // A parent given by title (Asana `Parent task`) resolves to the unique task of that title.
    let mut refs: HashSet<String> = draft.tasks.iter().filter_map(|t| t.r#ref.clone()).collect();
    let mut by_title: HashMap<String, Vec<usize>> = HashMap::new();
    for (i, t) in draft.tasks.iter().enumerate() {
        by_title.entry(t.title.clone()).or_default().push(i);
    }
    for i in 0..draft.tasks.len() {
        let Some(parent_ref) = draft.tasks[i].parent_ref.clone() else {
            continue;
        };
        if parent_ref.is_empty() || refs.contains(&parent_ref) {
            continue;
        }
        let Some(matches) = by_title.get(&parent_ref) else {
            continue;
        };
        if matches.len() != 1 || matches[0] == i {
            continue;
        }
        let p = matches[0];
        let pref = match draft.tasks[p].r#ref.clone() {
            Some(r) => r,
            None => {
                let r = format!("csv-row-{}", draft.tasks[p].row);
                draft.tasks[p].r#ref = Some(r.clone());
                r
            }
        };
        refs.insert(pref.clone());
        draft.tasks[i].parent_ref = Some(pref);
    }

    let status_values = status_counts
        .into_iter()
        .map(|(value, count)| ImportStatusValue {
            maps_to: map_status(&value, status_map.as_ref()),
            value,
            count: count as i64,
        })
        .collect();
    Ok(done(draft, status_values))
}
