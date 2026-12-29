//! Does a branch's merge have to go through the merge-deploy lease (`plugin/scripts/lib/need.mjs`)? Only when it takes
//! a reserved number, by `numberedPaths` and `numberedLinePatterns` of `.claude/awm.json`, judged on the commits since
//! the merge base. Whatever it cannot judge is an error, never "not needed".

use serde_json::{Map, Value, json};

use crate::gates::{git, matches_any};
use crate::git::repo_root;
use crate::js;
use crate::js_regex::JsRegex;
use crate::settings::read_repo_settings;

#[derive(Debug)]
pub struct Need {
    pub needed: bool,
    /// The numbered files and `file: line` hits.
    pub reasons: Vec<String>,
    pub base: Option<String>,
}

impl Need {
    pub fn to_json(&self) -> Value {
        json!({ "needed": self.needed, "reasons": self.reasons, "base": self.base })
    }
}

struct Config {
    globs: Vec<Value>,
    /// The glob of the files and the pattern of their changed lines.
    patterns: Vec<(Value, JsRegex)>,
}

fn is_text(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !js::trim(s).is_empty())
}

/// `None` without `numberedPaths`; an error on a value it cannot judge by.
fn numbered_config(settings: &Map<String, Value>) -> Result<Option<Config>, String> {
    let Some(globs) = settings.get("numberedPaths") else {
        return Ok(None);
    };
    let globs = globs
        .as_array()
        .filter(|g| !g.is_empty() && g.iter().all(is_text))
        .ok_or("numberedPaths in .claude/awm.json must be a non-empty array of globs")?;
    let none = Value::Array(Vec::new());
    let lines = settings.get("numberedLinePatterns").unwrap_or(&none);
    let lines = lines
        .as_array()
        .filter(|l| {
            l.iter()
                .all(|l| is_text(&l["file"]) && is_text(&l["pattern"]))
        })
        .ok_or("numberedLinePatterns in .claude/awm.json must be an array of {file, pattern}")?;
    let patterns = lines
        .iter()
        .map(|l| {
            let re = JsRegex::new(l["pattern"].as_str().unwrap_or_default())?;
            Ok((l["file"].clone(), re))
        })
        .collect::<Result<_, String>>()?;
    Ok(Some(Config {
        globs: globs.clone(),
        patterns,
    }))
}

/// The `+` / `-` lines of one file's diff, without the headers before the first hunk.
fn changed_lines(top: &str, base: &str, path: &str) -> Result<Vec<String>, String> {
    let path = format!(":(literal){path}");
    let args = [
        "diff",
        "-U0",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        base,
        "HEAD",
        "--",
        &path,
    ];
    let out = git(&args, top).map_err(|e| e.0)?;
    Ok(out
        .split('\n')
        .skip_while(|l| !l.starts_with("@@"))
        .filter(|l| l.starts_with(['+', '-']))
        .map(str::to_owned)
        .collect())
}

fn commit_of(top: &str, name: &str) -> Option<String> {
    let name = format!("{name}^{{commit}}");
    let args = [
        "rev-parse",
        "--verify",
        "--quiet",
        "--end-of-options",
        &name,
    ];
    let out = git(&args, top).ok()?;
    Some(js::trim(&out).to_owned()).filter(|sha| !sha.is_empty())
}

/// Judges HEAD since its merge base with `base` (default origin/HEAD, else origin/main).
pub fn lease_need(cwd: &str, base: Option<&str>) -> Result<Need, String> {
    let top = repo_root(cwd).ok_or("not a git repository")?;
    let Some(config) = numbered_config(&read_repo_settings(&top))? else {
        return Ok(Need {
            needed: true,
            reasons: vec!["no numberedPaths in .claude/awm.json".to_owned()],
            base: None,
        });
    };
    let base = base.or_else(|| {
        ["origin/HEAD", "origin/main"]
            .into_iter()
            .find(|r| commit_of(&top, r).is_some())
    });
    let sha = base.and_then(|b| commit_of(&top, b)).ok_or_else(|| {
        format!(
            "no such base ref: {}",
            base.unwrap_or("origin/HEAD, origin/main")
        )
    })?;
    let from = git(&["merge-base", &sha, "HEAD"], &top).map_err(|e| e.0)?;
    let from = js::trim(&from);
    let args = ["diff", "--name-only", "-z", "--no-renames", from, "HEAD"];
    let files = git(&args, &top).map_err(|e| e.0)?;
    let mut reasons = Vec::new();
    for path in files.split('\0').filter(|p| !p.is_empty()) {
        if matches_any(path, &config.globs)? {
            reasons.push(path.to_owned());
            continue;
        }
        let mut patterns = Vec::new();
        for (file, re) in &config.patterns {
            if matches_any(path, std::slice::from_ref(file))? {
                patterns.push(re);
            }
        }
        if patterns.is_empty() {
            continue;
        }
        let hit = changed_lines(&top, from, path)?
            .into_iter()
            .find(|l| patterns.iter().any(|re| re.is_match(&l[1..])));
        if let Some(hit) = hit {
            reasons.push(format!("{path}: {}", js::slice(js::trim(&hit), 160)));
        }
    }
    Ok(Need {
        needed: !reasons.is_empty(),
        reasons,
        base: base.map(str::to_owned),
    })
}
