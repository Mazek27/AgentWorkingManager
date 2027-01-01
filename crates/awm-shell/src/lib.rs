//! Which git / gh steps a shell command runs: commits, pushes, `gh pr create` and `gh pr merge`.
//!
//! Not a sandbox: a command hidden in a script file, a variable or an alias is not seen. Text that does not parse (an
//! unterminated quote or heredoc) is read as commands, so a doubt ends in a detection.

mod parse;
#[cfg(test)]
mod tests;

pub use parse::is_space;
use parse::{MAX_DEPTH, UNKNOWN};

/// Git options whose value is the next word.
const GIT_VALUE_FLAGS: [&str; 8] = [
    "-C",
    "-c",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--super-prefix",
    "--config-env",
    "--attr-source",
];

/// `gh pr merge` options that take a value.
const GH_MERGE_VALUE_FLAGS: [&str; 11] = [
    "-b",
    "--body",
    "-F",
    "--body-file",
    "-t",
    "--subject",
    "-A",
    "--author-email",
    "--match-head-commit",
    "-R",
    "--repo",
];

const SHELLS: [&str; 5] = ["sh", "bash", "zsh", "dash", "ksh"];
const POWERSHELLS: [&str; 2] = ["pwsh", "powershell"];

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MergeTarget {
    /// The PR argument (number, URL or branch); `''` = none, or not known (`"$PR"`).
    pub arg: String,
    /// The `-R` / `--repo` value; `''` = none or not known.
    pub repo: String,
    /// Only (un)schedules an auto-merge.
    pub auto: bool,
}

enum Step {
    Commit,
    Push,
    PrCreate,
    PrMerge(MergeTarget),
}

/// `'push'`, `'pr-create'`, `'pr-merge'` (the strictest of a chain) or `''`.
pub fn gate_command(command: &str) -> &'static str {
    let steps = steps(command);
    if steps.iter().any(|s| matches!(s, Step::PrMerge(_))) {
        "pr-merge"
    } else if steps.iter().any(|s| matches!(s, Step::PrCreate)) {
        "pr-create"
    } else if steps.iter().any(|s| matches!(s, Step::Push)) {
        "push"
    } else {
        ""
    }
}

pub fn is_git_commit(command: &str) -> bool {
    steps(command).iter().any(|s| matches!(s, Step::Commit))
}

pub fn is_gh_pr_create(command: &str) -> bool {
    steps(command).iter().any(|s| matches!(s, Step::PrCreate))
}

pub fn is_gh_pr_merge(command: &str) -> bool {
    !gh_pr_merge_targets(command).is_empty()
}

/// The arguments of every `gh pr merge` of a shell command, in order.
pub fn gh_pr_merge_targets(command: &str) -> Vec<MergeTarget> {
    let merge = |s| match s {
        Step::PrMerge(target) => Some(target),
        _ => None,
    };
    steps(command).into_iter().filter_map(merge).collect()
}

fn steps(command: &str) -> Vec<Step> {
    let mut out = Vec::new();
    script_steps(command, 0, &parse::budget(), &mut out);
    out
}

fn script_steps(script: &str, depth: usize, budget: &parse::Budget, out: &mut Vec<Step>) {
    for cmd in parse::parse(script, depth, budget) {
        let (own, nested) = if depth < MAX_DEPTH {
            nested_script(&cmd)
        } else {
            (cmd.words.len(), None)
        };
        command_steps(&cmd.words[..own], out);
        if let Some(nested) = nested {
            script_steps(&nested, depth + 1, budget, out);
        }
    }
}

/// The word without what its quoting or an expansion left in it: `pu\sh`, `push$X`.
fn plain(word: &str) -> String {
    word.replace(['\\', UNKNOWN], "")
}

/// Whether a word names one of the tools: `git`, `/usr/bin/git`, `C:\bin\git.exe`.
fn names(word: &str, tools: &[&str]) -> bool {
    let base = word.rsplit(['/', '\\']).next().unwrap_or_default();
    tools.contains(&base.strip_suffix(".exe").unwrap_or(base))
        || tools.contains(&plain(word).as_str())
}

/// The script a command hands to a shell, and how many of its words are its own (the rest is in the script).
fn nested_script(cmd: &parse::Cmd) -> (usize, Option<String>) {
    let words = &cmd.words;
    for (i, word) in words.iter().enumerate() {
        let args = &words[i + 1..];
        if names(word, &["eval"]) {
            return (i, Some(args.join(" ")));
        }
        if names(word, &POWERSHELLS) {
            let is = |w: &str, option: &str, min: usize| {
                w.len() >= min && option.starts_with(&w.to_ascii_lowercase())
            };
            let at = args
                .iter()
                .position(|w| is(w, "-command", 2) || is(w, "-file", 2) || w.ends_with(".ps1"));
            match at {
                Some(at) if is(&args[at], "-command", 2) && args[at + 1..] != ["-"] => {
                    return (i + 1 + at, Some(args[at + 1..].join(" ")));
                }
                Some(at) if !is(&args[at], "-command", 2) => {}
                _ => return (words.len(), cmd.stdin.clone()),
            }
        }
        if names(word, &SHELLS) {
            let (mut command, mut stdin, mut at) = (false, false, 0);
            while let Some(arg) = args.get(at).filter(|a| a.starts_with(['-', '+'])) {
                at += 1;
                if arg == "-" || arg == "--" {
                    break;
                }
                if arg.starts_with("--") {
                    at += usize::from(arg == "--rcfile" || arg == "--init-file");
                    continue;
                }
                command |= arg.starts_with('-') && arg.contains('c');
                stdin |= arg.contains('s');
                // `-o pipefail`, `-O extglob`
                at += arg.matches(['o', 'O']).count();
            }
            if command {
                return (words.len(), args.get(at).cloned());
            }
            if stdin || at >= args.len() {
                return (words.len(), cmd.stdin.clone());
            }
            // A script file: an option after it is the script's own.
        }
    }
    (words.len(), None)
}

/// `git` and `gh` count at any word, so wrappers (`timeout 60`, `xargs`, `env A=1`) need no list.
fn command_steps(words: &[String], out: &mut Vec<Step>) {
    let mut i = 0;
    while let Some(word) = words.get(i) {
        i += 1;
        if names(word, &["git"]) {
            while let Some(option) = words.get(i).filter(|w| w.starts_with('-')) {
                i += if GIT_VALUE_FLAGS.contains(&option.as_str()) {
                    2
                } else {
                    1
                };
            }
            match words.get(i).map(|w| plain(w)).as_deref() {
                Some("commit") => out.push(Step::Commit),
                Some("push") => out.push(Step::Push),
                _ => {}
            }
        } else if names(word, &["gh"]) {
            i = gh_step(words, i, out);
        }
    }
}

/// Reads the words after `gh`; returns the index of the first one that is not part of a `pr create` / `pr merge`.
fn gh_step(words: &[String], mut i: usize, out: &mut Vec<Step>) -> usize {
    let known = |v: &str| {
        if v.contains(UNKNOWN) {
            String::new()
        } else {
            plain(v)
        }
    };
    let mut target = MergeTarget::default();
    let mut positional = 0;
    while let Some(word) = words.get(i) {
        if !word.starts_with('-') {
            match (positional, plain(word).as_str()) {
                (0, "pr") | (1, "merge") => {}
                (1, "create" | "new") => {
                    out.push(Step::PrCreate);
                    return i + 1;
                }
                (0 | 1, _) => return i,
                (2, _) => target.arg = known(word),
                _ => {}
            }
            positional += 1;
            i += 1;
            continue;
        }
        i += 1;
        let (name, mut value) = if word.starts_with("--") {
            match word.split_once('=') {
                Some((name, value)) => (name.to_owned(), Some(value)),
                None => (word.clone(), None),
            }
        } else {
            short_option(word)
        };
        if value.is_none() && GH_MERGE_VALUE_FLAGS.contains(&name.as_str()) {
            value = words.get(i).map(String::as_str);
            i += 1;
        }
        match name.as_str() {
            "-R" | "--repo" => target.repo = known(value.unwrap_or_default()),
            "--auto" | "--disable-auto" => target.auto = true,
            _ => {}
        }
    }
    if positional >= 2 {
        out.push(Step::PrMerge(target));
    }
    i
}

/// The option with a value in a group of short ones, and the value when it is attached: `-dR`, `-Ra/b`, `-R=a/b`.
fn short_option(word: &str) -> (String, Option<&str>) {
    for (at, c) in word.char_indices().skip(1) {
        let name = format!("-{c}");
        if GH_MERGE_VALUE_FLAGS.contains(&name.as_str()) {
            let rest = &word[at + c.len_utf8()..];
            let value = rest.strip_prefix('=').unwrap_or(rest);
            return (name, (!rest.is_empty()).then_some(value));
        }
    }
    (word.to_owned(), None)
}
