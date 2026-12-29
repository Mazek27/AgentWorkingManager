//! The three patterns of park.mjs that mask the value after a name (`bearer x`, `--token x`, `password: x`), matched by
//! hand: regex-lite has no lookaround, and a chain of names without a value made every match read the rest of the text.
//! Each function follows the pattern's order of alternatives; what cannot match is left out.

use std::collections::HashMap;

use crate::js;

#[derive(Clone, Copy, PartialEq)]
pub enum Name {
    /// `\b(bearer${SEP_OR_SPACE})${CHAIN}(?!--)${VALUE}`
    Bearer,
    /// `${START}(?=--)${NAMED}([\w-]+${CLOSE}${SEP_OR_SPACE})${CHAIN}(?!--)${VALUE}`
    Flag,
    /// `${START}${NAMED}([\w-]+${CLOSE}${SEP})${CHAIN}${VALUE}`
    Field,
}

const SECRET_WORDS: [&str; 5] = ["token", "password", "secret", "key", "auth"];

/// Replaces the value after each name of this kind with `***`, unless `keep(text before the value, text from the value
/// on)`. A kept value is searched for further names.
pub fn mask(kind: Name, text: &str, keep: impl Fn(&str, &str) -> bool) -> String {
    let lower = text.to_ascii_lowercase(); // the same offsets
    let mut m = Matcher {
        text,
        kind,
        seen: HashMap::new(),
    };
    let mut out = String::with_capacity(text.len());
    let (mut done, mut at) = (0, 0);
    while let Some((start, name_end)) = m.next_name(&lower, at) {
        at = name_end;
        let after = if kind == Name::Bearer {
            name_end
        } else if (kind == Name::Flag && !text[start..].starts_with("--"))
            || !SECRET_WORDS
                .iter()
                .any(|w| lower[start..name_end].contains(w))
        {
            continue;
        } else {
            m.closing_quote(name_end)
        };
        let gap = if kind == Name::Field {
            Gap::Sep
        } else {
            Gap::SepOrSpace
        };
        let starts = m.gap(after, gap).into_iter().flatten();
        let found = starts
            .into_iter()
            .find_map(|from| Some((from, m.chain_and_value(from)?)));
        if let Some((from, end)) = found.filter(|&(from, _)| !keep(&text[..from], &text[from..])) {
            out.push_str(&text[done..from]);
            out.push_str("***");
            (done, at) = (end, end);
        }
    }
    out.push_str(&text[done..]);
    out
}

#[derive(Clone, Copy, PartialEq)]
enum Gap {
    /// `\s*${MARK}\s*`
    Sep,
    /// `(?:${SEP}|\s+)`
    SepOrSpace,
    /// Inside a chain: `(?:\s+${MARK}\s*|${MARK}\s+)`
    Chain,
}

struct Matcher<'t> {
    text: &'t str,
    kind: Name,
    /// The answers of `chain_and_value`: no part of a chain is read twice.
    seen: HashMap<usize, Option<usize>>,
}

/// `\w`, which is ASCII only.
fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// `[\w-]`
fn in_name(c: char) -> bool {
    is_word(c) || c == '-'
}

impl Matcher<'_> {
    fn char_at(&self, at: usize) -> Option<char> {
        self.text[at..].chars().next()
    }

    fn skip(&self, at: usize, is: impl Fn(char) -> bool) -> usize {
        self.text[at..]
            .find(|c| !is(c))
            .map_or(self.text.len(), |n| at + n)
    }

    /// The next `bearer`, or whole run of name characters, from `at` on.
    fn next_name(&self, lower: &str, at: usize) -> Option<(usize, usize)> {
        if self.kind == Name::Bearer {
            return lower[at..]
                .match_indices("bearer")
                .map(|(i, word)| (at + i, at + i + word.len()))
                .find(|&(i, _)| !self.text[..i].ends_with(is_word));
        }
        let start = self.skip(at, |c| !in_name(c));
        (start < self.text.len()).then(|| (start, self.skip(start, in_name)))
    }

    /// `(?:\\*["'])?`
    fn closing_quote(&self, at: usize) -> usize {
        let quote = self.skip(at, |c| c == '\\');
        match self.char_at(quote) {
            Some('"' | '\'') => quote + 1,
            _ => at,
        }
    }

    /// Where a gap at `at` can end, in the pattern's order. After fewer spaces nothing matches, so they are left out.
    fn gap(&self, at: usize, kind: Gap) -> [Option<usize>; 3] {
        let mark = self.skip(at, js::is_space);
        let spaced = mark > at;
        let only_space = (kind == Gap::SepOrSpace && spaced).then_some(mark);
        if !matches!(self.char_at(mark), Some(':' | '=')) {
            return [only_space, None, None];
        }
        let mark_end = self.skip(mark, |c| matches!(c, ':' | '=' | '>'));
        let end = self.skip(mark_end, js::is_space);
        if kind == Gap::Chain && !spaced {
            return [(end > mark_end).then_some(end), None, None];
        }
        // The mark may give its last character to the value.
        let short = (mark_end > mark + 1).then(|| mark_end - 1);
        [Some(end), short, only_space]
    }

    /// One `name:` / `name =` of the chain at `at`: where its gap can end.
    fn link(&self, at: usize) -> [Option<usize>; 3] {
        let from = self.skip(at, |c| "{[(".contains(c));
        let quote = self.char_at(from).filter(|c| matches!(c, '"' | '\''));
        let name = from + usize::from(quote.is_some());
        let end = self.skip(name, in_name);
        if end == name || (quote.is_some() && self.char_at(end) != quote) {
            return [None; 3];
        }
        self.gap(end + usize::from(quote.is_some()), Gap::Chain)
    }

    /// `${CHAIN}${VALUE}` at `at`: the end of the value, after as many further names as possible.
    fn chain_and_value(&mut self, at: usize) -> Option<usize> {
        let mut path = Vec::new();
        let mut next = Some(at);
        let mut found = None;
        while let Some(at) = next {
            if let Some(&known) = self.seen.get(&at) {
                found = known;
                break;
            }
            let [end, short, _] = self.link(at);
            path.push((at, short));
            next = end;
        }
        for (at, short) in path.into_iter().rev() {
            found = found
                .or_else(|| self.value(short?))
                .or_else(|| self.value(at));
            self.seen.insert(at, found);
        }
        found
    }

    /// `(?:"..."?|'...'?|[^\s"'])+`, except in a field without `--` before it. A quoted part may span lines; an
    /// unterminated one runs to the end of the text.
    fn value(&self, at: usize) -> Option<usize> {
        if self.kind != Name::Field && self.text[at..].starts_with("--") {
            return None;
        }
        let mut quote = None;
        let mut chars = self.text[at..].char_indices();
        let mut end = self.text.len();
        while let Some((i, c)) = chars.next() {
            match quote {
                None if js::is_space(c) => {
                    end = at + i;
                    break;
                }
                None if matches!(c, '"' | '\'') => quote = Some(c),
                Some(_) if c == '\\' => {
                    chars.next();
                }
                Some(q) if c == q => quote = None,
                _ => {}
            }
        }
        (end > at).then_some(end)
    }
}
