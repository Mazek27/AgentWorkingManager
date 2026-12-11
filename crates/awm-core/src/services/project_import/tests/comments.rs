//! Ported from `projectImport comments` of `project-import.test.ts`: the importer is the comment author, imported
//! comments cause no mentions, no `comment.*` activity and no DMs, and `project.imported` counts them only when present.

use super::*;
use awm_db::sqlx::{AssertSqlSafe, Row};

async fn count(ctx: &ServiceContext, sql: &str) -> i64 {
    awm_db::sqlx::query(AssertSqlSafe(sql.to_string()))
        .fetch_one(ctx.db.pool())
        .await
        .unwrap()
        .get(0)
}

#[tokio::test]
async fn imported_comments_are_quiet_and_counted() {
    let (ctx, svc) = open().await;
    let reg = svc
        .get::<AgentsService>()
        .register(
            serde_json::from_value(json!({"name": "importer", "project": "target"})).unwrap(),
            Default::default(),
        )
        .await
        .unwrap();
    let pid = reg.project.id;
    let actor = Actor::agent(reg.agent.id);
    let file = envelope(json!([{
        "ref": "a", "title": "A", "status": "todo",
        "comments": [
            {"body": "first", "author": "alice", "createdAt": "2026-03-04T23:59:00.000Z"},
            {"body": "second @bobby", "author": "alice", "createdAt": "2026-03-05T10:00:00.000Z"}
        ]
    }]));
    let dms = count(&ctx, "select count(*) from messages").await;
    let res = svc
        .get::<ProjectImportService>()
        .run(&pid, &req("awm-json", file, false), &actor)
        .await
        .unwrap();
    assert!(res.ok);
    let bodies: Vec<String> = awm_db::sqlx::query("select body from task_comments order by rowid")
        .fetch_all(ctx.db.pool())
        .await
        .unwrap()
        .iter()
        .map(|r| r.get(0))
        .collect();
    assert_eq!(
        bodies,
        [
            "**alice, 2026-03-04:**\n\nfirst",
            "**alice, 2026-03-05:**\n\nsecond @bobby"
        ]
    );
    assert_eq!(
        count(&ctx, "select count(*) from comment_mentions").await,
        0
    );
    assert_eq!(
        count(
            &ctx,
            "select count(*) from activity where type like 'comment.%'"
        )
        .await,
        0
    );
    assert_eq!(count(&ctx, "select count(*) from messages").await, dms);
    let payload =
        awm_db::sqlx::query("select payload from activity where type = 'project.imported'")
            .fetch_one(ctx.db.pool())
            .await
            .unwrap()
            .get::<String, _>(0);
    assert_eq!(
        serde_json::from_str::<Value>(&payload).unwrap()["comments"],
        2
    );

    // no comments: the key is absent
    let plain = envelope(json!([{"ref": "a", "title": "B", "status": "todo"}]));
    svc.get::<ProjectImportService>()
        .run(&pid, &req("awm-json", plain, false), &actor)
        .await
        .unwrap();
    let last = awm_db::sqlx::query(
        "select payload from activity where type = 'project.imported' order by rowid desc",
    )
    .fetch_one(ctx.db.pool())
    .await
    .unwrap()
    .get::<String, _>(0);
    assert!(
        serde_json::from_str::<Value>(&last)
            .unwrap()
            .get("comments")
            .is_none()
    );
}
