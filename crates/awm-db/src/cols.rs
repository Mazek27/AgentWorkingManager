//! One row-to-struct mapping for both databases: the `*Row` types of [`crate::rows`] read their fields through
//! [`Cols::col`]. On PostgreSQL a `String` field also takes `json` / `jsonb` and returns the text.

use sqlx::postgres::{PgRow, PgValueFormat};
use sqlx::sqlite::SqliteRow;
use sqlx::{Row, TypeInfo, ValueRef};

/// A field type of a row struct.
pub trait Column: Sized {
    #[doc(hidden)]
    fn sqlite(row: &SqliteRow, name: &str) -> Result<Self, sqlx::Error>;
    #[doc(hidden)]
    fn pg(row: &PgRow, name: &str) -> Result<Self, sqlx::Error>;
}

/// A database row the row types can be read from.
pub trait Cols: Row {
    fn col<T: Column>(&self, name: &str) -> Result<T, sqlx::Error>;
}

impl Cols for SqliteRow {
    fn col<T: Column>(&self, name: &str) -> Result<T, sqlx::Error> {
        T::sqlite(self, name)
    }
}

impl Cols for PgRow {
    fn col<T: Column>(&self, name: &str) -> Result<T, sqlx::Error> {
        T::pg(self, name)
    }
}

macro_rules! same_decode {
    ($($t:ty),*) => {$(
        impl Column for $t {
            fn sqlite(row: &SqliteRow, name: &str) -> Result<Self, sqlx::Error> {
                row.try_get(name)
            }
            fn pg(row: &PgRow, name: &str) -> Result<Self, sqlx::Error> {
                row.try_get(name)
            }
        }
    )*};
}
same_decode!(bool, i64, f64, Option<bool>, Option<i64>, Option<f64>);

impl Column for String {
    fn sqlite(row: &SqliteRow, name: &str) -> Result<Self, sqlx::Error> {
        row.try_get(name)
    }
    fn pg(row: &PgRow, name: &str) -> Result<Self, sqlx::Error> {
        match json_text(row, name)? {
            Some(text) => Ok(text),
            None => row.try_get(name),
        }
    }
}

impl Column for Option<String> {
    fn sqlite(row: &SqliteRow, name: &str) -> Result<Self, sqlx::Error> {
        row.try_get(name)
    }
    fn pg(row: &PgRow, name: &str) -> Result<Self, sqlx::Error> {
        match json_text(row, name)? {
            Some(text) => Ok(Some(text)),
            None => row.try_get(name),
        }
    }
}

/// The text of a non-NULL `json` / `jsonb` value, which sqlx does not decode into `String`; `None` for anything else.
fn json_text(row: &PgRow, name: &str) -> Result<Option<String>, sqlx::Error> {
    let value = row.try_get_raw(name)?;
    let kind = value.type_info().name().to_string();
    if value.is_null() || (kind != "JSON" && kind != "JSONB") {
        return Ok(None);
    }
    let decode = |source| sqlx::Error::ColumnDecode {
        index: name.into(),
        source,
    };
    // Binary `jsonb` starts with a version byte.
    let skip = usize::from(kind == "JSONB" && value.format() == PgValueFormat::Binary);
    let bytes = value.as_bytes().map_err(decode)?;
    let text = std::str::from_utf8(&bytes[skip..]).map_err(|e| decode(Box::new(e)))?;
    Ok(Some(text.to_string()))
}
