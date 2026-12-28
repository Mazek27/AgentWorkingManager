//! The query layer: [`query`], [`query_as`], [`query_scalar`], [`Conn`] and [`Pool`] have the shape of their sqlx
//! namesakes. A statement is PostgreSQL SQL with `?` / `?N` placeholders, which are sent as `$n`.

use crate::cols::{Cols, Column};
use sqlx::postgres::{PgConnection, PgPool, PgRow, Postgres};
use sqlx::{AssertSqlSafe, FromRow, Transaction, pool::PoolConnection};
use std::borrow::Cow;
use std::marker::PhantomData;

type R<T> = Result<T, sqlx::Error>;

// "awm-writ": the advisory lock that makes PostgreSQL run one writer at a time.
pub(crate) const WRITE_LOCK: i64 = 0x6177_6d2d_7772_6974;

/// Takes the write lock for the rest of the current transaction. [`crate::Db::mutate`] does this itself; only a
/// transaction opened another way has to call it.
pub async fn write_lock(conn: &mut Conn) -> R<()> {
    limit_lock_wait(conn).await?;
    query("SELECT pg_advisory_xact_lock(?)")
        .bind(WRITE_LOCK)
        .execute(conn)
        .await?;
    Ok(())
}

/// Limits every lock wait of the current transaction to 5 s.
pub(crate) async fn limit_lock_wait(conn: &mut Conn) -> R<()> {
    query("SET LOCAL lock_timeout = '5s'")
        .execute(conn)
        .await
        .map(|_| ())
}

/// A connection: a pooled one, or one inside a transaction (which rolls back when dropped).
#[derive(Debug)]
pub enum Conn {
    /// Autocommit.
    Pooled(PoolConnection<Postgres>),
    /// Inside a transaction.
    Tx(Transaction<'static, Postgres>),
}

impl Conn {
    fn raw(&mut self) -> &mut PgConnection {
        match self {
            Conn::Pooled(c) => c,
            Conn::Tx(t) => t,
        }
    }

    /// Commits a transaction; nothing to do for an autocommit connection.
    pub async fn commit(self) -> R<()> {
        match self {
            Conn::Tx(t) => t.commit().await,
            Conn::Pooled(_) => Ok(()),
        }
    }

    /// Rolls a transaction back.
    pub async fn rollback(self) -> R<()> {
        match self {
            Conn::Tx(t) => t.rollback().await,
            Conn::Pooled(_) => Ok(()),
        }
    }
}

/// The connection pool.
#[derive(Debug, Clone)]
pub struct Pool(pub(crate) PgPool);

impl Pool {
    /// The sqlx pool.
    pub fn pg(&self) -> &PgPool {
        &self.0
    }

    /// An autocommit connection.
    pub async fn acquire(&self) -> R<Conn> {
        Ok(Conn::Pooled(self.0.acquire().await?))
    }

    /// A transaction for reading one snapshot; writes go through [`crate::Db::mutate`].
    pub async fn begin(&self) -> R<Conn> {
        Ok(Conn::Tx(
            self.0
                .begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ")
                .await?,
        ))
    }

    /// Closes the pool.
    pub async fn close(&self) {
        self.0.close().await;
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
    /// `boolean`.
    Bool(Option<bool>),
    /// `bytea`.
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

/// `sql` with its `?` / `?N` placeholders as `$n`. Quoted text and `--` comments are left alone.
fn numbered(sql: Cow<'static, str>) -> Cow<'static, str> {
    if !sql.contains('?') {
        return sql;
    }
    let mut out = String::with_capacity(sql.len() + 16);
    let mut rest: &str = &sql;
    let mut n = 0;
    while let Some(c) = rest.chars().next() {
        let mut len = c.len_utf8();
        match c {
            '\'' | '"' => len = rest[1..].find(c).map_or(rest.len(), |i| i + 2),
            '-' if rest.starts_with("--") => len = rest.find('\n').unwrap_or(rest.len()),
            '?' => {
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

/// A row, for code that reads columns by hand.
pub struct Row(PgRow);

impl Row {
    /// The column `name`; see [`crate::cols`].
    pub fn col<T: Column>(&self, name: &str) -> R<T> {
        self.0.col(name)
    }

    /// [`Row::col`], under the name sqlx code knows.
    pub fn try_get<T: Column>(&self, name: &str) -> R<T> {
        self.col(name)
    }

    /// `sqlx::Row::get`, by name or position; panics on a missing column or another type.
    pub fn get<T, I>(&self, index: I) -> T
    where
        I: sqlx::ColumnIndex<PgRow>,
        T: for<'r> sqlx::Decode<'r, Postgres> + sqlx::Type<Postgres>,
    {
        sqlx::Row::get(&self.0, index)
    }

    /// The whole row as `T`.
    pub fn read<T: Decode>(&self) -> R<T> {
        T::from_row(&self.0)
    }
}

/// What [`query_as`] can return: a tuple, or a struct with a `FromRow`.
pub trait Decode: for<'r> FromRow<'r, PgRow> + Send + Unpin {}

impl<T> Decode for T where T: for<'r> FromRow<'r, PgRow> + Send + Unpin {}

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
    ($query:expr) => {{
        let mut q = sqlx::query(AssertSqlSafe(numbered($query.sql).into_owned()));
        for a in $query.args {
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
        let done = bind_all!(self).execute(conn.raw()).await?;
        Ok(Done(done.rows_affected()))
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
        let q = bind_all!(self);
        let rows = match how {
            Fetch::All => q.fetch_all(conn.raw()).await?,
            Fetch::Optional => q.fetch_optional(conn.raw()).await?.into_iter().collect(),
        };
        Ok(rows.into_iter().map(Row).collect())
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
    fn placeholders_are_numbered_outside_quotes_and_comments() {
        let sql = "SELECT a::text, '?::text' FROM t -- why?\nWHERE b = ? AND c = ?1 AND \"d?\" = lower(? COLLATE \"C\") AND e = ?::jsonb";
        assert_eq!(
            numbered(sql.into()),
            "SELECT a::text, '?::text' FROM t -- why?\nWHERE b = $1 AND c = $1 AND \"d?\" = lower($3 COLLATE \"C\") AND e = $4::jsonb"
        );
    }
}
