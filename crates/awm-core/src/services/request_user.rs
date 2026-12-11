//! The named user behind the current request (`services/request-user.ts`, CONTRACT "Users").
//!
//! The Node server keeps it in an `AsyncLocalStorage`; here it is a tokio task-local, so the services attribute human
//! writes (activity, note entries, messages, answers) without an extra parameter on every call. It follows the
//! request's own task (every `.await` of the handler future) but NOT a `tokio::spawn`: a spawned task starts with no
//! user, so pass the user in explicitly (`run_as_user` inside the spawned future) when background work must act as
//! the requester.

use awm_shared::model_d::UserRole;
use std::future::Future;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RequestUser {
    pub id: String,
    pub name: String,
    pub role: UserRole,
    /// Project ids this request may reach (OAuth token scopes, CONTRACT "Project access"); `None` = every project the
    /// user sees. Nothing sets it yet.
    pub project_scope: Option<Vec<String>>,
}

tokio::task_local! {
    static REQUEST_USER: Option<RequestUser>;
}

/// Runs `fut` with `user` as the request's user. The auth guard wraps every `/api` and `/mcp` request in it.
pub async fn run_as_user<F: Future>(user: Option<RequestUser>, fut: F) -> F::Output {
    REQUEST_USER.scope(user, fut).await
}

/// The request's user; `None` outside a request (sweeps, CLI) or for an anonymous one.
pub fn current_user() -> Option<RequestUser> {
    REQUEST_USER.try_with(Clone::clone).ok().flatten()
}

/// `(user_id, user_name)` of a row written by a human: the request's user when there is no agent (`agent_id` `None`),
/// `None`s otherwise (agents, sweeps, anonymous requests).
pub fn human_user_columns(agent_id: Option<&str>) -> (Option<String>, Option<String>) {
    match agent_id {
        Some(_) => (None, None),
        None => current_user().map_or((None, None), |u| (Some(u.id), Some(u.name))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn user() -> RequestUser {
        RequestUser {
            id: "u1".into(),
            name: "Karl".into(),
            role: UserRole::Member,
            project_scope: None,
        }
    }

    #[tokio::test]
    async fn the_user_is_visible_inside_and_gone_outside() {
        assert_eq!(current_user(), None);
        run_as_user(Some(user()), async {
            tokio::task::yield_now().await;
            assert_eq!(current_user(), Some(user()));
            assert_eq!(
                human_user_columns(None),
                (Some("u1".into()), Some("Karl".into()))
            );
            assert_eq!(human_user_columns(Some("a1")), (None, None));
        })
        .await;
        assert_eq!(current_user(), None);
        assert_eq!(human_user_columns(None), (None, None));
    }

    #[tokio::test]
    async fn a_spawned_task_has_no_user() {
        run_as_user(Some(user()), async {
            assert_eq!(tokio::spawn(async { current_user() }).await.unwrap(), None);
        })
        .await;
    }
}
