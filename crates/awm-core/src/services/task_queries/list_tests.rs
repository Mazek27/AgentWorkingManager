//! Ported cases of `task-due.test.ts`, `task-fields.test.ts`, `task-parent.test.ts` and `services.test.ts` that
//! exercise `TasksService::list` / `page` (filters, sort orders, keyset cursor, `total`, views).

use super::*;
use crate::events::EventBus;
use crate::services::agents::{AgentsService, RegisterOptions};
use crate::services::container::Services;
use crate::services::context::{Actor, ServiceContext};
use crate::services::tasks::{CreateOpts, TaskPageItems, TasksService};
use awm_db::Db;
use awm_shared::model_a::Project;
use awm_shared::model_b::TaskListView;
use awm_shared::model_c::TaskPageQuery;
use awm_shared::model_d::ServerEvent;
use serde_json::{Value, json};
use std::sync::Arc;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<TasksService>,
    project: Project,
    agent: String,
    services: Arc<Services>,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    db.migrate().await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let services = Services::new(ctx.clone()).start();
    let r = services
        .get::<AgentsService>()
        .register(
            serde_json::from_value(json!({"name": "alice", "project": "demo"})).unwrap(),
            RegisterOptions::default(),
        )
        .await
        .unwrap();
    Fx {
        svc: services.get::<TasksService>(),
        services,
        ctx,
        project: r.project,
        agent: r.agent.id,
    }
}

impl Fx {
    async fn mk(&self, title: &str, extra: Value) -> String {
        let mut input = json!({"projectId": self.project.id, "title": title});
        for (k, v) in extra.as_object().unwrap() {
            input[k] = v.clone();
        }
        self.svc
            .create(
                serde_json::from_value(input).unwrap(),
                &Actor::default(),
                CreateOpts::default(),
            )
            .await
            .unwrap()
            .task
            .id
    }

    async fn sql(&self, q: &str, binds: &[&str]) {
        let mut query = awm_db::query(awm_db::sqlx::AssertSqlSafe(q.to_string()));
        for b in binds {
            query = query.bind(b.to_string());
        }
        query.execute(self.ctx.db.pool()).await.unwrap();
    }

    async fn list(&self, filter: Value) -> Vec<String> {
        let f = serde_json::from_value(filter).unwrap();
        titles(&self.svc.list(&self.project.id, &f, None).await.unwrap())
    }

    async fn page(&self, q: Value) -> TaskPageItems {
        let q: TaskPageQuery = serde_json::from_value(q).unwrap();
        self.svc.page(&self.project.id, &q).await.unwrap()
    }

    async fn page_err(&self, q: Value) -> String {
        let q: TaskPageQuery = serde_json::from_value(q).unwrap();
        self.svc
            .page(&self.project.id, &q)
            .await
            .unwrap_err()
            .to_string()
    }
}

fn titles(items: &TaskListItems) -> Vec<String> {
    match items {
        TaskListItems::Full(v) => v.iter().map(|t| t.title.clone()).collect(),
        TaskListItems::Card(v) => v.iter().map(|t| t.title.clone()).collect(),
        TaskListItems::Graph(v) => v.iter().map(|t| t.title.clone()).collect(),
    }
}

fn sorted(mut v: Vec<String>) -> Vec<String> {
    v.sort();
    v
}

fn s(v: &[&str]) -> Vec<String> {
    v.iter().map(|x| x.to_string()).collect()
}

/// Walks every page of `query` and returns the titles in order.
async fn walk(f: &Fx, query: Value) -> (Vec<String>, i64) {
    let mut seen = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let mut q = query.clone();
        if let Some(c) = &cursor {
            q["cursor"] = json!(c);
        }
        let p = f.page(q).await;
        seen.extend(titles(&p.items));
        match p.next_cursor {
            Some(c) => cursor = Some(c),
            None => return (seen, p.total),
        }
    }
}

// Ported from task-due.test.ts "overdue / soon / none / any (UTC today by default, `today` overrides)"
#[tokio::test]
async fn due_filter_overdue_soon_none_any() {
    let f = fx().await;
    f.mk("past", json!({"dueDate": "2026-10-12"})).await;
    f.mk("today", json!({"dueDate": "2026-10-13"})).await;
    f.mk("in2", json!({"dueDate": "2026-10-15"})).await;
    f.mk("in3", json!({"dueDate": "2026-10-16"})).await;
    f.mk("none", json!({})).await;
    let done = f.mk("done-past", json!({"dueDate": "2026-10-01"})).await;
    f.sql("UPDATE tasks SET status = 'done' WHERE id = ?", &[&done])
        .await;
    let arch = f
        .mk("archived-past", json!({"dueDate": "2026-10-01"}))
        .await;
    f.sql(
        "UPDATE tasks SET status = 'done', archived_at = 't' WHERE id = ?",
        &[&arch],
    )
    .await;
    let del = f.mk("deleted-past", json!({"dueDate": "2026-10-01"})).await;
    f.sql("UPDATE tasks SET deleted_at = 't' WHERE id = ?", &[&del])
        .await;
    let t = "2026-10-13";
    assert_eq!(
        f.list(json!({"due": "overdue", "today": t})).await,
        s(&["past"])
    );
    assert_eq!(
        sorted(f.list(json!({"due": "soon", "today": t})).await),
        s(&["in2", "today"])
    );
    assert_eq!(f.list(json!({"due": "none"})).await, s(&["none"]));
    assert_eq!(
        sorted(f.list(json!({"due": "any"})).await),
        s(&["done-past", "in2", "in3", "past", "today"])
    );
    // Archived tasks are never overdue, even with includeArchived.
    assert_eq!(
        f.list(json!({"due": "overdue", "includeArchived": true, "today": t}))
            .await,
        s(&["past"])
    );
    assert_eq!(
        sorted(
            f.list(json!({"due": "overdue", "today": "2026-10-16"}))
                .await
        ),
        s(&["in2", "past", "today"])
    );
    assert_eq!(
        f.list(json!({"due": "soon", "today": "2026-10-16"})).await,
        s(&["in3"])
    );
}

// Ported from task-due.test.ts "walks dated tasks ascending, then undated ones, each task exactly once, at every page size"
#[tokio::test]
async fn due_sort_walks_dated_then_undated_at_every_page_size() {
    let f = fx().await;
    for (title, due) in [
        ("n1", None),
        ("d20", Some("2026-10-20")),
        ("d15a", Some("2026-10-15")),
        ("n2", None),
        ("d15b", Some("2026-10-15")),
        ("d01", Some("2026-10-01")),
        ("n3", None),
    ] {
        f.mk(title, due.map_or(json!({}), |d| json!({"dueDate": d})))
            .await;
    }
    let expected = s(&["d01", "d15a", "d15b", "d20", "n1", "n2", "n3"]);
    for limit in [1, 2, 3, 4, 10] {
        let (seen, total) = walk(&f, json!({"sort": "due", "limit": limit})).await;
        assert_eq!((limit, seen), (limit, expected.clone()));
        assert_eq!(total, 7);
    }
    let filtered = f
        .page(json!({"sort": "due", "due": "overdue", "today": "2026-10-16"}))
        .await;
    assert_eq!(titles(&filtered.items), s(&["d01", "d15a", "d15b"]));
}

// Ported from task-due.test.ts "rejects a cursor from another sort"
#[tokio::test]
async fn cursor_from_another_sort_is_rejected() {
    let f = fx().await;
    for t in ["a", "b", "c"] {
        f.mk(t, json!({})).await;
    }
    let board = f.page(json!({"limit": 1})).await;
    let c = board.next_cursor.clone().unwrap();
    let msg = "Invalid cursor: pass the nextCursor of the previous page";
    assert_eq!(
        f.page_err(json!({"sort": "due", "limit": 1, "cursor": c}))
            .await,
        msg
    );
    let due = f.page(json!({"sort": "due", "limit": 1})).await;
    assert_eq!(
        f.page_err(json!({"sort": "priority", "limit": 1, "cursor": due.next_cursor.unwrap()}))
            .await,
        msg
    );
    assert_eq!(
        f.page_err(json!({"limit": 1, "cursor": "not-a-cursor"}))
            .await,
        msg
    );
}

// Ported from services.test.ts "page: cursor is base64url JSON {k,p,c,i}; board order walk; total counts every match"
#[tokio::test]
async fn board_cursor_is_base64url_json_and_walk_is_complete() {
    use base64::Engine;
    let f = fx().await;
    for t in ["a", "b", "c", "d", "e"] {
        f.mk(t, json!({})).await;
    }
    let p = f.page(json!({"limit": 2})).await;
    assert_eq!(p.total, 5);
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(p.next_cursor.unwrap())
        .unwrap();
    let v: Value = serde_json::from_slice(&raw).unwrap();
    let keys: Vec<&String> = v.as_object().unwrap().keys().collect();
    assert_eq!(keys, ["k", "p", "c", "i"]);
    assert_eq!(v["k"], "board");
    let (seen, total) = walk(&f, json!({"limit": 2})).await;
    assert_eq!(seen, s(&["a", "b", "c", "d", "e"]));
    assert_eq!(total, 5);
}

// Ported from services.test.ts "page: priority order, then board order"
#[tokio::test]
async fn priority_sort_orders_by_priority_then_board() {
    let f = fx().await;
    f.mk("c3", json!({"priority": "p3"})).await;
    f.mk("a1", json!({"priority": "p1"})).await;
    f.mk("b1", json!({"priority": "p1"})).await;
    f.mk("z0", json!({"priority": "p0"})).await;
    for limit in [1, 3] {
        let (seen, _) = walk(&f, json!({"sort": "priority", "limit": limit})).await;
        assert_eq!(seen, s(&["z0", "a1", "b1", "c3"]));
    }
    assert_eq!(
        f.list(json!({"priority": ["p1", "p0"]})).await,
        s(&["a1", "b1", "z0"])
    );
}

// Ported from task-fields.test.ts "sort=field:<id>: values ascending (text case-insensitive), tasks without one last"
#[tokio::test]
async fn field_sort_orders_by_value_and_pages() {
    let f = fx().await;
    let pid = f.project.id.clone();
    f.sql(
        "INSERT INTO custom_fields (id, project_id, name, type, options, on_card, in_list, filterable, required, position, created_at, updated_at) \
         VALUES ('f_txt', ?, 'Note', 'text', '[]', FALSE, FALSE, TRUE, FALSE, 0, 't', 't')",
        &[&pid],
    )
    .await;
    f.sql(
        "INSERT INTO custom_fields (id, project_id, name, type, options, on_card, in_list, filterable, required, position, created_at, updated_at) \
         VALUES ('f_num', ?, 'Size', 'number', '[]', FALSE, FALSE, TRUE, FALSE, 1, 't', 't')",
        &[&pid],
    )
    .await;
    f.sql(
        "INSERT INTO custom_fields (id, project_id, name, type, options, on_card, in_list, filterable, required, position, created_at, updated_at) \
         VALUES ('f_multi', ?, 'Tags', 'multi_choice', '[{\"id\":\"o1\",\"name\":\"x\",\"color\":\"red\"}]', FALSE, FALSE, TRUE, FALSE, 2, 't', 't')",
        &[&pid],
    )
    .await;
    let mut ids = Vec::new();
    for t in ["t1", "t2", "t3", "t4", "t5"] {
        ids.push(f.mk(t, json!({})).await);
    }
    for (id, txt, num) in [
        (&ids[0], Some("banana"), Some("2.5")),
        (&ids[1], Some("Apple"), Some("10")),
        (&ids[2], None, Some("2.5")),
        (&ids[3], Some("cherry"), None),
    ] {
        if let Some(txt) = txt {
            f.sql(
                "INSERT INTO task_field_values (task_id, field_id, value_text, updated_at) VALUES (?, 'f_txt', ?, 't')",
                &[id, txt],
            )
            .await;
        }
        if let Some(n) = num {
            f.sql(
                &format!("INSERT INTO task_field_values (task_id, field_id, value_num, updated_at) VALUES (?, 'f_num', {n}, 't')"),
                &[id],
            )
            .await;
        }
    }
    for limit in [1, 2, 10] {
        let (seen, total) = walk(&f, json!({"sort": "field:f_txt", "limit": limit})).await;
        assert_eq!(seen, s(&["t2", "t1", "t4", "t3", "t5"]), "limit {limit}");
        assert_eq!(total, 5);
        let (seen, _) = walk(&f, json!({"sort": "field:f_num", "limit": limit})).await;
        assert_eq!(seen, s(&["t1", "t3", "t2", "t4", "t5"]), "limit {limit}");
    }
    // Errors: unknown, archived, unsortable field; a cursor of another field.
    assert_eq!(
        f.page_err(json!({"sort": "field:nope"})).await,
        "Invalid sort: unknown field nope"
    );
    assert_eq!(
        f.page_err(json!({"sort": "field:f_multi"})).await,
        "Invalid sort: field Tags (multi_choice) cannot be sorted"
    );
    f.sql(
        "UPDATE custom_fields SET archived_at = 't' WHERE id = 'f_num'",
        &[],
    )
    .await;
    assert_eq!(
        f.page_err(json!({"sort": "field:f_num"})).await,
        "Invalid sort: field Size is archived"
    );
    let c = f
        .page(json!({"sort": "field:f_txt", "limit": 1}))
        .await
        .next_cursor
        .unwrap();
    assert_eq!(
        f.page_err(json!({"sort": "field:f_num", "cursor": c.clone()}))
            .await,
        "Invalid sort: field Size is archived"
    );
    f.sql(
        "UPDATE custom_fields SET archived_at = NULL WHERE id = 'f_num'",
        &[],
    )
    .await;
    assert_eq!(
        f.page_err(json!({"sort": "field:f_num", "cursor": c}))
            .await,
        "Invalid cursor: pass the nextCursor of the previous page"
    );
}

// Ported from task-fields.test.ts "fields filter: in / bool / range / none / any, ANDed; wrong expression is invalid"
#[tokio::test]
async fn fields_filter_matches_and_rejects_wrong_expressions() {
    let f = fx().await;
    let pid = f.project.id.clone();
    f.sql(
        "INSERT INTO custom_fields (id, project_id, name, type, options, on_card, in_list, filterable, required, position, created_at, updated_at) \
         VALUES ('f_num', ?, 'Size', 'number', '[]', FALSE, FALSE, TRUE, FALSE, 0, 't', 't')",
        &[&pid],
    )
    .await;
    let a = f.mk("small", json!({})).await;
    let b = f.mk("big", json!({})).await;
    f.mk("unset", json!({})).await;
    for (id, n) in [(&a, "1"), (&b, "9")] {
        f.sql(
            &format!("INSERT INTO task_field_values (task_id, field_id, value_num, updated_at) VALUES (?, 'f_num', {n}, 't')"),
            &[id],
        )
        .await;
    }
    let range = |min: &str, max: &str| json!({"fields": [{"op": "range", "fieldId": "f_num", "min": min, "max": max}]});
    assert_eq!(f.list(range("5", "10")).await, s(&["big"]));
    assert_eq!(
        f.list(json!({"fields": [{"op": "none", "fieldId": "f_num"}]}))
            .await,
        s(&["unset"])
    );
    assert_eq!(
        f.list(json!({"fields": [{"op": "any", "fieldId": "f_num"}]}))
            .await,
        s(&["small", "big"])
    );
    // An unknown field matches nothing.
    assert!(
        f.list(json!({"fields": [{"op": "any", "fieldId": "ghost"}]}))
            .await
            .is_empty()
    );
    let bad: awm_shared::model_b::TaskFilter = serde_json::from_value(
        json!({"fields": [{"op": "bool", "fieldId": "f_num", "bool": true}]}),
    )
    .unwrap();
    let err = f
        .svc
        .list(&f.project.id, &bad, None)
        .await
        .unwrap_err()
        .to_string();
    assert_eq!(
        err,
        "fields filter on Size (number): true is not valid for this type"
    );
}

// Ported from task-parent.test.ts "parent filter: none / id / key; epic filter"
#[tokio::test]
async fn parent_and_epic_filters() {
    let f = fx().await;
    let epic = f.mk("epic", json!({})).await;
    let kid = f.mk("kid", json!({})).await;
    f.mk("loose", json!({})).await;
    f.sql(
        "UPDATE tasks SET parent_id = ? WHERE id = ?",
        &[&epic, &kid],
    )
    .await;
    assert_eq!(f.list(json!({"parent": epic.clone()})).await, s(&["kid"]));
    assert_eq!(
        f.list(json!({"parent": "none"})).await,
        s(&["epic", "loose"])
    );
    assert_eq!(f.list(json!({"epic": true})).await, s(&["epic"]));
    // By task key.
    let key = format!("{}-1", f.project.key.clone().unwrap());
    assert_eq!(f.list(json!({"parent": key})).await, s(&["kid"]));
    // A parent in the trash counts as no parent.
    f.sql("UPDATE tasks SET deleted_at = 't' WHERE id = ?", &[&epic])
        .await;
    assert_eq!(
        f.list(json!({"parent": "none"})).await,
        s(&["kid", "loose"])
    );
}

// Ported from services.test.ts "list filters: status, assignee, milestone, label, search (LIKE-escaped, subtask text)"
#[tokio::test]
async fn status_agent_milestone_label_and_search_filters() {
    let f = fx().await;
    let pid = f.project.id.clone();
    let a = f
        .mk("100% done_ish", json!({"subtasks": ["write docs"]}))
        .await;
    let b = f.mk("beta", json!({})).await;
    let c = f.mk("gamma", json!({})).await;
    f.sql("UPDATE tasks SET status = 'blocked' WHERE id = ?", &[&b])
        .await;
    f.sql(
        "UPDATE tasks SET assigned_agent_id = ? WHERE id = ?",
        &[&f.agent, &c],
    )
    .await;
    f.sql(
        "INSERT INTO milestones (id, project_id, name, created_at, updated_at) VALUES ('m1', ?, 'v1', 't', 't')",
        &[&pid],
    )
    .await;
    f.sql("UPDATE tasks SET milestone_id = 'm1' WHERE id = ?", &[&a])
        .await;
    f.sql(
        "INSERT INTO labels (id, project_id, name, color, created_at, updated_at) VALUES ('l1', ?, 'bug', 'red', 't', 't')",
        &[&pid],
    )
    .await;
    f.sql(
        "INSERT INTO task_labels (task_id, label_id, created_at) VALUES (?, 'l1', 't')",
        &[&b],
    )
    .await;
    assert_eq!(f.list(json!({"status": ["blocked"]})).await, s(&["beta"]));
    assert_eq!(
        f.list(json!({"agent": f.agent.clone()})).await,
        s(&["gamma"])
    );
    assert_eq!(
        f.list(json!({"agent": "none"})).await,
        s(&["100% done_ish", "beta"])
    );
    assert_eq!(
        f.list(json!({"milestone": "m1"})).await,
        s(&["100% done_ish"])
    );
    assert_eq!(f.list(json!({"milestone": "none"})).await.len(), 2);
    assert_eq!(f.list(json!({"label": ["l1"]})).await, s(&["beta"]));
    assert_eq!(f.list(json!({"label": "none"})).await.len(), 2);
    // `%` and `_` are literals; a subtask title matches; terms are ANDed.
    assert_eq!(f.list(json!({"q": "100%"})).await, s(&["100% done_ish"]));
    assert_eq!(f.list(json!({"q": "e_i"})).await, s(&["100% done_ish"]));
    assert!(f.list(json!({"q": "%"})).await.len() == 1);
    assert_eq!(
        f.list(json!({"q": "WRITE docs"})).await,
        s(&["100% done_ish"])
    );
    assert!(f.list(json!({"q": "write beta"})).await.is_empty());
}

// Ported from services.test.ts "page: orphaned / needsInput filters in SQL; total; trash order"
#[tokio::test]
async fn orphaned_needs_input_and_trash_order() {
    let f = fx().await;
    let pid = f.project.id.clone();
    let a = f.mk("stale-work", json!({})).await;
    let b = f.mk("asks", json!({})).await;
    f.mk("plain", json!({})).await;
    f.sql(
        "UPDATE tasks SET status = 'in_progress', assigned_agent_id = ? WHERE id = ?",
        &[&f.agent, &a],
    )
    .await;
    f.sql("UPDATE agents SET stale_at = 't' WHERE id = ?", &[&f.agent])
        .await;
    f.sql(
        "INSERT INTO questions (id, project_id, task_id, question, status, created_at, updated_at) VALUES ('q1', ?, ?, 'why?', 'open', 't', 't')",
        &[&pid, &b],
    )
    .await;
    let o = f.page(json!({"orphaned": true})).await;
    assert_eq!((titles(&o.items), o.total), (s(&["stale-work"]), 1));
    let n = f.page(json!({"needsInput": true})).await;
    assert_eq!((titles(&n.items), n.total), (s(&["asks"]), 1));
    // Trash: newest deleted first, paged by (deletedAt, rowid); the sort is ignored.
    for (id, at) in [(&a, "2026-01-01"), (&b, "2026-01-03")] {
        f.sql("UPDATE tasks SET deleted_at = ? WHERE id = ?", &[at, id])
            .await;
    }
    let (seen, total) = walk(&f, json!({"deleted": true, "limit": 1, "sort": "due"})).await;
    assert_eq!((seen, total), (s(&["asks", "stale-work"]), 2));
    assert_eq!(
        f.list(json!({"deleted": true})).await,
        s(&["asks", "stale-work"])
    );
}

// Ported from services.test.ts "list / page `view=card` and `view=graph` items"
#[tokio::test]
async fn card_and_graph_views() {
    let f = fx().await;
    let a = f.mk("a", json!({"description": "long text"})).await;
    f.mk("b", json!({})).await;
    f.sql(
        "UPDATE tasks SET assigned_agent_id = ? WHERE id = ?",
        &[&f.agent, &a],
    )
    .await;
    let filter = serde_json::from_value(json!({})).unwrap();
    match f
        .svc
        .list(&f.project.id, &filter, Some(TaskListView::Card))
        .await
        .unwrap()
    {
        TaskListItems::Card(v) => {
            assert_eq!(v.len(), 2);
            let j = serde_json::to_value(&v[0]).unwrap();
            assert!(j.get("description").is_none());
            assert_eq!(j["assignedAgent"]["name"], "alice");
            assert!(j["assignedAgent"].get("projectId").is_none());
        }
        other => panic!("{other:?}"),
    }
    let p = f.page(json!({"view": "graph", "limit": 1})).await;
    assert_eq!(p.total, 2);
    assert!(p.next_cursor.is_some());
    match p.items {
        TaskListItems::Graph(v) => {
            assert_eq!((v[0].title.as_str(), v[0].orphaned), ("a", false));
        }
        other => panic!("{other:?}"),
    }
}

// --- gap cases of services.test.ts: list / trash / counts / open refs -------------------------------------------

impl Fx {
    async fn items(&self, filter: Value) -> Vec<Value> {
        let f = serde_json::from_value(filter).unwrap();
        match self.svc.list(&self.project.id, &f, None).await.unwrap() {
            TaskListItems::Full(v) => v.iter().map(|t| serde_json::to_value(t).unwrap()).collect(),
            other => panic!("{other:?}"),
        }
    }

    async fn update(&self, id: &str, input: Value) {
        self.svc
            .update(
                id,
                serde_json::from_value(input).unwrap(),
                &Actor::default(),
            )
            .await
            .unwrap();
    }

    async fn delete(&self, id: &str) {
        self.svc.delete(id, &Actor::default()).await.unwrap();
    }

    async fn detail(&self, id: &str) -> Value {
        let opts = crate::services::tasks::GetTaskOptions::default();
        serde_json::to_value(self.svc.must_get(id, opts).await.unwrap()).unwrap()
    }

    async fn trash_json(&self) -> Vec<Value> {
        let t = self.svc.trash(&self.project.id).await.unwrap();
        t.tasks
            .iter()
            .map(|x| serde_json::to_value(x).unwrap())
            .collect()
    }

    async fn register(&self, name: &str, role: Option<&str>) -> String {
        let mut input = json!({"name": name, "project": "demo"});
        if let Some(r) = role {
            input["role"] = json!(r);
        }
        self.services
            .get::<AgentsService>()
            .register(
                serde_json::from_value(input).unwrap(),
                RegisterOptions::default(),
            )
            .await
            .unwrap()
            .agent
            .id
    }
}

fn by_title(items: &[Value], key: &str) -> Value {
    Value::Object(
        items
            .iter()
            .map(|t| (t["title"].as_str().unwrap().to_string(), t[key].clone()))
            .collect(),
    )
}

// Ported from services.test.ts "task lists filter by the role of the assigned agent"
#[tokio::test]
async fn role_filter_on_list_and_page() {
    let f = fx().await;
    let imp = f.register("impl", Some("implementer")).await;
    let rev = f.register("rev", Some("reviewer")).await;
    let plain = f.register("plain", None).await;
    for (title, agent) in [
        ("by impl", Some(&imp)),
        ("by rev", Some(&rev)),
        ("by plain", Some(&plain)),
        ("unassigned", None),
    ] {
        let id = f.mk(title, json!({})).await;
        if let Some(a) = agent {
            f.sql(
                "UPDATE tasks SET assigned_agent_id = ? WHERE id = ?",
                &[a, &id],
            )
            .await;
        }
    }
    assert_eq!(
        f.list(json!({"role": "implementer"})).await,
        s(&["by impl"])
    );
    assert_eq!(f.list(json!({"role": "reviewer"})).await, s(&["by rev"]));
    assert!(f.list(json!({"role": "planner"})).await.is_empty());
    assert_eq!(f.list(json!({})).await.len(), 4);
    let page = f.page(json!({"role": "reviewer"})).await;
    assert_eq!(titles(&page.items), s(&["by rev"]));
    match page.items {
        TaskListItems::Full(v) => {
            assert_eq!(
                serde_json::to_value(&v[0]).unwrap()["assignedAgent"]["role"],
                "reviewer"
            )
        }
        other => panic!("{other:?}"),
    }
}

// Ported from services.test.ts "list items carry hasNotes instead of the notes text; the detail keeps the notes"
#[tokio::test]
async fn list_items_carry_has_notes_not_the_text() {
    let f = fx().await;
    let noted = f.mk("Noted", json!({})).await;
    f.update(&noted, json!({"notes": "long scratchpad"})).await;
    let blank = f.mk("Blank", json!({})).await;
    f.update(&blank, json!({"notes": "   "})).await;
    f.mk("Bare", json!({})).await;
    let list = f.items(json!({})).await;
    assert!(list.iter().all(|t| t.get("notes").is_none()));
    assert_eq!(
        by_title(&list, "hasNotes"),
        json!({"Noted": true, "Blank": false, "Bare": false})
    );
    match f.page(json!({"limit": 10})).await.items {
        TaskListItems::Full(v) => {
            assert!(
                v.iter()
                    .all(|t| serde_json::to_value(t).unwrap().get("notes").is_none())
            )
        }
        other => panic!("{other:?}"),
    }
    let d = f.detail(&noted).await;
    assert_eq!(
        (d["notes"].as_str(), d["hasNotes"].as_bool()),
        (Some("long scratchpad"), Some(true))
    );
    f.delete(&noted).await;
    let t = &f.trash_json().await[0];
    assert_eq!(
        (t["id"].as_str(), t["hasNotes"].as_bool()),
        (Some(noted.as_str()), Some(true))
    );
    assert!(t.get("notes").is_none());
}

// Ported from services.test.ts "list items carry hasHandoff: true once the task has a handoff summary" and
// "list / tasksInProject / register results carry no summary" (the list part)
#[tokio::test]
async fn list_items_carry_has_handoff_not_the_summary() {
    let f = fx().await;
    let done = f.mk("Done", json!({})).await;
    f.update(
        &done,
        json!({"status": "done", "summary": {"changed": "x", "files": [], "remaining": ""}}),
    )
    .await;
    let open = f.mk("Open", json!({})).await;
    let list = f.items(json!({})).await;
    assert_eq!(
        by_title(&list, "hasHandoff"),
        json!({"Done": true, "Open": false})
    );
    assert!(list.iter().all(|t| t.get("summary").is_none()));
    assert_eq!(f.detail(&done).await["hasHandoff"], true);
    assert_eq!(f.detail(&open).await["hasHandoff"], false);
    f.delete(&done).await;
    assert_eq!(f.trash_json().await[0]["hasHandoff"], true);
}

// Ported from services.test.ts "list results (tasks.list, register claimableTasks) omit files and commits" (list part)
#[tokio::test]
async fn list_items_omit_files_and_commits() {
    let f = fx().await;
    let id = f.mk("t", json!({})).await;
    f.update(&id, json!({"files": ["a.ts"], "commits": ["abc1234"]}))
        .await;
    let list = f.items(json!({})).await;
    assert!(list[0].get("files").is_none() && list[0].get("commits").is_none());
}

// Ported from services.test.ts "list items carry subtaskModels: live subtasks of every status per model, none = no model"
#[tokio::test]
async fn list_items_carry_subtask_models() {
    let f = fx().await;
    let t = f
        .mk(
            "mixed",
            json!({"subtasks": [
                {"title": "f", "model": "fable"}, {"title": "o1", "model": "opus"}, {"title": "o2", "model": "opus"},
                {"title": "s", "model": "sonnet"}, {"title": "h", "model": "haiku"},
                "plain", {"title": "gone", "model": "haiku"}
            ]}),
        )
        .await;
    f.mk("empty", json!({})).await;
    f.sql(
        "UPDATE subtasks SET status = 'done' WHERE title = 'o2'",
        &[],
    )
    .await;
    f.sql(
        "UPDATE subtasks SET status = 'in_progress' WHERE title = 's'",
        &[],
    )
    .await;
    f.sql(
        "UPDATE subtasks SET deleted_at = 't' WHERE title = 'gone'",
        &[],
    )
    .await;
    let mixed = json!({"fable": 1, "opus": 2, "sonnet": 1, "haiku": 1, "none": 1});
    let zeros = json!({"fable": 0, "opus": 0, "sonnet": 0, "haiku": 0, "none": 0});
    let want = json!({"mixed": mixed, "empty": zeros});
    let list = f.items(json!({})).await;
    assert_eq!(by_title(&list, "subtaskModels"), want);
    assert_eq!(f.detail(&t).await["subtaskModels"], mixed);
    match f.page(json!({})).await.items {
        TaskListItems::Full(v) => {
            let j: Vec<Value> = v.iter().map(|t| serde_json::to_value(t).unwrap()).collect();
            assert_eq!(by_title(&j, "subtaskModels"), want);
        }
        other => panic!("{other:?}"),
    }
    let empty = list.iter().find(|t| t["title"] == "empty").unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    f.delete(&empty).await;
    assert_eq!(f.trash_json().await[0]["subtaskModels"], zeros);
}

// Ported from services.test.ts "openQuestions appears in tasks.list, tasks.get, projects.list and register
// claimableTasks" (list and get)
#[tokio::test]
async fn open_questions_on_list_and_detail() {
    let f = fx().await;
    let id = f.mk("t", json!({})).await;
    for (qid, text, status, at) in [
        ("q1", "a", "answered", "2026-01-01"),
        ("q2", "b", "open", "2026-01-02"),
    ] {
        f.sql(
            "INSERT INTO questions (id, project_id, task_id, question, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            &[qid, &f.project.id, &id, text, status, at, at],
        )
        .await;
    }
    assert_eq!(f.items(json!({})).await[0]["openQuestions"], 1);
    let d = f.detail(&id).await;
    assert_eq!(d["openQuestions"], 1);
    let qs: Vec<&str> = d["questions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|q| q["question"].as_str().unwrap())
        .collect();
    assert_eq!(qs, ["b", "a"]);
}

// Ported from services.test.ts "tasks.list filters by status list"
#[tokio::test]
async fn status_list_filter() {
    let f = fx().await;
    f.mk("A", json!({})).await;
    f.mk("B", json!({"status": "blocked"})).await;
    f.mk("C", json!({"status": "done"})).await;
    assert_eq!(
        f.list(json!({"status": ["todo", "blocked"]})).await,
        s(&["A", "B"])
    );
    assert_eq!(f.list(json!({"status": ["done"]})).await, s(&["C"]));
    assert_eq!(f.list(json!({})).await, s(&["A", "B", "C"]));
}

// Ported from services.test.ts "tasks.list q matches title, description, notes case-insensitively"
#[tokio::test]
async fn search_matches_title_description_notes() {
    let f = fx().await;
    f.mk("Fix LOGIN page", json!({})).await;
    f.mk("Other", json!({"description": "about the Login flow"}))
        .await;
    let n = f.mk("Third", json!({})).await;
    f.update(&n, json!({"notes": "touches login.ts"})).await;
    f.mk("Unrelated", json!({})).await;
    assert_eq!(
        f.list(json!({"q": "login"})).await,
        s(&["Fix LOGIN page", "Other", "Third"])
    );
    assert!(f.list(json!({"q": "nothing-like-this"})).await.is_empty());
}

// Ported from services.test.ts "tasks.list q matches subtask title/notes and returns unfiltered subtaskCounts"
#[tokio::test]
async fn search_matches_subtasks_and_keeps_unfiltered_counts() {
    let f = fx().await;
    f.mk(
        "Parent",
        json!({"subtasks": ["write migration", "other step", "third"]}),
    )
    .await;
    f.sql(
        "UPDATE subtasks SET status = 'done', notes = 'see zebra.md' WHERE title = 'other step'",
        &[],
    )
    .await;
    f.mk("Sibling", json!({"subtasks": ["unrelated"]})).await;
    let list = f.items(json!({"q": "MIGRATION"})).await;
    assert_eq!(list[0]["title"], "Parent");
    let c = &list[0]["subtaskCounts"];
    assert_eq!(
        (c["total"].as_i64(), c["todo"].as_i64(), c["done"].as_i64()),
        (Some(3), Some(2), Some(1))
    );
    assert_eq!(f.list(json!({"q": "zebra"})).await, s(&["Parent"]));
}

// Ported from services.test.ts "tasks.list q ANDs multiple terms"
#[tokio::test]
async fn search_terms_are_anded() {
    let f = fx().await;
    f.mk("alpha beta", json!({})).await;
    f.mk("alpha", json!({"subtasks": ["gamma"]})).await;
    f.mk("beta", json!({})).await;
    assert_eq!(f.list(json!({"q": "alpha beta"})).await, s(&["alpha beta"]));
    assert_eq!(
        f.list(json!({"q": "  gamma   ALPHA "})).await,
        s(&["alpha"])
    );
    assert_eq!(
        f.list(json!({"q": "alpha"})).await,
        s(&["alpha beta", "alpha"])
    );
}

// Ported from services.test.ts "tasks.list q treats % _ and backslash literally"
#[tokio::test]
async fn search_treats_like_wildcards_literally() {
    let f = fx().await;
    for t in [
        "100% done",
        "1000 done",
        "snake_case",
        "snakeXcase",
        "C:\\temp",
        "it's \"quoted\"",
    ] {
        f.mk(t, json!({})).await;
    }
    assert_eq!(f.list(json!({"q": "0%"})).await, s(&["100% done"]));
    assert_eq!(f.list(json!({"q": "e_c"})).await, s(&["snake_case"]));
    assert_eq!(f.list(json!({"q": ":\\t"})).await, s(&["C:\\temp"]));
    assert_eq!(
        f.list(json!({"q": "'s \"quoted"})).await,
        s(&["it's \"quoted\""])
    );
    assert_eq!(f.list(json!({"q": "%"})).await, s(&["100% done"]));
}

// Ported from services.test.ts "tasks.list agent filter: agentId and none (unassigned)"
#[tokio::test]
async fn agent_filter_id_none_and_unknown() {
    let f = fx().await;
    let bob = f.register("bob", None).await;
    let mine = f.mk("mine", json!({})).await;
    f.sql(
        "UPDATE tasks SET assigned_agent_id = ? WHERE id = ?",
        &[&f.agent, &mine],
    )
    .await;
    let bobs = f.mk("bobs", json!({})).await;
    f.sql(
        "UPDATE tasks SET assigned_agent_id = ? WHERE id = ?",
        &[&bob, &bobs],
    )
    .await;
    f.mk("free", json!({})).await;
    assert_eq!(
        f.list(json!({"agent": f.agent.clone()})).await,
        s(&["mine"])
    );
    assert_eq!(f.list(json!({"agent": bob})).await, s(&["bobs"]));
    assert_eq!(f.list(json!({"agent": "none"})).await, s(&["free"]));
    assert!(f.list(json!({"agent": "unknown-agent"})).await.is_empty());
}

// Ported from services.test.ts "tasks.list updatedFrom/updatedTo bounds are inclusive"
#[tokio::test]
async fn updated_bounds_are_inclusive() {
    let f = fx().await;
    for (t, at) in [
        ("jan1", "2026-01-01T10:00:00.000Z"),
        ("jan2", "2026-01-02T10:00:00.000Z"),
        ("jan3", "2026-01-03T10:00:00.000Z"),
    ] {
        let id = f.mk(t, json!({})).await;
        f.sql("UPDATE tasks SET updated_at = ? WHERE id = ?", &[at, &id])
            .await;
    }
    let d2 = "2026-01-02T10:00:00.000Z";
    assert_eq!(
        f.list(json!({"updatedFrom": d2})).await,
        s(&["jan2", "jan3"])
    );
    assert_eq!(f.list(json!({"updatedTo": d2})).await, s(&["jan1", "jan2"]));
    assert_eq!(
        f.list(json!({"updatedFrom": d2, "updatedTo": d2})).await,
        s(&["jan2"])
    );
    assert!(
        f.list(json!({"updatedFrom": "2026-01-04T00:00:00.000Z"}))
            .await
            .is_empty()
    );
}

// Ported from services.test.ts "tasks.list combines filters; order stays position,createdAt"
#[tokio::test]
async fn filters_combine_in_board_order() {
    let f = fx().await;
    for (t, mine, status) in [
        ("api one", true, "todo"),
        ("api two", false, "todo"),
        ("api three", true, "blocked"),
        ("web four", true, "todo"),
        ("api five", true, "todo"),
    ] {
        let id = f.mk(t, json!({"status": status})).await;
        if mine {
            f.sql(
                "UPDATE tasks SET assigned_agent_id = ? WHERE id = ?",
                &[&f.agent, &id],
            )
            .await;
        }
    }
    assert_eq!(
        f.list(json!({"q": "api", "agent": f.agent.clone(), "status": ["todo", "blocked"]}))
            .await,
        s(&["api one", "api three", "api five"])
    );
}

// Ported from services.test.ts "tasks.list throws NotFoundError for unknown project"
#[tokio::test]
async fn list_of_an_unknown_project_is_not_found() {
    let f = fx().await;
    for filter in [json!({}), json!({"q": "x"})] {
        let filter = serde_json::from_value(filter).unwrap();
        let e = f.svc.list("nope", &filter, None).await.unwrap_err();
        assert!(e.to_string().contains("not found"), "{e}");
    }
}

// Ported from services.test.ts "list excludes archived by default; includeArchived returns them"
#[tokio::test]
async fn archived_hidden_unless_include_archived() {
    let f = fx().await;
    f.mk("Open", json!({})).await;
    let done = f.mk("Done", json!({"status": "done"})).await;
    f.update(&done, json!({"archived": true})).await;
    assert_eq!(f.list(json!({})).await, s(&["Open"]));
    assert!(f.list(json!({"status": ["done"]})).await.is_empty());
    assert_eq!(
        f.list(json!({"includeArchived": true})).await,
        s(&["Open", "Done"])
    );
    let d = f
        .items(json!({"includeArchived": true, "status": ["done"]}))
        .await;
    assert!(!d[0]["archivedAt"].is_null());
}

// Ported from services.test.ts "tasks carry a milestone by name or id; list filters by milestone / none; counts follow
// status" (the list filter part)
#[tokio::test]
async fn milestone_filter_combines_with_status() {
    let f = fx().await;
    for (id, n) in [("m1", "v1.0"), ("m2", "v2.0")] {
        f.sql(
            "INSERT INTO milestones (id, project_id, name, created_at, updated_at) VALUES (?, ?, ?, 't', 't')",
            &[id, &f.project.id, n],
        )
        .await;
    }
    f.mk("A", json!({"milestoneId": "m1"})).await;
    f.mk("B", json!({"milestoneId": "m1", "status": "done"}))
        .await;
    f.mk("C", json!({})).await;
    assert_eq!(f.list(json!({"milestone": "m1"})).await, s(&["A", "B"]));
    assert!(f.list(json!({"milestone": "m2"})).await.is_empty());
    assert_eq!(f.list(json!({"milestone": "none"})).await, s(&["C"]));
    assert_eq!(
        f.list(json!({"milestone": "m1", "status": ["done"]})).await,
        s(&["B"])
    );
}

// Ported from services.test.ts "tasks.list filters by sprint: none (backlog), active, an id; active without an active
// sprint matches nothing"
#[tokio::test]
async fn sprint_filter() {
    let f = fx().await;
    for (id, name, state) in [("sp1", "S1", "active"), ("sp2", "S2", "planned")] {
        f.sql(
            "INSERT INTO sprints (id, project_id, name, start_date, end_date, state, created_at, updated_at) VALUES (?, ?, ?, '2026-10-01', '2026-10-14', ?, 't', 't')",
            &[id, &f.project.id, name, state],
        )
        .await;
    }
    f.mk("backlog", json!({})).await;
    f.mk("now", json!({"sprintId": "sp1"})).await;
    f.mk("next", json!({"sprintId": "sp2"})).await;
    assert_eq!(
        sorted(f.list(json!({"sprint": "none"})).await),
        s(&["backlog"])
    );
    assert_eq!(f.list(json!({"sprint": "active"})).await, s(&["now"]));
    assert_eq!(f.list(json!({"sprint": "sp2"})).await, s(&["next"]));
    assert_eq!(
        sorted(f.list(json!({})).await),
        s(&["backlog", "next", "now"])
    );
    f.sql(
        "UPDATE sprints SET state = 'completed' WHERE id = 'sp1'",
        &[],
    )
    .await;
    assert!(f.list(json!({"sprint": "active"})).await.is_empty());
    assert_eq!(
        titles(&f.page(json!({"sprint": "none"})).await.items),
        s(&["backlog"])
    );
}

// Ported from services.test.ts "list filter priority combines with status and milestone"
#[tokio::test]
async fn priority_filter_combines() {
    let f = fx().await;
    f.sql(
        "INSERT INTO milestones (id, project_id, name, created_at, updated_at) VALUES ('m1', ?, 'v1', 't', 't')",
        &[&f.project.id],
    )
    .await;
    f.mk("A", json!({"priority": "p0"})).await;
    f.mk(
        "B",
        json!({"priority": "p0", "status": "done", "milestoneId": "m1"}),
    )
    .await;
    f.mk("C", json!({"priority": "p1", "milestoneId": "m1"}))
        .await;
    f.mk("D", json!({})).await;
    assert_eq!(f.list(json!({"priority": ["p0"]})).await, s(&["A", "B"]));
    assert_eq!(
        f.list(json!({"priority": ["p0", "p1"]})).await,
        s(&["A", "B", "C"])
    );
    assert_eq!(
        f.list(json!({"priority": ["p0"], "status": ["todo"]}))
            .await,
        s(&["A"])
    );
    assert_eq!(
        f.list(json!({"priority": ["p0", "p1"], "milestone": "m1"}))
            .await,
        s(&["B", "C"])
    );
    assert!(f.list(json!({"priority": ["p3"]})).await.is_empty());
}

// Ported from services.test.ts "tasks.delete sets deletedAt and hides the task from list, get, register openTasks,
// overview and project counts" (list, get, counts and open refs)
#[tokio::test]
async fn deleted_task_is_hidden_from_list_get_counts_and_open_refs() {
    let f = fx().await;
    let t = f.mk("Doomed", json!({"subtasks": ["a", "b"]})).await;
    f.mk("Other", json!({})).await;
    f.delete(&t).await;
    assert_eq!(f.list(json!({})).await, s(&["Other"]));
    assert!(f.list(json!({"q": "Doomed"})).await.is_empty());
    assert_eq!(f.svc.counts(&f.project.id).await.unwrap().by_status.todo, 1);
    let refs = f.svc.list_open_refs(10).await.unwrap();
    assert_eq!(
        refs.iter().map(|r| r.title.as_str()).collect::<Vec<_>>(),
        ["Other"]
    );
    let opts = crate::services::tasks::GetTaskOptions::default();
    assert!(f.svc.get(&t, opts).await.unwrap().is_none());
    let opts = crate::services::tasks::GetTaskOptions {
        include_deleted: true,
        ..Default::default()
    };
    let d = serde_json::to_value(f.svc.get(&t, opts).await.unwrap().unwrap()).unwrap();
    assert!(d["deletedAt"].is_string());
}

// Ported from services.test.ts "tasks.list({deleted:true}) and trash() list deleted tasks and deleted subtasks of live
// tasks, newest first"
#[tokio::test]
async fn trash_lists_deleted_tasks_and_subtasks_newest_first() {
    let f = fx().await;
    let t = f.mk("Doomed", json!({"subtasks": ["a", "b"]})).await;
    f.mk("Other", json!({"subtasks": ["x"]})).await;
    let third = f.mk("Third", json!({"status": "done"})).await;
    f.update(&third, json!({"archived": true})).await;
    f.delete(&t).await;
    f.delete(&third).await;
    f.sql(
        "UPDATE subtasks SET deleted_at = 't' WHERE title = 'x'",
        &[],
    )
    .await;
    f.sql(
        "UPDATE tasks SET deleted_at = '2026-01-01T00:00:00.000Z' WHERE id = ?",
        &[&t],
    )
    .await;
    assert_eq!(
        f.list(json!({"deleted": true})).await,
        s(&["Third", "Doomed"])
    );
    assert_eq!(
        f.list(json!({"deleted": true, "status": ["done"]})).await,
        s(&["Third"])
    );
    let rows: Vec<(String, i64)> = f
        .trash_json()
        .await
        .iter()
        .map(|j| {
            (
                j["title"].as_str().unwrap().to_string(),
                j["subtaskCounts"]["total"].as_i64().unwrap(),
            )
        })
        .collect();
    assert_eq!(rows, [("Third".to_string(), 0), ("Doomed".to_string(), 2)]);
    let trash = f.svc.trash(&f.project.id).await.unwrap();
    assert_eq!(trash.subtasks.len(), 1);
    let sj = serde_json::to_value(&trash.subtasks[0]).unwrap();
    assert_eq!(
        (sj["title"].as_str(), sj["taskTitle"].as_str()),
        (Some("x"), Some("Other"))
    );
    assert!(f.svc.trash("nope").await.is_err());
}

// Ported from http/app.test.ts "GET /api/projects/:id/counts matches trash, archivedCount and live tasks per status"
// (the service part: TasksService::counts)
#[tokio::test]
async fn counts_match_trash_archived_and_live_status() {
    let f = fx().await;
    let a = f.mk("A", json!({})).await;
    let other = f.mk("Other", json!({"subtasks": ["x"]})).await;
    let c = f.svc.counts(&f.project.id).await.unwrap();
    assert_eq!(
        (
            c.by_status.todo,
            c.archived,
            c.trash.tasks,
            c.trash.subtasks
        ),
        (2, 0, 0, 0)
    );
    f.update(&other, json!({"status": "done"})).await;
    f.update(&other, json!({"archived": true})).await;
    f.sql(
        "UPDATE subtasks SET deleted_at = 't' WHERE title = 'x'",
        &[],
    )
    .await;
    f.delete(&a).await;
    let c = f.svc.counts(&f.project.id).await.unwrap();
    assert_eq!(
        (
            c.by_status.todo,
            c.by_status.done,
            c.archived,
            c.trash.tasks,
            c.trash.subtasks
        ),
        (0, 0, 1, 1, 1)
    );
    assert!(f.svc.counts("nope").await.is_err());
}

// Ported from review-gate.test.ts "an in_review task is not orphaned when its agent goes stale" (the
// `index().counts` assertion: counts follow status, orphaned and archived)
#[tokio::test]
async fn index_counts_follow_status_orphaned_and_archived() {
    let f = fx().await;
    let a = f.mk("a", json!({})).await;
    f.mk("b", json!({"status": "done"})).await;
    f.sql(
        "UPDATE tasks SET status = 'in_review', assigned_agent_id = ? WHERE id = ?",
        &[&f.agent, &a],
    )
    .await;
    f.sql("UPDATE agents SET stale_at = 't' WHERE id = ?", &[&f.agent])
        .await;
    let i = f.svc.index(&f.project.id, false).await.unwrap();
    let c = serde_json::to_value(&i.counts).unwrap();
    let n = |k: &str| c[k].as_i64();
    assert_eq!(
        (n("in_review"), n("in_progress"), n("orphaned"), n("all")),
        (Some(1), Some(0), Some(0), Some(2))
    );
    let b = i.tasks.iter().find(|t| t.title == "b").unwrap().id.clone();
    f.update(&b, json!({"archived": true})).await;
    let i = f.svc.index(&f.project.id, false).await.unwrap();
    assert_eq!(serde_json::to_value(&i.counts).unwrap()["all"], 1);
    let i = f.svc.index(&f.project.id, true).await.unwrap();
    let c = serde_json::to_value(&i.counts).unwrap();
    assert_eq!(
        (c["all"].as_i64(), c["archived"].as_i64()),
        (Some(2), Some(1))
    );
}

// Ported from services.test.ts "tasks.listOpenRefs returns only open tasks with project names, newest first" and
// "respects the limit"
#[tokio::test]
async fn open_refs_are_open_tasks_newest_first_and_limited() {
    let f = fx().await;
    let a = f.mk("a", json!({})).await;
    let b = f.mk("b", json!({"status": "blocked"})).await;
    f.mk("done", json!({"status": "done"})).await;
    let c = f.mk("c", json!({"status": "in_progress"})).await;
    for (id, at) in [
        (&a, "2026-01-01T00:04:00.000Z"),
        (&b, "2026-01-01T00:01:00.000Z"),
        (&c, "2026-01-01T00:03:00.000Z"),
    ] {
        f.sql("UPDATE tasks SET updated_at = ? WHERE id = ?", &[at, id])
            .await;
    }
    let refs = f.svc.list_open_refs(100).await.unwrap();
    let got: Vec<(&str, &str)> = refs
        .iter()
        .map(|r| (r.title.as_str(), r.project_name.as_str()))
        .collect();
    assert_eq!(got, [("a", "demo"), ("c", "demo"), ("b", "demo")]);
    assert_eq!(f.svc.list_open_refs(2).await.unwrap().len(), 2);
    assert!(f.svc.list_open_refs(0).await.unwrap().is_empty());
}
