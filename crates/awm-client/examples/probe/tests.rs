//! Probe area of test_parsers.rs and of the functions awm-test.mjs exports.

use awm_client::commands::awm_test;
use awm_client::test_parsers::{self as parsers, TestRun};
use serde_json::{Value, json};

use crate::Outcome;

fn run_json(r: Option<TestRun>) -> Value {
    r.map_or(Value::Null, |r| {
        json!({
            "runner": r.runner,
            "passed": r.passed,
            "failed": r.failed,
            "skipped": r.skipped,
            "durationSec": r.duration_sec,
            "failures": r.failures,
            "unit": r.unit,
        })
    })
}

/// A run as the JavaScript passes it.
fn run_of(v: &Value) -> TestRun {
    TestRun {
        runner: v["runner"].as_str().unwrap_or_default().to_owned(),
        passed: v["passed"].as_u64().unwrap_or_default(),
        failed: v["failed"].as_u64().unwrap_or_default(),
        skipped: v["skipped"].as_u64().unwrap_or_default(),
        duration_sec: v["durationSec"].as_f64(),
        failures: v["failures"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|f| f.as_str().map(str::to_owned))
            .collect(),
        unit: if v["unit"] == "packages" {
            "packages"
        } else {
            "tests"
        },
    }
}

fn one(name: &str, args: &[Value]) -> Option<Result<Value, String>> {
    let s = |i: usize| args.get(i).and_then(Value::as_str).unwrap_or_default();
    Some(Ok(match name {
        "detectRunner" => parsers::detect_runner(s(0)).into(),
        "stripAnsi" => parsers::strip_ansi(s(0)).into(),
        "parseTestOutput" => run_json(parsers::parse_test_output(s(0))),
        "parseCompileFailure" => run_json(parsers::parse_compile_failure(s(0), s(1))),
        "formatSummary" => parsers::format_summary(&run_of(&args[0])).into(),
        "formatNote" => parsers::format_note(&run_of(&args[0])).into(),
        "isGreen" => parsers::is_green(&run_of(&args[0])).into(),
        _ => return awm_test::probe(name, args),
    }))
}

pub fn call(name: &str, args: &[Value]) -> Option<Outcome> {
    if name != "batch" {
        return one(name, args).map(|r| r.map(Some));
    }
    let name = args.first()?.as_str()?;
    let rows = args.get(1)?.as_array()?;
    let out: Option<Vec<Value>> = rows
        .iter()
        // A row that throws answers `{"error"}`.
        .map(|row| one(name, row.as_array()?).map(|r| r.unwrap_or_else(|e| json!({ "error": e }))))
        .collect();
    out.map(|out| Ok(Some(Value::Array(out))))
}
