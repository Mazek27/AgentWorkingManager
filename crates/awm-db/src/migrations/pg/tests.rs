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

/// The drift guard: same tables, columns, NOT NULL, foreign keys and index names as the migrated SQLite schema,
/// and no column that PostgreSQL would sort or decode differently (docs/plans/postgres-schema.md).
#[tokio::test]
async fn pg_schema_matches_sqlite() {
    with_pg(|pool| async move {
        run_migrations(&pool).await.unwrap();
        // One connection: a second one would see another, empty in-memory database.
        let lite = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(sqlx::sqlite::SqliteConnectOptions::new().in_memory(true))
            .await
            .unwrap();
        crate::migrations::run_migrations(&lite).await.unwrap();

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
             FROM information_schema.columns WHERE table_schema = 'public' AND table_name <> '_migrations' AND column_name <> 'rowid'",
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
            "SELECT indexname::text FROM pg_indexes i WHERE schemaname = 'public' \
             AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conname = i.indexname) \
             AND indexname <> 'projects_name_lower_uq'",
        )
        .await;
        assert_eq!(pg_indexes, indexes);

        let odd = postgres(
            "SELECT table_name || '.' || column_name FROM information_schema.columns WHERE table_schema = 'public' \
             AND (data_type IN ('integer', 'real', 'citext') OR (data_type = 'text' AND collation_name IS DISTINCT FROM 'C'))",
        )
        .await;
        assert_eq!(odd, BTreeSet::new());
    })
    .await;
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
