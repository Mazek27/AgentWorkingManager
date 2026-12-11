//! Numbers as JavaScript's `JSON.stringify` prints them: an integral f64 (`3.0`) is written `3`, `-0` is `0`, the
//! rest unchanged. `serde_json` prints `3.0`, so every f64 field that Node emits from a JS number goes through here
//! (`serialize_with`); a whole number is emitted as an integer when it is exactly representable.
use serde::Serializer;

/// `#[serde(serialize_with = "crate::js_num::f64")]`
pub fn f64<S: Serializer>(v: &f64, s: S) -> Result<S::Ok, S::Error> {
    if v.is_finite() && v.fract() == 0.0 && v.abs() < 9_007_199_254_740_992.0 {
        s.serialize_i64(*v as i64)
    } else {
        s.serialize_f64(*v)
    }
}

/// `Option<f64>` (`null` when None; pair with `skip_serializing_if` where the field is optional).
pub fn opt<S: Serializer>(v: &Option<f64>, s: S) -> Result<S::Ok, S::Error> {
    match v {
        Some(n) => f64(n, s),
        None => s.serialize_none(),
    }
}

/// `Option<Option<f64>>` of the `dopt` fields: outer None = absent (skipped by the caller), inner None = `null`.
pub mod dopt {
    use serde::{Deserialize, Deserializer, Serializer};
    pub fn serialize<S: Serializer>(v: &Option<Option<f64>>, s: S) -> Result<S::Ok, S::Error> {
        match v {
            Some(inner) => super::opt(inner, s),
            None => s.serialize_none(),
        }
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Option<f64>>, D::Error> {
        Option::<f64>::deserialize(d).map(Some)
    }
}

#[cfg(test)]
mod tests {
    #[derive(serde::Serialize)]
    struct T {
        #[serde(serialize_with = "super::f64")]
        a: f64,
    }
    // Values from Node: JSON.stringify([3, 0, 0.1, 1e21, -0, 2.5]) === "[3,0,0.1,1e+21,0,2.5]"
    #[test]
    fn integral_floats_print_like_json_stringify() {
        let s = |a| serde_json::to_string(&T { a }).unwrap();
        assert_eq!(s(3.0), r#"{"a":3}"#);
        assert_eq!(s(0.0), r#"{"a":0}"#);
        assert_eq!(s(-0.0), r#"{"a":0}"#);
        assert_eq!(s(0.1), r#"{"a":0.1}"#);
        assert_eq!(s(2.5), r#"{"a":2.5}"#);
        assert_eq!(s(1e21), r#"{"a":1e+21}"#);
    }
}
