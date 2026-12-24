//! Search hits as the agent sees them (`mcp/related.ts`): `recall` and the `related` hints of `claim_task` /
//! `create_task`. The pure parts are here; `related_for` (keyword search over title + description, best effort within
//! `RELATED_TIMEOUT_MS`) and the handoff / decision `context` lookup need the search, tasks and decisions services and
//! come with the tickets that port them (the `recall` and `tasks` tool groups). The Rust server has no embeddings
//! (ADR-8): its search is keyword only, so there is no query vector and no timeout worth the name.

use super::results::{js_cut, js_len};
use awm_core::services::Services;
use awm_core::services::access::VisibleProjects;
use awm_core::services::context::Actor;
use awm_core::services::decisions::DecisionsService;
use awm_core::services::search::SearchService;
use awm_core::services::task_queries;
use awm_shared::model_d::{SEARCH_MARK_END, SEARCH_MARK_START, SearchHit, SearchKind};
use serde_json::{Map, Value, json};

/// recall: characters kept of each handoff / decision text in a hit's context.
pub const RECALL_CONTEXT_CHARS: usize = 600;
/// related (claim_task / create_task): characters of context per hit, and how many hits are kept.
pub const RELATED_CONTEXT_CHARS: usize = 300;
pub const RELATED_LIMIT: usize = 5;
/// related is best effort: past this many ms the call returns without it.
pub const RELATED_TIMEOUT_MS: u64 = 3000;

/// Highlight marks of a snippet become Markdown bold.
pub fn clean(t: &str) -> String {
    t.replace([SEARCH_MARK_START, SEARCH_MARK_END], "**")
}

/// `t` cut to `max` UTF-16 code units, ending in `…` when it was longer.
pub fn cut(t: &str, max: usize) -> String {
    if js_len(t) > max {
        format!("{}…", js_cut(t, max - 1))
    } else {
        t.to_owned()
    }
}

/// One hit as `recall` / `related` return it, without `context` (the caller adds the handoff or decision text with
/// `cut(.., contextChars)`): marks cleaned, `taskKey` / `date` null while unknown, `fromName` only when set.
pub fn recall_hit(h: &Map<String, Value>) -> Map<String, Value> {
    let get = |k: &str| h.get(k).cloned().unwrap_or(Value::Null);
    let text = |k: &str| json!(clean(h.get(k).and_then(Value::as_str).unwrap_or_default()));
    let mut out = Map::new();
    out.insert("kind".into(), get("kind"));
    out.insert("taskKey".into(), get("taskKey"));
    out.insert("taskId".into(), get("taskId"));
    out.insert("taskTitle".into(), get("taskTitle"));
    out.insert("taskStatus".into(), get("taskStatus"));
    out.insert("projectName".into(), get("projectName"));
    out.insert("title".into(), text("title"));
    out.insert("snippet".into(), text("snippet"));
    out.insert("date".into(), get("date"));
    if let Some(from) = h
        .get("fromName")
        .filter(|f| f.as_str().is_some_and(|s| !s.is_empty()))
    {
        out.insert("fromName".into(), from.clone());
    }
    out
}

/// `toRecallHits`: hits as the agent sees them, with the handoff / decision `context` (each text cut to `context_chars`).
pub async fn to_recall_hits(
    services: &Services,
    hits: Vec<SearchHit>,
    context_chars: usize,
) -> Vec<Value> {
    let mut out = Vec::with_capacity(hits.len());
    for h in hits {
        let mut hit = match serde_json::to_value(&h) {
            Ok(Value::Object(o)) => recall_hit(&o),
            _ => continue,
        };
        let context = match (h.kind, &h.task_id) {
            (SearchKind::Handoff, Some(task_id)) => {
                let summary = async {
                    let mut c = services.ctx().db.pool().acquire().await.ok()?;
                    task_queries::summary_of(&mut c, task_id).await.ok()?
                }
                .await;
                summary.map(|s| {
                    json!({
                        "changed": cut(&s.changed, context_chars),
                        "remaining": cut(&s.remaining_text(), context_chars),
                    })
                })
            }
            (SearchKind::Decision, _) => {
                match services
                    .get::<DecisionsService>()
                    .get(&h.id, &Actor::default())
                    .await
                {
                    Ok(Some(d)) => {
                        let mut out = json!({
                            "number": d.number,
                            "title": d.title,
                            "status": d.status,
                            "decision": cut(&d.decision, context_chars),
                        });
                        if let Some(g) = d.grant {
                            out["grant"] = json!(g);
                        }
                        Some(out)
                    }
                    _ => None,
                }
            }
            _ => None,
        };
        if let Some(c) = context {
            hit.insert("context".into(), c);
        }
        out.push(Value::Object(hit));
    }
    out
}

/// `relatedFor`: earlier work similar to a task, for claim_task / create_task. Never fails (no hits on any error).
pub async fn related_for(
    services: &Services,
    project_id: &str,
    title: &str,
    description: Option<&str>,
    exclude_task_ids: &[String],
    visible: &VisibleProjects,
) -> Vec<Value> {
    let hits = services
        .get::<SearchService>()
        .related(project_id, title, description, exclude_task_ids, visible)
        .await;
    to_recall_hits(services, hits, RELATED_CONTEXT_CHARS).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marks_become_bold_and_long_text_is_cut_with_an_ellipsis() {
        assert_eq!(
            clean(&format!("a {SEARCH_MARK_START}b{SEARCH_MARK_END} c")),
            "a **b** c"
        );
        assert_eq!(cut("abcdef", 4), "abc…");
        assert_eq!(cut("abcd", 4), "abcd");
    }

    #[test]
    fn a_hit_keeps_the_node_field_order() {
        let h = json!({"kind": "task", "taskId": "t1", "title": "x", "snippet": "y", "fromName": "bot"});
        let out = recall_hit(h.as_object().unwrap());
        let keys: Vec<_> = out.keys().map(String::as_str).collect();
        assert_eq!(
            keys,
            [
                "kind",
                "taskKey",
                "taskId",
                "taskTitle",
                "taskStatus",
                "projectName",
                "title",
                "snippet",
                "date",
                "fromName"
            ]
        );
    }
}
