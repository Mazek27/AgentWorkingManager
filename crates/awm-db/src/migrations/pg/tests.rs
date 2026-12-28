use super::*;
use crate::pgtest::with_pg;
use crate::rows;
use sqlx::Row;
use std::collections::BTreeSet;

#[tokio::test]
async fn pg_runner_applies_once_and_skips_unknown_ids() {
    with_pg(|pool| async move {
        let ids: Vec<&str> = PG_MIGRATIONS.iter().map(|m| m.id).collect();
        // Two servers starting at once.
        let (a, b) = tokio::join!(run_migrations(&pool), run_migrations(&pool));
        let mut ran = a.unwrap();
        ran.extend(b.unwrap());
        // Each of the two may have applied some of them.
        ran.sort();
        assert_eq!(ran, ids);
        assert!(run_migrations(&pool).await.unwrap().is_empty());

        sqlx::query("INSERT INTO _migrations (id, applied_at) VALUES ('9999_newer', 'x')")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(unknown_migrations(&pool).await.unwrap(), ["9999_newer"]);
        assert!(run_migrations(&pool).await.unwrap().is_empty());
    })
    .await;
}

#[tokio::test]
async fn pg_failed_migration_leaves_nothing_behind() {
    with_pg(|pool| async move {
        let list = [PgEntry {
            id: "0001_bad",
            sql: "CREATE TABLE half (id bigint); SELECT nope",
        }];
        run_list(&pool, &list).await.unwrap_err();
        let left: i64 =
            sqlx::query_scalar("SELECT count(*) FROM pg_tables WHERE schemaname = 'public'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(left, 0);
    })
    .await;
}

async fn migrated_sqlite() -> sqlx::SqlitePool {
    // One connection: a second one would see another, empty in-memory database.
    let lite = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(sqlx::sqlite::SqliteConnectOptions::new().in_memory(true))
        .await
        .unwrap();
    crate::migrations::run_migrations(&lite).await.unwrap();
    lite
}

/// The drift guard: same tables, columns, NOT NULL, foreign keys and index names as the migrated SQLite schema. Search
/// differs by design; `pg_search_docs_follow_their_sources` checks its content.
#[tokio::test]
async fn pg_schema_matches_sqlite() {
    with_pg(|pool| async move {
        run_migrations(&pool).await.unwrap();
        let lite = migrated_sqlite().await;

        const KEEP: &str = "m.type = 'table' AND m.name NOT LIKE 'search%' AND m.name NOT LIKE 'sqlite%' AND m.name <> '_migrations'";
        let sqlite = |sql: String| {
            let lite = lite.clone();
            async move {
                sqlx::query_scalar::<_, String>(AssertSqlSafe(sql))
                    .fetch_all(&lite)
                    .await
                    .unwrap()
                    .into_iter()
                    .collect::<BTreeSet<String>>()
            }
        };
        let postgres = |sql: &'static str| {
            let pool = pool.clone();
            async move {
                sqlx::query(sql)
                    .fetch_all(&pool)
                    .await
                    .unwrap()
                    .iter()
                    .map(|r| r.get::<String, _>(0))
                    .collect::<BTreeSet<String>>()
            }
        };

        let columns = sqlite(format!(
            "SELECT m.name || '.' || c.name || iif(c.\"notnull\" OR c.pk > 0, ' NOT NULL', '') FROM sqlite_master m, pragma_table_info(m.name) c WHERE {KEEP}"
        ))
        .await;
        let pg_columns = postgres(
            "SELECT table_name || '.' || column_name || CASE is_nullable WHEN 'NO' THEN ' NOT NULL' ELSE '' END \
             FROM information_schema.columns WHERE table_schema = 'public' AND table_name <> '_migrations' AND column_name <> 'rowid' \
             AND table_name <> 'search_docs'",
        )
        .await;
        assert_eq!(pg_columns, columns);

        let foreign_keys = sqlite(format!(
            "SELECT m.name || '.' || f.\"from\" || ' ' || f.\"table\" || ' ' || f.on_delete FROM sqlite_master m, pragma_foreign_key_list(m.name) f WHERE {KEEP}"
        ))
        .await;
        let pg_foreign_keys = postgres(
            "SELECT k.conrelid::regclass::text || '.' || a.attname || ' ' || k.confrelid::regclass::text || ' ' || \
             CASE k.confdeltype WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' WHEN 'a' THEN 'NO ACTION' ELSE k.confdeltype::text END \
             FROM pg_constraint k JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1] WHERE k.contype = 'f'",
        )
        .await;
        assert_eq!(pg_foreign_keys, foreign_keys);

        let indexes = sqlite(format!(
            "SELECT i.name FROM sqlite_master i JOIN sqlite_master m ON m.name = i.tbl_name WHERE i.type = 'index' AND i.sql IS NOT NULL AND {KEEP}"
        ))
        .await;
        let pg_indexes = postgres(
            "SELECT indexname::text FROM pg_indexes i WHERE schemaname = 'public' AND tablename <> 'search_docs' \
             AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conname = i.indexname) \
             AND indexname <> 'projects_name_lower_uq'",
        )
        .await;
        assert_eq!(pg_indexes, indexes);
    })
    .await;
}

/// No column type that the row types do not read, and no text column with a collation of its own order
/// (docs/plans/postgres-schema.md).
#[tokio::test]
async fn pg_columns_have_the_agreed_types_and_collation() {
    let db = crate::pgtest::test_db::<()>().await;
    let odd: Vec<String> = sqlx::query_scalar(
        "SELECT table_name || '.' || column_name FROM information_schema.columns WHERE table_schema = 'public' \
         AND (data_type IN ('integer', 'real', 'citext') OR (data_type = 'text' AND collation_name IS DISTINCT FROM 'C'))",
    )
    .fetch_all(db.pool().pg().unwrap())
    .await
    .unwrap();
    assert_eq!(odd, Vec::<String>::new());
}

/// NOCASE names: ASCII case is ignored by the unique index, other letters are not.
#[tokio::test]
async fn pg_names_are_unique_ignoring_ascii_case_only() {
    with_pg(|pool| async move {
        run_migrations(&pool).await.unwrap();
        let add = async |id: &str, name: &str| {
            sqlx::query(
                "INSERT INTO projects (id, name, created_at, updated_at) VALUES ($1, $2, 'x', 'x')",
            )
            .bind(id.to_string())
            .bind(name.to_string())
            .execute(&pool)
            .await
            .is_ok()
        };
        assert!(add("1", "Abc").await);
        assert!(!add("2", "aBC").await);
        assert!(add("3", "Łódź").await);
        assert!(add("4", "łódź").await);
    })
    .await;
}

/// Every row type reads a PostgreSQL row, with all columns set and with every nullable one NULL.
#[tokio::test]
async fn pg_every_row_type_decodes() {
    with_pg(|pool| async move {
        run_migrations(&pool).await.unwrap();
        // One connection: no foreign key triggers and no CHECKs, so any filler value goes in.
        let mut db = pool.acquire().await.unwrap();
        sqlx::raw_sql(
            "SET session_replication_role = replica; \
             DO $$ DECLARE k record; BEGIN \
             FOR k IN SELECT conrelid::regclass AS t, conname FROM pg_constraint WHERE contype = 'c' AND conrelid <> 0 LOOP \
             EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', k.t, k.conname); END LOOP; END $$",
        )
        .execute(&mut *db)
        .await
        .unwrap();
        check::<rows::ProjectsRow>(&mut db, rows::ProjectsRow::TABLE, rows::ProjectsRow::COLS).await;
        check::<rows::ProjectNotesRow>(&mut db, rows::ProjectNotesRow::TABLE, rows::ProjectNotesRow::COLS).await;
        check::<rows::TaskTemplatesRow>(&mut db, rows::TaskTemplatesRow::TABLE, rows::TaskTemplatesRow::COLS).await;
        check::<rows::MilestonesRow>(&mut db, rows::MilestonesRow::TABLE, rows::MilestonesRow::COLS).await;
        check::<rows::SprintsRow>(&mut db, rows::SprintsRow::TABLE, rows::SprintsRow::COLS).await;
        check::<rows::LabelsRow>(&mut db, rows::LabelsRow::TABLE, rows::LabelsRow::COLS).await;
        check::<rows::AppTypesRow>(&mut db, rows::AppTypesRow::TABLE, rows::AppTypesRow::COLS).await;
        check::<rows::CustomFieldsRow>(&mut db, rows::CustomFieldsRow::TABLE, rows::CustomFieldsRow::COLS).await;
        check::<rows::TaskFieldValuesRow>(&mut db, rows::TaskFieldValuesRow::TABLE, rows::TaskFieldValuesRow::COLS).await;
        check::<rows::AgentsRow>(&mut db, rows::AgentsRow::TABLE, rows::AgentsRow::COLS).await;
        check::<rows::UsersRow>(&mut db, rows::UsersRow::TABLE, rows::UsersRow::COLS).await;
        check::<rows::InvitesRow>(&mut db, rows::InvitesRow::TABLE, rows::InvitesRow::COLS).await;
        check::<rows::ProjectMembersRow>(&mut db, rows::ProjectMembersRow::TABLE, rows::ProjectMembersRow::COLS).await;
        check::<rows::TasksRow>(&mut db, rows::TasksRow::TABLE, rows::TasksRow::COLS).await;
        check::<rows::PrStatusesRow>(&mut db, rows::PrStatusesRow::TABLE, rows::PrStatusesRow::COLS).await;
        check::<rows::CommitMetaRow>(&mut db, rows::CommitMetaRow::TABLE, rows::CommitMetaRow::COLS).await;
        check::<rows::SubtasksRow>(&mut db, rows::SubtasksRow::TABLE, rows::SubtasksRow::COLS).await;
        check::<rows::TaskCriteriaRow>(&mut db, rows::TaskCriteriaRow::TABLE, rows::TaskCriteriaRow::COLS).await;
        check::<rows::NoteVersionsRow>(&mut db, rows::NoteVersionsRow::TABLE, rows::NoteVersionsRow::COLS).await;
        check::<rows::NoteEntriesRow>(&mut db, rows::NoteEntriesRow::TABLE, rows::NoteEntriesRow::COLS).await;
        check::<rows::TaskCommentsRow>(&mut db, rows::TaskCommentsRow::TABLE, rows::TaskCommentsRow::COLS).await;
        check::<rows::ReactionsRow>(&mut db, rows::ReactionsRow::TABLE, rows::ReactionsRow::COLS).await;
        check::<rows::CommentMentionsRow>(&mut db, rows::CommentMentionsRow::TABLE, rows::CommentMentionsRow::COLS).await;
        check::<rows::TaskDocumentsRow>(&mut db, rows::TaskDocumentsRow::TABLE, rows::TaskDocumentsRow::COLS).await;
        check::<rows::DocumentVersionsRow>(&mut db, rows::DocumentVersionsRow::TABLE, rows::DocumentVersionsRow::COLS).await;
        check::<rows::DecisionsRow>(&mut db, rows::DecisionsRow::TABLE, rows::DecisionsRow::COLS).await;
        check::<rows::DecisionVotesRow>(&mut db, rows::DecisionVotesRow::TABLE, rows::DecisionVotesRow::COLS).await;
        check::<rows::TaskDependenciesRow>(&mut db, rows::TaskDependenciesRow::TABLE, rows::TaskDependenciesRow::COLS).await;
        check::<rows::TaskRelationsRow>(&mut db, rows::TaskRelationsRow::TABLE, rows::TaskRelationsRow::COLS).await;
        check::<rows::TaskPrSourcesRow>(&mut db, rows::TaskPrSourcesRow::TABLE, rows::TaskPrSourcesRow::COLS).await;
        check::<rows::TaskLabelsRow>(&mut db, rows::TaskLabelsRow::TABLE, rows::TaskLabelsRow::COLS).await;
        check::<rows::QuestionsRow>(&mut db, rows::QuestionsRow::TABLE, rows::QuestionsRow::COLS).await;
        check::<rows::MessagesRow>(&mut db, rows::MessagesRow::TABLE, rows::MessagesRow::COLS).await;
        check::<rows::MessageCursorsRow>(&mut db, rows::MessageCursorsRow::TABLE, rows::MessageCursorsRow::COLS).await;
        check::<rows::ActivityRow>(&mut db, rows::ActivityRow::TABLE, rows::ActivityRow::COLS).await;
        check::<rows::WebhooksRow>(&mut db, rows::WebhooksRow::TABLE, rows::WebhooksRow::COLS).await;
        check::<rows::WebhookDeliveriesRow>(&mut db, rows::WebhookDeliveriesRow::TABLE, rows::WebhookDeliveriesRow::COLS).await;
        check::<rows::PushSubscriptionsRow>(&mut db, rows::PushSubscriptionsRow::TABLE, rows::PushSubscriptionsRow::COLS).await;
        check::<rows::MailDeliveriesRow>(&mut db, rows::MailDeliveriesRow::TABLE, rows::MailDeliveriesRow::COLS).await;
        check::<rows::TaskWatchersRow>(&mut db, rows::TaskWatchersRow::TABLE, rows::TaskWatchersRow::COLS).await;
        check::<rows::TaskDueNotificationsRow>(&mut db, rows::TaskDueNotificationsRow::TABLE, rows::TaskDueNotificationsRow::COLS).await;
        check::<rows::UserNotificationSettingsRow>(&mut db, rows::UserNotificationSettingsRow::TABLE, rows::UserNotificationSettingsRow::COLS).await;
        check::<rows::NotificationsRow>(&mut db, rows::NotificationsRow::TABLE, rows::NotificationsRow::COLS).await;
        check::<rows::SchedulesRow>(&mut db, rows::SchedulesRow::TABLE, rows::SchedulesRow::COLS).await;
        check::<rows::ProjectDigestsRow>(&mut db, rows::ProjectDigestsRow::TABLE, rows::ProjectDigestsRow::COLS).await;
        check::<rows::ProjectDigestNoticesRow>(&mut db, rows::ProjectDigestNoticesRow::TABLE, rows::ProjectDigestNoticesRow::COLS).await;
        check::<rows::ProjectReviewsRow>(&mut db, rows::ProjectReviewsRow::TABLE, rows::ProjectReviewsRow::COLS).await;
        check::<rows::ViewsRow>(&mut db, rows::ViewsRow::TABLE, rows::ViewsRow::COLS).await;
        check::<rows::LeasesRow>(&mut db, rows::LeasesRow::TABLE, rows::LeasesRow::COLS).await;
        check::<rows::WorkersRow>(&mut db, rows::WorkersRow::TABLE, rows::WorkersRow::COLS).await;
        check::<rows::ProjectLeasesRow>(&mut db, rows::ProjectLeasesRow::TABLE, rows::ProjectLeasesRow::COLS).await;
        check::<rows::ProjectLeaseWaitersRow>(&mut db, rows::ProjectLeaseWaitersRow::TABLE, rows::ProjectLeaseWaitersRow::COLS).await;
        check::<rows::ProjectCountersRow>(&mut db, rows::ProjectCountersRow::TABLE, rows::ProjectCountersRow::COLS).await;
        check::<rows::NumberReservationsRow>(&mut db, rows::NumberReservationsRow::TABLE, rows::NumberReservationsRow::COLS).await;
        check::<rows::TaskPathReservationsRow>(&mut db, rows::TaskPathReservationsRow::TABLE, rows::TaskPathReservationsRow::COLS).await;
        check::<rows::HandoffFeedbackRow>(&mut db, rows::HandoffFeedbackRow::TABLE, rows::HandoffFeedbackRow::COLS).await;
        check::<rows::ServerSettingsRow>(&mut db, rows::ServerSettingsRow::TABLE, rows::ServerSettingsRow::COLS).await;
        check::<rows::ServerEventsRow>(&mut db, rows::ServerEventsRow::TABLE, rows::ServerEventsRow::COLS).await;
        check::<rows::WorkerRunsRow>(&mut db, rows::WorkerRunsRow::TABLE, rows::WorkerRunsRow::COLS).await;
        check::<rows::DevicesRow>(&mut db, rows::DevicesRow::TABLE, rows::DevicesRow::COLS).await;
        check::<rows::DeviceSessionsRow>(&mut db, rows::DeviceSessionsRow::TABLE, rows::DeviceSessionsRow::COLS).await;
        check::<rows::DeviceCodesRow>(&mut db, rows::DeviceCodesRow::TABLE, rows::DeviceCodesRow::COLS).await;
        check::<rows::TaskChecksRow>(&mut db, rows::TaskChecksRow::TABLE, rows::TaskChecksRow::COLS).await;
        check::<rows::FlakyTestsRow>(&mut db, rows::FlakyTestsRow::TABLE, rows::FlakyTestsRow::COLS).await;
        check::<rows::TipsReportsRow>(&mut db, rows::TipsReportsRow::TABLE, rows::TipsReportsRow::COLS).await;
        check::<rows::AgentParksRow>(&mut db, rows::AgentParksRow::TABLE, rows::AgentParksRow::COLS).await;
    })
    .await;
}

async fn check<T>(db: &mut sqlx::PgConnection, table: &str, cols: &str)
where
    T: for<'r> sqlx::FromRow<'r, sqlx::postgres::PgRow>,
{
    let columns: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT column_name::text, data_type::text, is_nullable::text FROM information_schema.columns \
         WHERE table_schema = 'public' AND table_name = $1 AND column_name <> 'rowid' AND is_identity = 'NO'",
    )
    .bind(table.to_string())
    .fetch_all(&mut *db)
    .await
    .unwrap();
    for nulls in [false, true] {
        sqlx::query(AssertSqlSafe(format!("DELETE FROM {table}")))
            .execute(&mut *db)
            .await
            .unwrap();
        let (names, values): (Vec<&str>, Vec<&str>) = columns
            .iter()
            .map(|(name, kind, nullable)| {
                let value = match kind.as_str() {
                    _ if nulls && nullable == "YES" => "NULL",
                    "text" => "'x'",
                    "boolean" => "TRUE",
                    "bigint" => "1",
                    "double precision" => "1.5",
                    "json" | "jsonb" => r#"'{"a":1}'"#,
                    other => panic!("{table}.{name}: {other}"),
                };
                (name.as_str(), value)
            })
            .unzip();
        let insert = format!(
            "INSERT INTO {table} ({}) VALUES ({})",
            names.join(", "),
            values.join(", ")
        );
        sqlx::query(AssertSqlSafe(insert))
            .execute(&mut *db)
            .await
            .unwrap_or_else(|e| panic!("{table}: {e}"));
        let row = sqlx::query(AssertSqlSafe(format!("SELECT {cols} FROM {table}")))
            .fetch_one(&mut *db)
            .await
            .unwrap_or_else(|e| panic!("{table}: {e}"));
        T::from_row(&row).unwrap_or_else(|e| panic!("{table} (nulls: {nulls}): {e}"));
    }
}

/// The search triggers: after every statement `search_docs` holds the rows recorded in `search_docs.jsonl`
/// (`[statement, rows]` per line, in the order of the test; what the SQLite triggers left too).
#[tokio::test]
async fn pg_search_docs_follow_their_sources() {
    with_pg(|pool| async move {
        run_migrations(&pool).await.unwrap();
        const DOCS: &str = "SELECT kind || '|' || ref_id || '|' || project_id || '|' || coalesce(task_id, '-') || '|' || title || '|' || body \
                            FROM search_docs ORDER BY kind, ref_id";
        let mut recorded = include_str!("../../../tests/fixtures/search_docs.jsonl")
            .lines()
            .map(|l| serde_json::from_str::<(String, Vec<String>)>(l).unwrap());
        // Runs the statements and returns the rows after the last one.
        let mut run = async |statements: &[&str]| {
            let mut docs: Vec<String> = Vec::new();
            for sql in statements {
                sqlx::raw_sql(AssertSqlSafe(*sql))
                    .execute(&pool)
                    .await
                    .unwrap_or_else(|e| panic!("{sql}: {e}"));
                docs = sqlx::query_scalar(DOCS).fetch_all(&pool).await.unwrap();
                let (statement, want) = recorded.next().expect("a recorded line");
                assert_eq!(statement, *sql);
                assert_eq!(docs, want, "{sql}");
            }
            docs
        };

        let docs = run(&[
            "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p', 'P', 'x', 'x'), ('q', 'Q', 'x', 'x')",
            "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a', 'A', 'p', 'x', 'x')",
            "INSERT INTO tasks (id, project_id, title, description, notes, created_at, updated_at) \
             VALUES ('t', 'p', 'AWM-775', ' \t\r\nlista poleceń', 'n\u{a0}\n ', 'x', 'x'), ('u', 'p', 'bare', NULL, NULL, 'x', 'x')",
            "INSERT INTO subtasks (id, task_id, title, notes, created_at, updated_at) \
             VALUES ('s', 't', 'step', NULL, 'x', 'x'), ('s2', 't', 'step 2', 'sn', 'x', 'x')",
            "INSERT INTO note_entries (id, task_id, subtask_id, body, created_at) VALUES ('n', 't', NULL, 'note', 'x'), ('n2', 't', 's2', 'step note', 'x')",
            "INSERT INTO messages (id, project_id, to_agent_id, text, created_at) VALUES ('m', 'p', NULL, 'to all', 'x'), ('m2', 'p', 'a', 'to a', 'x')",
            "INSERT INTO project_notes (project_id, text, version, updated_at) VALUES ('p', 'rules', 1, 'x'), ('q', '', 1, 'x')",
            "INSERT INTO decisions (id, project_id, number, title, context, decision, consequences, created_at, updated_at) \
             VALUES ('d', 'p', 7, 'use pg', NULL, 'yes', 'work', 'x', 'x')",
            "INSERT INTO task_documents (id, project_id, task_id, name, content, size, created_at, updated_at) \
             VALUES ('doc', 'p', 't', 'plan.md', '# plan', 6, 'x', 'x')",
            "INSERT INTO task_comments (id, task_id, body, created_at, deleted_at) VALUES ('c', 't', 'hello', 'x', NULL), ('c2', 't', 'gone', 'x', 'x')",
            "INSERT INTO custom_fields (id, project_id, name, type, position, created_at, updated_at) \
             VALUES ('f', 'p', 'text', 'text', 1, 'x', 'x'), ('f2', 'p', 'day', 'date', 2, 'x', 'x')",
            "INSERT INTO task_field_values (task_id, field_id, value_text, updated_at) \
             VALUES ('t', 'f', 'value', 'x'), ('t', 'f2', '2026-01-01', 'x'), ('u', 'f', NULL, 'x')",
        ])
        .await;
        assert_eq!(
            docs,
            [
                "comment|c|p|t||hello",
                "decision|d|p|-|ADR-7 use pg|yes\nwork",
                "document|doc|p|t|plan.md|# plan",
                "field|f:t|p|t||value",
                "message|m|p|-||to all",
                "message|m2|p|-||to a",
                "note|n|p|t||note",
                "note|n2|p|t||step note",
                "project_notes|p|p|-||rules",
                "subtask|s|p|t|step|",
                "subtask|s2|p|t|step 2|sn",
                "task|t|p|t|AWM-775|lista poleceń\nn\u{a0}",
                "task|u|p|u|bare|",
            ]
        );

        // Handoffs: the typed items in the order of the stored JSON, which jsonb does not keep; other shapes add nothing.
        let mut handoff = async |summary: &str| {
            let docs = run(&[&format!("UPDATE tasks SET summary = '{summary}' WHERE id = 't'")]).await;
            docs.iter()
                .find_map(|d| d.strip_prefix("handoff|t|p|t|AWM-775|"))
                .map(String::from)
        };
        let full = r#"{"changed":"did","files":["a.rs"],"remaining":"todo","retro":{"friction":["f1","f2"],"notes":"rn"},"followUps":[{"title":"t1","why":"w1"},{"title":"t2","why":"w2"}],"ownerActions":[{"text":"o1"},{"text":"o2"}],"notVerified":["v1","v2"],"agentId":"a","createdAt":"x"}"#;
        assert_eq!(
            handoff(full).await.as_deref(),
            Some("did\ntodo\nf1\nf2\nrn\nt1\nw1\nt2\nw2\no1\no2\nv1\nv2")
        );
        assert_eq!(handoff(r#"{"changed":" ","remaining":"","followUps":[]}"#).await, None);
        assert_eq!(handoff(r#"{"changed":"","notVerified":["only"]}"#).await.as_deref(), Some("only"));
        for odd in [
            r#"{"changed":"did","retro":"x","followUps":{"title":"x"},"ownerActions":["x",{"text":{"text":"x"}},{"text":"o"}],"notVerified":"x"}"#,
            r#"{"changed":"did","retro":["x"],"followUps":[{"x":{"title":"x"}},{"why":"w"}],"ownerActions":[{"title":"x"}],"notVerified":[{"a":"x"},1,null,"v"]}"#,
            r#"{"changed":"did","retro":{"friction":"x","notes":{"a":"b"}},"followUps":null}"#,
        ] {
            assert!(handoff(odd).await.unwrap().starts_with("did"), "{odd}");
        }
        for none in ["[]", r#""changed""#, "1", "null"] {
            assert_eq!(handoff(none).await, None, "{none}");
        }

        handoff(full).await;
        let field = "field|f:t|p|t||value 2".to_string();
        let docs = run(&[
            "UPDATE tasks SET title = 'renamed', description = NULL WHERE id = 't'",
            "UPDATE tasks SET status = 'done' WHERE id = 't'",
            "UPDATE subtasks SET notes = 'new', task_id = 'u' WHERE id = 's'",
            "UPDATE note_entries SET body = 'edited' WHERE id = 'n'",
            "UPDATE project_notes SET text = '' WHERE project_id = 'p'",
            "UPDATE project_notes SET text = 'back' WHERE project_id = 'q'",
            "UPDATE decisions SET consequences = NULL, number = 8 WHERE id = 'd'",
            "UPDATE task_documents SET content = 'v2', name = 'b.md' WHERE id = 'doc'",
            "UPDATE task_comments SET body = 'hello 2' WHERE id = 'c'",
            "UPDATE task_field_values SET value_text = 'value 2' WHERE field_id = 'f'",
            "UPDATE task_field_values SET value_text = '2026-01-02' WHERE field_id = 'f2'",
        ])
        .await;
        assert!(docs.contains(&field) && docs.contains(&"comment|c|p|t||hello 2".to_string()));

        let docs = run(&[
            "UPDATE custom_fields SET archived_at = 'x'",
            "UPDATE task_field_values SET value_text = 'value 3' WHERE task_id = 'u'",
            "UPDATE task_comments SET deleted_at = 'x' WHERE id = 'c'",
        ])
        .await;
        assert!(!docs.iter().any(|d| d.starts_with("field|") || d.starts_with("comment|")));
        let docs = run(&["UPDATE custom_fields SET archived_at = NULL"]).await;
        assert!(docs.contains(&field) && docs.contains(&"field|f:u|p|u||value 3".to_string()));

        // The project of a moved task follows on every row of the task.
        let docs = run(&["UPDATE tasks SET project_id = 'q' WHERE id = 't'"]).await;
        assert!(docs.contains(&"note|n|q|t||edited".to_string()));
        assert!(docs.contains(&"field|f:t|q|t||value 2".to_string()));

        // Deletes, directly and through foreign keys (step -> its note, field -> values, agent -> messages, project notes).
        let docs = run(&[
            "UPDATE task_field_values SET value_text = NULL WHERE task_id = 'u'",
            "UPDATE tasks SET summary = NULL WHERE id = 't'",
            "DELETE FROM subtasks WHERE id = 's2'",
            "DELETE FROM note_entries WHERE id = 'n'",
            "DELETE FROM agents WHERE id = 'a'",
            "DELETE FROM decisions WHERE id = 'd'",
            "DELETE FROM task_comments WHERE id = 'c2'",
            "INSERT INTO task_comments (id, task_id, body, created_at) VALUES ('c3', 't', 'last', 'x')",
        ])
        .await;
        assert_eq!(
            docs,
            [
                "comment|c3|q|t||last",
                "document|doc|q|t|b.md|v2",
                "field|f:t|q|t||value 2",
                "message|m|p|-||to all",
                "project_notes|q|q|-||back",
                "subtask|s|p|u|step|new",
                "task|t|q|t|renamed|n\u{a0}",
                "task|u|p|u|bare|",
            ]
        );
        let docs = run(&[
            "DELETE FROM custom_fields WHERE id = 'f'",
            "DELETE FROM tasks WHERE id = 't'",
            "DELETE FROM messages",
            "DELETE FROM project_notes",
            "DELETE FROM tasks",
        ])
        .await;
        assert!(docs.is_empty(), "{docs:?}");
        assert!(recorded.next().is_none(), "every recorded line was used");
    })
    .await;
}

/// `awm_search`: accents and punctuation do not matter, words are not stemmed, a prefix finds them.
#[tokio::test]
async fn pg_search_configuration_folds_and_splits() {
    with_pg(|pool| async move {
        run_migrations(&pool).await.unwrap();
        let punctuation: String = (' '..='~').filter(char::is_ascii_punctuation).collect();
        let cleared: String = sqlx::query_scalar("SELECT awm_search_text($1)")
            .bind(punctuation)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(cleared, " ".repeat(32));

        sqlx::raw_sql(
            "INSERT INTO search_docs (kind, ref_id, project_id, title, body) VALUES \
             ('task', '1', 'p', 'AWM-775', 'Lista „poleceń”: ŁÓDŹ, crates/awm-db/search.rs, a@b.pl, <tag>, the runs')",
        )
        .execute(&pool)
        .await
        .unwrap();
        for (query, want) in [
            ("'polecen':*", true),
            ("'poleceń'", true),
            ("'lodz'", true),
            ("'awm' <-> '77':*", true),
            ("'awm':A <-> '775':A", true),
            ("'lista':A", false),
            ("'search' <-> 'rs'", true),
            ("'b' <-> 'pl'", true),
            ("'tag'", true),
            ("'the'", true),
            ("'run'", false),
            ("'775' <-> 'awm'", false),
        ] {
            let hit: bool = sqlx::query_scalar(
                "SELECT tsv @@ to_tsquery('awm_search', $1) FROM search_docs",
            )
            .bind(query)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(hit, want, "{query}");
        }
    })
    .await;
}

/// ADR-8: no pgvector. The only extension besides the built-in one is `unaccent` (search), there is no `vector` type
/// and no table or column for embeddings.
#[tokio::test]
async fn pg_schema_has_no_vectors() {
    with_pg(|pool| async move {
        run_migrations(&pool).await.unwrap();
        let found: Vec<String> = sqlx::query_scalar(
            "SELECT 'extension ' || extname FROM pg_extension WHERE extname NOT IN ('plpgsql', 'unaccent') \
             UNION ALL SELECT 'type ' || typname FROM pg_type WHERE typname IN ('vector', 'halfvec', 'sparsevec') \
             UNION ALL SELECT table_name || '.' || column_name FROM information_schema.columns \
             WHERE table_schema = 'public' AND (table_name ~* 'embed|vec0|search_vec' OR column_name ~* 'embed|vector')",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(found, Vec::<String>::new());
    })
    .await;
}
