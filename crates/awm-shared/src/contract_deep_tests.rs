//! The deep drift check must fail for a Rust type whose field type, optionality or limit differs from the zod schema.
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::contract_deep::deep_diff;

/// What zod exports for `z.object({ title: z.string().min(1).max(10), n: z.number().int(), tags: z.array(z.string()).optional() })`.
fn zod() -> Value {
    json!({"type": "object", "properties": {
        "title": {"type": "string", "minLength": 1, "maxLength": 10},
        "n": {"type": "integer", "minimum": -9007199254740991i64, "maximum": 9007199254740991i64},
        "tags": {"type": "array", "items": {"type": "string"}}},
        "required": ["title", "n"], "additionalProperties": false})
}
fn rust<T: JsonSchema>() -> Value {
    serde_json::to_value(schemars::schema_for!(T)).unwrap()
}

#[derive(Serialize, Deserialize, JsonSchema)]
struct Good {
    #[schemars(length(min = 1, max = 10))]
    title: String,
    n: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tags: Option<Vec<String>>,
}
#[derive(Serialize, Deserialize, JsonSchema)]
struct WrongType {
    title: String,
    n: String,
    tags: Option<Vec<String>>,
}
#[derive(Serialize, Deserialize, JsonSchema)]
struct WrongOptionality {
    title: String,
    n: Option<i64>,
    #[serde(default)]
    tags: Vec<String>,
}
#[derive(Serialize, Deserialize, JsonSchema)]
struct WrongLimit {
    #[schemars(length(min = 1, max = 20))]
    title: String,
    n: i64,
    tags: Option<Vec<String>>,
}

#[test]
fn matching_type_has_no_drift() {
    assert_eq!(
        deep_diff("T", &zod(), &rust::<Good>()),
        Vec::<String>::new()
    );
}

#[test]
fn a_different_field_type_is_drift() {
    let d = deep_diff("T", &zod(), &rust::<WrongType>());
    assert!(
        d.iter()
            .any(|l| l == "T.n: type integer in zod, string in Rust"),
        "{d:?}"
    );
}

#[test]
fn a_different_optionality_is_drift() {
    let d = deep_diff("T", &zod(), &rust::<WrongOptionality>());
    assert!(
        d.iter().any(|l| l == "T.n: req in zod, opt in Rust"),
        "{d:?}"
    );
}

#[test]
fn a_different_limit_is_drift() {
    let d = deep_diff("T", &zod(), &rust::<WrongLimit>());
    assert_eq!(
        d,
        vec!["T.title: maxLength is 10 in zod, 20 in Rust".to_string()]
    );
}

#[test]
fn query_values_are_parsed_from_the_raw_string() {
    let z = json!({"type": "object", "properties": {"deleted": {"type": "string"}}});
    let r = json!({"type": "object", "properties": {"deleted": {"type": "boolean"}}});
    assert!(deep_diff("XQuery", &z, &r).is_empty());
    assert_eq!(deep_diff("X", &z, &r).len(), 1);
}
