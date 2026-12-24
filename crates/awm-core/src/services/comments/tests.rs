//! Ported from `comments.test.ts` ("comments service"). Users, agents, projects and tasks are plain `INSERT`s until
//! those services are ported; the TaskDetail case calls `for_detail` directly.

use super::*;
use crate::events::EventBus;
use crate::services::request_user::{RequestUser, run_as_user};
use awm_db::Db;
use awm_db::rows::MessagesRow;
use std::future::Future;
use std::sync::Mutex;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<CommentsService>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
    actor: Actor,
}

async fn exec(ctx: &ServiceContext, sql: &str) {
    awm_db::query(awm_db::sqlx::AssertSqlSafe(sql))
        .execute(ctx.db.pool())
        .await
        .unwrap();
}

async fn rows<T>(ctx: &ServiceContext, sql: &str) -> Vec<T>
where
    T: awm_db::Decode,
{
    awm_db::query_as(awm_db::sqlx::AssertSqlSafe(sql))
        .fetch_all(ctx.db.pool())
        .await
        .unwrap()
}

fn user(id: &str, name: &str, role: UserRole) -> RequestUser {
    RequestUser {
        id: id.into(),
        name: name.into(),
        role,
        project_scope: None,
    }
}

fn karol() -> RequestUser {
    user("uK", "Karol Kowalski", UserRole::Member)
}
fn ola() -> RequestUser {
    user("uO", "Ola", UserRole::Member)
}
fn boss() -> RequestUser {
    user("uB", "Boss", UserRole::Admin)
}

/// Project p1 with the agents `a1` (claude-code-3f2a/sub-1, the actor) and `a2` (reviewer), the users Karol Kowalski,
/// Ola and Boss (admin) and the task t1 "Fix login".
async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    db.migrate().await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let svc = Arc::new(CommentsService::build(&Services::new(ctx.clone())));
    for sql in [
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'demo', 't', 't')",
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES \
         ('a1', 'claude-code-3f2a/sub-1', 'p1', 't', 't'), ('a2', 'reviewer', 'p1', 't', 't')",
        "INSERT INTO users (id, name, token_hash, role, created_at) VALUES \
         ('uK', 'Karol Kowalski', 'h1', 'member', 't'), ('uO', 'Ola', 'h2', 'member', 't'), ('uB', 'Boss', 'h3', 'admin', 't')",
        "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t1', 'p1', 'Fix login', 't', 't')",
    ] {
        exec(&ctx, sql).await;
    }
    Fx {
        ctx,
        svc,
        events,
        actor: Actor::agent("a1"),
    }
}

fn input(body: &str) -> AddCommentInput {
    AddCommentInput {
        body: body.into(),
        parent_comment_id: None,
    }
}

fn reply(body: &str, parent: &str) -> AddCommentInput {
    AddCommentInput {
        body: body.into(),
        parent_comment_id: Some(parent.into()),
    }
}

fn edit_input(body: &str) -> EditCommentInput {
    EditCommentInput { body: body.into() }
}

fn query(limit: i64, before: Option<&str>) -> ListCommentsQuery {
    ListCommentsQuery {
        before_id: before.map(String::from),
        limit,
    }
}

fn mref(kind: MentionKind, id: &str, name: &str) -> MentionRef {
    MentionRef {
        kind,
        id: id.into(),
        name: name.into(),
    }
}

async fn as_user<T>(u: &RequestUser, fut: impl Future<Output = T>) -> T {
    run_as_user(Some(u.clone()), fut).await
}

impl Fx {
    async fn add(&self, body: &str) -> Comment {
        self.svc
            .add("t1", &input(body), &self.actor)
            .await
            .unwrap()
            .comment
    }

    async fn add_as(&self, u: &RequestUser, input: AddCommentInput) -> Comment {
        as_user(u, self.svc.add("t1", &input, &Actor::default()))
            .await
            .unwrap()
            .comment
    }

    /// `commentActivity`: the `comment.*` activity of p1, oldest first, as `(type, payload)`.
    async fn activity(&self) -> Vec<(String, Value)> {
        let r: Vec<(String, String)> = rows(
            &self.ctx,
            "SELECT type, payload::text FROM activity WHERE project_id = 'p1' AND type LIKE 'comment.%' ORDER BY rowid",
        )
        .await;
        r.into_iter()
            .map(|(t, p)| (t, serde_json::from_str(&p).unwrap()))
            .collect()
    }

    fn changed(&self) -> Vec<ServerEvent> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.r#type == ServerEventType::CommentChanged)
            .cloned()
            .collect()
    }

    fn clear_events(&self) {
        self.events.lock().unwrap().clear();
    }

    async fn mention_rows(&self, id: &str) -> Vec<(String, String, String)> {
        rows(
            &self.ctx,
            &format!("SELECT target_kind, target_id, target_name FROM comment_mentions WHERE comment_id = '{id}' ORDER BY rowid"),
        )
        .await
    }

    async fn dms(&self) -> Vec<MessagesRow> {
        rows(
            &self.ctx,
            "SELECT * FROM messages WHERE project_id = 'p1' ORDER BY seq",
        )
        .await
    }

    async fn list(&self, q: &ListCommentsQuery) -> Result<CommentsPage, AwmError> {
        self.svc.list("t1", q, &Actor::default()).await
    }
}

// Ported from comments.test.ts "adds a comment as an agent or a human, with author columns, no updatedAt bump and one comment.changed"
#[tokio::test]
async fn adds_a_comment_as_an_agent_or_a_human() {
    let f = fx().await;
    let r = f
        .svc
        .add("t1", &input("Looks good"), &f.actor)
        .await
        .unwrap();
    let c = r.comment;
    assert_eq!(c.task_id, "t1");
    assert_eq!(c.body, "Looks good");
    assert_eq!(c.agent_id.as_deref(), Some("a1"));
    assert_eq!(c.agent_name.as_deref(), Some("claude-code-3f2a/sub-1"));
    assert_eq!(
        (c.user_id, c.user_name, c.edited_at, c.deleted_at),
        (None, None, None, None)
    );
    assert!(c.mentions.is_empty() && c.reactions.is_empty());
    assert!(r.unresolved_mentions.is_empty());
    assert_eq!(f.changed(), vec![changed_event("p1", "t1")]);

    let human = f.add_as(&karol(), input("Thanks")).await;
    assert_eq!(human.agent_id, None);
    assert_eq!(human.agent_name, None);
    assert_eq!(human.user_id.as_deref(), Some("uK"));
    assert_eq!(human.user_name.as_deref(), Some("Karol Kowalski"));
    assert_eq!(f.changed().len(), 2);
    let updated: Vec<(String,)> =
        rows(&f.ctx, "SELECT updated_at FROM tasks WHERE id = 't1'").await;
    assert_eq!(updated[0].0, "t");
    let c1 = &c.id;
    assert_eq!(
        f.activity().await,
        vec![
            (
                "comment.added".to_string(),
                json!({"commentId": c1, "excerpt": "Looks good", "mentions": []})
            ),
            (
                "comment.added".to_string(),
                json!({"commentId": human.id, "excerpt": "Thanks", "mentions": []})
            ),
        ]
    );
    // JSON key order is part of the stored row.
    let raw: Vec<(String,)> = rows(
        &f.ctx,
        "SELECT payload::text FROM activity WHERE type = 'comment.added' ORDER BY rowid LIMIT 1",
    )
    .await;
    crate::assert_stored_eq!(
        raw[0].0,
        format!(r#"{{"commentId":"{c1}","excerpt":"Looks good","mentions":[]}}"#)
    );
}

// Ported from comments.test.ts "lists newest first with deleted placeholders, pages by beforeId and counts not-deleted ones"
#[tokio::test]
async fn lists_newest_first_with_placeholders_and_pages_by_before_id() {
    let f = fx().await;
    let mut ids = Vec::new();
    for i in 0..5 {
        ids.push(f.add(&format!("c{i}")).await.id);
    }
    f.svc.remove(&ids[2], &f.actor).await.unwrap();
    let first = f.list(&query(2, None)).await.unwrap();
    assert_eq!(first.total, 4);
    let bodies: Vec<&str> = first.comments.iter().map(|c| c.body.as_str()).collect();
    assert_eq!(bodies, ["c4", "c3"]);
    let second = f
        .list(&query(2, Some(&first.comments[1].id)))
        .await
        .unwrap();
    let got: Vec<(String, String, bool)> = second
        .comments
        .iter()
        .map(|c| (c.id.clone(), c.body.clone(), c.deleted_at.is_some()))
        .collect();
    assert_eq!(
        got,
        vec![
            (ids[2].clone(), String::new(), true),
            (ids[1].clone(), "c1".to_string(), false)
        ]
    );
    assert!(
        f.list(&query(50, Some(&ids[0])))
            .await
            .unwrap()
            .comments
            .is_empty()
    );
    assert_eq!(
        f.list(&query(50, Some("nope"))).await.unwrap_err(),
        AwmError::not_found("Comment", "nope", None)
    );
}

// Ported from comments.test.ts "embeds the newest not-deleted comments oldest first in TaskDetail"
#[tokio::test]
async fn embeds_the_newest_comments_oldest_first_in_task_detail() {
    let f = fx().await;
    assert_eq!(f.svc.for_detail("t1").await.unwrap(), (vec![], 0));
    let mut ids = Vec::new();
    for i in 0..COMMENTS_IN_DETAIL + 2 {
        ids.push(f.add(&format!("c{i}")).await.id);
    }
    f.svc.remove(ids.last().unwrap(), &f.actor).await.unwrap();
    let (comments, total) = f.svc.for_detail("t1").await.unwrap();
    assert_eq!(total as usize, COMMENTS_IN_DETAIL + 1);
    let bodies: Vec<String> = comments.into_iter().map(|c| c.body).collect();
    let want: Vec<String> = (0..COMMENTS_IN_DETAIL)
        .map(|i| format!("c{}", i + 1))
        .collect();
    assert_eq!(bodies, want);
}

// Ported from comments.test.ts "resolves mentions of users and agents (spaces, slashes, same name, email, code), drops the author"
#[tokio::test]
async fn resolves_mentions_of_users_and_agents_and_drops_the_author() {
    let f = fx().await;
    exec(
        &f.ctx,
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a3', 'Ola', 'p1', 't', 't')",
    )
    .await;
    let body = "@Karol Kowalski, ping @claude-code-3f2a/sub-1 and @reviewer. Also @ola; mail a@reviewer.com, `@Boss` and @nobody!";
    let r = f.svc.add("t1", &input(body), &f.actor).await.unwrap();
    let want = vec![
        mref(MentionKind::User, "uK", "Karol Kowalski"),
        mref(MentionKind::Agent, "a2", "reviewer"),
        mref(MentionKind::User, "uO", "Ola"),
        mref(MentionKind::Agent, "a3", "Ola"),
    ];
    assert_eq!(r.comment.mentions, want);
    assert_eq!(r.unresolved_mentions, ["@nobody"]);
    assert_eq!(f.mention_rows(&r.comment.id).await.len(), 4);
    assert_eq!(
        f.list(&query(50, None)).await.unwrap().comments[0].mentions,
        want
    );

    let act = f.activity().await;
    let payload = json!({"commentId": r.comment.id, "excerpt": comment_excerpt(body, COMMENT_EXCERPT_MAX), "mentions": want});
    assert_eq!(act[0], ("comment.added".to_string(), payload.clone()));
    assert_eq!(act[1], ("comment.mentioned".to_string(), payload));
}

// Ported from comments.test.ts "skips removed agents, deactivated users and users who cannot see the project"
#[tokio::test]
async fn skips_removed_agents_deactivated_users_and_users_who_cannot_see_the_project() {
    let f = fx().await;
    exec(
        &f.ctx,
        "UPDATE users SET deactivated_at = 't' WHERE id = 'uO'",
    )
    .await;
    exec(
        &f.ctx,
        "UPDATE agents SET removed_at = '2020-01-01T00:00:00.000Z' WHERE id = 'a2'",
    )
    .await;
    exec(
        &f.ctx,
        "UPDATE projects SET visibility = 'restricted' WHERE id = 'p1'",
    )
    .await;
    let r = f
        .svc
        .add(
            "t1",
            &input("@Ola @reviewer @Karol Kowalski @Boss"),
            &f.actor,
        )
        .await
        .unwrap();
    let names: Vec<&str> = r.comment.mentions.iter().map(|m| m.name.as_str()).collect();
    assert_eq!(names, ["Boss"]);
    assert_eq!(r.unresolved_mentions, ["@Ola", "@reviewer", "@Karol"]);
    let ms = f.svc.mentionables("p1").await.unwrap();
    let names: Vec<&str> = ms.iter().map(|m| m.mention.name.as_str()).collect();
    assert_eq!(names, ["Boss", "claude-code-3f2a/sub-1"]);
}

// Ported from comments.test.ts "records a hinted comment.mentioned with the excerpt and the mentioned user ids"
#[tokio::test]
async fn records_a_hinted_comment_mentioned() {
    let f = fx().await;
    let long = format!("@Karol Kowalski @reviewer {}", "x".repeat(400));
    f.svc.add("t1", &input(&long), &f.actor).await.unwrap();
    let hints: Vec<ActivityHintOf> = f
        .events
        .lock()
        .unwrap()
        .iter()
        .filter(|e| e.r#type == ServerEventType::ActivityAdded)
        .filter_map(|e| e.activity.clone())
        .collect();
    let mentioned: Vec<&ActivityHintOf> = hints
        .iter()
        .filter(|h| h.r#type == ActivityType::CommentMentioned)
        .collect();
    assert_eq!(mentioned.len(), 1);
    let h = mentioned[0];
    assert_eq!(h.mentioned_user_ids, Some(vec!["uK".to_string()]));
    let want = comment_excerpt(&long, COMMENT_EXCERPT_MAX);
    assert_eq!(h.comment.as_deref(), Some(want.as_str()));
    assert_eq!(want.encode_utf16().count(), COMMENT_EXCERPT_MAX);
    assert_eq!(h.title.as_deref(), Some("Fix login"));
    assert!(!hints.iter().any(|h| h.r#type == ActivityType::CommentAdded));
}

type ActivityHintOf = awm_shared::model_d::ActivityHint;

// Ported from comments.test.ts "sends each mentioned agent one direct message from the author, never to the author itself"
#[tokio::test]
async fn sends_each_mentioned_agent_one_direct_message_from_the_author() {
    let f = fx().await;
    let body = "@reviewer please check, @reviewer! and me @claude-code-3f2a/sub-1";
    f.svc.add("t1", &input(body), &f.actor).await.unwrap();
    let dms = f.dms().await;
    assert_eq!(dms.len(), 1);
    assert_eq!(dms[0].from_agent_id.as_deref(), Some("a1"));
    assert_eq!(dms[0].to_agent_id.as_deref(), Some("a2"));
    let root = f.list(&query(50, None)).await.unwrap().comments[0]
        .id
        .clone();
    assert_eq!(
        dms[0].text,
        mention_message_text("claude-code-3f2a/sub-1", "t1", "Fix login", body, &root)
    );
    assert!(dms[0].text.starts_with(
        "You were mentioned by claude-code-3f2a/sub-1 in a comment on task #t1 \"Fix login\": @reviewer please check"
    ));
    assert!(dms[0].text.ends_with(&format!(
        "Reply with add_comment (taskId t1, replyTo {root}); list_comments shows the thread."
    )));

    // A human author: null sender, both agents notified.
    f.add_as(&karol(), input("@reviewer and @claude-code-3f2a/sub-1"))
        .await;
    let human: Vec<MessagesRow> = f
        .dms()
        .await
        .into_iter()
        .filter(|m| m.from_agent_id.is_none())
        .collect();
    let mut to: Vec<String> = human.iter().filter_map(|m| m.to_agent_id.clone()).collect();
    to.sort();
    assert_eq!(to, ["a1", "a2"]);
    assert!(
        human[0]
            .text
            .starts_with("You were mentioned by Karol Kowalski ")
    );
    assert_eq!(human[0].from_name.as_deref(), Some("Karol Kowalski"));
    assert_eq!(human[0].from_user_id.as_deref(), Some("uK"));
    assert!(
        mention_message_text("a", "t", "T", &"y".repeat(5000), "c")
            .encode_utf16()
            .count()
            <= 2000
    );
    // Each DM leaves a message.posted row, like `messages.post`.
    let posted: Vec<(String,)> = rows(
        &f.ctx,
        "SELECT payload::text FROM activity WHERE type = 'message.posted' ORDER BY rowid LIMIT 1",
    )
    .await;
    // `jsonb` does not keep the order of object keys.
    if !crate::on_pg() {
        assert!(posted[0].0.starts_with(r#"{"messageId":""#));
    }
}

// Ported from comments.test.ts "adds one-level replies to a top-level comment of the same task; the DM names the thread root"
#[tokio::test]
async fn adds_one_level_replies_and_the_dm_names_the_thread_root() {
    let f = fx().await;
    exec(&f.ctx, "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t2', 'p1', 'Other', 't', 't')").await;
    let root = f.add_as(&karol(), input("Question")).await;
    assert_eq!(root.parent_comment_id, None);
    let r = f
        .svc
        .add("t1", &reply("Answer", &root.id), &f.actor)
        .await
        .unwrap()
        .comment;
    assert_eq!(r.parent_comment_id.as_deref(), Some(root.id.as_str()));
    let parents: Vec<Option<String>> = f
        .list(&query(50, None))
        .await
        .unwrap()
        .comments
        .into_iter()
        .map(|c| c.parent_comment_id)
        .collect();
    assert_eq!(parents, vec![Some(root.id.clone()), None]);
    assert_eq!(
        f.activity().await.last().unwrap(),
        &(
            "comment.added".to_string(),
            json!({"commentId": r.id, "excerpt": "Answer", "mentions": [], "parentCommentId": root.id})
        )
    );

    // A mention inside a reply: the DM asks to reply to the root.
    f.add_as(&karol(), reply("@reviewer see", &root.id)).await;
    let dm = f
        .dms()
        .await
        .into_iter()
        .find(|m| m.to_agent_id.as_deref() == Some("a2"))
        .unwrap();
    assert!(dm.text.contains(&format!("replyTo {})", root.id)));

    // Deeper, cross-task, deleted and unknown parents are refused.
    let err = f
        .svc
        .add("t1", &reply("x", &r.id), &f.actor)
        .await
        .unwrap_err();
    assert_eq!(
        err,
        AwmError::Conflict(format!(
            "Comment {} is a reply; reply to its thread {} instead",
            r.id, root.id
        ))
    );
    let err = f
        .svc
        .add("t2", &reply("x", &root.id), &f.actor)
        .await
        .unwrap_err();
    assert_eq!(
        err,
        AwmError::Conflict("replyTo must be a comment of the same task".into())
    );
    let err = f
        .svc
        .add("t1", &reply("x", "nope"), &f.actor)
        .await
        .unwrap_err();
    assert_eq!(err, AwmError::not_found("Comment", "nope", None));
    as_user(&karol(), f.svc.remove(&root.id, &Actor::default()))
        .await
        .unwrap();
    let err = f
        .svc
        .add("t1", &reply("x", &root.id), &f.actor)
        .await
        .unwrap_err();
    assert_eq!(
        err,
        AwmError::Conflict("Cannot reply to a deleted comment".into())
    );
}

// Ported from comments.test.ts "edits own comments only, notifies only added mentions and keeps removed mention rows"
#[tokio::test]
async fn edits_own_comments_only_and_notifies_only_added_mentions() {
    let f = fx().await;
    let c = f.add("hi @reviewer").await;
    f.clear_events();
    assert_eq!(f.dms().await.len(), 1);

    let not_author = AwmError::Conflict("Only the author can edit a comment".into());
    assert_eq!(
        f.svc
            .edit(&c.id, &edit_input("x"), &Actor::agent("a2"))
            .await
            .unwrap_err(),
        not_author
    );
    assert_eq!(
        as_user(
            &karol(),
            f.svc.edit(&c.id, &edit_input("x"), &Actor::default())
        )
        .await
        .unwrap_err(),
        not_author
    );

    let body = "hi @Karol Kowalski (was @reviewer)";
    let edited = f
        .svc
        .edit(&c.id, &edit_input(body), &f.actor)
        .await
        .unwrap();
    assert_eq!(edited.body, body);
    assert!(edited.edited_at.is_some());
    assert_eq!(f.dms().await.len(), 1);
    assert_eq!(f.changed().len(), 1);
    let karol_ref = json!([{"kind": "user", "id": "uK", "name": "Karol Kowalski"}]);
    let act = f.activity().await;
    assert_eq!(
        act[act.len() - 2..],
        [
            (
                "comment.edited".to_string(),
                json!({"commentId": c.id, "excerpt": body, "addedMentions": karol_ref})
            ),
            (
                "comment.mentioned".to_string(),
                json!({"commentId": c.id, "excerpt": body, "mentions": karol_ref})
            ),
        ]
    );

    f.svc
        .edit(&c.id, &edit_input("no mentions now"), &f.actor)
        .await
        .unwrap();
    assert_eq!(f.mention_rows(&c.id).await.len(), 2);
    assert_eq!(
        f.activity().await.last().unwrap(),
        &(
            "comment.edited".to_string(),
            json!({"commentId": c.id, "excerpt": "no mentions now", "addedMentions": []})
        )
    );
    // An unchanged body is a no-op.
    let n = f.activity().await.len();
    f.svc
        .edit(&c.id, &edit_input("no mentions now"), &f.actor)
        .await
        .unwrap();
    assert_eq!(f.activity().await.len(), n);

    // Humans edit their own; the anonymous owner is its own author.
    let mine = f.add_as(&karol(), input("a")).await;
    assert_eq!(
        as_user(
            &karol(),
            f.svc.edit(&mine.id, &edit_input("b"), &Actor::default())
        )
        .await
        .unwrap()
        .body,
        "b"
    );
    assert!(matches!(
        f.svc
            .edit(&mine.id, &edit_input("c"), &Actor::default())
            .await,
        Err(AwmError::Conflict(_))
    ));
    assert!(matches!(
        f.svc.edit(&mine.id, &edit_input("c"), &f.actor).await,
        Err(AwmError::Conflict(_))
    ));
    let anon = f
        .svc
        .add("t1", &input("anon"), &Actor::default())
        .await
        .unwrap()
        .comment;
    assert_eq!(
        f.svc
            .edit(&anon.id, &edit_input("anon 2"), &Actor::default())
            .await
            .unwrap()
            .body,
        "anon 2"
    );
    assert_eq!(
        f.svc
            .edit("nope", &edit_input("x"), &f.actor)
            .await
            .unwrap_err(),
        AwmError::not_found("Comment", "nope", None)
    );
}

// Ported from comments.test.ts "lets the anonymous local owner delete any human comment as admin"
#[tokio::test]
async fn lets_the_anonymous_local_owner_delete_any_human_comment_as_admin() {
    let f = fx().await;
    let c = f.add_as(&karol(), input("hi")).await;
    assert!(
        f.svc
            .remove(&c.id, &Actor::default())
            .await
            .unwrap()
            .deleted_at
            .is_some()
    );
    assert_eq!(
        f.activity().await.last().unwrap(),
        &(
            "comment.deleted".to_string(),
            json!({"commentId": c.id, "byAdmin": true})
        )
    );
    let by_agent = f.add("bot").await;
    assert!(matches!(
        f.svc
            .remove(&by_agent.id, &Actor::agent("someone-else"))
            .await,
        Err(AwmError::Conflict(_))
    ));
}

// Ported from comments.test.ts "deletes softly by the author or an admin, then refuses edits; a second delete is a no-op"
#[tokio::test]
async fn deletes_softly_by_the_author_or_an_admin() {
    let f = fx().await;
    let c = f.add("hello @reviewer").await;
    assert_eq!(
        f.svc.remove(&c.id, &Actor::agent("a2")).await.unwrap_err(),
        AwmError::Conflict("Only the author or an admin can delete a comment".into())
    );
    assert!(matches!(
        as_user(&ola(), f.svc.remove(&c.id, &Actor::default())).await,
        Err(AwmError::Conflict(_))
    ));
    f.clear_events();
    let removed = as_user(&boss(), f.svc.remove(&c.id, &Actor::default()))
        .await
        .unwrap();
    assert_eq!(removed.body, "");
    assert!(removed.mentions.is_empty());
    assert!(removed.deleted_at.is_some());
    assert_eq!(f.mention_rows(&c.id).await.len(), 1);
    assert_eq!(f.changed().len(), 1);
    assert_eq!(
        f.activity().await.last().unwrap(),
        &(
            "comment.deleted".to_string(),
            json!({"commentId": c.id, "byAdmin": true})
        )
    );
    assert_eq!(
        f.svc
            .edit(&c.id, &edit_input("x"), &f.actor)
            .await
            .unwrap_err(),
        AwmError::Conflict("Comment is deleted".into())
    );

    let n = f.activity().await.len();
    f.svc.remove(&c.id, &f.actor).await.unwrap();
    assert_eq!(f.activity().await.len(), n);

    let own = f.add("mine").await;
    f.svc.remove(&own.id, &f.actor).await.unwrap();
    assert_eq!(
        f.activity().await.last().unwrap(),
        &(
            "comment.deleted".to_string(),
            json!({"commentId": own.id, "byAdmin": false})
        )
    );
    let got = f.svc.get(&own.id).await.unwrap();
    assert_eq!(got.body, "");
    assert!(got.mentions.is_empty());
}

// Ported from comments.test.ts "answers 404 for a trashed or unknown task"
#[tokio::test]
async fn answers_404_for_a_trashed_or_unknown_task() {
    let f = fx().await;
    let c = f.add("x").await;
    exec(&f.ctx, "UPDATE tasks SET deleted_at = 't' WHERE id = 't1'").await;
    let hint = AwmError::not_found("Task", "t1", Some(DELETED_TASK_HINT));
    assert_eq!(
        f.svc.add("t1", &input("y"), &f.actor).await.unwrap_err(),
        hint
    );
    assert_eq!(f.list(&query(50, None)).await.unwrap_err(), hint);
    assert_eq!(
        f.svc
            .edit(&c.id, &edit_input("z"), &f.actor)
            .await
            .unwrap_err(),
        hint
    );
    assert_eq!(f.svc.remove(&c.id, &f.actor).await.unwrap_err(), hint);
    assert_eq!(
        f.svc.add("nope", &input("y"), &f.actor).await.unwrap_err(),
        AwmError::not_found("Task", "nope", None)
    );
    // The trash view still embeds them.
    assert_eq!(f.svc.for_detail("t1").await.unwrap().1, 1);
}

// Ported from comments.test.ts "lists mentionables: active users then agents, live first, with details"
#[tokio::test]
async fn lists_mentionables_users_then_agents_live_first() {
    let f = fx().await;
    exec(
        &f.ctx,
        "UPDATE agents SET stale_at = '2020-01-01T00:00:00.000Z' WHERE id = 'a1'",
    )
    .await;
    let got: Vec<(MentionKind, String, Option<String>)> = f
        .svc
        .mentionables("p1")
        .await
        .unwrap()
        .into_iter()
        .map(|m| (m.mention.kind, m.mention.name, m.detail))
        .collect();
    let s = |x: &str| Some(x.to_string());
    assert_eq!(
        got,
        vec![
            (MentionKind::User, "Boss".into(), s("admin")),
            (MentionKind::User, "Karol Kowalski".into(), s("member")),
            (MentionKind::User, "Ola".into(), s("member")),
            (MentionKind::Agent, "reviewer".into(), None),
            (
                MentionKind::Agent,
                "claude-code-3f2a/sub-1".into(),
                s("stale")
            ),
        ]
    );
    assert_eq!(
        f.svc.mentionables("nope").await.unwrap_err(),
        AwmError::not_found("Project", "nope", None)
    );
}

// Ported from project-import.test.ts (import path): no mentions, no activity, one comment.changed.
#[tokio::test]
async fn import_many_inserts_in_order_without_mentions_or_activity() {
    let f = fx().await;
    let bodies = vec!["@reviewer one".to_string(), "two".to_string()];
    assert_eq!(f.svc.import_many("t1", &[], &f.actor).await.unwrap(), 0);
    assert_eq!(f.svc.import_many("t1", &bodies, &f.actor).await.unwrap(), 2);
    let page = f.list(&query(50, None)).await.unwrap();
    let got: Vec<&str> = page
        .comments
        .iter()
        .rev()
        .map(|c| c.body.as_str())
        .collect();
    assert_eq!(got, ["@reviewer one", "two"]);
    assert!(f.activity().await.is_empty());
    assert!(f.dms().await.is_empty());
    assert_eq!(f.changed().len(), 1);
}

// Ported from comments.test.ts (`commentExcerpt`, `mentionMessageText` helpers).
#[test]
fn excerpt_collapses_whitespace_and_cuts_with_an_ellipsis() {
    assert_eq!(comment_excerpt("  a \n\t b  ", 200), "a b");
    let cut = comment_excerpt(&"x".repeat(300), COMMENT_EXCERPT_MAX);
    assert_eq!(cut.encode_utf16().count(), COMMENT_EXCERPT_MAX);
    assert!(cut.ends_with('…'));
}
