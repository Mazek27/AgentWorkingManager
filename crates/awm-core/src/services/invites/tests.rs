//! Ported from `invites.test.ts` ("invites service", "invites.deliver (e-mail)"). Mail goes through the
//! [`MailSender`] hook: the deliver cases use a fake sender, the last two use the real mail outbox (default sender).

use super::*;
use crate::events::EventBus;
use crate::services::users::UsersService;
use awm_db::Db;
use awm_shared::model_a::ProjectVisibility;
use awm_shared::model_d::{CreateUserInput, ServerEvent};
use std::sync::Mutex;
use std::sync::atomic::{AtomicI64, Ordering};

const T0: &str = "2026-10-13T10:00:00.000Z";
const TTL: i64 = INVITE_TTL_MS as i64;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<InvitesService>,
    users: Arc<UsersService>,
    access: Arc<AccessService>,
    clock: Arc<AtomicI64>,
}

fn t0() -> i64 {
    DateTime::parse_from_rfc3339(T0).unwrap().timestamp_millis()
}

fn at(ms: i64) -> String {
    iso(DateTime::from_timestamp_millis(ms).unwrap())
}

async fn fx_with(
    mail_enabled: bool,
    public_url: Option<&'static str>,
    sender: Option<MailSender>,
) -> Fx {
    let db: Db<ServerEvent> = awm_db::pgtest::test_db().await;
    let ctx = ServiceContext::new(db, EventBus::new());
    let clock = Arc::new(AtomicI64::new(t0()));
    let c = clock.clone();
    let services = Services::new(ctx.clone())
        .with_config(InvitesConfig {
            now: Arc::new(move || {
                DateTime::from_timestamp_millis(c.load(Ordering::SeqCst)).unwrap()
            }),
            mail_enabled,
            public_url: public_url.map(|u| {
                Arc::new(move || Some(u.to_string()))
                    as Arc<dyn Fn() -> Option<String> + Send + Sync>
            }),
            mail: sender,
        })
        .start();
    Fx {
        ctx,
        svc: services.get::<InvitesService>(),
        users: services.get::<UsersService>(),
        access: services.get::<AccessService>(),
        clock,
    }
}

async fn fx() -> Fx {
    fx_with(false, None, None).await
}

fn req(u: &User) -> RequestUser {
    RequestUser {
        id: u.id.clone(),
        name: u.name.clone(),
        role: u.role,
        project_scope: None,
    }
}

fn pr(u: &User) -> Principal {
    Some(req(u))
}

fn a() -> Actor {
    Actor::default()
}

fn input(role: UserRole, project_ids: &[&str], email: Option<&str>) -> CreateInviteInput {
    CreateInviteInput {
        role,
        project_ids: project_ids.iter().map(|s| s.to_string()).collect(),
        email: email.map(Into::into),
    }
}

fn plain() -> CreateInviteInput {
    input(UserRole::Member, &[], None)
}

type Act = (String, String, Option<String>, String);

impl Fx {
    fn advance(&self, ms: i64) {
        self.clock.fetch_add(ms, Ordering::SeqCst);
    }

    fn set_clock(&self, ms: i64) {
        self.clock.store(ms, Ordering::SeqCst);
    }

    async fn sql(&self, sql: &'static str, bind: &[&str]) {
        let mut q = awm_db::query(awm_db::sqlx::AssertSqlSafe(sql));
        for b in bind {
            q = q.bind(*b);
        }
        q.execute(self.ctx.db.pool()).await.unwrap();
    }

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

    /// `projects.create`: the row, then the creator rule under the request user.
    async fn project(&self, name: &str, creator: Option<&User>) -> String {
        let id = format!("p-{name}");
        let key = name.to_uppercase();
        self.sql(
            "INSERT INTO projects (id, name, key, created_at, updated_at) VALUES (?, ?, ?, 't', 't')",
            &[&id, name, &key],
        )
        .await;
        let (access, pid) = (self.access.clone(), id.clone());
        run_as_user(
            creator.map(req),
            self.ctx.mutate(|tx| {
                Box::pin(async move { access.add_creator(tx, &pid, &Actor::default()).await })
            }),
        )
        .await
        .unwrap();
        id
    }

    /// A restricted project owned by Olga, an open one, plus an admin and a plain member.
    async fn setup(&self) -> Setup {
        let owner = self.user("Olga", UserRole::Member).await;
        let admin = self.user("Ada", UserRole::Admin).await;
        let member = self.user("Marek", UserRole::Member).await;
        let secret = self.project("secret", Some(&owner)).await;
        self.access
            .set_visibility(&secret, ProjectVisibility::Restricted, &a())
            .await
            .unwrap();
        let open = self.project("public", None).await;
        Setup {
            owner,
            admin,
            member,
            secret,
            open,
        }
    }

    async fn activity(&self) -> Vec<Act> {
        awm_db::query_as(
            "SELECT project_id, type, user_name, payload::text FROM activity \
             WHERE type IN ('user.invited', 'invite.accepted') ORDER BY rowid",
        )
        .fetch_all(self.ctx.db.pool())
        .await
        .unwrap()
    }

    async fn create_as(&self, u: &User, i: CreateInviteInput) -> Result<IssuedInvite, AwmError> {
        run_as_user(Some(req(u)), self.svc.create(i, &a())).await
    }

    async fn list_as(&self, u: &User) -> Result<Vec<Invite>, AwmError> {
        run_as_user(Some(req(u)), self.svc.list(None)).await
    }

    async fn revoke_as(&self, u: &User, id: &str) -> Result<Invite, AwmError> {
        run_as_user(Some(req(u)), self.svc.revoke(id)).await
    }

    async fn resend_as(&self, u: &User, id: &str) -> Result<IssuedInvite, AwmError> {
        run_as_user(Some(req(u)), self.svc.resend(id, &a())).await
    }

    async fn user_count(&self) -> usize {
        self.users.list().await.unwrap().len()
    }
}

struct Setup {
    owner: User,
    admin: User,
    member: User,
    secret: String,
    open: String,
}

fn err<T: std::fmt::Debug>(r: Result<T, AwmError>) -> AwmError {
    r.unwrap_err()
}

fn is_forbidden<T: std::fmt::Debug>(r: Result<T, AwmError>) -> bool {
    matches!(r, Err(AwmError::Forbidden(_)))
}

fn is_not_found<T: std::fmt::Debug>(r: Result<T, AwmError>) -> bool {
    matches!(r, Err(AwmError::NotFound(_)))
}

fn conflict_of(s: InviteStatus) -> AwmError {
    AwmError::Conflict(invite_conflict(s).unwrap().into())
}

// Ported from invites.test.ts "create: stores only the token hash, 7-day expiry, link path; admin may invite unscoped"
#[tokio::test]
async fn create_stores_only_the_token_hash() {
    let f = fx().await;
    let s = f.setup().await;
    let res = run_as_user(
        Some(req(&s.admin)),
        f.svc
            .create(input(UserRole::Viewer, &[], Some("ola@example.com")), &a()),
    )
    .await
    .unwrap();
    assert_eq!(res.link_path, format!("/invite/{}", res.token));
    assert_eq!(res.token.len(), 43);
    assert!(
        res.token
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    );
    let i = &res.invite;
    assert_eq!(i.role, UserRole::Viewer);
    assert!(i.project_ids.is_empty() && i.projects.is_empty());
    assert_eq!(i.email.as_deref(), Some("ola@example.com"));
    assert_eq!(
        i.created_by,
        Some(IdName {
            id: s.admin.id.clone(),
            name: "Ada".into()
        })
    );
    assert_eq!(i.created_at, at(t0()));
    assert_eq!(i.expires_at, at(t0() + TTL));
    assert_eq!(i.used_at, None);
    assert_eq!(i.status, InviteStatus::Pending);
    let stored: String = awm_db::query_scalar("SELECT token_hash FROM invites WHERE id = ?")
        .bind(&i.id)
        .fetch_one(f.ctx.db.pool())
        .await
        .unwrap();
    assert_eq!(stored, hash_token(&res.token));
    let rows: Vec<(String,)> = awm_db::query_as("SELECT token_hash FROM invites")
        .fetch_all(f.ctx.db.pool())
        .await
        .unwrap();
    assert!(!format!("{rows:?}").contains(&res.token));
    // Unscoped invites write no activity.
    assert!(f.activity().await.is_empty());
}

// Ported from invites.test.ts "anonymous owner: createdBy null, any role; unknown project 404"
#[tokio::test]
async fn anonymous_owner_creates_any_role_and_unknown_project_404() {
    let f = fx().await;
    let res = f
        .svc
        .create(input(UserRole::Admin, &[], None), &a())
        .await
        .unwrap();
    assert_eq!(res.invite.created_by, None);
    let p = f.svc.preview(&res.token).await.unwrap();
    assert_eq!(p.status, InviteStatus::Pending);
    assert_eq!(p.role, UserRole::Admin);
    assert_eq!(p.invited_by, None);
    assert!(p.projects.is_empty());
    assert!(is_not_found(
        f.svc
            .create(input(UserRole::Member, &["nope"], None), &a())
            .await
    ));
}

// Ported from invites.test.ts "accept: creates the user with the role, joins the projects, single use; activity per project"
#[tokio::test]
async fn accept_creates_the_user_joins_projects_single_use() {
    let f = fx().await;
    let s = f.setup().await;
    let res = f
        .create_as(
            &s.owner,
            input(UserRole::Viewer, &[&s.secret, &s.secret], None),
        )
        .await
        .unwrap();
    assert_eq!(res.invite.project_ids, vec![s.secret.clone()]);
    assert_eq!(
        f.svc.preview(&res.token).await.unwrap(),
        InvitePreview {
            status: InviteStatus::Pending,
            role: UserRole::Viewer,
            invited_by: Some("Olga".into()),
            expires_at: at(t0() + TTL),
            projects: vec![InvitePreviewProject {
                name: "secret".into()
            }],
            email: None,
        }
    );
    f.advance(1000);
    let issued = f.svc.accept(&res.token, "  Nowy ").await.unwrap();
    assert_eq!(issued.user.name, "Nowy");
    assert_eq!(issued.user.role, UserRole::Viewer);
    assert_eq!(
        issued.login_path,
        format!("/#token={}", issued.token) // base64url is URI-safe
    );
    assert_eq!(
        f.users
            .authenticate(&issued.token)
            .await
            .unwrap()
            .map(|u| u.id),
        Some(issued.user.id.clone())
    );
    {
        let mut c = f.ctx.db.pool().acquire().await.unwrap();
        let acc = f.access.get(&mut c, &f.secret_id(), None).await.unwrap();
        assert_eq!(
            acc.members
                .iter()
                .find(|m| m.user_id == issued.user.id)
                .map(|m| m.role),
            Some(ProjectMemberRole::Member)
        );
        assert!(
            f.access
                .can_see_project(&mut c, &s.secret, Some(&pr(&issued.user)))
                .await
                .unwrap()
        );
    }

    let listed = f.svc.list(Some(&None)).await.unwrap();
    assert_eq!(listed[0].status, InviteStatus::Accepted);
    assert_eq!(listed[0].used_at, Some(at(t0() + 1000)));
    assert_eq!(
        listed[0].used_by_user_id.as_deref(),
        Some(issued.user.id.as_str())
    );
    assert_eq!(listed[0].used_by_name.as_deref(), Some("Nowy"));
    assert_eq!(
        f.svc.preview(&res.token).await.unwrap().status,
        InviteStatus::Accepted
    );

    assert_eq!(
        err(f.svc.accept(&res.token, "Drugi").await),
        conflict_of(InviteStatus::Accepted)
    );
    assert!(
        !f.users
            .list()
            .await
            .unwrap()
            .iter()
            .any(|u| u.name == "Drugi")
    );

    let acts = f.activity().await;
    let kinds: Vec<_> = acts.iter().map(|a| (a.0.as_str(), a.1.as_str())).collect();
    assert_eq!(
        kinds,
        vec![
            (s.secret.as_str(), "user.invited"),
            (s.secret.as_str(), "invite.accepted")
        ]
    );
    crate::assert_stored_eq!(
        acts[0].3,
        format!(
            "{{\"inviteId\":\"{}\",\"role\":\"viewer\",\"email\":null}}",
            res.invite.id
        )
    );
    assert_eq!(acts[0].2.as_deref(), Some("Olga"));
    crate::assert_stored_eq!(
        acts[1].3,
        format!(
            "{{\"inviteId\":\"{}\",\"userId\":\"{}\",\"userName\":\"Nowy\"}}",
            res.invite.id, issued.user.id
        )
    );
    assert_eq!(acts[1].2.as_deref(), Some("Nowy"));
}

impl Fx {
    fn secret_id(&self) -> String {
        "p-secret".into()
    }
}

// Ported from invites.test.ts "a taken name rolls back: no user, no membership, the invite stays pending"
#[tokio::test]
async fn a_taken_name_rolls_back() {
    let f = fx().await;
    let s = f.setup().await;
    let res = f
        .create_as(&s.owner, input(UserRole::Member, &[&s.secret], None))
        .await
        .unwrap();
    let before = f.user_count().await;
    assert!(matches!(
        f.svc.accept(&res.token, "olga").await,
        Err(AwmError::Conflict(_))
    ));
    assert_eq!(f.user_count().await, before);
    assert_eq!(
        f.svc.preview(&res.token).await.unwrap().status,
        InviteStatus::Pending
    );
    assert!(f.activity().await.iter().all(|a| a.1 != "invite.accepted"));
    assert_eq!(
        f.svc.accept(&res.token, "Nowa").await.unwrap().user.name,
        "Nowa"
    );
}

// Ported from invites.test.ts "unknown token 404 (without echoing it); expired invites 409"
#[tokio::test]
async fn unknown_token_404_and_expired_409() {
    let f = fx().await;
    assert!(is_not_found(f.svc.preview("nope-token").await));
    let e = err(f.svc.accept("nope-token", "X").await);
    assert_eq!(e.message(), "Invite not found: unknown or replaced link");
    assert!(!e.message().contains("nope-token"));
    let res = f.svc.create(plain(), &a()).await.unwrap();
    f.set_clock(t0() + TTL);
    assert_eq!(
        f.svc.preview(&res.token).await.unwrap().status,
        InviteStatus::Expired
    );
    assert_eq!(
        f.svc.list(Some(&None)).await.unwrap()[0].status,
        InviteStatus::Expired
    );
    assert_eq!(
        err(f.svc.accept(&res.token, "Late").await),
        conflict_of(InviteStatus::Expired)
    );
    assert_eq!(
        err(f.svc.revoke(&res.invite.id).await),
        conflict_of(InviteStatus::Expired)
    );
}

// Ported from invites.test.ts "resend: rotates the token (old link 404), renews the expiry, records activity again; not for used / revoked"
#[tokio::test]
async fn resend_rotates_the_token() {
    let f = fx().await;
    let s = f.setup().await;
    let res = f
        .svc
        .create(input(UserRole::Member, &[&s.open], None), &a())
        .await
        .unwrap();
    f.set_clock(t0() + TTL + 5000);
    let again = f.svc.resend(&res.invite.id, &a()).await.unwrap();
    assert_ne!(again.token, res.token);
    assert_eq!(again.invite.id, res.invite.id);
    assert_eq!(again.invite.status, InviteStatus::Pending);
    assert_eq!(again.invite.expires_at, at(t0() + TTL + 5000 + TTL));
    assert!(is_not_found(f.svc.preview(&res.token).await));
    assert_eq!(
        f.activity()
            .await
            .iter()
            .filter(|a| a.1 == "user.invited")
            .count(),
        2
    );

    f.svc.revoke(&res.invite.id).await.unwrap();
    assert_eq!(
        err(f.svc.resend(&res.invite.id, &a()).await),
        conflict_of(InviteStatus::Revoked)
    );
    let used = f.svc.create(plain(), &a()).await.unwrap();
    f.svc.accept(&used.token, "Used").await.unwrap();
    assert_eq!(
        err(f.svc.resend(&used.invite.id, &a()).await),
        conflict_of(InviteStatus::Accepted)
    );
    assert!(is_not_found(f.svc.resend("missing", &a()).await));
}

// Ported from invites.test.ts "revoke: pending only; a revoked link answers 409 revoked"
#[tokio::test]
async fn revoke_pending_only() {
    let f = fx().await;
    let res = f.svc.create(plain(), &a()).await.unwrap();
    let revoked = f.svc.revoke(&res.invite.id).await.unwrap();
    assert_eq!(revoked.status, InviteStatus::Revoked);
    assert_eq!(revoked.revoked_at, Some(at(t0())));
    assert_eq!(
        f.svc.preview(&res.token).await.unwrap().status,
        InviteStatus::Revoked
    );
    assert_eq!(
        err(f.svc.accept(&res.token, "X").await),
        conflict_of(InviteStatus::Revoked)
    );
    assert!(matches!(
        f.svc.revoke(&res.invite.id).await,
        Err(AwmError::Conflict(_))
    ));
}

// Ported from invites.test.ts "owners invite only members / viewers into projects they own; plain members cannot invite"
#[tokio::test]
async fn owners_invite_only_into_their_projects() {
    let f = fx().await;
    let s = f.setup().await;
    let viewer = f.user("Wiktor", UserRole::Viewer).await;
    assert!(f.svc.can_invite(Some(&pr(&s.owner))).await.unwrap());
    assert!(!f.svc.can_invite(Some(&pr(&s.member))).await.unwrap());
    assert!(f.svc.can_invite(Some(&pr(&s.admin))).await.unwrap());
    assert!(f.svc.can_invite(Some(&None)).await.unwrap());
    assert!(!f.svc.can_invite(Some(&pr(&viewer))).await.unwrap());

    let o = &s.owner;
    assert!(is_forbidden(
        f.create_as(o, input(UserRole::Admin, &[&s.secret], None))
            .await
    ));
    assert!(is_forbidden(
        f.create_as(o, input(UserRole::Member, &[], None)).await
    ));
    // `public` is open (visible) but Olga does not own it.
    assert!(is_forbidden(
        f.create_as(o, input(UserRole::Member, &[&s.secret, &s.open], None))
            .await
    ));
    assert!(is_not_found(
        f.create_as(o, input(UserRole::Member, &["nope"], None))
            .await
    ));
    assert_eq!(
        f.create_as(o, input(UserRole::Viewer, &[&s.secret], None))
            .await
            .unwrap()
            .invite
            .status,
        InviteStatus::Pending
    );

    assert!(is_forbidden(
        f.create_as(&s.member, input(UserRole::Member, &[&s.open], None))
            .await
    ));
    assert!(is_forbidden(f.list_as(&s.member).await));
    // A member cannot even see the restricted project: 404 like an unknown id.
    f.access
        .add_member(&s.open, &s.member.id, ProjectMemberRole::Owner, &a())
        .await
        .unwrap();
    assert!(is_not_found(
        f.create_as(&s.member, input(UserRole::Member, &[&s.secret], None))
            .await
    ));
}

// Ported from invites.test.ts "list: admin sees all, an owner only their own; resend / revoke of others answers 404"
#[tokio::test]
async fn list_scopes_by_creator() {
    let f = fx().await;
    let s = f.setup().await;
    f.access
        .add_member(&s.open, &s.member.id, ProjectMemberRole::Owner, &a())
        .await
        .unwrap();
    let mine = f
        .create_as(&s.owner, input(UserRole::Member, &[&s.secret], None))
        .await
        .unwrap();
    f.advance(1);
    let theirs = f
        .create_as(&s.member, input(UserRole::Member, &[&s.open], None))
        .await
        .unwrap();
    f.advance(1);
    let by_admin = f.create_as(&s.admin, plain()).await.unwrap();
    let ids = |v: Vec<Invite>| v.into_iter().map(|i| i.id).collect::<Vec<_>>();
    assert_eq!(
        ids(f.list_as(&s.admin).await.unwrap()),
        vec![
            by_admin.invite.id.clone(),
            theirs.invite.id.clone(),
            mine.invite.id.clone()
        ]
    );
    let own = f.list_as(&s.owner).await.unwrap();
    assert_eq!(ids(own.clone()), vec![mine.invite.id.clone()]);
    assert_eq!(
        own[0].projects,
        vec![IdName {
            id: s.secret.clone(),
            name: "secret".into()
        }]
    );
    assert!(is_not_found(f.revoke_as(&s.owner, &theirs.invite.id).await));
    assert!(is_not_found(
        f.resend_as(&s.owner, &by_admin.invite.id).await
    ));
    assert_eq!(
        f.revoke_as(&s.owner, &mine.invite.id).await.unwrap().status,
        InviteStatus::Revoked
    );
    assert_eq!(
        f.revoke_as(&s.admin, &theirs.invite.id)
            .await
            .unwrap()
            .status,
        InviteStatus::Revoked
    );
}

// Ported from invites.test.ts "a deactivated creator kills the invite; an admin invite needs a creator who is still admin"
#[tokio::test]
async fn a_lapsed_creator_kills_the_invite() {
    let f = fx().await;
    let s = f.setup().await;
    let admin2 = f.user("Bea", UserRole::Admin).await;
    let from_owner = f
        .create_as(&s.owner, input(UserRole::Member, &[&s.secret], None))
        .await
        .unwrap();
    let admin_invite = f
        .create_as(&admin2, input(UserRole::Admin, &[], None))
        .await
        .unwrap();
    f.users
        .update(
            &s.owner.id,
            awm_shared::model_d::UpdateUserInput {
                name: None,
                role: None,
                active: Some(false),
                email: None,
            },
        )
        .await
        .unwrap();
    f.users
        .update(
            &admin2.id,
            awm_shared::model_d::UpdateUserInput {
                name: None,
                role: Some(UserRole::Member),
                active: None,
                email: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        f.svc.preview(&from_owner.token).await.unwrap().status,
        InviteStatus::Expired
    );
    assert_eq!(
        err(f.svc.accept(&from_owner.token, "X").await),
        conflict_of(InviteStatus::Expired)
    );
    assert_eq!(
        err(f.svc.accept(&admin_invite.token, "Y").await),
        conflict_of(InviteStatus::Expired)
    );
    // An admin resending it becomes the inviter, so the new link works.
    let again = f
        .resend_as(&s.admin, &admin_invite.invite.id)
        .await
        .unwrap();
    assert_eq!(again.invite.status, InviteStatus::Pending);
    assert_eq!(
        again.invite.created_by,
        Some(IdName {
            id: s.admin.id.clone(),
            name: "Ada".into()
        })
    );
    assert_eq!(
        f.svc.accept(&again.token, "Y").await.unwrap().user.role,
        UserRole::Admin
    );
}

// Ported from invites.test.ts "a deleted project is skipped on accept and in the listing"
#[tokio::test]
async fn a_deleted_project_is_skipped() {
    let f = fx().await;
    let s = f.setup().await;
    let res = f
        .svc
        .create(input(UserRole::Member, &[&s.open, &s.secret], None), &a())
        .await
        .unwrap();
    f.sql("DELETE FROM projects WHERE id = ?", &[&s.open]).await;
    assert_eq!(
        f.svc.preview(&res.token).await.unwrap().projects,
        vec![InvitePreviewProject {
            name: "secret".into()
        }]
    );
    let listed = &f.svc.list(Some(&None)).await.unwrap()[0];
    assert_eq!(listed.project_ids, vec![s.open.clone(), s.secret.clone()]);
    assert_eq!(
        listed.projects,
        vec![IdName {
            id: s.secret.clone(),
            name: "secret".into()
        }]
    );
    let user = f.svc.accept(&res.token, "Nowy").await.unwrap().user;
    let mut c = f.ctx.db.pool().acquire().await.unwrap();
    let names: Vec<_> = f
        .access
        .memberships(&mut c, Some(&None))
        .await
        .unwrap()
        .into_iter()
        .filter(|m| m.user_id == user.id)
        .map(|m| m.project_name)
        .collect();
    assert_eq!(names, vec!["secret".to_string()]);
}

// Ported from invites.test.ts "the conditional UPDATE refuses an invite used concurrently (rollback, no second user)"
#[tokio::test]
async fn the_conditional_update_refuses_a_concurrent_use() {
    let f = fx().await;
    let res = f.svc.create(plain(), &a()).await.unwrap();
    // Another accept that committed between the read and the update: flip used_at under it via a trigger.
    f.sql(
        "DO $do$ BEGIN
           CREATE FUNCTION race() RETURNS trigger LANGUAGE plpgsql AS
             $$ BEGIN UPDATE invites SET used_at = '2026-01-01T00:00:00.000Z'; RETURN NULL; END $$;
           CREATE TRIGGER race AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION race();
         END $do$",
        &[],
    )
    .await;
    let before = f.user_count().await;
    assert_eq!(
        err(f.svc.accept(&res.token, "Racer").await),
        conflict_of(InviteStatus::Accepted)
    );
    assert_eq!(f.user_count().await, before);
    f.sql("DROP TRIGGER race ON users", &[]).await;
    assert_eq!(
        f.svc.preview(&res.token).await.unwrap().status,
        InviteStatus::Pending
    );
}

type Sent = Arc<Mutex<Vec<MailMessage>>>;

fn recorder() -> (Sent, MailSender) {
    let sent: Sent = Arc::default();
    let s = sent.clone();
    (
        sent,
        Arc::new(move |m| {
            s.lock().unwrap().push(m);
            Box::pin(async { Ok(()) })
        }),
    )
}

// Ported from invites.test.ts "invites.deliver (e-mail)": "queues the link mail and reports emailed"
#[tokio::test]
async fn deliver_queues_the_link_mail() {
    let (sent, sender) = recorder();
    let f = fx_with(true, Some("https://awm.example.com/"), Some(sender)).await;
    let admin = f.user("Ada <b>", UserRole::Admin).await;
    let p = f.project("Rock & Roll", None).await;
    let issued = f
        .create_as(
            &admin,
            input(UserRole::Member, &[&p], Some("ola@example.com")),
        )
        .await
        .unwrap();
    assert_eq!(
        f.svc.deliver(&issued, Some("http://ignored")).await,
        InviteDelivery {
            emailed: true,
            email_error: None
        }
    );
    let sent = std::mem::take(&mut *sent.lock().unwrap());
    assert_eq!(sent.len(), 1);
    let m = &sent[0];
    assert_eq!(m.to, "ola@example.com");
    assert_eq!(m.subject, "Ada <b> invited you to AWM");
    assert!(
        m.text
            .contains(&format!("https://awm.example.com/invite/{}", issued.token))
    );
    assert!(m.text.contains("Rock & Roll"));
    assert!(m.html.contains("Ada &lt;b&gt;"));
    assert!(m.html.contains("Rock &amp; Roll"));
    assert!(m.text.contains("expires on 2026-10-20"));
    assert!(!format!("{:?}", f.activity().await).contains(&issued.token));
}

// Ported from invites.test.ts "keeps the invite and returns emailError when queuing fails"
#[tokio::test]
async fn deliver_keeps_the_invite_when_queuing_fails() {
    let sender: MailSender = Arc::new(|_| Box::pin(async { Err("Invalid email address".into()) }));
    let f = fx_with(true, None, Some(sender)).await;
    let issued = f
        .svc
        .create(input(UserRole::Member, &[], Some("not-an-email")), &a())
        .await
        .unwrap();
    let res = f.svc.deliver(&issued, None).await;
    assert!(!res.emailed);
    assert!(res.email_error.unwrap().contains("Invalid email"));
    assert_eq!(f.svc.list(Some(&None)).await.unwrap().len(), 1);
}

// Ported from invites.test.ts "is a no-op without SMTP or without an address" (plus: without a mail hook)
#[tokio::test]
async fn deliver_is_a_noop_without_smtp_or_address() {
    let no = InviteDelivery {
        emailed: false,
        email_error: None,
    };
    let (sent, sender) = recorder();
    let f = fx_with(false, None, Some(sender.clone())).await;
    let a1 = f
        .svc
        .create(input(UserRole::Member, &[], Some("ola@example.com")), &a())
        .await
        .unwrap();
    assert_eq!(f.svc.deliver(&a1, None).await, no);
    let f = fx_with(true, None, Some(sender)).await;
    let b = f.svc.create(plain(), &a()).await.unwrap();
    assert_eq!(f.svc.deliver(&b, None).await, no);
    assert!(sent.lock().unwrap().is_empty());
}

// Ported from invites.test.ts "queues the link mail and reports emailed" (real outbox: the default sender)
#[tokio::test]
async fn deliver_queues_into_the_mail_outbox_by_default() {
    let f = fx_with(true, None, None).await;
    let c = f
        .svc
        .create(input(UserRole::Member, &[], Some("Ola@Example.com")), &a())
        .await
        .unwrap();
    assert_eq!(
        f.svc.deliver(&c, Some("http://board.local")).await,
        InviteDelivery {
            emailed: true,
            email_error: None
        }
    );
    let (to, kind, payload): (String, String, String) =
        awm_db::query_as("SELECT to_email, kind, payload::text FROM mail_deliveries")
            .fetch_one(f.ctx.db.pool())
            .await
            .unwrap();
    assert_eq!((to.as_str(), kind.as_str()), ("ola@example.com", "message"));
    assert!(payload.contains(&format!("http://board.local/invite/{}", c.token)));
}

// Ported from invites.test.ts "keeps the invite and returns emailError when queuing fails" (real outbox: "Invalid email")
#[tokio::test]
async fn deliver_reports_invalid_email_from_the_mail_outbox() {
    let f = fx_with(true, None, None).await;
    let issued = f
        .svc
        .create(input(UserRole::Member, &[], Some("not-an-email")), &a())
        .await
        .unwrap();
    let res = f.svc.deliver(&issued, None).await;
    assert!(!res.emailed);
    assert!(res.email_error.unwrap().contains("Invalid email"));
    assert_eq!(f.svc.list(Some(&None)).await.unwrap().len(), 1);
}

// Ported from invites.test.ts "falls back to the request origin without a public URL"
#[tokio::test]
async fn deliver_falls_back_to_the_request_origin() {
    let (sent, sender) = recorder();
    let f = fx_with(true, None, Some(sender)).await;
    let issued = f
        .svc
        .create(input(UserRole::Member, &[], Some("ola@example.com")), &a())
        .await
        .unwrap();
    f.svc
        .deliver(&issued, Some("http://board.local:4000"))
        .await;
    assert!(
        sent.lock().unwrap()[0]
            .text
            .contains(&format!("http://board.local:4000/invite/{}", issued.token))
    );
}
