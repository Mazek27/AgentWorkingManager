//! Typed parse of a request body / tool input: the zod issues for a wrong shape (missing field, wrong type, unknown enum
//! value) come from the JSON Schema `schemars` derives for the Rust type, then serde parses, then the type's
//! `validate_*` runs. zod reports shape and limit issues in one list in field order; here a wrong shape is reported
//! alone (the limit checks need parsed values).
//!
//! shortcut: unions (`anyOf` / `oneOf` that are not `T | null` or an enum) are left to serde and `.optional()` fields
//! also accept `null` (the derive cannot tell `.optional()` from `.nullable()`); upgrade when a parity case needs it.
use crate::errors::{Issue, PathSeg};
use crate::issues::{
    Check, ValidationError, int_range, invalid_nan, invalid_option, invalid_stringbool,
    invalid_type, invalid_union, received,
};
use schemars::{JsonSchema, schema_for};
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::any::TypeId;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

fn schema_of<T: JsonSchema + 'static>() -> Arc<Value> {
    static CACHE: OnceLock<Mutex<HashMap<TypeId, Arc<Value>>>> = OnceLock::new();
    let mut m = CACHE
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    m.entry(TypeId::of::<T>())
        .or_insert_with(|| Arc::new(schema_for!(T).to_value()))
        .clone()
}

/// Reads `raw` as `T` and runs `validate`; the error carries every issue in zod's shape.
pub fn parse_checked<T: DeserializeOwned + JsonSchema + 'static>(
    raw: Value,
    validate: impl FnOnce(&T) -> Check,
) -> Result<T, ValidationError> {
    let issues = shape_issues(&schema_of::<T>(), &raw);
    if !issues.is_empty() {
        return Err(ValidationError::new(issues));
    }
    let value: T =
        serde_json::from_value(raw).map_err(|e| ValidationError::custom(e.to_string()))?;
    validate(&value)?;
    Ok(value)
}

/// The shape issues of `raw` against a JSON Schema (`$defs` at its root).
pub fn shape_issues(root: &Value, raw: &Value) -> Vec<Issue> {
    let mut out = Vec::new();
    walk(root, false, root, Some(raw), &mut Vec::new(), &mut out);
    out
}

/// Like [`parse_checked`] for a query string: every value is a string, so a string that is no number is `NaN` (zod
/// coercion) and a lone string stands for a one-item array (`?status=x`).
pub fn parse_checked_query<T: DeserializeOwned + JsonSchema + 'static>(
    raw: Value,
    validate: impl FnOnce(&T) -> Check,
) -> Result<T, ValidationError> {
    let mut out = Vec::new();
    let schema = schema_of::<T>();
    walk(
        &schema,
        true,
        &schema,
        Some(&raw),
        &mut Vec::new(),
        &mut out,
    );
    if !out.is_empty() {
        return Err(ValidationError::new(out));
    }
    let value: T =
        serde_json::from_value(raw).map_err(|e| ValidationError::custom(e.to_string()))?;
    validate(&value)?;
    Ok(value)
}

fn resolve<'a>(root: &'a Value, s: &'a Value) -> &'a Value {
    match s.get("$ref").and_then(Value::as_str) {
        Some(r) => r
            .strip_prefix('#')
            .and_then(|p| root.pointer(p))
            .map_or(s, |t| resolve(root, t)),
        None => s,
    }
}

fn push(out: &mut Vec<Issue>, path: &[PathSeg], e: ValidationError) {
    for mut i in e.issues {
        i.path = path.to_vec();
        if !out.contains(&i) {
            out.push(i);
        }
    }
}

/// The non-null alternative of a `T | null` schema, when it is one.
fn nullable_inner(s: &Value) -> Option<&Value> {
    let alts = s.get("anyOf").or_else(|| s.get("oneOf"))?.as_array()?;
    let (nulls, rest): (Vec<_>, Vec<_>) = alts
        .iter()
        .partition(|a| a.get("type").and_then(Value::as_str) == Some("null"));
    (nulls.len() == 1 && rest.len() == 1).then(|| rest[0])
}

/// The string values of an enum schema (`enum`, or `oneOf` of `const`s).
fn enum_values(s: &Value) -> Option<Vec<&str>> {
    if let Some(e) = s.get("enum").and_then(Value::as_array) {
        return e.iter().map(Value::as_str).collect();
    }
    let alts = s.get("oneOf").and_then(Value::as_array)?;
    alts.iter()
        .map(|a| a.get("const").and_then(Value::as_str))
        .collect()
}

/// The non-null JSON type names of a schema.
fn types(s: &Value) -> Vec<&str> {
    match s.get("type") {
        Some(Value::String(t)) => vec![t.as_str()],
        Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).collect(),
        _ => Vec::new(),
    }
}

fn nullable(root: &Value, s: &Value) -> bool {
    let s = resolve(root, s);
    types(s).contains(&"null")
        || s.get("anyOf")
            .or_else(|| s.get("oneOf"))
            .and_then(Value::as_array)
            .is_some_and(|a| a.iter().any(|x| nullable(root, x)))
}

/// A `z.record`: a map schema, or an enum-keyed one (`x-record`, which schemars writes as `properties`).
fn is_record(s: &Value) -> bool {
    s.get("x-record").is_some()
        || (s.get("properties").is_none() && s.get("additionalProperties").is_some())
}

/// zod's `expected` for a schema, `None` when unknown (a union, a free-form value).
fn expected_of(root: &Value, s: &Value) -> Option<&'static str> {
    let s = resolve(root, s);
    if let Some(i) = nullable_inner(s) {
        return expected_of(root, i);
    }
    if let Some(a) = s.get("allOf").and_then(Value::as_array)
        && a.len() == 1
    {
        return expected_of(root, &a[0]);
    }
    match types(s).into_iter().find(|t| *t != "null")? {
        "string" => Some("string"),
        "integer" | "number" => Some("number"),
        "boolean" => Some("boolean"),
        "array" => Some("array"),
        "object" if is_record(s) => Some("record"),
        "object" => Some("object"),
        _ => None,
    }
}

/// A missing required field, `expected` per its schema.
fn missing(root: &Value, s: &Value, path: &[PathSeg], out: &mut Vec<Issue>) {
    // A `z.unknown().refine(..)` field (no type to name): its own message.
    if let Some(m) = s.get("x-missing").and_then(Value::as_str) {
        out.push(Issue::custom(path.to_vec(), m.to_string()));
        return;
    }
    let r = resolve(root, s);
    if let Some(b) = r.get("const").and_then(Value::as_bool) {
        out.push(literal_bool(path, b));
    } else if let Some(values) = enum_values(r) {
        push(out, path, invalid_option(&values));
    } else if let Some(e) = expected_of(root, r) {
        push(out, path, invalid_type(e, "undefined"));
    }
}

/// `z.literal(true)`: zod's `invalid_value`.
fn literal_bool(path: &[PathSeg], b: bool) -> Issue {
    let mut i = Issue::custom(path.to_vec(), format!("Invalid input: expected {b}"));
    i.code = "invalid_value".into();
    i.extra
        .insert("values".into(), Value::Array(vec![b.into()]));
    i
}

fn walk(
    root: &Value,
    q: bool,
    s: &Value,
    v: Option<&Value>,
    path: &mut Vec<PathSeg>,
    out: &mut Vec<Issue>,
) {
    let s = resolve(root, s);
    let Some(v) = v else { return };
    if let Some(all) = s.get("allOf").and_then(Value::as_array) {
        for a in all {
            walk(root, q, a, Some(v), path, out);
        }
    }
    if v.is_null() && nullable(root, s) {
        return;
    }
    if let Some(inner) = nullable_inner(s) {
        return walk(root, q, inner, Some(v), path, out);
    }
    if let Some(b) = s.get("const").and_then(Value::as_bool) {
        if v.as_bool() != Some(b) {
            out.push(literal_bool(path, b));
        }
        return;
    }
    if let Some(values) = enum_values(s) {
        if !v.as_str().is_some_and(|x| values.contains(&x)) {
            push(out, path, invalid_option(&values));
        }
        return;
    }
    if let Some(alts) = s
        .get("anyOf")
        .or_else(|| s.get("oneOf"))
        .and_then(Value::as_array)
    {
        let mut errors = Vec::new();
        for a in alts {
            let mut o = Vec::new();
            walk(root, q, a, Some(v), &mut Vec::new(), &mut o);
            if o.is_empty() {
                return;
            }
            errors.push(o);
        }
        push(out, path, invalid_union(&errors));
        return;
    }
    if types(s) == ["null"] {
        if !v.is_null() {
            push(out, path, invalid_type("null", received(Some(v))));
        }
        return;
    }
    let ts: Vec<&str> = types(s).into_iter().filter(|t| *t != "null").collect();
    let [t] = ts.as_slice() else { return };
    match *t {
        "string" if !v.is_string() => push(out, path, invalid_type("string", received(Some(v)))),
        "boolean" if !v.is_boolean() => {
            let e = if q && v.is_string() {
                invalid_stringbool()
            } else {
                invalid_type("boolean", received(Some(v)))
            };
            push(out, path, e);
        }
        "integer" | "number" if !v.is_number() => {
            let mut e = invalid_type("number", received(Some(v)));
            if q && v.is_string() {
                e = invalid_nan();
            }
            push(out, path, e);
        }
        "integer" if v.as_f64().is_some_and(|f| f.fract() != 0.0) => {
            push(out, path, invalid_type("int", "number"));
        }
        // An unsigned field: serde would refuse a negative number with a text, zod's `.min(0)` has an issue.
        // (the declared `minimum` is zod's `.min()`)
        "integer" if v.as_i64().is_some_and(|n| n < 0) => {
            if let Some(min) = s.get("minimum").and_then(Value::as_i64).filter(|m| *m >= 0)
                && let Err(e) = int_range(v.as_i64().unwrap_or(0), min, i64::MAX)
            {
                push(out, path, e);
            }
        }
        "array" => match v.as_array() {
            None if q && v.is_string() => {
                if let Some(is) = s.get("items") {
                    path.push(PathSeg::Index(0));
                    walk(root, q, is, Some(v), path, out);
                    path.pop();
                }
            }
            None => push(out, path, invalid_type("array", received(Some(v)))),
            Some(items) => {
                if let Some(is) = s.get("items") {
                    for (i, item) in items.iter().enumerate() {
                        path.push(PathSeg::Index(i as u64));
                        walk(root, q, is, Some(item), path, out);
                        path.pop();
                    }
                }
            }
        },
        "object" => match v.as_object() {
            None => {
                let record = is_record(s);
                let expected = if record { "record" } else { "object" };
                push(out, path, invalid_type(expected, received(Some(v))));
            }
            Some(map) => {
                if let Some(d) = s.get("x-discriminator")
                    && let Some(key) = d.get("key").and_then(Value::as_str)
                {
                    let opts: Vec<&str> = d
                        .get("options")
                        .and_then(Value::as_array)
                        .map(|a| a.iter().filter_map(Value::as_str).collect())
                        .unwrap_or_default();
                    if !map
                        .get(key)
                        .and_then(Value::as_str)
                        .is_some_and(|t| opts.contains(&t))
                    {
                        let list: Vec<String> = opts.iter().map(|o| format!("'{o}'")).collect();
                        let mut i = Issue::custom(
                            path.iter().cloned().chain([PathSeg::from(key)]).collect(),
                            format!("Invalid discriminator value. Expected {}", list.join(" | ")),
                        );
                        i.code = "invalid_union".into();
                        i.extra.insert("discriminator".into(), key.into());
                        i.extra.insert("errors".into(), Value::Array(Vec::new()));
                        i.extra
                            .insert("note".into(), "No matching discriminator".into());
                        i.extra.insert("options".into(), opts.into());
                        out.push(i);
                        return;
                    }
                }
                if let Some(props) = s.get("properties").and_then(Value::as_object) {
                    let required: Vec<&str> = s
                        .get("required")
                        .and_then(Value::as_array)
                        .map(|r| r.iter().filter_map(Value::as_str).collect())
                        .unwrap_or_default();
                    for (k, ps) in props {
                        path.push(PathSeg::Key(k.clone()));
                        match map.get(k) {
                            Some(x) => walk(root, q, ps, Some(x), path, out),
                            None if required.contains(&k.as_str()) => missing(root, ps, path, out),
                            None => {}
                        }
                        path.pop();
                    }
                    if s.get("additionalProperties") == Some(&Value::Bool(false)) && !is_record(s) {
                        let keys: Vec<&String> =
                            map.keys().filter(|k| !props.contains_key(*k)).collect();
                        if !keys.is_empty() {
                            let list: Vec<String> = keys.iter().map(|k| format!("{k:?}")).collect();
                            let msg = if keys.len() == 1 {
                                format!("Unrecognized key: {}", list[0])
                            } else {
                                format!("Unrecognized keys: {}", list.join(", "))
                            };
                            let mut i = Issue::custom(path.clone(), msg);
                            i.code = "unrecognized_keys".into();
                            i.extra.insert(
                                "keys".into(),
                                keys.iter().map(|k| k.as_str()).collect::<Vec<_>>().into(),
                            );
                            out.push(i);
                        }
                    }
                } else if let Some(ap) = s.get("additionalProperties").filter(|a| a.is_object()) {
                    for (k, x) in map {
                        path.push(PathSeg::Key(k.clone()));
                        walk(root, q, ap, Some(x), path, out);
                        path.pop();
                    }
                }
            }
        },
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Debug, Deserialize, JsonSchema)]
    #[serde(rename_all = "camelCase")]
    #[allow(dead_code)] // only the shape is checked
    struct Item {
        name: String,
        n: Option<i64>,
        tags: Vec<String>,
    }

    #[test]
    fn missing_and_wrong_types_in_field_order() {
        let e = parse_checked::<Item>(serde_json::json!({"n": "x", "tags": [1]}), |_| Ok(()))
            .unwrap_err();
        let got: Vec<_> = e
            .issues
            .iter()
            .map(|i| (i.path.clone(), i.message.clone()))
            .collect();
        assert_eq!(
            got,
            vec![
                (
                    vec![PathSeg::from("name")],
                    "Invalid input: expected string, received undefined".to_string()
                ),
                (
                    vec![PathSeg::from("n")],
                    "Invalid input: expected number, received string".to_string()
                ),
                (
                    vec![PathSeg::from("tags"), PathSeg::from(0)],
                    "Invalid input: expected string, received number".to_string()
                ),
            ]
        );
    }
}
