//! Ported from `services/time-travel.test.ts` (and the service-level part of `http/time-travel.test.ts`). The Node
//! `buildHistory()` is `build_history` below (the real services); the pure unit cases build their state by hand. The fake
//! clock of the Node tests is a short sleep (`tick`) between steps: the log has millisecond timestamps.

use super::*;
use crate::events::EventBus;
use crate::services::agents::{AgentsConfig, RegisterOptions};
use crate::services::decisions::DecisionsService;
use crate::services::labels::LabelsService;
use crate::services::milestones::MilestonesService;
use crate::services::projects::UpdateOpts;
use crate::services::schedules::SchedulesService;
use crate::services::subtasks::{SubtaskOpts, SubtasksService};
use crate::services::tasks::{
    AddLinksOptions, ArchiveDoneOptions, CreateOpts, GetTaskOptions, TasksService,
};
use crate::services::trash::{PurgeOptions, TrashService};
use crate::services::workers::WorkersService;
use crate::util::new_id;
use awm_db::Db;
use awm_shared::model_a::{Agent, Priority, Project};
use awm_shared::model_c::TimeTravelChange;
use std::sync::Mutex;

macro_rules! de {
    ($($v:tt)+) => {
        serde_json::from_value(json!($($v)+)).unwrap()
    };
}

// ---------------------------------------------------------------------------
// Hand-built states (the pure undo / plan cases)
// ---------------------------------------------------------------------------

fn task(id: &str, position: i64) -> TaskState {
    TaskState {
        id: id.into(),
        created_at: format!("2026-05-01T10:00:0{position}.000Z"),
        title: json!(format!("Task {id}")),
        description: Value::Null,
        status: "todo".into(),
        assigned_agent_id: Value::Null,
        notes: Value::Null,
        position: json!(position),
        milestone_id: Value::Null,
        archived: false,
        deleted: false,
        files: vec![],
        commits: vec![],
        prs: vec![],
        blocked_by: vec![],
        priority: json!("p2"),
        labels: json!([]),
        fields: BTreeMap::new(),
        subtasks: BTreeMap::new(),
        unknown: Default::default(),
    }
}

fn sub(id: &str, task_id: &str, position: i64) -> SubtaskState {
    SubtaskState {
        id: id.into(),
        task_id: task_id.into(),
        created_at: "2026-05-01T10:00:00.000Z".into(),
        title: json!(format!("Sub {id}")),
        status: "todo".into(),
        notes: Value::Null,
        position: json!(position),
        deleted: false,
        files: vec![],
        commits: vec![],
        unknown: Default::default(),
    }
}

/// Tasks t1 (subtasks s1, s2), t2 (milestone m1), t3.
fn base() -> BoardState {
    let mut t1 = task("t1", 1);
    t1.subtasks.insert("s1".into(), sub("s1", "t1", 1));
    t1.subtasks.insert("s2".into(), sub("s2", "t1", 2));
    let mut t2 = task("t2", 2);
    t2.milestone_id = json!("m1");
    let t3 = task("t3", 3);
    [t1, t2, t3]
        .into_iter()
        .map(|t| (t.id.clone(), t))
        .collect()
}

fn row(t: &str, task_id: Option<&str>, payload: Value) -> UndoRow {
    UndoRow {
        r#type: t.into(),
        task_id: task_id.map(str::to_string),
        subtask_id: None,
        agent_id: None,
        payload,
    }
}

fn undo(state: &mut BoardState, rows: &[UndoRow]) {
    undo_activity(state, rows, &|_| None, None);
}

fn unknown(t: &TaskState) -> Vec<&str> {
    t.unknown.iter().map(String::as_str).collect()
}

// Ported from time-travel.test.ts "treats statuses as opaque strings"
#[test]
fn treats_statuses_as_opaque_strings() {
    let mut state = base();
    state.get_mut("t1").unwrap().status = "in_review".into();
    undo(
        &mut state,
        &[row(
            "task.status_changed",
            Some("t1"),
            json!({"from": "some_future_status", "to": "in_review"}),
        )],
    );
    assert_eq!(state["t1"].status, "some_future_status");
}

// Ported from time-travel.test.ts "marks a field unknown when task.updated has no `before`, and a later row with it
// clears the mark"
#[test]
fn legacy_update_marks_unknown_and_later_row_clears() {
    let mut state = base();
    let legacy = row(
        "task.updated",
        Some("t1"),
        json!({"changed": ["title", "notes"]}),
    );
    undo(&mut state, std::slice::from_ref(&legacy));
    assert_eq!(unknown(&state["t1"]), ["notes", "title"]);
    let older = row(
        "task.updated",
        Some("t1"),
        json!({"changed": ["title"], "before": {"title": "old"}}),
    );
    undo(&mut state, &[older]);
    assert_eq!(state["t1"].title, json!("old"));
    assert_eq!(unknown(&state["t1"]), ["notes"]);
}

// Ported from time-travel.test.ts "undoes a milestone move from `before`; the `milestoneId {from, to}` of the row is
// informational"
#[test]
fn undoes_milestone_move_from_before() {
    let mut state = base();
    state.get_mut("t1").unwrap().milestone_id = json!("m2");
    undo(
        &mut state,
        &[row(
            "task.updated",
            Some("t1"),
            json!({"changed": ["milestoneId"], "milestoneId": {"from": "m1", "to": "m2"}, "before": {"milestoneId": "m1"}}),
        )],
    );
    assert_eq!(state["t1"].milestone_id, json!("m1"));
    assert!(state["t1"].unknown.is_empty());
}

// Ported from time-travel.test.ts "restores replaced notes from their note version; a pruned version makes the notes
// unknown"
#[test]
fn restores_notes_from_note_version() {
    let mut state = base();
    let r = |id: &str| {
        row(
            "task.updated",
            Some("t1"),
            json!({"changed": ["notes"], "notesVersionId": id}),
        )
    };
    undo_activity(
        &mut state,
        &[r("v1")],
        &|id| (id == "v1").then(|| "old text".to_string()),
        None,
    );
    assert_eq!(state["t1"].notes, json!("old text"));
    undo_activity(&mut state, &[r("pruned")], &|_| None, None);
    assert!(state["t1"].unknown.contains("notes"));
}

// Ported from time-travel.test.ts "makes every position unknown for a legacy move"
#[test]
fn legacy_move_makes_every_position_unknown() {
    let mut state = base();
    undo(
        &mut state,
        &[row(
            "task.updated",
            Some("t1"),
            json!({"changed": ["position"], "from": 1, "to": 3}),
        )],
    );
    for t in state.values() {
        assert!(t.unknown.contains("position"), "{}", t.id);
    }
}

// Ported from time-travel.test.ts "undoes the sibling positions of a purged (detached) task move; a legacy one makes
// them unknown, a PATCH is ignored"
#[test]
fn orphan_task_move() {
    let mut state = base();
    undo(
        &mut state,
        &[row(
            "task.status_changed",
            None,
            json!({"from": "todo", "to": "done", "positions": {"t1": 42}}),
        )],
    );
    assert_eq!(state["t1"].position, json!(42));
    let before = state.clone();
    undo(
        &mut state,
        &[row(
            "task.updated",
            None,
            json!({"changed": ["position"], "before": {"position": 7}}),
        )],
    );
    undo(
        &mut state,
        &[row(
            "task.updated",
            None,
            json!({"changed": ["title"], "before": {"title": "x"}}),
        )],
    );
    assert_eq!(state, before);
    undo(
        &mut state,
        &[row(
            "task.updated",
            None,
            json!({"changed": ["position"], "from": 1, "to": 2}),
        )],
    );
    assert!(state["t2"].unknown.contains("position"));
}

// Ported from time-travel.test.ts "undoes the sibling positions of a purged (detached) subtask move"
#[test]
fn orphan_subtask_move() {
    let mut state = base();
    undo(
        &mut state,
        &[row(
            "subtask.updated",
            Some("t1"),
            json!({"changed": ["position"], "from": 1, "to": 2, "positions": {"s1": 9}}),
        )],
    );
    assert_eq!(state["t1"].subtasks["s1"].position, json!(9));
}

// Ported from time-travel.test.ts "undoes a legacy links.changed by set difference and marks a removal unknown (order
// lost)"
#[test]
fn legacy_links_by_set_difference() {
    let mut state = base();
    state.get_mut("t1").unwrap().files = vec!["b".into(), "c".into()];
    undo(
        &mut state,
        &[row(
            "links.changed",
            Some("t1"),
            json!({"subtaskId": null, "added": {"files": ["c"], "commits": []}, "removed": {"files": ["a"], "commits": []}}),
        )],
    );
    assert_eq!(state["t1"].files, ["b", "a"]);
    assert!(state["t1"].unknown.contains("files"));
}

// Ported from time-travel.test.ts "a legacy milestone.deleted makes the milestone of every task without one unknown"
#[test]
fn legacy_milestone_deleted() {
    let mut state = base();
    undo(
        &mut state,
        &[row(
            "milestone.deleted",
            None,
            json!({"name": "x", "detachedTasks": 2}),
        )],
    );
    for t in state.values() {
        assert_eq!(t.unknown.contains("milestoneId"), t.milestone_id.is_null());
    }
}

// Ported from time-travel.test.ts "a label.deleted puts the label back on its tasks; a legacy one makes every task's
// labels unknown"
#[test]
fn label_deleted_puts_label_back() {
    let mut state = base();
    undo(
        &mut state,
        &[row(
            "label.deleted",
            None,
            json!({"name": "x", "detachedTasks": 1, "labelId": "zz", "taskIds": ["t1", "gone"]}),
        )],
    );
    assert_eq!(state["t1"].labels, json!(["zz"]));
    assert_eq!(state["t2"].labels, json!([]));
    undo(
        &mut state,
        &[row(
            "label.deleted",
            None,
            json!({"name": "x", "detachedTasks": 2}),
        )],
    );
    for t in state.values() {
        assert!(t.unknown.contains("labels"));
    }
}

// Ported from time-travel.test.ts "ignores a sprint move (`sprintId` is not tracked): nothing changes, nothing becomes
// unknown"
#[test]
fn ignores_sprint_move() {
    let mut state = base();
    let before = state.clone();
    undo(
        &mut state,
        &[row(
            "task.updated",
            Some("t1"),
            json!({"changed": ["sprintId"], "sprintId": {"from": "s1", "to": "s2"}, "before": {"sprintId": "s1"}}),
        )],
    );
    assert_eq!(state, before);
}

// Ported from time-travel.test.ts "skips rows of tasks it does not know (purged)"
#[test]
fn skips_rows_of_unknown_tasks() {
    let mut state = base();
    let before = state.clone();
    undo(&mut state, &[row("task.created", Some("gone"), json!({}))]);
    assert_eq!(state, before);
}

// Ported from time-travel.test.ts "trashes what was created since, writes back known fields only, and lists
// unrecoverable ones" (hand-built states instead of buildHistory)
#[test]
fn plan_writes_known_fields_and_lists_unrecoverable() {
    let current = base();
    let mut target = base();
    target.remove("t3"); // created since: goes to the trash
    let t = target.get_mut("t1").unwrap();
    t.title = json!("was");
    t.notes = json!("unknowable");
    t.unknown.insert("notes".into());
    let refs = RestoreRefs {
        milestone_ids: ["m1".to_string()].into(),
        ..RestoreRefs::default()
    };
    let at = "2026-05-01T10:00:00.000Z";
    let plan = plan_restore(at, &target, &current, &refs);
    let fields = |v: Value| v.as_object().unwrap().clone();
    assert!(plan.changes.contains(&RestoreChange {
        kind: ChangeKind::Task,
        id: "t1".into(),
        task_id: None,
        fields: fields(json!({"title": "was"})),
    }));
    assert!(plan.changes.contains(&RestoreChange {
        kind: ChangeKind::Task,
        id: "t3".into(),
        task_id: None,
        fields: fields(json!({"deleted": true})),
    }));
    let u = plan
        .unrecoverable
        .iter()
        .find(|u| u.task_id == "t1" && u.subtask_id.is_none())
        .unwrap();
    assert_eq!(u.fields, ["notes"]);
    // Same input -> same token; another moment -> another token.
    assert_eq!(plan_restore(at, &target, &current, &refs).token, plan.token);
    assert_ne!(
        plan_restore("2026-05-01T10:00:01.000Z", &target, &current, &refs).token,
        plan.token
    );
}

// Ported from time-travel.test.ts "makes `fields` unknown for legacy rows (option removal or value change without undo
// data); the restore skips them" (pure part: hand-built state)
#[test]
fn legacy_field_rows_make_fields_unknown() {
    let mut state = base();
    state
        .get_mut("t1")
        .unwrap()
        .fields
        .insert("sev".into(), json!("o-low"));
    // A current option removal that detached nothing carries `fieldId` and no undo data: nothing to undo.
    undo(
        &mut state,
        &[row(
            "field.updated",
            None,
            json!({"fieldId": "sev", "name": "Severity", "changed": ["options"], "removedOptions": ["x"]}),
        )],
    );
    assert!(state.values().all(|t| t.unknown.is_empty()));
    // A legacy removal (no `fieldId`, no `before.values`): any task may have lost a value.
    undo(
        &mut state,
        &[row(
            "field.updated",
            None,
            json!({"name": "Severity", "changed": ["options"], "removedOptions": ["x"], "detachedTasks": 1}),
        )],
    );
    assert_eq!(unknown(&state["t1"]), ["fields"]);
    assert_eq!(unknown(&state["t2"]), ["fields"]);

    // A legacy value change: only that task.
    let current = {
        let mut s = base();
        s.get_mut("t1")
            .unwrap()
            .fields
            .insert("sev".into(), json!("o-low"));
        s
    };
    let mut other = current.clone();
    undo(
        &mut other,
        &[row(
            "task.updated",
            Some("t1"),
            json!({"changed": ["fields"], "fields": {"Severity": {"from": null, "to": "low"}}}),
        )],
    );
    assert_eq!(unknown(&other["t1"]), ["fields"]);
    assert!(other["t2"].unknown.is_empty());
    // A later row with `before.fields` sets that field but does not make the whole set known.
    undo(
        &mut other,
        &[row(
            "task.updated",
            Some("t1"),
            json!({"changed": ["fields"], "before": {"fields": {"sev": null}}}),
        )],
    );
    assert!(other["t1"].fields.is_empty());
    assert_eq!(unknown(&other["t1"]), ["fields"]);

    let refs = RestoreRefs {
        milestone_ids: ["m1".to_string()].into(),
        ..RestoreRefs::default()
    };
    let plan = plan_restore("2026-05-01T10:00:00.000Z", &other, &current, &refs);
    assert!(plan.changes.is_empty());
    assert_eq!(
        plan.unrecoverable,
        [awm_shared::model_c::TimeTravelUnrecoverable {
            task_id: "t1".into(),
            subtask_id: None,
            title: "Task t1".into(),
            fields: vec!["fields".into()],
        }]
    );
}

// Not a Node case: payload keys of odd JSON types (old rows) are tolerated, never panic, and are carried as they are.
#[test]
fn odd_payload_shapes_are_tolerated() {
    let mut state = base();
    undo(
        &mut state,
        &[
            row(
                "task.updated",
                Some("t1"),
                json!({"changed": "title", "before": 3}),
            ),
            row(
                "task.updated",
                Some("t1"),
                json!({"changed": ["title"], "before": {"title": null}}),
            ),
            row(
                "links.changed",
                Some("t1"),
                json!({"added": [1], "removed": "x", "before": {"files": 5}}),
            ),
            row(
                "task.dependencies_changed",
                Some("t1"),
                json!({"added": {"a": 1}, "removed": [1, "t2"]}),
            ),
            row("task.claimed", Some("t1"), json!({"previousAgentId": 7})),
            row(
                "milestone.deleted",
                None,
                json!({"milestoneId": 4, "taskIds": ["t1"]}),
            ),
            row(
                "task.status_changed",
                Some("t2"),
                json!({"from": 1, "positions": {"t2": "x", "t3": 1.5}}),
            ),
            row("unknown.type", Some("t1"), json!(null)),
            row("task.updated", Some("t1"), json!([1, 2])),
        ],
    );
    let t1 = &state["t1"];
    assert_eq!(t1.title, Value::Null);
    assert!(t1.files.is_empty());
    assert_eq!(t1.blocked_by, ["t2"]);
    assert_eq!(t1.assigned_agent_id, Value::Null);
    assert!(t1.unknown.contains("milestoneId"));
    assert_eq!(state["t2"].status, "todo");
    assert_eq!(state["t3"].position, json!(1.5));
    // An odd title still previews and plans.
    let (tasks, _) = board_view(&state, &base(), &[]);
    assert_eq!(tasks.len(), 3);
    let plan = plan_restore(
        "2026-05-01T10:00:00.000Z",
        &state,
        &base(),
        &RestoreRefs::default(),
    );
    assert!(!plan.changes.is_empty());
}

// ---------------------------------------------------------------------------
// Services (a restore writes a backup into `dir`)
// ---------------------------------------------------------------------------

struct Fx {
    ctx: ServiceContext,
    services: Arc<Services>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
    dir: PathBuf,
}

impl Drop for Fx {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

async fn fx_with(config: Option<AgentsConfig>) -> Fx {
    let dir = std::env::temp_dir().join(format!("awm-tt-{}", new_id()));
    std::fs::create_dir_all(&dir).unwrap();
    let db: Db<ServerEvent> = awm_db::pgtest::test_db().await;
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let mut services = Services::new(ctx.clone());
    if let Some(c) = config {
        services = services.with_config(c);
    }
    Fx {
        services: services.start(),
        ctx,
        events,
        dir,
    }
}

async fn fx() -> Fx {
    fx_with(None).await
}

fn ui() -> Actor {
    Actor::default()
}

/// One step of the fake clock: the next write gets a later millisecond than everything before.
async fn tick() {
    tokio::time::sleep(std::time::Duration::from_millis(4)).await;
}

/// A moment between the writes before and after it.
async fn moment() -> String {
    tick().await;
    let at = now();
    tick().await;
    at
}

fn conflict<T: std::fmt::Debug>(r: Result<T, AwmError>) -> String {
    match r.unwrap_err() {
        AwmError::Conflict(m) => m,
        e => panic!("expected Conflict, got {e:?}"),
    }
}

impl Fx {
    /// Backups into `dir`, by tools that only pretend: `pg_pre_restore_copy_is_a_dump` runs the real ones.
    fn options(&self) -> RestoreOptions {
        let env = |key: &str| {
            Some(match key {
                "AWM_DATABASE_URL" => {
                    let pool = self.ctx.db.pool().pg();
                    awm_db::sqlx::ConnectOptions::to_url_lossy(&*pool.connect_options()).to_string()
                }
                "AWM_PG_DUMP" => "echo".into(),
                _ => "true".into(),
            })
        };
        RestoreOptions {
            backup_dir: Some(self.dir.join("backups")),
            pg: PgBackup::from_env(&env),
            actor: ui(),
        }
    }
    fn tt(&self) -> Arc<TimeTravelService> {
        self.services.get::<TimeTravelService>()
    }
    fn tasks(&self) -> Arc<TasksService> {
        self.services.get::<TasksService>()
    }
    fn subtasks(&self) -> Arc<SubtasksService> {
        self.services.get::<SubtasksService>()
    }

    async fn register(&self, name: &str, project: &str) -> (Agent, Project) {
        let r = self
            .services
            .get::<AgentsService>()
            .register(
                de!({"name": name, "project": project}),
                RegisterOptions::default(),
            )
            .await
            .unwrap();
        (r.agent, r.project)
    }

    async fn update_project(&self, id: &str, v: Value) {
        self.services
            .get::<ProjectsService>()
            .update(id, de!(v), &ui(), UpdateOpts::default())
            .await
            .unwrap();
    }

    /// Creates a task; returns its JSON detail.
    async fn create(&self, v: Value) -> Value {
        let d = self
            .tasks()
            .create(de!(v), &ui(), CreateOpts::default())
            .await
            .unwrap();
        serde_json::to_value(d).unwrap()
    }

    async fn up_as(&self, id: &str, v: Value, actor: &Actor) {
        self.tasks().update(id, de!(v), actor).await.unwrap();
    }

    async fn up(&self, id: &str, v: Value) {
        self.up_as(id, v, &ui()).await;
    }

    async fn sub_up(&self, id: &str, v: Value, actor: &Actor) {
        self.subtasks()
            .update(id, de!(v), actor, SubtaskOpts::default())
            .await
            .unwrap();
    }

    async fn links(&self, id: &str, v: Value) {
        self.tasks()
            .add_links(id, &de!(v), &ui(), &AddLinksOptions::default())
            .await
            .unwrap();
    }

    async fn get(&self, id: &str) -> Value {
        serde_json::to_value(
            self.tasks()
                .must_get(id, GetTaskOptions::default())
                .await
                .unwrap(),
        )
        .unwrap()
    }

    async fn state(&self, project_id: &str) -> BoardState {
        let mut c = self.ctx.db.pool().acquire().await.unwrap();
        load_board_state(&mut c, project_id).await.unwrap()
    }

    async fn reconstruct(&self, project_id: &str, at: &str) -> BoardState {
        self.tt().reconstruct(project_id, at).await.unwrap()
    }

    /// `(type, payload)` of the task's activity, newest first.
    async fn acts(&self, task_id: &str) -> Vec<(String, Value)> {
        self.services
            .get::<ActivityService>()
            .list_for_task(task_id, 200, None)
            .await
            .unwrap()
            .into_iter()
            .map(|a| {
                (
                    serde_json::to_value(a.activity_type)
                        .unwrap()
                        .as_str()
                        .unwrap()
                        .to_string(),
                    Value::Object(a.payload),
                )
            })
            .collect()
    }

    async fn project_types(&self, project_id: &str, limit: i64) -> Vec<String> {
        self.services
            .get::<ActivityService>()
            .list_for_project(project_id, limit, None)
            .await
            .unwrap()
            .into_iter()
            .map(|a| {
                serde_json::to_value(a.activity_type)
                    .unwrap()
                    .as_str()
                    .unwrap()
                    .to_string()
            })
            .collect()
    }

    /// The `task.updated` row a restore wrote on the task.
    async fn restore_update(&self, task_id: &str) -> Value {
        self.acts(task_id)
            .await
            .into_iter()
            .find(|(t, p)| t == "task.updated" && p["via"] == "restore")
            .unwrap()
            .1
    }

    async fn sql(&self, q: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(q.to_string()))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    fn clear(&self) {
        self.events.lock().unwrap().clear();
    }

    fn events(&self) -> Vec<ServerEvent> {
        self.events.lock().unwrap().clone()
    }

    async fn preview_and_restore(&self, project_id: &str, at: &str) -> RestoreBoardResult {
        let preview = self.tt().board(project_id, at).await.unwrap();
        self.tt()
            .restore(project_id, at, &preview.restore.token, self.options())
            .await
            .unwrap()
    }
}

fn id(v: &Value) -> String {
    v["id"].as_str().unwrap().to_string()
}

// Ported from time-travel.test.ts "throws NotFoundError for an unknown project"
#[tokio::test]
async fn reconstruct_unknown_project_is_not_found() {
    let f = fx().await;
    let err = f
        .tt()
        .reconstruct("nope", "2026-05-01T10:00:00.000Z")
        .await
        .unwrap_err();
    assert!(matches!(err, AwmError::NotFound(_)), "{err:?}");
}

struct History {
    pid: String,
    before_project: String,
    checkpoints: Vec<(String, BoardState, &'static str)>,
    a: String,
    c: String,
    tmp: String,
    ui: String,
}

fn position_of(t: &TaskState) -> i64 {
    t.position.as_i64().unwrap()
}

async fn hist_fx() -> Fx {
    fx_with(Some(AgentsConfig::with_stale_after_ms(10 * 60 * 1000))).await
}

/// Node `buildHistory`: a varied history through the services; a checkpoint after each step records the moment and
/// the database state.
// The body is split into `async` blocks: each is polled in its own stack frame. As one function, a debug build gives every
// `.await`'s future its own slot (1.6 MB), which overflows the 2 MB stack of a test thread.
async fn build_history(f: &Fx) -> History {
    let (alice, project) = f.register("alice", "demo").await;
    let pid = project.id.clone();
    let (bob, _) = f.register("bob", "demo").await;
    let before_project = now();
    let milestones = f.services.get::<MilestonesService>();
    let labels = f.services.get::<LabelsService>();
    milestones
        .create(&pid, de!({"name": "v1"}), &ui())
        .await
        .unwrap();
    let m2 = milestones
        .create(&pid, de!({"name": "v2"}), &ui())
        .await
        .unwrap();
    let mut made = vec![];
    for name in ["bug", "ui", "tmp"] {
        made.push(
            labels
                .create(&pid, de!({"name": name}), &ui())
                .await
                .unwrap(),
        );
    }
    let tmp = made[2].clone();
    let mut checkpoints: Vec<(String, BoardState, &'static str)> = vec![];
    macro_rules! checkpoint {
        ($label:expr) => {{
            tick().await;
            checkpoints.push((now(), f.state(&pid).await, $label));
            tick().await;
        }};
    }
    checkpoint!("empty project");
    let a = f
        .create(json!({"projectId": pid, "title": "A", "description": "first", "subtasks": ["a1", "a2", "a3"], "milestone": "v1", "labels": ["bug"]}))
        .await;
    let a_id = id(&a);
    checkpoint!("create A");
    let b_id = id(&f
        .create(json!({"projectId": pid, "title": "B", "status": "in_progress", "agentId": alice.id, "priority": "p1"}))
        .await);
    let c_id = id(&f
        .create(json!({"projectId": pid, "title": "C", "blockedBy": [a_id]}))
        .await);
    checkpoint!("create B, C");
    f.up_as(
        &a_id,
        json!({"title": "A2", "description": null, "notes": "note 1", "milestoneId": m2.id, "priority": "p0", "labels": ["ui", "bug"]}),
        &Actor::agent(&alice.id),
    )
    .await;
    checkpoint!("update A fields");
    f.up(&a_id, json!({"notes": "note 2", "assignedAgentId": bob.id}))
        .await;
    f.up(&b_id, json!({"status": "blocked"})).await;
    checkpoint!("notes, assignee, status");
    let subs: Vec<String> = a["subtasks"].as_array().unwrap().iter().map(id).collect();
    let (s1, s2, s3) = (&subs[0], &subs[1], &subs[2]);
    async {
        f.sub_up(
            s1,
            json!({"status": "done", "title": "a1 done", "notes": "sub note"}),
            &ui(),
        )
        .await;
        f.subtasks()
            .move_to(s3, de!({"beforeId": s1}), &ui())
            .await
            .unwrap();
        checkpoint!("subtask update + move");
        f.subtasks().delete(s2, &ui()).await.unwrap();
        f.subtasks()
            .add(&c_id, de!({"titles": ["c1", "c2"]}), &ui())
            .await
            .unwrap();
        checkpoint!("subtask delete + add");
        f.tasks()
            .move_task(&c_id, de!({"beforeId": a_id}), &ui())
            .await
            .unwrap();
        checkpoint!("move C first");
        f.tasks()
            .move_task(&a_id, de!({"status": "done"}), &ui())
            .await
            .unwrap();
        f.up(&a_id, json!({"archived": true})).await;
        checkpoint!("A done + archived");
        f.links(
            &b_id,
            json!({"files": ["src/x.ts"], "commits": ["abcdef1"]}),
        )
        .await;
        f.up(&b_id, json!({"files": ["src/y.ts", "src/x.ts"]}))
            .await;
        f.sub_up(s1, json!({"commits": ["1234567"]}), &ui()).await;
        checkpoint!("links");
        // Effort is measurement metadata, not tracked state: its subtask.updated rows must not disturb the undo.
        f.sub_up(
            s1,
            json!({"effort": {"seconds": 42, "inputTokens": 10}}),
            &Actor::agent(&alice.id),
        )
        .await;
        f.sub_up(
            s3,
            json!({"effort": {"seconds": 7}, "title": "a3 measured"}),
            &ui(),
        )
        .await;
        f.sub_up(s1, json!({"effort": null}), &ui()).await;
        checkpoint!("effort (not tracked)");
        f.links(
            &b_id,
            json!({"prs": ["https://github.com/o/r/pull/1"], "commits": ["fedcba9"]}),
        )
        .await;
        f.links(&b_id, json!({"prs": ["https://github.com/o/r/pull/2"]}))
            .await;
        checkpoint!("prs added");
        f.up(
            &b_id,
            json!({"prs": ["https://github.com/o/r/pull/3", "https://github.com/o/r/pull/1"]}),
        )
        .await;
        checkpoint!("prs replaced");
    }
    .await;
    let d_id = async {
    f.up(&c_id, json!({"blockedBy": [b_id]})).await;
    f.tasks().delete(&b_id, &ui()).await.unwrap();
    checkpoint!("deps + delete B");
    f.subtasks().restore(s2, &ui()).await.unwrap();
    f.tasks().restore(&b_id, &ui()).await.unwrap();
    f.up(&a_id, json!({"status": "todo"})).await;
    checkpoint!("restore B + subtask, reopen A");
    milestones.delete(&m2.id, &ui()).await.unwrap();
    let many = f
        .tasks()
        .create_many(
            de!({"projectId": pid, "tasks": [
                {"key": "d", "title": "D", "subtasks": ["d1"]},
                {"key": "e", "title": "E", "blockedBy": ["d"]},
            ]}),
            &ui(),
            None,
        )
        .await
        .unwrap();
    let d_id = many.tasks[0].id.clone();
    checkpoint!("milestone delete + createMany");
    f.up(&c_id, json!({"labels": ["tmp", "ui"], "priority": "p3"}))
        .await;
    f.up(&b_id, json!({"labelIds": [tmp.id]})).await;
    f.up(&a_id, json!({"labels": ["bug"], "priority": "p2"}))
        .await;
    checkpoint!("labels + priority on A, B, C");
    labels.delete(&tmp.id, &ui()).await.unwrap();
    checkpoint!("label delete detaches B, C");
    f.subtasks()
        .sync(
            &c_id,
            de!({"items": [{"title": "c1", "status": "done"}, {"title": "c3", "status": "todo"}], "prune": true}),
            &ui(),
            SubtaskOpts::default(),
        )
        .await
        .unwrap();
    checkpoint!("sync with prune (promotes C)");
    f.tasks().release(&a_id, &bob.id, None).await.unwrap();
    f.up(&b_id, json!({"status": "todo"})).await;
    f.tasks().claim(&d_id, &bob.id).await.unwrap();
    checkpoint!("release + claim");
        d_id
    }
    .await;

    async {
    // alice (holding B) goes stale; bob takes her task.
    f.sql(&format!(
        "UPDATE agents SET last_seen_at = '2020-01-01T00:00:00.000Z' WHERE id = '{}'",
        alice.id
    ))
    .await;
    f.services
        .get::<AgentsService>()
        .touch(&bob.id)
        .await
        .unwrap();
    f.tasks().claim(&b_id, &bob.id).await.unwrap();
    f.up(&d_id, json!({"status": "done"})).await;
    f.up(&d_id, json!({"archived": true})).await;
    f.tasks()
        .archive_done(
            &ArchiveDoneOptions {
                project_id: Some(pid.clone()),
                older_than_days: 0.0,
                auto: false,
            },
            &ui(),
        )
        .await
        .unwrap();
    checkpoint!("stale claim + archive sweep");

    // Activity of other features: a scheduled task (run now, then a scheduler run blocked by the first), a decision
    // proposal and an agent removed by agent cleanup when its last task is done. Only the scheduled tasks are tracked.
    f.update_project(&pid, json!({"agentCleanup": {"enabled": true}}))
        .await;
    let (carol, _) = f.register("carol", "demo").await;
    let job = id(&f
        .create(json!({"projectId": pid, "title": "J", "agentId": carol.id}))
        .await);
    f.up_as(&job, json!({"status": "done"}), &Actor::agent(&carol.id))
        .await;
    let removed = f
        .services
        .get::<AgentsService>()
        .get(&carol.id)
        .await
        .unwrap()
        .unwrap();
    assert!(removed.removed_at.is_some());
    let schedules = f.services.get::<SchedulesService>();
    let weekly = schedules
        .create(
            &pid,
            de!({"name": "Weekly", "cron": "@weekly", "title": "S"}),
            &ui(),
        )
        .await
        .unwrap();
    let run1 = schedules
        .run_now(&weekly.id, &Actor::agent(&bob.id))
        .await
        .unwrap();
    schedules
        .run_due(Some(Utc::now() + chrono::Duration::days(8)))
        .await
        .unwrap();
    let scheduled = f
        .state(&pid)
        .await
        .values()
        .filter(|t| t.title.as_str().is_some_and(|s| s.starts_with("S ")))
        .count();
    assert_eq!(scheduled, 2);
    f.services
        .get::<DecisionsService>()
        .propose(
            de!({"projectId": pid, "title": "Use SQLite", "decision": "One file", "taskId": run1.task_id}),
            &Actor::agent(&bob.id),
        )
        .await
        .unwrap();
    checkpoint!("scheduled tasks, decision, agent removed");
    }
    .await;

    async {
        // Purge leaves gaps in positions (hard-deleted rows keep their slots) and detaches the purged rows' activity, move
        // rows included: their sibling positions must still be undone, and a later status-only move that renumbers the
        // siblings must record them.
        let p = id(&f.create(json!({"projectId": pid, "title": "P"})).await);
        let q = id(&f.create(json!({"projectId": pid, "title": "Q"})).await);
        let r = id(&f
            .create(json!({"projectId": pid, "title": "R", "status": "blocked"}))
            .await);
        let first = f
            .state(&pid)
            .await
            .into_values()
            .min_by_key(position_of)
            .unwrap();
        f.tasks()
            .move_task(&p, de!({"beforeId": first.id}), &ui())
            .await
            .unwrap();
        checkpoint!("P moved first");
        f.tasks().delete(&p, &ui()).await.unwrap();
        f.services
            .get::<TrashService>()
            .purge(PurgeOptions {
                project_id: Some(pid.clone()),
                ..Default::default()
            })
            .await
            .unwrap();
        checkpoint!("P (and pruned subtasks) purged: gap at position 1");
        f.tasks()
            .move_task(&q, de!({"status": "blocked", "beforeId": r}), &ui())
            .await
            .unwrap();
        checkpoint!("status-only move renumbers the siblings");
    }
    .await;

    History {
        pid,
        before_project,
        checkpoints,
        a: a_id,
        c: c_id,
        tmp: tmp.id,
        ui: made[1].id.clone(),
    }
}

/// `withoutPurged`: `state` without the tasks / subtasks that no longer exist (purged: not part of any past board).
fn without_purged(state: &BoardState, now_state: &BoardState) -> BoardState {
    state
        .iter()
        .filter(|(id, _)| now_state.contains_key(*id))
        .map(|(id, t)| {
            let mut t = t.clone();
            t.blocked_by.retain(|b| now_state.contains_key(b));
            t.subtasks
                .retain(|sid, _| now_state[id].subtasks.contains_key(sid));
            (id.clone(), t)
        })
        .collect()
}

fn checkpoint_at<'a>(h: &'a History, label: &str) -> &'a str {
    &h.checkpoints.iter().find(|c| c.2 == label).unwrap().0
}

// Ported from time-travel.test.ts "equals the database at every checkpoint of a varied history (incl. now and before
// the project)"
#[tokio::test]
async fn equals_the_database_at_every_checkpoint() {
    let f = hist_fx().await;
    let h = build_history(&f).await;
    assert!(h.checkpoints.len() > 10);
    let now_state = f.state(&h.pid).await;
    // The purge step really removed something, and the status-only move really renumbered siblings.
    assert!(
        h.checkpoints
            .iter()
            .any(|(_, s, _)| without_purged(s, &now_state).len() < s.len())
    );
    let payload: String = awm_db::query_scalar(
        "SELECT payload::text FROM activity WHERE type = 'task.status_changed' ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    .fetch_one(f.ctx.db.pool())
    .await
    .unwrap();
    let status_move: Value = serde_json::from_str(&payload).unwrap();
    assert!(!status_move["positions"].as_object().unwrap().is_empty());
    assert!(status_move.get("position").is_none());
    // Labels and priority changed along the way, and the label delete detached tasks.
    let label_sets: HashSet<String> = h
        .checkpoints
        .iter()
        .flat_map(|(_, s, _)| s.values().map(|t| format!("{}:{}", t.id, t.labels)))
        .collect();
    let priorities: std::collections::BTreeSet<String> = h
        .checkpoints
        .iter()
        .flat_map(|(_, s, _)| s.values().map(|t| t.priority.as_str().unwrap().to_string()))
        .collect();
    assert!(label_sets.len() > 5);
    assert_eq!(
        priorities.into_iter().collect::<Vec<_>>(),
        ["p0", "p1", "p2", "p3"]
    );
    for (at, state, label) in &h.checkpoints {
        assert_eq!(
            f.reconstruct(&h.pid, at).await,
            without_purged(state, &now_state),
            "{label}"
        );
    }
    tick().await;
    assert_eq!(f.reconstruct(&h.pid, &now()).await, f.state(&h.pid).await);
    assert!(f.reconstruct(&h.pid, &h.before_project).await.is_empty());
}

// Ported from time-travel.test.ts "never points a task at a milestone deleted since"
#[tokio::test]
async fn never_points_a_task_at_a_deleted_milestone() {
    let f = hist_fx().await;
    let h = build_history(&f).await;
    let board = f
        .tt()
        .board(&h.pid, checkpoint_at(&h, "update A fields"))
        .await
        .unwrap();
    let a = board.tasks.iter().find(|t| t.id == h.a).unwrap();
    // A had milestone v2 then; v2 is deleted now: shown, but not restorable.
    assert!(a.milestone_id.is_some());
    let u = board
        .restore
        .unrecoverable
        .iter()
        .find(|u| u.task_id == h.a)
        .unwrap();
    assert!(u.fields.contains(&"milestoneId".to_string()));
}

// Ported from time-travel.test.ts "never puts a label deleted since back on a task"
#[tokio::test]
async fn never_puts_a_deleted_label_back() {
    let f = hist_fx().await;
    let h = build_history(&f).await;
    let at = checkpoint_at(&h, "labels + priority on A, B, C");
    // C had tmp + ui then; tmp is deleted now: its label set is shown but not restorable.
    let mut want = vec![h.tmp.clone(), h.ui.clone()];
    want.sort();
    assert_eq!(f.reconstruct(&h.pid, at).await[&h.c].labels, json!(want));
    let board = f.tt().board(&h.pid, at).await.unwrap();
    let c = board.tasks.iter().find(|t| t.id == h.c).unwrap();
    assert!(c.changed_fields.contains(&"labels".to_string()));
    let u = board
        .restore
        .unrecoverable
        .iter()
        .find(|u| u.task_id == h.c)
        .unwrap();
    assert_eq!(u.fields, ["labels"]);
    assert!(board.restore.unrecoverable.iter().all(|u| u.task_id != h.a));
}

// Ported from time-travel.test.ts "shows the board at a moment with its difference to now"
#[tokio::test]
async fn shows_the_board_at_a_moment_with_its_difference() {
    let f = hist_fx().await;
    let h = build_history(&f).await;
    let board = f
        .tt()
        .board(&h.pid, checkpoint_at(&h, "create A"))
        .await
        .unwrap();
    assert_eq!(
        board
            .tasks
            .iter()
            .map(|t| t.title.as_str())
            .collect::<Vec<_>>(),
        ["A"]
    );
    let t = &board.tasks[0];
    assert_eq!((t.id.as_str(), t.status.as_str()), (h.a.as_str(), "todo"));
    assert_eq!(t.change, Some(TimeTravelChange::Changed));
    assert_eq!(t.subtask_counts, BTreeMap::from([("todo".to_string(), 3)]));
    for field in ["title", "description", "notes", "subtasks"] {
        assert!(t.changed_fields.contains(&field.to_string()), "{field}");
    }
    // The two scheduled tasks are titled "S <date>".
    let mut added: Vec<&str> = board
        .added
        .iter()
        .map(|t| {
            if t.title.starts_with("S ") {
                "S"
            } else {
                &t.title
            }
        })
        .collect();
    added.sort();
    assert_eq!(added, ["B", "C", "D", "E", "J", "Q", "R", "S", "S"]);
    assert!(board.restore.changes > 0);
    assert!(board.restore.unrecoverable.is_empty());
}

// Ported from time-travel.test.ts "leaves sprintId untracked: a sprint move neither changes the reconstruction nor marks
// a field unknown"
#[tokio::test]
async fn sprint_id_untracked() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let t = f
        .create(json!({"projectId": project.id, "title": "plan me"}))
        .await;
    f.sql(&format!(
        "INSERT INTO sprints (id, project_id, name, start_date, end_date, state, created_at, updated_at) VALUES ('s1', '{}', 'S1', '2026-05-01', '2026-05-14', 'planned', 't', 't')",
        project.id
    ))
    .await;
    let at = moment().await;
    let then = f.state(&project.id).await;
    f.up(&id(&t), json!({"sprintId": "s1"})).await;
    let (kind, payload) = f.acts(&id(&t)).await.remove(0);
    assert_eq!(kind, "task.updated");
    assert_eq!(
        payload,
        json!({"changed": ["sprintId"], "sprintId": {"from": null, "to": "s1"}, "before": {"sprintId": null}})
    );
    assert_eq!(f.reconstruct(&project.id, &at).await, then);
    tick().await;
    assert_eq!(
        f.reconstruct(&project.id, &now()).await,
        f.state(&project.id).await
    );
}

// Ported from time-travel.test.ts "ignores a dueDate change (not a tracked field), like estimate"
#[tokio::test]
async fn ignores_due_date_change() {
    let f = fx().await;
    let (_, project) = f.register("tt-due", "tt-due").await;
    let t = f
        .create(json!({"projectId": project.id, "title": "Due", "dueDate": "2026-05-10"}))
        .await;
    let before = moment().await;
    f.up(&id(&t), json!({"dueDate": "2026-06-01", "title": "Due 2"}))
        .await;
    tick().await;
    f.up(&id(&t), json!({"dueDate": null})).await;
    let then = &f.reconstruct(&project.id, &before).await[&id(&t)];
    assert_eq!(then.title, json!("Due"));
    assert!(then.unknown.is_empty());
}

// Ported from time-travel.test.ts "equals the database at every checkpoint of a review-gate history (in_review, send
// back, approve, priority, labels)"
#[tokio::test]
async fn review_gate_history() {
    let f = fx().await;
    let (agent, project) = f.register("rita", "gated").await;
    let pid = project.id.clone();
    f.update_project(
        &pid,
        json!({"reviewRequired": true, "definitionOfDone": ["tests green"]}),
    )
    .await;
    let dod_id = f
        .services
        .get::<ProjectsService>()
        .must_get(&pid)
        .await
        .unwrap()
        .definition_of_done[0]
        .id
        .clone();
    let labels = f.services.get::<LabelsService>();
    labels
        .create(&pid, de!({"name": "bug"}), &ui())
        .await
        .unwrap();
    let temp = labels
        .create(&pid, de!({"name": "temp"}), &ui())
        .await
        .unwrap();
    let mut checkpoints: Vec<(String, BoardState, &str)> = vec![];
    macro_rules! checkpoint {
        ($label:expr) => {{
            tick().await;
            checkpoints.push((now(), f.state(&pid).await, $label));
            tick().await;
        }};
    }
    let actor = Actor::agent(&agent.id);
    let t = id(&f
        .create(json!({"projectId": pid, "title": "Gated", "subtasks": ["step"], "priority": "p1", "labels": ["bug"]}))
        .await);
    let other = id(&f.create(json!({"projectId": pid, "title": "Other"})).await);
    checkpoint!("created");
    f.tasks().claim(&t, &agent.id).await.unwrap();
    checkpoint!("claimed");
    f.up_as(
        &t,
        json!({"status": "in_review", "summary": {"changed": "Done.", "files": [], "remaining": ""}, "dodConfirmed": [dod_id]}),
        &actor,
    )
    .await;
    checkpoint!("in review");
    f.up(&t, json!({"priority": "p0", "labels": ["bug", "temp"]}))
        .await;
    checkpoint!("in review, re-prioritised + labelled");
    f.tasks()
        .return_from_review(&t, de!({"comment": "Add a test."}), &ui())
        .await
        .unwrap();
    checkpoint!("sent back");
    f.tasks()
        .move_task(&t, de!({"status": "in_review"}), &actor)
        .await
        .unwrap();
    checkpoint!("moved to review");
    labels.delete(&temp.id, &ui()).await.unwrap();
    checkpoint!("label deleted while in review");
    f.up(&other, json!({"status": "in_review", "priority": "p3"}))
        .await;
    f.up(&t, json!({"status": "done"})).await;
    checkpoint!("approved");
    let relabelled = &checkpoints[3].1[&t];
    assert_eq!(relabelled.status, "in_review");
    assert_eq!(relabelled.priority, json!("p0"));
    assert_eq!(relabelled.label_ids().len(), 2);
    for (at, state, label) in &checkpoints {
        assert_eq!(&f.reconstruct(&pid, at).await, state, "{label}");
    }
}

// Ported from time-travel.test.ts "equals the database around a link write replayed from the hook outbox (backdated
// row, undone in insertion order)"
#[tokio::test]
async fn replayed_link_writes() {
    let f = fx().await;
    let (_, project) = f.register("otto", "outbox").await;
    let pid = project.id.clone();
    let t = f
        .create(json!({"projectId": pid, "title": "T", "subtasks": ["s"]}))
        .await;
    let (tid, sid) = (id(&t), id(&t["subtasks"][0]));
    let mut checkpoints: Vec<(String, BoardState, &str)> = vec![];
    macro_rules! checkpoint {
        ($label:expr) => {{
            tick().await;
            checkpoints.push((now(), f.state(&pid).await, $label));
            tick().await;
        }};
    }
    checkpoint!("created");
    // The hook queued these writes while the server was down: their original time is now.
    tick().await;
    let original = now();
    checkpoints.push((
        original.clone(),
        f.state(&pid).await,
        "queued (server down)",
    ));
    tick().await;
    f.links(&tid, json!({"files": ["live.ts"], "commits": ["aaaaaaa"]}))
        .await;
    f.links(&tid, json!({"subtaskId": sid, "files": ["live-sub.ts"]}))
        .await;
    checkpoint!("live writes");
    let replay = AddLinksOptions {
        at: Some(original.clone()),
        ..AddLinksOptions::default()
    };
    f.tasks()
        .add_links(
            &tid,
            &de!({"files": ["queued.ts"], "commits": ["bbbbbbb"]}),
            &ui(),
            &replay,
        )
        .await
        .unwrap();
    f.tasks()
        .add_links(
            &tid,
            &de!({"subtaskId": sid, "files": ["queued-sub.ts"]}),
            &ui(),
            &replay,
        )
        .await
        .unwrap();
    checkpoint!("replayed");
    f.links(&tid, json!({"files": ["later.ts"]})).await;
    checkpoint!("later live write");
    for (at, state, label) in &checkpoints {
        assert_eq!(&f.reconstruct(&pid, at).await, state, "{label}");
    }
}

// Ported from time-travel.test.ts "previews the surviving labels and priority, and restores the surviving labels (the
// deleted one listed)"
#[tokio::test]
async fn labels_deleted_since() {
    let f = fx().await;
    let (_, project) = f.register("l", "labels").await;
    let pid = project.id.clone();
    let labels = f.services.get::<LabelsService>();
    let mut made = vec![];
    for name in ["x", "y", "z"] {
        made.push(
            labels
                .create(&pid, de!({"name": name, "color": "blue"}), &ui())
                .await
                .unwrap(),
        );
    }
    let (x, y, z) = (&made[0], &made[1], &made[2]);
    let t = id(&f
        .create(json!({"projectId": pid, "title": "T", "labelIds": [y.id, x.id], "priority": "p0"}))
        .await);
    let at = moment().await;
    f.up(&t, json!({"labelIds": [x.id, z.id], "priority": "p3"}))
        .await;
    labels.delete(&x.id, &ui()).await.unwrap();
    labels
        .update(&y.id, de!({"name": "why"}), &ui())
        .await
        .unwrap();
    tick().await;

    let board = f.tt().board(&pid, &at).await.unwrap();
    let item = board.tasks.iter().find(|i| i.id == t).unwrap();
    assert_eq!(item.priority, Priority::P0);
    assert_eq!(
        serde_json::to_value(&item.labels).unwrap(),
        json!([{"id": y.id, "name": "why", "color": "blue"}])
    );
    assert_eq!(item.deleted_labels, 1);
    assert!(item.changed_fields.contains(&"labels".to_string()));
    assert!(item.changed_fields.contains(&"priority".to_string()));
    assert_eq!(
        serde_json::to_value(&board.restore.unrecoverable).unwrap(),
        json!([{"taskId": t, "subtaskId": null, "title": "T", "fields": ["labels"]}])
    );

    f.tt()
        .restore(&pid, &at, &board.restore.token, f.options())
        .await
        .unwrap();
    let detail = f.get(&t).await;
    assert_eq!(detail["priority"], "p0");
    assert_eq!(detail["labels"][0]["id"], json!(y.id));
    assert_eq!(detail["labels"].as_array().unwrap().len(), 1);
    let update = f.restore_update(&t).await;
    assert_eq!(
        update["labels"],
        json!({"added": ["why"], "removed": ["z"]})
    );
    assert_eq!(update["before"]["labels"], json!([z.id]));
    // Nothing left to write; the lost label is still reported.
    tick().await;
    let again = f.tt().board(&pid, &at).await.unwrap();
    assert_eq!(again.restore.changes, 0);
    assert_eq!(
        again
            .restore
            .unrecoverable
            .iter()
            .map(|u| u.fields.clone())
            .collect::<Vec<_>>(),
        [vec!["labels".to_string()]]
    );
}

// Ported from time-travel.test.ts "marks a task live then and in the trash now as removed"
#[tokio::test]
async fn task_in_trash_now_is_removed() {
    let f = fx().await;
    let (_, project) = f.register("r", "removed").await;
    let c = id(&f
        .create(json!({"projectId": project.id, "title": "C"}))
        .await);
    let at = moment().await;
    f.tasks().delete(&c, &ui()).await.unwrap();
    let board = f.tt().board(&project.id, &at).await.unwrap();
    assert_eq!(
        board.tasks.iter().find(|t| t.id == c).unwrap().change,
        Some(TimeTravelChange::Removed)
    );
    assert_eq!(
        (
            board.restore.changes,
            board.restore.tasks,
            board.restore.subtasks
        ),
        (1, 1, 0)
    );
}

// Ported from time-travel.test.ts "backs up, writes the moment back in one go, logs project.restored, and stays
// undoable" (smaller history) and http/time-travel.test.ts "previews the board at a moment and restores it with the
// preview token" (service part)
#[tokio::test]
async fn restore_writes_back_and_stays_undoable() {
    let f = fx().await;
    let (alice, project) = f.register("alice", "demo").await;
    let pid = project.id.clone();
    let a = f
        .create(
            json!({"projectId": pid, "title": "A", "subtasks": ["a1", "a2"], "agentId": alice.id}),
        )
        .await;
    let a_id = id(&a);
    let s1 = id(&a["subtasks"][0]);
    let target_at = moment().await;
    let target = f.state(&pid).await;
    f.up(
        &a_id,
        json!({"title": "A2", "notes": "later", "priority": "p0"}),
    )
    .await;
    f.subtasks()
        .update(
            &s1,
            de!({"status": "done", "title": "a1 done"}),
            &ui(),
            SubtaskOpts::default(),
        )
        .await
        .unwrap();
    f.subtasks()
        .add(&a_id, de!({"titles": ["a3"]}), &ui())
        .await
        .unwrap();
    f.links(&a_id, json!({"files": ["x.ts"]})).await;
    let b = id(&f.create(json!({"projectId": pid, "title": "B"})).await);
    let before_restore = f.state(&pid).await;
    let before_at = moment().await;

    let preview = f.tt().board(&pid, &target_at).await.unwrap();
    assert!(preview.restore.unrecoverable.is_empty());
    assert_eq!(
        serde_json::to_value(&preview.restore.live_agent_tasks).unwrap(),
        json!([{"taskId": a_id, "title": "A2", "agentId": alice.id, "agentName": "alice"}])
    );
    f.clear();
    let result = f
        .tt()
        .restore(&pid, &target_at, &preview.restore.token, f.options())
        .await
        .unwrap();
    assert_eq!(result.changes, preview.restore.changes);
    assert_eq!(result.at, target_at);
    assert!(std::path::Path::new(&result.backup_path).exists());
    assert!(
        result
            .backup_path
            .starts_with(&f.dir.join("backups").to_string_lossy().to_string())
    );
    assert_eq!(result.notified_agent_ids, std::slice::from_ref(&alice.id));

    // Every task / subtask of the moment is back; what was created since is in the trash.
    let now_state = f.state(&pid).await;
    assert!(now_state[&b].deleted);
    let mut wanted = target[&a_id].clone();
    let restored = now_state[&a_id].clone();
    let extra: Vec<&SubtaskState> = restored
        .subtasks
        .values()
        .filter(|s| !wanted.subtasks.contains_key(&s.id))
        .collect();
    assert_eq!(extra.len(), 1);
    assert!(extra[0].deleted);
    wanted
        .subtasks
        .insert(extra[0].id.clone(), extra[0].clone());
    assert_eq!(restored, wanted);

    // The restore's row, then the message (log order restore -> messages).
    assert_eq!(
        f.project_types(&pid, 2).await,
        ["message.posted", "project.restored"]
    );
    // Events like the regular services: task.changed per written task, subtask.changed, one activity.added.
    let events = f.events();
    let task_events: Vec<Option<String>> = events
        .iter()
        .filter(|e| e.r#type == ServerEventType::TaskChanged)
        .map(|e| e.task_id.clone())
        .collect();
    assert!(task_events.contains(&Some(a_id.clone())));
    assert!(task_events.contains(&Some(b.clone())));
    assert!(!task_events.contains(&None));
    assert!(
        events
            .iter()
            .any(|e| e.r#type == ServerEventType::SubtaskChanged
                && e.subtask_id.as_deref() == Some(s1.as_str()))
    );
    assert_eq!(
        events
            .iter()
            .filter(|e| e.r#type == ServerEventType::ActivityAdded)
            .cloned()
            .collect::<Vec<_>>(),
        [ServerEvent::new(
            ServerEventType::ActivityAdded,
            pid.clone()
        )]
    );

    // The restore is itself in the log: the moment still reconstructs, and so does the board right before it.
    tick().await;
    assert_eq!(f.reconstruct(&pid, &target_at).await, target);
    assert_eq!(f.reconstruct(&pid, &before_at).await, before_restore);
    assert_eq!(
        f.tt()
            .board(&pid, &target_at)
            .await
            .unwrap()
            .restore
            .changes,
        0
    );
}

// Ported from time-travel.test.ts "wakes the waiters of trashed tasks and refreshes their dependents, records the DoD
// snapshot"
#[tokio::test]
async fn restore_wakes_waiters_and_refreshes_dependents() {
    let f = fx().await;
    let (_, project) = f.register("z", "events").await;
    let pid = project.id.clone();
    f.update_project(&pid, json!({"definitionOfDone": ["tests green"]}))
        .await;
    let kept = id(&f.create(json!({"projectId": pid, "title": "kept"})).await);
    f.up(&kept, json!({"status": "done", "archived": true}))
        .await;
    let dependent = id(&f
        .create(json!({"projectId": pid, "title": "dependent", "blockedBy": [kept]}))
        .await);
    let at = moment().await;
    let fresh = id(&f.create(json!({"projectId": pid, "title": "fresh"})).await);
    let waiter = id(&f
        .create(json!({"projectId": pid, "title": "waiter", "blockedBy": [fresh]}))
        .await);
    let question = f
        .services
        .get::<QuestionsService>()
        .ask(&fresh, de!({"question": "ok?"}), &ui())
        .await
        .unwrap()
        .question;
    f.up(&kept, json!({"status": "todo"})).await;
    tick().await;
    let preview = f.tt().board(&pid, &at).await.unwrap();
    f.clear();
    f.tt()
        .restore(&pid, &at, &preview.restore.token, f.options())
        .await
        .unwrap();
    let events = f.events();
    let has = |e: ServerEvent| assert!(events.contains(&e), "missing {e:?} in {events:#?}");
    let mut q = ServerEvent::new(ServerEventType::QuestionChanged, pid.clone());
    q.task_id = Some(fresh.clone());
    q.question_id = Some(question.id.clone());
    has(q);
    let changed = |task: &str, status: Status, from: Option<Status>| {
        let mut e = ServerEvent::new(ServerEventType::TaskChanged, pid.clone());
        e.task_id = Some(task.to_string());
        e.status = Some(status);
        e.from = from;
        e
    };
    has(changed(&fresh, Status::Todo, None));
    has(changed(&waiter, Status::Todo, None));
    has(changed(&kept, Status::Done, Some(Status::Todo)));
    // Not written by the restore itself: refreshed because kept (its prerequisite) is done again.
    assert_eq!(
        preview
            .tasks
            .iter()
            .find(|t| t.id == dependent)
            .unwrap()
            .change,
        None
    );
    has(changed(&dependent, Status::Todo, None));
    let log = f.acts(&kept).await;
    let status = &log
        .iter()
        .find(|(t, _)| t == "task.status_changed")
        .unwrap()
        .1;
    assert_eq!(status["from"], "todo");
    assert_eq!(status["to"], "done");
    assert_eq!(status["dod"], json!({"confirmed": 0, "total": 1}));
    assert_eq!(status["via"], "restore");
    assert_eq!(
        log.iter().find(|(t, _)| t == "task.archived").unwrap().1["via"],
        "restore"
    );
    let detail = f.get(&kept).await;
    assert_eq!(detail["status"], "done");
    assert!(detail["archivedAt"].is_string());
}

// Ported from time-travel.test.ts "restores a removed assignee that gets an open task back (agent cleanup), and never
// removes one"
#[tokio::test]
async fn restore_brings_back_removed_assignee() {
    let f = fx().await;
    let (dana, project) = f.register("dana", "cleanup").await;
    let pid = project.id.clone();
    f.update_project(&pid, json!({"agentCleanup": {"enabled": true}}))
        .await;
    let t = id(&f
        .create(json!({"projectId": pid, "title": "T", "agentId": dana.id}))
        .await);
    let at = moment().await;
    f.up_as(&t, json!({"status": "done"}), &Actor::agent(&dana.id))
        .await;
    let agents = f.services.get::<AgentsService>();
    assert!(
        agents
            .get(&dana.id)
            .await
            .unwrap()
            .unwrap()
            .removed_at
            .is_some()
    );
    let done_at = moment().await;
    f.preview_and_restore(&pid, &at).await;
    let detail = f.get(&t).await;
    assert_eq!(detail["status"], "todo");
    assert_eq!(detail["assignedAgentId"], json!(dana.id));
    assert!(
        agents
            .get(&dana.id)
            .await
            .unwrap()
            .unwrap()
            .removed_at
            .is_none()
    );
    assert!(
        f.project_types(&pid, 5)
            .await
            .contains(&"agent.restored".to_string())
    );

    // Restoring the done moment again does not remove the agent (a restore is not a task-done trigger).
    tick().await;
    let redo = f.tt().board(&pid, &done_at).await.unwrap();
    assert!(redo.restore.changes > 0);
    f.tt()
        .restore(&pid, &done_at, &redo.restore.token, f.options())
        .await
        .unwrap();
    assert_eq!(f.get(&t).await["status"], "done");
    assert!(
        agents
            .get(&dana.id)
            .await
            .unwrap()
            .unwrap()
            .removed_at
            .is_none()
    );
}

/// A gated project whose task was in review at `at` and approved (done) since; its agent was removed on approval.
async fn reviewed_since(f: &Fx) -> (Agent, String, String, String) {
    let (agent, project) = f.register("remy", "review").await;
    let pid = project.id.clone();
    f.update_project(
        &pid,
        json!({"reviewRequired": true, "definitionOfDone": ["tests green"], "agentCleanup": {"enabled": true}}),
    )
    .await;
    let t = id(&f
        .create(json!({"projectId": pid, "title": "T", "agentId": agent.id}))
        .await);
    let dod_id = f
        .services
        .get::<ProjectsService>()
        .must_get(&pid)
        .await
        .unwrap()
        .definition_of_done[0]
        .id
        .clone();
    f.up_as(
        &t,
        json!({"status": "in_review", "dodConfirmed": [dod_id]}),
        &Actor::agent(&agent.id),
    )
    .await;
    let at = moment().await;
    f.up(&t, json!({"status": "done"})).await;
    let removed = f
        .services
        .get::<AgentsService>()
        .get(&agent.id)
        .await
        .unwrap()
        .unwrap()
        .removed_at;
    assert!(removed.is_some());
    tick().await;
    (agent, pid, t, at)
}

// Ported from time-travel.test.ts "gate on: brings a task back to in_review with a DoD snapshot; finished work does not
// restore its removed agent"
#[tokio::test]
async fn gate_on_brings_task_back_to_review() {
    let f = fx().await;
    let (agent, pid, t, at) = reviewed_since(&f).await;
    let preview = f.tt().board(&pid, &at).await.unwrap();
    let item = preview.tasks.iter().find(|x| x.id == t).unwrap();
    assert_eq!(item.status, "in_review");
    assert_eq!(item.change, Some(TimeTravelChange::Changed));
    assert_eq!(item.changed_fields, ["status"]);
    assert!(preview.restore.unrecoverable.is_empty());
    f.tt()
        .restore(&pid, &at, &preview.restore.token, f.options())
        .await
        .unwrap();
    let restored = f.get(&t).await;
    assert_eq!(restored["status"], "in_review");
    assert_eq!(restored["dodCheck"]["items"][0]["text"], "tests green");
    assert_eq!(restored["dodCheck"]["items"][0]["confirmed"], false);
    let log = f.acts(&t).await;
    let status = &log
        .iter()
        .find(|(k, _)| k == "task.status_changed")
        .unwrap()
        .1;
    assert_eq!(status["from"], "done");
    assert_eq!(status["to"], "in_review");
    assert_eq!(status["dod"], json!({"confirmed": 0, "total": 1}));
    assert_eq!(status["via"], "restore");
    // In review = finished work waiting for the human, not work for the agent.
    let removed = f
        .services
        .get::<AgentsService>()
        .get(&agent.id)
        .await
        .unwrap()
        .unwrap()
        .removed_at;
    assert!(removed.is_some());
}

// Ported from time-travel.test.ts "gate off: never writes in_review; the status stays as it is and is listed as
// unrecoverable"
#[tokio::test]
async fn gate_off_never_writes_in_review() {
    let f = fx().await;
    let (_, pid, t, at) = reviewed_since(&f).await;
    let gated = f.tt().board(&pid, &at).await.unwrap();
    f.update_project(&pid, json!({"reviewRequired": false}))
        .await;
    let preview = f.tt().board(&pid, &at).await.unwrap();
    // The past board still shows where the task was; only the restore leaves the status alone.
    let item = preview.tasks.iter().find(|x| x.id == t).unwrap();
    assert_eq!(item.status, "in_review");
    assert_eq!(item.change, Some(TimeTravelChange::Changed));
    assert_eq!(
        serde_json::to_value(&preview.restore.unrecoverable).unwrap(),
        json!([{"taskId": t, "subtaskId": null, "title": "T", "fields": ["status"]}])
    );
    assert_ne!(preview.restore.token, gated.restore.token);
    conflict(
        f.tt()
            .restore(&pid, &at, &gated.restore.token, f.options())
            .await,
    );
    assert_eq!(preview.restore.changes, 0);
    conflict(
        f.tt()
            .restore(&pid, &at, &preview.restore.token, f.options())
            .await,
    );
    assert_eq!(f.get(&t).await["status"], "done");
}

// Ported from time-travel.test.ts "a stale token is a 409 and writes nothing (no backup either)"
#[tokio::test]
async fn stale_token_is_conflict_without_backup() {
    let f = fx().await;
    let (_, project) = f.register("s", "stale").await;
    let pid = project.id.clone();
    let c = id(&f.create(json!({"projectId": pid, "title": "C"})).await);
    let at = moment().await;
    f.up(&c, json!({"title": "C2"})).await;
    let preview = f.tt().board(&pid, &at).await.unwrap();
    tick().await;
    f.up(&c, json!({"title": "changed meanwhile"})).await;
    let before = f.state(&pid).await;
    let msg = conflict(
        f.tt()
            .restore(&pid, &at, &preview.restore.token, f.options())
            .await,
    );
    assert_eq!(
        msg,
        "The board changed since the preview; review the changes again before restoring"
    );
    assert_eq!(f.state(&pid).await, before);
    assert!(!f.dir.join("backups").exists());
}

// Ported from time-travel.test.ts "an edit since the preview to a value the restore would overwrite is a 409, even
// when the planned writes are the same"
#[tokio::test]
async fn edit_of_overwritten_value_is_conflict() {
    let f = fx().await;
    let (_, project) = f.register("e", "edit").await;
    let pid = project.id.clone();
    let a = id(&f.create(json!({"projectId": pid, "title": "A"})).await);
    let at = moment().await;
    f.up(&a, json!({"title": "A2"})).await;
    let preview = f.tt().board(&pid, &at).await.unwrap();
    tick().await;
    // The restore writes A's title back to 'A' either way; the user confirmed overwriting 'A2', not this.
    f.up(&a, json!({"title": "edited meanwhile"})).await;
    assert_eq!(
        f.tt().board(&pid, &at).await.unwrap().restore.changes,
        preview.restore.changes
    );
    let before = f.state(&pid).await;
    let msg = conflict(
        f.tt()
            .restore(&pid, &at, &preview.restore.token, f.options())
            .await,
    );
    assert!(msg.contains("changed since the preview"));
    assert_eq!(f.state(&pid).await, before);
}

// Ported from time-travel.test.ts "adds and replaces PRs: reconstruct follows them, and a restore writes them back
// undoably"
#[tokio::test]
async fn prs_reconstruct_and_restore() {
    let f = fx().await;
    let (_, project) = f.register("pat", "prs").await;
    let pid = project.id.clone();
    let t = f
        .create(json!({"projectId": pid, "title": "T", "subtasks": ["s"]}))
        .await;
    let (tid, sid) = (id(&t), id(&t["subtasks"][0]));
    let pr = |n: u32| format!("https://github.com/o/r/pull/{n}");
    let empty = moment().await;
    f.links(&tid, json!({"prs": [pr(1)], "files": ["a.ts"]}))
        .await;
    f.links(&tid, json!({"prs": [pr(2)]})).await;
    let added = moment().await;
    f.up(&tid, json!({"prs": [pr(3), pr(1)]})).await;
    f.links(&tid, json!({"subtaskId": sid, "commits": ["abc1234"]}))
        .await;
    let replaced = moment().await;
    let at = |s: BoardState| s[&tid].clone();
    let e = at(f.reconstruct(&pid, &empty).await);
    assert!(e.prs.is_empty() && e.files.is_empty() && e.unknown.is_empty());
    let a = at(f.reconstruct(&pid, &added).await);
    assert_eq!(
        (a.prs, a.files),
        (vec![pr(1), pr(2)], vec!["a.ts".to_string()])
    );
    let r = at(f.reconstruct(&pid, &replaced).await);
    assert_eq!(
        (r.prs, r.files),
        (vec![pr(3), pr(1)], vec!["a.ts".to_string()])
    );
    // The undo data is recorded with the rows that changed the PRs only.
    let befores: Vec<Value> = f
        .acts(&tid)
        .await
        .into_iter()
        .filter(|(k, _)| k == "links.changed")
        .map(|(_, p)| p["before"].clone())
        .collect();
    assert_eq!(
        befores,
        [
            json!({"files": [], "commits": []}),
            json!({"files": ["a.ts"], "commits": [], "prs": [pr(1), pr(2)]}),
            json!({"files": ["a.ts"], "commits": [], "prs": [pr(1)]}),
            json!({"files": [], "commits": [], "prs": []}),
        ]
    );

    let preview = f.tt().board(&pid, &added).await.unwrap();
    assert!(
        preview
            .tasks
            .iter()
            .find(|x| x.id == tid)
            .unwrap()
            .changed_fields
            .contains(&"prs".to_string())
    );
    f.tt()
        .restore(&pid, &added, &preview.restore.token, f.options())
        .await
        .unwrap();
    assert_eq!(f.get(&tid).await["prs"], json!([pr(1), pr(2)]));
    tick().await;
    assert_eq!(at(f.reconstruct(&pid, &replaced).await).prs, [pr(3), pr(1)]);
    assert_eq!(f.tt().board(&pid, &added).await.unwrap().restore.changes, 0);
}

// Ported from time-travel.test.ts "lists the tasks it writes that live agents hold, and sends each of those agents one
// direct message" (bob is made stale through his `last_seen_at` instead of a fake clock)
#[tokio::test]
async fn notifies_live_holders() {
    let f = fx_with(Some(AgentsConfig::with_stale_after_ms(10 * 60 * 1000))).await;
    let (alice, project) = f.register("alice", "held").await;
    let pid = project.id.clone();
    let (bob, _) = f.register("bob", "held").await;
    let a = id(&f
        .create(json!({"projectId": pid, "title": "A", "agentId": alice.id}))
        .await);
    let b = id(&f
        .create(json!({"projectId": pid, "title": "B", "agentId": bob.id}))
        .await);
    let c = id(&f.create(json!({"projectId": pid, "title": "C"})).await);
    let d = id(&f
        .create(json!({"projectId": pid, "title": "D", "agentId": alice.id}))
        .await);
    let e = id(&f
        .create(json!({"projectId": pid, "title": "E", "agentId": alice.id}))
        .await);
    let at = moment().await;
    f.up(&a, json!({"title": "A2"})).await;
    f.up(&b, json!({"title": "B2"})).await;
    f.up(&c, json!({"title": "C2"})).await;
    f.subtasks()
        .add(&d, de!({"titles": ["new step"]}), &ui())
        .await
        .unwrap();
    // bob goes silent past the stale threshold; alice keeps calling. E is not written by the restore.
    f.sql(&format!(
        "UPDATE agents SET last_seen_at = '2020-01-01T00:00:00.000Z' WHERE id = '{}'",
        bob.id
    ))
    .await;

    let preview = f.tt().board(&pid, &at).await.unwrap();
    assert_eq!(
        serde_json::to_value(&preview.restore.live_agent_tasks).unwrap(),
        json!([
            {"taskId": a, "title": "A2", "agentId": alice.id, "agentName": "alice"},
            {"taskId": d, "title": "D", "agentId": alice.id, "agentName": "alice"},
        ])
    );
    assert!(
        !preview
            .restore
            .live_agent_tasks
            .iter()
            .any(|t| t.task_id == e)
    );

    let result = f
        .tt()
        .restore(&pid, &at, &preview.restore.token, f.options())
        .await
        .unwrap();
    assert_eq!(result.notified_agent_ids, std::slice::from_ref(&alice.id));
    let texts: Vec<(Option<String>, Option<String>, String)> = awm_db::query_as(
        "SELECT from_agent_id, to_agent_id, text FROM messages WHERE project_id = ?",
    )
    .bind(&pid)
    .fetch_all(f.ctx.db.pool())
    .await
    .unwrap();
    assert_eq!(texts.len(), 1);
    let (from, to, text) = &texts[0];
    assert_eq!(
        (from.as_deref(), to.as_deref()),
        (None, Some(alice.id.as_str()))
    );
    assert_eq!(
        text,
        &format!(
            "The board was restored to {at} (time travel). The restore changed tasks you hold: \"A2\" ({a}), \"D\" ({d}). Re-read them with get_task before you continue (status, assignment, subtasks or notes may differ)."
        )
    );
    assert_eq!(
        f.project_types(&pid, 2).await,
        ["message.posted", "project.restored"]
    );
}

// Ported from time-travel.test.ts "logs a summary (counts per kind, affected tasks) and sends webhooks that summary
// without the backup path" (the log part; the webhook outbox is the webhooks port's)
#[tokio::test]
async fn logs_a_summary() {
    let f = fx().await;
    let (_, project) = f.register("w", "hooked").await;
    let pid = project.id.clone();
    let a = id(&f
        .create(json!({"projectId": pid, "title": "A", "subtasks": ["one"]}))
        .await);
    let b = id(&f.create(json!({"projectId": pid, "title": "B"})).await);
    f.tasks().delete(&b, &ui()).await.unwrap();
    let at = moment().await;
    f.up(&a, json!({"title": "A2"})).await;
    f.subtasks()
        .add(&a, de!({"titles": ["two"]}), &ui())
        .await
        .unwrap();
    f.tasks().restore(&b, &ui()).await.unwrap();
    let c = id(&f.create(json!({"projectId": pid, "title": "C"})).await);
    tick().await;
    let result = f.preview_and_restore(&pid, &at).await;
    let row: String = awm_db::query_scalar(
        "SELECT payload::text FROM activity WHERE project_id = ? AND type = 'project.restored'",
    )
    .bind(&pid)
    .fetch_one(f.ctx.db.pool())
    .await
    .unwrap();
    let expected = json!({
        "at": at,
        "backupPath": result.backup_path,
        "changes": 4,
        "tasks": 3,
        "subtasks": 1,
        "counts": {"tasks": {"trashed": 2, "restored": 0, "updated": 1}, "subtasks": {"trashed": 1, "restored": 0, "updated": 0}},
        "affectedTasks": [{"id": a, "title": "A"}, {"id": b, "title": "B"}, {"id": c, "title": "C"}],
        "affectedTasksTotal": 3,
    });
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&row).unwrap(),
        expected
    );
}

// Ported from time-travel.test.ts "nothing to restore is a 409"
#[tokio::test]
async fn nothing_to_restore_is_conflict() {
    let f = fx().await;
    let (_, project) = f.register("n", "nothing").await;
    f.create(json!({"projectId": project.id, "title": "T"}))
        .await;
    let at = moment().await;
    let preview = f.tt().board(&project.id, &at).await.unwrap();
    assert_eq!(preview.restore.changes, 0);
    let msg = conflict(
        f.tt()
            .restore(&project.id, &at, &preview.restore.token, f.options())
            .await,
    );
    assert_eq!(
        msg,
        "Nothing to restore: the board already matches that moment"
    );
}

// Ported from time-travel.test.ts "a failing backup is a 409 and writes nothing"
#[tokio::test]
async fn failing_backup_is_conflict() {
    let f = fx().await;
    let (_, project) = f.register("fb", "backup").await;
    let pid = project.id.clone();
    let at = moment().await;
    f.create(json!({"projectId": pid, "title": "T"})).await;
    let preview = f.tt().board(&pid, &at).await.unwrap();
    let before = f.state(&pid).await;
    // A file where the backup directory should be.
    let blocker = f.dir.join("blocker");
    std::fs::write(&blocker, b"x").unwrap();
    let msg = conflict(
        f.tt()
            .restore(
                &pid,
                &at,
                &preview.restore.token,
                RestoreOptions {
                    backup_dir: Some(blocker.join("sub")),
                    ..f.options()
                },
            )
            .await,
    );
    assert!(msg.starts_with("Cannot write the backup"), "{msg}");
    assert!(msg.ends_with("; nothing was changed"), "{msg}");
    assert_eq!(f.state(&pid).await, before);
}

// Ported from time-travel.test.ts "refuses an in-memory database (no backup possible)"
// --- custom field values (Node `describe('custom field values')`; fields through the fields service)

struct FieldsFx {
    pid: String,
    sev: CustomField,
    tags: CustomField,
    pts: CustomField,
}

/// A project with a choice, a multi_choice and a number field.
async fn fields_project(f: &Fx) -> FieldsFx {
    let (_, project) = f.register("f", "fields").await;
    let pid = project.id.clone();
    let fields = f.services.get::<FieldsService>();
    let sev = fields
        .create(
            &pid,
            de!({"name": "Severity", "type": "choice", "options": [{"name": "low"}, {"name": "mid"}, {"name": "high"}]}),
            &ui(),
        )
        .await
        .unwrap();
    let tags = fields
        .create(
            &pid,
            de!({"name": "Tags", "type": "multi_choice", "options": [{"name": "a"}, {"name": "b"}, {"name": "c"}]}),
            &ui(),
        )
        .await
        .unwrap();
    let pts = fields
        .create(&pid, de!({"name": "Points", "type": "number"}), &ui())
        .await
        .unwrap();
    FieldsFx {
        pid,
        sev,
        tags,
        pts,
    }
}

/// An option id of a field by name.
fn opt(field: &CustomField, name: &str) -> String {
    field
        .options
        .iter()
        .find(|o| o.name == name)
        .unwrap()
        .id
        .clone()
}

/// The options of a field except `name`, as the update input takes them.
fn options_without(field: &CustomField, name: &str) -> Value {
    json!(
        field
            .options
            .iter()
            .filter(|o| o.name != name)
            .map(|o| json!({"id": o.id, "name": o.name}))
            .collect::<Vec<_>>()
    )
}

impl Fx {
    async fn field_up(&self, id: &str, v: Value) {
        self.services
            .get::<FieldsService>()
            .update(id, de!(v), &ui())
            .await
            .unwrap();
    }

    /// `(type, payload)` of the project's activity, newest first.
    async fn project_acts(&self, project_id: &str, limit: i64) -> Vec<(String, Value)> {
        self.services
            .get::<ActivityService>()
            .list_for_project(project_id, limit, None)
            .await
            .unwrap()
            .into_iter()
            .map(|a| {
                (
                    serde_json::to_value(a.activity_type)
                        .unwrap()
                        .as_str()
                        .unwrap()
                        .to_string(),
                    Value::Object(a.payload),
                )
            })
            .collect()
    }
}

// Ported from time-travel.test.ts "reconstructs values changed and set after the moment, restores them (a required one
// cleared too), undoably"
#[tokio::test]
async fn reconstructs_and_restores_field_values() {
    let f = fx().await;
    let fp = fields_project(&f).await;
    let pid = &fp.pid;
    let t = id(&f
        .create(json!({"projectId": pid, "title": "T", "fields": {"Severity": "low", "Tags": ["b", "a"]}}))
        .await);
    let at = moment().await;
    let at_state = f.state(pid).await;
    f.up(
        &t,
        json!({"fields": {"Severity": "high", "Tags": ["c"], "Points": 3}}),
    )
    .await;
    f.field_up(&fp.pts.id, json!({"required": true})).await;
    tick().await;

    let tags_then = vec![opt(&fp.tags, "a"), opt(&fp.tags, "b")];
    let then = BTreeMap::from([
        (fp.sev.id.clone(), json!(opt(&fp.sev, "low"))),
        (fp.tags.id.clone(), json!(tags_then)),
    ]);
    assert_eq!(f.reconstruct(pid, &at).await[&t].fields, then);
    assert_eq!(f.reconstruct(pid, &at).await, at_state);
    let board = f.tt().board(pid, &at).await.unwrap();
    let item = board.tasks.iter().find(|i| i.id == t).unwrap();
    assert_eq!(item.change, Some(TimeTravelChange::Changed));
    assert_eq!(item.changed_fields, ["fields"]);
    assert!(item.unknown.is_empty());
    assert_eq!((board.restore.changes, board.restore.tasks), (1, 1));
    assert!(board.restore.unrecoverable.is_empty());

    let before_restore = f.state(pid).await;
    let before_at = moment().await;
    f.tt()
        .restore(pid, &at, &board.restore.token, f.options())
        .await
        .unwrap();
    // The required Points value is cleared (a restore checks no field rules).
    assert_eq!(f.state(pid).await[&t].fields, then);
    let row = f.restore_update(&t).await;
    assert_eq!(row["changed"], json!(["fields"]));
    assert_eq!(
        row["fields"],
        json!({
            "Severity": {"from": "high", "to": "low"},
            "Tags": {"from": ["c"], "to": ["a", "b"]},
            "Points": {"from": 3, "to": null},
        })
    );
    assert_eq!(
        row["before"],
        json!({"fields": {
            fp.sev.id.clone(): opt(&fp.sev, "high"),
            fp.tags.id.clone(): [opt(&fp.tags, "c")],
            fp.pts.id.clone(): 3,
        }})
    );
    // A restore is itself undoable: the moment before it comes back.
    tick().await;
    assert_eq!(f.reconstruct(pid, &before_at).await, before_restore);
    assert_eq!(f.tt().board(pid, &at).await.unwrap().restore.changes, 0);
}

// Ported from time-travel.test.ts "an option removed since: undone in the preview; the restore writes the survivors,
// keeps the choice, lists `fields`"
#[tokio::test]
async fn option_removed_since_is_undone_in_the_preview() {
    let f = fx().await;
    let fp = fields_project(&f).await;
    let pid = &fp.pid;
    let t = id(&f
        .create(json!({"projectId": pid, "title": "T", "fields": {"Severity": "mid", "Tags": ["a", "b"]}}))
        .await);
    let u = id(&f
        .create(json!({"projectId": pid, "title": "U", "fields": {"Tags": ["b"]}}))
        .await);
    f.tasks().delete(&u, &ui()).await.unwrap();
    let at = moment().await;
    let at_state = f.state(pid).await;
    f.field_up(
        &fp.sev.id,
        json!({"options": options_without(&fp.sev, "mid")}),
    )
    .await;
    f.field_up(
        &fp.tags.id,
        json!({"options": options_without(&fp.tags, "b")}),
    )
    .await;
    // The removal records the field id and the replaced values of every task that lost one (deleted ones too).
    let (_, removal) = f
        .project_acts(pid, 50)
        .await
        .into_iter()
        .find(|(ty, p)| {
            ty == "field.updated"
                && p["fieldId"] == json!(fp.tags.id)
                && p["removedOptions"].is_array()
        })
        .unwrap();
    assert_eq!(removal["removedOptions"], json!(["b"]));
    assert_eq!(removal["detachedTasks"], json!(1));
    let both = vec![opt(&fp.tags, "a"), opt(&fp.tags, "b")];
    assert_eq!(
        removal["before"]["values"],
        json!({t.clone(): both, u.clone(): [opt(&fp.tags, "b")]})
    );
    f.up(
        &t,
        json!({"fields": {"Severity": "high", "Tags": ["c"], "Points": 5}}),
    )
    .await;
    tick().await;

    // The values at the moment name the deleted options.
    assert_eq!(f.reconstruct(pid, &at).await, at_state);
    assert_eq!(
        f.reconstruct(pid, &at).await[&t].fields,
        BTreeMap::from([
            (fp.sev.id.clone(), json!(opt(&fp.sev, "mid"))),
            (fp.tags.id.clone(), json!(both)),
        ])
    );
    let board = f.tt().board(pid, &at).await.unwrap();
    assert_eq!(
        board
            .tasks
            .iter()
            .find(|i| i.id == t)
            .unwrap()
            .changed_fields,
        ["fields"]
    );
    // U (in the trash then and now) lost its option too: listed like a lost label.
    let listed = serde_json::to_value(&board.restore.unrecoverable).unwrap();
    for (task, title) in [(&t, "T"), (&u, "U")] {
        assert!(
            listed.as_array().unwrap().contains(
                &json!({"taskId": task, "subtaskId": null, "title": title, "fields": ["fields"]})
            ),
            "{title}: {listed}"
        );
    }
    assert_eq!(board.restore.unrecoverable_total, 2);

    f.tt()
        .restore(pid, &at, &board.restore.token, f.options())
        .await
        .unwrap();
    // Severity keeps its current value (its option at the moment is gone), Tags gets its surviving option back.
    assert_eq!(
        f.state(pid).await[&t].fields,
        BTreeMap::from([
            (fp.sev.id.clone(), json!(opt(&fp.sev, "high"))),
            (fp.tags.id.clone(), json!([opt(&fp.tags, "a")])),
        ])
    );
    let row = f.restore_update(&t).await;
    assert_eq!(row["changed"], json!(["fields"]));
    assert_eq!(row["fields"]["Tags"], json!({"from": ["c"], "to": ["a"]}));
    assert_eq!(row["fields"]["Points"], json!({"from": 5, "to": null}));
    assert_eq!(
        row["before"]["fields"],
        json!({fp.tags.id.clone(): [opt(&fp.tags, "c")], fp.pts.id.clone(): 5})
    );
    assert!(row["fields"].get("Severity").is_none());
    tick().await;
    let again = f.tt().board(pid, &at).await.unwrap();
    assert_eq!(again.restore.changes, 0);
    assert_eq!(
        again
            .restore
            .unrecoverable
            .iter()
            .map(|x| x.fields.clone())
            .collect::<Vec<_>>(),
        [vec!["fields".to_string()], vec!["fields".to_string()]]
    );
    assert!(f.state(pid).await[&u].fields.is_empty());
}

// Ported from time-travel.test.ts "ignores the values of archived and deleted fields (hidden / gone): not shown, not
// restored" (incl. the un-archive restore)
#[tokio::test]
async fn archived_and_deleted_fields_are_ignored() {
    let f = fx().await;
    let fp = fields_project(&f).await;
    let pid = &fp.pid;
    let fields = f.services.get::<FieldsService>();
    let area = fields
        .create(pid, de!({"name": "Area", "type": "text"}), &ui())
        .await
        .unwrap();
    let (_, last) = f.project_acts(pid, 1).await.remove(0);
    assert_eq!(last["fieldId"], json!(area.id));
    assert_eq!(last["name"], json!("Area"));
    let t = id(&f
        .create(json!({"projectId": pid, "title": "T", "fields": {"Severity": "low", "Points": 1, "Area": "api"}}))
        .await);
    let at = moment().await;
    f.up(&t, json!({"fields": {"Points": 2, "Area": "web"}}))
        .await;
    f.field_up(&fp.pts.id, json!({"archived": true})).await;
    f.field_up(&area.id, json!({"archived": true})).await;
    fields.delete(&area.id, &ui()).await.unwrap();
    let (ty, last) = f.project_acts(pid, 1).await.remove(0);
    assert_eq!(ty, "field.deleted");
    assert_eq!(last["fieldId"], json!(area.id));
    tick().await;

    assert_eq!(
        f.reconstruct(pid, &at).await[&t].fields,
        BTreeMap::from([(fp.sev.id.clone(), json!(opt(&fp.sev, "low")))])
    );
    let board = f.tt().board(pid, &at).await.unwrap();
    let item = board.tasks.iter().find(|i| i.id == t).unwrap();
    assert!(item.change.is_none() && item.changed_fields.is_empty() && item.unknown.is_empty());
    assert_eq!(board.restore.changes, 0);
    // Back from the archive, the value set after the moment is visible again and restorable.
    f.field_up(&fp.pts.id, json!({"archived": false})).await;
    tick().await;
    let after = f.tt().board(pid, &at).await.unwrap();
    assert_eq!(
        after
            .tasks
            .iter()
            .find(|i| i.id == t)
            .unwrap()
            .changed_fields,
        ["fields"]
    );
    f.tt()
        .restore(pid, &at, &after.restore.token, f.options())
        .await
        .unwrap();
    assert_eq!(
        f.state(pid).await[&t].fields,
        BTreeMap::from([
            (fp.sev.id.clone(), json!(opt(&fp.sev, "low"))),
            (fp.pts.id.clone(), json!(1)),
        ])
    );
}

// Ported from time-travel.test.ts "a field value edited after the preview changes the token (409)"
#[tokio::test]
async fn field_value_edit_changes_the_token() {
    let f = fx().await;
    let fp = fields_project(&f).await;
    let pid = &fp.pid;
    let t = id(&f
        .create(json!({"projectId": pid, "title": "T", "fields": {"Severity": "low"}}))
        .await);
    let at = moment().await;
    f.up(&t, json!({"fields": {"Severity": "high"}})).await;
    tick().await;
    let preview = f.tt().board(pid, &at).await.unwrap();
    tick().await;
    // The restore writes Severity back to low either way; the user confirmed overwriting high, not mid.
    f.up(&t, json!({"fields": {"Severity": "mid"}})).await;
    let now_board = f.tt().board(pid, &at).await.unwrap();
    assert_eq!(now_board.restore.changes, preview.restore.changes);
    assert_ne!(now_board.restore.token, preview.restore.token);
    let m = conflict(
        f.tt()
            .restore(pid, &at, &preview.restore.token, f.options())
            .await,
    );
    assert!(m.contains("changed since the preview"), "{m}");
}

/// The copy step alone, with the real `pg_dump`.
#[tokio::test]
async fn pg_pre_restore_copy_is_a_dump() {
    awm_db::pgtest::with_pg(|pool| async move {
        let env = awm_db::pgtest::backup_env(&awm_db::pgtest::database_name(&pool).await);
        let pg = PgBackup::from_env(&|k| env.iter().find(|(n, _)| *n == k).map(|(_, v)| v.clone()));
        let db = Db::<ServerEvent>::open(&env[0].1).await.unwrap();
        db.migrate().await.unwrap();
        let tt = Services::new(ServiceContext::new(db, EventBus::new()))
            .start()
            .get::<TimeTravelService>();
        let dir = std::env::temp_dir().join(format!("awm-tt-{}", new_id()));
        let opts = RestoreOptions {
            backup_dir: Some(dir.clone()),
            pg,
            actor: ui(),
        };
        let path = PathBuf::from(tt.pre_restore_copy(opts).await.unwrap());
        let name = path.file_name().unwrap().to_str().unwrap();
        assert!(
            name.starts_with("awm-pre-restore-") && name.ends_with(".dump"),
            "{name}"
        );
        assert!(std::fs::read(&path).unwrap().starts_with(b"PGDMP"));
        std::fs::remove_dir_all(dir).unwrap();
    })
    .await;
}

/// The marker label is the owner's approval (CONTRACT "Workers"): an agent's restore cannot put it back.
#[tokio::test]
async fn an_agents_restore_cannot_bring_a_marker_label_back() {
    let f = fx().await;
    let (agent, project) = f.register("l", "labels").await;
    let pid = project.id.clone();
    let marker = f
        .services
        .get::<LabelsService>()
        .create(&pid, de!({"name": "ready-for-agent"}), &ui())
        .await
        .unwrap();
    f.services
        .get::<WorkersService>()
        .register(de!({"project": "labels", "host": "h", "slot": 1, "version": "1", "label": "ready-for-agent"}))
        .await
        .unwrap();
    let t = id(&f
        .create(json!({"projectId": pid, "title": "T", "labelIds": [marker.id]}))
        .await);
    let at = moment().await;
    f.up(&t, json!({"labelIds": []})).await;
    let preview = f.tt().board(&pid, &at).await.unwrap();
    let as_agent = RestoreOptions {
        actor: Actor::agent(&agent.id),
        ..f.options()
    };
    let m = conflict(
        f.tt()
            .restore(&pid, &at, &preview.restore.token, as_agent)
            .await,
    );
    assert!(m.contains("marker label of a worker"), "{m}");
    assert_eq!(f.get(&t).await["labels"], json!([]));
    assert!(!f.dir.join("backups").exists(), "no backup copy either");
    f.preview_and_restore(&pid, &at).await;
    assert_eq!(f.get(&t).await["labels"][0]["id"], json!(marker.id));
}
