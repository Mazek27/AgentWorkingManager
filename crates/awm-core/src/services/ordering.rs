//! Port of `packages/server/src/services/ordering.ts`: pure planning helpers of the ordered scopes (project tasks,
//! task subtasks; CONTRACT "Reordering"). The callers read and write the rows themselves.

use serde_json::{Map, Value};

/// A row of an ordered scope in read order (`position, createdAt, id`).
pub trait OrderedRow {
    fn id(&self) -> &str;
    fn position(&self) -> i64;
}

#[derive(Debug, Clone, PartialEq)]
pub struct MovePlan<T> {
    /// 0-based index of the moved row before / after the move.
    pub from: usize,
    pub to: usize,
    /// The scope in its new order.
    pub next: Vec<T>,
}

/// Plans moving `id` within `rows`: `pick_index` gets the other rows and returns the index to insert at
/// (`rest.len()` = end; clamped). `None` when `id` is not in `rows`.
pub fn plan_move<T: OrderedRow + Clone>(
    rows: &[T],
    id: &str,
    pick_index: impl FnOnce(&[T]) -> i64,
) -> Option<MovePlan<T>> {
    let from = rows.iter().position(|r| r.id() == id)?;
    let rest: Vec<T> = rows.iter().filter(|r| r.id() != id).cloned().collect();
    let to = pick_index(&rest).clamp(0, rest.len() as i64) as usize;
    let mut next = rest;
    next.insert(to, rows[from].clone());
    Some(MovePlan { from, to, next })
}

/// Index of `before_id` among `rest` when it passes `accept`, else `rest.len()` (a stale hint appends at the end).
pub fn before_index<T: OrderedRow>(
    rest: &[T],
    before_id: Option<&str>,
    accept: impl Fn(&T) -> bool,
) -> i64 {
    let Some(before) = before_id.filter(|b| !b.is_empty()) else {
        return rest.len() as i64;
    };
    match rest.iter().position(|r| r.id() == before) {
        Some(i) if accept(&rest[i]) => i as i64,
        _ => rest.len() as i64,
    }
}

/// A row whose position was not its 1-based index: the caller writes `new` to it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Renumbered {
    pub id: String,
    pub old: i64,
    pub new: i64,
}

/// The rows of `next` whose position is not its 1-based index, in order, with old and new position.
pub fn renumber<T: OrderedRow>(next: &[T]) -> Vec<Renumbered> {
    next.iter()
        .enumerate()
        .filter(|(i, r)| r.position() != *i as i64 + 1)
        .map(|(i, r)| Renumbered {
            id: r.id().to_string(),
            old: r.position(),
            new: i as i64 + 1,
        })
        .collect()
}

/// The `positions` payload of a move's activity row (id -> old position, in rewrite order; time travel undoes the
/// move with it).
pub fn old_positions(rewritten: &[Renumbered]) -> Map<String, Value> {
    rewritten
        .iter()
        .map(|r| (r.id.clone(), Value::from(r.old)))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Clone, Debug, PartialEq)]
    struct R(&'static str, i64);
    impl OrderedRow for R {
        fn id(&self) -> &str {
            self.0
        }
        fn position(&self) -> i64 {
            self.1
        }
    }

    fn rows() -> Vec<R> {
        vec![R("a", 1), R("b", 2), R("c", 3)]
    }

    fn ids(v: &[R]) -> Vec<&str> {
        v.iter().map(|r| r.0).collect()
    }

    #[test]
    fn plan_move_places_clamps_and_misses() {
        let p = plan_move(&rows(), "a", |rest| before_index(rest, Some("c"), |_| true)).unwrap();
        assert_eq!((p.from, p.to, ids(&p.next)), (0, 1, vec!["b", "a", "c"]));
        // Stale or rejected hint appends; out-of-range index clamps.
        let p = plan_move(&rows(), "a", |rest| {
            before_index(rest, Some("zz"), |_| true)
        })
        .unwrap();
        assert_eq!(ids(&p.next), vec!["b", "c", "a"]);
        let p = plan_move(&rows(), "c", |rest| {
            before_index(rest, Some("a"), |_| false)
        })
        .unwrap();
        assert_eq!((p.from, p.to), (2, 2));
        assert_eq!(
            ids(&plan_move(&rows(), "b", |_| -5).unwrap().next),
            vec!["b", "a", "c"]
        );
        assert_eq!(
            ids(&plan_move(&rows(), "b", |_| 99).unwrap().next),
            vec!["a", "c", "b"]
        );
        assert!(plan_move(&rows(), "x", |_| 0).is_none());
        assert_eq!(before_index(&rows(), None, |_| true), 3);
        assert_eq!(before_index(&rows(), Some(""), |_| true), 3);
    }

    #[test]
    fn renumber_reports_only_rewritten_rows_with_old_positions() {
        let next = vec![R("b", 2), R("a", 1), R("c", 3)];
        let w = renumber(&next);
        assert_eq!(
            w,
            vec![
                Renumbered {
                    id: "b".into(),
                    old: 2,
                    new: 1
                },
                Renumbered {
                    id: "a".into(),
                    old: 1,
                    new: 2
                },
            ]
        );
        assert_eq!(
            serde_json::Value::Object(old_positions(&w)).to_string(),
            r#"{"b":2,"a":1}"#
        );
        assert!(renumber(&rows()).is_empty());
    }
}
