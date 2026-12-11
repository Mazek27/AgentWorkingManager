//! `awm status` (AWM-763, `cli/status-cmd.ts`) and the pure `statusLine` settings helpers of `cli/statusline.ts`
//! (`awm init --statusline`; the init command uses them from [`statusline`]).

use crate::client::{Api, CliContext, CommonOptions, STATUS_TIMEOUT};
use crate::format::project_status_line;
use crate::resolve::resolve_project;
use std::process::ExitCode;

#[derive(clap::Args, Debug)]
#[command(
    about = "One-line task summary of the current project for a shell prompt; prints nothing when the server is down"
)]
pub struct Args {
    /// AWM server URL (env AWM_URL, default http://localhost:$AWM_PORT or 4000)
    #[arg(long, value_name = "url", allow_hyphen_values = true)]
    pub url: Option<String>,
    /// project (env AWM_PROJECT; default: by rootPath of the current directory, then its folder name)
    #[arg(long, value_name = "name|id", allow_hyphen_values = true)]
    pub project: Option<String>,
    /// API token of a server that requires one (env AWM_TOKEN, else ~/.awm/token)
    #[arg(long, value_name = "token", allow_hyphen_values = true)]
    pub token: Option<String>,
    /// print {project, todo, in_progress, in_review (review gate only), blocked, done}
    #[arg(long)]
    pub json: bool,
    /// print why nothing was printed (stderr) and exit non-zero
    #[arg(long)]
    pub verbose: bool,
}

/// One request (800 ms timeout). Any failure prints nothing and exits 0, unless `--verbose`.
pub async fn run(args: Args, ctx: &CliContext) -> ExitCode {
    // No agent: `agent: Some("")` blanks AWM_AGENT_ID like Node's `agent: ''`.
    let opts = CommonOptions {
        url: args.url.clone(),
        project: args.project.clone(),
        token: args.token.clone(),
        agent: Some(String::new()),
    };
    let api = Api::new(ctx, &opts, STATUS_TIMEOUT);
    match resolve_project(ctx, &api, args.project.as_deref()).await {
        Ok(p) => {
            let c = &p.task_counts;
            ctx.out(&if args.json {
                // `in_review` only for projects with the review gate (or tasks still in review).
                let review = if p.project.review_required || c.in_review > 0 {
                    format!(",\"in_review\":{}", c.in_review)
                } else {
                    String::new()
                };
                format!(
                    "{{\"project\":{},\"todo\":{},\"in_progress\":{}{review},\"blocked\":{},\"done\":{}}}\n",
                    serde_json::Value::String(p.project.name.clone()),
                    c.todo,
                    c.in_progress,
                    c.blocked,
                    c.done
                )
            } else {
                format!("{}\n", project_status_line(&p))
            });
            ExitCode::SUCCESS
        }
        Err(e) if args.verbose => {
            ctx.err(&format!("{}\n", e.message));
            ExitCode::from(e.exit_code)
        }
        Err(_) => ExitCode::SUCCESS,
    }
}

/// `awm init --statusline`: a project-local `statusLine` entry in `.claude/settings.local.json` that runs the plugin's
/// `statusline/awm-status.mjs`. Settings are plain JSON objects; every transform is pure.
#[allow(dead_code)] // used by the init command (`awm init --statusline`)
pub mod statusline {
    use serde_json::{Value, json};
    use std::path::Path;

    pub const STATUSLINE_SCRIPT: &str = "statusline/awm-status.mjs";
    /// Marker appended to every command `awm init` writes (`AWM_HOOK_MARKER`).
    pub const AWM_HOOK_MARKER: &str = "--awm-source=init";

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum Kind {
        None,
        Awm,
        Custom,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum Action {
        Created,
        Updated,
        Unchanged,
        Custom,
    }

    fn posix(p: &str) -> String {
        p.replace('\\', "/")
    }

    /// Value of `--statusline [mode]`: a bare flag (`None`) or `on` installs (`true`), `none` removes (`false`).
    pub fn parse_mode(value: Option<&str>) -> Result<bool, String> {
        let Some(v) = value else { return Ok(true) };
        match v.trim().to_lowercase().as_str() {
            "on" => Ok(true),
            "none" => Ok(false),
            _ => Err(format!(
                "Unknown --statusline value \"{v}\": use none to remove the AWM statusline, or no value to install it. Put the target directory before --statusline (awm init <dir> --statusline)."
            )),
        }
    }

    /// Errors when `<plugin_dir>/statusline/awm-status.mjs` does not exist.
    pub fn assert_script(plugin_dir: &Path) -> Result<(), String> {
        if plugin_dir.join(STATUSLINE_SCRIPT).exists() {
            Ok(())
        } else {
            Err(format!(
                "statusline script not found in {} (use --plugin-dir)",
                plugin_dir.display()
            ))
        }
    }

    /// ` --awm-url=<origin>` (quoted when it has shell-special characters) for a non-default MCP URL, else "".
    pub fn awm_url_arg(url: Option<&str>) -> String {
        let Some(u) = url.filter(|u| !u.is_empty()) else {
            return String::new();
        };
        let origin = u.trim().trim_end_matches('/');
        let origin = origin.strip_suffix("/mcp").unwrap_or(origin);
        let plain = !origin.is_empty()
            && origin
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "_:/.-[]%@~+".contains(c));
        if plain {
            format!(" --awm-url={origin}")
        } else {
            format!(" \"--awm-url={}\"", origin.replace('"', "%22"))
        }
    }

    /// `node "<plugin_dir>/statusline/awm-status.mjs" --awm-source=init[ --awm-url=<origin>]`; `plugin_dir` must
    /// already be absolute (Node resolves it against the cwd).
    pub fn build_command(plugin_dir: &str, url: Option<&str>) -> String {
        format!(
            "node \"{}/{STATUSLINE_SCRIPT}\" {AWM_HOOK_MARKER}{}",
            posix(plugin_dir),
            awm_url_arg(url)
        )
    }

    fn has_marker(command: &str) -> bool {
        command.split_whitespace().any(|w| w == AWM_HOOK_MARKER)
    }

    /// `None` = no statusLine, `Awm` = one written by awm init (script + marker in the command), `Custom` = anything else.
    pub fn inspect(settings: &Value) -> Kind {
        let Some(sl) = settings.get("statusLine") else {
            return Kind::None;
        };
        let command = sl
            .get("command")
            .and_then(Value::as_str)
            .map(posix)
            .unwrap_or_default();
        if command.contains(&format!("/{STATUSLINE_SCRIPT}")) && has_marker(&command) {
            Kind::Awm
        } else {
            Kind::Custom
        }
    }

    /// Writes `statusLine: {type: command, command, padding: 0}`; a custom statusLine is never replaced.
    pub fn upsert(settings: &Value, command: &str) -> (Value, Action) {
        let kind = inspect(settings);
        if kind == Kind::Custom {
            return (settings.clone(), Action::Custom);
        }
        let mut next = settings.clone();
        next["statusLine"] = json!({"type": "command", "command": command, "padding": 0});
        if kind == Kind::None {
            return (next, Action::Created);
        }
        if next == *settings {
            (settings.clone(), Action::Unchanged)
        } else {
            (next, Action::Updated)
        }
    }

    /// Removes the statusLine when it is an AWM one; everything else is kept.
    pub fn remove(settings: &Value) -> Value {
        let mut next = settings.clone();
        if inspect(settings) == Kind::Awm
            && let Some(o) = next.as_object_mut()
        {
            o.shift_remove("statusLine");
        }
        next
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        const CMD: &str = "node \"/awm/plugin/statusline/awm-status.mjs\" --awm-source=init";

        #[test]
        fn command_and_url_arg() {
            assert_eq!(
                build_command("/p", None),
                "node \"/p/statusline/awm-status.mjs\" --awm-source=init"
            );
            assert!(
                build_command("C:\\Users\\me\\My Projects\\plugin", None).contains(
                    "C:/Users/me/My Projects/plugin/statusline/awm-status.mjs\" --awm-source=init"
                )
            );
            assert!(
                build_command("/p", Some("http://localhost:4100/mcp"))
                    .ends_with("--awm-source=init --awm-url=http://localhost:4100")
            );
            assert!(
                build_command("/p", Some("http://h:4000/a b/mcp/"))
                    .ends_with(" \"--awm-url=http://h:4000/a b\"")
            );
        }

        #[test]
        fn inspect_classifies() {
            assert_eq!(inspect(&json!({})), Kind::None);
            assert_eq!(inspect(&json!({"statusLine": {"command": CMD}})), Kind::Awm);
            assert_eq!(
                inspect(
                    &json!({"statusLine": {"command": "node \"C:\\x\\plugin\\statusline\\awm-status.mjs\" --awm-source=init"}})
                ),
                Kind::Awm
            );
            for c in [
                "~/.claude/my.sh",
                "node \"/awm/plugin/statusline/awm-status.mjs\"",
                "node \"/x/plugin/statusline/other.mjs\" --awm-source=init",
                "node \"/x/plugin/statusline/awm-status.mjs\" --awm-source=initial",
                "node \"/x/plugin/statusline/awm-status.mjs\" x--awm-source=init",
                "node \"/x/plugin/statusline/awm-status.mjs\" --awm-source=INIT",
            ] {
                assert_eq!(
                    inspect(&json!({"statusLine": {"command": c}})),
                    Kind::Custom,
                    "{c}"
                );
            }
            assert_eq!(inspect(&json!({"statusLine": "weird"})), Kind::Custom);
            assert_eq!(
                inspect(&json!({"statusLine": {"type": "command"}})),
                Kind::Custom
            );
        }

        #[test]
        fn upsert_and_remove() {
            let s = json!({"permissions": {"allow": ["Bash(ls)"]}});
            let (created, a) = upsert(&s, CMD);
            assert_eq!(a, Action::Created);
            assert_eq!(
                created["statusLine"],
                json!({"type": "command", "command": CMD, "padding": 0})
            );
            assert_eq!(upsert(&created, CMD), (created.clone(), Action::Unchanged));
            let (moved, a) = upsert(
                &created,
                "node \"/o/statusline/awm-status.mjs\" --awm-source=init",
            );
            assert_eq!(a, Action::Updated);
            assert_ne!(moved, created);
            let (fixed, a) = upsert(
                &json!({"statusLine": {"type": "command", "command": CMD, "padding": 2}}),
                CMD,
            );
            assert_eq!(
                (a, fixed["statusLine"]["padding"].clone()),
                (Action::Updated, json!(0))
            );
            let custom = json!({"statusLine": {"type": "command", "command": "mine.sh", "padding": 1}, "env": {"A": "1"}});
            assert_eq!(upsert(&custom, CMD), (custom.clone(), Action::Custom));
            assert_eq!(
                remove(&json!({"statusLine": {"command": CMD}, "env": {"A": "1"}})),
                json!({"env": {"A": "1"}})
            );
            assert_eq!(remove(&custom), custom);
        }

        #[test]
        fn mode() {
            assert_eq!(parse_mode(None), Ok(true));
            assert_eq!(parse_mode(Some("on")), Ok(true));
            assert_eq!(parse_mode(Some(" NONE ")), Ok(false));
            assert!(
                parse_mode(Some("./repo"))
                    .unwrap_err()
                    .contains("Unknown --statusline value \"./repo\"")
            );
        }
    }
}
