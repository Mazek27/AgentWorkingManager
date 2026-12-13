//! REST routes of `me` (`http/routes/me.ts`): the signed-in user's email, notification feed and settings (CONTRACT
//! "Watchers and notifications"). Viewers may use them (personal settings); an anonymous request gets 409.
//! The tests of every group of AWM-745 (me, users, invites, config, meta, push, mail, webhooks, github) are in
//! `me/tests.rs`.

use crate::AppState;
use crate::errors::ApiError;
use crate::runtimes::parse_query_nums;
use crate::validate::parse_body;
use awm_core::errors::AwmError;
use awm_core::services::notifications::{FeedQuery, NotificationsService};
use awm_core::services::request_user::current_user;
use awm_core::services::users::{UsersService, mask_user};
use awm_shared::helpers::notify::{
    MARK_NOTIFICATIONS_READ_MAX, MarkNotificationsReadInput, MyNotificationSettings,
    NOTIFICATION_FEED_LIMIT_MAX, NotificationFeed, NotificationSettings, NotifyKind,
    ProjectNotificationOverride, UnreadCount, kind_allows_channel, notify_kind_meta,
};
use awm_shared::model_d::{SetMyEmailInput, User, normalize_email, validate_set_my_email};
use axum::extract::{Path, Request, State};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use std::sync::Arc;

fn user_id() -> Result<String, ApiError> {
    current_user()
        .map(|u| u.id)
        .ok_or_else(|| AwmError::Conflict("Notifications need a signed-in user".into()).into())
}

fn invalid(msg: String) -> ApiError {
    ApiError::Validation(vec![awm_shared::errors::Issue::custom(Vec::new(), msg)])
}

/// `PUT /api/me/email`: null clears it.
async fn set_email(State(app): State<Arc<AppState>>, req: Request) -> Result<Json<User>, ApiError> {
    let id = user_id()?;
    let SetMyEmailInput { email } = parse_body(req, validate_set_my_email).await?;
    let user = app
        .services
        .get::<UsersService>()
        .set_email(&id, email.as_deref().map(normalize_email))
        .await?;
    Ok(Json(mask_user(user, current_user().as_ref())))
}

#[derive(Deserialize, schemars::JsonSchema)]
struct FeedParams {
    unread: Option<String>,
    limit: Option<i64>,
    before: Option<String>,
    kind: Option<NotifyKind>,
}

/// `z.stringbool()`.
fn string_bool(s: &str) -> Result<bool, ApiError> {
    match s.to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" | "on" | "y" | "enabled" => Ok(true),
        "false" | "0" | "no" | "off" | "n" | "disabled" => Ok(false),
        _ => Err(invalid(
            "Invalid option: expected one of \"true\"|\"1\"|\"yes\"|\"on\"|\"y\"|\"enabled\"|\"false\"|\"0\"|\"no\"|\"off\"|\"n\"|\"disabled\" at unread".into(),
        )),
    }
}

async fn feed(
    State(app): State<Arc<AppState>>,
    req: Request,
) -> Result<Json<NotificationFeed>, ApiError> {
    let id = user_id()?;
    let p: FeedParams = parse_query_nums(req.uri().query(), &["limit"], |_| Ok(()))?;
    let limit = p.limit.unwrap_or(50);
    if !(1..=i64::from(NOTIFICATION_FEED_LIMIT_MAX)).contains(&limit) {
        return Err(invalid(format!(
            "Too big: expected number to be <={NOTIFICATION_FEED_LIMIT_MAX} at limit"
        )));
    }
    let q = FeedQuery {
        unread: p
            .unread
            .as_deref()
            .map(string_bool)
            .transpose()?
            .unwrap_or(false),
        kind: p.kind,
        limit: Some(limit),
        before: p.before,
    };
    Ok(Json(
        app.services
            .get::<NotificationsService>()
            .feed(&id, &q)
            .await?,
    ))
}

async fn unread_count(State(app): State<Arc<AppState>>) -> Result<Json<UnreadCount>, ApiError> {
    let id = user_id()?;
    let unread_count = app
        .services
        .get::<NotificationsService>()
        .unread_count(&id)
        .await?;
    Ok(Json(UnreadCount { unread_count }))
}

fn check_read(v: &MarkNotificationsReadInput) -> awm_shared::issues::Check {
    use awm_shared::issues::{Acc, At, arr_len, custom, str_len};
    match v {
        MarkNotificationsReadInput::Ids { ids } => {
            let mut acc = Acc::new();
            acc.add("ids", arr_len(ids.len(), 1, MARK_NOTIFICATIONS_READ_MAX));
            for (i, id) in ids.iter().enumerate() {
                acc.add(
                    "ids",
                    str_len(id.chars().count(), 1, usize::MAX).at(i as u64),
                );
            }
            acc.finish()
        }
        MarkNotificationsReadInput::All { all } => {
            if *all {
                Ok(())
            } else {
                Err::<(), _>(custom("Invalid input: expected true")).at("all")
            }
        }
    }
}

async fn mark_read(
    State(app): State<Arc<AppState>>,
    req: Request,
) -> Result<Json<UnreadCount>, ApiError> {
    let id = user_id()?;
    let input = parse_body(req, check_read).await?;
    Ok(Json(
        app.services
            .get::<NotificationsService>()
            .mark_read(&id, &input)
            .await?,
    ))
}

/// The wire name of a serde enum.
fn wire<T: serde::Serialize>(v: &T) -> String {
    serde_json::to_value(v)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

/// A channel a kind does not allow is rejected (`NotificationSettingsSchema`); channels are de-duplicated.
fn check_kinds(s: &mut NotificationSettings) -> Result<(), String> {
    for (kind, setting) in &mut s.kinds {
        let mut seen = Vec::new();
        setting.channels.retain(|c| {
            let fresh = !seen.contains(c);
            seen.push(*c);
            fresh
        });
        let Some(allowed) = notify_kind_meta(*kind).allowed_channels else {
            continue;
        };
        if let Some(bad) = setting
            .channels
            .iter()
            .find(|c| !kind_allows_channel(*kind, **c))
        {
            let list: Vec<String> = allowed.iter().map(wire).collect();
            return Err(format!(
                "{} only allows {} (got {}) at kinds.{}.channels",
                kind.as_str(),
                list.join(", "),
                wire(bad),
                kind.as_str()
            ));
        }
    }
    Ok(())
}

async fn get_settings(
    State(app): State<Arc<AppState>>,
) -> Result<Json<MyNotificationSettings>, ApiError> {
    let id = user_id()?;
    Ok(Json(
        app.services
            .get::<NotificationsService>()
            .get_settings(&id)
            .await?,
    ))
}

async fn put_settings(
    State(app): State<Arc<AppState>>,
    req: Request,
) -> Result<Json<MyNotificationSettings>, ApiError> {
    let id = user_id()?;
    let mut s: NotificationSettings = parse_body(req, |_| Ok(())).await?;
    check_kinds(&mut s).map_err(invalid)?;
    Ok(Json(
        app.services
            .get::<NotificationsService>()
            .set_global(&id, &s)
            .await?,
    ))
}

async fn put_override(
    State(app): State<Arc<AppState>>,
    Path(project_id): Path<String>,
    req: Request,
) -> Result<Json<MyNotificationSettings>, ApiError> {
    let id = user_id()?;
    let mut o: ProjectNotificationOverride = parse_body(req, |_| Ok(())).await?;
    let mut s = NotificationSettings {
        kinds: std::mem::take(&mut o.kinds),
    };
    check_kinds(&mut s).map_err(invalid)?;
    o.kinds = s.kinds;
    Ok(Json(
        app.services
            .get::<NotificationsService>()
            .set_project_override(&id, &project_id, &o)
            .await?,
    ))
}

async fn delete_override(
    State(app): State<Arc<AppState>>,
    Path(project_id): Path<String>,
) -> Result<Json<MyNotificationSettings>, ApiError> {
    let id = user_id()?;
    Ok(Json(
        app.services
            .get::<NotificationsService>()
            .delete_project_override(&id, &project_id)
            .await?,
    ))
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/me/email", put(set_email))
        .route("/api/me/notifications", get(feed))
        .route("/api/me/notifications/unread-count", get(unread_count))
        .route("/api/me/notifications/read", post(mark_read))
        .route(
            "/api/me/notification-settings",
            get(get_settings).put(put_settings),
        )
        .route(
            "/api/me/notification-settings/projects/{project_id}",
            put(put_override).delete(delete_override),
        )
}

#[cfg(test)]
mod tests;
