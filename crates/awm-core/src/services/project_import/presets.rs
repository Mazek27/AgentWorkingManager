//! CSV presets (`services/project-import/presets.ts`): header synonyms (normalised with `normalise_value`) -> import
//! field, per source tool. The best preset is the one with the most matched headers (>= 2).

use super::value_maps::normalise_value;
use awm_shared::model_d::ImportPreset;
use regex::Regex;
use std::{collections::HashSet, sync::LazyLock};

/// How a column's cells are read beyond the field itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ColumnHint {
    /// `estimate` cells are seconds (Jira `Original Estimate`).
    Seconds,
}

/// `field` is an `IMPORT_FIELDS` name or `field:<custom field name>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ColumnSpec {
    pub field: String,
    pub hint: Option<ColumnHint>,
}

type Table = &'static [(&'static str, &'static str)];

const AWM: Table = &[
    ("ref", "ref"),
    ("title", "title"),
    ("description", "description"),
    ("status", "status"),
    ("priority", "priority"),
    ("estimate", "estimate"),
    ("labels", "labels"),
    ("milestone", "milestone"),
    ("blocked by", "blocked_by"),
    ("archived", "archived"),
    ("created at", "created_at"),
    ("completed at", "completed_at"),
    ("notes", "notes"),
    ("subtasks", "subtasks"),
    ("external ref", "external_ref"),
    ("summary changed", "summary_changed"),
    ("summary remaining", "summary_remaining"),
    ("files", "files"),
    ("commits", "commits"),
    ("prs", "prs"),
    ("key", "key"),
    ("parent", "parent"),
    ("due date", "due_date"),
    ("sprint", "sprint"),
    ("criteria", "criteria"),
];

const JIRA: Table = &[
    ("summary", "title"),
    ("description", "description"),
    ("status", "status"),
    ("priority", "priority"),
    ("labels", "labels"),
    ("issue key", "ref"),
    ("original estimate", "estimate"),
    ("due date", "due_date"),
    ("created", "created_at"),
    ("parent", "parent"),
    ("sprint", "sprint"),
];

const ASANA: Table = &[
    ("name", "title"),
    ("notes", "description"),
    ("section/column", "status"),
    ("completed at", "completed_at"),
    ("tags", "labels"),
    ("parent task", "parent"),
    ("due date", "due_date"),
    ("task id", "ref"),
    ("created at", "created_at"),
];

const TRELLO: Table = &[
    ("card name", "title"),
    ("card description", "description"),
    ("list name", "status"),
    ("labels", "labels"),
    ("checklist", "subtasks"),
    ("checklist items", "subtasks"),
    ("due date", "due_date"),
    ("card id", "ref"),
    ("card url", "external_ref"),
];

/// Extra title headers of a file that matches no preset (the AWM names still apply; they win on a clash).
const GENERIC_EXTRA: Table = &[("name", "title"), ("task", "title"), ("subject", "title")];

/// Tie-break order: the foreign tools are more specific than the AWM names they share.
const PRESET_ORDER: [ImportPreset; 4] = [
    ImportPreset::Jira,
    ImportPreset::Asana,
    ImportPreset::TrelloCsv,
    ImportPreset::Awm,
];

fn table(preset: ImportPreset) -> Option<Table> {
    match preset {
        ImportPreset::Jira => Some(JIRA),
        ImportPreset::Asana => Some(ASANA),
        ImportPreset::TrelloCsv => Some(TRELLO),
        ImportPreset::Awm => Some(AWM),
        ImportPreset::Generic => None,
    }
}

fn lookup(t: Table, key: &str) -> Option<&'static str> {
    t.iter().find(|(k, _)| *k == key).map(|(_, f)| *f)
}

pub fn normalise_header(header: &str) -> String {
    normalise_value(header)
}

// `.` of JS excludes \n \r U+2028 U+2029.
static CUSTOM: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\s*field:\s*([^\n\r\u{2028}\u{2029}]{1,100}?)\s*$").expect("valid regex")
});

/// The column spec a preset gives a header (`Generic` = the AWM names plus a few title synonyms), if any.
pub fn preset_spec(preset: ImportPreset, header: &str) -> Option<ColumnSpec> {
    if let Some(c) = CUSTOM.captures(header) {
        return Some(ColumnSpec {
            field: format!("field:{}", &c[1]),
            hint: None,
        });
    }
    let key = normalise_header(header);
    let field = match table(preset) {
        Some(t) => lookup(t, &key),
        None => lookup(AWM, &key).or_else(|| lookup(GENERIC_EXTRA, &key)),
    }?;
    let hint = (preset == ImportPreset::Jira && field == "estimate").then_some(ColumnHint::Seconds);
    Some(ColumnSpec {
        field: field.to_string(),
        hint,
    })
}

/// The preset matching most of the headers (at least 2, ties by `PRESET_ORDER`), else `Generic`.
pub fn detect_preset<S: AsRef<str>>(headers: &[S]) -> ImportPreset {
    let keys: HashSet<String> = headers
        .iter()
        .map(|h| normalise_header(h.as_ref()))
        .collect();
    let mut best = ImportPreset::Generic;
    let mut best_score = 1;
    for name in PRESET_ORDER {
        let t = table(name).expect("named preset");
        let score = keys.iter().filter(|k| lookup(t, k).is_some()).count();
        if score > best_score {
            best = name;
            best_score = score;
        }
    }
    best
}

#[cfg(test)]
mod tests {
    use super::*;

    // No vitest file pins presets (csv-import tests cover them through the parser); basic behaviour only.
    #[test]
    fn detects_the_best_preset_and_maps_headers() {
        assert_eq!(
            detect_preset(&["Summary", "Issue key", "Status"]),
            ImportPreset::Jira
        );
        assert_eq!(
            detect_preset(&["Card Name", "List Name"]),
            ImportPreset::TrelloCsv
        );
        assert_eq!(detect_preset(&["Name", "Foo"]), ImportPreset::Generic);
        // Tie (title/status/priority all AWM): AWM only when it scores >= 2 and nothing foreign beats it.
        assert_eq!(detect_preset(&["title", "status"]), ImportPreset::Awm);
        let est = preset_spec(ImportPreset::Jira, "Original_Estimate").unwrap();
        assert_eq!(est.field, "estimate");
        assert_eq!(est.hint, Some(ColumnHint::Seconds));
        assert_eq!(
            preset_spec(ImportPreset::Awm, "estimate").unwrap().hint,
            None
        );
        assert_eq!(
            preset_spec(ImportPreset::Generic, "Subject").unwrap().field,
            "title"
        );
        assert_eq!(
            preset_spec(ImportPreset::Jira, " Field:  Story Points ")
                .unwrap()
                .field,
            "field:Story Points"
        );
        assert!(preset_spec(ImportPreset::Jira, "nope").is_none());
    }
}
