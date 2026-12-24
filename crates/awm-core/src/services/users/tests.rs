//! Ported from `users.test.ts` ("users service", "users email"). The "attribution to the request user" cases need the
//! agents / tasks / questions / messages / documents services and belong to their tickets.

use super::*;
use crate::events::EventBus;
use awm_db::Db;
use awm_shared::model_d::ServerEvent;
use std::sync::atomic::{AtomicI64, Ordering};

const SERVER_TOKEN: &str = "server-token-abcdefghijklmnop";

async fn ctx() -> ServiceContext {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    ServiceContext::new(db, EventBus::new())
}

async fn users() -> Arc<UsersService> {
    Services::new(ctx().await).start().get::<UsersService>()
}

fn create(name: &str, role: UserRole) -> CreateUserInput {
    CreateUserInput {
        name: name.into(),
        role,
        email: None,
    }
}

fn upd() -> UpdateUserInput {
    UpdateUserInput {
        name: None,
        role: None,
        active: None,
        email: None,
    }
}

fn active(a: bool) -> UpdateUserInput {
    UpdateUserInput {
        active: Some(a),
        ..upd()
    }
}

fn role(r: UserRole) -> UpdateUserInput {
    UpdateUserInput {
        role: Some(r),
        ..upd()
    }
}

fn rename(n: &str) -> UpdateUserInput {
    UpdateUserInput {
        name: Some(n.into()),
        ..upd()
    }
}

fn is_conflict<T>(r: Result<T, AwmError>) -> bool {
    matches!(r, Err(AwmError::Conflict(_)))
}

// Fixed vectors produced by the Node code (`createHash('sha256').update(t, 'utf8').digest('hex')`): hashes already in
// a live database must keep verifying.
#[test]
fn hash_token_matches_node() {
    assert_eq!(
        hash_token(SERVER_TOKEN),
        "17480930f05e4ce1168fd41e4391ffe3eff6682463ae609690dbdcc6a435c066"
    );
    assert_eq!(
        hash_token(""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    assert_eq!(
        hash_token("zażółć 🚀"),
        "e70e84e954934473e6caa7592566207dc6554616bf84eced50342e2ce2abb68f"
    );
}

#[test]
fn token_and_login_path_match_node() {
    // Node: Buffer.from([0,1,2,250,251,252,253,254,255,62,63]).toString('base64url')
    assert_eq!(
        URL_SAFE_NO_PAD.encode([0u8, 1, 2, 250, 251, 252, 253, 254, 255, 62, 63]),
        "AAEC-vv8_f7_Pj8"
    );
    let t = new_token();
    assert_eq!(t.len(), 43);
    assert!(
        t.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    );
    assert_ne!(t, new_token());
    assert_eq!(login_path(&t), format!("/#token={t}"));
    // Node: encodeURIComponent("a b/+=?&#é!~*'()_-.")
    assert_eq!(
        login_path("a b/+=?&#é!~*'()_-."),
        "/#token=a%20b%2F%2B%3D%3F%26%23%C3%A9!~*'()_-."
    );
}

// Ported from users.test.ts "creates users with a one-time token stored only as its hash; names are unique
// case-insensitively"
#[tokio::test]
async fn create_stores_only_the_hash_and_names_are_unique() {
    let users = users().await;
    let IssuedToken {
        user,
        token,
        login_path: path,
    } = users.create(create("Ola", UserRole::Member)).await.unwrap();
    assert_eq!(
        (
            user.name.as_str(),
            user.role,
            user.is_bootstrap,
            &user.last_seen_at,
            &user.deactivated_at
        ),
        ("Ola", UserRole::Member, false, &None, &None)
    );
    let json = serde_json::to_value(&user).unwrap();
    assert!(json.get("tokenHash").is_none());
    assert_eq!(path, login_path(&token));
    let stored: String = awm_db::query_scalar("SELECT token_hash FROM users WHERE id = ?")
        .bind(&user.id)
        .fetch_one(users.ctx.db.pool())
        .await
        .unwrap();
    assert_eq!(stored, hash_token(&token));
    assert_eq!(
        users.create(create("ola", UserRole::Member)).await.err(),
        Some(AwmError::Conflict(
            "A user named \"Ola\" already exists".into()
        ))
    );
    let bartek = users
        .create(CreateUserInput {
            name: " Bartek ".into(),
            role: UserRole::default(),
            email: None,
        })
        .await
        .unwrap();
    assert_eq!(
        (bartek.user.name.as_str(), bartek.user.role),
        ("Bartek", UserRole::Member)
    );
    let names: Vec<String> = users
        .list()
        .await
        .unwrap()
        .into_iter()
        .map(|u| u.name)
        .collect();
    assert_eq!(names, ["Bartek", "Ola"]);
}

// Ported from users.test.ts "authenticate: only active users; lastSeenAt is throttled"
#[tokio::test]
async fn authenticate_only_active_users_and_throttles_last_seen() {
    let t = Arc::new(AtomicI64::new(
        DateTime::parse_from_rfc3339("2026-10-12T10:00:00.000Z")
            .unwrap()
            .timestamp_millis(),
    ));
    let clock = t.clone();
    let users = Services::new(ctx().await)
        .with_config(UsersConfig {
            now: Arc::new(move || {
                DateTime::from_timestamp_millis(clock.load(Ordering::SeqCst)).unwrap()
            }),
        })
        .start()
        .get::<UsersService>();
    let IssuedToken { user, token, .. } =
        users.create(create("Ola", UserRole::Viewer)).await.unwrap();
    assert_eq!(users.authenticate("nope").await.unwrap(), None);
    assert_eq!(
        users.authenticate(&token).await.unwrap(),
        Some(RequestUser {
            id: user.id.clone(),
            name: "Ola".into(),
            role: UserRole::Viewer,
            project_scope: None
        })
    );
    let seen = async || users.get(&user.id).await.unwrap().unwrap().last_seen_at;
    assert_eq!(seen().await.as_deref(), Some("2026-10-12T10:00:00.000Z"));
    t.fetch_add(USER_SEEN_THROTTLE_MS / 2, Ordering::SeqCst);
    users.authenticate(&token).await.unwrap();
    assert_eq!(seen().await.as_deref(), Some("2026-10-12T10:00:00.000Z"));
    t.fetch_add(USER_SEEN_THROTTLE_MS, Ordering::SeqCst);
    users.authenticate(&token).await.unwrap();
    assert_eq!(seen().await.as_deref(), Some("2026-10-12T10:01:30.000Z"));
    users.update(&user.id, active(false)).await.unwrap();
    assert_eq!(users.authenticate(&token).await.unwrap(), None);
    users.update(&user.id, active(true)).await.unwrap();
    assert!(users.authenticate(&token).await.unwrap().is_some());
}

// Ported from users.test.ts "issueToken rotates the token (the old one stops working)"
#[tokio::test]
async fn issue_token_rotates_the_token() {
    let users = users().await;
    let IssuedToken { user, token, .. } =
        users.create(create("Ola", UserRole::Member)).await.unwrap();
    let next = users.issue_token(&user.id).await.unwrap();
    assert_ne!(next.token, token);
    assert_eq!(next.login_path, login_path(&next.token));
    assert_eq!(users.authenticate(&token).await.unwrap(), None);
    assert_eq!(
        users.authenticate(&next.token).await.unwrap().map(|u| u.id),
        Some(user.id)
    );
    assert_eq!(
        users.issue_token("missing").await.err(),
        Some(AwmError::NotFound("User not found: missing".into()))
    );
}

// Ported from users.test.ts "identify: like authenticate but never writes lastSeenAt"
#[tokio::test]
async fn identify_never_writes_last_seen() {
    let users = users().await;
    let IssuedToken { user, token, .. } =
        users.create(create("Ola", UserRole::Viewer)).await.unwrap();
    let who = users.identify(&token).await.unwrap().unwrap();
    assert_eq!(
        (who.id.as_str(), who.name.as_str(), who.role),
        (user.id.as_str(), "Ola", UserRole::Viewer)
    );
    assert_eq!(
        users.get(&user.id).await.unwrap().unwrap().last_seen_at,
        None
    );
    assert_eq!(users.identify("nope").await.unwrap(), None);
    users.update(&user.id, active(false)).await.unwrap();
    assert_eq!(users.identify(&token).await.unwrap(), None);
}

// Ported from users.test.ts "onChange fires after a committed update / issueToken / ensureBootstrap, not for a no-op
// or a refused change"
#[tokio::test]
async fn on_change_fires_after_committed_changes_only() {
    let users = users().await;
    let seen = Arc::new(Mutex::new(Vec::<String>::new()));
    let s = seen.clone();
    let off = users.on_change(move |id| s.lock().unwrap().push(id.to_string()));
    let seen = move || seen.lock().unwrap().clone();
    let user = users
        .create(create("Ola", UserRole::Member))
        .await
        .unwrap()
        .user;
    assert!(seen().is_empty());
    users.update(&user.id, upd()).await.unwrap();
    assert!(seen().is_empty());
    users
        .update(&user.id, role(UserRole::Viewer))
        .await
        .unwrap();
    users.update(&user.id, active(false)).await.unwrap();
    users.issue_token(&user.id).await.unwrap();
    assert_eq!(seen(), [user.id.as_str(); 3]);
    let boot = users.ensure_bootstrap(SERVER_TOKEN).await.unwrap(); // a new user: no session to re-check
    assert_eq!(seen().len(), 3);
    users
        .ensure_bootstrap(&format!("{SERVER_TOKEN}-2"))
        .await
        .unwrap(); // the token moves
    assert_eq!(seen(), [user.id.as_str(), &user.id, &user.id, &boot.id]);
    assert!(is_conflict(users.update(&boot.id, active(false)).await));
    assert!(matches!(
        users.issue_token(&boot.id).await,
        Err(AwmError::InvalidInput(_))
    ));
    assert_eq!(seen().len(), 4);
    off();
    users.update(&user.id, active(true)).await.unwrap();
    assert_eq!(seen().len(), 4);
}

// Ported from users.test.ts "ensureBootstrap: the server token becomes the first admin, idempotently, and follows a
// new token"
#[tokio::test]
async fn ensure_bootstrap_is_idempotent_and_follows_a_new_token() {
    let users = users().await;
    let boot = users.ensure_bootstrap(SERVER_TOKEN).await.unwrap();
    assert_eq!(
        (boot.name.as_str(), boot.role, boot.is_bootstrap),
        ("admin", UserRole::Admin, true)
    );
    assert_eq!(
        users.ensure_bootstrap(SERVER_TOKEN).await.unwrap().id,
        boot.id
    );
    assert_eq!(
        users
            .authenticate(SERVER_TOKEN)
            .await
            .unwrap()
            .map(|u| u.id),
        Some(boot.id.clone())
    );
    let rotated = users
        .ensure_bootstrap(&format!("{SERVER_TOKEN}-2"))
        .await
        .unwrap();
    assert_eq!(rotated.id, boot.id);
    assert_eq!(users.authenticate(SERVER_TOKEN).await.unwrap(), None);
    assert_eq!(users.list().await.unwrap().len(), 1);
    assert_eq!(
        users.issue_token(&boot.id).await.err(),
        Some(AwmError::InvalidInput(
            "The bootstrap user logs in with the server token (~/.awm/token)".into()
        ))
    );
}

// Not a Node case: the branch "a plain user already holding this token is turned into the bootstrap user".
#[tokio::test]
async fn ensure_bootstrap_adopts_the_holder_of_the_token() {
    let users = users().await;
    let boot = users.ensure_bootstrap(SERVER_TOKEN).await.unwrap();
    let ola = users.create(create("Ola", UserRole::Viewer)).await.unwrap();
    users.update(&ola.user.id, active(false)).await.unwrap();
    let adopted = users.ensure_bootstrap(&ola.token).await.unwrap();
    assert_eq!(adopted.id, ola.user.id);
    assert_eq!(
        (adopted.role, adopted.is_bootstrap, adopted.deactivated_at),
        (UserRole::Admin, true, None)
    );
    assert!(!users.get(&boot.id).await.unwrap().unwrap().is_bootstrap);
}

// Ported from users.test.ts "ensureBootstrap picks a free name when "admin" is taken"
#[tokio::test]
async fn ensure_bootstrap_picks_a_free_name() {
    let users = users().await;
    users
        .create(create("Admin", UserRole::Member))
        .await
        .unwrap();
    assert_eq!(
        users.ensure_bootstrap(SERVER_TOKEN).await.unwrap().name,
        "admin-2"
    );
}

// Ported from users.test.ts "the bootstrap user and the last active admin keep the role and stay active"
#[tokio::test]
async fn bootstrap_user_keeps_role_and_stays_active() {
    let users = users().await;
    let boot = users.ensure_bootstrap(SERVER_TOKEN).await.unwrap();
    assert_eq!(
        users.update(&boot.id, role(UserRole::Member)).await.err(),
        Some(AwmError::Conflict(
            "The bootstrap user (the server token) stays an active admin".into()
        ))
    );
    assert!(is_conflict(users.update(&boot.id, active(false)).await));
    assert_eq!(
        users.update(&boot.id, rename("Karol")).await.unwrap().name,
        "Karol"
    );

    let other = users
        .create(create("Ola", UserRole::Admin))
        .await
        .unwrap()
        .user;
    assert_eq!(
        users
            .update(&other.id, role(UserRole::Member))
            .await
            .unwrap()
            .role,
        UserRole::Member
    );
}

// Ported from users.test.ts "without a bootstrap user the last active admin cannot be demoted or deactivated"
#[tokio::test]
async fn last_active_admin_cannot_be_demoted_or_deactivated() {
    let users = users().await;
    let solo = users
        .create(create("solo", UserRole::Admin))
        .await
        .unwrap()
        .user;
    let last = Some(AwmError::Conflict(
        "At least one active admin must remain".into(),
    ));
    assert_eq!(
        users.update(&solo.id, role(UserRole::Viewer)).await.err(),
        last
    );
    assert_eq!(users.update(&solo.id, active(false)).await.err(), last);
    users
        .create(create("second", UserRole::Admin))
        .await
        .unwrap();
    assert!(
        users
            .update(&solo.id, active(false))
            .await
            .unwrap()
            .deactivated_at
            .is_some()
    );
}

// Ported from users.test.ts "resolveActive: case-insensitive, deactivated users and unknown names fail with the valid
// names"
#[tokio::test]
async fn resolve_active_is_case_insensitive_and_lists_valid_names() {
    let users = users().await;
    assert_eq!(
        users.resolve_active("x").await.err(),
        Some(AwmError::NotFound(
            "User not found: x (no named users on this board)".into()
        ))
    );
    let user = users
        .create(create("Ola", UserRole::Member))
        .await
        .unwrap()
        .user;
    users
        .create(create("Bartek", UserRole::Member))
        .await
        .unwrap();
    assert_eq!(users.resolve_active("OLA").await.unwrap().id, user.id);
    users.update(&user.id, active(false)).await.unwrap();
    assert_eq!(
        users.resolve_active("Ola").await.err(),
        Some(AwmError::NotFound(
            "User not found: Ola (active users: Bartek)".into()
        ))
    );
    assert_eq!(users.active_names().await.unwrap(), ["Bartek"]);
    assert!(users.has_active_users().await.unwrap());
}

// Ported from users.test.ts "create with an address, update / clear it, maskUser hides it from other members"
#[tokio::test]
async fn email_create_update_clear_and_mask() {
    let users = users().await;
    let user = users
        .create(CreateUserInput {
            email: Some("ola@example.com".into()),
            ..create("Ola", UserRole::Member)
        })
        .await
        .unwrap()
        .user;
    assert_eq!(user.email.as_deref(), Some("ola@example.com"));
    assert_eq!(
        users
            .create(create("Bob", UserRole::Member))
            .await
            .unwrap()
            .user
            .email,
        None
    );
    let updated = users
        .update(
            &user.id,
            UpdateUserInput {
                email: Some(Some("new@example.com".into())),
                ..upd()
            },
        )
        .await
        .unwrap();
    assert_eq!(updated.email.as_deref(), Some("new@example.com"));
    let user = users.update(&user.id, rename("Ola2")).await.unwrap();
    assert_eq!(user.email.as_deref(), Some("new@example.com"));
    let other = RequestUser {
        id: "x".into(),
        name: "X".into(),
        role: UserRole::Member,
        project_scope: None,
    };
    let admin = RequestUser {
        role: UserRole::Admin,
        ..other.clone()
    };
    let me = RequestUser {
        id: user.id.clone(),
        ..other.clone()
    };
    assert_eq!(mask_user(user.clone(), Some(&other)).email, None);
    assert_eq!(
        mask_user(user.clone(), Some(&admin)).email.as_deref(),
        Some("new@example.com")
    );
    assert_eq!(
        mask_user(user.clone(), Some(&me)).email.as_deref(),
        Some("new@example.com")
    );
    assert_eq!(
        mask_user(user.clone(), None).email.as_deref(),
        Some("new@example.com")
    );
    assert_eq!(users.set_email(&user.id, None).await.unwrap().email, None);
}
