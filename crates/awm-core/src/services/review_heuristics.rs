//! Port of `services/review-heuristics.ts`: pure heuristics for the board review, title normalisation and near-duplicate
//! detection (trigram Dice + token containment). No SQL (so no `repo/review_heuristics.rs` content).
//!
//! JS strings are UTF-16: the trigrams are windows of three UTF-16 units (they may split a surrogate pair, as in Node).

use regex::Regex;
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

/// Articles, prepositions and conjunctions only; verbs like add/fix/remove stay meaningful.
pub const TITLE_STOP_WORDS: [&str; 18] = [
    "a", "an", "the", "to", "of", "for", "in", "on", "at", "by", "from", "into", "with", "and",
    "or", "as", "is", "be",
];

static PREFIX_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^\s*(?:(?:feat|feature|fix|bug|chore|docs|refactor|test|tests|perf|build|ci|style|revert|proposal|review)(?:\([^)]*\))?!?\s*:\s*|#[\p{L}\p{N}_-]+\s*[:-]?\s*)+",
    )
    .unwrap()
});
static MARKS_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\p{M}+").unwrap());
static NON_WORD_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^\p{L}\p{N}]+").unwrap());

/// `normaliseTitle`: lowercase, strip accents, drop `feat:` / `fix(x):` / `#id` / `proposal:` prefixes, punctuation and
/// stop words.
pub fn normalise_title(title: &str) -> String {
    let lower = title.to_lowercase();
    let unprefixed = PREFIX_RE.replace(&lower, "");
    let folded: String = unprefixed.nfkd().collect();
    let plain = MARKS_RE.replace_all(&folded, "");
    let spaced = NON_WORD_RE.replace_all(&plain, " ");
    spaced
        .split(' ')
        .filter(|t| !t.is_empty() && !TITLE_STOP_WORDS.contains(t))
        .collect::<Vec<_>>()
        .join(" ")
}

/// `titleTokens`: normalised tokens of a title.
pub fn title_tokens(title: &str) -> Vec<String> {
    let n = normalise_title(title);
    if n.is_empty() {
        Vec::new()
    } else {
        n.split(' ').map(String::from).collect()
    }
}

type Gram = [u16; 3];

/// ` normalised ` cut into windows of three UTF-16 units.
fn trigrams(normalised: &str) -> HashSet<Gram> {
    if normalised.is_empty() {
        return HashSet::new();
    }
    let p: Vec<u16> = format!(" {normalised} ").encode_utf16().collect();
    p.windows(3).map(|w| [w[0], w[1], w[2]]).collect()
}

fn containment(a: &HashSet<String>, b: &HashSet<String>) -> f64 {
    let (small, big) = if a.len() <= b.len() { (a, b) } else { (b, a) };
    if small.len() < 3 {
        return 0.0;
    }
    let inter = small.iter().filter(|t| big.contains(*t)).count();
    inter as f64 / small.len() as f64
}

/// JS `Math.round(n * 100) / 100` (halves round up; the scores are never negative).
fn round2(n: f64) -> f64 {
    (n * 100.0 + 0.5).floor() / 100.0
}

struct Prepared {
    grams: HashSet<Gram>,
    tokens: HashSet<String>,
}

fn prepare(title: &str) -> Prepared {
    let tokens = title_tokens(title);
    Prepared {
        grams: trigrams(&tokens.join(" ")),
        tokens: tokens.into_iter().collect(),
    }
}

fn score(a: &Prepared, b: &Prepared, shared: usize) -> f64 {
    if a.grams.is_empty() || b.grams.is_empty() {
        return 0.0;
    }
    let dice = (2 * shared) as f64 / (a.grams.len() + b.grams.len()) as f64;
    dice.max(containment(&a.tokens, &b.tokens))
}

fn shared_count(a: &HashSet<Gram>, b: &HashSet<Gram>) -> usize {
    let (small, big) = if a.len() <= b.len() { (a, b) } else { (b, a) };
    small.iter().filter(|g| big.contains(*g)).count()
}

/// `titleSimilarity`: in [0,1], max(trigram Dice, token-set containment when the shorter set has >= 3 tokens).
pub fn title_similarity(a: &str, b: &str) -> f64 {
    let (pa, pb) = (prepare(a), prepare(b));
    score(&pa, &pb, shared_count(&pa.grams, &pb.grams))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DuplicateItem {
    pub id: String,
    pub title: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DuplicatePair {
    /// The newer item.
    pub task_id: String,
    /// The older item.
    pub other_task_id: String,
    pub score: f64,
}

/// `findDuplicates`: near-duplicate pairs among the newest `max_tasks` items. Candidates come from an inverted trigram
/// index (no all-pairs scoring). Each pair appears once. Sorted by score desc, then `task_id`, `other_task_id`.
pub fn find_duplicates(
    items: &[DuplicateItem],
    threshold: f64,
    max_tasks: usize,
) -> Vec<DuplicatePair> {
    let mut newest: Vec<&DuplicateItem> = items.iter().collect();
    newest.sort_by(|x, y| (&y.created_at, &y.id).cmp(&(&x.created_at, &x.id)));
    newest.truncate(max_tasks);

    let mut prepared: Vec<Prepared> = Vec::new();
    let mut index: HashMap<Gram, Vec<usize>> = HashMap::new();
    let mut out: Vec<DuplicatePair> = Vec::new();

    for (i, item) in newest.iter().enumerate() {
        let cur = prepare(&item.title);
        if cur.grams.is_empty() {
            prepared.push(cur);
            continue;
        }
        // Items before i are newer (or equal); count shared trigrams per candidate.
        let mut counts: HashMap<usize, usize> = HashMap::new();
        for g in &cur.grams {
            for j in index.get(g).into_iter().flatten() {
                *counts.entry(*j).or_default() += 1;
            }
        }
        for (j, shared) in counts {
            let s = score(&prepared[j], &cur, shared);
            if s >= threshold {
                out.push(DuplicatePair {
                    task_id: newest[j].id.clone(),
                    other_task_id: item.id.clone(),
                    score: round2(s),
                });
            }
        }
        for g in &cur.grams {
            index.entry(*g).or_default().push(i);
        }
        prepared.push(cur);
    }

    out.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(Ordering::Equal)
            .then_with(|| a.task_id.cmp(&b.task_id))
            .then_with(|| a.other_task_id.cmp(&b.other_task_id))
    });
    out
}

#[cfg(test)]
mod tests;
