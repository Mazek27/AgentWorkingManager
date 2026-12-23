use super::*;
use awm_shared::model_d::ServerEventType as T;

fn ev(t: T, p: &str) -> ServerEvent {
    ServerEvent::new(t, p)
}

fn filter(ids: Option<&[&str]>, hints: bool) -> Filter {
    Filter {
        projects: ids.map(|i| i.iter().map(|s| s.to_string()).collect()),
        hints,
    }
}

fn user(id: &str, role: UserRole) -> RequestUser {
    RequestUser {
        id: id.into(),
        name: id.into(),
        role,
        project_scope: None,
    }
}

#[test]
fn rpc_path_stays_under_api() {
    assert_eq!(
        rpc_path("/api/projects?x=1").as_deref(),
        Some("/api/projects?x=1")
    );
    assert_eq!(rpc_path("/api/a/../b").as_deref(), Some("/api/b"));
    assert_eq!(rpc_path("/api/?").as_deref(), Some("/api/"));
    for bad in [
        "/health",
        "/api/../health",
        "/api/x#y",
        "/api/x\\y",
        "api/x",
        "/api",
    ] {
        assert_eq!(rpc_path(bad), None, "{bad}");
    }
}

#[test]
fn denied_paths() {
    for p in [
        "/api/ws",
        "/api/ws/x",
        "/api/push/vapid-key",
        "/api/projects/p1/export/tasks",
        "/api/projects/p1/export/tasks?format=json",
    ] {
        assert!(rpc_denied(p), "{p}");
    }
    for p in [
        "/api/wsx",
        "/api/ws?x=1",
        "/api/projects/p1/export",
        "/api/projects/p1/export/tasksx",
        "/api/projects//export/tasks",
    ] {
        assert!(!rpc_denied(p), "{p}");
    }
}

#[test]
fn project_filter_and_hints() {
    let f = filter(Some(&["a"]), false);
    assert!(passes(&f, &ev(T::TaskChanged, "a"), None));
    assert!(!passes(&f, &ev(T::TaskChanged, "b"), None));
    assert!(passes(&f, &ev(T::ProjectChanged, "b"), None));
    assert!(passes(&f, &ev(T::AgentChanged, "b"), None));
    let none: HashSet<String> = HashSet::new();
    assert!(passes(&f, &ev(T::ProjectDeleted, "b"), Some(&none)));
    assert!(!passes(
        &filter(None, false),
        &ev(T::TaskChanged, "a"),
        Some(&none)
    ));
    let hinted = filter(Some(&[]), true);
    let mut e = ev(T::ActivityAdded, "z");
    assert!(!passes(&hinted, &e, None));
    e.activity = Some(serde_json::from_value(json!({"id": "x", "type": "task.created"})).unwrap());
    assert!(passes(&hinted, &e, None));
}

#[test]
fn per_user_events() {
    let f = filter(None, false);
    let mut n = ev(T::NotificationChanged, "p");
    n.user_id = Some("u1".into());
    assert!(passes_client(
        Some(&user("u1", UserRole::Member)),
        &f,
        &n,
        None
    ));
    assert!(!passes_client(
        Some(&user("u2", UserRole::Member)),
        &f,
        &n,
        None
    ));
    assert!(!passes_client(None, &f, &n, None));
    let d = ev(T::DeviceChanged, "p");
    assert!(passes_client(None, &f, &d, None));
    assert!(passes_client(
        Some(&user("a", UserRole::Admin)),
        &f,
        &d,
        None
    ));
    assert!(!passes_client(
        Some(&user("m", UserRole::Member)),
        &f,
        &d,
        None
    ));
    let tips = ev(T::TipsChanged, BOARD_EVENT_PROJECT_ID);
    assert!(passes_client(None, &f, &tips, None));
    assert!(!passes_client(None, &f, &tips, Some(&HashSet::new())));
}
