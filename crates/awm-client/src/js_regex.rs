//! `new RegExp(pattern).test(text)` for patterns of a repository's settings, on top of regex-lite. The pattern is read
//! by JavaScript's rules (no flags) and rewritten, so nothing means one thing there and another here. What regex-lite
//! cannot do (lookaround, backreferences) and what JavaScript refuses is an error, never a pattern that misses.

use regex_lite::Regex;

/// Ranges of UTF-16 units: a pattern without the `u` flag matches units, not characters.
type Set = Vec<(u32, u32)>;

const DIGIT: &[(u32, u32)] = &[(0x30, 0x39)];
const WORD: &[(u32, u32)] = &[(0x30, 0x39), (0x41, 0x5a), (0x5f, 0x5f), (0x61, 0x7a)];
const SPACE: &[(u32, u32)] = &[
    (0x09, 0x0d),
    (0x20, 0x20),
    (0xa0, 0xa0),
    (0x1680, 0x1680),
    (0x2000, 0x200a),
    (0x2028, 0x2029),
    (0x202f, 0x202f),
    (0x205f, 0x205f),
    (0x3000, 0x3000),
    (0xfeff, 0xfeff),
];
const LINE_END: &[(u32, u32)] = &[(0x0a, 0x0a), (0x0d, 0x0d), (0x2028, 0x2029)];
/// Where the halves of a surrogate pair go: no `char` can be one, and git output has no private-use plane 16.
const SURROGATE_SHIFT: u32 = 0x10_0000;

pub struct JsRegex(Regex);

impl JsRegex {
    pub fn new(pattern: &str) -> Result<Self, String> {
        translate(pattern)
            .and_then(|src| Regex::new(&src).map_err(|e| e.to_string()))
            .map(JsRegex)
            .map_err(|e| format!("Invalid regular expression: /{pattern}/: {e}"))
    }

    pub fn is_match(&self, text: &str) -> bool {
        let units: String = text
            .encode_utf16()
            .filter_map(|u| match u {
                0xd800..=0xdfff => char::from_u32(SURROGATE_SHIFT + u32::from(u)),
                _ => char::from_u32(u32::from(u)),
            })
            .collect();
        self.0.is_match(&units)
    }
}

fn complement(set: &[(u32, u32)]) -> Set {
    let mut sorted = set.to_vec();
    sorted.sort_unstable();
    let mut out = Set::new();
    let mut next = 0;
    for (from, to) in sorted {
        if from > next {
            out.push((next, from - 1));
        }
        next = next.max(to + 1);
    }
    if next <= 0xffff {
        out.push((next, 0xffff));
    }
    out
}

fn push_set(out: &mut String, set: &[(u32, u32)]) -> Result<(), String> {
    if set.is_empty() {
        return Err("a character class that matches nothing is not supported".to_owned());
    }
    out.push('[');
    for &(from, to) in set {
        for (low, high, shift) in [
            (0, 0xd7ff, 0),
            (0xd800, 0xdfff, SURROGATE_SHIFT),
            (0xe000, 0xffff, 0),
        ] {
            let (a, b) = (from.max(low) + shift, to.min(high) + shift);
            if a <= b {
                out.push_str(&format!("\\u{{{a:x}}}-\\u{{{b:x}}}"));
            }
        }
    }
    out.push(']');
    Ok(())
}

enum Escape {
    Set(Set),
    Unit(u32),
    Assertion(&'static str),
}

struct Units {
    all: Vec<u16>,
    at: usize,
}

impl Units {
    /// The unit `ahead` of the next one, as a `char` where it is ASCII.
    fn peek(&self, ahead: usize) -> Option<char> {
        let unit = *self.all.get(self.at + ahead)?;
        Some(char::from_u32(u32::from(unit)).unwrap_or('\u{fffd}'))
    }

    fn next(&mut self) -> Option<u32> {
        let unit = *self.all.get(self.at)?;
        self.at += 1;
        Some(u32::from(unit))
    }

    fn eat(&mut self, c: char) -> bool {
        let found = self.peek(0) == Some(c);
        self.at += usize::from(found);
        found
    }

    fn hex(&mut self, digits: usize) -> Option<u32> {
        let mut value = 0;
        for i in 0..digits {
            value = value * 16 + self.peek(i)?.to_digit(16)?;
        }
        self.at += digits;
        Some(value)
    }

    /// What follows a `\`.
    fn escape(&mut self, in_class: bool) -> Result<Escape, String> {
        let unit = self.next().ok_or("\\ at end of pattern")?;
        let c = char::from_u32(unit).unwrap_or('\u{fffd}');
        Ok(match c {
            'd' => Escape::Set(DIGIT.to_vec()),
            'D' => Escape::Set(complement(DIGIT)),
            'w' => Escape::Set(WORD.to_vec()),
            'W' => Escape::Set(complement(WORD)),
            's' => Escape::Set(SPACE.to_vec()),
            'S' => Escape::Set(complement(SPACE)),
            'b' if in_class => Escape::Unit(0x08),
            'b' => Escape::Assertion(r"\b"),
            'B' if !in_class => Escape::Assertion(r"\B"),
            'f' => Escape::Unit(0x0c),
            'n' => Escape::Unit(0x0a),
            'r' => Escape::Unit(0x0d),
            't' => Escape::Unit(0x09),
            'v' => Escape::Unit(0x0b),
            '0' if !self.peek(0).is_some_and(|c| c.is_ascii_digit()) => Escape::Unit(0),
            'x' => Escape::Unit(self.hex(2).unwrap_or(unit)),
            'u' => Escape::Unit(self.hex(4).unwrap_or(unit)),
            // Without the `u` flag JavaScript reads `\p{L}` as the text `p{L}`, which nobody means.
            '0'..='9' | 'c' | 'k' | 'p' | 'P' => return Err(format!("\\{c} is not supported")),
            _ => Escape::Unit(unit),
        })
    }

    /// The class after its `[`.
    fn class(&mut self) -> Result<Set, String> {
        let negated = self.eat('^');
        let mut set = Set::new();
        while !self.eat(']') {
            let from = self.class_atom()?;
            let is_range = self.peek(0) == Some('-') && !matches!(self.peek(1), None | Some(']'));
            if !is_range {
                set.extend(from);
                continue;
            }
            self.at += 1;
            let to = self.class_atom()?;
            match (&from[..], &to[..]) {
                (&[(a, a2)], &[(b, b2)]) if a == a2 && b == b2 => {
                    if a > b {
                        return Err("Range out of order in character class".to_owned());
                    }
                    set.push((a, b));
                }
                // `[\w-.]`: the dash stands for itself.
                _ => {
                    set.extend(from);
                    set.extend(to);
                    set.push((0x2d, 0x2d));
                }
            }
        }
        Ok(if negated { complement(&set) } else { set })
    }

    fn class_atom(&mut self) -> Result<Set, String> {
        let unit = self.next().ok_or("Unterminated character class")?;
        if unit != u32::from(b'\\') {
            return Ok(vec![(unit, unit)]);
        }
        Ok(match self.escape(true)? {
            Escape::Set(set) => set,
            Escape::Unit(unit) => vec![(unit, unit)],
            Escape::Assertion(_) => return Err("Invalid class escape".to_owned()),
        })
    }

    /// `{n}`, `{n,}` or `{n,m}` at the next unit, taken when it is one.
    fn braces(&mut self) -> Option<String> {
        let mut text = String::new();
        let mut commas = 0;
        for i in 0.. {
            let c = self.peek(i)?;
            let ok = match c {
                '{' => i == 0,
                '0'..='9' => i > 0,
                ',' => i > 1 && commas == 0,
                '}' => i > 1,
                _ => false,
            };
            if !ok {
                return None;
            }
            commas += usize::from(c == ',');
            text.push(c);
            if c == '}' {
                break;
            }
        }
        self.at += text.len();
        Some(text)
    }

    /// What follows a `(`: only plain, `(?:` and named groups.
    fn group(&mut self, names: &mut Vec<String>) -> Result<(), String> {
        if !self.eat('?') || self.eat(':') {
            return Ok(());
        }
        let mut name = String::new();
        if self.eat('<') {
            while let Some(c) = self.peek(0).filter(|&c| {
                c.is_ascii_alphabetic()
                    || matches!(c, '_' | '$')
                    || (c.is_ascii_digit() && !name.is_empty())
            }) {
                name.push(c);
                self.at += 1;
            }
        }
        if name.is_empty() || !self.eat('>') || names.contains(&name) {
            return Err("this kind of group is not supported".to_owned());
        }
        names.push(name);
        Ok(())
    }
}

fn translate(pattern: &str) -> Result<String, String> {
    let mut p = Units {
        all: pattern.encode_utf16().collect(),
        at: 0,
    };
    let mut out = String::new();
    let mut names = Vec::new();
    let mut depth = 0;
    // Whether a quantifier may follow.
    let mut atom = false;
    while let Some(c) = p.peek(0) {
        let quantifier = match c {
            '*' | '+' | '?' => {
                p.at += 1;
                Some(c.to_string())
            }
            '{' => p.braces(),
            _ => None,
        };
        if let Some(quantifier) = quantifier {
            if !atom {
                return Err("Nothing to repeat".to_owned());
            }
            out.push_str(&quantifier);
            if p.eat('?') {
                out.push('?');
            }
            atom = false;
            continue;
        }
        let unit = p.next().unwrap_or_default();
        atom = true;
        match c {
            '^' | '$' | '|' => {
                out.push(c);
                atom = false;
            }
            '(' => {
                p.group(&mut names)?;
                out.push_str("(?:");
                depth += 1;
                atom = false;
            }
            ')' => {
                if depth == 0 {
                    return Err("Unmatched ')'".to_owned());
                }
                depth -= 1;
                out.push(')');
            }
            '.' => push_set(&mut out, &complement(LINE_END))?,
            '[' => push_set(&mut out, &p.class()?)?,
            '\\' => match p.escape(false)? {
                Escape::Set(set) => push_set(&mut out, &set)?,
                Escape::Unit(unit) => push_set(&mut out, &[(unit, unit)])?,
                Escape::Assertion(text) => {
                    out.push_str(text);
                    atom = false;
                }
            },
            _ => push_set(&mut out, &[(unit, unit)])?,
        }
    }
    if depth > 0 {
        return Err("Unterminated group".to_owned());
    }
    Ok(out)
}
