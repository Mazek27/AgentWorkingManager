//! One query layer for SQLite and PostgreSQL (AWM-774): [`query`], [`query_as`], [`query_scalar`], [`Conn`] and
//! [`Pool`] have the shape of their sqlx namesakes and run on whichever database [`crate::Db::open`] was given.
//!
//! A statement is written once: `?` / `?N` placeholders (`$n` on PostgreSQL), and the PostgreSQL casts and
//! `COLLATE "C"` inline (stripped for SQLite). SQLite's `json_each`, `json_array_length`, `json_group_array` and
//! `json_valid` are renamed for PostgreSQL ([`PG_JSON`]). Branch on [`Conn::is_pg`] only when that is not enough.

use crate::cols::{Cols, Column};
use sqlx::postgres::{PgConnection, PgPool, PgRow, Postgres};
use sqlx::sqlite::{Sqlite, SqliteConnection, SqlitePool, SqliteRow};
use sqlx::{AssertSqlSafe, FromRow, Transaction, pool::PoolConnection};
use std::borrow::Cow;
use std::marker::PhantomData;

type R<T> = Result<T, sqlx::Error>;

// "awm-writ": the advisory lock that makes PostgreSQL run one writer at a time, as SQLite does.
pub(crate) const WRITE_LOCK: i64 = 0x6177_6d2d_7772_6974;

/// Takes the write lock for the rest of the current PostgreSQL transaction (no-op on SQLite, whose transaction holds
/// it). [`crate::Db::mutate`] does this itself; only a transaction opened another way has to call it.
pub async fn write_lock(conn: &mut Conn) -> R<()> {
    if !conn.is_pg() {
        return Ok(());
    }
    limit_lock_wait(conn).await?;
    query("SELECT pg_advisory_xact_lock(?)")
        .bind(WRITE_LOCK)
        .execute(conn)
        .await?;
    Ok(())
}

/// Limits every lock wait of the current PostgreSQL transaction to 5 s, the `busy_timeout` of the SQLite side.
pub(crate) async fn limit_lock_wait(conn: &mut Conn) -> R<()> {
    query("SET LOCAL lock_timeout = '5s'")
        .execute(conn)
        .await
        .map(|_| ())
}

/// A connection of either database: a pooled one, or one inside a transaction (which rolls back when dropped).
#[derive(Debug)]
pub enum Conn {
    /// SQLite, autocommit.
    Lite(PoolConnection<Sqlite>),
    /// SQLite transaction.
    LiteTx(Transaction<'static, Sqlite>),
    /// PostgreSQL, autocommit.
    Pg(PoolConnection<Postgres>),
    /// PostgreSQL transaction.
    PgTx(Transaction<'static, Postgres>),
}

enum Raw<'a> {
    Lite(&'a mut SqliteConnection),
    Pg(&'a mut PgConnection),
}

impl Conn {
    fn raw(&mut self) -> Raw<'_> {
        match self {
            Conn::Lite(c) => Raw::Lite(c),
            Conn::LiteTx(t) => Raw::Lite(t),
            Conn::Pg(c) => Raw::Pg(c),
            Conn::PgTx(t) => Raw::Pg(t),
        }
    }

    /// True on PostgreSQL.
    pub fn is_pg(&self) -> bool {
        matches!(self, Conn::Pg(_) | Conn::PgTx(_))
    }

    /// The SQLite connection, for SQLite-only code.
    pub fn sqlite(&mut self) -> Option<&mut SqliteConnection> {
        match self.raw() {
            Raw::Lite(c) => Some(c),
            Raw::Pg(_) => None,
        }
    }

    /// Commits a transaction; nothing to do for an autocommit connection.
    pub async fn commit(self) -> R<()> {
        match self {
            Conn::LiteTx(t) => t.commit().await,
            Conn::PgTx(t) => t.commit().await,
            Conn::Lite(_) | Conn::Pg(_) => Ok(()),
        }
    }

    /// Rolls a transaction back.
    pub async fn rollback(self) -> R<()> {
        match self {
            Conn::LiteTx(t) => t.rollback().await,
            Conn::PgTx(t) => t.rollback().await,
            Conn::Lite(_) | Conn::Pg(_) => Ok(()),
        }
    }
}

/// The pool of either database.
#[derive(Debug, Clone)]
pub enum Pool {
    /// SQLite.
    Lite(SqlitePool),
    /// PostgreSQL.
    Pg(PgPool),
}

impl Pool {
    /// True on PostgreSQL.
    pub fn is_pg(&self) -> bool {
        matches!(self, Pool::Pg(_))
    }

    /// The SQLite pool, for SQLite-only code.
    pub fn sqlite(&self) -> Option<&SqlitePool> {
        match self {
            Pool::Lite(p) => Some(p),
            Pool::Pg(_) => None,
        }
    }

    /// The PostgreSQL pool.
    pub fn pg(&self) -> Option<&PgPool> {
        match self {
            Pool::Pg(p) => Some(p),
            Pool::Lite(_) => None,
        }
    }

    /// An autocommit connection.
    pub async fn acquire(&self) -> R<Conn> {
        Ok(match self {
            Pool::Lite(p) => Conn::Lite(p.acquire().await?),
            Pool::Pg(p) => Conn::Pg(p.acquire().await?),
        })
    }

    /// A transaction for reading one snapshot; writes go through [`crate::Db::mutate`].
    pub async fn begin(&self) -> R<Conn> {
        Ok(match self {
            Pool::Lite(p) => Conn::LiteTx(p.begin().await?),
            Pool::Pg(p) => Conn::PgTx(
                p.begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ")
                    .await?,
            ),
        })
    }

    /// Closes the pool.
    pub async fn close(&self) {
        match self {
            Pool::Lite(p) => p.close().await,
            Pool::Pg(p) => p.close().await,
        }
    }
}

/// Where a statement runs: a connection, or a pool (one autocommit connection for that statement).
pub enum Target<'a> {
    /// The given connection.
    Conn(&'a mut Conn),
    /// Any connection of the pool.
    Pool(&'a Pool),
}

impl<'a> From<&'a mut Conn> for Target<'a> {
    fn from(c: &'a mut Conn) -> Self {
        Target::Conn(c)
    }
}

impl<'a> From<&'a Pool> for Target<'a> {
    fn from(p: &'a Pool) -> Self {
        Target::Pool(p)
    }
}

/// A bound parameter. The type is kept for `NULL`, which PostgreSQL wants typed.
#[derive(Debug, Clone)]
pub enum Value {
    /// `text`.
    Text(Option<String>),
    /// `bigint`.
    Int(Option<i64>),
    /// `double precision`.
    Real(Option<f64>),
    /// `boolean` (0 / 1 on SQLite).
    Bool(Option<bool>),
    /// `bytea` / `BLOB`.
    Bytes(Option<Vec<u8>>),
}

macro_rules! value_from {
    ($variant:ident: $($t:ty => $conv:expr),* $(,)?) => {$(
        impl From<$t> for Value {
            fn from(v: $t) -> Self {
                let f: fn($t) -> _ = $conv;
                Value::$variant(f(v))
            }
        }
    )*};
}
value_from!(Text:
    &str => |v| Some(v.to_string()),
    &&str => |v| Some(v.to_string()),
    String => Some,
    &String => |v| Some(v.clone()),
    Cow<'_, str> => |v| Some(v.into_owned()),
    Option<&str> => |v| v.map(str::to_string),
    Option<String> => |v| v,
    Option<&String> => |v| v.cloned(),
    &Option<String> => |v| v.clone(),
    &Option<&str> => |v| v.map(str::to_string),
);
value_from!(Int:
    i64 => Some,
    &i64 => |v| Some(*v),
    i32 => |v| Some(v.into()),
    u32 => |v| Some(v.into()),
    Option<i64> => |v| v,
    &Option<i64> => |v| *v,
    Option<i32> => |v| v.map(Into::into),
);
value_from!(Real: f64 => Some, Option<f64> => |v| v, &Option<f64> => |v| *v);
value_from!(Bool: bool => Some, &bool => |v| Some(*v), Option<bool> => |v| v);
value_from!(Bytes: Vec<u8> => Some, &[u8] => |v| Some(v.to_vec()), &Vec<u8> => |v| Some(v.clone()));

/// SQL that is safe to run: a constant, or built text the caller vouches for with [`AssertSqlSafe`].
pub trait IntoSql {
    #[doc(hidden)]
    fn into_sql(self) -> Cow<'static, str>;
}

impl IntoSql for &'static str {
    fn into_sql(self) -> Cow<'static, str> {
        self.into()
    }
}

impl IntoSql for AssertSqlSafe<String> {
    fn into_sql(self) -> Cow<'static, str> {
        self.0.into()
    }
}

impl IntoSql for AssertSqlSafe<&str> {
    fn into_sql(self) -> Cow<'static, str> {
        self.0.to_string().into()
    }
}

/// The casts that only PostgreSQL knows, longest first where one is a prefix of another.
const PG_ONLY: &[&str] = &[
    "::double precision",
    "::boolean",
    "::bigint",
    "::jsonb",
    "::json",
    "::text",
    " COLLATE \"C\"",
];

/// SQLite's JSON functions and their PostgreSQL namesakes. `json_each` yields the column `value` on both (arrays of
/// strings only: a number would differ); a `?` as its argument is bound as text, so it gets `::jsonb`.
const PG_JSON: &[(&str, &str)] = &[
    ("json_each(", "jsonb_array_elements_text("),
    ("json_array_length(", "jsonb_array_length("),
    ("json_group_array(", "jsonb_agg("),
];

/// The statement for one database. Quoted text and `--` comments are left alone.
pub fn dialect_sql(sql: Cow<'static, str>, pg: bool) -> Cow<'static, str> {
    let touched = if pg {
        sql.contains('?') || sql.contains("json_")
    } else {
        PG_ONLY.iter().any(|p| sql.contains(p))
    };
    if !touched {
        return sql;
    }
    let mut out = String::with_capacity(sql.len() + 16);
    let mut rest: &str = &sql;
    let mut n = 0;
    while let Some(c) = rest.chars().next() {
        if !pg && let Some(p) = PG_ONLY.iter().find(|p| rest.starts_with(**p)) {
            rest = &rest[p.len()..];
            continue;
        }
        // Every `LIKE` with an `ESCAPE` is a user search, which ignores ASCII case as SQLite's `LIKE` does.
        if pg && rest.starts_with("LIKE ? ESCAPE") {
            out.push('I');
        }
        if pg && c == 'j' {
            if let Some((from, to)) = PG_JSON.iter().find(|(from, _)| rest.starts_with(from)) {
                out.push_str(to);
                rest = &rest[from.len()..];
                if *from == "json_each(" && rest.starts_with('?') {
                    let end = 1 + rest[1..].bytes().take_while(u8::is_ascii_digit).count();
                    n += 1;
                    let number = if end == 1 {
                        n.to_string()
                    } else {
                        rest[1..end].to_string()
                    };
                    out.push_str(&format!("${number}::jsonb"));
                    rest = &rest[end..];
                }
                continue;
            }
            // `json_valid(column)`: a column name only.
            if let Some((arg, tail)) = rest
                .strip_prefix("json_valid(")
                .and_then(|r| r.split_once(')'))
            {
                out.push_str(&format!("({arg} IS JSON)"));
                rest = tail;
                continue;
            }
        }
        let mut len = c.len_utf8();
        match c {
            '\'' | '"' => len = rest[1..].find(c).map_or(rest.len(), |i| i + 2),
            '-' if rest.starts_with("--") => len = rest.find('\n').unwrap_or(rest.len()),
            '?' if pg => {
                let digits = rest[1..].bytes().take_while(u8::is_ascii_digit).count();
                n += 1;
                out.push('$');
                if digits == 0 {
                    out.push_str(&n.to_string());
                } else {
                    out.push_str(&rest[1..=digits]);
                }
                rest = &rest[1 + digits..];
                continue;
            }
            _ => {}
        }
        out.push_str(&rest[..len]);
        rest = &rest[len..];
    }
    out.into()
}

/// A row of either database, for code that reads columns by hand.
pub enum Row {
    /// SQLite.
    Lite(SqliteRow),
    /// PostgreSQL.
    Pg(PgRow),
}

impl Row {
    /// The column `name`; see [`crate::cols`].
    pub fn col<T: Column>(&self, name: &str) -> R<T> {
        match self {
            Row::Lite(r) => r.col(name),
            Row::Pg(r) => r.col(name),
        }
    }

    /// [`Row::col`], under the name sqlx code knows.
    pub fn try_get<T: Column>(&self, name: &str) -> R<T> {
        self.col(name)
    }

    /// `sqlx::Row::get`, by name or position; panics on a missing column or another type.
    pub fn get<T, I>(&self, index: I) -> T
    where
        I: sqlx::ColumnIndex<SqliteRow> + sqlx::ColumnIndex<PgRow>,
        T: for<'r> sqlx::Decode<'r, Sqlite> + sqlx::Type<Sqlite>,
        T: for<'r> sqlx::Decode<'r, Postgres> + sqlx::Type<Postgres>,
    {
        use sqlx::Row as _;
        match self {
            Row::Lite(r) => r.get(index),
            Row::Pg(r) => r.get(index),
        }
    }

    /// The whole row as `T`.
    pub fn read<T: Decode>(&self) -> R<T> {
        match self {
            Row::Lite(r) => T::from_row(r),
            Row::Pg(r) => T::from_row(r),
        }
    }
}

/// What [`query_as`] can return: a tuple, or a struct with a `FromRow` for both databases.
pub trait Decode:
    for<'r> FromRow<'r, SqliteRow> + for<'r> FromRow<'r, PgRow> + Send + Unpin
{
}

impl<T> Decode for T where
    T: for<'r> FromRow<'r, SqliteRow> + for<'r> FromRow<'r, PgRow> + Send + Unpin
{
}

/// Result of [`Query::execute`].
#[derive(Debug, Clone, Copy)]
pub struct Done(u64);

impl Done {
    /// Rows inserted, updated or deleted.
    pub fn rows_affected(&self) -> u64 {
        self.0
    }
}

macro_rules! bind_all {
    ($sql:expr, $args:expr) => {{
        let mut q = sqlx::query(AssertSqlSafe($sql));
        for a in $args {
            q = match a {
                Value::Text(v) => q.bind(v),
                Value::Int(v) => q.bind(v),
                Value::Real(v) => q.bind(v),
                Value::Bool(v) => q.bind(v),
                Value::Bytes(v) => q.bind(v),
            };
        }
        q
    }};
}

/// A statement and its parameters.
#[must_use = "a query does nothing until it is run"]
pub struct Query {
    sql: Cow<'static, str>,
    args: Vec<Value>,
}

/// Like `sqlx::query`.
pub fn query(sql: impl IntoSql) -> Query {
    Query {
        sql: sql.into_sql(),
        args: Vec::new(),
    }
}

enum Fetch {
    All,
    Optional,
}

impl Query {
    /// Binds the next placeholder.
    pub fn bind(mut self, v: impl Into<Value>) -> Self {
        self.args.push(v.into());
        self
    }

    /// Runs a statement without rows.
    pub async fn execute<'a>(self, target: impl Into<Target<'a>>) -> R<Done> {
        let mut pooled;
        let conn = match target.into() {
            Target::Conn(c) => c,
            Target::Pool(p) => {
                pooled = p.acquire().await?;
                &mut pooled
            }
        };
        Ok(Done(match conn.raw() {
            Raw::Lite(c) => bind_all!(dialect_sql(self.sql, false).into_owned(), self.args)
                .execute(c)
                .await?
                .rows_affected(),
            Raw::Pg(c) => bind_all!(dialect_sql(self.sql, true).into_owned(), self.args)
                .execute(c)
                .await?
                .rows_affected(),
        }))
    }

    async fn rows(self, target: Target<'_>, how: Fetch) -> R<Vec<Row>> {
        let mut pooled;
        let conn = match target {
            Target::Conn(c) => c,
            Target::Pool(p) => {
                pooled = p.acquire().await?;
                &mut pooled
            }
        };
        macro_rules! run {
            ($c:expr, $pg:expr, $row:path) => {{
                let q = bind_all!(dialect_sql(self.sql, $pg).into_owned(), self.args);
                match how {
                    Fetch::All => q.fetch_all($c).await?.into_iter().map($row).collect(),
                    Fetch::Optional => q.fetch_optional($c).await?.into_iter().map($row).collect(),
                }
            }};
        }
        Ok(match conn.raw() {
            Raw::Lite(c) => run!(c, false, Row::Lite),
            Raw::Pg(c) => run!(c, true, Row::Pg),
        })
    }

    /// All rows.
    pub async fn fetch_all<'a>(self, target: impl Into<Target<'a>>) -> R<Vec<Row>> {
        self.rows(target.into(), Fetch::All).await
    }

    /// The first row, if any.
    pub async fn fetch_optional<'a>(self, target: impl Into<Target<'a>>) -> R<Option<Row>> {
        Ok(self.rows(target.into(), Fetch::Optional).await?.pop())
    }

    /// The first row; `RowNotFound` without one.
    pub async fn fetch_one<'a>(self, target: impl Into<Target<'a>>) -> R<Row> {
        self.fetch_optional(target)
            .await?
            .ok_or(sqlx::Error::RowNotFound)
    }
}

/// A [`Query`] whose rows are read as `T`.
#[must_use = "a query does nothing until it is run"]
pub struct QueryAs<T>(Query, PhantomData<fn() -> T>);

/// Like `sqlx::query_as` (also with `::<_, T>`).
pub fn query_as<S: IntoSql, T: Decode>(sql: S) -> QueryAs<T> {
    QueryAs(query(sql), PhantomData)
}

impl<T: Decode> QueryAs<T> {
    /// Binds the next placeholder.
    pub fn bind(mut self, v: impl Into<Value>) -> Self {
        self.0 = self.0.bind(v);
        self
    }

    /// All rows.
    pub async fn fetch_all<'a>(self, target: impl Into<Target<'a>>) -> R<Vec<T>> {
        let rows = self.0.fetch_all(target).await?;
        rows.iter().map(Row::read).collect()
    }

    /// The first row, if any.
    pub async fn fetch_optional<'a>(self, target: impl Into<Target<'a>>) -> R<Option<T>> {
        let row = self.0.fetch_optional(target).await?;
        row.as_ref().map(Row::read).transpose()
    }

    /// The first row; `RowNotFound` without one.
    pub async fn fetch_one<'a>(self, target: impl Into<Target<'a>>) -> R<T> {
        self.0.fetch_one(target).await?.read()
    }
}

/// A [`Query`] whose first column is read as `T`.
#[must_use = "a query does nothing until it is run"]
pub struct QueryScalar<T>(Query, PhantomData<fn() -> T>);

/// Like `sqlx::query_scalar` (also with `::<_, T>`).
pub fn query_scalar<S: IntoSql, T>(sql: S) -> QueryScalar<T>
where
    (T,): Decode,
{
    QueryScalar(query(sql), PhantomData)
}

impl<T> QueryScalar<T>
where
    (T,): Decode,
{
    /// Binds the next placeholder.
    pub fn bind(mut self, v: impl Into<Value>) -> Self {
        self.0 = self.0.bind(v);
        self
    }

    /// All values.
    pub async fn fetch_all<'a>(self, target: impl Into<Target<'a>>) -> R<Vec<T>> {
        let rows = self.0.fetch_all(target).await?;
        rows.iter().map(|r| r.read::<(T,)>().map(|t| t.0)).collect()
    }

    /// The first value, if any.
    pub async fn fetch_optional<'a>(self, target: impl Into<Target<'a>>) -> R<Option<T>> {
        let row = self.0.fetch_optional(target).await?;
        row.map(|r| r.read::<(T,)>().map(|t| t.0)).transpose()
    }

    /// The first value; `RowNotFound` without a row.
    pub async fn fetch_one<'a>(self, target: impl Into<Target<'a>>) -> R<T> {
        Ok(self.0.fetch_one(target).await?.read::<(T,)>()?.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_statement_serves_both_databases() {
        let sql = "SELECT a::text, '?::text' FROM t -- why?\nWHERE b = ? AND c = ?1 AND d = lower(? COLLATE \"C\") AND e = ?::jsonb";
        assert_eq!(
            dialect_sql(sql.into(), true),
            "SELECT a::text, '?::text' FROM t -- why?\nWHERE b = $1 AND c = $1 AND d = lower($3 COLLATE \"C\") AND e = $4::jsonb"
        );
        assert_eq!(
            dialect_sql(sql.into(), false),
            "SELECT a, '?::text' FROM t -- why?\nWHERE b = ? AND c = ?1 AND d = lower(?) AND e = ?"
        );
    }

    #[test]
    fn json_functions_are_renamed_for_postgresql() {
        let sql = "SELECT json_array_length(a) FROM t, json_each(a) j, json_each(?) k WHERE json_valid(t.a) AND b IN (SELECT value FROM json_each(?2)) AND c LIKE ? ESCAPE '!' AND d LIKE 'x.%'";
        assert_eq!(
            dialect_sql(sql.into(), true),
            "SELECT jsonb_array_length(a) FROM t, jsonb_array_elements_text(a) j, jsonb_array_elements_text($1::jsonb) k WHERE (t.a IS JSON) AND b IN (SELECT value FROM jsonb_array_elements_text($2::jsonb)) AND c ILIKE $3 ESCAPE '!' AND d LIKE 'x.%'"
        );
        assert_eq!(dialect_sql(sql.into(), false), sql);
    }
}
