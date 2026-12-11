//! Browser push subscriptions (`services/push.ts`, CONTRACT "Web Push"). Board-wide and keyed by the endpoint the push
//! service gave the browser: subscribing again with the same endpoint replaces its keys and kinds. A per-browser
//! setting, so no activity row and no bus event. The sender (web-push transport, VAPID) is another ticket.

use super::container::{Service, Services};
use super::context::ServiceContext;
use super::request_user::current_user;
use crate::errors::AwmError;
use crate::util::{new_id, now};
use awm_db::repo::push as repo;
use awm_shared::helpers::notify::{NotifyKind, PushSubscribeInput, PushSubscriptionInfo};

/// A stored subscription with its keys (for the sender only; never returned over the API).
pub use awm_db::rows::PushSubscriptionsRow as PushTarget;

/// Max length (UTF-16 units) of the stored `last_error`.
const ERROR_MAX: usize = 300;

#[derive(Clone)]
pub struct PushService {
    ctx: ServiceContext,
}

impl Service for PushService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
        }
    }
}

fn to_info(row: &PushTarget) -> Result<PushSubscriptionInfo, AwmError> {
    Ok(PushSubscriptionInfo {
        id: row.id.clone(),
        endpoint: row.endpoint.clone(),
        kinds: serde_json::from_str(&row.kinds).map_err(|e| {
            AwmError::Internal(format!("push_subscriptions {}: bad kinds: {e}", row.id))
        })?,
        created_at: row.created_at.clone(),
        updated_at: row.updated_at.clone(),
        last_success_at: row.last_success_at.clone(),
        last_error: row.last_error.clone(),
    })
}

/// JS `error.slice(0, 300)` (UTF-16 units).
fn slice_units(s: &str, max: usize) -> String {
    let mut out = String::new();
    let mut units = 0;
    for c in s.chars() {
        units += c.len_utf16();
        if units > max {
            break;
        }
        out.push(c);
    }
    out
}

impl PushService {
    /// Upserts by endpoint; returns the stored subscription. The kinds are de-duplicated (first occurrence wins).
    pub async fn subscribe(
        &self,
        input: &PushSubscribeInput,
    ) -> Result<PushSubscriptionInfo, AwmError> {
        let ts = now();
        let mut kinds: Vec<NotifyKind> = Vec::new();
        for k in &input.kinds {
            if !kinds.contains(k) {
                kinds.push(*k);
            }
        }
        let kinds_json =
            serde_json::to_string(&kinds).map_err(|e| AwmError::Internal(e.to_string()))?;
        let user_id = current_user().map(|u| u.id);
        let input = input.clone();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    repo::upsert(
                        tx.conn(),
                        &new_id(),
                        &input.endpoint,
                        &input.keys.p256dh,
                        &input.keys.auth,
                        &kinds_json,
                        user_id.as_deref(),
                        &ts,
                    )
                    .await?;
                    let row = repo::by_endpoint(tx.conn(), &input.endpoint)
                        .await?
                        .ok_or_else(|| {
                            AwmError::Internal("push subscription vanished after upsert".into())
                        })?;
                    to_info(&row)
                })
            })
            .await
    }

    /// Deletes the subscription; `false` when it was not stored.
    pub async fn unsubscribe(&self, endpoint: &str) -> Result<bool, AwmError> {
        let endpoint = endpoint.to_string();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move { Ok(repo::delete_by_endpoint(tx.conn(), &endpoint).await?) })
            })
            .await
    }

    pub async fn get(&self, endpoint: &str) -> Result<Option<PushSubscriptionInfo>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        repo::by_endpoint(&mut c, endpoint)
            .await?
            .map(|r| to_info(&r))
            .transpose()
    }

    /// The subscription with its keys; NotFound when unknown.
    pub async fn target(&self, endpoint: &str) -> Result<PushTarget, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        repo::by_endpoint(&mut c, endpoint)
            .await?
            .ok_or_else(|| AwmError::not_found("Push subscription", endpoint, None))
    }

    /// Anonymous subscriptions (no user) that want `kind`: the legacy board-wide path. A signed-in user's
    /// subscriptions get what the notification router sends them ([`Self::for_user`]); their `kinds` are ignored.
    pub async fn recipients(&self, kind: NotifyKind) -> Result<Vec<PushTarget>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Ok(repo::anonymous_for_kind(&mut c, kind.as_str()).await?)
    }

    /// The subscriptions of every active admin; with no active admin, every subscription without a user (a new
    /// device request, CONTRACT "Devices and forward-auth").
    pub async fn admin_targets(&self) -> Result<Vec<PushTarget>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let admins = repo::active_admin_ids(&mut c).await?;
        if admins.is_empty() {
            return Ok(repo::anonymous(&mut c).await?);
        }
        let mut out = Vec::new();
        for a in &admins {
            out.extend(repo::of_user(&mut c, a).await?);
        }
        Ok(out)
    }

    /// The subscriptions of one user (the router's push channel).
    pub async fn for_user(&self, user_id: &str) -> Result<Vec<PushTarget>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Ok(repo::of_user(&mut c, user_id).await?)
    }

    pub async fn record_success(&self, id: &str) -> Result<(), AwmError> {
        let (id, ts) = (id.to_string(), now());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move { Ok(repo::record_success(tx.conn(), &id, &ts).await?) })
            })
            .await
    }

    /// Records a failed send; `gone` (the push service answered 404 / 410) deletes the subscription.
    pub async fn record_failure(&self, id: &str, error: &str, gone: bool) -> Result<(), AwmError> {
        let (id, error) = (id.to_string(), slice_units(error, ERROR_MAX));
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    if gone {
                        repo::delete_by_id(tx.conn(), &id).await?;
                    } else {
                        repo::record_failure(tx.conn(), &id, &error).await?;
                    }
                    Ok(())
                })
            })
            .await
    }
}

#[cfg(test)]
mod tests;
