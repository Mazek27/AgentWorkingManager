//! Ported from `reactions.test.ts`. The comments service is not ported yet: comments are plain `INSERT`s, and the
//! "comments.list / tasks.get embed the reactions" checks use [`ReactionsService::summaries`] (what comments.ts calls).

use super::*;
use crate::events::EventBus;
use crate::services::agents::RegisterOptions;
use crate::services::messages::{MessagesService, PostOptions};
use crate::services::request_user::{RequestUser, run_as_user};
use awm_db::Db;
use awm_shared::model_d::UserRole;
use serde_json::Value;
use std::sync::Mutex;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<ReactionsService>,
    agents: Arc<AgentsService>,
    messages: Arc<MessagesService>,
    activity: Arc<ActivityService>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

struct Setup {
    agent: String,
    bot2: String,
    outsider: String,
    project: String,
    task: String,
    comment: String,
}

fn karol() -> RequestUser {
    RequestUser {
        id: "u-karol".into(),
        name: "Karol".into(),
        role: UserRole::Member,
        project_scope: None,
    }
}

async fn fx() -> (Fx, Setup) {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let services = Services::new(ctx.clone()).start();
    let f = Fx {
        svc: services.get::<ReactionsService>(),
        agents: services.get::<AgentsService>(),
        messages: services.get::<MessagesService>(),
        activity: services.get::<ActivityService>(),
        ctx,
        events,
    };
    let (agent, project) = f.register("main", "demo").await;
    let (bot2, _) = f.register("reviewer", "demo").await;
    let (outsider, _) = f.register("stranger", "other").await;
    f.sql("INSERT INTO users (id, name, token_hash, role, created_at) VALUES ('u-karol', 'Karol', 'h', 'member', 't')")
        .await;
    f.sql(&format!(
        "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t1', '{project}', 'Fix login', 't', 't')"
    ))
    .await;
    f.sql("INSERT INTO task_comments (id, task_id, body, user_id, user_name, created_at) VALUES ('c1', 't1', 'Hello', 'u-karol', 'Karol', 't')")
        .await;
    f.events.lock().unwrap().clear();
    let st = Setup {
        agent,
        bot2,
        outsider,
        project,
        task: "t1".into(),
        comment: "c1".into(),
    };
    (f, st)
}

impl Fx {
    async fn sql(&self, q: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(q.to_string()))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn register(&self, name: &str, project: &str) -> (String, String) {
        let r = self
            .agents
            .register(
                serde_json::from_value(json!({"name": name, "project": project})).unwrap(),
                RegisterOptions::default(),
            )
            .await
            .unwrap();
        (r.agent.id, r.project.id)
    }

    async fn toggle(
        &self,
        kind: ReactionTargetKind,
        id: &str,
        emoji: ReactionEmoji,
        actor: &Actor,
    ) -> Result<ReactResult, AwmError> {
        self.svc.toggle(kind, id, emoji, actor).await
    }

    async fn as_karol(
        &self,
        kind: ReactionTargetKind,
        id: &str,
        emoji: ReactionEmoji,
    ) -> Result<ReactResult, AwmError> {
        let (svc, id) = (self.svc.clone(), id.to_string());
        run_as_user(Some(karol()), async move {
            svc.toggle(kind, &id, emoji, &Actor::default()).await
        })
        .await
    }

    async fn post(&self, project: &str, text: &str, from: &str, to: Option<&str>) -> String {
        let mut v = json!({"projectId": project, "text": text});
        if let Some(t) = to {
            v["toAgentId"] = json!(t);
        }
        self.messages
            .post(
                serde_json::from_value(v).unwrap(),
                &Actor::agent(from),
                PostOptions::default(),
            )
            .await
            .unwrap()
            .id
    }

    /// `[taskId, agentId, payload]` of the project's `reaction.toggled` rows, oldest first.
    async fn reaction_activity(
        &self,
        project: &str,
    ) -> Vec<(Option<String>, Option<String>, Value)> {
        let mut rows = self
            .activity
            .list_for_project(project, 100, None)
            .await
            .unwrap()
            .into_iter()
            .filter(|a| a.activity_type == ActivityType::ReactionToggled)
            .map(|a| {
                (
                    a.task_id,
                    a.agent_id,
                    Value::Object(a.payload.into_iter().collect()),
                )
            })
            .collect::<Vec<_>>();
        rows.reverse();
        rows
    }

    fn count(&self, t: ServerEventType) -> usize {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.r#type == t)
            .count()
    }
}

fn sum(emoji: ReactionEmoji, count: i64, mine: bool, by: &[&str]) -> ReactionSummary {
    ReactionSummary {
        emoji,
        count,
        mine,
        by: by.iter().map(|s| s.to_string()).collect(),
    }
}

const COMMENT: ReactionTargetKind = ReactionTargetKind::Comment;
const MESSAGE: ReactionTargetKind = ReactionTargetKind::Message;

// Ported from reactions.test.ts "toggles a reaction on a comment per author, with counts, mine, names, activity and comment.changed"
#[tokio::test]
async fn toggles_a_reaction_on_a_comment_per_author() {
    let (f, st) = fx().await;
    let first = f
        .toggle(
            COMMENT,
            &st.comment,
            ReactionEmoji::ThumbsUp,
            &Actor::agent(&st.agent),
        )
        .await
        .unwrap();
    assert_eq!(
        first,
        ReactResult {
            target_kind: COMMENT,
            target_id: st.comment.clone(),
            emoji: ReactionEmoji::ThumbsUp,
            added: true,
            reactions: vec![sum(ReactionEmoji::ThumbsUp, 1, true, &["main"])],
        }
    );
    f.toggle(
        COMMENT,
        &st.comment,
        ReactionEmoji::ThumbsUp,
        &Actor::agent(&st.bot2),
    )
    .await
    .unwrap();
    f.as_karol(COMMENT, &st.comment, ReactionEmoji::Eyes)
        .await
        .unwrap();

    // Karol's view: two thumbs-up (not his), his eyes; emoji order follows REACTION_EMOJIS.
    let ids = [st.comment.clone()];
    let svc = f.svc.clone();
    let seen = run_as_user(Some(karol()), async {
        svc.summaries(COMMENT, &ids, &viewer_of(&Actor::default()))
            .await
            .unwrap()
    })
    .await;
    assert_eq!(
        seen[&st.comment],
        vec![
            sum(ReactionEmoji::ThumbsUp, 2, false, &["main", "reviewer"]),
            sum(ReactionEmoji::Eyes, 1, true, &["Karol"]),
        ]
    );
    // An agent's view (MCP passes the actor).
    let agent_view = f
        .svc
        .summaries(COMMENT, &ids, &viewer_of(&Actor::agent(&st.bot2)))
        .await
        .unwrap();
    assert!(agent_view[&st.comment][0].mine);

    // Toggle again removes.
    let removed = f
        .toggle(
            COMMENT,
            &st.comment,
            ReactionEmoji::ThumbsUp,
            &Actor::agent(&st.agent),
        )
        .await
        .unwrap();
    assert!(!removed.added);
    assert_eq!(
        removed.reactions,
        vec![
            sum(ReactionEmoji::ThumbsUp, 1, false, &["reviewer"]),
            sum(ReactionEmoji::Eyes, 1, false, &["Karol"]),
        ]
    );

    let payload = |emoji: &str, added: bool| json!({"targetKind": "comment", "targetId": st.comment, "emoji": emoji, "added": added});
    assert_eq!(
        f.reaction_activity(&st.project).await,
        vec![
            (
                Some(st.task.clone()),
                Some(st.agent.clone()),
                payload("👍", true)
            ),
            (
                Some(st.task.clone()),
                Some(st.bot2.clone()),
                payload("👍", true)
            ),
            (Some(st.task.clone()), None, payload("👀", true)),
            (
                Some(st.task.clone()),
                Some(st.agent.clone()),
                payload("👍", false)
            ),
        ]
    );
    assert_eq!(f.count(ServerEventType::CommentChanged), 4);
    // the stored payload keeps Node's key order
    let stored: String = awm_db::query_scalar(
        "SELECT payload FROM activity WHERE type = 'reaction.toggled' ORDER BY rowid LIMIT 1",
    )
    .fetch_one(f.ctx.db.pool())
    .await
    .unwrap();
    assert_eq!(
        stored,
        format!(
            "{{\"targetKind\":\"comment\",\"targetId\":\"{}\",\"emoji\":\"👍\",\"added\":true}}",
            st.comment
        )
    );
}

// Ported from reactions.test.ts "reacts on messages (listed with the project messages) and emits message.changed"
#[tokio::test]
async fn reacts_on_messages_and_emits_message_changed() {
    let (f, st) = fx().await;
    let posted = f.post(&st.project, "Merged AWM-1", &st.agent, None).await;
    f.as_karol(MESSAGE, &posted, ReactionEmoji::CheckMark)
        .await
        .unwrap();
    f.toggle(
        MESSAGE,
        &posted,
        ReactionEmoji::CheckMark,
        &Actor::agent(&st.bot2),
    )
    .await
    .unwrap();
    let (msgs, project) = (f.messages.clone(), st.project.clone());
    let listed = run_as_user(Some(karol()), async move {
        msgs.list_for_project(&project, 50).await.unwrap()
    })
    .await
    .remove(0);
    assert_eq!(
        listed.reactions,
        Some(vec![sum(
            ReactionEmoji::CheckMark,
            2,
            true,
            &["Karol", "reviewer"]
        )])
    );
    assert!(f.count(ServerEventType::MessageChanged) >= 2);
    assert_eq!(
        f.reaction_activity(&st.project).await[0],
        (
            None,
            None,
            json!({"targetKind": "message", "targetId": posted, "emoji": "✅", "added": true})
        )
    );
}

// Ported from reactions.test.ts "refuses agents of other projects, direct messages of other agents, deleted comments and unknown targets"
#[tokio::test]
async fn refuses_other_projects_invisible_messages_deleted_comments_and_unknown_targets() {
    let (f, st) = fx().await;
    let e = f
        .toggle(
            COMMENT,
            &st.comment,
            ReactionEmoji::ThumbsUp,
            &Actor::agent(&st.outsider),
        )
        .await
        .unwrap_err();
    assert!(matches!(e, AwmError::Conflict(_)), "{e:?}");
    let dm = f.post(&st.project, "psst", &st.agent, Some(&st.bot2)).await;
    let (third, _) = f.register("third", "demo").await;
    assert_eq!(
        f.toggle(MESSAGE, &dm, ReactionEmoji::ThumbsUp, &Actor::agent(&third))
            .await
            .unwrap_err(),
        AwmError::NotFound(format!("Message not found: {dm}"))
    );
    assert!(
        f.toggle(
            MESSAGE,
            &dm,
            ReactionEmoji::ThumbsUp,
            &Actor::agent(&st.bot2)
        )
        .await
        .unwrap()
        .added
    );
    assert!(matches!(
        f.toggle(
            MESSAGE,
            "nope",
            ReactionEmoji::ThumbsUp,
            &Actor::agent(&st.agent)
        )
        .await,
        Err(AwmError::NotFound(_))
    ));
    // an MCP call without an agent id
    let mcp = Actor {
        via_mcp: true,
        ..Actor::default()
    };
    assert_eq!(
        f.toggle(COMMENT, &st.comment, ReactionEmoji::ThumbsUp, &mcp)
            .await
            .unwrap_err(),
        AwmError::Conflict("react needs your agentId".into())
    );
    f.sql("UPDATE task_comments SET deleted_at = 't' WHERE id = 'c1'")
        .await;
    assert_eq!(
        f.toggle(
            COMMENT,
            &st.comment,
            ReactionEmoji::ThumbsUp,
            &Actor::agent(&st.agent)
        )
        .await
        .unwrap_err(),
        AwmError::Conflict("Comment is deleted".into())
    );
    // a comment of a trashed task is NotFound with the restore hint
    f.sql("UPDATE task_comments SET deleted_at = NULL WHERE id = 'c1'")
        .await;
    f.sql("UPDATE tasks SET deleted_at = 't' WHERE id = 't1'")
        .await;
    assert_eq!(
        f.toggle(
            COMMENT,
            &st.comment,
            ReactionEmoji::ThumbsUp,
            &Actor::agent(&st.agent)
        )
        .await
        .unwrap_err(),
        AwmError::NotFound("Task not found: t1 (deleted; restore_task to undo)".into())
    );
    assert_eq!(
        f.toggle(
            COMMENT,
            "nope",
            ReactionEmoji::ThumbsUp,
            &Actor::agent(&st.agent)
        )
        .await
        .unwrap_err(),
        AwmError::NotFound("Comment not found: nope".into())
    );
}

// Ported from reactions.test.ts "drops the reactions of a deleted message (trigger) and keeps one row per anonymous owner"
#[tokio::test]
async fn deleting_a_message_drops_its_reactions_and_the_anonymous_owner_has_one_row() {
    let (f, st) = fx().await;
    f.toggle(
        COMMENT,
        &st.comment,
        ReactionEmoji::ThumbsDown,
        &Actor::default(),
    )
    .await
    .unwrap();
    assert!(
        !f.toggle(
            COMMENT,
            &st.comment,
            ReactionEmoji::ThumbsDown,
            &Actor::default()
        )
        .await
        .unwrap()
        .added
    );
    let posted = f.post(&st.project, "hi", &st.agent, None).await;
    let r = f
        .toggle(MESSAGE, &posted, ReactionEmoji::Eyes, &Actor::default())
        .await
        .unwrap();
    // an anonymous reaction has no name: shown as "You"
    assert_eq!(
        r.reactions,
        vec![sum(ReactionEmoji::Eyes, 1, true, &["You"])]
    );
    f.sql(&format!("DELETE FROM messages WHERE id = '{posted}'"))
        .await;
    let n: i64 = awm_db::query_scalar("SELECT count(*) FROM reactions")
        .fetch_one(f.ctx.db.pool())
        .await
        .unwrap();
    assert_eq!(n, 0);
}

#[tokio::test]
async fn summaries_map_targets_without_reactions_to_empty_and_cap_the_names() {
    let (f, st) = fx().await;
    for i in 0..12 {
        f.sql(&format!(
            "INSERT INTO reactions (id, project_id, target_kind, target_id, emoji, user_id, name, created_at) \
             VALUES ('r{i}', '{}', 'comment', 'c1', '👍', 'u{i}', 'n{i}', 't{i:02}')",
            st.project
        ))
        .await;
    }
    let ids = [st.comment.clone(), "none".to_string()];
    let m = f
        .svc
        .summaries(COMMENT, &ids, &ReactionViewer::User(Some("u3".into())))
        .await
        .unwrap();
    assert_eq!(m["none"], vec![]);
    let s = &m[&st.comment][0];
    assert_eq!(
        (s.count, s.mine, s.by.len()),
        (12, true, REACTION_NAMES_MAX)
    );
    assert_eq!(s.by[0], "n0");
}
