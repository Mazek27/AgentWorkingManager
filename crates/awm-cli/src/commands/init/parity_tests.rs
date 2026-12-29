//! Replays `golden/init.json`, recorded from the real Node CLI by `golden/record-init.mjs`: every scenario starts from
//! the same tree in a temp directory (never this repository, `~/.claude` or the board), runs the same `awm init`
//! steps and must leave the same exit code, stdout, stderr and files (bytes) as Node did.

use super::{Args, execute};
use crate::client::CliContext;
use awm_core::services::protocol::CLAUDE_MD_BLOCK;
use clap::Parser;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

#[derive(Parser)]
struct Wrapper {
    #[command(flatten)]
    args: Args,
}

fn plugin_dir() -> PathBuf {
    super::settings::resolve_path(Path::new(env!("CARGO_MANIFEST_DIR")), "../../plugin")
}

/// Same replacements as `normalise` of the recorder.
fn normalise(text: &str, t: &Path) -> String {
    text.replace(&t.display().to_string(), "{T}")
        .replace(&plugin_dir().display().to_string(), "<PLUGIN>")
        .replace(CLAUDE_MD_BLOCK, "<BLOCK>")
}

fn subst(s: &str, t: &Path) -> String {
    s.replace("{T}", &t.display().to_string())
        .replace("{PLUGIN}", &plugin_dir().display().to_string())
}

fn snapshot(t: &Path) -> BTreeMap<String, Option<(String, Option<bool>)>> {
    let mut out = BTreeMap::new();
    fn walk(dir: &Path, t: &Path, out: &mut BTreeMap<String, Option<(String, Option<bool>)>>) {
        let mut names: Vec<_> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect();
        names.sort();
        for abs in names {
            let rel = abs
                .strip_prefix(t)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/");
            if rel == ".git" || rel == ".git/hooks" {
                walk(&abs, t, out);
                continue;
            }
            if rel.starts_with(".git/") {
                if rel == ".git/hooks/post-commit" {
                    use std::os::unix::fs::PermissionsExt;
                    let exec = std::fs::metadata(&abs).unwrap().permissions().mode() & 0o111 != 0;
                    out.insert(
                        rel,
                        Some((
                            normalise(&std::fs::read_to_string(&abs).unwrap(), t),
                            Some(exec),
                        )),
                    );
                }
                continue;
            }
            if abs.is_dir() {
                out.insert(format!("{rel}/"), None);
                walk(&abs, t, out);
            } else {
                out.insert(
                    rel,
                    Some((normalise(&std::fs::read_to_string(&abs).unwrap(), t), None)),
                );
            }
        }
    }
    walk(t, t, &mut out);
    out
}

fn expected_snapshot(files: &Value) -> BTreeMap<String, Option<(String, Option<bool>)>> {
    files
        .as_object()
        .unwrap()
        .iter()
        .map(|(k, v)| {
            let entry = v.as_object().map(|o| {
                (
                    o["text"].as_str().unwrap().to_string(),
                    o.get("exec").and_then(Value::as_bool),
                )
            });
            (k.clone(), entry)
        })
        .collect()
}

#[test]
fn init_matches_the_recorded_node_cli() {
    let golden: Value = serde_json::from_str(include_str!("../../../golden/init.json")).unwrap();
    let mut updated = golden.clone();
    let scenarios = golden.as_array().unwrap();
    assert!(scenarios.len() > 30, "golden/init.json looks truncated");
    let base = std::env::temp_dir().join(format!("awm-init-parity-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let mut failures: Vec<String> = Vec::new();
    for (i, sc) in scenarios.iter().enumerate() {
        let name = sc["name"].as_str().unwrap();
        let root = base.join(i.to_string());
        let t = root.join("proj");
        std::fs::create_dir_all(&t).unwrap();
        if sc["git"].as_bool().unwrap() {
            let ok = std::process::Command::new("git")
                .args(["init", "-q"])
                .current_dir(&t)
                .status()
                .is_ok_and(|s| s.success());
            assert!(ok, "git init failed");
        }
        for (rel, content) in sc["files"].as_object().unwrap() {
            let file = t.join(rel);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, content.as_str().unwrap()).unwrap();
        }
        for (n, step) in sc["steps"].as_array().unwrap().iter().enumerate() {
            let label = format!("{name} / step {n}");
            let argv: Vec<String> = step["args"]
                .as_array()
                .unwrap()
                .iter()
                .map(|a| subst(a.as_str().unwrap(), &t))
                .collect();
            let out = Arc::new(Mutex::new(String::new()));
            let err = Arc::new(Mutex::new(String::new()));
            let mut ctx = CliContext::from_process();
            ctx.cwd = t.clone();
            ctx.home_dir = Some(root.join("home"));
            ctx.env = step["env"]
                .as_object()
                .unwrap()
                .iter()
                .map(|(k, v)| (k.clone(), subst(v.as_str().unwrap(), &t)))
                .collect();
            // In a linked worktree the test binary is built into the main checkout's target/ (scripts/cargo.mjs), so
            // the walk up from the binary would find that checkout's plugin/, not this one's (AWM-833).
            let exe = std::env::current_exe().unwrap();
            if !exe.starts_with(plugin_dir().parent().unwrap()) {
                ctx.env
                    .entry("AWM_PLUGIN_DIR".into())
                    .or_insert_with(|| plugin_dir().display().to_string());
            }
            let (o, e) = (out.clone(), err.clone());
            ctx.stdout = Arc::new(move |s| o.lock().unwrap().push_str(s));
            ctx.stderr = Arc::new(move |s| e.lock().unwrap().push_str(s));
            let code = match Wrapper::try_parse_from(argv.iter()) {
                Err(e) => {
                    failures.push(format!("{label}: clap rejected {argv:?}: {e}"));
                    continue;
                }
                Ok(w) => match execute(&ctx, &w.args, "<CLI>") {
                    Ok(code) => i64::from(code),
                    Err(e) => {
                        ctx.err(&format!("{}\n", e.message));
                        i64::from(e.exit_code)
                    }
                },
            };
            let stdout = normalise(&out.lock().unwrap(), &t);
            let stderr = normalise(&err.lock().unwrap(), &t);
            if code != step["exit"].as_i64().unwrap() {
                failures.push(format!("{label}: exit {code}, Node {}", step["exit"]));
            }
            if stdout != step["stdout"].as_str().unwrap() {
                failures.push(format!(
                    "{label}: stdout\n--- rust\n{stdout}\n--- node\n{}",
                    step["stdout"].as_str().unwrap()
                ));
            }
            if stderr != step["stderr"].as_str().unwrap() {
                failures.push(format!(
                    "{label}: stderr\n--- rust\n{stderr}\n--- node\n{}",
                    step["stderr"].as_str().unwrap()
                ));
            }
            let (got, want) = (snapshot(&t), expected_snapshot(&step["files"]));
            let files: serde_json::Map<String, Value> = got
                .iter()
                .map(|(k, v)| {
                    let entry = v.as_ref().map_or(Value::Null, |(text, exec)| {
                        let mut o =
                            serde_json::Map::from_iter([("text".into(), text.clone().into())]);
                        if let Some(x) = exec {
                            o.insert("exec".into(), (*x).into());
                        }
                        Value::Object(o)
                    });
                    (k.clone(), entry)
                })
                .collect();
            let new = &mut updated[i]["steps"][n];
            new["exit"] = code.into();
            new["stdout"] = stdout.clone().into();
            new["stderr"] = stderr.clone().into();
            new["files"] = Value::Object(files);
            if got != want {
                let keys: std::collections::BTreeSet<_> = got.keys().chain(want.keys()).collect();
                for k in keys {
                    if got.get(k) != want.get(k) {
                        failures.push(format!(
                            "{label}: file {k}\n--- rust\n{:?}\n--- node\n{:?}",
                            got.get(k),
                            want.get(k)
                        ));
                    }
                }
            }
        }
    }
    let _ = std::fs::remove_dir_all(&base);
    // A deliberate change of the hooks template or the output: rerun with AWM_UPDATE_FIXTURES=1, then `pnpm format`,
    // and review the diff.
    if std::env::var_os("AWM_UPDATE_FIXTURES").is_some() {
        let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("golden/init.json");
        std::fs::write(file, serde_json::to_string_pretty(&updated).unwrap() + "\n").unwrap();
        return;
    }
    assert!(
        failures.is_empty(),
        "{} differences:\n{}",
        failures.len(),
        failures.join("\n\n")
    );
}

/// A settings file written by an older `awm init` (Node hooks and statusline): a rerun replaces every entry.
#[test]
fn rerun_replaces_the_old_node_entries() {
    let t = std::env::temp_dir().join(format!("awm-init-migrate-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&t);
    std::fs::create_dir_all(t.join(".claude")).unwrap();
    let node = |script: &str| {
        serde_json::json!({"hooks": [{"type": "command",
            "command": format!("node \"/old/plugin/hooks/scripts/{script}.mjs\" --awm-source=init")}]})
    };
    let foreign = serde_json::json!({"hooks": [{"type": "command", "command": "echo hi"}]});
    let settings = serde_json::json!({
        "hooks": {
            "SessionStart": [node("session-start")],
            "Stop": [node("capture-state"), foreign, node("stop-reminder")],
        },
        "statusLine": {"type": "command", "padding": 0,
            "command": "node \"/old/plugin/statusline/awm-status.mjs\" --awm-source=init"},
    });
    let file = t.join(".claude/settings.local.json");
    std::fs::write(&file, settings.to_string()).unwrap();

    let mut ctx = CliContext::from_process();
    ctx.cwd = t.clone();
    ctx.env = [("AWM_PLUGIN_DIR".into(), plugin_dir().display().to_string())].into();
    ctx.stdout = Arc::new(|_| {});
    ctx.stderr = Arc::new(|_| {});
    let args = Wrapper::try_parse_from(["init", "."]).unwrap().args;

    execute(&ctx, &args, "<CLI>").unwrap();
    let once = std::fs::read_to_string(&file).unwrap();
    let new: Value = serde_json::from_str(&once).unwrap();
    assert!(!once.contains("node "), "{once}");
    let commands = |event: &str| -> Vec<String> {
        new["hooks"][event]
            .as_array()
            .unwrap()
            .iter()
            .map(|g| g["hooks"][0]["command"].as_str().unwrap().to_string())
            .collect()
    };
    for (event, names) in [
        ("SessionStart", vec!["session-start"]),
        ("Stop", vec!["echo hi", "stop-reminder"]),
    ] {
        let got = commands(event);
        assert_eq!(got.len(), names.len(), "{event}: {got:?}");
        for (command, name) in got.iter().zip(names) {
            assert!(command.contains(name), "{event}: {command}");
        }
    }
    assert_eq!(once.matches("capture-state --awm-source=init").count(), 2);
    assert!(once.contains("awm-status --awm-source=init"), "{once}");

    execute(&ctx, &args, "<CLI>").unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), once);
    let _ = std::fs::remove_dir_all(&t);
}
