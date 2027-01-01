//! A small shell tokenizer: a script as a flat list of simple commands, those of `$(..)`, backticks and `<(..)` included.
//!
//! Every construct is read by parsing, never by searching for its end, so a `)` in a quote or a heredoc closes nothing.

use std::cell::Cell;

/// Nesting (substitutions, and scripts in scripts) that is followed; deeper text is split at its parentheses only.
pub const MAX_DEPTH: usize = 32;

/// Stands for an expansion (`$X`, `$(..)`) in a word.
pub const UNKNOWN: char = '\0';

/// How many unterminated quotes and heredocs of one command are looked for again as plain text. Each costs a pass over
/// the text; after that quotes are ordinary characters.
pub type Budget = Cell<u32>;

pub fn budget() -> Budget {
    Cell::new(64)
}

#[derive(Debug, Default)]
pub struct Cmd {
    pub words: Vec<String>,
    /// The heredoc or here-string it reads.
    pub stdin: Option<String>,
}

/// JavaScript's `\s`, also what `trim()` strips.
pub fn is_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

/// The simple commands of a script, nested ones before the command that contains them.
pub fn parse(script: &str, depth: usize, budget: &Budget) -> Vec<Cmd> {
    let chars: Vec<char> = script.chars().collect();
    parse_chars(&chars, depth, budget)
}

fn parse_chars(text: &[char], depth: usize, budget: &Budget) -> Vec<Cmd> {
    let mut parser = Parser {
        text,
        pos: 0,
        end: text.len(),
        depth,
        budget,
        unterminated: Vec::new(),
        cmds: Vec::new(),
    };
    parser.level(false, true);
    parser.cmds
}

struct Parser<'a> {
    text: &'a [char],
    pos: usize,
    /// The end of the text, or of the heredoc body being read.
    end: usize,
    depth: usize,
    budget: &'a Budget,
    /// Positions of quotes known to have no end.
    unterminated: Vec<usize>,
    cmds: Vec<Cmd>,
}

#[derive(Default)]
struct Word {
    text: String,
    quoted: bool,
}

/// What the next word is.
#[derive(Default, Clone, Copy, PartialEq)]
enum Role {
    #[default]
    Argument,
    RedirectTarget,
    HereString,
}

struct Heredoc {
    delimiter: String,
    quoted: bool,
    /// `<<-`
    strip_tabs: bool,
    /// Index of the command that reads it, once that one has ended.
    cmd: Option<usize>,
}

/// One script or substitution: what has been read of the current simple command, and what is still open.
#[derive(Default)]
struct Level {
    /// Ends at a `)` of its own.
    closes: bool,
    words: Vec<String>,
    /// The command has a word other than `then`, `do`, ...: no reserved word can follow.
    named: bool,
    word: Option<Word>,
    role: Role,
    stdin: Option<String>,
    heredocs: Vec<Heredoc>,
    /// Open `(`.
    groups: usize,
    /// The number of open groups inside `((` / `$((`, where `<<` and `#` are operators.
    arithmetic: Option<usize>,
    /// Open `case`s, as the number of groups around each: their patterns end in a `)` that closes nothing.
    cases: Vec<usize>,
}

impl Level {
    fn push(&mut self, c: char) {
        self.word.get_or_insert_default().text.push(c);
    }

    fn push_quoted(&mut self, text: &str) {
        let word = self.word.get_or_insert_default();
        word.quoted = true;
        word.text.push_str(text);
    }

    fn end_word(&mut self) {
        let Some(Word { mut text, quoted }) = self.word.take() else {
            return;
        };
        match std::mem::take(&mut self.role) {
            Role::RedirectTarget => return,
            Role::HereString => {
                self.stdin = Some(text);
                return;
            }
            Role::Argument => {}
        }
        if !quoted {
            // PowerShell's `{git push}`; `{}` and `{a,b}` are words.
            let (open, close) = (text.matches('{').count(), text.matches('}').count());
            if open > close {
                text = text.rsplit('{').next().unwrap_or_default().to_owned();
            } else if close > open {
                text.truncate(text.trim_end_matches('}').len());
            }
            if text.is_empty() {
                return;
            }
            if !self.named && text == "case" {
                self.cases.push(self.groups);
            } else if !self.named && text == "esac" {
                self.cases.pop();
            }
        }
        self.named |= quoted
            || !["if", "then", "elif", "else", "while", "until", "do", "!"]
                .contains(&text.as_str());
        self.words.push(text);
    }

    fn end_cmd(&mut self, cmds: &mut Vec<Cmd>) {
        self.end_word();
        self.role = Role::Argument;
        for heredoc in self.heredocs.iter_mut().filter(|h| h.cmd.is_none()) {
            heredoc.cmd = Some(cmds.len());
        }
        self.named = false;
        let words = std::mem::take(&mut self.words);
        let stdin = self.stdin.take();
        if !words.is_empty() || !self.heredocs.is_empty() {
            cmds.push(Cmd { words, stdin });
        }
    }
}

impl Parser<'_> {
    fn at(&self, i: usize) -> char {
        if i < self.end { self.text[i] } else { '\0' }
    }

    fn looking_at(&self, what: &str) -> bool {
        what.chars()
            .enumerate()
            .all(|(i, c)| self.at(self.pos + i) == c)
    }

    /// Reads a construct that starts here. Without an end, nothing of it is kept and its first character is plain text.
    fn attempt<T>(&mut self, read: impl FnOnce(&mut Self) -> Option<T>) -> Option<T> {
        let (start, cmds) = (self.pos, self.cmds.len());
        if self.budget.get() == 0 || self.unterminated.contains(&start) {
            return None;
        }
        let result = read(self);
        if result.is_none() {
            self.budget.set(self.budget.get().saturating_sub(1));
            self.unterminated.push(start);
            self.pos = start;
            self.cmds.truncate(cmds);
        }
        result
    }

    /// Commands up to the end, or up to the `)` of a substitution. `false`: that `)` is missing, and a `case` may have
    /// taken it (only with `cases`).
    fn level(&mut self, closes: bool, cases: bool) -> bool {
        let mut has_case = false;
        let mut lv = Level {
            closes,
            arithmetic: (closes && self.at(self.pos) == '(').then_some(0),
            ..Level::default()
        };
        while self.pos < self.end {
            let c = self.text[self.pos];
            match c {
                '\n' => {
                    lv.end_cmd(&mut self.cmds);
                    self.pos += 1;
                    self.heredoc_bodies(&mut lv);
                }
                c if is_space(c) => {
                    lv.end_word();
                    self.pos += 1;
                }
                ';' | '|' => {
                    lv.end_cmd(&mut self.cmds);
                    self.pos += 1;
                }
                '&' => {
                    // `&>`: the redirection follows.
                    if self.at(self.pos + 1) == '>' {
                        lv.end_word();
                    } else {
                        lv.end_cmd(&mut self.cmds);
                    }
                    self.pos += 1;
                }
                // Only after what bash takes for a separator; `is_space` is wider.
                '#' if lv.word.is_none()
                    && lv.arithmetic.is_none()
                    && (self.pos == 0 || " \t\n;&|()<>".contains(self.text[self.pos - 1])) =>
                {
                    while self.pos < self.end && self.text[self.pos] != '\n' {
                        self.pos += 1;
                    }
                }
                '(' => {
                    let command_start = lv.word.is_none() && lv.words.is_empty();
                    lv.end_cmd(&mut self.cmds);
                    lv.groups += 1;
                    if command_start && lv.arithmetic.is_none() && self.at(self.pos + 1) == '(' {
                        lv.arithmetic = Some(lv.groups);
                    }
                    self.pos += 1;
                }
                ')' => {
                    lv.end_cmd(&mut self.cmds);
                    self.pos += 1;
                    if cases && lv.cases.last() == Some(&lv.groups) {
                        has_case = true;
                        continue;
                    }
                    if lv.groups == 0 && closes {
                        return true;
                    }
                    if lv.arithmetic == Some(lv.groups) {
                        lv.arithmetic = None;
                    }
                    lv.groups = lv.groups.saturating_sub(1);
                }
                '<' | '>' => self.redirection(&mut lv),
                '\\' => self.escape(&mut lv),
                '\'' => match self.attempt(Self::single_quoted) {
                    Some(text) => lv.push_quoted(&text),
                    None => self.plain_char(&mut lv),
                },
                '"' => match self.attempt(Self::double_quoted) {
                    Some(text) => lv.push_quoted(&text),
                    None => self.plain_char(&mut lv),
                },
                '@' if matches!(self.at(self.pos + 1), '\'' | '"') => {
                    match self.attempt(Self::here_string) {
                        Some(text) => lv.push_quoted(&text),
                        None => self.plain_char(&mut lv),
                    }
                }
                '$' if self.at(self.pos + 1) == '\'' => match self.attempt(Self::ansi_quoted) {
                    Some(text) => lv.push_quoted(&text),
                    None => self.plain_char(&mut lv),
                },
                // `$"..."`
                '$' if self.at(self.pos + 1) == '"' => self.pos += 1,
                '$' => {
                    if self.expansion(false) {
                        lv.push(UNKNOWN);
                    } else {
                        self.plain_char(&mut lv);
                    }
                }
                '`' => {
                    if self.attempt(|p| p.backticks(false)).is_some() {
                        lv.push(UNKNOWN);
                    } else {
                        lv.end_cmd(&mut self.cmds);
                        self.pos += 1;
                    }
                }
                _ => self.plain_char(&mut lv),
            }
        }
        lv.end_cmd(&mut self.cmds);
        !(closes && has_case)
    }

    fn plain_char(&mut self, lv: &mut Level) {
        lv.push(self.text[self.pos]);
        self.pos += 1;
    }

    /// The length of a backslash-newline here, or 0.
    fn continuation(&self) -> usize {
        if self.looking_at("\\\n") {
            2
        } else if self.looking_at("\\\r\n") {
            3
        } else {
            0
        }
    }

    fn escape(&mut self, lv: &mut Level) {
        let continuation = self.continuation();
        if continuation > 0 {
            self.pos += continuation;
            return;
        }
        let next = self.at(self.pos + 1);
        // Kept before a letter or digit: PowerShell's `C:\bin\git.exe`.
        if self.pos + 1 >= self.end || next.is_alphanumeric() {
            lv.push('\\');
        } else {
            lv.push(next);
            self.pos += 1;
        }
        self.pos += 1;
    }

    fn redirection(&mut self, lv: &mut Level) {
        if lv.arithmetic.is_some() {
            lv.end_word();
            self.pos += 1;
            return;
        }
        if self.at(self.pos + 1) == '(' {
            // `<(..)`; too deep, the main loop splits at the `(`.
            self.pos += 1;
            if self.depth < MAX_DEPTH {
                self.pos += 1;
                self.substitution();
                lv.push(UNKNOWN);
            }
            return;
        }
        // The `2` of `2>`.
        let fd = |w: &Word| !w.quoted && w.text.chars().all(|c| c.is_ascii_digit());
        if lv.role == Role::Argument && lv.word.as_ref().is_some_and(fd) {
            lv.word = None;
        }
        lv.end_word();
        if self.looking_at("<<<") {
            self.pos += 3;
            lv.role = Role::HereString;
            return;
        }
        lv.role = Role::RedirectTarget;
        if self.looking_at("<<") {
            self.pos += 2;
            let start = self.pos;
            match self.heredoc_start() {
                Some(heredoc) => {
                    lv.heredocs.push(heredoc);
                    lv.role = Role::Argument;
                }
                None => self.pos = start,
            }
            return;
        }
        let long = [">>", ">&", ">|", "<&", "<>"]
            .iter()
            .any(|op| self.looking_at(op));
        self.pos += if long { 2 } else { 1 };
    }

    /// The delimiter after `<<`.
    fn heredoc_start(&mut self) -> Option<Heredoc> {
        let strip_tabs = self.at(self.pos) == '-';
        self.pos += usize::from(strip_tabs);
        while matches!(self.at(self.pos), ' ' | '\t') {
            self.pos += 1;
        }
        let (mut delimiter, mut quoted) = (String::new(), false);
        while self.pos < self.end {
            let c = self.text[self.pos];
            self.pos += 1;
            match c {
                '\'' | '"' => {
                    quoted = true;
                    loop {
                        let q = self.at(self.pos);
                        if self.pos >= self.end || q == '\n' {
                            return None;
                        }
                        self.pos += 1;
                        if q == c {
                            break;
                        }
                        delimiter.push(q);
                    }
                }
                '\\' => {
                    quoted = true;
                    delimiter.push(self.at(self.pos));
                    self.pos += 1;
                }
                c if is_space(c) || ";&|<>()".contains(c) => {
                    self.pos -= 1;
                    break;
                }
                c => delimiter.push(c),
            }
        }
        (quoted || !delimiter.is_empty()).then_some(Heredoc {
            delimiter,
            quoted,
            strip_tabs,
            cmd: None,
        })
    }

    /// Reads the bodies of the heredocs of the line that just ended. One without an end is read as commands.
    fn heredoc_bodies(&mut self, lv: &mut Level) {
        for heredoc in std::mem::take(&mut lv.heredocs) {
            if self.budget.get() == 0 {
                return;
            }
            let Some((body_end, next)) = self.heredoc_end(&heredoc, lv.closes) else {
                continue;
            };
            let body = if heredoc.quoted {
                self.text[self.pos..body_end].iter().collect()
            } else {
                let end = std::mem::replace(&mut self.end, body_end);
                let body = self.expanded_text(None).unwrap_or_default();
                self.end = end;
                body
            };
            if let Some(cmd) = heredoc.cmd.and_then(|i| self.cmds.get_mut(i)) {
                cmd.stdin = Some(body);
            }
            self.pos = next;
        }
    }

    /// Where the body that starts here ends, and where the text after its terminator starts.
    fn heredoc_end(&self, heredoc: &Heredoc, in_substitution: bool) -> Option<(usize, usize)> {
        let delimiter: Vec<char> = heredoc.delimiter.chars().collect();
        // First the line bash wants, then one with blanks around the delimiter.
        for exact in [true, false] {
            let mut start = self.pos;
            while start < self.end {
                let line = &self.text[start..self.end];
                let len = line.iter().position(|c| *c == '\n').unwrap_or(line.len());
                let mut from = 0;
                while from < len
                    && (line[from] == '\t' && (heredoc.strip_tabs || !exact)
                        || line[from] == ' ' && !exact)
                {
                    from += 1;
                }
                if let Some(rest) = line[from..len].strip_prefix(delimiter.as_slice()) {
                    let blanks = rest.iter().take_while(|c| " \t\r".contains(**c)).count();
                    if rest.is_empty() || !exact && blanks == rest.len() {
                        return Some((start, (start + len + 1).min(self.end)));
                    }
                    // Bash also takes `EOF)` at the end of a substitution.
                    if in_substitution && rest.get(blanks) == Some(&')') {
                        return Some((start, start + from + delimiter.len()));
                    }
                }
                start += len + 1;
            }
            if exact {
                self.budget.set(self.budget.get().saturating_sub(1));
            }
        }
        None
    }

    fn single_quoted(&mut self) -> Option<String> {
        let start = self.pos + 1;
        let len = self.text[start..self.end].iter().position(|c| *c == '\'')?;
        self.pos = start + len + 1;
        Some(self.text[start..start + len].iter().collect())
    }

    fn double_quoted(&mut self) -> Option<String> {
        self.pos += 1;
        self.expanded_text(Some('"'))
    }

    /// `$'..'`
    // shortcut: no \x41, \101 or \u0041; add them when a real command uses one.
    fn ansi_quoted(&mut self) -> Option<String> {
        self.pos += 2;
        let mut out = String::new();
        while self.pos < self.end {
            let c = self.text[self.pos];
            self.pos += 1;
            match c {
                '\'' => return Some(out),
                '\\' => {
                    out.push(match self.at(self.pos) {
                        'n' => '\n',
                        't' => '\t',
                        'r' => '\r',
                        c => c,
                    });
                    self.pos += 1;
                }
                c => out.push(c),
            }
        }
        None
    }

    /// PowerShell's `@'..'@` and `@"..."@`: the text between the line of the opening and a line that starts with the end.
    fn here_string(&mut self) -> Option<String> {
        let quote = self.at(self.pos + 1);
        let mut start = self.pos + 2;
        while self.at(start) != '\n' {
            if start >= self.end || !is_space(self.text[start]) {
                return None;
            }
            start += 1;
        }
        let end = ['\n', quote, '@'];
        let len = self.text[start..self.end]
            .windows(3)
            .position(|w| w == end)?;
        if quote == '"' {
            if self.depth >= MAX_DEPTH {
                return None;
            }
            // Only `$(..)` runs in it; a backtick is PowerShell's escape.
            let end = std::mem::replace(&mut self.end, start + len);
            self.pos = start;
            while self.pos < self.end {
                match self.text[self.pos] {
                    '`' => self.pos += 2,
                    '$' if self.at(self.pos + 1) == '(' => {
                        self.expansion(true);
                    }
                    _ => self.pos += 1,
                }
            }
            self.end = end;
        }
        self.pos = start + len + 3;
        Some(self.text[start..start + len].iter().collect())
    }

    /// The text of a double-quoted string, or (`close` = `None`) of a heredoc body up to its end.
    fn expanded_text(&mut self, close: Option<char>) -> Option<String> {
        let mut out = String::new();
        while self.pos < self.end {
            let c = self.text[self.pos];
            if Some(c) == close {
                self.pos += 1;
                return Some(out);
            }
            let next = self.at(self.pos + 1);
            match c {
                '\\' if self.continuation() > 0 => self.pos += self.continuation(),
                '\\' if matches!(next, '$' | '`' | '\\') || Some(next) == close => {
                    out.push(next);
                    self.pos += 2;
                }
                // Too deep: the quote counts as unterminated, its text as commands.
                '$' if next == '(' && self.depth >= MAX_DEPTH && close.is_some() => return None,
                '$' if self.expansion(close.is_some()) => out.push(UNKNOWN),
                '`' if self.attempt(|p| p.backticks(close.is_some())).is_some() => {
                    out.push(UNKNOWN);
                }
                c => {
                    out.push(c);
                    self.pos += 1;
                }
            }
        }
        close.is_none().then_some(out)
    }

    /// Reads `$(..)`, `${..}` or `$name`; `false`: a plain `$`, nothing read.
    fn expansion(&mut self, in_quotes: bool) -> bool {
        match self.at(self.pos + 1) {
            '(' if self.depth < MAX_DEPTH => {
                self.pos += 2;
                self.substitution();
                true
            }
            '{' if self.depth < MAX_DEPTH => {
                self.depth += 1;
                let read = self.attempt(|p| p.parameter(in_quotes));
                self.depth -= 1;
                read.is_some()
            }
            c if c.is_alphanumeric() || c == '_' => {
                self.pos += 1;
                while self.at(self.pos).is_alphanumeric() || self.at(self.pos) == '_' {
                    self.pos += 1;
                }
                true
            }
            '@' | '*' | '#' | '?' | '$' | '!' | '-' => {
                self.pos += 2;
                true
            }
            _ => false,
        }
    }

    /// The commands up to the `)`; the position is after the `(`.
    fn substitution(&mut self) {
        self.depth += 1;
        let start = self.pos;
        if !self.level(true, true) && self.budget.get() > 0 {
            // Again, with every `)` closing something; what was found stays.
            self.budget.set(self.budget.get() - 1);
            self.pos = start;
            self.level(true, false);
        }
        self.depth -= 1;
    }

    /// `${X:-..}`: only the substitutions in it matter.
    fn parameter(&mut self, in_quotes: bool) -> Option<()> {
        self.pos += 2;
        while self.pos < self.end {
            let read = match self.text[self.pos] {
                '}' => {
                    self.pos += 1;
                    return Some(());
                }
                '\\' => {
                    self.pos += 1;
                    false
                }
                '\'' if !in_quotes => self.attempt(Self::single_quoted).is_some(),
                '"' => self.attempt(Self::double_quoted).is_some(),
                '$' => self.expansion(in_quotes),
                '`' => self.attempt(|p| p.backticks(in_quotes)).is_some(),
                _ => false,
            };
            if !read {
                self.pos += 1;
            }
        }
        None
    }

    fn backticks(&mut self, in_quotes: bool) -> Option<()> {
        if self.depth >= MAX_DEPTH {
            return None;
        }
        self.pos += 1;
        let mut script = Vec::new();
        while self.pos < self.end {
            let c = self.text[self.pos];
            self.pos += 1;
            match c {
                '`' => {
                    let cmds = parse_chars(&script, self.depth + 1, self.budget);
                    self.cmds.extend(cmds);
                    return Some(());
                }
                '\\' => {
                    let next = self.at(self.pos);
                    if matches!(next, '`' | '\\' | '$') || in_quotes && next == '"' {
                        script.push(next);
                        self.pos += 1;
                    } else {
                        script.push(c);
                    }
                }
                c => script.push(c),
            }
        }
        None
    }
}
