//! Pure logic of `awm-review` (`plugin/scripts/lib/review.mjs`): levels, `review:` titles, the findings checks and the
//! mapping of findings to subtasks.

use serde_json::{Map, Value, json};

use crate::gates::REVIEW_MODELS;
use crate::js;

/// `(level, model, largest diff the level is picked for)`, ascending.
pub const LEVELS: [(&str, &str, u64); 3] = [
    ("low", "haiku", 200),
    ("medium", "sonnet", 1000),
    ("high", "opus", u64::MAX),
];

const TITLE_MAX: usize = 300;
const SUMMARY_MAX: usize = 200;
const SCENARIO_MAX: usize = 20000;
const SCENARIO_LINE_MAX: usize = 200;
const NOTE_MAX: usize = 20000;
const LINE_WINDOW: f64 = 3.0;
const SEVERITIES: [&str; 3] = ["low", "medium", "high"];
/// Ranks of the review gate: the index.
const SEVERITY_RANK: [&str; 4] = ["none", "low", "medium", "high"];

/// `out[name] = from[key]` of an object literal that goes to JSON: a missing key is left out (`undefined`).
pub(crate) fn copy(out: &mut Map<String, Value>, name: &str, from: &Value, key: &str) {
    if let Some(v) = from.get(key) {
        out.insert(name.to_owned(), v.clone());
    }
}

/// `(level, model)`: `requested` when it names a level, else the first level that covers `lines`.
pub fn level_for(lines: u64, requested: Option<&str>) -> (&'static str, &'static str) {
    let (level, model, _) = LEVELS
        .into_iter()
        .find(|(name, _, _)| Some(*name) == requested)
        .or_else(|| LEVELS.into_iter().find(|(_, _, max)| lines <= *max))
        .unwrap_or(LEVELS[2]);
    (level, model)
}

fn line_of(v: &Value) -> Option<i64> {
    js::integer(v).filter(|n| *n >= 1)
}

/// `review: <file>:<line> <summary>`, at most 300 chars.
pub fn finding_title(f: &Value) -> String {
    let file = js::string(&f["file"]);
    let at = match line_of(&f["line"]) {
        Some(line) => format!("{file}:{line}"),
        None => file,
    };
    let title = format!("review: {at} {}", js::string(&f["summary"]));
    js::clip(&js::flat(&title), TITLE_MAX)
}

/// What a `review:` title (or a finding) says.
#[derive(Debug, Clone, PartialEq)]
pub struct Parsed {
    pub file: String,
    pub line: Option<f64>,
    pub summary: String,
}

impl Parsed {
    pub fn of(f: &Value) -> Parsed {
        Parsed {
            file: js::string(&f["file"]),
            line: line_of(&f["line"]).map(|n| n as f64),
            summary: js::string(&f["summary"]),
        }
    }

    pub fn to_json(&self) -> Value {
        json!({ "file": self.file, "line": self.line, "summary": self.summary })
    }
}

/// The `(.+)$` of the title patterns.
fn rest_of_line(s: &str) -> Option<&str> {
    (!s.is_empty() && !s.contains(['\n', '\r', '\u{2028}', '\u{2029}'])).then_some(s)
}

fn digits(s: &str) -> Option<f64> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse().ok()
}

/// `^review: (\S+?)(?::(\d+))? (.+)$`.
pub fn parse_review_title(title: &str) -> Option<Parsed> {
    let tail = title.strip_prefix("review: ")?;
    let end = tail.find(js::is_space)?;
    let (token, after) = tail.split_at(end);
    let summary = rest_of_line(after.strip_prefix(' ')?)?;
    let (file, line) = token
        .rsplit_once(':')
        .filter(|(file, _)| !file.is_empty())
        .and_then(|(file, n)| Some((file, Some(digits(n)?))))
        .unwrap_or((token, None));
    (!file.is_empty()).then(|| Parsed {
        file: file.to_owned(),
        line,
        summary: summary.to_owned(),
    })
}

/// `title` read as a review title of `file`, which may hold spaces.
fn parse_title_for_file(title: &str, file: &str) -> Option<Parsed> {
    let tail = title.strip_prefix("review: ")?.strip_prefix(file)?;
    let (line, summary) = match tail.strip_prefix(':') {
        Some(numbered) => {
            let (n, summary) = numbered.split_once(' ')?;
            (Some(digits(n)?), summary)
        }
        None => (None, tail.strip_prefix(' ')?),
    };
    Some(Parsed {
        file: file.to_owned(),
        line,
        summary: rest_of_line(summary)?.to_owned(),
    })
}

/// Lowercase, whitespace collapsed, trailing `.;:!` removed.
pub fn normalize_summary(s: &str) -> String {
    let flat = js::flat(&s.to_lowercase());
    js::trim(flat.trim_end_matches(['.', ';', ':', '!'])).to_owned()
}

fn norm_file(file: &str) -> String {
    file.replace('\\', "/")
}

/// Same file and same summary or nearby lines.
pub fn is_duplicate(f: &Parsed, existing: &Parsed) -> bool {
    if norm_file(&f.file) != norm_file(&existing.file) {
        return false;
    }
    normalize_summary(&f.summary) == normalize_summary(&existing.summary)
        || matches!((f.line, existing.line), (Some(a), Some(b)) if (a - b).abs() <= LINE_WINDOW)
}

fn check_finding(item: &Value) -> Result<Value, String> {
    let Some(item) = item.as_object() else {
        return Err("finding must be an object".to_owned());
    };
    let field = |key| js::get(item, key);
    let file = field("file").as_str().map(js::trim).unwrap_or_default();
    if file.is_empty() {
        return Err("file must be a non-empty string".to_owned());
    }
    let summary = field("summary").as_str().map(js::trim).unwrap_or_default();
    if summary.is_empty() || js::len(summary) > SUMMARY_MAX {
        return Err(format!("summary must be 1..{SUMMARY_MAX} characters"));
    }
    let verdict = field("verdict").as_str().unwrap_or_default();
    if !["confirmed", "uncertain", "rejected"].contains(&verdict) {
        return Err("verdict must be confirmed, uncertain or rejected".to_owned());
    }
    let (line, scenario, severity) = (field("line"), field("scenario"), field("severity"));
    if !line.is_null() && line_of(line).is_none() {
        return Err("line must be an integer >= 1".to_owned());
    }
    if !scenario.is_null()
        && !scenario
            .as_str()
            .is_some_and(|s| js::len(s) <= SCENARIO_MAX)
    {
        return Err(format!(
            "scenario must be a string of at most {SCENARIO_MAX} characters"
        ));
    }
    if !severity.is_null() && !SEVERITIES.iter().any(|s| severity == s) {
        return Err("severity must be low, medium or high".to_owned());
    }
    let mut out = Map::new();
    out.insert("file".into(), norm_file(file).into());
    out.insert("summary".into(), summary.into());
    out.insert("verdict".into(), verdict.into());
    for (key, value) in [
        ("severity", severity),
        ("line", line),
        ("scenario", scenario),
    ] {
        if !value.is_null() {
            out.insert(key.into(), value.clone());
        }
    }
    Ok(out.into())
}

/// `(valid, invalid)` of `{findings: [...]}` or a bare array; index -1 = the document itself.
pub fn validate_findings(doc: &Value) -> (Vec<Value>, Vec<Value>) {
    let Some(items) = doc.as_array().or_else(|| doc["findings"].as_array()) else {
        let error = "expected { \"findings\": [...] } or an array of findings";
        return (Vec::new(), vec![json!({ "index": -1, "error": error })]);
    };
    let (mut valid, mut invalid) = (Vec::new(), Vec::new());
    for (index, item) in items.iter().enumerate() {
        match check_finding(item) {
            Ok(finding) => valid.push(finding),
            Err(error) => invalid.push(json!({ "index": index, "error": error })),
        }
    }
    (valid, invalid)
}

/// `Severity: x`, then the scenario; `''` when neither.
pub fn scenario_note(f: &Value) -> String {
    let mut parts = Vec::new();
    if js::truthy(&f["severity"]) {
        parts.push(format!("Severity: {}", js::string(&f["severity"])));
    }
    if js::truthy(&f["scenario"]) {
        parts.push(js::string(&f["scenario"]));
    }
    parts.join("\n\n")
}

/// `{verdict, counts, maxSeverity}`: only confirmed findings can fail the review.
pub fn compute_verdict(valid: &[Value], max_allowed: &str, filed: usize) -> Value {
    let rank = |s: &str| SEVERITY_RANK.iter().position(|r| *r == s);
    let mut counts = [0usize; 3];
    let mut max = 0;
    for f in valid {
        match f["verdict"].as_str() {
            Some("confirmed") => counts[0] += 1,
            Some("uncertain") => counts[1] += 1,
            _ => counts[2] += 1,
        }
        if f["verdict"] == "confirmed" {
            max = max.max(rank(f["severity"].as_str().unwrap_or("medium")).unwrap_or(0));
        }
    }
    let verdict = if max > rank(max_allowed).unwrap_or(1) {
        "fail"
    } else {
        "pass"
    };
    json!({
        "verdict": verdict,
        "counts": { "confirmed": counts[0], "uncertain": counts[1], "rejected": counts[2], "filed": filed },
        "maxSeverity": SEVERITY_RANK[max],
    })
}

/// An existing subtask, or a finding of the batch.
struct Known<'a> {
    subtask: &'a Value,
    title: Option<String>,
    parsed: Option<Parsed>,
}

impl Known<'_> {
    fn matches(&self, title: &str, eff: &Parsed, file: &str) -> bool {
        self.title.as_deref() == Some(title)
            || self
                .title
                .as_deref()
                .and_then(|t| parse_title_for_file(t, file))
                .or_else(|| self.parsed.clone())
                .is_some_and(|p| is_duplicate(eff, &p))
    }
}

/// The exact finding, not merely a near-line or similar one.
fn is_same_finding(eff: &Parsed, parsed: Option<&Parsed>) -> bool {
    parsed.is_some_and(|p| {
        norm_file(&eff.file) == norm_file(&p.file)
            && eff.line == p.line
            && normalize_summary(&eff.summary) == normalize_summary(&p.summary)
    })
}

/// `{create, skipped, attach, others}` for the validated findings against the task's subtasks.
pub fn plan_apply(findings: &[Value], subtasks: &Value) -> Value {
    static NULL: Value = Value::Null;
    let existing: Vec<Known> = subtasks
        .as_array()
        .into_iter()
        .flatten()
        .filter(|s| js::truthy(s) && !js::truthy(&s["deletedAt"]))
        .map(|s| {
            let title = s["title"].as_str().map(str::to_owned);
            Known {
                subtask: s,
                parsed: title.as_deref().and_then(parse_review_title),
                title,
            }
        })
        .collect();
    let (mut create, mut skipped, mut attach, mut others) = (vec![], vec![], vec![], vec![]);
    let mut batch: Vec<Known> = Vec::new();
    let mut attached: Vec<&Value> = Vec::new();
    for f in findings {
        if f["verdict"] != "confirmed" {
            others.push(f.clone());
            continue;
        }
        let title = finding_title(f);
        let file = js::string(&f["file"]);
        // The finding's own title as a later review reads it, so clipped titles still match.
        let eff = parse_title_for_file(&title, &file)
            .or_else(|| parse_review_title(&title))
            .unwrap_or_else(|| Parsed::of(f));
        if let Some(hit) = existing.iter().find(|e| e.matches(&title, &eff, &file)) {
            let mut row = Map::new();
            row.insert("title".into(), title.into());
            copy(&mut row, "existingTitle", hit.subtask, "title");
            copy(&mut row, "existingStatus", hit.subtask, "status");
            skipped.push(Value::from(row));
            let has_notes = hit.subtask["notes"]
                .as_str()
                .is_some_and(|n| !js::trim(n).is_empty());
            let id = hit.subtask.get("id").unwrap_or(&NULL);
            let note = scenario_note(f);
            if !note.is_empty()
                && js::truthy(id)
                && !has_notes
                && !attached.contains(&id)
                && is_same_finding(&eff, hit.parsed.as_ref())
            {
                attached.push(id);
                attach.push(json!({ "subtaskId": id, "text": note }));
            }
            continue;
        }
        if let Some(twin) = batch.iter().find(|b| b.matches(&title, &eff, &file)) {
            skipped.push(
                json!({ "title": title, "existingTitle": twin.title, "existingStatus": "batch" }),
            );
            continue;
        }
        create.push(json!({ "finding": f, "title": title }));
        batch.push(Known {
            subtask: &NULL,
            title: Some(title),
            parsed: Some(eff),
        });
    }
    json!({ "create": create, "skipped": skipped, "attach": attach, "others": others })
}

/// First non-empty line of a scenario, clipped.
fn first_line(v: &Value) -> String {
    let line = v
        .as_str()
        .and_then(|s| s.split('\n').map(js::trim).find(|l| !l.is_empty()));
    line.map_or_else(String::new, |l| js::clip(l, SCENARIO_LINE_MAX))
}

/// The aggregated task note, `''` when there is nothing to say; at most 20000 chars, cut at a whole line.
pub fn others_note(
    level: Option<&str>,
    base_sha: Option<&str>,
    others: &[Value],
    created: usize,
    skipped: usize,
) -> String {
    let mut parts = Vec::new();
    if let Some(level) = level.filter(|l| !l.is_empty()) {
        parts.push(level.to_owned());
    }
    if let Some(sha) = base_sha.filter(|s| !s.is_empty()) {
        parts.push(format!("base `{}`", js::slice(sha, 7)));
    }
    let head = if parts.is_empty() {
        "Review".to_owned()
    } else {
        format!("Review ({})", parts.join(", "))
    };
    if others.is_empty() {
        return if created == 0 && skipped == 0 {
            format!("{head}: no issues found.")
        } else {
            String::new()
        };
    }
    let lines: Vec<String> = others
        .iter()
        .map(|f| {
            let file = js::string(&f["file"]);
            let at = match line_of(&f["line"]) {
                Some(line) => format!("{file}:{line}"),
                None => file,
            };
            let mut scenario = first_line(&f["scenario"]);
            if !scenario.is_empty() {
                scenario = format!(": {scenario}");
            }
            format!(
                "- `{at}` {} ({}){scenario}",
                js::string(&f["summary"]),
                js::string(&f["verdict"])
            )
        })
        .collect();
    let mut out = vec![format!(
        "{head}: {created} finding(s) filed as review: subtasks; {} uncertain/rejected not filed:",
        others.len()
    )];
    let mut length = js::len(&out[0]);
    for (i, line) in lines.iter().enumerate() {
        let tail = match lines.len() - i - 1 {
            0 => 0,
            more => js::len(&format!("\n… and {more} more")),
        };
        if length + 1 + js::len(line) + tail > NOTE_MAX {
            out.push(format!("… and {} more", lines.len() - i));
            break;
        }
        length += 1 + js::len(line);
        out.push(line.clone());
    }
    out.join("\n")
}

/// `project.gates.review` as the scope reports it, `Null` without one. An enabled gate with a model this plugin does
/// not know is an error: ignoring it would review on a weaker model than the gate asks for.
pub fn review_gate_of(project: &Value) -> Result<Value, String> {
    let gate = &project["gates"]["review"];
    if !gate.is_object() && !gate.is_array() {
        return Ok(Value::Null);
    }
    let model = &gate["model"];
    let known = REVIEW_MODELS.iter().any(|m| model == m);
    let enabled = gate["enabled"] == true;
    if enabled && !model.is_null() && !known {
        return Err(format!(
            "the project's review gate forces model {}, which this plugin does not know ({}); update the awm plugin",
            js::string(model),
            REVIEW_MODELS.join(", ")
        ));
    }
    let one_of = |key: &str, list: &[&str], other: &str| {
        let v = &gate[key];
        if list.iter().any(|x| v == x) {
            v.clone()
        } else {
            other.into()
        }
    };
    Ok(json!({
        "enabled": enabled,
        "focus": one_of("focus", &["security", "correctness", "any"], "any"),
        "model": if known { model.clone() } else { Value::Null },
        "maxFindingsSeverity": one_of("maxFindingsSeverity", &SEVERITY_RANK, "low"),
    }))
}
