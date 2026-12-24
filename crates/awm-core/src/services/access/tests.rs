//! Ported from `access.test.ts`. The cases that go through `projects.create` / `projects.list` /
//! `projects.getOrCreateByName` ("memberCount", "getOrCreateByName") belong to the projects service ticket; the
//! creator rule they exercise is covered here through `add_creator`.

use super::*;
use crate::events::EventBus;
use crate::services::request_user::run_as_user;
use crate::services::users::UsersService;
use awm_db::Db;
use awm_shared::model_d::{CreateUserInput, User};
use std::sync::Mutex;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<AccessService>,
    users: Arc<UsersService>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let services = Services::new(ctx.clone()).start();
    Fx {
        ctx,
        svc: services.get::<AccessService>(),
        users: services.get::<UsersService>(),
        events,
    }
}

fn req(u: &User) -> RequestUser {
    RequestUser {
        id: u.id.clone(),
        name: u.name.clone(),
        role: u.role,
        project_scope: None,
    }
}

fn ru(role: UserRole, scope: Option<Vec<&str>>) -> RequestUser {
    RequestUser {
        id: "u".into(),
        name: "U".into(),
        role,
        project_scope: scope.map(|s| s.into_iter().map(String::from).collect()),
    }
}

fn a() -> Actor {
    Actor::default()
}

fn err_msg<T: std::fmt::Debug>(r: Result<T, AwmError>) -> AwmError {
    r.unwrap_err()
}

impl Fx {
    async fn user(&self, name: &str, role: UserRole) -> User {
        self.users
            .create(CreateUserInput {
                name: name.into(),
                role,
                email: None,
            })
            .await
            .unwrap()
            .user
    }

    async fn sql(&self, sql: &'static str, bind: &[&str]) {
        let mut q = awm_db::query(awm_db::sqlx::AssertSqlSafe(sql));
        for b in bind {
            q = q.bind(*b);
        }
        q.execute(self.ctx.db.pool()).await.unwrap();
    }

    /// `projects.create`: the row, then the creator rule under the request user.
    async fn project(&self, name: &str, creator: Option<&User>) -> String {
        let id = format!("p-{name}");
        let key = name.to_uppercase();
        self.sql(
            "INSERT INTO projects (id, name, key, created_at, updated_at) VALUES (?, ?, ?, 't', 't')",
            &[&id, name, &key],
        )
        .await;
        let (svc, pid) = (self.svc.clone(), id.clone());
        let user = creator.map(req);
        run_as_user(
            user,
            self.ctx.mutate(|tx| {
                Box::pin(async move { svc.add_creator(tx, &pid, &Actor::default()).await })
            }),
        )
        .await
        .unwrap();
        id
    }

    async fn get(&self, pid: &str, who: Option<&Principal>) -> Result<ProjectAccess, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await.unwrap();
        self.svc.get(&mut c, pid, who).await
    }

    async fn sees(&self, pid: &str, p: &Principal) -> bool {
        let mut c = self.ctx.db.pool().acquire().await.unwrap();
        self.svc
            .can_see_project(&mut c, pid, Some(p))
            .await
            .unwrap()
    }

    async fn visible(&self, p: &Principal) -> VisibleProjects {
        let mut c = self.ctx.db.pool().acquire().await.unwrap();
        self.svc.visible_project_ids(&mut c, Some(p)).await.unwrap()
    }

    async fn set_member(
        &self,
        as_user: Option<&User>,
        pid: &str,
        uid: &str,
        role: ProjectMemberRole,
    ) -> Result<ProjectAccess, AwmError> {
        run_as_user(as_user.map(req), self.svc.set_member(pid, uid, role, &a())).await
    }
}

struct Setup {
    owner: User,
    member: User,
    outsider: User,
    admin: User,
    viewer: User,
    project: String,
    open: String,
}

/// A restricted project owned by `owner`, plus a member and an outsider.
async fn restricted_setup(f: &Fx) -> Setup {
    let owner = f.user("Olga", UserRole::Member).await;
    let member = f.user("Marek", UserRole::Member).await;
    let outsider = f.user("Zofia", UserRole::Member).await;
    let admin = f.user("Ada", UserRole::Admin).await;
    let viewer = f.user("Wiktor", UserRole::Viewer).await;
    let project = f.project("secret", Some(&owner)).await;
    f.svc
        .add_member(&project, &member.id, ProjectMemberRole::Member, &a())
        .await
        .unwrap();
    f.svc
        .set_visibility(&project, ProjectVisibility::Restricted, &a())
        .await
        .unwrap();
    let open = f.project("public", None).await;
    Setup {
        owner,
        member,
        outsider,
        admin,
        viewer,
        project,
        open,
    }
}

// Ported from access.test.ts "access rules (pure)"
#[test]
fn pure_rules() {
    use ProjectMemberRole::{Member, Owner};
    use ProjectVisibility::{Open, Restricted};
    let p = |role, scope| Some(ru(role, scope));
    // canSee: anonymous and admin see all, members need a row on restricted projects
    assert!(can_see(&None, "p2", Restricted, None));
    assert!(can_see(&p(UserRole::Admin, None), "p2", Restricted, None));
    assert!(can_see(&p(UserRole::Member, None), "p1", Open, None));
    assert!(can_see(&p(UserRole::Viewer, None), "p1", Open, None));
    assert!(!can_see(&p(UserRole::Member, None), "p2", Restricted, None));
    assert!(can_see(
        &p(UserRole::Member, None),
        "p2",
        Restricted,
        Some(Member)
    ));
    assert!(can_see(
        &p(UserRole::Viewer, None),
        "p2",
        Restricted,
        Some(Member)
    ));
    // a project scope limits even admins
    assert!(!can_see(
        &p(UserRole::Admin, Some(vec!["p1"])),
        "p2",
        Restricted,
        None
    ));
    assert!(!can_see(
        &p(UserRole::Member, Some(vec!["p2"])),
        "p1",
        Open,
        None
    ));
    assert!(can_see(
        &p(UserRole::Member, Some(vec!["p1"])),
        "p1",
        Open,
        None
    ));
    // canManage: anonymous, admin or owner
    assert!(can_manage(&None, "p2", Restricted, None));
    assert!(can_manage(&p(UserRole::Admin, None), "p1", Open, None));
    assert!(can_manage(
        &p(UserRole::Member, None),
        "p1",
        Open,
        Some(Owner)
    ));
    assert!(!can_manage(
        &p(UserRole::Member, None),
        "p1",
        Open,
        Some(Member)
    ));
    assert!(!can_manage(&p(UserRole::Member, None), "p1", Open, None));
    assert!(!can_manage(
        &p(UserRole::Member, None),
        "p2",
        Restricted,
        None
    ));
    // isVisible
    assert!(is_visible(&VisibleProjects::All, "x"));
    let set = VisibleProjects::Some(["a".to_string()].into());
    assert!(is_visible(&set, "a"));
    assert!(!is_visible(&set, "b"));
}

// Ported from access.test.ts "the named creator becomes owner; anonymous creation adds no member"
#[tokio::test]
async fn the_named_creator_becomes_owner() {
    let f = fx().await;
    let olga = f.user("Olga", UserRole::Member).await;
    let p = f.project("mine", Some(&olga)).await;
    let m = f.get(&p, Some(&None)).await.unwrap().members;
    assert_eq!(m.len(), 1);
    assert_eq!(
        (
            m[0].user_id.as_str(),
            m[0].user_name.as_str(),
            m[0].role,
            m[0].active
        ),
        (olga.id.as_str(), "Olga", ProjectMemberRole::Owner, true)
    );
    let anon = f.project("anon", None).await;
    let access = f.get(&anon, Some(&None)).await.unwrap();
    assert!(access.members.is_empty());
    assert_eq!(access.visibility, ProjectVisibility::Open);
    // A viewer creator is only a member; an unknown user id (no row) adds nothing.
    let wiktor = f.user("Wiktor", UserRole::Viewer).await;
    let v = f.project("viewer-made", Some(&wiktor)).await;
    assert_eq!(
        f.get(&v, Some(&None)).await.unwrap().members[0].role,
        ProjectMemberRole::Member
    );
    let ghost = User {
        id: "ghost".into(),
        name: "Ghost".into(),
        ..wiktor.clone()
    };
    let g = f.project("ghost", Some(&ghost)).await;
    assert!(f.get(&g, Some(&None)).await.unwrap().members.is_empty());
}

// Ported from access.test.ts "visibility matrix across principals"
#[tokio::test]
async fn visibility_matrix_across_principals() {
    let f = fx().await;
    let s = restricted_setup(&f).await;
    let both = |u: Option<&User>| {
        let p = u.map(req);
        let (f, project, open) = (&f, s.project.clone(), s.open.clone());
        async move { (f.sees(&project, &p).await, f.sees(&open, &p).await) }
    };
    assert_eq!(both(None).await, (true, true));
    assert_eq!(both(Some(&s.admin)).await, (true, true));
    assert_eq!(both(Some(&s.owner)).await, (true, true));
    assert_eq!(both(Some(&s.member)).await, (true, true));
    assert_eq!(both(Some(&s.outsider)).await, (false, true));
    assert_eq!(both(Some(&s.viewer)).await, (false, true));
    assert_eq!(f.visible(&None).await, VisibleProjects::All);
    assert_eq!(f.visible(&Some(req(&s.admin))).await, VisibleProjects::All);
    assert_eq!(
        f.visible(&Some(req(&s.outsider))).await,
        VisibleProjects::Some([s.open.clone()].into())
    );
    let VisibleProjects::Some(ids) = f.visible(&Some(req(&s.member))).await else {
        panic!("expected a set")
    };
    assert!(ids.contains(&s.project));
    // Scope intersection.
    let scoped = RequestUser {
        project_scope: Some(vec![s.project.clone()]),
        ..req(&s.member)
    };
    assert_eq!(
        f.visible(&Some(scoped)).await,
        VisibleProjects::Some([s.project.clone()].into())
    );
    let scoped_admin = RequestUser {
        project_scope: Some(vec![s.open.clone()]),
        ..req(&s.admin)
    };
    assert_eq!(
        f.visible(&Some(scoped_admin)).await,
        VisibleProjects::Some([s.open.clone()].into())
    );
    // filterVisible on project rows (default principal = the request's user).
    let mut c = f.ctx.db.pool().acquire().await.unwrap();
    let rows = vec![s.project.clone(), s.open.clone()];
    let kept = run_as_user(
        Some(req(&s.outsider)),
        f.svc.filter_visible(&mut c, rows, |r| r.as_str(), None),
    )
    .await
    .unwrap();
    assert_eq!(kept, vec![s.open.clone()]);
    let none = f
        .svc
        .filter_visible(
            &mut c,
            vec![s.project.clone()],
            |r| r.as_str(),
            Some(&Some(req(&s.outsider))),
        )
        .await
        .unwrap();
    assert!(none.is_empty());
    drop(c);
    // userCanSee (push / watchers): None = anonymous, deactivated or unknown users see nothing.
    let can = |uid: Option<&str>, pid: String| {
        let svc = f.svc.clone();
        let pool = f.ctx.db.pool().clone();
        let uid = uid.map(String::from);
        async move {
            let mut c = pool.acquire().await.unwrap();
            svc.user_can_see(&mut c, uid.as_deref(), &pid)
                .await
                .unwrap()
        }
    };
    assert!(can(None, s.project.clone()).await);
    assert!(can(Some(&s.member.id), s.project.clone()).await);
    assert!(!can(Some(&s.outsider.id), s.project.clone()).await);
    assert!(!can(Some("nope"), s.open.clone()).await);
    f.sql(
        "UPDATE users SET deactivated_at = 't' WHERE id = ?",
        &[&s.member.id],
    )
    .await;
    assert!(!can(Some(&s.member.id), s.project.clone()).await);
}

// Ported from access.test.ts "assertProject / assertResource hide restricted resources as unknown ids"
#[tokio::test]
async fn assert_project_and_resource_hide_restricted_resources() {
    let f = fx().await;
    let s = restricted_setup(&f).await;
    f.sql(
        "INSERT INTO tasks (id, project_id, title, number, created_at, updated_at) VALUES ('t1', ?, 'hidden', 1, 't', 't')",
        &[&s.project],
    )
    .await;
    f.sql(
        "INSERT INTO subtasks (id, task_id, title, created_at, updated_at) VALUES ('s1', 't1', 's1', 't', 't')",
        &[],
    )
    .await;
    let out = Some(Some(req(&s.outsider)));
    let mut c = f.ctx.db.pool().acquire().await.unwrap();
    let svc = &f.svc;
    let o = out.as_ref();
    assert_eq!(
        err_msg(svc.assert_project(&mut c, &s.project, o).await).message(),
        format!("Project not found: {}", s.project)
    );
    assert_eq!(
        err_msg(svc.assert_resource(&mut c, AccessKind::Task, "t1", o).await).message(),
        "Task not found: t1"
    );
    assert_eq!(
        err_msg(
            svc.assert_resource(&mut c, AccessKind::Subtask, "s1", o)
                .await
        )
        .message(),
        "Subtask not found: s1"
    );
    // Unknown ids pass: the handler answers them itself.
    svc.assert_resource(&mut c, AccessKind::Task, "unknown", o)
        .await
        .unwrap();
    assert!(matches!(
        err_msg(svc.assert_project(&mut c, "unknown", o).await),
        AwmError::NotFound(_)
    ));
    assert_eq!(
        svc.project_of(&mut c, AccessKind::Subtask, "s1")
            .await
            .unwrap(),
        Some(s.project.clone())
    );
    // A task key (`KEY-N`, any case) resolves like the id.
    assert_eq!(
        svc.project_of(&mut c, AccessKind::Task, "secret-1")
            .await
            .unwrap(),
        Some(s.project.clone())
    );
    assert_eq!(
        err_msg(
            svc.assert_resource(&mut c, AccessKind::Task, "SECRET-1", o)
                .await
        )
        .message(),
        "Task not found: SECRET-1"
    );
    assert_eq!(
        svc.project_of(&mut c, AccessKind::Project, &s.project)
            .await
            .unwrap(),
        Some(s.project.clone())
    );
    assert_eq!(
        svc.project_of(&mut c, AccessKind::Label, "x")
            .await
            .unwrap(),
        None
    );
}

// Ported from access.test.ts "manage access: owner and admin may, members get 403, outsiders 404"
#[tokio::test]
async fn manage_access() {
    let f = fx().await;
    let s = restricted_setup(&f).await;
    let member = Some(req(&s.member));
    let acc = f.get(&s.project, Some(&member)).await.unwrap();
    assert_eq!(
        (acc.my_role, acc.can_manage, acc.visibility),
        (
            Some(ProjectMemberRole::Member),
            false,
            ProjectVisibility::Restricted
        )
    );
    let forbidden = |e: AwmError| matches!(e, AwmError::Forbidden(_));
    assert!(forbidden(
        run_as_user(
            member.clone(),
            f.svc
                .set_visibility(&s.project, ProjectVisibility::Open, &a())
        )
        .await
        .unwrap_err()
    ));
    assert!(forbidden(
        f.set_member(
            Some(&s.member),
            &s.project,
            &s.outsider.id,
            ProjectMemberRole::Member
        )
        .await
        .unwrap_err()
    ));
    assert!(forbidden(
        run_as_user(member, f.svc.remove_member(&s.project, &s.owner.id, &a()))
            .await
            .unwrap_err()
    ));
    let outsider = Some(req(&s.outsider));
    assert!(matches!(
        f.get(&s.project, Some(&outsider)).await.unwrap_err(),
        AwmError::NotFound(_)
    ));
    assert!(matches!(
        f.set_member(
            Some(&s.outsider),
            &s.project,
            &s.outsider.id,
            ProjectMemberRole::Member
        )
        .await
        .unwrap_err(),
        AwmError::NotFound(_)
    ));
    let acc = f.get(&s.project, Some(&Some(req(&s.admin)))).await.unwrap();
    assert_eq!((acc.my_role, acc.can_manage), (None, true));
    let after = f
        .set_member(
            Some(&s.admin),
            &s.project,
            &s.outsider.id,
            ProjectMemberRole::Member,
        )
        .await
        .unwrap();
    let names: Vec<_> = after.members.iter().map(|m| m.user_name.as_str()).collect();
    assert_eq!(names, ["Olga", "Marek", "Zofia"]);
    let acc = f.get(&s.project, Some(&Some(req(&s.owner)))).await.unwrap();
    assert_eq!(
        (acc.my_role, acc.can_manage),
        (Some(ProjectMemberRole::Owner), true)
    );
    let after = f
        .set_member(
            Some(&s.owner),
            &s.project,
            &s.outsider.id,
            ProjectMemberRole::Owner,
        )
        .await
        .unwrap();
    let got: Vec<_> = after
        .members
        .iter()
        .map(|m| (m.user_name.as_str(), m.role))
        .collect();
    assert_eq!(
        got,
        [
            ("Olga", ProjectMemberRole::Owner),
            ("Zofia", ProjectMemberRole::Owner),
            ("Marek", ProjectMemberRole::Member)
        ]
    );
}

// Ported from access.test.ts "invariants: restricted needs an active owner; last owner cannot leave; viewers cannot own"
#[tokio::test]
async fn invariants() {
    use ProjectMemberRole::{Member, Owner};
    let f = fx().await;
    let p = f.project("p", None).await;
    let svc = &f.svc;
    let set = |uid: String, role| {
        let (f, p) = (&f, p.clone());
        async move { f.set_member(None, &p, &uid, role).await }
    };
    assert!(matches!(
        svc.set_visibility(&p, ProjectVisibility::Restricted, &a())
            .await
            .unwrap_err(),
        AwmError::Conflict(_)
    ));
    let viewer = f.user("Wiktor", UserRole::Viewer).await;
    assert!(matches!(
        set(viewer.id.clone(), Owner).await.unwrap_err(),
        AwmError::InvalidInput(_)
    ));
    set(viewer.id.clone(), Member).await.unwrap();
    // A viewer member is not an owner: still no owner.
    assert!(matches!(
        svc.set_visibility(&p, ProjectVisibility::Restricted, &a())
            .await
            .unwrap_err(),
        AwmError::Conflict(_)
    ));
    let olga = f.user("Olga", UserRole::Member).await;
    set(olga.id.clone(), Owner).await.unwrap();
    svc.set_visibility(&p, ProjectVisibility::Restricted, &a())
        .await
        .unwrap();
    assert!(matches!(
        set(olga.id.clone(), Member).await.unwrap_err(),
        AwmError::Conflict(_)
    ));
    assert!(matches!(
        svc.remove_member(&p, &olga.id, &a()).await.unwrap_err(),
        AwmError::Conflict(_)
    ));
    // A second owner makes it possible.
    let ada = f.user("Ada", UserRole::Member).await;
    set(ada.id.clone(), Owner).await.unwrap();
    set(olga.id.clone(), Member).await.unwrap();
    let after = svc.remove_member(&p, &olga.id, &a()).await.unwrap();
    let names: Vec<_> = after.members.iter().map(|m| m.user_name.as_str()).collect();
    assert_eq!(names, ["Ada", "Wiktor"]);
    // Open projects may lose every owner.
    svc.set_visibility(&p, ProjectVisibility::Open, &a())
        .await
        .unwrap();
    svc.remove_member(&p, &ada.id, &a()).await.unwrap();
    // Deactivated users and unknown users / members.
    let gone = f.user("Gone", UserRole::Member).await;
    f.sql(
        "UPDATE users SET deactivated_at = 't' WHERE id = ?",
        &[&gone.id],
    )
    .await;
    assert!(matches!(
        set(gone.id.clone(), Member).await.unwrap_err(),
        AwmError::InvalidInput(_)
    ));
    assert_eq!(
        set("nobody".into(), Member).await.unwrap_err().message(),
        "User not found: nobody"
    );
    assert!(
        svc.remove_member(&p, &olga.id, &a())
            .await
            .unwrap_err()
            .message()
            .starts_with("Project member not found")
    );
}

// Ported from access.test.ts "records activity and emits project.changed once per write; no-ops write nothing"
#[tokio::test]
async fn records_activity_and_emits_once_per_write() {
    use ProjectMemberRole::{Member, Owner};
    let f = fx().await;
    let p = f.project("p", None).await;
    let olga = f.user("Olga", UserRole::Member).await;
    f.events.lock().unwrap().clear();
    f.set_member(None, &p, &olga.id, Member).await.unwrap();
    f.set_member(None, &p, &olga.id, Owner).await.unwrap();
    f.set_member(None, &p, &olga.id, Owner).await.unwrap();
    f.svc
        .set_visibility(&p, ProjectVisibility::Restricted, &a())
        .await
        .unwrap();
    f.svc
        .set_visibility(&p, ProjectVisibility::Restricted, &a())
        .await
        .unwrap();
    f.svc
        .set_visibility(&p, ProjectVisibility::Open, &a())
        .await
        .unwrap();
    f.svc.remove_member(&p, &olga.id, &a()).await.unwrap();
    let changed = f
        .events
        .lock()
        .unwrap()
        .iter()
        .filter(|e| e.r#type == ServerEventType::ProjectChanged)
        .count();
    assert_eq!(changed, 5);
    let rows: Vec<(String, String)> = awm_db::query_as(
        "SELECT type, payload FROM activity WHERE project_id = ? AND type LIKE 'project.%' ORDER BY rowid",
    )
    .bind(&p)
    .fetch_all(f.ctx.db.pool())
    .await
    .unwrap();
    let uid = &olga.id;
    assert_eq!(
        rows,
        [
            (
                "project.member_added",
                format!(r#"{{"userId":"{uid}","userName":"Olga","role":"member"}}"#)
            ),
            (
                "project.member_role_changed",
                format!(r#"{{"userId":"{uid}","userName":"Olga","from":"member","to":"owner"}}"#)
            ),
            (
                "project.visibility_changed",
                r#"{"from":"open","to":"restricted"}"#.to_string()
            ),
            (
                "project.visibility_changed",
                r#"{"from":"restricted","to":"open"}"#.to_string()
            ),
            (
                "project.member_removed",
                format!(r#"{{"userId":"{uid}","userName":"Olga","role":"owner"}}"#)
            ),
        ]
        .map(|(t, p)| (t.to_string(), p))
    );
}

// Ported from access.test.ts "memberships: limited to projects the principal sees"
#[tokio::test]
async fn memberships_are_limited_to_visible_projects() {
    let f = fx().await;
    let s = restricted_setup(&f).await;
    let open = f.project("aaa-open", Some(&s.owner)).await;
    let mut c = f.ctx.db.pool().acquire().await.unwrap();
    let all = f.svc.memberships(&mut c, Some(&None)).await.unwrap();
    let got: Vec<_> = all
        .iter()
        .map(|m| (m.project_name.as_str(), m.user_id.as_str()))
        .collect();
    assert_eq!(
        got,
        [
            ("aaa-open", s.owner.id.as_str()),
            ("secret", s.owner.id.as_str()),
            ("secret", s.member.id.as_str())
        ] // ties on the project name keep the database order, which is not part of the contract
    );
    let outsider = f
        .svc
        .memberships(&mut c, Some(&Some(req(&s.outsider))))
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(&outsider).unwrap(),
        serde_json::json!([{ "userId": s.owner.id, "projectId": open, "projectName": "aaa-open", "role": "owner" }])
    );
    let member = run_as_user(Some(req(&s.member)), f.svc.memberships(&mut c, None))
        .await
        .unwrap();
    assert!(member.iter().any(|m| m.project_id == s.project));
}
