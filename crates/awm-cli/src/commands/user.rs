//! `awm user ...` (AWM-765; `cli/user-cmd.ts` and the `user` tree of `cli.ts`): users, project access, invites and
//! the user's email address, run on the database file directly, so they work without a running server and on a board
//! with authentication on. A command's outcome is its lines plus an exit code: 0 ok (stdout), 1 a domain error
//! (unknown user, taken name, last admin; stderr), 2 a usage or validation error (stderr).

use super::export::{CliServices, open_services};
use crate::client::{CliContext, CliError};
use awm_core::errors::AwmError;
use awm_core::services::Services;
use awm_core::services::access::AccessService;
use awm_core::services::context::Actor;
use awm_core::services::invites::InvitesService;
use awm_core::services::projects::ProjectsService;
use awm_core::services::users::UsersService;
use awm_shared::model_a::ProjectVisibility;
use awm_shared::model_d::{
    CreateInviteInput, CreateUserInput, PROJECT_MEMBER_ROLES, ProjectAccess, ProjectMemberRole,
    USER_ROLES, User, UserRole, UserTokenResult, normalize_email, validate_create_invite,
    validate_email_input, validate_user_name,
};
use serde::Serialize;
use serde::de::DeserializeOwned;
use std::path::PathBuf;
use std::process::ExitCode;

#[derive(clap::Args, Debug)]
#[command(
    about = "Manage the named users of the board (reads the database directly; CONTRACT \"Users\")",
    arg_required_else_help = true
)]
pub struct Args {
    #[command(subcommand)]
    pub command: Cmd,
}

const DB_HELP: &str = "SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)";
const URL_HELP: &str =
    "board URL for the login link (env AWM_PUBLIC_URL, default http://localhost:$AWM_PORT)";

#[derive(clap::Subcommand, Debug)]
pub enum Cmd {
    /// Add a user and print its token and login link (shown once)
    Add {
        /// user name (unique, case-insensitive)
        name: String,
        /// admin | member | viewer
        #[arg(long, default_value = "member")]
        role: String,
        /// email address for the email channel
        #[arg(long, value_name = "addr")]
        email: Option<String>,
        #[arg(long, help = URL_HELP)]
        url: Option<String>,
        #[arg(long, value_name = "path", help = DB_HELP)]
        db: Option<PathBuf>,
    },
    /// Create a single-use invite link (expires; shown once) for a new user
    Invite {
        /// admin | member | viewer
        #[arg(long, default_value = "member")]
        role: String,
        /// project(s) the new user joins (member role on each)
        #[arg(long, value_name = "name", num_args = 1..)]
        project: Vec<String>,
        /// address the invite is meant for (recorded; sent only by the running server)
        #[arg(long, value_name = "addr")]
        email: Option<String>,
        #[arg(
            long,
            help = "board URL for the link (env AWM_PUBLIC_URL, default http://localhost:$AWM_PORT)"
        )]
        url: Option<String>,
        #[arg(long, value_name = "path", help = DB_HELP)]
        db: Option<PathBuf>,
    },
    /// List the users (name, role, state)
    List {
        #[arg(long, value_name = "path", help = DB_HELP)]
        db: Option<PathBuf>,
    },
    /// Set a user's email address (`none` clears it)
    Email {
        /// user name
        name: String,
        /// email address, or none
        address: String,
        #[arg(long, value_name = "path", help = DB_HELP)]
        db: Option<PathBuf>,
    },
    /// Issue a new login link for a user (the old one and the user's sessions stop working)
    Link {
        /// user name
        name: String,
        #[arg(long, help = URL_HELP)]
        url: Option<String>,
        #[arg(long, value_name = "path", help = DB_HELP)]
        db: Option<PathBuf>,
    },
    /// Deactivate a user (the token is refused; the name stays in history)
    Deactivate {
        /// user name
        name: String,
        #[arg(long, value_name = "path", help = DB_HELP)]
        db: Option<PathBuf>,
    },
    /// Reactivate a user
    Activate {
        /// user name
        name: String,
        #[arg(long, value_name = "path", help = DB_HELP)]
        db: Option<PathBuf>,
    },
    /// Add a user to a project or change their project role (CONTRACT "Project access")
    Grant {
        /// user name
        name: String,
        /// project name
        project: String,
        /// member | owner
        #[arg(long, default_value = "member")]
        role: String,
        #[arg(long, value_name = "path", help = DB_HELP)]
        db: Option<PathBuf>,
    },
    /// Remove a user's membership of a project
    Revoke {
        /// user name
        name: String,
        /// project name
        project: String,
        #[arg(long, value_name = "path", help = DB_HELP)]
        db: Option<PathBuf>,
    },
    /// Show a project's visibility and members; --visibility switches it
    Access {
        /// project name
        project: String,
        /// open | restricted
        #[arg(long)]
        visibility: Option<String>,
        #[arg(long, value_name = "path", help = DB_HELP)]
        db: Option<PathBuf>,
    },
}

/// A user command's outcome: the lines to print and the exit code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserCmdResult {
    pub lines: Vec<String>,
    pub exit_code: u8,
}

fn ok(lines: Vec<String>) -> UserCmdResult {
    UserCmdResult {
        lines,
        exit_code: 0,
    }
}

fn usage(line: impl Into<String>) -> UserCmdResult {
    UserCmdResult {
        lines: vec![line.into()],
        exit_code: 2,
    }
}

/// zod `prettifyError` of one issue.
fn pretty(path: &str, message: impl std::fmt::Display) -> String {
    format!("✖ {message}\n  → at {path}")
}

/// The wire string of a lowercase enum (`admin`, `owner`, `open`).
fn wire<T: Serialize>(v: &T) -> String {
    serde_json::to_value(v)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

fn parse_enum<T: DeserializeOwned>(value: &str, what: &str, all: &[&str]) -> Result<T, String> {
    let v = value.trim().to_lowercase();
    if all.contains(&v.as_str()) {
        serde_json::from_value(serde_json::Value::String(v)).map_err(|e| e.to_string())
    } else {
        Err(format!("{what} must be one of: {}.", all.join(", ")))
    }
}

pub fn parse_role(value: &str) -> Result<UserRole, String> {
    parse_enum(value, "Role", USER_ROLES)
}

pub fn parse_project_role(value: &str) -> Result<ProjectMemberRole, String> {
    parse_enum(value, "Role", PROJECT_MEMBER_ROLES)
}

pub fn parse_visibility(value: &str) -> Result<ProjectVisibility, String> {
    parse_enum(value, "Visibility", &["open", "restricted"])
}

/// The user named `name` (case-insensitive, deactivated ones too); NotFound otherwise.
async fn by_name(users: &UsersService, name: &str) -> Result<User, AwmError> {
    let wanted = name.trim().to_lowercase();
    users
        .list()
        .await?
        .into_iter()
        .find(|u| u.name.to_lowercase() == wanted)
        .ok_or_else(|| AwmError::not_found("User", name, None))
}

/// The project named `name` (trimmed; the lookup is case-insensitive); NotFound otherwise.
async fn project_by_name(
    s: &Services,
    name: &str,
) -> Result<awm_shared::model_a::Project, AwmError> {
    s.get::<ProjectsService>()
        .get_by_name(name.trim())
        .await?
        .ok_or_else(|| AwmError::not_found("Project", name, None))
}

fn issued_lines(issued: &UserTokenResult, base_url: &str) -> Vec<String> {
    vec![
        format!("token: {}", issued.token),
        format!(
            "login link: {}{}",
            base_url.trim_end_matches('/'),
            issued.login_path
        ),
        "The token is shown only now; `awm user link <name>` issues a new one (the old one stops working).".into(),
    ]
}

fn access_lines(name: &str, access: &ProjectAccess) -> Vec<String> {
    let mut lines = vec![format!("{name}: {}", wire(&access.visibility))];
    lines.extend(access.members.iter().map(|m| {
        format!(
            "{}\t{}\t{}{}",
            m.user_name,
            wire(&m.role),
            wire(&m.user_role),
            if m.active { "" } else { " (deactivated)" }
        )
    }));
    lines
}

/// `awm user add <name> --role <r>`: creates the user and prints its token and login link.
pub async fn user_add(
    users: &UsersService,
    name: &str,
    role: UserRole,
    base_url: &str,
    email: Option<&str>,
) -> Result<UserCmdResult, AwmError> {
    if let Err(m) = validate_user_name(name) {
        return Ok(usage(pretty("name", m)));
    }
    let email = match email.map(str::trim) {
        Some(e) => {
            if let Err(m) = validate_email_input(e) {
                return Ok(usage(pretty("email", m)));
            }
            Some(normalize_email(e))
        }
        None => None,
    };
    let issued = users
        .create(CreateUserInput {
            name: name.to_string(),
            role,
            email,
        })
        .await?;
    let mut lines = vec![format!(
        "added {} ({}){}",
        issued.user.name,
        wire(&issued.user.role),
        issued
            .user
            .email
            .as_ref()
            .map_or(String::new(), |e| format!(" <{e}>"))
    )];
    lines.extend(issued_lines(&issued, base_url));
    Ok(ok(lines))
}

/// `awm user email <name> <addr|none>`: sets or clears (`none`) the user's email address.
pub async fn user_set_email(
    users: &UsersService,
    name: &str,
    address: &str,
) -> Result<UserCmdResult, AwmError> {
    let clear = ["none", "-", ""].contains(&address.trim().to_lowercase().as_str());
    let email = if clear {
        None
    } else if let Err(m) = validate_email_input(address) {
        return Ok(usage(pretty("email", m)));
    } else {
        Some(normalize_email(address))
    };
    let user = users
        .set_email(&by_name(users, name).await?.id, email)
        .await?;
    Ok(ok(vec![match &user.email {
        Some(e) => format!("{} email: {e}", user.name),
        None => format!("{} has no email", user.name),
    }]))
}

/// `awm user list`: one line per user (name, role, state, email).
pub async fn user_list(users: &UsersService) -> Result<UserCmdResult, AwmError> {
    let list = users.list().await?;
    if list.is_empty() {
        return Ok(ok(vec!["no users yet (`awm user add <name>`)".into()]));
    }
    Ok(ok(list
        .iter()
        .map(|u| {
            let state = match (&u.deactivated_at, &u.last_seen_at) {
                (Some(_), _) => "deactivated".to_string(),
                (None, Some(seen)) => format!("seen {seen}"),
                (None, None) => "never signed in".to_string(),
            };
            format!(
                "{}\t{}{}\t{state}{}",
                u.name,
                wire(&u.role),
                if u.is_bootstrap {
                    " (server token)"
                } else {
                    ""
                },
                u.email.as_ref().map_or(String::new(), |e| format!("\t{e}"))
            )
        })
        .collect()))
}

/// `awm user link <name>`: issues a new token (the old one stops working).
pub async fn user_link(
    users: &UsersService,
    name: &str,
    base_url: &str,
) -> Result<UserCmdResult, AwmError> {
    let issued = users.issue_token(&by_name(users, name).await?.id).await?;
    let mut lines = vec![format!("new login link for {}", issued.user.name)];
    lines.extend(issued_lines(&issued, base_url));
    Ok(ok(lines))
}

/// `awm user deactivate|activate <name>`.
pub async fn user_set_active(
    users: &UsersService,
    name: &str,
    active: bool,
) -> Result<UserCmdResult, AwmError> {
    let user = users
        .update(
            &by_name(users, name).await?.id,
            awm_shared::model_d::UpdateUserInput {
                name: None,
                role: None,
                active: Some(active),
                email: None,
            },
        )
        .await?;
    Ok(ok(vec![format!(
        "{} is {}",
        user.name,
        if active { "active" } else { "deactivated" }
    )]))
}

/// `awm user grant <name> <project> --role owner|member`: adds the user to the project or changes the role.
pub async fn user_grant(
    s: &Services,
    name: &str,
    project: &str,
    role: ProjectMemberRole,
) -> Result<UserCmdResult, AwmError> {
    let user = by_name(&s.get::<UsersService>(), name).await?;
    let p = project_by_name(s, project).await?;
    s.get::<AccessService>()
        .set_member(&p.id, &user.id, role, &Actor::default())
        .await?;
    Ok(ok(vec![format!(
        "granted {} {} on {}",
        user.name,
        wire(&role),
        p.name
    )]))
}

/// `awm user revoke <name> <project>`: removes the membership.
pub async fn user_revoke(
    s: &Services,
    name: &str,
    project: &str,
) -> Result<UserCmdResult, AwmError> {
    let user = by_name(&s.get::<UsersService>(), name).await?;
    let p = project_by_name(s, project).await?;
    s.get::<AccessService>()
        .remove_member(&p.id, &user.id, &Actor::default())
        .await?;
    Ok(ok(vec![format!("revoked {} from {}", user.name, p.name)]))
}

/// `awm user invite [--role r] [--project name...] [--email addr]`: creates a single-use invite (as the anonymous
/// owner) and prints the link, the only place the token appears.
pub async fn user_invite(
    s: &Services,
    role: UserRole,
    projects: &[String],
    email: Option<&str>,
    base_url: &str,
) -> Result<UserCmdResult, AwmError> {
    let mut found = Vec::new();
    for n in projects {
        found.push(project_by_name(s, n).await?);
    }
    let mut project_ids: Vec<String> = Vec::new();
    for p in &found {
        if !project_ids.contains(&p.id) {
            project_ids.push(p.id.clone());
        }
    }
    let input = CreateInviteInput {
        role,
        project_ids,
        email: email.map(str::to_string),
    };
    if let Err(m) = validate_create_invite(&input) {
        let path = if m.first_message().contains("email") {
            "email"
        } else {
            "projectIds"
        };
        return Ok(usage(pretty(path, m.first_message())));
    }
    let issued = s
        .get::<InvitesService>()
        .create(input, &Actor::default())
        .await?;
    let invite = &issued.invite;
    let scope = if projects.is_empty() {
        String::new()
    } else {
        let names: Vec<&str> = found.iter().map(|p| p.name.as_str()).collect();
        format!(" in {}", names.join(", "))
    };
    Ok(ok(vec![
        format!(
            "invite for {}{scope}{}, expires {}",
            wire(&invite.role),
            invite
                .email
                .as_ref()
                .map_or(String::new(), |e| format!(" ({e})")),
            invite.expires_at
        ),
        format!(
            "invite link: {}{}",
            base_url.trim_end_matches('/'),
            issued.link_path
        ),
    ]))
}

/// `awm user access <project> [--visibility open|restricted]`: optionally switches visibility, prints the members.
pub async fn user_access(
    s: &Services,
    project: &str,
    visibility: Option<ProjectVisibility>,
) -> Result<UserCmdResult, AwmError> {
    let p = project_by_name(s, project).await?;
    let access = s.get::<AccessService>();
    let result = match visibility {
        Some(v) => access.set_visibility(&p.id, v, &Actor::default()).await?,
        None => {
            let mut conn = s.ctx().db.pool().acquire().await?;
            access.get(&mut conn, &p.id, None).await?
        }
    };
    Ok(ok(access_lines(&p.name, &result)))
}

fn board_url(ctx: &CliContext, url: Option<String>) -> String {
    url.or_else(|| ctx.var("AWM_PUBLIC_URL").map(str::to_string))
        .unwrap_or_else(|| format!("http://localhost:{}", ctx.var("AWM_PORT").unwrap_or("4000")))
}

/// Runs one command on the database file; the lines go to stdout (exit 0) or stderr, the exit code is the outcome's.
async fn execute(ctx: &CliContext, cmd: Cmd) -> Result<UserCmdResult, CliError> {
    macro_rules! parse {
        ($e:expr) => {
            match $e {
                Ok(v) => v,
                Err(m) => return Ok(usage(m)),
            }
        };
    }
    let db = match &cmd {
        Cmd::Add { db, .. }
        | Cmd::Invite { db, .. }
        | Cmd::List { db }
        | Cmd::Email { db, .. }
        | Cmd::Link { db, .. }
        | Cmd::Deactivate { db, .. }
        | Cmd::Activate { db, .. }
        | Cmd::Grant { db, .. }
        | Cmd::Revoke { db, .. }
        | Cmd::Access { db, .. } => db.clone(),
    };
    // Flag errors (exit 2) come before the database is opened, as in Node.
    let role = match &cmd {
        Cmd::Add { role, .. } | Cmd::Invite { role, .. } => Some(parse!(parse_role(role))),
        _ => None,
    };
    let project_role = match &cmd {
        Cmd::Grant { role, .. } => Some(parse!(parse_project_role(role))),
        _ => None,
    };
    let visibility = match &cmd {
        Cmd::Access {
            visibility: Some(v),
            ..
        } => Some(parse!(parse_visibility(v))),
        _ => None,
    };
    let cs: CliServices = open_services(ctx, db).await?;
    let s = cs.svc.clone();
    let users = s.get::<UsersService>();
    let result = match cmd {
        Cmd::Add {
            name, email, url, ..
        } => {
            user_add(
                &users,
                &name,
                role.unwrap_or_default(),
                &board_url(ctx, url),
                email.as_deref(),
            )
            .await
        }
        Cmd::Invite {
            project,
            email,
            url,
            ..
        } => {
            user_invite(
                &s,
                role.unwrap_or_default(),
                &project,
                email.as_deref(),
                &board_url(ctx, url),
            )
            .await
        }
        Cmd::List { .. } => user_list(&users).await,
        Cmd::Email { name, address, .. } => user_set_email(&users, &name, &address).await,
        Cmd::Link { name, url, .. } => user_link(&users, &name, &board_url(ctx, url)).await,
        Cmd::Deactivate { name, .. } => user_set_active(&users, &name, false).await,
        Cmd::Activate { name, .. } => user_set_active(&users, &name, true).await,
        Cmd::Grant { name, project, .. } => {
            user_grant(&s, &name, &project, project_role.unwrap_or_default()).await
        }
        Cmd::Revoke { name, project, .. } => user_revoke(&s, &name, &project).await,
        Cmd::Access { project, .. } => user_access(&s, &project, visibility).await,
    };
    cs.finish().await;
    // A domain error (unknown user, taken name, last admin) prints and exits 1.
    Ok(result.unwrap_or_else(|e| UserCmdResult {
        lines: vec![e.to_string()],
        exit_code: 1,
    }))
}

pub async fn run(args: Args, ctx: &CliContext) -> ExitCode {
    match execute(ctx, args.command).await {
        Ok(r) => {
            for line in &r.lines {
                let text = format!("{line}\n");
                if r.exit_code == 0 {
                    ctx.out(&text);
                } else {
                    ctx.err(&text);
                }
            }
            ExitCode::from(r.exit_code)
        }
        Err(e) => {
            ctx.err(&format!("{}\n", e.message));
            ExitCode::from(e.exit_code)
        }
    }
}
