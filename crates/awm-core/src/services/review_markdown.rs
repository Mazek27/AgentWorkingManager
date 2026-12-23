//! Port of `services/review-markdown.ts`: the Markdown of a board review report (pure). No SQL (so no
//! `repo/review_markdown.rs` content). Byte-identity with Node is checked against `golden/review-markdown.json`
//! (`golden/review-markdown-record.mjs`).

use super::digest_markdown::md_escape;
use super::tips_markdown::flat;
use awm_shared::model_d::{ReviewFinding, ReviewFindingKind, ReviewReport};

/// `REVIEW_FINDING_KINDS`, in report order.
pub const REVIEW_FINDING_KINDS: [ReviewFindingKind; 7] = [
    ReviewFindingKind::StaleInProgress,
    ReviewFindingKind::ThinTodo,
    ReviewFindingKind::DuplicateTitle,
    ReviewFindingKind::Orphaned,
    ReviewFindingKind::OldQuestion,
    ReviewFindingKind::OverdueMilestone,
    ReviewFindingKind::UnassignedInProgress,
];

/// The wire name of a finding kind (the key of `counts`).
pub fn kind_str(k: ReviewFindingKind) -> &'static str {
    match k {
        ReviewFindingKind::StaleInProgress => "stale_in_progress",
        ReviewFindingKind::ThinTodo => "thin_todo",
        ReviewFindingKind::DuplicateTitle => "duplicate_title",
        ReviewFindingKind::Orphaned => "orphaned",
        ReviewFindingKind::OldQuestion => "old_question",
        ReviewFindingKind::OverdueMilestone => "overdue_milestone",
        ReviewFindingKind::UnassignedInProgress => "unassigned_in_progress",
    }
}

/// `REVIEW_KIND_LABEL`: human label of a finding kind (messages, Markdown).
pub fn review_kind_label(k: ReviewFindingKind) -> &'static str {
    match k {
        ReviewFindingKind::StaleInProgress => "stale in progress",
        ReviewFindingKind::ThinTodo => "thin todo",
        ReviewFindingKind::DuplicateTitle => "duplicate title",
        ReviewFindingKind::Orphaned => "orphaned",
        ReviewFindingKind::OldQuestion => "old question",
        ReviewFindingKind::OverdueMilestone => "overdue milestone",
        ReviewFindingKind::UnassignedInProgress => "unassigned in progress",
    }
}

/// Section heading of a finding kind.
fn kind_title(k: ReviewFindingKind) -> &'static str {
    match k {
        ReviewFindingKind::StaleInProgress => "Stale in progress",
        ReviewFindingKind::ThinTodo => "Thin todo",
        ReviewFindingKind::DuplicateTitle => "Duplicate titles",
        ReviewFindingKind::Orphaned => "Orphaned",
        ReviewFindingKind::OldQuestion => "Old questions",
        ReviewFindingKind::OverdueMilestone => "Overdue milestones",
        ReviewFindingKind::UnassignedInProgress => "Unassigned in progress",
    }
}

fn one_line(text: &str) -> String {
    md_escape(&flat(text))
}

/// `report.counts[kind] ?? 0`.
fn count_of(r: &ReviewReport, k: ReviewFindingKind) -> u32 {
    r.counts.get(kind_str(k)).copied().unwrap_or(0)
}

/// `reviewFindingLine`: one Markdown list line (without the `- `): `**title** (kind, 4 d): detail`. User text is escaped.
pub fn review_finding_line(f: &ReviewFinding) -> String {
    let age = f.age_days.map_or(String::new(), |d| format!(", {d} d"));
    format!(
        "**{}** ({}{age}): {}",
        one_line(&f.title),
        review_kind_label(f.kind),
        one_line(&f.detail)
    )
}

/// `reviewCountsText`: "2 stale in progress, 1 thin todo" (kinds with findings only, in kind order).
pub fn review_counts_text(r: &ReviewReport) -> String {
    REVIEW_FINDING_KINDS
        .iter()
        .filter(|k| count_of(r, **k) > 0)
        .map(|k| format!("{} {}", count_of(r, *k), review_kind_label(*k)))
        .collect::<Vec<_>>()
        .join(", ")
}

/// `renderReviewMarkdown`: one section per kind with findings.
pub fn render_review_markdown(r: &ReviewReport) -> String {
    let t = &r.settings;
    let at = |from: usize, to: usize| {
        r.generated_at
            .encode_utf16()
            .skip(from)
            .take(to - from)
            .collect::<Vec<_>>()
    };
    let utc = |u: Vec<u16>| String::from_utf16_lossy(&u);
    let mut lines = vec![
        format!("# {} board review", one_line(&r.project.name)),
        format!(
            "_{} {} UTC; stale after {} d, questions after {} d, min {} steps, duplicates at {}_",
            utc(at(0, 10)),
            utc(at(11, 16)),
            t.stale_days,
            t.question_days,
            t.min_steps,
            t.duplicate_threshold
        ),
    ];
    if r.total == 0 {
        lines.push(String::new());
        lines.push("No findings.".into());
        return lines.join("\n");
    }
    for kind in REVIEW_FINDING_KINDS {
        let n = count_of(r, kind);
        if n == 0 {
            continue;
        }
        let items: Vec<&ReviewFinding> =
            r.findings.items.iter().filter(|f| f.kind == kind).collect();
        lines.push(String::new());
        lines.push(format!("## {} ({n})", kind_title(kind)));
        for f in &items {
            lines.push(format!("- {}", review_finding_line(f)));
        }
        if n as usize > items.len() {
            lines.push(format!("- … and {} more", n as usize - items.len()));
        }
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests;
