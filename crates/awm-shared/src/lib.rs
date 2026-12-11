//! Rust port of `packages/shared` (AWM-718). zod stays the web contract; these types are checked
//! against the exported JSON Schema (docs/plans/rust-rewrite-adr.md section 5).
//! Every public type derives `Serialize, Deserialize, JsonSchema` with `#[serde(rename_all = "camelCase")]`.
pub mod errors; // zod issue shape, prettifyError, REST/MCP/WS error bodies
pub mod helpers; // cron, notify, pathPatterns, repoUrl, trace, taskKey, mentions, commitMeta, modelPrices
pub mod model_a; // index.ts lines 1-2696
pub mod model_b; // index.ts lines 2697-4992
pub mod model_c; // index.ts lines 4993-6761
pub mod model_d; // index.ts lines 6762-end
