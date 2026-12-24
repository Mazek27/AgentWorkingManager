//! Quality check against SQLite (AWM-775): the same generated corpus in both databases, a fixed query list, and the
//! two queries compared. The matching rows must be the same; the order (bm25 against ts_rank) only has to be close.
//! `cargo test -p awm-db pg_search_quality -- --nocapture` prints the table.

use super::*;
use crate::pgtest::with_pg;
use crate::repo::search as lite_repo;
use std::collections::BTreeSet;
use std::fmt::Write;

const S: char = '\u{2}';
const E: char = '\u{3}';

#[test]
fn ts_terms_quote_every_part() {
    assert_eq!(ts_terms("deploy proxy"), ["('deploy':*)", "('proxy':*)"]);
    assert_eq!(
        ts_terms("blue/green AWM-775 - *"),
        ["('blue' <-> 'green':*)", "('AWM' <-> '775':*)"]
    );
    assert_eq!(
        ts_terms("a'b\\c \"x\" !(y)|&"),
        ["('a' <-> 'b' <-> 'c':*)", "('x':*)", "('y':*)"]
    );
    assert!(ts_terms(" - \" ' ").is_empty());
}

/// The FTS5 query of the same words (`fts_query` in awm-core).
fn fts_query(q: &str, any_word: bool) -> String {
    let words: Vec<String> = q.split_whitespace().map(|w| format!("\"{w}\"*")).collect();
    words.join(if any_word { " OR " } else { " " })
}

const WORDS: &[&str] = &[
    "board",
    "task",
    "agent",
    "server",
    "migration",
    "database",
    "schema",
    "search",
    "index",
    "deploy",
    "proxy",
    "container",
    "review",
    "branch",
    "merge",
    "release",
    "webhook",
    "event",
    "leader",
    "lock",
    "queue",
    "token",
    "session",
    "digest",
    "mail",
    "push",
    "worker",
    "schedule",
    "sprint",
    "milestone",
    "label",
    "field",
    "comment",
    "note",
    "document",
    "decision",
    "backup",
    "restore",
    "metrics",
    "quota",
    "zadanie",
    "wyszukiwanie",
    "poleceń",
    "łódź",
    "błąd",
    "użytkownik",
    "połączenie",
    "wdrożenie",
    "kolejka",
    "paleta",
    "crates/awm-db",
    "search.rs",
    "AWM-775",
    "blue/green",
    "v52",
    "claim_task",
    "feat/postgres",
];

/// Deterministic (no dependency, the same corpus on every run).
struct Rng(u64);

impl Rng {
    fn below(&mut self, n: usize) -> usize {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1);
        (self.0 >> 33) as usize % n
    }

    /// Words drawn with a skew, so that some are common and some are rare.
    fn text(&mut self, min: usize, max: usize) -> String {
        let n = min + self.below(max - min + 1);
        (0..n)
            .map(|_| {
                let i = self.below(WORDS.len()).min(self.below(WORDS.len()));
                WORDS[i]
            })
            .collect::<Vec<_>>()
            .join(" ")
    }
}

/// INSERTs that both databases accept; the triggers fill `search_docs`.
fn corpus() -> String {
    let mut r = Rng(775);
    let mut sql = String::from(
        "INSERT INTO projects (id, name, key, created_at, updated_at) VALUES ('p', 'demo', 'DEMO', 't', 't');",
    );
    let q = |s: &str| format!("'{}'", s.replace('\'', "''"));
    for i in 0..150 {
        let (title, body) = (q(&r.text(3, 8)), q(&r.text(10, 120)));
        write!(sql, "INSERT INTO tasks (id, project_id, title, description, number, created_at, updated_at) VALUES ('t{i:03}', 'p', {title}, {body}, {i}, 't', 't');").unwrap();
    }
    for i in 0..150 {
        let (title, notes) = (q(&r.text(3, 8)), q(&r.text(0, 30)));
        write!(sql, "INSERT INTO subtasks (id, task_id, title, notes, created_at, updated_at) VALUES ('s{i:03}', 't{i:03}', {title}, {notes}, 't', 't');").unwrap();
    }
    for i in 0..100 {
        let text = q(&r.text(5, 40));
        write!(sql, "INSERT INTO messages (id, project_id, text, created_at) VALUES ('m{i:03}', 'p', {text}, 't');").unwrap();
    }
    for i in 0..60 {
        let text = q(&r.text(5, 60));
        write!(sql, "INSERT INTO task_comments (id, task_id, body, created_at) VALUES ('c{i:03}', 't{i:03}', {text}, 't');").unwrap();
    }
    for i in 0..40 {
        let (title, text) = (q(&r.text(2, 6)), q(&r.text(30, 300)));
        write!(sql, "INSERT INTO decisions (id, project_id, number, title, decision, created_at, updated_at) VALUES ('d{i:03}', 'p', {i}, {title}, {text}, 't', 't');").unwrap();
        let (name, content) = (q(&r.text(1, 3)), q(&r.text(100, 600)));
        write!(sql, "INSERT INTO task_documents (id, project_id, task_id, name, content, size, created_at, updated_at) VALUES ('f{i:03}', 'p', 't{i:03}', {name}, {content}, 1, 't', 't');").unwrap();
    }
    sql
}

/// (query, any word): single words, several, prefixes, Polish with and without diacritics, paths and codes, and the
/// long any-word queries of `related` (recall).
const QUERIES: &[(&str, bool)] = &[
    ("search", false),
    ("sear", false),
    ("quota", false),
    ("deploy proxy", false),
    ("database migration schema", false),
    ("poleceń", false),
    ("polecen", false),
    ("łódź", false),
    ("wdroz", false),
    ("lodz", false),
    ("błąd połączenie", false),
    ("uzytkownik kolejka", false),
    ("crates/awm-db", false),
    ("search.rs", false),
    ("AWM-775", false),
    ("775", false),
    ("blue/green", false),
    ("claim_task", false),
    ("feat/postgres merge", false),
    ("v52 release", false),
    ("backup restore", false),
    (
        "Search on PostgreSQL full text search instead of index",
        true,
    ),
    ("webhook event leader lock queue", true),
    ("wyszukiwanie zadanie paleta", true),
    ("nothingmatchesthis", false),
];

/// SQLite does not fold these: `unaccent` also folds `ł` (docs/plans/postgres-schema.md, section 10).
const MORE_ON_POSTGRES: &[&str] = &["lodz"];

#[tokio::test]
async fn pg_search_quality() {
    with_pg(|pool| async move {
        crate::migrations::pg::run_migrations(&pool).await.unwrap();
        // One connection: a second one would see another, empty in-memory database.
        let lite = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(sqlx::sqlite::SqliteConnectOptions::new().in_memory(true))
            .await
            .unwrap();
        crate::migrations::run_migrations(&lite).await.unwrap();
        let data = corpus();
        sqlx::raw_sql(sqlx::AssertSqlSafe(data.as_str()))
            .execute(&pool)
            .await
            .unwrap();
        sqlx::raw_sql(sqlx::AssertSqlSafe(data.as_str()))
            .execute(&lite)
            .await
            .unwrap();
        let mut pg = crate::Pool::Pg(pool.clone()).acquire().await.unwrap();
        let mut sq = crate::Pool::Lite(lite.clone()).acquire().await.unwrap();

        let f = Filters::default();
        let key = |h: &HitRow| format!("{}:{}", h.kind, h.id);
        let (mut overlap, mut scored, mut table) = (0.0, 0, String::new());
        for &(q, any) in QUERIES {
            let m = fts_query(q, any);
            let a = lite_repo::fts(&mut sq, "\u{2}", "\u{3}", &m, &f, 10_000)
                .await
                .unwrap();
            let b = fts(&mut pg, S, E, &ts_terms(q), any, &f, 10_000)
                .await
                .unwrap();
            let (sa, sb): (BTreeSet<_>, BTreeSet<_>) =
                (a.iter().map(key).collect(), b.iter().map(key).collect());
            if MORE_ON_POSTGRES.contains(&q) {
                assert!(sb.is_superset(&sa), "{q}: missing {:?}", sa.difference(&sb));
            } else {
                assert_eq!(sb, sa, "{q}: other rows match");
            }
            let top = |h: &[HitRow]| h.iter().take(10).map(key).collect::<BTreeSet<_>>();
            let same = top(&a).intersection(&top(&b)).count();
            let of = a.len().min(10);
            writeln!(
                table,
                "{q:60} matches {:4} / {:4}  top10 {same:2}/{of:2}  first {} / {}",
                a.len(),
                b.len(),
                a.first().map(key).unwrap_or_default(),
                b.first().map(key).unwrap_or_default()
            )
            .unwrap();
            if of > 0 {
                overlap += same as f64 / of as f64;
                scored += 1;
            }
            // Titles outrank text in both: if SQLite puts a title hit first, so does PostgreSQL.
            if let (Some(x), Some(y)) = (a.first(), b.first()) {
                assert!(
                    !x.title.contains(S) || y.title.contains(S),
                    "{q}: {:?} then {:?}",
                    x.title,
                    y.title
                );
            }
            // The same words are marked in the first hit both databases return.
            if let Some(x) = a.first()
                && let Some(y) = b.iter().find(|y| key(y) == key(x))
                && !q.contains(['/', '.', '-', '_'])
                && !MORE_ON_POSTGRES.contains(&q)
            {
                assert_eq!(y.title, x.title, "{q}: title marks");
            }
        }
        let mean = overlap / f64::from(scored);
        println!("{table}mean top-10 overlap: {mean:.2} over {scored} queries");
        assert!(mean >= 0.6, "{mean}\n{table}");
    })
    .await;
}
