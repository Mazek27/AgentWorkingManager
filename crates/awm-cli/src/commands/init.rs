//! `awm init` (AWM-764; `cli/init.ts`, `init-output.ts`): configures a project for AWM. It writes into users'
//! repositories, so the files are byte-equal to the Node CLI's (`parity_tests` replays recorded Node runs).
//!
//! * `.mcp.json` (mcpServers.awm, optional Authorization header), the AWM block of `CLAUDE.md` ([`claude_md`]),
//!   `.claude/settings.local.json` (hooks from `plugin/hooks/hooks.json` and the statusLine, [`settings`]),
//!   `.claude/awm.json` and the AWM rules of `.claude/settings.json`;
//! * `--check` reports the state without writing, `--remove` undoes it, `--git-hook` installs the post-commit hook
//!   ([`git_hook`]) whose command is `awm task link-commit` ([`link_commit`], called by the `task` group).

pub mod claude_md;
pub mod git_hook;
pub mod link_commit;
// Unix only: it compares the hook's executable bit, which Windows does not have.
#[cfg(all(test, unix))]
mod parity_tests;
pub mod settings;

use crate::client::{CliContext, CliError};
use awm_core::auth::config::{awm_home, read_token_file, token_file_path};
use awm_core::config::validate_token;
use claude_md::{BlockInspection, BlockState, InitRefused};
use regex::Regex;
use serde_json::{Map, Value};
use settings::{
    HooksOption, PROJECT_SETTINGS_FILE, PermissionsAction, REPO_SETTINGS_FILE, SETTINGS_FILE,
    Settings, StatusLineKind, StatusLineUpsert,
};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::LazyLock;

pub const DEFAULT_MCP_URL: &str = "http://127.0.0.1:4000/mcp";
pub const DEFAULT_TOKEN_ENV: &str = "AWM_TOKEN";
pub const CUSTOM_STATUSLINE_WARNING: &str = "statusLine already set to a custom command; left unchanged (call `sh <plugin>/client/awm.sh awm-status` from your own statusline script, see the plugin README)";

static ENV_NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*$").unwrap());
static TOKEN_ENV_REF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^Bearer \$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}$").unwrap());
static TOKEN_LITERAL_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^Bearer \S+$").unwrap());

#[derive(clap::Args, Debug)]
#[command(
    about = "Configure a project for AWM: merge .mcp.json, add/upgrade the agent protocol block in CLAUDE.md and (with --hooks) Claude Code hooks in .claude/settings.local.json"
)]
pub struct Args {
    /// project directory
    #[arg(value_name = "targetDir", default_value = ".")]
    pub target_dir: String,
    /// MCP endpoint URL
    #[arg(long, value_name = "url", default_value = DEFAULT_MCP_URL)]
    pub url: String,
    /// install AWM hooks: stop (default), pretool, all (comma-separated), or none to remove them
    #[arg(long, value_name = "sets", num_args = 0..=1)]
    pub hooks: Option<Option<String>>,
    /// install the AWM statusline segment into .claude/settings.local.json ("none" removes it)
    #[arg(long, value_name = "mode", num_args = 0..=1)]
    pub statusline: Option<Option<String>>,
    /// AWM plugin directory with the hook and statusline scripts (env AWM_PLUGIN_DIR; default: this checkout)
    #[arg(long, value_name = "path")]
    pub plugin_dir: Option<String>,
    /// install a git post-commit hook that links commits by [awm:<id>] / [KEY-12] / branch key (with --remove: remove only that hook)
    #[arg(long)]
    pub git_hook: bool,
    /// undo awm init: remove mcpServers.awm, the CLAUDE.md block, the AWM hooks, the AWM statusline and the AWM permissions
    #[arg(long)]
    pub remove: bool,
    /// only report the CLAUDE.md block, hooks and statusline state (exit 0 current, 1 awm init would fix it, 2 newer/corrupt)
    #[arg(long)]
    pub check: bool,
    /// replace a block written by a newer awm (protocol downgrade)
    #[arg(long)]
    pub force: bool,
    /// send this API token from .mcp.json (default: the ~/.awm/token file); plain text, prefer --token-env
    #[arg(long, value_name = "value", num_args = 0..=1)]
    pub token: Option<Option<String>>,
    /// send the token from an env variable: Authorization "Bearer ${VAR}" (default AWM_TOKEN)
    #[arg(long, value_name = "var", num_args = 0..=1)]
    pub token_env: Option<Option<String>>,
    /// remove the Authorization header from mcpServers.awm
    #[arg(long)]
    pub no_token: bool,
    /// do not create .claude/awm.json with the AWM plugin defaults
    #[arg(long)]
    pub no_repo_settings: bool,
    /// do not add the AWM board tools (mcp__plugin_awm_awm__*, mcp__awm__*) to permissions.allow in .claude/settings.json
    #[arg(long)]
    pub no_permissions: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TokenHeaderOption {
    Literal(Option<String>),
    Env(Option<String>),
    None,
}

#[derive(Debug, Clone, Default)]
pub struct InitOptions {
    pub target_dir: PathBuf,
    pub url: Option<String>,
    pub force: bool,
    pub hooks: Option<HooksOption>,
    /// Some(true) installs the statusline, Some(false) removes an AWM one.
    pub statusline: Option<bool>,
    pub plugin_dir: Option<String>,
    pub token: Option<TokenHeaderOption>,
    pub repo_settings: bool,
    pub permissions: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HooksAction {
    Created,
    Updated,
    Unchanged,
    Removed,
    Skipped,
}

impl HooksAction {
    fn word(self) -> &'static str {
        match self {
            Self::Created => "created",
            _ => "updated",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StatusLineAction {
    Created,
    Updated,
    Unchanged,
    Removed,
    Custom,
    Skipped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClaudeMdAction {
    Created,
    Updated,
    Appended,
    Unchanged,
}

impl ClaudeMdAction {
    fn word(self) -> &'static str {
        match self {
            Self::Created => "created",
            Self::Updated => "updated",
            Self::Appended => "appended",
            Self::Unchanged => "unchanged",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RepoSettingsAction {
    Created,
    Kept,
    Skipped,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenHeaderInspection {
    pub state: &'static str,
    pub message: String,
}

#[derive(Debug, Clone)]
pub struct InitResult {
    pub mcp_json_path: PathBuf,
    pub claude_md_path: PathBuf,
    pub claude_md_action: ClaudeMdAction,
    pub previous: BlockInspection,
    pub settings_path: PathBuf,
    pub hooks_action: HooksAction,
    pub hook_scripts: Vec<String>,
    pub statusline_action: StatusLineAction,
    pub token_header: TokenHeaderInspection,
    pub repo_settings_path: PathBuf,
    pub repo_settings_action: RepoSettingsAction,
    pub project_settings_path: PathBuf,
    pub permissions_action: PermissionsAction,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoveAction {
    Removed,
    Deleted,
    Absent,
}

#[derive(Debug, Clone)]
pub struct RemoveResult {
    pub mcp_json_path: PathBuf,
    pub claude_md_path: PathBuf,
    pub settings_path: PathBuf,
    pub mcp_json: RemoveAction,
    pub claude_md: RemoveAction,
    pub settings: RemoveAction,
    pub repo_settings_path: PathBuf,
    /// Deleted = an unmodified default awm.json was removed, Removed = n/a, see `repo_settings_kept`.
    pub repo_settings: RemoveAction,
    pub repo_settings_kept: bool,
    pub project_settings_path: PathBuf,
    pub project_settings: RemoveAction,
}

#[derive(Debug, Clone)]
pub struct CheckResult {
    pub claude_md_path: PathBuf,
    pub exit_code: u8,
    pub message: String,
    pub settings_path: PathBuf,
    pub hooks_message: String,
    pub statusline_message: String,
    pub mcp_json_path: PathBuf,
    pub token_header: TokenHeaderInspection,
    pub repo_settings_path: PathBuf,
    pub repo_settings_message: String,
}

fn refused(r: InitRefused) -> CliError {
    CliError {
        exit_code: 2,
        ..CliError::new(r.0)
    }
}

fn io_error(file: &Path, e: &std::io::Error) -> CliError {
    CliError::new(format!("{}: {e}", file.display()))
}

/// The text of `file` (None = missing); a file that cannot be read is an error.
fn read_if_exists(file: &Path) -> Result<Option<String>, CliError> {
    if !file.exists() {
        return Ok(None);
    }
    let bytes = std::fs::read(file).map_err(|e| io_error(file, &e))?;
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
}

/// Content of .claude/awm.json; a directory (or anything else unreadable) of that name reads as unusable text.
fn read_repo_settings_raw(file: &Path) -> Option<String> {
    match read_if_exists(file) {
        Ok(v) => v,
        Err(_) => Some("<not a readable file>".into()),
    }
}

/// Parses a JSON object file (None = missing or blank).
fn read_json_object(file: &Path) -> Result<Option<Settings>, CliError> {
    let Some(raw) = read_if_exists(file)? else {
        return Ok(None);
    };
    if claude_md::is_blank(&raw) {
        return Ok(None);
    }
    let parsed: Value = serde_json::from_str(&raw)
        .map_err(|e| CliError::new(format!("Cannot parse existing {}: {e}", file.display())))?;
    match parsed {
        Value::Object(o) => Ok(Some(o)),
        _ => Err(CliError::new(format!(
            "{} must contain a JSON object",
            file.display()
        ))),
    }
}

fn write_file(file: &Path, text: &str) -> Result<(), CliError> {
    std::fs::write(file, text).map_err(|e| io_error(file, &e))
}

fn make_dir(dir: &Path) -> Result<(), CliError> {
    std::fs::create_dir_all(dir).map_err(|e| io_error(dir, &e))
}

fn remove_file(file: &Path) -> Result<(), CliError> {
    match std::fs::remove_file(file) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(io_error(file, &e)),
    }
}

/// Deletes settings.local.json and then `.claude/` when that left it empty.
fn delete_settings_file(file: &Path) -> Result<(), CliError> {
    remove_file(file)?;
    if let Some(dir) = file.parent() {
        let _ = std::fs::remove_dir(dir); // not empty / gone: keep
    }
    Ok(())
}

fn settings_value(s: &Settings) -> Value {
    Value::Object(s.clone())
}

fn same_settings(a: &Settings, b: &Settings) -> bool {
    settings::same_json(&settings_value(a), &settings_value(b))
}

/// Non-default MCP URL (passed to the hooks as --awm-url), else None.
fn hook_url(url: &str) -> Option<&str> {
    (url != DEFAULT_MCP_URL).then_some(url)
}

fn other_err(message: String) -> CliError {
    CliError::new(message)
}

fn resolve_plugin(ctx: &CliContext, override_dir: Option<&str>) -> Result<PathBuf, String> {
    settings::resolve_plugin_dir(override_dir, ctx.var("AWM_PLUGIN_DIR"), &ctx.cwd)
}

/// Hints for installed hooks / statusline: hooks disabled in the settings, settings.local.json not git-ignored.
fn hook_warnings(target_dir: &Path, s: &Settings, hooks: bool) -> Result<Vec<String>, CliError> {
    let mut warnings = Vec::new();
    if hooks && s.get("disableAllHooks") == Some(&Value::Bool(true)) {
        warnings.push(format!(
            "{SETTINGS_FILE} has \"disableAllHooks\": true, so Claude Code will not run the AWM hooks."
        ));
    }
    if let Some(gitignore) = read_if_exists(&target_dir.join(".gitignore"))?
        && !gitignore.contains("settings.local.json")
    {
        warnings.push(".gitignore does not mention settings.local.json; the AWM entries hold machine-specific paths (add .claude/settings.local.json).".into());
    }
    Ok(warnings)
}

struct HooksPlan {
    next: Option<Settings>,
    action: HooksAction,
    scripts: Vec<String>,
    warnings: Vec<String>,
}

fn skipped_hooks(
    current: Option<&Settings>,
    scripts: Vec<String>,
    warnings: Vec<String>,
) -> HooksPlan {
    HooksPlan {
        next: current.cloned(),
        action: HooksAction::Skipped,
        scripts,
        warnings,
    }
}

/// The new settings.local.json content for the hooks option (errors before anything is written).
fn plan_hooks(
    ctx: &CliContext,
    current: Option<&Settings>,
    opts: &InitOptions,
    url: &str,
) -> Result<HooksPlan, CliError> {
    let empty = Settings::new();
    let base = current.unwrap_or(&empty);
    let installed = settings::installed_awm_scripts(base);
    if opts.hooks == Some(HooksOption::None) {
        if installed.is_empty() {
            return Ok(skipped_hooks(current, vec![], vec![]));
        }
        return Ok(HooksPlan {
            next: Some(settings::remove_awm_hooks(base)),
            action: HooksAction::Removed,
            scripts: vec![],
            warnings: vec![],
        });
    }
    let plugin_dir = match &opts.hooks {
        None => {
            if installed.is_empty() {
                return Ok(skipped_hooks(current, vec![], vec![]));
            }
            match resolve_plugin(ctx, opts.plugin_dir.as_deref()) {
                Ok(d) => d,
                Err(why) => {
                    return Ok(skipped_hooks(
                        current,
                        installed,
                        vec![format!("AWM hooks left unchanged: {why}")],
                    ));
                }
            }
        }
        Some(_) => resolve_plugin(ctx, opts.plugin_dir.as_deref()).map_err(other_err)?,
    };
    let template = settings::load_hook_template(&plugin_dir).map_err(other_err)?;
    let selected = match &opts.hooks {
        Some(HooksOption::Sets(sets)) => settings::select_hooks(&template, sets),
        _ => template
            .iter()
            .filter(|t| installed.contains(&t.script))
            .cloned()
            .collect(),
    };
    let entries = settings::hook_entries(&plugin_dir, &selected, hook_url(url));
    let next = settings::upsert_awm_hooks(base, &entries).map_err(other_err)?;
    let mut scripts: Vec<String> = Vec::new();
    for t in &selected {
        if !scripts.contains(&t.script) {
            scripts.push(t.script.clone());
        }
    }
    let action = match current {
        None => HooksAction::Created,
        Some(c) if same_settings(c, &next) => HooksAction::Unchanged,
        Some(_) => HooksAction::Updated,
    };
    Ok(HooksPlan {
        next: Some(next),
        action,
        scripts,
        warnings: vec![],
    })
}

struct StatusLinePlan {
    next: Option<Settings>,
    action: StatusLineAction,
    warnings: Vec<String>,
}

/// Applies the statusline option to `base` (the settings after the hooks plan; None = no file, nothing to write).
fn plan_statusline(
    ctx: &CliContext,
    base: Option<&Settings>,
    opts: &InitOptions,
    url: &str,
) -> Result<StatusLinePlan, CliError> {
    let empty = Settings::new();
    let current = base.unwrap_or(&empty);
    let kind = settings::inspect_statusline(current);
    let skipped = |warnings: Vec<String>| StatusLinePlan {
        next: base.cloned(),
        action: StatusLineAction::Skipped,
        warnings,
    };
    if opts.statusline == Some(false) {
        if kind != StatusLineKind::Awm {
            return Ok(skipped(vec![]));
        }
        return Ok(StatusLinePlan {
            next: Some(settings::remove_awm_statusline(current)),
            action: StatusLineAction::Removed,
            warnings: vec![],
        });
    }
    let find = || -> Result<PathBuf, String> {
        let dir = resolve_plugin(ctx, opts.plugin_dir.as_deref())?;
        settings::assert_statusline_script(&dir)?;
        Ok(dir)
    };
    let plugin_dir = if opts.statusline.is_none() {
        if kind != StatusLineKind::Awm {
            return Ok(skipped(vec![]));
        }
        match find() {
            Ok(d) => d,
            Err(why) => {
                return Ok(skipped(vec![format!(
                    "AWM statusline left unchanged: {why}"
                )]));
            }
        }
    } else {
        find().map_err(other_err)?
    };
    let command = settings::build_statusline_command(&plugin_dir, hook_url(url));
    let (next, action) = settings::upsert_awm_statusline(current, &command);
    if action == StatusLineUpsert::Custom {
        return Ok(StatusLinePlan {
            next: base.cloned(),
            action: StatusLineAction::Custom,
            warnings: vec![CUSTOM_STATUSLINE_WARNING.into()],
        });
    }
    // Only a session start (or `install`) downloads the client the statusline runs.
    let warnings = if action != StatusLineUpsert::Unchanged
        && settings::installed_awm_scripts(current).is_empty()
    {
        vec![format!(
            "the statusline is empty until the AWM client is downloaded: start a session with the AWM plugin or run sh \"{}/client/awm.sh\" install",
            settings::to_posix(&plugin_dir.display().to_string())
        )]
    } else {
        vec![]
    };
    Ok(StatusLinePlan {
        next: Some(next),
        action: match action {
            StatusLineUpsert::Created => StatusLineAction::Created,
            StatusLineUpsert::Updated => StatusLineAction::Updated,
            _ => StatusLineAction::Unchanged,
        },
        warnings,
    })
}

/// Classifies the Authorization header of `mcpServers.awm` (`env` = only a `${VAR}` / `${VAR:-...}` reference).
pub fn inspect_token_header(
    config: Option<&Settings>,
    env: &dyn Fn(&str) -> Option<String>,
) -> TokenHeaderInspection {
    let awm = config
        .and_then(|c| c.get("mcpServers"))
        .and_then(|s| s.get("awm"))
        .and_then(Value::as_object);
    let Some(awm) = awm else {
        return TokenHeaderInspection {
            state: "no-server",
            message: "no mcpServers.awm (run awm init)".into(),
        };
    };
    let value = awm
        .get("headers")
        .and_then(Value::as_object)
        .and_then(|h| h.iter().find(|(k, _)| k.to_lowercase() == "authorization"))
        .map(|(_, v)| v);
    let Some(value) = value else {
        return TokenHeaderInspection {
            state: "none",
            message: "mcpServers.awm sends no token (fine for a loopback server; awm init --token-env adds one)".into(),
        };
    };
    let text = value.as_str();
    if let Some(m) = text.and_then(|t| TOKEN_ENV_REF_RE.captures(t)) {
        let variable = &m[1];
        let set = if env(variable).is_some_and(|v| !v.is_empty()) {
            "set"
        } else {
            "not set"
        };
        return TokenHeaderInspection {
            state: "env",
            message: format!(
                "mcpServers.awm sends the token from ${{{variable}}} ({set} in this shell)"
            ),
        };
    }
    if text.is_some_and(|t| TOKEN_LITERAL_RE.is_match(t) && !t.contains("${")) {
        return TokenHeaderInspection {
            state: "literal",
            message: "mcpServers.awm sends a literal token (keep .mcp.json out of git; --token-env avoids it)".into(),
        };
    }
    TokenHeaderInspection {
        state: "other",
        message: "mcpServers.awm has a custom Authorization header (left as is)".into(),
    }
}

type TokenPlan = (Option<Map<String, Value>>, Vec<String>);

/// New `headers` of mcpServers.awm for a token option (None = no headers) and the warnings.
fn plan_token_headers(
    ctx: &CliContext,
    existing: Option<&Map<String, Value>>,
    opt: Option<&TokenHeaderOption>,
) -> Result<TokenPlan, CliError> {
    let Some(opt) = opt else {
        return Ok((existing.cloned(), vec![]));
    };
    let rest: Map<String, Value> = existing
        .map(|e| {
            e.iter()
                .filter(|(k, _)| k.to_lowercase() != "authorization")
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect()
        })
        .unwrap_or_default();
    let with_auth = |value: String| {
        let mut h = rest.clone();
        h.insert("Authorization".into(), Value::String(value));
        h
    };
    match opt {
        TokenHeaderOption::None => Ok(((!rest.is_empty()).then_some(rest), vec![])),
        TokenHeaderOption::Env(variable) => {
            let variable = variable.as_deref().unwrap_or(DEFAULT_TOKEN_ENV);
            if !ENV_NAME_RE.is_match(variable) {
                return Err(refused(InitRefused(format!(
                    "--token-env: not an environment variable name: {variable}"
                ))));
            }
            Ok((Some(with_auth(format!("Bearer ${{{variable}}}"))), vec![]))
        }
        TokenHeaderOption::Literal(given) => {
            let mut token = given.as_deref().map(str::trim).unwrap_or("").to_string();
            let mut where_ = "--token".to_string();
            if token.is_empty() {
                let env = |k: &str| ctx.var(k).map(str::to_string);
                let file = token_file_path(&awm_home(&env, ctx.home_dir.clone()));
                token = read_token_file(&file).ok().flatten().unwrap_or_default();
                where_ = file.display().to_string();
                if token.is_empty() {
                    return Err(refused(InitRefused(format!(
                        "--token: no value given and no token file at {where_} (run awm serve with a non-loopback --host once, or pass the token)"
                    ))));
                }
            }
            validate_token(&token, &where_).map_err(|e| refused(InitRefused(e.to_string())))?;
            Ok((
                Some(with_auth(format!("Bearer {token}"))),
                vec![".mcp.json now holds the token in plain text: do not commit it (awm init --token-env keeps it in an env variable instead).".to_string()],
            ))
        }
    }
}

fn check_hooks(
    ctx: &CliContext,
    current: Option<&Settings>,
    plugin_dir: Option<&str>,
    url: &str,
) -> (String, bool) {
    let empty = Settings::new();
    let s = current.unwrap_or(&empty);
    let installed = settings::installed_awm_scripts(s);
    if installed.is_empty() {
        return ("no AWM hooks (awm init --hooks adds them)".into(), false);
    }
    let list = installed.join(", ");
    let dir = match resolve_plugin(ctx, plugin_dir) {
        Ok(d) => d,
        Err(why) => return (format!("AWM hooks {list}; cannot verify: {why}"), false),
    };
    let template: Vec<_> = match settings::load_hook_template(&dir) {
        Ok(t) => t
            .into_iter()
            .filter(|t| installed.contains(&t.script))
            .collect(),
        Err(why) => return (format!("AWM hooks {list}; cannot verify: {why}"), false),
    };
    let entries = settings::hook_entries(&dir, &template, hook_url(url));
    match settings::upsert_awm_hooks(s, &entries) {
        Ok(expected) if current.is_some_and(|c| same_settings(c, &expected)) => {
            (format!("AWM hooks current ({list})"), false)
        }
        Ok(_) => (
            format!("AWM hooks outdated ({list}; run awm init to refresh)"),
            true,
        ),
        Err(why) => (format!("AWM hooks {list}; cannot verify: {why}"), false),
    }
}

fn check_statusline(
    ctx: &CliContext,
    current: Option<&Settings>,
    plugin_dir: Option<&str>,
    url: &str,
) -> String {
    let empty = Settings::new();
    let s = current.unwrap_or(&empty);
    match settings::inspect_statusline(s) {
        StatusLineKind::None => "no AWM statusline (awm init --statusline adds it)".into(),
        StatusLineKind::Custom => {
            "statusLine is a custom command (awm init leaves it alone)".into()
        }
        StatusLineKind::Awm => {
            let command = resolve_plugin(ctx, plugin_dir).and_then(|d| {
                settings::assert_statusline_script(&d)?;
                Ok(settings::build_statusline_command(&d, hook_url(url)))
            });
            match command {
                Err(why) => format!("AWM statusline installed; cannot verify: {why}"),
                Ok(c)
                    if settings::upsert_awm_statusline(s, &c).1 == StatusLineUpsert::Unchanged =>
                {
                    "AWM statusline current".into()
                }
                Ok(_) => "AWM statusline outdated (run awm init to refresh)".into(),
            }
        }
    }
}

/// `awm init --check`: the CLAUDE.md block state and the AWM hooks, nothing written.
pub fn run_check(
    ctx: &CliContext,
    target_dir: &str,
    plugin_dir: Option<&str>,
    url: &str,
) -> Result<CheckResult, CliError> {
    let target = settings::resolve_path(&ctx.cwd, target_dir);
    let claude_md_path = target.join("CLAUDE.md");
    let settings_path = target.join(SETTINGS_FILE);
    let info = claude_md::inspect_block(read_if_exists(&claude_md_path)?.as_deref());
    let (hooks_message, hooks_outdated) = match read_json_object(&settings_path) {
        Ok(s) => check_hooks(ctx, s.as_ref(), plugin_dir, url),
        Err(e) => (e.message, false),
    };
    let statusline_message = match read_json_object(&settings_path) {
        Ok(s) => check_statusline(ctx, s.as_ref(), plugin_dir, url),
        Err(e) => e.message,
    };
    let block_exit = claude_md::check_exit(info.state);
    let exit_code = if block_exit == 0 && hooks_outdated {
        1
    } else {
        block_exit
    };
    let mcp_json_path = target.join(".mcp.json");
    let env = |k: &str| ctx.env.get(k).cloned();
    let token_header = match read_json_object(&mcp_json_path) {
        Ok(c) => inspect_token_header(c.as_ref(), &env),
        Err(e) => TokenHeaderInspection {
            state: "other",
            message: e.message,
        },
    };
    let repo_settings_path = target.join(REPO_SETTINGS_FILE);
    let (_, repo_settings_message) =
        settings::inspect_repo_settings(read_repo_settings_raw(&repo_settings_path).as_deref());
    Ok(CheckResult {
        claude_md_path,
        exit_code,
        message: claude_md::check_message(&info),
        settings_path,
        hooks_message,
        statusline_message,
        mcp_json_path,
        token_header,
        repo_settings_path,
        repo_settings_message,
    })
}

pub fn run_init(ctx: &CliContext, opts: &InitOptions) -> Result<InitResult, CliError> {
    let target = settings::resolve_path(&ctx.cwd, &opts.target_dir.display().to_string());
    let url = opts
        .url
        .clone()
        .unwrap_or_else(|| DEFAULT_MCP_URL.to_string());

    // Read and compute everything first, so a refusal or a parse error leaves every file untouched.
    let claude_md_path = target.join("CLAUDE.md");
    let existing = read_if_exists(&claude_md_path)?;
    let previous = claude_md::inspect_block(existing.as_deref());
    let next_md = claude_md::upsert_block(existing.as_deref(), opts.force).map_err(refused)?;

    let mcp_json_path = target.join(".mcp.json");
    let mut config = read_json_object(&mcp_json_path)?.unwrap_or_default();
    let mut servers = match config.get("mcpServers") {
        Some(Value::Object(s)) => s.clone(),
        _ => Map::new(),
    };
    let previous_headers = servers
        .get("awm")
        .and_then(|a| a.get("headers"))
        .and_then(Value::as_object);
    let (headers, token_warnings) = plan_token_headers(ctx, previous_headers, opts.token.as_ref())?;

    let settings_path = target.join(SETTINGS_FILE);
    let current = read_json_object(&settings_path)?;
    let hooks = plan_hooks(ctx, current.as_ref(), opts, &url)?;
    let statusline = plan_statusline(ctx, hooks.next.as_ref(), opts, &url)?;

    let project_settings_path = target.join(PROJECT_SETTINGS_FILE);
    // A settings.json awm cannot merge into is left alone with a warning (it is the user's shared file).
    let mut permissions: Option<(Settings, PermissionsAction)> = None;
    let mut permissions_warning: Option<String> = None;
    if opts.permissions {
        let attempt = read_json_object(&project_settings_path).and_then(|s| {
            settings::upsert_awm_permissions(
                s.as_ref(),
                &project_settings_path.display().to_string(),
            )
            .map_err(CliError::new)
        });
        match attempt {
            Ok(p) => permissions = Some(p),
            Err(e) => {
                permissions_warning = Some(format!(
                    "{}; the AWM permissions were not added (fix the file and re-run awm init).",
                    e.message
                ));
            }
        }
    }

    make_dir(&target)?;

    // (a) .mcp.json: merge, preserving other servers and (without a token option) the existing headers.
    let mut awm = Map::new();
    awm.insert("type".into(), "http".into());
    awm.insert("url".into(), Value::String(url.clone()));
    if let Some(h) = headers {
        awm.insert("headers".into(), Value::Object(h));
    }
    servers.insert("awm".into(), Value::Object(awm));
    config.insert("mcpServers".into(), Value::Object(servers));
    write_file(
        &mcp_json_path,
        &settings::json_text(&Value::Object(config.clone())),
    )?;

    // (b) CLAUDE.md: upsert the marked block.
    let claude_md_action = match &existing {
        None => ClaudeMdAction::Created,
        Some(e) if *e == next_md => ClaudeMdAction::Unchanged,
        Some(_) if previous.state == BlockState::Missing => ClaudeMdAction::Appended,
        Some(_) => ClaudeMdAction::Updated,
    };
    if existing.as_deref() != Some(next_md.as_str()) {
        write_file(&claude_md_path, &next_md)?;
    }

    // (c) .claude/settings.local.json: AWM hook entries and statusLine, written once (only when something changes).
    let mut warnings: Vec<String> = token_warnings;
    warnings.extend(hooks.warnings);
    warnings.extend(statusline.warnings);
    warnings.extend(permissions_warning);
    let final_settings = statusline.next;
    let changed = match (&current, &final_settings) {
        (_, None) => false,
        (None, Some(_)) => true,
        (Some(a), Some(b)) => !same_settings(a, b),
    };
    if changed && let Some(fin) = &final_settings {
        if current.is_some() && fin.is_empty() {
            delete_settings_file(&settings_path)?;
        } else {
            make_dir(settings_path.parent().unwrap_or(&target))?;
            write_file(&settings_path, &settings::json_text(&settings_value(fin)))?;
        }
    }
    let hooks_installed = !hooks.scripts.is_empty() && hooks.action != HooksAction::Skipped;
    let statusline_installed = matches!(
        statusline.action,
        StatusLineAction::Created | StatusLineAction::Updated | StatusLineAction::Unchanged
    );
    if let Some(fin) = &final_settings
        && (hooks_installed || statusline_installed)
    {
        warnings.extend(hook_warnings(&target, fin, hooks_installed)?);
    }

    // (d) .claude/awm.json: plugin defaults, only when absent (an existing file is never read or changed).
    let repo_settings_path = target.join(REPO_SETTINGS_FILE);
    let mut repo_settings_action = RepoSettingsAction::Skipped;
    if opts.repo_settings {
        if repo_settings_path.exists() {
            repo_settings_action = RepoSettingsAction::Kept;
        } else {
            make_dir(repo_settings_path.parent().unwrap_or(&target))?;
            write_file(&repo_settings_path, &settings::default_repo_settings_text())?;
            repo_settings_action = RepoSettingsAction::Created;
        }
    }

    // (e) .claude/settings.json: AWM tools in permissions.allow (shared file; only when a rule is missing).
    if let Some((next, action)) = &permissions
        && *action != PermissionsAction::Unchanged
    {
        make_dir(project_settings_path.parent().unwrap_or(&target))?;
        write_file(
            &project_settings_path,
            &settings::json_text(&settings_value(next)),
        )?;
    }

    let env = |k: &str| ctx.env.get(k).cloned();
    Ok(InitResult {
        mcp_json_path,
        claude_md_path,
        claude_md_action,
        previous,
        settings_path,
        hooks_action: hooks.action,
        hook_scripts: hooks.scripts,
        statusline_action: statusline.action,
        token_header: inspect_token_header(Some(&config), &env),
        repo_settings_path,
        repo_settings_action,
        project_settings_path,
        permissions_action: permissions.map_or(PermissionsAction::Skipped, |(_, a)| a),
        warnings,
    })
}

/// `awm init --remove`: undoes what `awm init` wrote. A file left empty is deleted; foreign content stays. Reads
/// everything first, so a corrupt block or invalid JSON leaves every file untouched.
pub fn run_remove(ctx: &CliContext, target_dir: &str) -> Result<RemoveResult, CliError> {
    let target = settings::resolve_path(&ctx.cwd, target_dir);
    let mcp_json_path = target.join(".mcp.json");
    let claude_md_path = target.join("CLAUDE.md");
    let settings_path = target.join(SETTINGS_FILE);

    let md = read_if_exists(&claude_md_path)?;
    let next_md = claude_md::remove_block(md.as_deref()).map_err(refused)?;
    let config = read_json_object(&mcp_json_path)?;
    let current = read_json_object(&settings_path)?;
    let repo_settings_path = target.join(REPO_SETTINGS_FILE);
    let repo_raw = read_repo_settings_raw(&repo_settings_path);
    let project_settings_path = target.join(PROJECT_SETTINGS_FILE);
    // An unreadable settings.json is not ours to repair: leave it (and the rest of --remove) going.
    let project_json = read_json_object(&project_settings_path).unwrap_or(None);

    // .mcp.json
    let mut mcp_json = RemoveAction::Absent;
    if let Some(config) = &config
        && let Some(Value::Object(servers)) = config.get("mcpServers")
        && servers.contains_key("awm")
    {
        let mut next = config.clone();
        let mut next_servers = servers.clone();
        next_servers.shift_remove("awm");
        if next_servers.is_empty() {
            next.shift_remove("mcpServers");
        } else {
            next.insert("mcpServers".into(), Value::Object(next_servers));
        }
        if next.is_empty() {
            remove_file(&mcp_json_path)?;
            mcp_json = RemoveAction::Deleted;
        } else {
            write_file(&mcp_json_path, &settings::json_text(&settings_value(&next)))?;
            mcp_json = RemoveAction::Removed;
        }
    }

    // CLAUDE.md
    let mut claude_md = RemoveAction::Absent;
    if let (Some(md), Some(next)) = (&md, &next_md)
        && next != md
    {
        if claude_md::is_blank(next) {
            remove_file(&claude_md_path)?;
            claude_md = RemoveAction::Deleted;
        } else {
            write_file(&claude_md_path, next)?;
            claude_md = RemoveAction::Removed;
        }
    }

    // .claude/awm.json: only an unmodified default is ours to delete; before settings.local.json's `.claude/` rmdir.
    let mut repo_settings = RemoveAction::Absent;
    let mut repo_settings_kept = false;
    if let Some(raw) = &repo_raw {
        if settings::is_default_repo_settings(raw) {
            remove_file(&repo_settings_path)?;
            repo_settings = RemoveAction::Deleted;
        } else {
            repo_settings_kept = true;
        }
    }

    // .claude/settings.local.json
    let mut settings_action = RemoveAction::Absent;
    if let Some(s) = &current
        && (!settings::installed_awm_scripts(s).is_empty()
            || settings::inspect_statusline(s) == StatusLineKind::Awm)
    {
        let next = settings::remove_awm_statusline(&settings::remove_awm_hooks(s));
        if next.is_empty() {
            delete_settings_file(&settings_path)?;
            settings_action = RemoveAction::Deleted;
        } else {
            write_file(&settings_path, &settings::json_text(&settings_value(&next)))?;
            settings_action = RemoveAction::Removed;
        }
    }

    // .claude/settings.json: only the AWM permission rules.
    let mut project_settings = RemoveAction::Absent;
    if let Some(pj) = &project_json {
        let (next, changed) = settings::remove_awm_permissions(pj);
        if changed && next.is_empty() {
            remove_file(&project_settings_path)?;
            project_settings = RemoveAction::Deleted;
        } else if changed {
            write_file(
                &project_settings_path,
                &settings::json_text(&settings_value(&next)),
            )?;
            project_settings = RemoveAction::Removed;
        }
    }

    if (repo_settings == RemoveAction::Deleted || project_settings == RemoveAction::Deleted)
        && let Some(dir) = repo_settings_path.parent()
    {
        let _ = std::fs::remove_dir(dir); // not empty: keep
    }

    Ok(RemoveResult {
        mcp_json_path,
        claude_md_path,
        settings_path,
        mcp_json,
        claude_md,
        settings: settings_action,
        repo_settings_path,
        repo_settings,
        repo_settings_kept,
        project_settings_path,
        project_settings,
    })
}

// ---- console lines (`init-output.ts`) ----

fn remove_label(action: RemoveAction, what: &str) -> String {
    match action {
        RemoveAction::Absent => format!("no {what} (nothing to remove)"),
        RemoveAction::Deleted => format!("removed {what}; file deleted (nothing else left)"),
        RemoveAction::Removed => format!("removed {what}"),
    }
}

pub fn check_lines(c: &CheckResult) -> Vec<String> {
    vec![
        format!("{}: {}", c.claude_md_path.display(), c.message),
        format!("{}: {}", c.settings_path.display(), c.hooks_message),
        format!("{}: {}", c.settings_path.display(), c.statusline_message),
        format!("{}: {}", c.mcp_json_path.display(), c.token_header.message),
        format!(
            "{}: {}",
            c.repo_settings_path.display(),
            c.repo_settings_message
        ),
    ]
}

pub fn remove_lines(r: &RemoveResult) -> Vec<String> {
    let repo_label = match (r.repo_settings, r.repo_settings_kept) {
        (RemoveAction::Deleted, _) => "removed default repo settings",
        (_, true) => "kept (modified)",
        _ => "nothing to remove",
    };
    vec![
        format!(
            "{}: {}",
            r.mcp_json_path.display(),
            remove_label(r.mcp_json, "mcpServers.awm")
        ),
        format!(
            "{}: {}",
            r.claude_md_path.display(),
            remove_label(r.claude_md, "AWM block")
        ),
        format!(
            "{}: {}",
            r.settings_path.display(),
            remove_label(r.settings, "AWM hooks/statusline")
        ),
        format!("{}: {repo_label}", r.repo_settings_path.display()),
        format!(
            "{}: {}",
            r.project_settings_path.display(),
            remove_label(r.project_settings, "AWM permissions")
        ),
    ]
}

pub fn init_lines(r: &InitResult, url: &str) -> Vec<String> {
    let v = awm_core::PROTOCOL_VERSION;
    let mut out = Vec::new();
    let token_msg = r
        .token_header
        .message
        .strip_prefix("mcpServers.awm ")
        .unwrap_or(&r.token_header.message);
    out.push(format!(
        "Wrote {} (mcpServers.awm -> {url}; {token_msg})",
        r.mcp_json_path.display()
    ));
    out.push(if r.claude_md_action == ClaudeMdAction::Unchanged {
        format!("Unchanged {}", r.claude_md_path.display())
    } else {
        format!(
            "Wrote ({}) {}",
            r.claude_md_action.word(),
            r.claude_md_path.display()
        )
    });
    let prev_version = r.previous.version.unwrap_or(0);
    match r.previous.state {
        BlockState::Outdated => out.push(format!(
            "Upgraded AWM block: protocol v{prev_version} -> v{v}"
        )),
        BlockState::Modified => out.push("replaced locally modified block".into()),
        BlockState::Newer => {
            out.push(format!(
                "Downgraded AWM block (--force): protocol v{prev_version} -> v{v}"
            ));
        }
        _ => {}
    }
    let scripts = r.hook_scripts.join(", ");
    let settings_path = r.settings_path.display();
    match r.hooks_action {
        HooksAction::Created | HooksAction::Updated => out.push(format!(
            "Wrote ({}) {settings_path} (AWM hooks: {scripts}); start a new Claude Code session to load them",
            r.hooks_action.word()
        )),
        HooksAction::Unchanged => out.push(format!("Unchanged {settings_path} (AWM hooks: {scripts})")),
        HooksAction::Removed => out.push(format!("Removed the AWM hooks from {settings_path}")),
        HooksAction::Skipped => {}
    }
    match r.statusline_action {
        StatusLineAction::Created | StatusLineAction::Updated => out.push(format!(
            "Wrote ({}) {settings_path} (AWM statusline); start a new Claude Code session to load it",
            if r.statusline_action == StatusLineAction::Created { "created" } else { "updated" }
        )),
        StatusLineAction::Unchanged => out.push(format!("Unchanged {settings_path} (AWM statusline)")),
        StatusLineAction::Removed => out.push(format!("Removed the AWM statusline from {settings_path}")),
        StatusLineAction::Custom | StatusLineAction::Skipped => {}
    }
    match r.repo_settings_action {
        RepoSettingsAction::Created => out.push(format!(
            "Wrote (created) {} (AWM plugin repo settings; commit it to share them)",
            r.repo_settings_path.display()
        )),
        RepoSettingsAction::Kept => out.push(format!("Kept {}", r.repo_settings_path.display())),
        RepoSettingsAction::Skipped => {}
    }
    let psp = r.project_settings_path.display();
    match r.permissions_action {
        PermissionsAction::Created | PermissionsAction::Updated => out.push(format!(
            "Wrote ({}) {psp} (permissions.allow: AWM board tools; commit it to share them)",
            if r.permissions_action == PermissionsAction::Created {
                "created"
            } else {
                "updated"
            }
        )),
        PermissionsAction::Unchanged => out.push(format!(
            "Unchanged {psp} (permissions.allow: AWM board tools)"
        )),
        PermissionsAction::Skipped => {}
    }
    out.extend(r.warnings.iter().map(|w| format!("warning: {w}")));
    out
}

// ---- the command ----

fn token_option(args: &Args) -> Result<Option<TokenHeaderOption>, CliError> {
    let token = if args.no_token {
        Some(TokenHeaderOption::None)
    } else {
        args.token
            .as_ref()
            .map(|t| TokenHeaderOption::Literal(t.clone()))
    };
    if token.is_some() && args.token_env.is_some() {
        return Err(refused(InitRefused(
            "Use only one of --token, --token-env and --no-token.".into(),
        )));
    }
    Ok(match (&args.token_env, token) {
        (Some(var), _) => Some(TokenHeaderOption::Env(var.clone())),
        (None, t) => t,
    })
}

/// URL baked into the post-commit hook: an explicit `--url`, else env `AWM_URL` / `AWM_MCP_URL`, else the default.
fn git_hook_url(ctx: &CliContext, url: &str) -> String {
    if url != DEFAULT_MCP_URL {
        return url.to_string();
    }
    ctx.var("AWM_URL")
        .or_else(|| ctx.var("AWM_MCP_URL"))
        .unwrap_or(url)
        .to_string()
}

fn print_lines(ctx: &CliContext, lines: &[String]) {
    for l in lines {
        ctx.out(&format!("{l}\n"));
    }
}

/// The command body; `Ok(code)` is the exit code of a normal outcome, `Err` is printed on stderr.
pub fn execute(ctx: &CliContext, args: &Args, invocation: &str) -> Result<u8, CliError> {
    let target = &args.target_dir;
    if args.git_hook {
        let res = if args.remove {
            git_hook::remove_git_hook(&ctx.cwd, target)
        } else {
            git_hook::install_git_hook(&ctx.cwd, target, &git_hook_url(ctx, &args.url), invocation)
        };
        return match res {
            Ok(r) => {
                print_lines(ctx, &git_hook::git_hook_lines(&r));
                Ok(0)
            }
            Err(msg) => Err(CliError::usage(msg)),
        };
    }
    if args.check {
        let c = run_check(ctx, target, args.plugin_dir.as_deref(), &args.url)?;
        print_lines(ctx, &check_lines(&c));
        return Ok(c.exit_code);
    }
    if args.remove {
        let r = run_remove(ctx, target)?;
        print_lines(ctx, &remove_lines(&r));
        return Ok(0);
    }
    let hooks = match &args.hooks {
        None => None,
        Some(v) => Some(settings::parse_hook_sets(v.as_deref()).map_err(CliError::new)?),
    };
    let statusline = match &args.statusline {
        None => None,
        Some(v) => Some(settings::parse_statusline_mode(v.as_deref()).map_err(CliError::new)?),
    };
    let opts = InitOptions {
        target_dir: PathBuf::from(target),
        url: Some(args.url.clone()),
        force: args.force,
        hooks,
        statusline,
        plugin_dir: args.plugin_dir.clone(),
        token: token_option(args)?,
        repo_settings: !args.no_repo_settings,
        permissions: !args.no_permissions,
    };
    let result = run_init(ctx, &opts)?;
    print_lines(ctx, &init_lines(&result, &args.url));
    Ok(0)
}

pub async fn run(args: Args, ctx: &CliContext) -> ExitCode {
    match execute(ctx, &args, &git_hook::default_invocation()) {
        Ok(code) => ExitCode::from(code),
        Err(e) => {
            ctx.err(&format!("{}\n", e.message));
            ExitCode::from(e.exit_code)
        }
    }
}
