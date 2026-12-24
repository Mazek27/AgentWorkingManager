//! `highlight` and `snippet` of FTS5 for PostgreSQL. The search vector is built from `awm_search_text(x)` (ASCII
//! punctuation turned into spaces, one character for one), so `ts_headline` over that text marks the words FTS5 would
//! mark; [`overlay`] moves the marks back onto the original text and [`snippet`] cuts the window.

/// `original` with the `start` / `end` marks of `marked`, a copy of `original` in which only punctuation differs.
pub fn overlay(original: &str, marked: &str, start: char, end: char) -> String {
    let mut rest = original.chars();
    let mut out = String::with_capacity(marked.len());
    for c in marked.chars() {
        if c == start || c == end {
            out.push(c);
        } else if let Some(o) = rest.next() {
            out.push(o);
        }
    }
    out.extend(rest); // text past the part that was indexed
    out
}

/// At most `max` words of `text` around the most marks, `…` where it is cut; empty when nothing is marked.
pub fn snippet(text: &str, start: char, end: char, max: usize) -> String {
    // (first byte, byte after, marked) of every word; the marks belong to the word they wrap.
    let mut words: Vec<(usize, usize, bool)> = vec![];
    let (mut from, mut open, mut marked) = (None, false, false);
    for (i, c) in text.char_indices() {
        if c == start {
            open = true;
            from.get_or_insert(i);
            marked = true;
        } else if c == end {
            open = false;
        } else if c.is_alphanumeric() {
            from.get_or_insert(i);
            marked |= open;
        } else if let Some(f) = from.take() {
            words.push((f, i, marked));
            marked = open;
        }
    }
    if let Some(f) = from {
        words.push((f, text.len(), marked));
    }
    let marks = |a: usize| words[a..].iter().take(max).filter(|w| w.2).count();
    let hits: Vec<usize> = (0..words.len()).filter(|&i| words[i].2).collect();
    // `max_by_key` keeps the last of equals: reversed, so that the earliest window wins.
    let Some(&first) = hits.iter().rev().max_by_key(|&&i| marks(i)) else {
        return String::new();
    };
    if words.len() <= max {
        return text.to_owned();
    }
    // Centre the marked words in the window.
    let last = hits.iter().copied().take_while(|&i| i < first + max).last();
    let spare = max - (last.unwrap_or(first) - first + 1);
    let a = first.saturating_sub(spare / 2).min(words.len() - max);
    let b = a + max - 1;
    let (head, from) = if a == 0 { ("", 0) } else { ("…", words[a].0) };
    let (tail, to) = if b == words.len() - 1 {
        ("", text.len())
    } else {
        ("…", words[b].1)
    };
    format!("{head}{}{tail}", &text[from..to])
}

#[cfg(test)]
mod tests {
    use super::*;

    const S: char = '\u{2}';
    const E: char = '\u{3}';

    #[test]
    fn overlay_puts_the_marks_on_the_original_text() {
        let marked = format!("crates {S}search{E} rs  łódź");
        assert_eq!(
            overlay("crates/search.rs: łódź", &marked, S, E),
            format!("crates/{S}search{E}.rs: łódź")
        );
        assert_eq!(overlay("a.b tail", "a b", S, E), "a.b tail");
    }

    #[test]
    fn snippet_cuts_a_window_around_the_marks() {
        let words = |a: usize, b: usize| {
            (a..b)
                .map(|i| format!("w{i}"))
                .collect::<Vec<_>>()
                .join(" ")
        };
        let text = format!("{} {S}hit{E}. {}", words(0, 30), words(30, 60));
        assert_eq!(
            snippet(&text, S, E, 5),
            format!("…w28 w29 {S}hit{E}. w30 w31…")
        );
        assert_eq!(
            snippet(&format!("a {S}hit{E}."), S, E, 16),
            format!("a {S}hit{E}.")
        );
        assert_eq!(
            snippet(&format!("{S}hit{E} {}", words(0, 20)), S, E, 3),
            format!("{S}hit{E} w0 w1…")
        );
        assert_eq!(snippet("no marks here", S, E, 16), "");
        // the window with more marks wins over the first one
        let two = format!("{S}a{E} {} {S}b{E} {S}c{E}", words(0, 20));
        assert_eq!(snippet(&two, S, E, 3), format!("…w19 {S}b{E} {S}c{E}"));
    }

    /// What [`overlay`] relies on: `ts_headline` over the whole text only adds the marks.
    #[tokio::test]
    async fn pg_headline_only_adds_marks() {
        crate::pgtest::with_pg(|pool| async move {
            crate::migrations::pg::run_migrations(&pool).await.unwrap();
            let text =
                "Łódź:\n\n  crates/search.rs — „Poleceń” 12e45abc 😀 <b>&amp;</b>\tkoniec.\n";
            let (plain, marked): (String, String) = sqlx::query_as(
                "SELECT awm_search_text($1), ts_headline('awm_search', awm_search_text($1), \
                 to_tsquery('awm_search', '''polecen'':* | ''lodz'':* | ''12e45abc'':*'), $2)",
            )
            .bind(text)
            .bind(format!(
                "HighlightAll=true, StartSel=\"{S}\", StopSel=\"{E}\""
            ))
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(marked.replace([S, E], ""), plain);
            let out = overlay(text, &marked, S, E);
            assert!(out.contains(&format!("{S}Łódź{E}:\n")), "{out:?}");
            assert!(out.contains(&format!("„{S}Poleceń{E}”")), "{out:?}");
        })
        .await;
    }
}
