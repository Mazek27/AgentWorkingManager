//! `awm migrate-db` (AWM-778, ADR-7): copies a SQLite board database into an empty PostgreSQL one.
//!
//! The PostgreSQL migrations create the schema; [`Table`] then describes each table as PostgreSQL has it, in foreign
//! key order, and must match the SQLite columns exactly. Every stored value is checked first ([`decode`]), so all bad
//! values are reported together and nothing is replaced or dropped. The rows go through one `COPY` per table in one
//! transaction: search triggers fire (they fill `search_docs`), and a foreign key inside a table (`tasks.parent_id`)
//! is checked after the table's last row. Before the commit every table is read back and compared with what the source
//! holds ([`Sum`]). Messages name tables and columns, never a stored value.

use crate::Value;
use crate::migrations::{MIGRATIONS, pg, unknown_migrations};
use crate::sql::WRITE_LOCK;
use sha2::{Digest, Sha256};
use sqlx::postgres::{PgConnection, PgDatabaseError, PgPool, PgRow};
use sqlx::sqlite::{SqliteConnectOptions, SqliteConnection, SqlitePool, SqlitePoolOptions};
use sqlx::sqlite::{SqliteRow, SqliteValueRef};
use sqlx::{AssertSqlSafe, Row, TypeInfo, ValueRef};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::path::Path;

/// Why the copy was refused or failed; safe to print.
#[derive(Debug)]
pub struct CopyError(String);

impl fmt::Display for CopyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for CopyError {}

impl From<sqlx::Error> for CopyError {
    fn from(e: sqlx::Error) -> Self {
        let Some(pg) = e
            .as_database_error()
            .and_then(|d| d.try_downcast_ref::<PgDatabaseError>())
        else {
            return Self(e.to_string());
        };
        // Messages of class 22 (data exception) quote the value; DETAIL and CONTEXT do too and are never shown.
        let mut text = if pg.code().starts_with("22") {
            "a value was refused".to_string()
        } else {
            pg.message().to_string()
        };
        // CONTEXT of a COPY error: `COPY tasks, line 3, column summary: "..."`.
        let column = pg.column().or_else(|| {
            let (_, rest) = pg.r#where()?.split_once(", column ")?;
            rest.split([':', ',', '\n']).next()
        });
        if let Some(column) = column {
            text += &format!(", column {column}");
        }
        Self(format!("PostgreSQL: {text} (SQLSTATE {})", pg.code()))
    }
}

fn fail<T>(text: impl Into<String>) -> Result<T, CopyError> {
    Err(CopyError(text.into()))
}

/// How a column is stored in PostgreSQL.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Text,
    Bool,
    Int,
    Real,
    Json,
    Jsonb,
}

#[derive(Debug, Clone)]
pub struct Column {
    pub name: String,
    pub kind: Kind,
    pub nullable: bool,
    /// Numbered by a sequence (`seq`, `rowid`).
    pub identity: bool,
}

#[derive(Debug, Clone)]
pub struct Table {
    pub name: String,
    pub columns: Vec<Column>,
}

impl Table {
    fn column_list(&self) -> String {
        let quoted: Vec<String> = self.columns.iter().map(|c| quote(&c.name)).collect();
        quoted.join(", ")
    }
}

fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// PostgreSQL tables that are not copied: the ledger, and what the search triggers fill.
const PG_ONLY_TABLES: [&str; 2] = ["_migrations", "search_docs"];

/// SQLite tables that are not copied: also the FTS5 shadow tables and the embeddings of the Node server (ADR-8).
fn skipped_in_sqlite(name: &str) -> bool {
    name == "_migrations"
        || [
            "sqlite_",
            "search_docs",
            "search_index",
            "search_embeddings",
            "search_vec",
        ]
        .iter()
        .any(|p| name.starts_with(p))
}

/// Opens the source read-only and refuses one whose migrations are not exactly those of this build.
pub async fn open_source(path: &Path) -> Result<SqlitePool, CopyError> {
    let source = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            SqliteConnectOptions::new()
                .filename(path)
                .read_only(true)
                .busy_timeout(crate::BUSY_TIMEOUT),
        )
        .await?;
    let applied: BTreeSet<String> = sqlx::query_scalar("SELECT id FROM _migrations")
        .fetch_all(&source)
        .await
        .map_err(|e| CopyError(format!("The source is not a readable AWM database: {e}")))?
        .into_iter()
        .collect();
    let pending = MIGRATIONS
        .iter()
        .filter(|m| !applied.contains(m.id))
        .count();
    if pending > 0 {
        return fail(format!(
            "The source has {pending} pending migration(s): run `awm migrate --db <file>` with this version first"
        ));
    }
    let unknown = unknown_migrations(&source).await?;
    if !unknown.is_empty() {
        return fail(format!(
            "The source was migrated by a newer version ({}): use that version",
            unknown.join(", ")
        ));
    }
    Ok(source)
}

/// What the PostgreSQL migrations and the search need from the database (docs/plans/postgres-schema.md, section 10).
async fn check_target(pg: &mut PgConnection) -> Result<(), CopyError> {
    let encoding: String = sqlx::query_scalar("SHOW server_encoding")
        .fetch_one(&mut *pg)
        .await?;
    // `lower` outside ASCII tells a real locale from "C" for every locale provider.
    let folds = encoding == "UTF8"
        && sqlx::query_scalar("SELECT lower('Ł') = 'ł'")
            .fetch_one(&mut *pg)
            .await?;
    if !folds {
        return fail(
            "The PostgreSQL database needs the encoding UTF8 and a UTF-8 locale such as en_US.utf8 (not C): search depends on it. Create it with TEMPLATE template0 and that locale",
        );
    }
    let (schema, unaccent, extension): (bool, bool, bool) = sqlx::query_as(
        "SELECT coalesce(has_schema_privilege(current_schema(), 'CREATE'), FALSE), \
           EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'unaccent'), \
           has_database_privilege(current_database(), 'CREATE') OR EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'unaccent')",
    )
    .fetch_one(pg)
    .await?;
    if !unaccent {
        return fail(
            "The PostgreSQL server has no `unaccent` extension: install the contrib package",
        );
    }
    if !schema || !extension {
        return fail(
            "The PostgreSQL user needs CREATE on the database and on its schema (tables and the `unaccent` extension)",
        );
    }
    Ok(())
}

/// Refuses a database with rows in any table but the ledger. No PostgreSQL migration inserts rows; one that does has
/// to be allowed for here.
async fn check_empty(pg: &mut PgConnection) -> Result<(), CopyError> {
    let tables: Vec<String> = sqlx::query_scalar(
        "SELECT tablename::text FROM pg_tables WHERE schemaname = current_schema() AND tablename <> '_migrations' ORDER BY 1",
    )
    .fetch_all(&mut *pg)
    .await?;
    let mut filled = Vec::new();
    for table in tables {
        let sql = format!("SELECT EXISTS (SELECT 1 FROM {})", quote(&table));
        if sqlx::query_scalar(AssertSqlSafe(sql))
            .fetch_one(&mut *pg)
            .await?
        {
            filled.push(table);
        }
    }
    if !filled.is_empty() {
        return fail(format!(
            "The PostgreSQL database is not empty (rows in {}): nothing was copied",
            filled.join(", ")
        ));
    }
    Ok(())
}

/// The tables to copy, parents before children. Fails on any table or column that only one of the databases has.
pub async fn tables(
    source: &mut SqliteConnection,
    pg: &mut PgConnection,
) -> Result<Vec<Table>, CopyError> {
    let columns: Vec<(String, String, String, bool, bool)> = sqlx::query_as(
        "SELECT table_name::text, column_name::text, data_type::text, is_nullable = 'YES', is_identity = 'YES' \
         FROM information_schema.columns WHERE table_schema = current_schema() ORDER BY table_name, ordinal_position",
    )
    .fetch_all(&mut *pg)
    .await?;
    let mut left: BTreeMap<String, Vec<Column>> = BTreeMap::new();
    let mut target = BTreeSet::new();
    for (table, name, kind, nullable, identity) in columns {
        if PG_ONLY_TABLES.contains(&table.as_str()) {
            continue;
        }
        let kind = match kind.as_str() {
            "text" => Kind::Text,
            "boolean" => Kind::Bool,
            "bigint" => Kind::Int,
            "double precision" => Kind::Real,
            "json" => Kind::Json,
            "jsonb" => Kind::Jsonb,
            other => return fail(format!("{table}.{name}: no rule for the type {other}")),
        };
        // `rowid` is a real column only in PostgreSQL; SQLite has it implicitly.
        if name != "rowid" {
            target.insert(format!("{table}.{name}"));
        }
        left.entry(table).or_default().push(Column {
            name,
            kind,
            nullable,
            identity,
        });
    }
    let sqlite: Vec<(String, String)> = sqlx::query_as(
        "SELECT m.name, c.name FROM sqlite_master m, pragma_table_xinfo(m.name) c WHERE m.type = 'table'",
    )
    .fetch_all(source)
    .await?;
    let sqlite: BTreeSet<String> = sqlite
        .into_iter()
        .filter(|(table, _)| !skipped_in_sqlite(table))
        .map(|(table, column)| format!("{table}.{column}"))
        .collect();
    if sqlite != target {
        let list = |a: &BTreeSet<String>, b: &BTreeSet<String>| {
            let only: Vec<&str> = a.difference(b).map(String::as_str).collect();
            if only.is_empty() {
                "none".to_string()
            } else {
                only.join(", ")
            }
        };
        return fail(format!(
            "The schemas differ, nothing was copied. Only in SQLite: {}. Only in PostgreSQL: {}",
            list(&sqlite, &target),
            list(&target, &sqlite)
        ));
    }

    let parents: Vec<(String, String)> = sqlx::query_as(
        "SELECT c.relname::text, p.relname::text FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid \
         JOIN pg_class p ON p.oid = k.confrelid WHERE k.contype = 'f' AND k.connamespace = current_schema()::regnamespace \
         AND k.conrelid <> k.confrelid",
    )
    .fetch_all(pg)
    .await?;
    let mut ordered = Vec::new();
    while !left.is_empty() {
        let ready: Vec<String> = left
            .keys()
            .filter(|t| {
                !parents
                    .iter()
                    .any(|(child, parent)| child == *t && left.contains_key(parent))
            })
            .cloned()
            .collect();
        if ready.is_empty() {
            return fail("The foreign keys between the tables form a cycle");
        }
        for name in ready {
            let columns = left.remove(&name).unwrap_or_default();
            ordered.push(Table { name, columns });
        }
    }
    Ok(ordered)
}

/// The next rows of a table in `rowid` order; `after` starts at `i64::MIN` and moves on. Columns as in
/// [`Table::columns`]. Empty = the end.
pub async fn next_rows(
    source: &mut SqliteConnection,
    table: &Table,
    after: &mut i64,
) -> Result<Vec<SqliteRow>, CopyError> {
    let sql = format!(
        "SELECT {}, rowid FROM {} WHERE rowid > ? ORDER BY rowid LIMIT 500",
        table.column_list(),
        quote(&table.name)
    );
    let rows = sqlx::query(AssertSqlSafe(sql))
        .bind(*after)
        .fetch_all(source)
        .await?;
    if let Some(last) = rows.last() {
        *after = last.try_get(table.columns.len())?;
    }
    Ok(rows)
}

/// The value of column `i` of a row from [`next_rows`], or why PostgreSQL cannot hold it unchanged.
pub fn decode(row: &SqliteRow, i: usize, column: &Column) -> Result<Value, &'static str> {
    let raw: SqliteValueRef<'_> = row.try_get_raw(i).map_err(|_| "unreadable value")?;
    if raw.is_null() {
        return if column.nullable {
            Ok(Value::Text(None))
        } else {
            Err("NULL in a NOT NULL column")
        };
    }
    let stored = raw.type_info().name().to_string();
    let text = || {
        row.try_get_unchecked::<&str, _>(i)
            .map_err(|_| "text that is not UTF-8")
    };
    match (column.kind, stored.as_str()) {
        (Kind::Text, "TEXT") => {
            let v = text()?;
            if v.contains('\0') {
                return Err("NUL character in text");
            }
            Ok(v.into())
        }
        (Kind::Json | Kind::Jsonb, "TEXT") => {
            let v = text()?;
            if serde_json::from_str::<serde_json::Value>(v).is_err() {
                return Err("invalid JSON");
            }
            // Escaped backslashes go first: `\\u0000` is not a NUL.
            if column.kind == Kind::Jsonb
                && v.contains("\\u0000")
                && v.replace("\\\\", "").contains("\\u0000")
            {
                return Err("NUL character in JSON");
            }
            Ok(v.into())
        }
        (Kind::Int | Kind::Bool, "INTEGER") => {
            let v: i64 = row.try_get_unchecked(i).map_err(|_| "unreadable integer")?;
            match (column.kind, v) {
                (Kind::Int, _) => Ok(v.into()),
                (_, 0 | 1) => Ok((v == 1).into()),
                _ => Err("boolean that is not 0 or 1"),
            }
        }
        (Kind::Real, "REAL") => row
            .try_get_unchecked::<f64, _>(i)
            .map(Value::from)
            .map_err(|_| "unreadable number"),
        (_, "BLOB") => Err("binary value in a column of another type"),
        _ => Err("value of another type than its column"),
    }
}

/// Appends one field in the text format of `COPY`.
fn write_field(out: &mut Vec<u8>, value: &Value) {
    match value {
        Value::Text(Some(v)) => {
            for b in v.bytes() {
                match b {
                    b'\\' => out.extend(b"\\\\"),
                    b'\n' => out.extend(b"\\n"),
                    b'\r' => out.extend(b"\\r"),
                    b'\t' => out.extend(b"\\t"),
                    b => out.push(b),
                }
            }
        }
        Value::Int(Some(v)) => out.extend(v.to_string().bytes()),
        // The shortest text that reads back as the same number.
        Value::Real(Some(v)) => out.extend(v.to_string().bytes()),
        Value::Bool(Some(v)) => out.push(if *v { b't' } else { b'f' }),
        // `decode` returns no bytes: no copied table has a binary column.
        _ => out.extend(b"\\N"),
    }
}

/// Everything in the source that PostgreSQL would refuse, all at once.
async fn check_source(source: &mut SqliteConnection, tables: &[Table]) -> Result<(), CopyError> {
    let mut problems: BTreeMap<String, u64> = BTreeMap::new();
    for table in tables {
        let mut after = i64::MIN;
        loop {
            let rows = next_rows(source, table, &mut after).await?;
            if rows.is_empty() {
                break;
            }
            for row in &rows {
                for (i, column) in table.columns.iter().enumerate() {
                    if let Err(why) = decode(row, i, column) {
                        *problems
                            .entry(format!("{}.{}: {why}", table.name, column.name))
                            .or_default() += 1;
                    }
                }
            }
        }
    }
    let orphans: Vec<(String, String, i64)> = sqlx::query_as(
        "SELECT \"table\", parent, count(*) FROM pragma_foreign_key_check GROUP BY 1, 2",
    )
    .fetch_all(source)
    .await?;
    for (table, parent, n) in orphans {
        problems.insert(
            format!("{table}: foreign key to a missing row of {parent}"),
            n.unsigned_abs(),
        );
    }
    if problems.is_empty() {
        return Ok(());
    }
    let lines: Vec<String> = problems
        .iter()
        .map(|(what, n)| format!("\n  {what} ({n} row(s))"))
        .collect();
    fail(format!(
        "PostgreSQL cannot hold these values of the source, nothing was copied. Correct them in the SQLite file and run again:{}",
        lines.concat()
    ))
}

/// Row count and checksum of a table's decoded values: the same on both databases, in any row order.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Sum {
    pub rows: u64,
    /// The sum of the row hashes (not XOR, which two equal rows would leave unchanged).
    pub checksum: u128,
}

impl Sum {
    fn add(&mut self, table: &Table, row: &[Value]) -> Result<(), CopyError> {
        let mut data = Vec::new();
        for (column, value) in table.columns.iter().zip(row) {
            hash_field(&mut data, column.kind, value)
                .map_err(|_| CopyError(format!("column {}: invalid JSON", column.name)))?;
        }
        let hash = Sha256::digest(&data);
        let hash = hash.iter().take(16).fold(0, |n, b| n << 8 | u128::from(*b));
        self.checksum = self.checksum.wrapping_add(hash);
        self.rows += 1;
        Ok(())
    }
}

/// Appends a value so that two different rows never give the same bytes: a tag, then a fixed or a stated length.
fn hash_field(out: &mut Vec<u8>, kind: Kind, value: &Value) -> serde_json::Result<()> {
    match value {
        Value::Text(Some(v)) if kind == Kind::Jsonb => hash_json(out, &serde_json::from_str(v)?),
        Value::Text(Some(v)) => hash_bytes(out, b't', v),
        Value::Int(Some(v)) => {
            out.push(b'i');
            out.extend(v.to_le_bytes());
        }
        Value::Real(Some(v)) => {
            out.push(b'r');
            out.extend(v.to_bits().to_le_bytes());
        }
        Value::Bool(Some(v)) => out.push(if *v { b'T' } else { b'F' }),
        // `decode` returns no bytes.
        _ => out.push(b'0'),
    }
    Ok(())
}

fn hash_bytes(out: &mut Vec<u8>, tag: u8, v: &str) {
    out.push(tag);
    out.extend((v.len() as u64).to_le_bytes());
    out.extend(v.as_bytes());
}

/// `jsonb` keeps neither the key order nor the spelling of a number (`1e2`, `-0`), so keys are sorted and numbers
/// compared as `f64`.
// shortcut: serde_json may read two spellings of a number with over 15 digits one bit apart, a false difference that
// stops the copy; its feature `float_roundtrip` would end that if a board ever has such a number.
fn hash_json(out: &mut Vec<u8>, json: &serde_json::Value) {
    use serde_json::Value as J;
    match json {
        J::Null => out.push(b'0'),
        J::Bool(v) => out.push(if *v { b'T' } else { b'F' }),
        J::Number(n) => {
            out.push(b'n');
            // `+ 0.0` turns -0 into 0.
            out.extend((n.as_f64().unwrap_or(f64::NAN) + 0.0).to_le_bytes());
        }
        J::String(v) => hash_bytes(out, b't', v),
        J::Array(items) => {
            out.push(b'[');
            out.extend((items.len() as u64).to_le_bytes());
            for item in items {
                hash_json(out, item);
            }
        }
        J::Object(map) => {
            out.push(b'{');
            out.extend((map.len() as u64).to_le_bytes());
            let mut entries: Vec<_> = map.iter().collect();
            entries.sort_unstable_by_key(|(k, _)| *k);
            for (k, v) in entries {
                hash_bytes(out, b't', k);
                hash_json(out, v);
            }
        }
    }
}

/// The value of column `i` of a row read back from PostgreSQL, in the form [`decode`] gives it.
fn decode_pg(row: &PgRow, i: usize, kind: Kind) -> sqlx::Result<Value> {
    Ok(match kind {
        Kind::Bool => match row.try_get::<Option<bool>, _>(i)? {
            Some(v) => v.into(),
            None => Value::Text(None),
        },
        Kind::Int => match row.try_get::<Option<i64>, _>(i)? {
            Some(v) => v.into(),
            None => Value::Text(None),
        },
        Kind::Real => match row.try_get::<Option<f64>, _>(i)? {
            Some(v) => v.into(),
            None => Value::Text(None),
        },
        Kind::Text | Kind::Json | Kind::Jsonb => Value::Text(row.try_get(i)?),
    })
}

/// Reads a table back from PostgreSQL. Needs a transaction (it uses a cursor).
async fn target_sum(pg: &mut PgConnection, table: &Table) -> Result<Sum, CopyError> {
    let columns: Vec<String> = table
        .columns
        .iter()
        .map(|c| match c.kind {
            Kind::Json | Kind::Jsonb => format!("{}::text", quote(&c.name)),
            _ => quote(&c.name),
        })
        .collect();
    sqlx::query(AssertSqlSafe(format!(
        "DECLARE awm_verify NO SCROLL CURSOR FOR SELECT {} FROM {}",
        columns.join(", "),
        quote(&table.name)
    )))
    .persistent(false)
    .execute(&mut *pg)
    .await?;
    let mut sum = Sum::default();
    loop {
        // Not persistent: the columns behind the same text differ from table to table.
        let rows = sqlx::query("FETCH 500 FROM awm_verify")
            .persistent(false)
            .fetch_all(&mut *pg)
            .await?;
        if rows.is_empty() {
            break;
        }
        for row in &rows {
            let values = table
                .columns
                .iter()
                .enumerate()
                .map(|(i, c)| decode_pg(row, i, c.kind))
                .collect::<sqlx::Result<Vec<Value>>>()?;
            sum.add(table, &values)?;
        }
    }
    sqlx::query("CLOSE awm_verify").execute(pg).await?;
    Ok(sum)
}

/// Fails unless every table of PostgreSQL holds what the source had; names all tables that do not.
async fn verify(pg: &mut PgConnection, copied: &[(Table, Sum)]) -> Result<(), CopyError> {
    let mut differences = String::new();
    for (table, want) in copied {
        let got = target_sum(pg, table)
            .await
            .map_err(|e| CopyError(format!("Reading {} back failed: {e}", table.name)))?;
        if got != *want {
            differences += &format!(
                "\n  {}: {} row(s) in SQLite, {} in PostgreSQL{}",
                table.name,
                want.rows,
                got.rows,
                if got.rows == want.rows {
                    ", with other values"
                } else {
                    ""
                }
            );
        }
    }
    if differences.is_empty() {
        return Ok(());
    }
    fail(format!(
        "The copy differs from the source, nothing was kept:{differences}"
    ))
}

/// Returns the sum of the source rows.
async fn copy_table(
    source: &mut SqliteConnection,
    pg: &mut PgConnection,
    table: &Table,
) -> Result<Sum, CopyError> {
    let statement = format!(
        "COPY {} ({}) FROM STDIN",
        quote(&table.name),
        table.column_list()
    );
    let mut copy = pg.copy_in_raw(&statement).await?;
    let mut sum = Sum::default();
    let mut after = i64::MIN;
    loop {
        let rows = next_rows(source, table, &mut after).await?;
        if rows.is_empty() {
            break;
        }
        let mut data = Vec::new();
        for row in &rows {
            let mut values = Vec::with_capacity(table.columns.len());
            for (i, column) in table.columns.iter().enumerate() {
                let value = decode(row, i, column)
                    .map_err(|why| CopyError(format!("column {}: {why}", column.name)))?;
                if i > 0 {
                    data.push(b'\t');
                }
                write_field(&mut data, &value);
                values.push(value);
            }
            data.push(b'\n');
            sum.add(table, &values)?;
        }
        copy.send(data).await?;
    }
    copy.finish().await?;
    // Counted by SQLite itself, so that a row the paging missed is noticed.
    let rows: i64 = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT count(*) FROM {}",
        quote(&table.name)
    )))
    .fetch_one(&mut *source)
    .await?;
    if sum.rows != rows.unsigned_abs() {
        return fail(format!("{rows} rows in SQLite, {} read", sum.rows));
    }
    // Not only the highest value: SQLite never reuses an AUTOINCREMENT number, and `server_events` is pruned.
    for column in table.columns.iter().filter(|c| c.identity) {
        let last: i64 = sqlx::query_scalar(AssertSqlSafe(format!(
            "SELECT max(coalesce((SELECT max({}) FROM {}), 0), coalesce((SELECT seq FROM sqlite_sequence WHERE name = ?), 0))",
            quote(&column.name),
            quote(&table.name)
        )))
        .bind(&table.name)
        .fetch_one(&mut *source)
        .await?;
        if last > 0 {
            sqlx::query("SELECT setval(pg_get_serial_sequence(quote_ident($1), $2), $3)")
                .bind(&table.name)
                .bind(&column.name)
                .bind(last)
                .execute(&mut *pg)
                .await?;
        }
    }
    Ok(sum)
}

/// Copies the SQLite database at `source` into the empty PostgreSQL database `target`, compares the two and returns
/// the sum of each table, in copy order. On an error or a difference the target holds the schema and no rows, so the copy can be run again.
pub async fn copy_to_pg(source: &Path, target: &PgPool) -> Result<Vec<(String, Sum)>, CopyError> {
    let source = open_source(source).await?;
    let result = async {
        let mut pg = target.acquire().await?;
        check_target(&mut pg).await?;
        // Before the migrations as well: they must not touch a database that is already in use.
        check_empty(&mut pg).await?;
        drop(pg);
        pg::run_migrations(target).await?;

        // One snapshot of the source for the check and the copy.
        let mut lite = source.begin().await?;
        let mut tx = target.begin().await?;
        // Keeps an AWM server that was started on the target from writing during the copy.
        sqlx::query("SELECT pg_advisory_xact_lock($1)")
            .bind(WRITE_LOCK)
            .execute(&mut *tx)
            .await?;
        check_empty(&mut tx).await?;
        let tables = tables(&mut lite, &mut tx).await?;
        check_source(&mut lite, &tables).await?;
        let mut copied = Vec::new();
        for table in tables {
            let sum = copy_table(&mut lite, &mut tx, &table)
                .await
                .map_err(|e| CopyError(format!("Copying {} failed: {e}", table.name)))?;
            copied.push((table, sum));
        }
        // After the last table: a trigger may write to a table that was copied before.
        verify(&mut tx, &copied).await?;
        // Without statistics the first requests get bad plans, until autovacuum comes.
        sqlx::raw_sql("ANALYZE").execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(copied.into_iter().map(|(t, sum)| (t.name, sum)).collect())
    }
    .await;
    source.close().await;
    result
}

#[cfg(test)]
mod tests;
