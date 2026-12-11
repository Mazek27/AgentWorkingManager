//! Port of `trace.ts`: the task trace types (CONTRACT "Task trace"). zod's bounds (non-negative ints, `id` min length 1)
//! are expressed by `u64` / documented here, not re-validated.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// `TraceEffortSchema`: the measured subtask effort, or the sum over a child task's steps.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TraceEffort {
    pub seconds: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    /// The model that produced the tokens; null when unknown (or the dominant one for a child task row).
    pub model: Option<String>,
    /// USD (4 decimals) from the effective model prices; null when the model has no price.
    #[serde(serialize_with = "crate::js_num::opt")]
    pub cost_usd: Option<f64>,
}

/// `TRACE_NODE_KINDS`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum TraceNodeKind {
    Step,
    Task,
}

/// `TRACE_NODE_KINDS` as strings.
pub const TRACE_NODE_KINDS: [&str; 2] = ["step", "task"];

/// `TraceNode`: one row of the trace tree.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TraceNode {
    /// Subtask id (`kind: step`) or child task id (`kind: task`); never empty.
    pub id: String,
    pub kind: TraceNodeKind,
    pub title: String,
    /// Subtask status, or the child task status.
    pub status: String,
    /// `AWM-n` key of a child task row; null for steps.
    pub task_key: Option<String>,
    pub agent_name: Option<String>,
    /// First `in_progress` change (ISO).
    pub start: String,
    /// Last `done` / `blocked` change after the start; null = still open.
    pub end: Option<String>,
    pub effort: Option<TraceEffort>,
    /// Subagent steps nested under the parent step; always empty on a `task` row.
    pub children: Vec<TraceNode>,
}

/// `TaskTraceSchema`: `GET /api/tasks/:id/trace`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskTrace {
    pub task_id: String,
    /// Server time of the read: the right edge for open rows.
    pub now: String,
    pub nodes: Vec<TraceNode>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_a_nested_trace_in_camel_case() {
        let json = serde_json::json!({
            "taskId": "t1",
            "now": "2026-10-14T10:00:00.000Z",
            "nodes": [{
                "id": "s1", "kind": "step", "title": "x", "status": "done", "taskKey": null, "agentName": "a",
                "start": "2026-10-14T09:00:00.000Z", "end": null,
                "effort": {"seconds": 5, "inputTokens": 1, "outputTokens": 2, "cacheReadTokens": 3, "model": null, "costUsd": 0.5},
                "children": [{
                    "id": "c1", "kind": "task", "title": "y", "status": "todo", "taskKey": "AWM-1", "agentName": null,
                    "start": "2026-10-14T09:00:00.000Z", "end": null, "effort": null, "children": []
                }]
            }]
        });
        let trace: TaskTrace = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(trace.nodes[0].children[0].kind, TraceNodeKind::Task);
        assert_eq!(serde_json::to_value(&trace).unwrap(), json);
        assert_eq!(TRACE_NODE_KINDS, ["step", "task"]);
    }
}
