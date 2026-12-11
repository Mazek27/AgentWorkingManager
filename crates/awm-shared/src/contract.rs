//! Drift check (ADR section 5): the JSON Schema of every Rust type that has a zod schema of the same name is
//! compared with `contract/schemas.json` (exported from `@awm/shared` by `scripts/export-contract.mjs`).
//! Compared per type: the set of property names (union over unions / allOf) and the set of string enum values, then
//! (`contract_deep`) each property: type shape, presence (required / optional / nullable) and the limits the Rust schema declares.
//! `contract/known-drift.txt` lists differences accepted on purpose (`# reason` line, then prefixes of differences); any other
//! difference fails the test, so a changed zod schema or Rust type must be reconciled or listed with its reason.
use std::collections::BTreeSet;

use serde_json::Value;

use crate::registry::registry;

const SCHEMAS: &str = include_str!("../contract/schemas.json");
const KNOWN: &str = include_str!("../contract/known-drift.txt");

fn deref<'a>(v: &'a Value, root: &'a Value, depth: usize) -> &'a Value {
    if depth < 16
        && let Some(r) = v.get("$ref").and_then(Value::as_str)
        && let Some(path) = r.strip_prefix("#/")
        && let Some(t) = path.split('/').try_fold(root, |acc, k| acc.get(k))
    {
        return deref(t, root, depth + 1);
    }
    v
}

/// Property names and enum values reachable from `v` (through $ref, allOf, oneOf, anyOf), without recursing into properties.
fn collect(
    v: &Value,
    root: &Value,
    props: &mut BTreeSet<String>,
    enums: &mut BTreeSet<String>,
    depth: usize,
) {
    let v = deref(v, root, 0);
    if depth > 8 {
        return;
    }
    if let Some(p) = v.get("properties").and_then(Value::as_object) {
        props.extend(p.keys().cloned());
    }
    if let Some(c) = v.get("const").and_then(Value::as_str) {
        enums.insert(c.to_string());
    }
    if let Some(e) = v.get("enum").and_then(Value::as_array) {
        enums.extend(e.iter().filter_map(Value::as_str).map(str::to_string));
    }
    for k in ["allOf", "oneOf", "anyOf"] {
        if let Some(a) = v.get(k).and_then(Value::as_array) {
            for b in a {
                collect(b, root, props, enums, depth + 1);
            }
        }
    }
}

fn shape(v: &Value) -> (BTreeSet<String>, BTreeSet<String>) {
    let (mut p, mut e) = (BTreeSet::new(), BTreeSet::new());
    collect(v, v, &mut p, &mut e, 0);
    (p, e)
}

fn diff(label: &str, zod: &BTreeSet<String>, rust: &BTreeSet<String>, out: &mut Vec<String>) {
    let missing: Vec<_> = zod.difference(rust).cloned().collect();
    let extra: Vec<_> = rust.difference(zod).cloned().collect();
    if !missing.is_empty() {
        out.push(format!("{label} missing in Rust: {}", missing.join(",")));
    }
    if !extra.is_empty() {
        out.push(format!("{label} only in Rust: {}", extra.join(",")));
    }
}

/// All differences as `Name: message` lines, sorted.
pub fn drift() -> Vec<String> {
    let zod: Value = serde_json::from_str(SCHEMAS).expect("contract/schemas.json");
    let mut out = Vec::new();
    for (name, rust) in registry() {
        let Some(z) = zod.get(name) else { continue };
        let rust = serde_json::to_value(&rust).expect("schema to json");
        let ((zp, ze), (rp, re)) = (shape(z), shape(&rust));
        let mut d = Vec::new();
        diff("properties", &zp, &rp, &mut d);
        diff("enum values", &ze, &re, &mut d);
        out.extend(d.into_iter().map(|m| format!("{name}: {m}")));
        out.extend(crate::contract_deep::deep_diff(name, z, &rust));
    }
    out.sort();
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rust_types_match_the_zod_contract() {
        let found = drift();
        // known-drift.txt: `# reason` lines and entries; an entry accepts every difference that starts with it
        let known: Vec<&str> = KNOWN
            .lines()
            .filter(|l| !l.is_empty() && !l.starts_with('#'))
            .collect();
        let fresh: Vec<_> = found
            .iter()
            .filter(|l| !known.iter().any(|k| l.starts_with(k)))
            .collect();
        assert!(
            fresh.is_empty(),
            "Rust types drifted from the zod contract (fix the type, or list it in contract/known-drift.txt with the reason):\n{}",
            fresh
                .iter()
                .map(|l| l.as_str())
                .collect::<Vec<_>>()
                .join("\n")
        );
    }

    #[test]
    fn registry_is_not_empty() {
        assert!(crate::registry::registry().len() > 100);
    }
}
