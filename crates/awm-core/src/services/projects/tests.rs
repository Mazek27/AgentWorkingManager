//! Ported from `services.test.ts` (projects, project identity by repoUrl, project notes, definition of done),
//! `task-keys.test.ts`, `gates.test.ts` (service part), `agent-cleanup.test.ts`, `access.test.ts` (creator owner) and
//! `http/pr-status.test.ts` (prMergeAction). The register-level cases call `resolve_project`, which `agents.register`
//! wraps.

use super::*;
use crate::events::EventBus;
use crate::services::request_user::{RequestUser, run_as_user};
use awm_db::Db;
use std::sync::Mutex;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<ProjectsService>,
    activity: Arc<ActivityService>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    db.migrate().await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let services = Services::new(ctx.clone()).start();
    Fx {
        svc: services.get::<ProjectsService>(),
        activity: services.get::<ActivityService>(),
        ctx,
        events,
    }
}

fn cp(name: &str) -> CreateProjectInput {
    serde_json::from_value(json!({ "name": name })).unwrap()
}

fn cpx(v: Value) -> CreateProjectInput {
    serde_json::from_value(v).unwrap()
}

fn up(v: Value) -> UpdateProjectInput {
    serde_json::from_value(v).unwrap()
}

fn ident(name: &str, root: Option<&str>, repo: Option<&str>) -> ProjectIdentityInput {
    ProjectIdentityInput {
        name: name.into(),
        root_path: root.map(Into::into),
        repo_url: repo.map(Into::into),
    }
}

const SSH: &str = "git@github.com:Mazek27/AgentWorkingManager.git";
const HTTPS: &str = "https://github.com/Mazek27/AgentWorkingManager";

impl Fx {
    async fn create(&self, name: &str) -> Project {
        self.svc.create(cp(name), &Actor::default()).await.unwrap()
    }

    async fn createx(&self, v: Value) -> Project {
        self.svc.create(cpx(v), &Actor::default()).await.unwrap()
    }

    async fn update(&self, id: &str, v: Value) -> Result<Project, AwmError> {
        self.svc
            .update(id, up(v), &Actor::default(), UpdateOpts::default())
            .await
    }

    async fn sql(&self, q: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(q))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    /// Activity rows of `ty` of the project, newest first, as `(payload)` objects.
    async fn rows(&self, pid: &str, ty: &str) -> Vec<Value> {
        self.activity
            .list_for_project(pid, 100, None)
            .await
            .unwrap()
            .into_iter()
            .filter(|a| serde_json::to_value(a.activity_type).unwrap() == json!(ty))
            .map(|a| serde_json::to_value(a.payload).unwrap())
            .collect()
    }

    async fn types(&self, pid: &str) -> Vec<Value> {
        self.activity
            .list_for_project(pid, 100, None)
            .await
            .unwrap()
            .into_iter()
            .map(|a| serde_json::to_value(a.activity_type).unwrap())
            .collect()
    }

    fn clear(&self) {
        self.events.lock().unwrap().clear();
    }

    fn has_changed(&self, pid: &str) -> bool {
        self.events
            .lock()
            .unwrap()
            .contains(&ServerEvent::new(ServerEventType::ProjectChanged, pid))
    }

    fn no_events(&self) -> bool {
        self.events.lock().unwrap().is_empty()
    }

    async fn get(&self, id: &str) -> Project {
        self.svc.get(id).await.unwrap().unwrap()
    }

    async fn resolve(&self, name: &str, root: Option<&str>, repo: Option<&str>) -> Project {
        self.svc
            .resolve_project(ident(name, root, repo))
            .await
            .unwrap()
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

async fn mk_user(f: &Fx, id: &str, role: &str) {
    f.sql(&format!(
        "INSERT INTO users (id, name, token_hash, role, created_at) VALUES ('{id}', '{id}', 'h-{id}', '{role}', 't')"
    ))
    .await;
}

// Ported from services.test.ts "creates, rejects duplicate names (case-insensitive) and records activity"
#[tokio::test]
async fn creates_rejects_duplicate_names_and_records_activity() {
    let f = fx().await;
    let p = f
        .createx(json!({"name": "Demo", "rootPath": "/src/demo"}))
        .await;
    assert_eq!(
        (p.name.as_str(), p.root_path.as_deref()),
        ("Demo", Some("/src/demo"))
    );
    assert_eq!(p.description, None);
    let dup = f.svc.create(cp("demo"), &Actor::default()).await;
    assert!(matches!(dup, Err(AwmError::Conflict(m)) if m == "Project name already exists: demo"));
    assert_eq!(f.types(&p.id).await, vec![json!("project.created")]);
    assert!(f.has_changed(&p.id));
    // the stored defaults of a new project
    assert_eq!(p.agent_cleanup, DEFAULT_AGENT_CLEANUP);
    assert_eq!(p.gates, default_project_gates());
    assert_eq!(p.auto_resume, DEFAULT_AUTO_RESUME);
}

// Ported from services.test.ts "list() includes taskCounts per status"
#[tokio::test]
async fn list_includes_task_counts_per_status() {
    let f = fx().await;
    let p = f.create("demo").await;
    f.create("empty").await;
    for (id, status) in [("t1", "todo"), ("t2", "done"), ("t3", "done")] {
        f.sql(&format!(
            "INSERT INTO tasks (id, project_id, title, status, created_at, updated_at) VALUES ('{id}', '{}', 'x', '{status}', 't', 't')",
            p.id
        ))
        .await;
    }
    f.sql(&format!(
        "INSERT INTO tasks (id, project_id, title, created_at, updated_at, archived_at) VALUES ('t4', '{}', 'x', 't', 't', 't')",
        p.id
    ))
    .await;
    let list = f.svc.list().await.unwrap();
    let demo = list.iter().find(|x| x.project.id == p.id).unwrap();
    assert_eq!(
        (
            demo.task_counts.total,
            demo.task_counts.todo,
            demo.task_counts.done
        ),
        (3, 1, 2)
    );
    assert_eq!(demo.archived_count, 1);
    assert_eq!(
        list.iter()
            .find(|x| x.project.name == "empty")
            .unwrap()
            .task_counts
            .total,
        0
    );
    assert_eq!(list[0].project.name, "demo");
}

// Ported from services.test.ts "getOrCreateByName returns the existing project"
#[tokio::test]
async fn get_or_create_by_name_returns_the_existing_project() {
    let f = fx().await;
    let a = f
        .svc
        .get_or_create_by_name("demo", Some("/x"))
        .await
        .unwrap();
    let b = f.svc.get_or_create_by_name("demo", None).await.unwrap();
    assert_eq!(a.id, b.id);
    assert_eq!(f.svc.list().await.unwrap().len(), 1);
}

// Ported from services.test.ts "update throws NotFoundError for unknown id"
#[tokio::test]
async fn update_throws_not_found_for_an_unknown_id() {
    let f = fx().await;
    let r = f.update("nope", json!({"name": "x"})).await;
    assert_eq!(r, Err(AwmError::NotFound("Project not found: nope".into())));
}

// Ported from services.test.ts "register repairs a broken stored rootPath with an absolute one and keeps a valid one"
#[tokio::test]
async fn register_repairs_a_broken_stored_root_path_and_keeps_a_valid_one() {
    let f = fx().await;
    let p = f
        .createx(json!({"name": "demo", "rootPath": "C:UsersmerepoX"}))
        .await;
    f.clear();
    let r = f.resolve("demo", Some("C:\\Users\\me\\repo"), None).await;
    assert_eq!(r.root_path.as_deref(), Some("C:\\Users\\me\\repo"));
    assert_eq!(
        f.rows(&p.id, "project.updated").await,
        vec![json!({"changed": ["rootPath"]})]
    );
    assert!(f.has_changed(&p.id));
    // A valid stored rootPath is never overwritten, not even by another absolute one.
    f.resolve("demo", Some("D:\\elsewhere"), None).await;
    assert_eq!(
        f.get(&p.id).await.root_path.as_deref(),
        Some("C:\\Users\\me\\repo")
    );
    // A relative stored rootPath is repaired by a POSIX absolute one; a broken incoming one changes nothing.
    let q = f
        .createx(json!({"name": "posix", "rootPath": "home/me/repo"}))
        .await;
    f.resolve("posix", Some("C:Usersme"), None).await;
    assert_eq!(
        f.get(&q.id).await.root_path.as_deref(),
        Some("home/me/repo")
    );
    f.resolve("posix", Some("/home/me/repo"), None).await;
    assert_eq!(
        f.get(&q.id).await.root_path.as_deref(),
        Some("/home/me/repo")
    );
}

// Ported from services.test.ts "register adds a checkout outside every known root to rootPaths (other OS sharing the DB)"
#[tokio::test]
async fn register_adds_a_checkout_outside_every_known_root_to_root_paths() {
    let f = fx().await;
    let p = f
        .createx(json!({"name": "dual", "rootPath": "C:\\Users\\me\\repo"}))
        .await;
    assert!(p.root_paths.is_empty());
    let r = f.resolve("dual", Some("/home/me/repo"), None).await;
    assert_eq!(r.root_path.as_deref(), Some("C:\\Users\\me\\repo"));
    assert_eq!(r.root_paths, vec!["/home/me/repo"]);
    assert_eq!(
        f.rows(&p.id, "project.updated").await,
        vec![json!({"changed": ["rootPaths"]})]
    );
    // A known root (any spelling), a path inside one (a worktree) or a broken path adds nothing.
    for root in [
        "c:/users/me/repo/",
        "/home/me/repo/",
        "/home/me/repo/.claude/worktrees/x",
        "C:Usersme",
    ] {
        f.resolve("dual", Some(root), None).await;
    }
    assert_eq!(f.get(&p.id).await.root_paths, vec!["/home/me/repo"]);
}

// Ported from services.test.ts "a different folder name with the same origin resolves to the same project and appends the new rootPath"
#[tokio::test]
async fn a_different_folder_name_with_the_same_origin_resolves_to_the_same_project() {
    let f = fx().await;
    let p = f
        .createx(json!({"name": "AgentWorkingManager", "rootPath": "/home/me/AgentWorkingManager", "repoUrl": HTTPS}))
        .await;
    f.clear();
    let r = f
        .resolve("awm-copy", Some("/srv/awm-copy"), Some(SSH))
        .await;
    assert_eq!(r.id, p.id);
    assert_eq!(
        (r.name.as_str(), r.repo_url.as_deref(), r.root_paths.clone()),
        (
            "AgentWorkingManager",
            Some(HTTPS),
            vec!["/srv/awm-copy".to_string()]
        )
    );
    assert_eq!(f.svc.list().await.unwrap().len(), 1);
    assert_eq!(
        f.rows(&p.id, "project.updated").await[0],
        json!({"changed": ["rootPaths"]})
    );
    assert!(f.has_changed(&p.id));
}

// Ported from services.test.ts "ssh, ssh:// and https forms of one remote match, case-insensitively, and win over a name match"
#[tokio::test]
async fn ssh_and_https_forms_of_one_remote_match_and_win_over_a_name_match() {
    let f = fx().await;
    let p = f
        .createx(json!({"name": "repo", "repoUrl": "http://GitHub.com/me/Repo.git/"}))
        .await;
    let other = f.create("by-name").await;
    for url in [
        "git@github.com:me/repo.git",
        "ssh://git@github.com:22/me/REPO",
        "https://www.github.com/me/repo/",
    ] {
        assert_eq!(f.resolve("by-name", None, Some(url)).await.id, p.id);
    }
    assert_eq!(f.get(&other.id).await.repo_url, None);
}

// Ported from services.test.ts "without repoUrl, or with an unparseable one, resolves by name as before"
#[tokio::test]
async fn without_repo_url_or_with_an_unparseable_one_resolves_by_name() {
    let f = fx().await;
    let p = f
        .createx(json!({"name": "plain", "rootPath": "/a", "repoUrl": HTTPS}))
        .await;
    assert_eq!(f.resolve("plain", Some("/a"), None).await.id, p.id);
    let q = f.create("local").await;
    for url in ["", "/srv/repo.git", "file:///srv/repo", "not a url"] {
        assert_eq!(f.resolve("local", None, Some(url)).await.id, q.id);
    }
    assert_eq!(f.get(&q.id).await.repo_url, None);
    assert!(f.rows(&q.id, "project.updated").await.is_empty());
    // A new project from an unparseable remote gets no repoUrl.
    assert_eq!(
        f.resolve("fresh", None, Some("C:\\repo")).await.repo_url,
        None
    );
}

// Ported from services.test.ts "a name match without repoUrl gets the canonical one stored, in one update with the rootPaths change"
#[tokio::test]
async fn a_name_match_without_repo_url_gets_the_canonical_one_in_one_update() {
    let f = fx().await;
    let p = f
        .createx(json!({"name": "named", "rootPath": "/home/me/named"}))
        .await;
    f.clear();
    let r = f.resolve("named", Some("D:\\named"), Some(SSH)).await;
    assert_eq!(r.id, p.id);
    assert_eq!(r.repo_url.as_deref(), Some(HTTPS));
    assert_eq!(r.root_paths, vec!["D:\\named"]);
    assert_eq!(
        f.rows(&p.id, "project.updated").await,
        vec![json!({"changed": ["rootPaths", "repoUrl"]})]
    );
    assert!(f.has_changed(&p.id));
    // Now found by repository from any folder name.
    assert_eq!(f.resolve("elsewhere", None, Some(HTTPS)).await.id, p.id);
}

// Ported from services.test.ts "a name match with a different repoUrl keeps it and still resolves by name"
#[tokio::test]
async fn a_name_match_with_a_different_repo_url_keeps_it() {
    let f = fx().await;
    let p = f
        .createx(json!({"name": "mine", "repoUrl": "https://gitlab.com/me/mine"}))
        .await;
    assert_eq!(f.resolve("mine", None, Some(SSH)).await.id, p.id);
    assert_eq!(
        f.get(&p.id).await.repo_url.as_deref(),
        Some("https://gitlab.com/me/mine")
    );
    assert!(f.rows(&p.id, "project.updated").await.is_empty());
}

// Ported from services.test.ts "no match creates the project with the canonical repoUrl and rootPath"
#[tokio::test]
async fn no_match_creates_the_project_with_the_canonical_repo_url_and_root_path() {
    let f = fx().await;
    let r = f.resolve("newproj", Some("/x/newproj"), Some(SSH)).await;
    assert_eq!(r.name, "newproj");
    assert_eq!(r.root_path.as_deref(), Some("/x/newproj"));
    assert_eq!(r.repo_url.as_deref(), Some(HTTPS));
    assert_eq!(f.svc.list().await.unwrap().len(), 1);
}

// Ported from services.test.ts "create and update reject a repository already linked to another project (409); own value and null pass"
#[tokio::test]
async fn create_and_update_reject_a_repository_linked_to_another_project() {
    let f = fx().await;
    let a = f.createx(json!({"name": "a", "repoUrl": HTTPS})).await;
    let dup = f
        .svc
        .create(
            cpx(json!({"name": "b", "repoUrl": "https://github.com/mazek27/agentworkingmanager.git"})),
            &Actor::default(),
        )
        .await;
    assert_eq!(
        dup,
        Err(AwmError::Conflict(
            "Repository already linked to project \"a\": https://github.com/mazek27/agentworkingmanager".into()
        ))
    );
    let b = f.create("b").await;
    assert!(matches!(
        f.update(&b.id, json!({"repoUrl": format!("{HTTPS}/")}))
            .await,
        Err(AwmError::Conflict(_))
    ));
    assert_eq!(f.get(&b.id).await.repo_url, None);
    let own = "https://github.com/MAZEK27/AgentWorkingManager";
    assert_eq!(
        f.update(&a.id, json!({"repoUrl": own}))
            .await
            .unwrap()
            .repo_url
            .as_deref(),
        Some(own)
    );
    assert_eq!(
        f.update(&a.id, json!({"repoUrl": null}))
            .await
            .unwrap()
            .repo_url,
        None
    );
    assert_eq!(
        f.update(&b.id, json!({"repoUrl": HTTPS}))
            .await
            .unwrap()
            .repo_url
            .as_deref(),
        Some(HTTPS)
    );
}

// Ported from services.test.ts "a hidden project matched by repoUrl answers Forbidden like a name match"
#[tokio::test]
async fn a_hidden_project_matched_by_repo_url_answers_forbidden() {
    let f = fx().await;
    let p = f.createx(json!({"name": "a", "repoUrl": HTTPS})).await;
    f.sql(&format!(
        "UPDATE projects SET visibility = 'restricted' WHERE id = '{}'",
        p.id
    ))
    .await;
    mk_user(&f, "outsider", "member").await;
    let r = run_as_user(
        Some(user("outsider", UserRole::Member)),
        f.svc.resolve_project(ident("other", None, Some(SSH))),
    )
    .await;
    assert!(
        matches!(r, Err(AwmError::Forbidden(m)) if m.starts_with("No access to project \"a\""))
    );
    // a member sees it
    f.sql(&format!(
        "INSERT INTO project_members (project_id, user_id, role, created_at, updated_at) VALUES ('{}', 'outsider', 'member', 't', 't')",
        p.id
    ))
    .await;
    let r = run_as_user(
        Some(user("outsider", UserRole::Member)),
        f.svc.resolve_project(ident("other", None, Some(SSH))),
    )
    .await;
    assert_eq!(r.unwrap().id, p.id);
}

// Ported from services.test.ts "update replaces rootPaths, dropping blanks, duplicates and the primary rootPath"
#[tokio::test]
async fn update_replaces_root_paths_dropping_blanks_duplicates_and_the_primary() {
    let f = fx().await;
    let p = f.createx(json!({"name": "roots", "rootPath": "/a"})).await;
    let u = f
        .update(
            &p.id,
            json!({"rootPaths": [" D:\\x ", "", "/a/", "d:/x", "/b"]}),
        )
        .await
        .unwrap();
    assert_eq!(u.root_paths, vec!["D:\\x", "/b"]);
    // Promoting one of the other roots to primary removes it from the list.
    let u = f.update(&p.id, json!({"rootPath": "/b"})).await.unwrap();
    assert_eq!(
        (u.root_path.as_deref(), u.root_paths),
        (Some("/b"), vec!["D:\\x".to_string()])
    );
    assert!(
        f.update(&p.id, json!({"rootPaths": []}))
            .await
            .unwrap()
            .root_paths
            .is_empty()
    );
}

// Ported from task-keys.test.ts "derives a unique project key; an explicit key must be free (any case); a rename is recorded"
#[tokio::test]
async fn derives_a_unique_project_key_and_a_key_change_is_recorded() {
    let f = fx().await;
    let awm = f.create("AgentWorkingManager").await;
    assert_eq!(awm.key.as_deref(), Some("AWM"));
    assert_eq!(
        f.create("Agent Web Monitor").await.key.as_deref(),
        Some("AWM2")
    );
    assert_eq!(
        f.createx(json!({"name": "other", "key": "ORB"}))
            .await
            .key
            .as_deref(),
        Some("ORB")
    );
    assert!(matches!(
        f.svc
            .create(
                cpx(json!({"name": "third", "key": "orb"})),
                &Actor::default()
            )
            .await,
        Err(AwmError::Conflict(_))
    ));
    assert_eq!(
        f.update(&awm.id, json!({"key": "ORB"})).await,
        Err(AwmError::Conflict("Project key already exists: ORB".into()))
    );
    f.clear();
    assert_eq!(
        f.update(&awm.id, json!({"key": "AWM"}))
            .await
            .unwrap()
            .key
            .as_deref(),
        Some("AWM")
    ); // no-op
    assert!(f.no_events());
    assert_eq!(
        f.update(&awm.id, json!({"key": "BRD"}))
            .await
            .unwrap()
            .key
            .as_deref(),
        Some("BRD")
    );
    assert_eq!(
        f.rows(&awm.id, "project.updated").await,
        vec![json!({"changed": ["key"]})]
    );
    let listed = f.svc.list().await.unwrap();
    assert_eq!(
        listed
            .iter()
            .find(|p| p.project.id == awm.id)
            .unwrap()
            .project
            .key
            .as_deref(),
        Some("BRD")
    );
    assert_eq!(
        f.resolve("brand new", None, None).await.key.as_deref(),
        Some("BN")
    );
    // getByKey is case-insensitive
    assert_eq!(f.svc.get_by_key("brd").await.unwrap().unwrap().id, awm.id);
}

// Ported from services.test.ts "register_agent seeds the default DoD once into an existing project with an empty one"
#[tokio::test]
async fn resolve_seeds_the_default_dod_once_into_a_project_with_an_empty_one() {
    let f = fx().await;
    let p = f.create("old").await;
    f.update(&p.id, json!({"definitionOfDone": []}))
        .await
        .unwrap();
    // simulate a project from before the default: no activity about the DoD
    f.sql(&format!(
        "DELETE FROM activity WHERE project_id = '{}'",
        p.id
    ))
    .await;
    assert_eq!(
        f.resolve("old", None, None).await.definition_of_done.len(),
        3
    );
    assert_eq!(
        f.rows(&p.id, "project.dod_seeded").await,
        vec![json!({"items": 3})]
    );
    f.resolve("old", None, None).await;
    assert_eq!(f.rows(&p.id, "project.dod_seeded").await.len(), 1);
}

// Ported from services.test.ts "a DoD cleared by a human is not seeded again on register"
#[tokio::test]
async fn a_dod_cleared_by_a_human_is_not_seeded_again() {
    let f = fx().await;
    let p = f.create("cleared").await;
    f.update(&p.id, json!({"definitionOfDone": []}))
        .await
        .unwrap();
    assert!(
        f.resolve("cleared", None, None)
            .await
            .definition_of_done
            .is_empty()
    );
    assert!(f.get(&p.id).await.definition_of_done.is_empty());
}

// Ported from services.test.ts "projects.update sets definitionOfDone, keeps ids for unchanged texts and records project.updated"
#[tokio::test]
async fn update_sets_the_dod_and_keeps_ids_for_unchanged_texts() {
    let f = fx().await;
    let p = f.create("demo").await;
    let texts: Vec<_> = p
        .definition_of_done
        .iter()
        .map(|i| i.text.as_str())
        .collect();
    assert_eq!(texts, DEFAULT_DEFINITION_OF_DONE.map(|(text, _)| text));
    let phases: Vec<_> = p.definition_of_done.iter().map(|i| i.phase).collect();
    let after = Some(DodPhase::AfterMerge);
    assert_eq!(phases, [after, after, None]); // before-merge is the absent default
    f.clear();
    let a = f
        .update(
            &p.id,
            json!({"definitionOfDone": ["Tests pass", " Docs updated "]}),
        )
        .await
        .unwrap();
    assert_eq!(
        a.definition_of_done
            .iter()
            .map(|i| i.text.as_str())
            .collect::<Vec<_>>(),
        ["Tests pass", "Docs updated"]
    );
    assert_ne!(a.definition_of_done[0].id, a.definition_of_done[1].id);
    assert!(f.has_changed(&p.id));
    let (tests, docs) = (
        a.definition_of_done[0].clone(),
        a.definition_of_done[1].clone(),
    );
    let b = f
        .update(
            &p.id,
            json!({"definitionOfDone": ["Docs updated", "Lint clean", "Tests pass"]}),
        )
        .await
        .unwrap();
    assert_eq!(b.definition_of_done[0], docs);
    assert_eq!(b.definition_of_done[2], tests);
    assert!(![&tests.id, &docs.id].contains(&&b.definition_of_done[1].id));
    assert_eq!(
        f.svc.must_get(&p.id).await.unwrap().definition_of_done,
        b.definition_of_done
    );
    assert!(
        f.update(&p.id, json!({"definitionOfDone": []}))
            .await
            .unwrap()
            .definition_of_done
            .is_empty()
    );
    assert_eq!(
        f.rows(&p.id, "project.updated").await,
        vec![json!({"changed": ["definitionOfDone"]}); 3]
    );
}

// Ported from services.test.ts "projects.update with an identical list is a no-op (no activity, no event)"
#[tokio::test]
async fn update_with_an_identical_dod_is_a_no_op() {
    let f = fx().await;
    let p = f.create("demo").await;
    let p = f
        .update(
            &p.id,
            json!({"definitionOfDone": ["Tests pass", "Docs updated", "Typecheck"]}),
        )
        .await
        .unwrap();
    f.clear();
    let before = f.types(&p.id).await.len();
    let same = f
        .update(
            &p.id,
            json!({"definitionOfDone": ["Tests pass", "Docs updated", "Typecheck"]}),
        )
        .await
        .unwrap();
    assert_eq!(same, p);
    assert_eq!(f.types(&p.id).await.len(), before);
    assert!(f.no_events());
}

#[tokio::test]
async fn dod_phase_is_set_by_an_object_and_kept_by_a_plain_text() {
    let f = fx().await;
    let p = f.create("demo").await;
    let set = async |items: Value| {
        let dod = f
            .update(&p.id, json!({"definitionOfDone": items}))
            .await
            .unwrap()
            .definition_of_done;
        dod.into_iter().map(|i| i.phase).collect::<Vec<_>>()
    };
    let after = Some(DodPhase::AfterMerge);
    assert_eq!(
        set(json!(["Tests pass", {"text": "Deployed", "phase": "after-merge"}])).await,
        [None, after]
    );
    assert_eq!(
        set(json!(["Deployed", "Tests pass", "New"])).await,
        [after, None, None]
    );
    f.clear();
    set(json!(["Deployed", {"text": "Tests pass", "phase": "before-merge"}, "New"])).await;
    assert!(f.no_events()); // before-merge equals no phase
    assert_eq!(
        set(json!([{"text": "Deployed", "phase": "before-merge"}])).await,
        [None]
    );
}

// Ported from gates.test.ts "merges a patch (arrays replace), records project.updated [gates]; the same values are a no-op"
#[tokio::test]
async fn gates_patch_merges_arrays_replace_and_the_same_values_are_a_no_op() {
    let f = fx().await;
    let p = f.create("demo").await;
    let next = f
        .update(
            &p.id,
            json!({"gates": {"enabled": true, "maxLines": 600, "protectedPaths": ["deploy/**"]}}),
        )
        .await
        .unwrap();
    let mut want = default_project_gates();
    want.enabled = true;
    want.max_lines = Some(600);
    want.protected_paths = vec!["deploy/**".into()];
    assert_eq!(next.gates, want);
    assert_eq!(f.get(&p.id).await.gates, want);
    assert_eq!(
        f.rows(&p.id, "project.updated").await,
        vec![json!({"changed": ["gates"]})]
    );
    let again = f
        .update(
            &p.id,
            json!({"gates": {"maxLines": 600, "protectedPaths": ["deploy/**"]}}),
        )
        .await
        .unwrap();
    assert_eq!(again.updated_at, next.updated_at);
    assert_eq!(f.rows(&p.id, "project.updated").await.len(), 1);
    let replaced = f
        .update(
            &p.id,
            json!({"gates": {"ignorePaths": ["dist/**"], "mode": "block"}}),
        )
        .await
        .unwrap();
    assert_eq!(replaced.gates.ignore_paths, vec!["dist/**"]);
    assert_eq!(
        (replaced.gates.max_lines, replaced.gates.enabled),
        (Some(600), true)
    );
}

// Ported from gates.test.ts "gate commands: anyone may leave them alone; agents and non-admin users may not change them"
#[tokio::test]
async fn gate_commands_only_a_human_admin_or_the_local_owner_may_change() {
    let f = fx().await;
    let pid = f.create("demo").await.id;
    let agent = Actor::agent("a1");
    let call = |gates: Value, actor: Actor, opts: UpdateOpts| {
        let (f, pid) = (&f, pid.clone());
        async move {
            f.svc
                .update(&pid, up(json!({ "gates": gates })), &actor, opts)
                .await
        }
    };
    let d = UpdateOpts::default();
    // Agents may change the other gate fields.
    assert!(
        call(json!({"enabled": true}), agent.clone(), d)
            .await
            .unwrap()
            .gates
            .enabled
    );
    let forbidden = AwmError::Forbidden(GATE_COMMANDS_FORBIDDEN.into());
    assert_eq!(
        call(json!({"buildCommand": "pnpm build"}), agent.clone(), d).await,
        Err(forbidden.clone())
    );
    let mcp = Actor {
        via_mcp: true,
        ..Actor::default()
    };
    assert_eq!(
        call(json!({"testCommand": "pnpm test"}), mcp, d).await,
        Err(forbidden.clone())
    );
    // A UI request that names an (unknown) agent counts as an agent.
    let named = UpdateOpts {
        agent_request: true,
        local: None,
    };
    assert_eq!(
        call(json!({"testCommand": "x"}), Actor::default(), named).await,
        Err(forbidden.clone())
    );
    // A non-admin user may not; an admin may.
    let member = user("m", UserRole::Member);
    let r = run_as_user(
        Some(member.clone()),
        call(json!({"buildCommand": "make"}), Actor::default(), d),
    )
    .await;
    assert_eq!(r, Err(forbidden.clone()));
    let set = run_as_user(
        Some(user("root", UserRole::Admin)),
        call(
            json!({"buildCommand": "pnpm build", "testCommand": "pnpm test"}),
            Actor::default(),
            d,
        ),
    )
    .await
    .unwrap();
    assert_eq!(set.gates.build_command.as_deref(), Some("pnpm build"));
    // Unchanged command values pass for anyone; the local owner (no request user) may change them.
    let r = call(
        json!({"buildCommand": "pnpm build", "maxFiles": 20}),
        agent,
        d,
    )
    .await
    .unwrap();
    assert_eq!(r.gates.max_files, Some(20));
    let r = run_as_user(
        Some(member),
        call(json!({"mode": "block"}), Actor::default(), d),
    )
    .await
    .unwrap();
    assert_eq!(r.gates.mode, awm_shared::model_a::GateMode::Block);
    assert_eq!(
        call(json!({"testCommand": null}), Actor::default(), d)
            .await
            .unwrap()
            .gates
            .test_command,
        None
    );
    // An anonymous request from a non-local peer is refused.
    let remote = UpdateOpts {
        agent_request: false,
        local: Some(false),
    };
    assert_eq!(
        call(json!({"testCommand": "z"}), Actor::default(), remote).await,
        Err(forbidden)
    );
}

// Ported from agent-cleanup.test.ts "defaults to on / 10 min / on task done; a partial update merges and records project.updated once"
#[tokio::test]
async fn agent_cleanup_defaults_and_a_partial_update_merges() {
    let f = fx().await;
    let p = f.create("demo").await;
    assert_eq!(
        p.agent_cleanup,
        AgentCleanup {
            enabled: true,
            idle_minutes: 10,
            on_task_done: true
        }
    );
    let u = f
        .update(
            &p.id,
            json!({"agentCleanup": {"enabled": true, "idleMinutes": 45}}),
        )
        .await
        .unwrap();
    assert_eq!(
        u.agent_cleanup,
        AgentCleanup {
            enabled: true,
            idle_minutes: 45,
            on_task_done: true
        }
    );
    assert_eq!(f.get(&p.id).await.agent_cleanup, u.agent_cleanup);
    assert_eq!(
        f.rows(&p.id, "project.updated").await[0],
        json!({"changed": ["agentCleanup"]})
    );
    // Same values: no-op (no activity).
    let before = f.types(&p.id).await;
    f.update(&p.id, json!({"agentCleanup": {"idleMinutes": 45}}))
        .await
        .unwrap();
    assert_eq!(f.types(&p.id).await, before);
}

// Ported from auto-resume.test.ts (projects.update with autoResume): a partial update merges the stored value
#[tokio::test]
async fn auto_resume_partial_update_merges() {
    let f = fx().await;
    let p = f.create("demo").await;
    assert_eq!(p.auto_resume, DEFAULT_AUTO_RESUME);
    let u = f
        .update(
            &p.id,
            json!({"autoResume": {"enabled": true, "delayMin": 5}}),
        )
        .await
        .unwrap();
    assert_eq!(
        u.auto_resume,
        AutoResumeSettings {
            enabled: true,
            delay_min: 5,
            max_attempts: 2
        }
    );
    assert_eq!(
        f.rows(&p.id, "project.updated").await[0],
        json!({"changed": ["autoResume"]})
    );
}

// Ported from http/pr-status.test.ts "prMergeAction in_review needs the review gate (409), accepted with it"
#[tokio::test]
async fn pr_merge_action_in_review_needs_the_review_gate() {
    let f = fx().await;
    let p = f.create("demo").await;
    assert_eq!(
        f.update(&p.id, json!({"prMergeAction": "in_review"})).await,
        Err(AwmError::Conflict(PR_MERGE_IN_REVIEW_OFF_MESSAGE.into()))
    );
    let on = f
        .update(
            &p.id,
            json!({"reviewRequired": true, "prMergeAction": "in_review"}),
        )
        .await
        .unwrap();
    assert_eq!(
        (on.review_required, on.pr_merge_action),
        (true, PrMergeAction::InReview)
    );
    assert_eq!(
        f.rows(&p.id, "project.updated").await[0],
        json!({"changed": ["reviewRequired", "prMergeAction"]})
    );
}

// Ported from access.test.ts "the named creator becomes owner; anonymous creation adds no member"
#[tokio::test]
async fn the_named_creator_becomes_owner_and_anonymous_creation_adds_no_member() {
    let f = fx().await;
    mk_user(&f, "olga", "member").await;
    mk_user(&f, "wiktor", "viewer").await;
    let p = run_as_user(
        Some(user("olga", UserRole::Member)),
        f.svc.create(cp("mine"), &Actor::default()),
    )
    .await
    .unwrap();
    let members = |pid: String| {
        let f = &f;
        async move {
            let rows: Vec<(String, String)> =
                awm_db::query_as("SELECT user_id, role FROM project_members WHERE project_id = ?")
                    .bind(pid)
                    .fetch_all(f.ctx.db.pool())
                    .await
                    .unwrap();
            rows
        }
    };
    assert_eq!(
        members(p.id.clone()).await,
        vec![("olga".to_string(), "owner".to_string())]
    );
    assert_eq!(
        f.rows(&p.id, "project.member_added").await,
        vec![json!({"userId": "olga", "userName": "olga", "role": "owner"})]
    );
    let anon = f.create("anon").await;
    assert!(members(anon.id.clone()).await.is_empty());
    assert_eq!(
        serde_json::to_value(anon.visibility).unwrap(),
        json!("open")
    );
    // A viewer creator is only a member; an unknown user id (no row) adds nothing.
    let v = run_as_user(
        Some(user("wiktor", UserRole::Viewer)),
        f.svc.create(cp("viewer-made"), &Actor::default()),
    )
    .await
    .unwrap();
    assert_eq!(members(v.id).await[0].1, "member");
    let g = run_as_user(
        Some(user("ghost", UserRole::Member)),
        f.svc.create(cp("ghost"), &Actor::default()),
    )
    .await
    .unwrap();
    assert!(members(g.id).await.is_empty());
}

// --- project notes

fn notes_in(text: &str, mode: Option<&str>, base: Option<i64>) -> SetProjectNotesInput {
    let mut v = json!({ "text": text });
    if let Some(m) = mode {
        v["mode"] = json!(m);
    }
    if let Some(b) = base {
        v["baseVersion"] = json!(b);
    }
    serde_json::from_value(v).unwrap()
}

impl Fx {
    async fn notes(
        &self,
        pid: &str,
        text: &str,
        mode: Option<&str>,
        base: Option<i64>,
    ) -> Result<ProjectNotes, AwmError> {
        self.svc
            .set_notes(pid, notes_in(text, mode, base), &Actor::default())
            .await
    }
}

// Ported from services.test.ts "getNotes returns version 0 and null notes for a project without notes; NotFoundError for unknown id"
#[tokio::test]
async fn get_notes_returns_version_0_and_null_notes_for_a_project_without_notes() {
    let f = fx().await;
    let p = f.create("demo").await;
    assert_eq!(
        f.svc.get_notes(&p.id).await.unwrap(),
        ProjectNotes {
            project_id: p.id.clone(),
            notes: None,
            version: 0,
            updated_at: None,
            updated_by_name: None
        }
    );
    assert!(matches!(
        f.svc.get_notes("nope").await,
        Err(AwmError::NotFound(_))
    ));
    assert!(matches!(
        f.notes("nope", "x", None, None).await,
        Err(AwmError::NotFound(_))
    ));
}

// Ported from services.test.ts "setNotes replace stores trimmed text, bumps version, records project.notes_updated and emits project.changed after commit"
#[tokio::test]
async fn set_notes_replace_stores_text_bumps_version_and_records_activity() {
    let f = fx().await;
    let p = f.create("demo").await;
    f.clear();
    let n = f.notes(&p.id, "  Use pnpm.\n\n", None, None).await.unwrap();
    assert_eq!(
        (n.notes.as_deref(), n.version, n.updated_by_name.clone()),
        (Some("  Use pnpm."), 1, None)
    );
    assert!(n.updated_at.is_some());
    assert_eq!(f.svc.get_notes(&p.id).await.unwrap(), n);
    let rows = f.rows(&p.id, "project.notes_updated").await;
    assert_eq!(
        rows,
        vec![json!({"mode": "replace", "version": 1, "length": 11, "prevLength": 0})]
    );
    assert!(f.has_changed(&p.id));
    assert!(
        f.events
            .lock()
            .unwrap()
            .contains(&ServerEvent::new(ServerEventType::ActivityAdded, &p.id))
    );
    let n2 = f
        .notes(&p.id, "Second", Some("replace"), None)
        .await
        .unwrap();
    assert_eq!((n2.notes.as_deref(), n2.version), (Some("Second"), 2));
}

// Ported from services.test.ts "a rejected write emits nothing"
#[tokio::test]
async fn a_rejected_notes_write_emits_nothing() {
    let f = fx().await;
    let p = f.create("demo").await;
    f.notes(&p.id, "a", None, None).await.unwrap();
    f.clear();
    assert!(matches!(
        f.notes(&p.id, "b", None, Some(0)).await,
        Err(AwmError::Conflict(_))
    ));
    assert!(f.no_events());
}

// Ported from services.test.ts "append adds a paragraph separated by a blank line; first append has no leading separator"
#[tokio::test]
async fn append_adds_a_paragraph_separated_by_a_blank_line() {
    let f = fx().await;
    let p = f.create("demo").await;
    assert_eq!(
        f.notes(&p.id, "  First rule. ", Some("append"), None)
            .await
            .unwrap()
            .notes
            .as_deref(),
        Some("First rule.")
    );
    let n = f
        .notes(&p.id, "Second rule.\n", Some("append"), None)
        .await
        .unwrap();
    assert_eq!(
        (n.notes.as_deref(), n.version),
        (Some("First rule.\n\nSecond rule."), 2)
    );
    assert_eq!(
        f.rows(&p.id, "project.notes_updated").await[0],
        json!({"mode": "append", "version": 2, "length": 25, "prevLength": 11, "excerpt": "Second rule."})
    );
    f.notes(&p.id, &"x".repeat(300), Some("append"), None)
        .await
        .unwrap();
    assert_eq!(
        f.rows(&p.id, "project.notes_updated").await[0]["excerpt"],
        json!("x".repeat(120))
    );
}

// Ported from services.test.ts "identical replace and empty append are no-ops (no activity, no event, same version)"
#[tokio::test]
async fn identical_replace_and_empty_append_are_no_ops() {
    let f = fx().await;
    let p = f.create("demo").await;
    f.notes(&p.id, "Rule.", None, None).await.unwrap();
    f.clear();
    assert_eq!(
        f.notes(&p.id, "Rule.  ", None, None).await.unwrap().version,
        1
    );
    assert_eq!(
        f.notes(&p.id, "  \n ", Some("append"), None)
            .await
            .unwrap()
            .version,
        1
    );
    assert!(f.no_events());
    assert_eq!(f.rows(&p.id, "project.notes_updated").await.len(), 1);
    // Clearing notes that are already empty is a no-op too.
    let q = f.create("other").await;
    f.clear();
    assert_eq!(f.notes(&q.id, "", None, None).await.unwrap().version, 0);
    assert!(f.no_events());
}

// Ported from services.test.ts "stale baseVersion throws ConflictError and writes nothing; a matching one writes"
#[tokio::test]
async fn a_stale_base_version_conflicts_and_a_matching_one_writes() {
    let f = fx().await;
    let p = f.create("demo").await;
    f.notes(&p.id, "v1", None, None).await.unwrap();
    let r = f.notes(&p.id, "v2", None, Some(0)).await;
    assert!(matches!(r, Err(AwmError::Conflict(m)) if m.contains("now v1")));
    assert!(matches!(
        f.notes(&p.id, "more", Some("append"), Some(5)).await,
        Err(AwmError::Conflict(_))
    ));
    let n = f.svc.get_notes(&p.id).await.unwrap();
    assert_eq!((n.notes.as_deref(), n.version), (Some("v1"), 1));
    let n = f.notes(&p.id, "v2", None, Some(1)).await.unwrap();
    assert_eq!((n.notes.as_deref(), n.version), (Some("v2"), 2));
}

// Ported from services.test.ts "append beyond PROJECT_NOTES_MAX throws ConflictError"
#[tokio::test]
async fn append_beyond_the_notes_max_conflicts() {
    let f = fx().await;
    let p = f.create("demo").await;
    f.notes(&p.id, &"a".repeat(PROJECT_NOTES_MAX - 5), None, None)
        .await
        .unwrap();
    let r = f.notes(&p.id, "bbbb", Some("append"), None).await;
    assert!(
        matches!(r, Err(AwmError::Conflict(m)) if m.contains("max 10000") && m.contains("replace"))
    );
    assert_eq!(f.svc.get_notes(&p.id).await.unwrap().version, 1);
    let n = f.notes(&p.id, "bbb", Some("append"), None).await.unwrap();
    assert_eq!(n.notes.unwrap().len(), PROJECT_NOTES_MAX);
}

// Ported from services.test.ts "clearing keeps the row and increments version; getNotes returns notes null"
#[tokio::test]
async fn clearing_keeps_the_row_and_increments_the_version() {
    let f = fx().await;
    let p = f.create("demo").await;
    f.notes(&p.id, "Rule.", None, None).await.unwrap();
    let n = f.notes(&p.id, "   ", None, None).await.unwrap();
    assert_eq!((n.notes, n.version), (None, 2));
    let got = f.svc.get_notes(&p.id).await.unwrap();
    assert_eq!((got.notes, got.version), (None, 2));
    assert_eq!(
        f.rows(&p.id, "project.notes_updated").await[0],
        json!({"mode": "replace", "version": 2, "length": 0, "prevLength": 5})
    );
    let n = f.notes(&p.id, "Again", Some("append"), None).await.unwrap();
    assert_eq!((n.notes.as_deref(), n.version), (Some("Again"), 3));
}

// Ported from services.test.ts "records updatedByName from the actor and null for UI writes"
#[tokio::test]
async fn records_updated_by_name_from_the_actor_and_null_for_ui_writes() {
    let f = fx().await;
    let p = f.create("demo").await;
    f.sql(&format!(
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a1', 'alice', '{}', 't', 't')",
        p.id
    ))
    .await;
    let n = f
        .svc
        .set_notes(
            &p.id,
            notes_in("By alice", Some("append"), None),
            &Actor::agent("a1"),
        )
        .await
        .unwrap();
    assert_eq!(n.updated_by_name.as_deref(), Some("alice"));
    let a = f.activity.list_for_project(&p.id, 50, None).await.unwrap();
    let row = a
        .iter()
        .find(|a| serde_json::to_value(a.activity_type).unwrap() == json!("project.notes_updated"))
        .unwrap();
    assert_eq!(
        (row.agent_id.as_deref(), row.agent_name.as_deref()),
        (Some("a1"), Some("alice"))
    );
    assert_eq!(
        f.notes(&p.id, "By UI", None, None)
            .await
            .unwrap()
            .updated_by_name,
        None
    );
    assert_eq!(f.svc.get_notes(&p.id).await.unwrap().updated_by_name, None);
}

#[tokio::test]
async fn owner_away_is_replaced_cleared_and_human_only() {
    let f = fx().await;
    let p = f.create("demo").await;
    assert_eq!(p.owner_away, None);
    let call = |v: Value, actor: Actor, agent_request: bool| {
        let (svc, id) = (f.svc.clone(), p.id.clone());
        async move {
            let input = serde_json::from_value(json!({ "ownerAway": v })).unwrap();
            let opts = UpdateOpts {
                agent_request,
                local: None,
            };
            svc.update(&id, input, &actor, opts).await
        }
    };
    let until = json!({"until": "2030-01-01T10:00:00.000Z"});
    let set = call(until.clone(), Actor::default(), false).await.unwrap();
    assert_eq!(serde_json::to_value(&set.owner_away).unwrap(), until);
    assert!(owner_away_active(&set, "2030-01-01T09:59:59.999Z"));
    assert!(!owner_away_active(&set, "2030-01-01T10:00:00.000Z"));
    let forever = call(json!({"until": null}), Actor::default(), false)
        .await
        .unwrap();
    assert!(owner_away_active(&forever, "2999-01-01T00:00:00.000Z"));
    let forbidden = Err(AwmError::Forbidden(OWNER_AWAY_FORBIDDEN.into()));
    assert_eq!(
        call(json!(null), Actor::agent("nope"), false).await,
        forbidden
    );
    assert_eq!(call(json!(null), Actor::default(), true).await, forbidden);
    let back = call(json!(null), Actor::default(), false).await.unwrap();
    assert!(!owner_away_active(&back, "2020-01-01T00:00:00.000Z"));
    // Absent on the wire while the owner is present.
    assert_eq!(serde_json::to_value(&back).unwrap().get("ownerAway"), None);
}

// --- delete

impl Fx {
    async fn strings(&self, q: &str) -> Vec<String> {
        awm_db::query_scalar(awm_db::sqlx::AssertSqlSafe(q))
            .fetch_all(self.ctx.db.pool())
            .await
            .unwrap()
    }

    /// Every table with a `project_id` column, except the event outbox (its rows expire after minutes).
    async fn project_tables(&self) -> Vec<String> {
        self.strings(if crate::on_pg() {
            "SELECT table_name::text FROM information_schema.columns WHERE table_schema = 'public' \
             AND column_name = 'project_id' AND table_name <> 'server_events' ORDER BY table_name"
        } else {
            "SELECT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) c \
             WHERE m.type = 'table' AND c.name = 'project_id' AND m.name <> 'server_events' ORDER BY m.name"
        })
        .await
    }

    /// The full content of every row of project `pid`, as `(table, rows)`.
    async fn dump(&self, pid: &str) -> Vec<(String, Vec<String>)> {
        let mut out = Vec::new();
        for t in self.project_tables().await {
            if crate::on_pg() {
                let sql =
                    format!("SELECT x::text FROM {t} x WHERE project_id = '{pid}' ORDER BY 1");
                let rows = self.strings(&sql).await;
                out.push((t, rows));
                continue;
            }
            let cols = self
                .strings(&format!(
                    "SELECT 'quote(\"' || name || '\")' FROM pragma_table_info('{t}')"
                ))
                .await
                .join(" || '|' || ");
            let rows = self
                .strings(&format!(
                    "SELECT {cols} FROM {t} WHERE project_id = '{pid}' ORDER BY 1"
                ))
                .await;
            out.push((t, rows));
        }
        out
    }

    /// One made-up row of project `pid` in every table that has a `project_id` (no matter its foreign keys and
    /// checks), so a table added later is covered too. `skip`: tables left out.
    async fn seed_all(&self, pid: &str, skip: &[&str]) {
        self.sql("PRAGMA foreign_keys = OFF").await;
        self.sql("PRAGMA ignore_check_constraints = ON").await;
        for t in self.project_tables().await {
            if skip.contains(&t.as_str()) {
                continue;
            }
            let cols = self
                .strings(&format!(
                    "SELECT name FROM pragma_table_info('{t}') WHERE name = 'project_id' \
                     OR ((\"notnull\" = 1 OR pk > 0) AND dflt_value IS NULL AND type <> 'INTEGER')"
                ))
                .await;
            let vals: Vec<String> = cols
                .iter()
                .map(|c| match c.as_str() {
                    "project_id" => format!("'{pid}'"),
                    _ => format!("'{t}-{c}-{pid}'"),
                })
                .collect();
            let ints = self
                .strings(&format!(
                    "SELECT name FROM pragma_table_info('{t}') \
                     WHERE \"notnull\" = 1 AND dflt_value IS NULL AND type = 'INTEGER'"
                ))
                .await;
            let cols = [cols, ints.clone()].concat().join(", ");
            let vals = [vals, ints.iter().map(|_| "77".into()).collect()]
                .concat()
                .join(", ");
            self.sql(&format!(
                "INSERT OR REPLACE INTO {t} ({cols}) VALUES ({vals})"
            ))
            .await;
        }
        self.sql(&format!(
            "UPDATE project_notes SET text = '' WHERE project_id = '{pid}'"
        ))
        .await;
        self.sql("PRAGMA ignore_check_constraints = OFF").await;
        self.sql("PRAGMA foreign_keys = ON").await;
    }

    async fn task(&self, pid: &str, id: &str, archived: bool, deleted: bool) {
        let ts = |on: bool| if on { "'t'" } else { "NULL" };
        self.sql(&format!(
            "INSERT INTO tasks (id, project_id, title, created_at, updated_at, archived_at, deleted_at) \
             VALUES ('{id}', '{pid}', 'T', 't', 't', {}, {})",
            ts(archived),
            ts(deleted)
        ))
        .await;
    }

    async fn delete(&self, pid: &str) -> Result<(), AwmError> {
        self.svc.delete(pid, &Actor::default()).await
    }

    /// The deletion is refused with `left` and neither a row nor an event comes out of it.
    async fn refused(&self, p: &Project, left: &str) {
        let before = self.dump(&p.id).await;
        self.clear();
        assert_eq!(
            self.delete(&p.id).await,
            Err(AwmError::Conflict(format!(
                "Project \"{}\" is not empty, it still has: {left}",
                p.name
            )))
        );
        assert_eq!(self.dump(&p.id).await, before);
        assert_eq!(self.get(&p.id).await, *p);
        assert!(self.no_events());
    }
}

const DECISION: &str = "INSERT INTO decisions (id, project_id, number, title, decision, status, created_at, updated_at)";

#[tokio::test]
async fn delete_refuses_a_project_with_tasks_notes_or_decisions() {
    let f = fx().await;
    let live = f.create("live").await;
    f.task(&live.id, "t1", false, false).await;
    f.task(&live.id, "t2", false, true).await;
    f.refused(&live, "tasks (1, 0 of them archived)").await;

    let archived = f.create("archived").await;
    f.task(&archived.id, "t3", true, false).await;
    f.refused(&archived, "tasks (1, 1 of them archived)").await;

    let notes = f.create("notes").await;
    f.notes(&notes.id, "VPS: 10.0.0.1", None, None)
        .await
        .unwrap();
    f.refused(&notes, "project notes").await;

    let decided = f.create("decided").await;
    f.sql(&format!(
        "{DECISION} VALUES ('d1', '{}', 1, 'A', 'B', 'rejected', 't', 't')",
        decided.id
    ))
    .await;
    f.refused(&decided, "decisions (1)").await;

    f.sql(&format!(
        "{DECISION} VALUES ('d2', '{}', 1, 'A', 'B', 'accepted', 't', 't')",
        live.id
    ))
    .await;
    f.notes(&live.id, "keep", None, None).await.unwrap();
    f.refused(
        &live,
        "tasks (1, 0 of them archived), project notes, decisions (1)",
    )
    .await;
}

#[tokio::test]
async fn delete_answers_not_found_for_an_unknown_or_hidden_project() {
    let f = fx().await;
    assert!(matches!(
        f.delete("nope").await,
        Err(AwmError::NotFound { .. })
    ));
    let p = f.create("hidden").await;
    // Not empty: a hidden project must not answer with the 409.
    f.task(&p.id, "t1", false, false).await;
    f.sql("UPDATE projects SET visibility = 'restricted'").await;
    mk_user(&f, "outsider", "member").await;
    let r = run_as_user(
        Some(user("outsider", UserRole::Member)),
        f.svc.delete(&p.id, &Actor::default()),
    )
    .await;
    assert!(matches!(r, Err(AwmError::NotFound { .. })));
    assert!(f.svc.get(&p.id).await.unwrap().is_some());
}

#[tokio::test]
async fn delete_is_forbidden_to_an_agent_and_to_a_user_who_cannot_manage_the_project() {
    let f = fx().await;
    let open = f.create("open").await;
    let restricted = f.create("restricted").await;
    mk_user(&f, "u", "member").await;
    f.sql(&format!(
        "UPDATE projects SET visibility = 'restricted' WHERE id = '{}'",
        restricted.id
    ))
    .await;
    f.sql(&format!(
        "INSERT INTO project_members (project_id, user_id, role, created_at, updated_at) VALUES ('{}', 'u', 'member', 't', 't')",
        restricted.id
    ))
    .await;
    f.clear();
    let forbidden =
        |r: Result<(), AwmError>| assert!(matches!(r, Err(AwmError::Forbidden(_))), "{r:?}");
    forbidden(f.svc.delete(&open.id, &Actor::agent("a1")).await);
    for p in [&open, &restricted] {
        forbidden(
            run_as_user(
                Some(user("u", UserRole::Member)),
                f.svc.delete(&p.id, &Actor::default()),
            )
            .await,
        );
        assert!(f.svc.get(&p.id).await.unwrap().is_some());
    }
    assert!(f.no_events());
}

#[tokio::test]
async fn delete_leaves_no_row_of_the_project_in_any_table_and_no_other_project_changes() {
    if crate::on_pg() {
        return; // SQLite-only: walks the schema with SQLite PRAGMAs.
    }
    let f = fx().await;
    let (gone, kept) = (f.create("gone").await, f.create("kept").await);
    f.seed_all(&gone.id, &["decisions"]).await;
    f.sql(&format!(
        "UPDATE tasks SET deleted_at = 't' WHERE project_id = '{}'",
        gone.id
    ))
    .await;
    f.seed_all(&kept.id, &[]).await;
    mk_user(&f, "u", "member").await;
    for (id, ids) in [
        ("only", json!([gone.id])),
        ("both", json!([gone.id, kept.id])),
        ("other", json!([kept.id])),
        ("unscoped", json!([])),
    ] {
        f.sql(&format!(
            "INSERT INTO invites (id, token_hash, role, project_ids, created_at, expires_at) \
             VALUES ('{id}', '{id}', 'member', '{ids}', 't', 't')"
        ))
        .await;
    }
    for scope in ["*", &gone.id, &kept.id] {
        f.sql(&format!(
            "INSERT INTO user_notification_settings (user_id, scope, settings, updated_at) VALUES ('u', '{scope}', '{{}}', 't')"
        ))
        .await;
    }
    for (t, rows) in f.dump(&gone.id).await {
        assert!(t == "decisions" || !rows.is_empty(), "{t} is not seeded");
    }
    let before = f.dump(&kept.id).await;
    f.clear();

    f.delete(&gone.id).await.unwrap();

    for (t, rows) in f.dump(&gone.id).await {
        assert_eq!(rows, Vec::<String>::new(), "{t} still has rows");
    }
    assert_eq!(f.svc.get(&gone.id).await.unwrap(), None);
    assert_eq!(f.dump(&kept.id).await, before);
    assert_eq!(f.get(&kept.id).await, kept);
    assert_eq!(
        f.strings("SELECT id || project_ids::text FROM invites ORDER BY id")
            .await,
        [
            format!("both{}", json!([kept.id])),
            format!("other{}", json!([kept.id])),
            "unscoped[]".to_string()
        ]
    );
    assert_eq!(
        f.strings("SELECT scope FROM user_notification_settings ORDER BY scope")
            .await,
        ["*".to_string(), kept.id.clone()]
    );
    assert_eq!(
        *f.events.lock().unwrap(),
        [ServerEvent::new(ServerEventType::ProjectDeleted, &gone.id)]
    );
}

#[tokio::test]
async fn delete_takes_trashed_tasks_with_their_linked_rows() {
    let f = fx().await;
    let p = f.create("trashed").await;
    let pid = &p.id;
    f.task(pid, "t1", false, true).await;
    for q in [
        format!("INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a1', 'a', '{pid}', 't', 't')"),
        "UPDATE tasks SET assigned_agent_id = 'a1'".into(),
        "INSERT INTO subtasks (id, task_id, title, position, created_at, updated_at) VALUES ('s1', 't1', 'S', 0, 't', 't')".into(),
        format!("INSERT INTO messages (id, project_id, from_agent_id, to_agent_id, text, created_at) VALUES ('m1', '{pid}', 'a1', 'a1', 'hi', 't')"),
        format!("INSERT INTO questions (id, project_id, task_id, subtask_id, asked_by_agent_id, question, created_at, updated_at) VALUES ('q1', '{pid}', 't1', 's1', 'a1', '?', 't', 't')"),
    ] {
        f.sql(&q).await;
    }
    f.delete(pid).await.unwrap();
    for t in [
        "projects",
        "tasks",
        "subtasks",
        "agents",
        "messages",
        "questions",
        "activity",
        "search_docs",
    ] {
        // Search (AWM-775) has no PostgreSQL tables yet, and `pragma_foreign_key_check` is SQLite's own.
        if crate::on_pg() && t == "search_docs" {
            continue;
        }
        let n = f.strings(&format!("SELECT 'x' FROM {t}")).await.len();
        assert_eq!(n, 0, "{t}");
    }
    if !crate::on_pg() {
        assert!(
            f.strings("SELECT \"table\" FROM pragma_foreign_key_check")
                .await
                .is_empty()
        );
    }
}
