//! Deep half of the drift check: property types, presence (required / optional / nullable) and limits.
//! Both JSON Schemas (zod export, schemars output) are normalised into a small tree `N` and walked together.
//! Limits are compared only for the keywords the Rust schema declares (most Rust limits live in `validate_*`).
use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

/// Limit keywords compared.
const LIMITS: [&str; 10] = [
    "minLength",
    "maxLength",
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "minItems",
    "maxItems",
    "pattern",
    "multipleOf",
];
/// zod's `z.number().int()` bounds: no real limit.
const SAFE_INT: f64 = 9007199254740991.0;

type Lim = BTreeMap<&'static str, String>;

#[derive(Debug, Clone)]
enum N {
    /// No constraint (`{}`, `true`, zod `unknown`).
    Any,
    Null,
    Bool,
    Str(Lim),
    Int(Lim),
    Num(Lim),
    Lit(String),
    Arr(Box<N>, Lim),
    Obj {
        props: BTreeMap<String, (N, bool)>,
        extra: Option<Box<N>>,
    },
    Union(Vec<N>),
    /// Recursion cut-off.
    Rec,
}

fn nullable(n: &N) -> bool {
    matches!(n, N::Null) || matches!(n, N::Union(m) if m.iter().any(|x| matches!(x, N::Null)))
}

/// Presence token of a property. `Option<T>` cannot tell required-nullable from optional, so every nullable or
/// optional property is `opt`; only a required non-null one is `req`.
fn presence(n: &N, required: bool) -> &'static str {
    if required && !nullable(n) && !matches!(n, N::Any) {
        "req"
    } else {
        "opt"
    }
}

impl N {
    /// Limit-free canonical form: schemas of the same shape give the same string.
    fn shape(&self) -> String {
        match self {
            N::Any => "any".into(),
            N::Null => "null".into(),
            N::Bool => "boolean".into(),
            N::Str(_) => "string".into(),
            N::Int(_) => "integer".into(),
            N::Num(_) => "number".into(),
            N::Lit(l) => format!("{l:?}"),
            N::Rec => "rec".into(),
            N::Arr(i, _) => format!("[{}]", i.shape()),
            N::Obj { props, extra } => {
                let p: Vec<_> = props
                    .iter()
                    .map(|(k, (n, r))| format!("{k}:{}:{}", presence(n, *r), non_null(n).shape()))
                    .collect();
                let e = extra
                    .as_ref()
                    .map(|e| format!("+{}", e.shape()))
                    .unwrap_or_default();
                format!("{{{}{e}}}", p.join(","))
            }
            N::Union(m) => {
                let mut s: Vec<_> = m.iter().map(N::shape).collect();
                s.sort();
                s.dedup();
                s.join("|")
            }
        }
    }
}

fn lim(v: &Value, ty: &str) -> Lim {
    let unsigned = v
        .get("format")
        .and_then(Value::as_str)
        .is_some_and(|f| f.starts_with("uint"));
    let mut l = Lim::new();
    for k in LIMITS {
        let Some(x) = v.get(k) else { continue };
        if ty == "integer" || ty == "number" {
            let f = x.as_f64().unwrap_or(f64::NAN);
            // safe-integer bounds are zod's own noise; the range of a Rust `u32` / `u64` is the type, not a limit
            if f.abs() == SAFE_INT
                || (unsigned
                    && (k == "minimum"
                        || f == f64::from(u32::MAX)
                        || f == 65535.0
                        || f == 255.0
                        || f == u64::MAX as f64))
            {
                continue;
            }
            l.insert(k, f.to_string());
        } else {
            l.insert(k, x.to_string());
        }
    }
    l
}

fn flat(members: Vec<N>) -> N {
    let mut out = Vec::new();
    for m in members {
        match m {
            N::Union(i) => out.extend(i),
            o => out.push(o),
        }
    }
    // `any` absorbs the union; a string absorbs the string literals next to it (`"none" | string`)
    if out.iter().any(|n| matches!(n, N::Any)) {
        return N::Any;
    }
    if out.iter().any(|n| matches!(n, N::Str(_))) {
        out.retain(|n| !matches!(n, N::Lit(_)));
    }
    if out.len() == 1 {
        out.remove(0)
    } else {
        N::Union(out)
    }
}

fn lit(x: &Value) -> N {
    match x {
        Value::String(s) => N::Lit(s.clone()),
        Value::Null => N::Null,
        o => N::Lit(o.to_string()),
    }
}

fn norm(v: &Value, root: &Value, depth: usize) -> N {
    if depth > 30 {
        return N::Rec;
    }
    if v.is_boolean() {
        return N::Any;
    }
    if let Some(r) = v.get("$ref").and_then(Value::as_str) {
        let t = if r == "#" {
            Some(root)
        } else {
            r.strip_prefix("#/")
                .and_then(|p| p.split('/').try_fold(root, |a, k| a.get(k)))
        };
        return t.map_or(N::Any, |t| norm(t, root, depth + 1));
    }
    let mut parts = Vec::new();
    if let Some(c) = v.get("const") {
        parts.push(lit(c));
    }
    if let Some(e) = v.get("enum").and_then(Value::as_array) {
        parts.extend(e.iter().map(lit));
    }
    for k in ["anyOf", "oneOf"] {
        if let Some(a) = v.get(k).and_then(Value::as_array) {
            parts.extend(a.iter().map(|b| norm(b, root, depth + 1)));
        }
    }
    let types: Vec<&str> = match v.get("type") {
        Some(Value::String(t)) => vec![t.as_str()],
        Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).collect(),
        _ => vec![],
    };
    // `enum` / `const` already name the literals of a string type
    let lits = v.get("enum").is_some() || v.get("const").is_some();
    for t in &types {
        let n = match *t {
            "null" if lits => continue,
            "null" => N::Null,
            "boolean" | "string" | "integer" | "number" if lits => continue,
            "boolean" => N::Bool,
            "string" => N::Str(lim(v, t)),
            "integer" => N::Int(lim(v, t)),
            "number" => N::Num(lim(v, t)),
            "array" => N::Arr(
                Box::new(v.get("items").map_or(N::Any, |i| norm(i, root, depth + 1))),
                lim(v, t),
            ),
            "object" => obj(v, root, depth),
            _ => N::Any,
        };
        parts.push(n);
    }
    if types.is_empty() && v.get("properties").is_some() {
        parts.push(obj(v, root, depth));
    }
    let mut n = if parts.is_empty() {
        N::Any
    } else {
        flat(parts)
    };
    if let Some(a) = v.get("allOf").and_then(Value::as_array) {
        let mut all = vec![n];
        all.extend(a.iter().map(|b| norm(b, root, depth + 1)));
        n = merge(all);
    }
    n
}

fn obj(v: &Value, root: &Value, depth: usize) -> N {
    let req: BTreeSet<&str> = v
        .get("required")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let props = v
        .get("properties")
        .and_then(Value::as_object)
        .map(|p| {
            p.iter()
                .map(|(k, s)| {
                    (
                        k.clone(),
                        (
                            norm(s, root, depth + 1),
                            // a defaulted property may be absent (zod `.default()` is required in the output schema)
                            req.contains(k.as_str()) && s.get("default").is_none(),
                        ),
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    let extra = match v.get("additionalProperties") {
        None | Some(Value::Bool(false)) => None,
        Some(Value::Bool(true)) => Some(Box::new(N::Any)),
        Some(s) => Some(Box::new(norm(s, root, depth + 1))),
    };
    N::Obj { props, extra }
}

/// `allOf` (zod `.extend`, serde `flatten`): the object members merged into one.
fn merge(all: Vec<N>) -> N {
    let mut props = BTreeMap::new();
    let mut extra = None;
    let mut rest = Vec::new();
    for n in all {
        match n {
            N::Obj { props: p, extra: e } => {
                props.extend(p);
                extra = extra.or(e);
            }
            N::Any => {}
            o => rest.push(o),
        }
    }
    let o = N::Obj { props, extra };
    rest.into_iter().fold(o, |a, b| flat(vec![a, b]))
}

fn lim_of(n: &N) -> Option<&Lim> {
    match n {
        N::Str(l) | N::Int(l) | N::Num(l) | N::Arr(_, l) => Some(l),
        _ => None,
    }
}

fn short(s: String) -> String {
    if s.chars().count() > 1600 {
        format!("{}...", s.chars().take(1600).collect::<String>())
    } else {
        s
    }
}

/// The non-null part of a nullable type (limits of `string | null` sit on the string).
fn non_null(n: &N) -> N {
    match n {
        N::Union(m) => flat(
            m.iter()
                .filter(|x| !matches!(x, N::Null))
                .cloned()
                .collect(),
        ),
        o => o.clone(),
    }
}

/// Walks both trees; reports a different shape where it first differs, else the limits the Rust side declares.
fn cmp(path: &str, z: &N, r: &N, q: bool, out: &mut Vec<String>) {
    match (z, r) {
        // zod could not express it (`unknown`, a transform): nothing to compare against
        (N::Any, _) => {}
        (N::Str(_) | N::Arr(..), _) | (N::Union(_), _)
            if q && raw_query(z) && z.shape() != r.shape() => {}
        // a single zod literal (`z.literal(1)`, `"awm-export"`, `true`) against the scalar type of the Rust field;
        // the exact value is checked by `validate_*`
        (N::Lit(l), N::Str(_)) if l.parse::<f64>().is_err() && l != "true" && l != "false" => {}
        (N::Lit(l), N::Int(_) | N::Num(_)) if l.parse::<f64>().is_ok() => {}
        (N::Lit(l), N::Bool) if l == "true" || l == "false" => {}
        (
            N::Obj {
                props: zp,
                extra: ze,
            },
            N::Obj {
                props: rp,
                extra: re,
            },
        ) => {
            // property names are reported by the name check
            for (k, (zn, zr)) in zp {
                let Some((rn, rr)) = rp.get(k) else { continue };
                let (zpr, rpr) = (presence(zn, *zr), presence(rn, *rr));
                let p = format!("{path}.{k}");
                if zpr != rpr && !matches!(zn, N::Any) {
                    out.push(format!("{p}: {zpr} in zod, {rpr} in Rust"));
                }
                cmp(&p, &non_null(zn), &non_null(rn), q, out);
            }
            match (ze, re) {
                (Some(a), Some(b)) => cmp(&format!("{path}[*]"), a, b, q, out),
                (None, None) => {}
                (a, b) => out.push(format!(
                    "{path}: additional properties {} in zod, {} in Rust",
                    a.as_ref().map_or("none".into(), |n| short(n.shape())),
                    b.as_ref().map_or("none".into(), |n| short(n.shape()))
                )),
            }
        }
        (N::Arr(zi, zl), N::Arr(ri, rl)) => {
            cmp_lim(path, zl, rl, out);
            cmp(&format!("{path}[]"), zi, ri, q, out);
        }
        _ if z.shape() != r.shape() => out.push(format!(
            "{path}: type {} in zod, {} in Rust",
            short(z.shape()),
            short(r.shape())
        )),
        (N::Union(zm), N::Union(rm)) => {
            // same member shapes: limits of members that pair up by shape
            for zn in zm {
                if let Some(rn) = rm.iter().find(|m| m.shape() == zn.shape()) {
                    cmp(path, zn, rn, q, out);
                }
            }
        }
        _ => {
            if let (Some(zl), Some(rl)) = (lim_of(z), lim_of(r)) {
                cmp_lim(path, zl, rl, out);
            }
        }
    }
}

/// A zod query type that is the raw string (or its comma list) the HTTP layer parses into the Rust value.
fn raw_query(z: &N) -> bool {
    match z {
        N::Str(_) | N::Arr(..) => true,
        N::Union(m) => m.iter().any(|x| matches!(x, N::Str(_))),
        _ => false,
    }
}

fn cmp_lim(path: &str, z: &Lim, r: &Lim, out: &mut Vec<String>) {
    for (k, rv) in r {
        match z.get(k) {
            Some(zv) if zv == rv => {}
            Some(zv) => out.push(format!("{path}: {k} is {zv} in zod, {rv} in Rust")),
            None => out.push(format!("{path}: {k} {rv} only in Rust")),
        }
    }
}

/// Deep differences of one type as `Name.path: message` lines.
pub fn deep_diff(name: &str, zod: &Value, rust: &Value) -> Vec<String> {
    let mut out = Vec::new();
    // a query struct holds the parsed values of the raw query string zod describes
    let q = name.ends_with("Query");
    cmp(name, &norm(zod, zod, 0), &norm(rust, rust, 0), q, &mut out);
    out
}
