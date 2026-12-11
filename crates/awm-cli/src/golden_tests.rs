//! Golden output recorded from the Node CLI (`golden/record.mjs` -> `golden/format.json`): the Rust formatting must
//! print byte-identical text for the same API objects.

use crate::format::{status_line, task_detail_text, task_line, truncate};
use awm_shared::model_a::{TaskCounts, TaskWithCounts};
use awm_shared::model_b::TaskDetail;
use serde_json::Value;

fn golden() -> Value {
    serde_json::from_str(include_str!("../golden/format.json")).unwrap()
}

fn cases(g: &Value, key: &str) -> Vec<Value> {
    g[key].as_array().unwrap().clone()
}

#[test]
fn task_lines_match_node() {
    for c in cases(&golden(), "taskLine") {
        let task: TaskWithCounts = serde_json::from_value(c["task"].clone()).unwrap();
        let got = task_line(
            &task,
            c["columns"].as_u64().unwrap() as usize,
            c["agentWidth"].as_u64().unwrap() as usize,
        );
        assert_eq!(got, c["expected"].as_str().unwrap(), "{}", c["name"]);
    }
}

#[test]
fn status_lines_match_node() {
    for c in cases(&golden(), "statusLine") {
        let counts: TaskCounts = serde_json::from_value(c["taskCounts"].clone()).unwrap();
        let got = status_line(c["projectName"].as_str().unwrap(), &counts);
        assert_eq!(got, c["expected"].as_str().unwrap(), "{}", c["name"]);
    }
}

#[test]
fn task_details_match_node() {
    for c in cases(&golden(), "detail") {
        let task: TaskDetail = serde_json::from_value(c["task"].clone()).unwrap();
        assert_eq!(
            task_detail_text(&task),
            c["expected"].as_str().unwrap(),
            "{}",
            c["name"]
        );
    }
}

#[test]
fn truncation_matches_node() {
    for c in cases(&golden(), "truncate") {
        let got = truncate(
            c["text"].as_str().unwrap(),
            c["max"].as_u64().unwrap() as usize,
        );
        assert_eq!(got, c["expected"].as_str().unwrap(), "{c}");
    }
}
