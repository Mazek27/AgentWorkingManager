//! Service part of `http/model-warning.test.ts` (the HTTP cases belong to the route ticket).

use super::*;
use awm_shared::model_a::{Estimate, EstimateSize, SubtaskModel};
use awm_shared::model_c::SubtaskSpecFull;

fn full(title: &str, estimate: Option<Estimate>, model: Option<SubtaskModel>) -> SubtaskSpec {
    SubtaskSpec::Full(SubtaskSpecFull {
        title: title.into(),
        estimate,
        model,
    })
}

// Ported from model-warning.test.ts "POST /api/tasks lists explicit steps without a model; absent when all have one"
#[test]
fn lists_explicit_steps_without_a_model() {
    let specs = vec![
        SubtaskSpec::Title("plain".into()),
        full("sized", Some(Estimate::Size(EstimateSize::S)), None),
        full("ok", None, Some(SubtaskModel::Haiku)),
    ];
    let titles = unmodelled(Some(&specs));
    assert_eq!(titles, ["plain", "sized"]);
    let w = with_model_warning(&titles).unwrap();
    assert!(w.contains("2 subtask(s) have no model (fable|opus|sonnet|haiku): plain; sized."));
    assert!(w.ends_with("so an orchestrator knows which model executes each step."));
    let all = vec![full("a", None, Some(SubtaskModel::Opus))];
    assert_eq!(with_model_warning(&unmodelled(Some(&all))), None);
    assert_eq!(unmodelled(None), Vec::<String>::new());
}

// Ported from model-warning.test.ts "POST /api/projects/:id/tasks/bulk carries modelWarning"
#[test]
fn a_single_title_reads_in_the_message() {
    let w = model_warning(&["x".to_string()]).unwrap();
    assert!(w.contains("1 subtask(s) have no model"));
    assert!(w.contains(": x."));
}
