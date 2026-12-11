//! Custom field values on tasks (`services/task-fields.ts`, CONTRACT "Custom fields"): decoding, resolving inputs,
//! diffing / writing rows, the `fields` list filter and the display / portable forms. A function library over
//! `awm_db::repo::task_fields`: [`TasksService`](super::tasks) and `task_queries` call it, there is no service state.
//! Write functions take the connection of the caller's transaction (`tx.conn()`).

use crate::errors::AwmError;
use awm_db::repo::task_fields::{self as repo, SqlFrag, ValueCols, ValuesMode};
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_a::{
    CustomField, FIELD_TEXT_MAX, FieldDef, FieldType, FieldValue, MAX_MULTI_CHOICE,
    ParseFieldValueFailure, ParseFieldValueResult,
};
use awm_shared::model_b::FieldFilterClause;
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap};

pub use awm_db::repo::task_fields::{Bind, CursorValue, SortKey};

// ---------------------------------------------------------------------------
// STAND-IN (awm-shared helpers): `isFieldDate`, `parseFieldValue`, `formatFieldValue` of `packages/shared` are not in
// `awm-shared` yet (only their result types are). The ticket that ports them replaces the three functions below.
// ---------------------------------------------------------------------------

/// How an input names a choice option: by id (UI / REST `fieldValues`) or by name (MCP / import `fields`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum By {
    Id,
    Name,
}

/// JS `String.prototype.trim`.
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{FEFF}')
}

/// JS `Number(s)` for a string, finite results only (`' -1.5 '`, `'1e3'`, `'0x10'`); `None` otherwise.
pub fn js_number(s: &str) -> Option<f64> {
    let t = js_trim(s);
    if t.is_empty() {
        return None;
    }
    let radix = |p: &str, r| {
        t.strip_prefix(p)
            .or_else(|| t.strip_prefix(&p.to_uppercase()))
            .and_then(|d| u64::from_str_radix(d, r).ok())
            .map(|n| n as f64)
    };
    let decimal = || {
        // Rust also parses `inf` / `nan`; JS `Number` gives none of them a finite value.
        let digits = t.trim_start_matches(['+', '-']);
        digits
            .starts_with(|c: char| c.is_ascii_digit() || c == '.')
            .then(|| t.parse::<f64>().ok())
            .flatten()
    };
    let n = radix("0x", 16)
        .or_else(|| radix("0o", 8))
        .or_else(|| radix("0b", 2))
        .or_else(decimal)?;
    n.is_finite().then_some(n)
}

/// True for a `YYYY-MM-DD` string that is a real calendar date.
pub fn is_field_date(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10
        && b.iter().enumerate().all(|(i, c)| {
            if i == 4 || i == 7 {
                *c == b'-'
            } else {
                c.is_ascii_digit()
            }
        })
        && chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok()
}

fn type_str(t: FieldType) -> String {
    serde_json::to_value(t)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// What each type expects, for error messages.
fn expects(t: FieldType) -> String {
    match t {
        FieldType::Text => format!("text (1-{FIELD_TEXT_MAX} characters)"),
        FieldType::Number => "a number".into(),
        FieldType::Date => "a date YYYY-MM-DD".into(),
        FieldType::Choice => "one option".into(),
        FieldType::MultiChoice => format!("a list of options (at most {MAX_MULTI_CHOICE})"),
        FieldType::Boolean => "true or false".into(),
    }
}

/// Validates `raw` against the input type of the field (before option resolution): the trimmed value.
fn validate_input(t: FieldType, raw: &Value) -> Option<FieldValue> {
    let trimmed = |v: &Value| v.as_str().map(|s| js_trim(s).to_string());
    match t {
        FieldType::Text => trimmed(raw)
            .filter(|s| (1..=FIELD_TEXT_MAX).contains(&utf16_len(s)))
            .map(FieldValue::Text),
        FieldType::Number => match raw {
            Value::Number(n) => n.as_f64().filter(|n| n.is_finite()).map(FieldValue::Number),
            Value::String(s) => js_number(s).map(FieldValue::Number),
            _ => None,
        },
        FieldType::Date => trimmed(raw)
            .filter(|s| is_field_date(s))
            .map(FieldValue::Text),
        FieldType::Choice => trimmed(raw).filter(|s| !s.is_empty()).map(FieldValue::Text),
        FieldType::MultiChoice => {
            let items = raw.as_array()?;
            if items.len() > MAX_MULTI_CHOICE {
                return None;
            }
            items
                .iter()
                .map(|v| trimmed(v).filter(|s| !s.is_empty()))
                .collect::<Option<Vec<_>>>()
                .map(FieldValue::List)
        }
        FieldType::Boolean => raw.as_bool().map(FieldValue::Boolean),
    }
}

/// Parses one raw input value for `field` into its stored form. `null`, '' (or blank) and `[]` clear the value
/// (`value: None`). Choice values are option ids (`by` Id) or option names, case-insensitive (`by` Name); either way
/// the stored value is the option id (multi-choice: ids deduplicated, in option order). Numbers accept numeric
/// strings; dates must be real `YYYY-MM-DD` dates. `reason` tells an invalid value (400) from an unknown option (404).
pub fn parse_field_value(field: &FieldDef, raw: &Value, by: By) -> ParseFieldValueResult {
    let cleared = match raw {
        Value::Null => true,
        Value::String(s) => js_trim(s).is_empty(),
        Value::Array(a) => a.is_empty(),
        _ => false,
    };
    if cleared {
        return ParseFieldValueResult::Ok { value: None };
    }
    let label = field
        .name
        .as_ref()
        .map_or("Field".to_string(), |n| format!("Field {n}"));
    let Some(value) = validate_input(field.field_type, raw) else {
        return ParseFieldValueResult::Err {
            reason: ParseFieldValueFailure::Invalid,
            error: format!(
                "{label} ({}): expected {}",
                type_str(field.field_type),
                expects(field.field_type)
            ),
        };
    };
    if !field.field_type.is_choice() {
        return ParseFieldValueResult::Ok { value: Some(value) };
    }
    let refs: Vec<String> = match &value {
        FieldValue::List(l) => l.clone(),
        FieldValue::Text(s) => vec![s.clone()],
        _ => vec![],
    };
    let mut picked: Vec<&str> = vec![];
    for r in &refs {
        let found = field.options.iter().find(|o| match by {
            By::Id => &o.id == r,
            By::Name => o.name.to_lowercase() == r.to_lowercase(),
        });
        let Some(option) = found else {
            let options = field
                .options
                .iter()
                .map(|o| match by {
                    By::Id => format!("{} ({})", o.id, o.name),
                    By::Name => o.name.clone(),
                })
                .collect::<Vec<_>>()
                .join(", ");
            return ParseFieldValueResult::Err {
                reason: ParseFieldValueFailure::UnknownOption,
                error: format!("{label}: unknown option \"{r}\" (options: {options})"),
            };
        };
        if !picked.contains(&option.id.as_str()) {
            picked.push(&option.id);
        }
    }
    let value = if field.field_type == FieldType::Choice {
        FieldValue::Text(picked[0].to_string())
    } else {
        FieldValue::List(
            field
                .options
                .iter()
                .filter(|o| picked.contains(&o.id.as_str()))
                .map(|o| o.id.clone())
                .collect(),
        )
    };
    ParseFieldValueResult::Ok { value: Some(value) }
}

/// A stored value in display / portable form (activity, MCP, export): choice option ids become option names (unknown
/// ids are dropped; a choice whose option is gone is `None`); every other type is returned unchanged.
pub fn format_field_value(field: &FieldDef, value: Option<&FieldValue>) -> Option<FieldValue> {
    let value = value?;
    if !field.field_type.is_choice() {
        return Some(value.clone());
    }
    let name_of = |id: &str| {
        field
            .options
            .iter()
            .find(|o| o.id == id)
            .map(|o| o.name.clone())
    };
    match (field.field_type, value) {
        (FieldType::Choice, FieldValue::Text(id)) => name_of(id).map(FieldValue::Text),
        (FieldType::Choice, _) => None,
        (_, FieldValue::List(ids)) => Some(FieldValue::List(
            ids.iter().filter_map(|id| name_of(id)).collect(),
        )),
        _ => None,
    }
}

fn def_of(f: &CustomField) -> FieldDef {
    FieldDef {
        field_type: f.field_type,
        options: f.options.clone(),
        name: Some(f.name.clone()),
    }
}

// ---------------------------------------------------------------------------
// Decoding / encoding
// ---------------------------------------------------------------------------

/// A stored row as a value of a `field_type` field (`None` for an empty / mismatched row).
pub fn decode_field_value(field_type: FieldType, row: &ValueCols) -> Option<FieldValue> {
    match field_type {
        FieldType::Number => row.value_num.map(FieldValue::Number),
        FieldType::Boolean => row.value_num.map(|n| FieldValue::Boolean(n != 0.0)),
        FieldType::MultiChoice => row
            .value_json
            .as_deref()
            .and_then(|j| serde_json::from_str::<Vec<String>>(j).ok())
            .filter(|l| !l.is_empty())
            .map(FieldValue::List),
        _ => row.value_text.clone().map(FieldValue::Text),
    }
}

/// The value columns of a `field_type` field holding `value` (exactly one set). A value of another shape than the
/// type takes (the parser never produces one) gives no column set.
pub fn encode_field_value(field_type: FieldType, value: &FieldValue) -> ValueCols {
    let mut cols = ValueCols::default();
    match (field_type, value) {
        (FieldType::Number, FieldValue::Number(n)) => cols.value_num = Some(*n),
        (FieldType::Boolean, FieldValue::Boolean(b)) => cols.value_num = Some(f64::from(*b)),
        (FieldType::MultiChoice, FieldValue::List(l)) => {
            cols.value_json = serde_json::to_string(l).ok();
        }
        (FieldType::Number | FieldType::Boolean | FieldType::MultiChoice, _) => {}
        (_, FieldValue::Text(s)) => cols.value_text = Some(s.clone()),
        _ => {}
    }
    cols
}

/// Equality of two stored values (lists element-wise).
pub fn same_field_value(a: Option<&FieldValue>, b: Option<&FieldValue>) -> bool {
    a == b
}

/// Field values per task matching `scope` (a condition on `tasks`), by field id, live (not archived) fields only:
/// `List` = the fields shown on cards or rows (`onCard || inList`) plus every choice and boolean field, `Group` =
/// only the choice and boolean fields (the task index), `All` = every live field (the detail).
pub async fn field_values_by_task(
    conn: &mut SqliteConnection,
    scope: &SqlFrag,
    mode: ValuesMode,
) -> Result<HashMap<String, BTreeMap<String, FieldValue>>, AwmError> {
    let mut map: HashMap<String, BTreeMap<String, FieldValue>> = HashMap::new();
    for (task_id, field_id, ty, cols) in repo::field_values_by_task(conn, scope, mode).await? {
        let Ok(t) = serde_json::from_value::<FieldType>(Value::String(ty)) else {
            continue;
        };
        if let Some(v) = decode_field_value(t, &cols) {
            map.entry(task_id).or_default().insert(field_id, v);
        }
    }
    Ok(map)
}

/// Every stored value of the task (archived fields included), by field id; with `field_ids` only those.
pub async fn stored_field_values(
    conn: &mut SqliteConnection,
    task_id: &str,
    field_ids: Option<&[String]>,
) -> Result<HashMap<String, ValueCols>, AwmError> {
    if field_ids.is_some_and(<[String]>::is_empty) {
        return Ok(HashMap::new());
    }
    Ok(repo::stored_values(conn, task_id)
        .await?
        .into_iter()
        .filter(|(id, _)| field_ids.is_none_or(|ids| ids.contains(id)))
        .collect())
}

// ---------------------------------------------------------------------------
// Resolving task inputs
// ---------------------------------------------------------------------------

/// A resolved input value: the field and its stored-form value (`None` = clear).
#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedFieldValue {
    pub field: CustomField,
    pub value: Option<FieldValue>,
}

/// The resolved values of one input, by field id, in input order (a later value of a field replaces the earlier one in
/// place, as a JS `Map`).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct ResolvedFields(Vec<ResolvedFieldValue>);

impl ResolvedFields {
    fn set(&mut self, v: ResolvedFieldValue) {
        match self.0.iter_mut().find(|r| r.field.id == v.field.id) {
            Some(slot) => *slot = v,
            None => self.0.push(v),
        }
    }

    pub fn get(&self, field_id: &str) -> Option<&ResolvedFieldValue> {
        self.0.iter().find(|r| r.field.id == field_id)
    }

    pub fn iter(&self) -> impl Iterator<Item = &ResolvedFieldValue> {
        self.0.iter()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

/// What `resolve_field_input` needs of the fields service (`FieldLookup`). Sync like the Node one: the caller reads
/// the project's fields first (see [`FieldCatalog`]).
pub trait FieldLookup {
    fn get(&self, id: &str) -> Option<CustomField>;
    /// NotFound `Field not found: <name> (available: ...)` for an unknown name.
    fn must_get_by_name(&self, project_id: &str, name: &str) -> Result<CustomField, AwmError>;
    /// Live (not archived) fields of the project in position order.
    fn live_of(&self, project_id: &str) -> Vec<CustomField>;
}

// STAND-IN (fields service, not ported yet): a `FieldLookup` over fields the caller already loaded (every field of
// the project, archived included, in position order).
#[derive(Debug, Clone, Default)]
pub struct FieldCatalog(pub Vec<CustomField>);

impl FieldLookup for FieldCatalog {
    fn get(&self, id: &str) -> Option<CustomField> {
        self.0.iter().find(|f| f.id == id).cloned()
    }

    fn must_get_by_name(&self, project_id: &str, name: &str) -> Result<CustomField, AwmError> {
        // Case-insensitive lookup (the column is COLLATE NOCASE).
        let wanted = js_trim(name).to_lowercase();
        if let Some(f) = self
            .0
            .iter()
            .find(|f| f.project_id == project_id && f.name.to_lowercase() == wanted)
        {
            return Ok(f.clone());
        }
        let names: Vec<String> = self
            .live_of(project_id)
            .into_iter()
            .map(|f| f.name)
            .collect();
        Err(AwmError::NotFound(format!(
            "Field not found: {name} ({})",
            if names.is_empty() {
                "none defined".to_string()
            } else {
                format!("available: {}", names.join(", "))
            }
        )))
    }

    fn live_of(&self, project_id: &str) -> Vec<CustomField> {
        self.0
            .iter()
            .filter(|f| f.project_id == project_id && f.archived_at.is_none())
            .cloned()
            .collect()
    }
}

/// The field values a task input asks for (CONTRACT "Custom fields"): `field_values` (by field id, option ids) and
/// `fields` (by name, any case, option names), `fields` winning per field; `None` when neither is given. Errors
/// (returned before anything is written): unknown field NotFound (`Field not found: <ref> (available: ...)`),
/// another project's field Conflict, archived field Conflict (`Field <name> is archived`), invalid value InvalidInput
/// (names the field and the expected type), unknown option NotFound (lists the options).
pub fn resolve_field_input(
    lookup: &dyn FieldLookup,
    project_id: &str,
    field_values: Option<&BTreeMap<String, Value>>,
    fields: Option<&BTreeMap<String, Value>>,
) -> Result<Option<ResolvedFields>, AwmError> {
    if field_values.is_none() && fields.is_none() {
        return Ok(None);
    }
    let mut out = ResolvedFields::default();
    let mut accept = |field: CustomField, raw: &Value, by: By| -> Result<(), AwmError> {
        if field.archived_at.is_some() {
            return Err(AwmError::Conflict(format!(
                "Field {} is archived",
                field.name
            )));
        }
        match parse_field_value(&def_of(&field), raw, by) {
            ParseFieldValueResult::Ok { value } => {
                out.set(ResolvedFieldValue { field, value });
                Ok(())
            }
            ParseFieldValueResult::Err {
                reason: ParseFieldValueFailure::UnknownOption,
                error,
            } => Err(AwmError::NotFound(error)),
            ParseFieldValueResult::Err { error, .. } => Err(AwmError::InvalidInput(error)),
        }
    };
    for (id, raw) in field_values.into_iter().flatten() {
        let Some(field) = lookup.get(id) else {
            let names: Vec<String> = lookup
                .live_of(project_id)
                .iter()
                .map(|f| format!("{} ({})", f.id, f.name))
                .collect();
            return Err(AwmError::NotFound(format!(
                "Field not found: {id} ({})",
                if names.is_empty() {
                    "none defined".to_string()
                } else {
                    format!("available: {}", names.join(", "))
                }
            )));
        };
        if field.project_id != project_id {
            return Err(AwmError::Conflict(format!(
                "Field {} belongs to another project",
                field.name
            )));
        }
        accept(field, raw, By::Id)?;
    }
    for (name, raw) in fields.into_iter().flatten() {
        accept(lookup.must_get_by_name(project_id, name)?, raw, By::Name)?;
    }
    Ok(Some(out))
}

/// `Name (type)` or `Name (choice: a, b)`, for the required-fields message.
fn describe_field(f: &CustomField) -> String {
    if f.field_type.is_choice() {
        let names: Vec<&str> = f.options.iter().map(|o| o.name.as_str()).collect();
        format!(
            "{} ({}: {})",
            f.name,
            type_str(f.field_type),
            names.join(", ")
        )
    } else {
        format!("{} ({})", f.name, type_str(f.field_type))
    }
}

/// Conflict `Required fields missing: A (choice: x, y), B (date)` when a live required field of `live` has no value
/// in `resolved` (CONTRACT "Custom fields", required); `prefix` names the item of a bulk create.
pub fn assert_required_fields(
    live: &[CustomField],
    resolved: Option<&ResolvedFields>,
    prefix: &str,
) -> Result<(), AwmError> {
    let missing: Vec<String> = live
        .iter()
        .filter(|f| {
            f.required
                && resolved
                    .and_then(|r| r.get(&f.id))
                    .is_none_or(|r| r.value.is_none())
        })
        .map(describe_field)
        .collect();
    if missing.is_empty() {
        return Ok(());
    }
    Err(AwmError::Conflict(format!(
        "{prefix}Required fields missing: {}",
        missing.join(", ")
    )))
}

// ---------------------------------------------------------------------------
// Diffing and writing
// ---------------------------------------------------------------------------

/// One changed field value of a task: stored forms (`None` = unset).
#[derive(Debug, Clone, PartialEq)]
pub struct FieldChange {
    pub field: CustomField,
    pub from: Option<FieldValue>,
    pub to: Option<FieldValue>,
}

/// The changes `resolved` makes to the task's stored values (MERGE: other fields untouched; equal values skipped).
/// `forbid_clear_required`: clearing a set value of a required field is a Conflict (updates; CONTRACT "Custom fields").
pub async fn plan_field_changes(
    conn: &mut SqliteConnection,
    task_id: &str,
    resolved: &ResolvedFields,
    forbid_clear_required: bool,
) -> Result<Vec<FieldChange>, AwmError> {
    let ids: Vec<String> = resolved.iter().map(|r| r.field.id.clone()).collect();
    let stored = stored_field_values(conn, task_id, Some(&ids)).await?;
    let mut changes = vec![];
    for ResolvedFieldValue { field, value } in resolved.iter() {
        let from = stored
            .get(&field.id)
            .and_then(|row| decode_field_value(field.field_type, row));
        if same_field_value(from.as_ref(), value.as_ref()) {
            continue;
        }
        if value.is_none() && forbid_clear_required && field.required {
            return Err(AwmError::Conflict(format!(
                "Field {} is required; it cannot be cleared",
                field.name
            )));
        }
        changes.push(FieldChange {
            field: field.clone(),
            from,
            to: value.clone(),
        });
    }
    Ok(changes)
}

/// A value as JSON the way `JSON.stringify` writes it (`3`, not `3.0`, for a whole number).
fn to_json(v: Option<FieldValue>) -> Value {
    match v {
        None => Value::Null,
        Some(FieldValue::Number(n)) if n.fract() == 0.0 && n.abs() < 1e15 => Value::from(n as i64),
        Some(v) => serde_json::to_value(v).unwrap_or(Value::Null),
    }
}

/// `task.updated` `fields` payload: `{<name>: {from, to}}` in display form (option names; null = unset).
pub fn field_diff_payload(changes: &[FieldChange]) -> Map<String, Value> {
    let mut out = Map::new();
    for c in changes {
        let def = def_of(&c.field);
        let mut diff = Map::new();
        diff.insert(
            "from".into(),
            to_json(format_field_value(&def, c.from.as_ref())),
        );
        diff.insert(
            "to".into(),
            to_json(format_field_value(&def, c.to.as_ref())),
        );
        out.insert(c.field.name.clone(), Value::Object(diff));
    }
    out
}

/// Writes `changes` (upsert / delete rows); call it inside the caller's transaction.
pub async fn apply_field_changes(
    conn: &mut SqliteConnection,
    task_id: &str,
    changes: &[FieldChange],
    ts: &str,
) -> Result<(), AwmError> {
    for FieldChange { field, to, .. } in changes {
        match to {
            None => repo::delete_value(conn, task_id, &field.id).await?,
            Some(v) => {
                let cols = encode_field_value(field.field_type, v);
                repo::upsert_value(conn, task_id, &field.id, &cols, ts).await?;
            }
        }
    }
    Ok(())
}

/// Copies every value row of `from_task_id` (archived fields included) to `to_task_id` (clone).
pub async fn copy_field_values(
    conn: &mut SqliteConnection,
    from_task_id: &str,
    to_task_id: &str,
    ts: &str,
) -> Result<(), AwmError> {
    Ok(repo::copy_values(conn, from_task_id, to_task_id, ts).await?)
}

/// Values by field id in portable / display form by field name (`{<name>: value}`, option names): only the fields of
/// `fields` with a value, in `fields` order (CONTRACT "Custom fields", export shape). Used by activity, export, MCP.
pub fn named_field_values(
    fields: &[CustomField],
    values: Option<&BTreeMap<String, FieldValue>>,
) -> Map<String, Value> {
    let mut out = Map::new();
    let Some(values) = values else { return out };
    for f in fields {
        let v = format_field_value(&def_of(f), values.get(&f.id));
        match v {
            None => {}
            Some(FieldValue::List(l)) if l.is_empty() => {}
            Some(v) => {
                out.insert(f.name.clone(), to_json(Some(v)));
            }
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Sorting by a field and the `fields` list filter (SQL fragments on `tasks`, see `repo::task_fields`)
// ---------------------------------------------------------------------------

/// The per-task sort key of a sortable field (an expression on `tasks`, NULL = no value); see `repo::sort_key`.
pub fn field_sort_key(field: &CustomField) -> SortKey {
    let ids: Vec<String> = field.options.iter().map(|o| o.id.clone()).collect();
    repo::sort_key(&type_str(field.field_type), &field.id, &ids)
}

/// A finite number from a range bound; InvalidInput otherwise.
fn number_bound(raw: &str, field: &CustomField) -> Result<f64, AwmError> {
    js_number(raw).ok_or_else(|| {
        AwmError::InvalidInput(format!(
            "fields filter on {} (number): \"{raw}\" is not a number",
            field.name
        ))
    })
}

/// Condition on `tasks` for one `fields` clause. `field` `None` (unknown id, or another project's) matches nothing;
/// an expression the field's type does not take is an InvalidInput (400).
pub fn field_clause_match(
    clause: &FieldFilterClause,
    field: Option<&CustomField>,
) -> Result<SqlFrag, AwmError> {
    let Some(field) = field else {
        return Ok(SqlFrag::zero());
    };
    let bad = |expr: &str| {
        AwmError::InvalidInput(format!(
            "fields filter on {} ({}): {expr} is not valid for this type",
            field.name,
            type_str(field.field_type)
        ))
    };
    match clause {
        FieldFilterClause::None { .. } => Ok(repo::match_none(&field.id)),
        FieldFilterClause::Any { .. } => Ok(repo::match_any(&field.id)),
        FieldFilterClause::In { values, .. } => match field.field_type {
            FieldType::Choice => Ok(repo::match_choice_in(&field.id, values)),
            FieldType::MultiChoice => Ok(repo::match_multi_in(&field.id, values)),
            _ => Err(bad("option ids")),
        },
        FieldFilterClause::Bool { bool, .. } => {
            if field.field_type != FieldType::Boolean {
                return Err(bad(&bool.to_string()));
            }
            Ok(repo::match_bool(&field.id, *bool))
        }
        FieldFilterClause::Range { min, max, .. } => match field.field_type {
            FieldType::Number => {
                let lo = min.as_deref().map(|m| number_bound(m, field)).transpose()?;
                let hi = max.as_deref().map(|m| number_bound(m, field)).transpose()?;
                Ok(repo::match_number_range(&field.id, lo, hi))
            }
            FieldType::Date => {
                for b in [min, max].into_iter().flatten() {
                    if !is_field_date(b) {
                        return Err(AwmError::InvalidInput(format!(
                            "fields filter on {} (date): \"{b}\" is not a date YYYY-MM-DD",
                            field.name
                        )));
                    }
                }
                Ok(repo::match_date_range(
                    &field.id,
                    min.as_deref(),
                    max.as_deref(),
                ))
            }
            _ => Err(bad("a range")),
        },
    }
}

fn clause_field_id(c: &FieldFilterClause) -> &str {
    match c {
        FieldFilterClause::None { field_id }
        | FieldFilterClause::Any { field_id }
        | FieldFilterClause::In { field_id, .. }
        | FieldFilterClause::Bool { field_id, .. }
        | FieldFilterClause::Range { field_id, .. } => field_id,
    }
}

/// Condition on `tasks`: every clause matches (AND); `defs` = the project's fields (archived included).
pub fn field_filter_match(
    clauses: &[FieldFilterClause],
    defs: &[CustomField],
) -> Result<Option<SqlFrag>, AwmError> {
    let parts = clauses
        .iter()
        .map(|c| {
            let field = defs.iter().find(|f| f.id == clause_field_id(c));
            field_clause_match(c, field)
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(SqlFrag::and_all(parts))
}

/// `q` term condition on `tasks`: a value of a live text field of the task matches the LIKE `pattern` (escaped).
pub fn text_field_term_match(pattern: &str) -> SqlFrag {
    repo::text_term_match(pattern)
}

#[cfg(test)]
mod tests;
