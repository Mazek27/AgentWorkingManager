//! Typed per-project custom field definitions (`services/fields.ts`, CONTRACT "Custom fields"): definitions only, task
//! values live in `task_field_values` (see `task_fields`). Names are unique per project, case-insensitively; the type
//! is immutable. Every mutation records `field.*` activity (taskId null) and emits `field.changed` after commit; a
//! change visible on tasks with a value (rename, options, archive / unarchive, onCard / inList, delete) also emits
//! `task.changed {projectId}`. SQL lives in `awm_db::repo::fields`.
//!
//! Reads come in two forms: the pool form (`get`, `all_of`, ..) and the `*_in` form taking the caller's connection
//! (`tx.conn()`), for another service's transaction (the tasks service resolves field values inside its own).

use super::activity::{ActivityService, RecordActivityInput};
use super::agents::AgentsService;
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::task_fields::field_clause_match;
use crate::errors::AwmError;
use crate::util::{new_id, now};
use awm_db::repo::fields as repo;
use awm_db::rows::CustomFieldsRow;
use awm_db::sqlx::SqliteConnection;
use awm_db::{Tx, repo::projects as projects_repo};
use awm_shared::model_a::{
    ActivityType, CreateFieldInput, CustomField, CustomFieldWithCount, DefineFieldInput,
    FieldOption, FieldType, LABEL_COLORS, LabelColor, MAX_FIELD_OPTIONS, MAX_FIELDS_PER_PROJECT,
    NewFieldOption, UpdateFieldInput, UpdateFieldOption, normalize_define_field_options,
};
use awm_shared::model_b::FieldFilterClause;
use awm_shared::model_d::{ServerEvent, ServerEventType};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

#[derive(Clone)]
pub struct FieldsService {
    ctx: ServiceContext,
    activity: std::sync::Arc<ActivityService>,
    agents: std::sync::Arc<AgentsService>,
}

impl Service for FieldsService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
        }
    }
}

// --- helpers

/// JS `String.prototype.trim`.
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{FEFF}')
}

fn type_str(t: FieldType) -> String {
    serde_json::to_value(t)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

/// STAND-IN (labels service, `firstUnusedColor`): the first palette colour none of `used` has, else gray.
fn first_unused_color(used: &[LabelColor]) -> LabelColor {
    LABEL_COLORS
        .iter()
        .filter_map(|c| serde_json::from_value::<LabelColor>(Value::String((*c).into())).ok())
        .find(|c| !used.contains(c))
        .unwrap_or(LabelColor::Gray)
}

/// A UNIQUE violation (another process inserted the same name first) becomes a Conflict.
fn map_unique(name: &str, e: awm_db::sqlx::Error) -> AwmError {
    if let awm_db::sqlx::Error::Database(d) = &e
        && d.is_unique_violation()
    {
        return AwmError::Conflict(format!("Field name already exists: {name}"));
    }
    e.into()
}

fn to_field(r: CustomFieldsRow) -> Result<CustomField, AwmError> {
    let bad = |what: &str, e: serde_json::Error| {
        AwmError::Internal(format!("field {}: bad {what}: {e}", r.id))
    };
    let field_type: FieldType =
        serde_json::from_value(Value::String(r.r#type.clone())).map_err(|e| bad("type", e))?;
    let options: Vec<FieldOption> =
        serde_json::from_str(&r.options).map_err(|e| bad("options", e))?;
    Ok(CustomField {
        id: r.id,
        project_id: r.project_id,
        name: r.name,
        on_card: r.on_card,
        in_list: r.in_list,
        filterable: r.filterable,
        required: r.required,
        position: r.position,
        archived_at: r.archived_at,
        created_at: r.created_at,
        updated_at: r.updated_at,
        field_type,
        options,
    })
}

fn options_json(options: &[FieldOption]) -> Result<String, AwmError> {
    serde_json::to_string(options).map_err(|e| AwmError::Internal(e.to_string()))
}

fn emit_field_changed(tx: &mut Tx<ServerEvent>, project_id: &str) {
    tx.emit(ServerEvent::new(ServerEventType::FieldChanged, project_id));
}

fn emit_task_changed(tx: &mut Tx<ServerEvent>, project_id: &str) {
    tx.emit(ServerEvent::new(ServerEventType::TaskChanged, project_id));
}

/// Rewrites positions to 1..n in `ordered` order, touching only rows that change.
async fn renumber(
    conn: &mut SqliteConnection,
    ordered: &[(String, i64)],
    ts: &str,
) -> Result<(), AwmError> {
    for (i, (id, position)) in ordered.iter().enumerate() {
        let want = i as i64 + 1;
        if *position != want {
            repo::set_position(conn, id, want, ts).await?;
        }
    }
    Ok(())
}

/// JS `String(n)` for the numbers a `fields` filter takes (integers print without a fraction).
fn js_num_string(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e15 {
        format!("{}", n as i64)
    } else {
        format!("{n}")
    }
}

fn bad_filter(field: &CustomField, why: &str) -> AwmError {
    AwmError::InvalidInput(format!(
        "Field {} ({}): {why}",
        field.name,
        type_str(field.field_type)
    ))
}

impl FieldsService {
    // --- reads on the caller's connection (usable inside a transaction)

    /// `None` for an unknown id.
    pub async fn get_in(
        conn: &mut SqliteConnection,
        id: &str,
    ) -> Result<Option<CustomField>, AwmError> {
        repo::get(conn, id).await?.map(to_field).transpose()
    }

    /// NotFound `Field not found: <id>` for an unknown id.
    pub async fn must_get_in(
        conn: &mut SqliteConnection,
        id: &str,
    ) -> Result<CustomField, AwmError> {
        Self::get_in(conn, id)
            .await?
            .ok_or_else(|| AwmError::not_found("Field", id, None))
    }

    /// Case-insensitive lookup (the column is COLLATE NOCASE); the name is trimmed.
    pub async fn get_by_name_in(
        conn: &mut SqliteConnection,
        project_id: &str,
        name: &str,
    ) -> Result<Option<CustomField>, AwmError> {
        repo::get_by_name(conn, project_id, js_trim(name))
            .await?
            .map(to_field)
            .transpose()
    }

    /// Every field of the project (archived included) in position order, without counts and without a project check
    /// (`allOf`).
    pub async fn all_of_in(
        conn: &mut SqliteConnection,
        project_id: &str,
    ) -> Result<Vec<CustomField>, AwmError> {
        repo::list(conn, project_id)
            .await?
            .into_iter()
            .map(to_field)
            .collect()
    }

    /// Live (not archived) fields of the project in position order.
    pub async fn live_of_in(
        conn: &mut SqliteConnection,
        project_id: &str,
    ) -> Result<Vec<CustomField>, AwmError> {
        let mut all = Self::all_of_in(conn, project_id).await?;
        all.retain(|f| f.archived_at.is_none());
        Ok(all)
    }

    /// NotFound whose message lists the available names, so an agent can self-correct:
    /// `Field not found: <name> (available: a, b)` / `(none defined)`.
    pub async fn must_get_by_name_in(
        conn: &mut SqliteConnection,
        project_id: &str,
        name: &str,
    ) -> Result<CustomField, AwmError> {
        if let Some(f) = Self::get_by_name_in(conn, project_id, name).await? {
            return Ok(f);
        }
        let names: Vec<String> = Self::live_of_in(conn, project_id)
            .await?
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

    // --- reads through the pool

    pub async fn get(&self, id: &str) -> Result<Option<CustomField>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Self::get_in(&mut c, id).await
    }

    pub async fn must_get(&self, id: &str) -> Result<CustomField, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Self::must_get_in(&mut c, id).await
    }

    pub async fn get_by_name(
        &self,
        project_id: &str,
        name: &str,
    ) -> Result<Option<CustomField>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Self::get_by_name_in(&mut c, project_id, name).await
    }

    pub async fn must_get_by_name(
        &self,
        project_id: &str,
        name: &str,
    ) -> Result<CustomField, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Self::must_get_by_name_in(&mut c, project_id, name).await
    }

    /// Live (not archived) fields of the project in position order.
    pub async fn live_of(&self, project_id: &str) -> Result<Vec<CustomField>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Self::live_of_in(&mut c, project_id).await
    }

    /// Every field of the project (archived included) in position order, without counts (no project check).
    pub async fn all_of(&self, project_id: &str) -> Result<Vec<CustomField>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Self::all_of_in(&mut c, project_id).await
    }

    /// Fields of the project in position order with live task / option counts; archived ones only with
    /// `include_archived`. NotFound for an unknown project.
    pub async fn list(
        &self,
        project_id: &str,
        include_archived: bool,
    ) -> Result<Vec<CustomFieldWithCount>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        if projects_repo::get(&mut c, project_id).await?.is_none() {
            return Err(AwmError::not_found("Project", project_id, None));
        }
        let mut all = Self::all_of_in(&mut c, project_id).await?;
        if !include_archived {
            all.retain(|f| f.archived_at.is_none());
        }
        // Live tasks (deleted excluded) with a value per field, and per option id for choice types.
        let types: HashMap<&str, FieldType> =
            all.iter().map(|f| (f.id.as_str(), f.field_type)).collect();
        let mut task_count: HashMap<String, i64> = HashMap::new();
        let mut option_counts: HashMap<String, BTreeMap<String, i64>> = HashMap::new();
        for (field_id, text, json) in repo::live_values(&mut c, project_id).await? {
            *task_count.entry(field_id.clone()).or_default() += 1;
            let ids: Vec<String> = match types.get(field_id.as_str()) {
                Some(FieldType::Choice) => text.filter(|t| !t.is_empty()).into_iter().collect(),
                Some(FieldType::MultiChoice) => json
                    .map(|j| serde_json::from_str(&j))
                    .transpose()
                    .map_err(|e| AwmError::Internal(format!("bad stored JSON: {e}")))?
                    .unwrap_or_default(),
                _ => Vec::new(),
            };
            let oc = option_counts.entry(field_id).or_default();
            for id in ids {
                *oc.entry(id).or_default() += 1;
            }
        }
        Ok(all
            .into_iter()
            .map(|f| CustomFieldWithCount {
                task_count: task_count.get(&f.id).copied().unwrap_or(0),
                option_counts: option_counts.remove(&f.id).unwrap_or_default(),
                field: f,
            })
            .collect())
    }

    /// Resolves the MCP `list_tasks` `fields` filter (by field name, option names, any case; archived fields allowed)
    /// to REST-style clauses. NotFound for an unknown field / option, InvalidInput for an expression the field's type
    /// does not take (CONTRACT "Custom fields"). Values: string, number, boolean or a list of strings.
    pub async fn filter_clauses_by_name(
        &self,
        project_id: &str,
        by_name: &Map<String, Value>,
    ) -> Result<Vec<FieldFilterClause>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let mut out = Vec::new();
        for (name, raw) in by_name {
            let field = Self::must_get_by_name_in(&mut c, project_id, name).await?;
            let clause = Self::clause_for(&field, raw)?;
            field_clause_match(&clause, Some(&field))?; // type / bound validation (InvalidInput)
            out.push(clause);
        }
        Ok(out)
    }

    fn clause_for(field: &CustomField, raw: &Value) -> Result<FieldFilterClause, AwmError> {
        let bad = |why: &str| bad_filter(field, why);
        let fid = field.id.clone();
        let word = raw.as_str().map(|s| js_trim(s).to_lowercase());
        match word.as_deref() {
            Some("none") => return Ok(FieldFilterClause::None { field_id: fid }),
            Some("any") => return Ok(FieldFilterClause::Any { field_id: fid }),
            _ => {}
        }
        if field.field_type.is_choice() {
            let refs: Option<Vec<&str>> = match raw {
                Value::Array(a) => a.iter().map(Value::as_str).collect(),
                Value::String(s) => Some(vec![s.as_str()]),
                _ => None,
            };
            let refs = refs.filter(|r| !r.is_empty()).ok_or_else(|| {
                bad("expected an option name, a list of option names, \"none\" or \"any\"")
            })?;
            let mut values: Vec<String> = Vec::new();
            for r in refs {
                let want = js_trim(r).to_lowercase();
                let Some(opt) = field.options.iter().find(|o| o.name.to_lowercase() == want) else {
                    return Err(AwmError::NotFound(format!(
                        "Field {}: unknown option \"{r}\" (options: {})",
                        field.name,
                        field
                            .options
                            .iter()
                            .map(|o| o.name.as_str())
                            .collect::<Vec<_>>()
                            .join(", ")
                    )));
                };
                if !values.contains(&opt.id) {
                    values.push(opt.id.clone());
                }
            }
            return Ok(FieldFilterClause::In {
                field_id: fid,
                values,
            });
        }
        match field.field_type {
            FieldType::Boolean => {
                let b = match (raw, word.as_deref()) {
                    (Value::Bool(b), _) => Some(*b),
                    (_, Some("true")) => Some(true),
                    (_, Some("false")) => Some(false),
                    _ => None,
                };
                let b = b.ok_or_else(|| bad("expected true, false, \"none\" or \"any\""))?;
                Ok(FieldFilterClause::Bool {
                    field_id: fid,
                    bool: b,
                })
            }
            FieldType::Number | FieldType::Date => {
                if let Value::Number(n) = raw {
                    let s = js_num_string(n.as_f64().unwrap_or(f64::NAN));
                    return Ok(FieldFilterClause::Range {
                        field_id: fid,
                        min: Some(s.clone()),
                        max: Some(s),
                    });
                }
                if let Value::String(s) = raw
                    && s.contains("..")
                {
                    let mut parts = s.split("..").map(|x| js_trim(x).to_string());
                    let min = parts.next().unwrap_or_default();
                    let max = parts.next().unwrap_or_default();
                    if min.is_empty() && max.is_empty() {
                        return Err(bad(
                            "a range needs a lower or an upper bound (\"min..max\")",
                        ));
                    }
                    return Ok(FieldFilterClause::Range {
                        field_id: fid,
                        min: (!min.is_empty()).then_some(min),
                        max: (!max.is_empty()).then_some(max),
                    });
                }
                if let Value::String(s) = raw
                    && field.field_type == FieldType::Date
                    && !js_trim(s).is_empty()
                {
                    let t = js_trim(s).to_string();
                    return Ok(FieldFilterClause::Range {
                        field_id: fid,
                        min: Some(t.clone()),
                        max: Some(t),
                    });
                }
                Err(bad(&format!(
                    "expected {}, \"none\" or \"any\"",
                    if field.field_type == FieldType::Number {
                        "a number or \"min..max\""
                    } else {
                        "\"YYYY-MM-DD\" or \"min..max\""
                    }
                )))
            }
            _ => Err(bad("only \"none\" or \"any\" are supported")),
        }
    }

    // --- writes

    /// Runs after a mutation commits: marks the acting agent as seen.
    async fn touch(&self, actor: &Actor) -> Result<(), AwmError> {
        if let Some(id) = &actor.agent_id {
            self.agents.touch(id).await?;
        }
        Ok(())
    }

    /// Conflict when the name is taken (case-insensitively) or the project has MAX_FIELDS_PER_PROJECT fields
    /// (archived count). New options get ids and the first unused palette colour; position = last + 1.
    pub async fn create(
        &self,
        project_id: &str,
        input: CreateFieldInput,
        actor: &Actor,
    ) -> Result<CustomField, AwmError> {
        let (this, pid, a) = (self.clone(), project_id.to_string(), actor.clone());
        let out = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.create_in(tx, &pid, &input, &a).await }))
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }

    /// `create` inside the caller's transaction (no touch).
    pub async fn create_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        input: &CreateFieldInput,
        actor: &Actor,
    ) -> Result<CustomField, AwmError> {
        if projects_repo::get(tx.conn(), project_id).await?.is_none() {
            return Err(AwmError::not_found("Project", project_id, None));
        }
        if Self::get_by_name_in(tx.conn(), project_id, &input.name)
            .await?
            .is_some()
        {
            return Err(AwmError::Conflict(format!(
                "Field name already exists: {}",
                input.name
            )));
        }
        let existing = Self::all_of_in(tx.conn(), project_id).await?;
        if existing.len() >= MAX_FIELDS_PER_PROJECT {
            return Err(AwmError::Conflict(format!(
                "Too many fields in the project (max {MAX_FIELDS_PER_PROJECT})"
            )));
        }
        let mut options: Vec<FieldOption> = Vec::new();
        if input.field_type.is_choice() {
            for o in input.options.iter().flatten() {
                let color = o.color.unwrap_or_else(|| {
                    first_unused_color(&options.iter().map(|x| x.color).collect::<Vec<_>>())
                });
                options.push(FieldOption {
                    id: new_id(),
                    name: o.name.clone(),
                    color,
                });
            }
        }
        let ts = now();
        let row = CustomFieldsRow {
            id: new_id(),
            project_id: project_id.to_string(),
            name: input.name.clone(),
            r#type: type_str(input.field_type),
            options: options_json(&options)?,
            on_card: input.on_card.unwrap_or(false),
            in_list: input.in_list.unwrap_or(false),
            filterable: input.filterable.unwrap_or(false),
            required: input.required.unwrap_or(false),
            position: existing.iter().map(|f| f.position).max().unwrap_or(0) + 1,
            archived_at: None,
            created_at: ts.clone(),
            updated_at: ts,
        };
        repo::insert(tx.conn(), &row)
            .await
            .map_err(|e| map_unique(&input.name, e))?;
        let mut payload = Map::new();
        payload.insert("fieldId".into(), row.id.clone().into());
        payload.insert("name".into(), row.name.clone().into());
        payload.insert("type".into(), row.r#type.clone().into());
        let mut rec =
            RecordActivityInput::new(project_id.to_string(), ActivityType::FieldCreated, payload);
        rec.agent_id = actor.agent_id.clone();
        self.activity.record(tx, rec, Default::default()).await?;
        emit_field_changed(tx, project_id);
        to_field(row)
    }

    /// Drops removed option ids from the field's values. Returns how many live tasks lost a value / an option and,
    /// for time travel, the replaced stored value of every task that did (deleted tasks included), by task id.
    async fn detach_options(
        conn: &mut SqliteConnection,
        field: &CustomField,
        removed: &[String],
    ) -> Result<(usize, Map<String, Value>), AwmError> {
        let mut before = Map::new();
        if removed.is_empty() {
            return Ok((0, before));
        }
        let gone: HashSet<&str> = removed.iter().map(String::as_str).collect();
        let live: HashSet<String> = repo::live_value_task_ids(conn, &field.id)
            .await?
            .into_iter()
            .collect();
        let mut affected: HashSet<String> = HashSet::new();
        let ts = now();
        for r in repo::values_of(conn, &field.id).await? {
            if field.field_type == FieldType::Choice {
                if let Some(t) = r.value_text.as_deref()
                    && gone.contains(t)
                {
                    repo::delete_value(conn, &r.task_id, &field.id).await?;
                    affected.insert(r.task_id.clone());
                    before.insert(r.task_id.clone(), Value::String(t.to_string()));
                }
            } else {
                let cur: Vec<String> = match &r.value_json {
                    Some(j) => serde_json::from_str(j)
                        .map_err(|e| AwmError::Internal(format!("bad stored JSON: {e}")))?,
                    None => Vec::new(),
                };
                let next: Vec<&String> = cur
                    .iter()
                    .filter(|id| !gone.contains(id.as_str()))
                    .collect();
                if next.len() == cur.len() {
                    continue;
                }
                affected.insert(r.task_id.clone());
                before.insert(r.task_id.clone(), serde_json::json!(cur));
                if next.is_empty() {
                    repo::delete_value(conn, &r.task_id, &field.id).await?;
                } else {
                    let json = serde_json::to_string(&next)
                        .map_err(|e| AwmError::Internal(e.to_string()))?;
                    repo::set_value_json(conn, &r.task_id, &field.id, &json, &ts).await?;
                }
            }
        }
        Ok((
            affected.iter().filter(|id| live.contains(*id)).count(),
            before,
        ))
    }

    /// Diffs name, flags, archived, position (renumbers 1..n) and options (id = keep / rename / recolour, no id =
    /// add, missing = remove and clear from values). A no-op writes nothing and emits nothing.
    pub async fn update(
        &self,
        id: &str,
        input: UpdateFieldInput,
        actor: &Actor,
    ) -> Result<CustomField, AwmError> {
        let (this, id, a) = (self.clone(), id.to_string(), actor.clone());
        let out = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.update_in(tx, &id, &input, &a).await }))
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }

    /// `update` inside the caller's transaction (no touch).
    pub async fn update_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        id: &str,
        input: &UpdateFieldInput,
        actor: &Actor,
    ) -> Result<CustomField, AwmError> {
        let cur = Self::must_get_in(tx.conn(), id).await?;
        let mut next = cur.clone();
        let mut changed: Vec<&str> = Vec::new();
        let mut removed_names: Vec<String> = Vec::new();
        let mut removed_ids: Vec<String> = Vec::new();

        if let Some(name) = &input.name
            && *name != cur.name
        {
            if let Some(other) = Self::get_by_name_in(tx.conn(), &cur.project_id, name).await?
                && other.id != cur.id
            {
                return Err(AwmError::Conflict(format!(
                    "Field name already exists: {name}"
                )));
            }
            next.name = name.clone();
            changed.push("name");
        }

        if let Some(opts) = &input.options {
            if !cur.field_type.is_choice() {
                return Err(AwmError::Conflict(format!(
                    "Field {} is {}; it has no options",
                    cur.name,
                    type_str(cur.field_type)
                )));
            }
            let mut built: Vec<FieldOption> = Vec::new();
            for o in opts {
                match &o.id {
                    Some(oid) => {
                        let old = cur
                            .options
                            .iter()
                            .find(|x| x.id == *oid)
                            .ok_or_else(|| AwmError::not_found("Option", oid, None))?;
                        built.push(FieldOption {
                            id: old.id.clone(),
                            name: o.name.clone(),
                            color: o.color.unwrap_or(old.color),
                        });
                    }
                    None => {
                        let color = o.color.unwrap_or_else(|| {
                            first_unused_color(&built.iter().map(|x| x.color).collect::<Vec<_>>())
                        });
                        built.push(FieldOption {
                            id: new_id(),
                            name: o.name.clone(),
                            color,
                        });
                    }
                }
            }
            let keep: HashSet<&str> = built.iter().map(|o| o.id.as_str()).collect();
            let removed: Vec<&FieldOption> = cur
                .options
                .iter()
                .filter(|o| !keep.contains(o.id.as_str()))
                .collect();
            if built != cur.options {
                removed_names = removed.iter().map(|o| o.name.clone()).collect();
                removed_ids = removed.iter().map(|o| o.id.clone()).collect();
                next.options = built;
                changed.push("options");
            }
        }

        for (k, new, old, slot) in [
            ("onCard", input.on_card, cur.on_card, &mut next.on_card),
            ("inList", input.in_list, cur.in_list, &mut next.in_list),
            (
                "filterable",
                input.filterable,
                cur.filterable,
                &mut next.filterable,
            ),
            ("required", input.required, cur.required, &mut next.required),
        ] {
            if let Some(v) = new
                && v != old
            {
                *slot = v;
                changed.push(k);
            }
        }

        let ts = now();
        let mut archived_now: Option<bool> = None;
        if let Some(a) = input.archived
            && a != cur.archived_at.is_some()
        {
            next.archived_at = a.then(|| ts.clone());
            archived_now = Some(a);
            changed.push("archived");
        }
        let has_patch = !changed.is_empty();

        let mut reorder: Option<Vec<(String, i64)>> = None;
        if let Some(position) = input.position {
            let others: Vec<(String, i64)> = repo::list(tx.conn(), &cur.project_id)
                .await?
                .into_iter()
                .filter(|f| f.id != cur.id)
                .map(|f| (f.id, f.position))
                .collect();
            let idx = ((position - 1).max(0) as usize).min(others.len());
            let mut ordered = others[..idx].to_vec();
            ordered.push((cur.id.clone(), cur.position));
            ordered.extend_from_slice(&others[idx..]);
            if ordered
                .iter()
                .enumerate()
                .any(|(i, (_, p))| *p != i as i64 + 1)
            {
                reorder = Some(ordered);
                changed.push("position");
            }
        }

        if changed.is_empty() {
            return Ok(cur);
        }

        let (detached_tasks, before) = Self::detach_options(tx.conn(), &cur, &removed_ids).await?;
        let had_values =
            !repo::live_value_task_ids(tx.conn(), id).await?.is_empty() || detached_tasks > 0;

        if has_patch {
            next.updated_at = ts.clone();
            let row = CustomFieldsRow {
                id: next.id.clone(),
                project_id: next.project_id.clone(),
                name: next.name.clone(),
                r#type: type_str(next.field_type),
                options: options_json(&next.options)?,
                on_card: next.on_card,
                in_list: next.in_list,
                filterable: next.filterable,
                required: next.required,
                position: next.position,
                archived_at: next.archived_at.clone(),
                created_at: next.created_at.clone(),
                updated_at: ts.clone(),
            };
            repo::update(tx.conn(), &row)
                .await
                .map_err(|e| map_unique(&next.name, e))?;
        }
        if let Some(ordered) = &reorder {
            renumber(tx.conn(), ordered, &ts).await?;
        }
        let row = Self::must_get_in(tx.conn(), id).await?;

        let mut payload = Map::new();
        payload.insert("fieldId".into(), id.into());
        payload.insert("name".into(), row.name.clone().into());
        payload.insert("changed".into(), serde_json::json!(changed));
        if let Some(a) = archived_now {
            payload.insert("archived".into(), a.into());
        }
        if !removed_names.is_empty() {
            payload.insert("removedOptions".into(), serde_json::json!(removed_names));
        }
        if detached_tasks > 0 {
            payload.insert("detachedTasks".into(), detached_tasks.into());
        }
        // Undo data (CONTRACT "Time travel"): the replaced stored value of every task that lost a value / an option.
        if !before.is_empty() {
            let mut b = Map::new();
            b.insert("values".into(), Value::Object(before));
            payload.insert("before".into(), Value::Object(b));
        }
        let mut rec =
            RecordActivityInput::new(cur.project_id.clone(), ActivityType::FieldUpdated, payload);
        rec.agent_id = actor.agent_id.clone();
        self.activity.record(tx, rec, Default::default()).await?;
        emit_field_changed(tx, &cur.project_id);
        let visible = changed
            .iter()
            .any(|c| ["name", "options", "archived", "onCard", "inList"].contains(c));
        if visible && had_values {
            emit_task_changed(tx, &cur.project_id);
        }
        Ok(row)
    }

    /// Hard delete of an archived field (Conflict `Archive the field first` otherwise); values cascade. Returns the
    /// deleted field.
    pub async fn delete(&self, id: &str, actor: &Actor) -> Result<CustomField, AwmError> {
        let (this, id, a) = (self.clone(), id.to_string(), actor.clone());
        let out = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.delete_in(tx, &id, &a).await }))
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }

    /// `delete` inside the caller's transaction (no touch).
    pub async fn delete_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        id: &str,
        actor: &Actor,
    ) -> Result<CustomField, AwmError> {
        let cur = Self::must_get_in(tx.conn(), id).await?;
        if cur.archived_at.is_none() {
            return Err(AwmError::Conflict("Archive the field first".into()));
        }
        let value_count = repo::value_count(tx.conn(), id).await?;
        repo::delete(tx.conn(), id).await?;
        let rest: Vec<(String, i64)> = repo::list(tx.conn(), &cur.project_id)
            .await?
            .into_iter()
            .map(|f| (f.id, f.position))
            .collect();
        renumber(tx.conn(), &rest, &now()).await?;
        let mut payload = Map::new();
        payload.insert("fieldId".into(), cur.id.clone().into());
        payload.insert("name".into(), cur.name.clone().into());
        payload.insert("type".into(), type_str(cur.field_type).into());
        payload.insert("valueCount".into(), value_count.into());
        let mut rec =
            RecordActivityInput::new(cur.project_id.clone(), ActivityType::FieldDeleted, payload);
        rec.agent_id = actor.agent_id.clone();
        self.activity.record(tx, rec, Default::default()).await?;
        emit_field_changed(tx, &cur.project_id);
        if value_count > 0 {
            emit_task_changed(tx, &cur.project_id);
        }
        Ok(cur)
    }

    /// MCP `define_field`: upserts by name. New needs `type` (and options for choice types); an existing field keeps
    /// its type (a different one is a Conflict) and `options` names are only added. Returns the field and whether it
    /// was created.
    pub async fn define_by_name(
        &self,
        input: DefineFieldInput,
        actor: &Actor,
    ) -> Result<(CustomField, bool), AwmError> {
        let (this, a) = (self.clone(), actor.clone());
        let out = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.define_by_name_in(tx, &input, &a).await }))
            .await?;
        self.touch(actor).await?;
        Ok(out)
    }

    /// `define_by_name` inside the caller's transaction (no touch).
    pub async fn define_by_name_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        input: &DefineFieldInput,
        actor: &Actor,
    ) -> Result<(CustomField, bool), AwmError> {
        if projects_repo::get(tx.conn(), &input.project_id)
            .await?
            .is_none()
        {
            return Err(AwmError::not_found("Project", &input.project_id, None));
        }
        let option_names = normalize_define_field_options(input.options.as_deref().unwrap_or(&[]));
        let Some(cur) = Self::get_by_name_in(tx.conn(), &input.project_id, &input.name).await?
        else {
            let Some(field_type) = input.field_type else {
                return Err(AwmError::Conflict(format!(
                    "type is required to define the new field {}",
                    input.name
                )));
            };
            if field_type.is_choice() == option_names.is_empty() {
                return Err(AwmError::Conflict(if field_type.is_choice() {
                    format!(
                        "Field {} is {}; give at least one option",
                        input.name,
                        type_str(field_type)
                    )
                } else {
                    format!(
                        "Field {} is {}; it has no options",
                        input.name,
                        type_str(field_type)
                    )
                }));
            }
            let create = CreateFieldInput {
                name: input.name.clone(),
                field_type,
                options: Some(
                    option_names
                        .into_iter()
                        .map(|name| NewFieldOption { name, color: None })
                        .collect(),
                ),
                on_card: input.on_card,
                in_list: input.in_list,
                filterable: input.filterable,
                required: input.required,
            };
            let created = self
                .create_in(tx, &input.project_id, &create, actor)
                .await?;
            let field = if input.archived == Some(true) {
                let patch = UpdateFieldInput {
                    archived: Some(true),
                    ..Default::default()
                };
                self.update_in(tx, &created.id, &patch, actor).await?
            } else {
                created
            };
            return Ok((field, true));
        };
        if let Some(t) = input.field_type
            && t != cur.field_type
        {
            return Err(AwmError::Conflict(format!(
                "Field {} is {}; the type cannot change",
                cur.name,
                type_str(cur.field_type)
            )));
        }
        let mut patch = UpdateFieldInput {
            on_card: input.on_card,
            in_list: input.in_list,
            filterable: input.filterable,
            required: input.required,
            archived: input.archived,
            ..Default::default()
        };
        if !option_names.is_empty() {
            if !cur.field_type.is_choice() {
                return Err(AwmError::Conflict(format!(
                    "Field {} is {}; it has no options",
                    cur.name,
                    type_str(cur.field_type)
                )));
            }
            let have: HashSet<String> = cur.options.iter().map(|o| o.name.to_lowercase()).collect();
            let add: Vec<&String> = option_names
                .iter()
                .filter(|n| !have.contains(&n.to_lowercase()))
                .collect();
            if !add.is_empty() {
                if cur.options.len() + add.len() > MAX_FIELD_OPTIONS {
                    return Err(AwmError::Conflict(format!(
                        "Too many options on {} (max {MAX_FIELD_OPTIONS})",
                        cur.name
                    )));
                }
                patch.options = Some(
                    cur.options
                        .iter()
                        .map(|o| UpdateFieldOption {
                            id: Some(o.id.clone()),
                            name: o.name.clone(),
                            color: None,
                        })
                        .chain(add.into_iter().map(|n| UpdateFieldOption {
                            id: None,
                            name: n.clone(),
                            color: None,
                        }))
                        .collect(),
                );
            }
        }
        let field = self.update_in(tx, &cur.id, &patch, actor).await?;
        Ok((field, false))
    }
}

#[cfg(test)]
mod tests;
