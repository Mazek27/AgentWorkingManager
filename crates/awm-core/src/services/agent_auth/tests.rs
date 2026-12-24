//! Ported from `agent-auth.test.ts`: register issue / keep / withhold / rotate (`AgentsService::register`,
//! `rotate_secret`), `verify` / `enforce` and the audit log. Not ported: the two `agent secrets` cases (secret shape,
//! hash, constant-time compare, credential splitting): `agent_credentials.rs` has them as unit tests
//! (`hashes_like_node_and_verifies`, `generated_secrets_have_the_documented_shape`, `credentials_split_at_the_first_dot`).

use super::*;
use crate::events::EventBus;
use crate::log::{Format, Level, LoggerConfig};
use crate::services::agent_credentials::{
    AgentRequestContext, CredentialSource, agent_credential_of, hash_agent_secret,
    run_with_agent_request,
};
use crate::services::agents::{
    AGENT_SECRET_ROTATE_AFTER_MS, AgentsConfig, RegisterOptions, RegisterResult,
};
use crate::services::context::ServiceContext;
use crate::services::request_user::{RequestUser, run_as_user};
use crate::util::iso;
use awm_db::Db;
use awm_shared::model_b::{AgentCredentialState, RegisterAgentInput};
use awm_shared::model_d::{ServerEvent, UserRole};
use chrono::Utc;
use std::sync::atomic::{AtomicI64, Ordering};

struct Fx {
    ctx: ServiceContext,
    agents: Arc<AgentsService>,
    auth: Arc<AgentAuthService>,
    lines: Arc<Mutex<Vec<Value>>>,
    outcomes: Arc<Mutex<Vec<AgentAuthOutcome>>>,
    clock: Arc<AtomicI64>,
}

async fn fx_with(mode: AgentAuthMode, rotate_after: Option<i64>) -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let lines = Arc::new(Mutex::new(Vec::new()));
    let l = lines.clone();
    let log = Logger::with_sink(
        LoggerConfig {
            level: Level::Debug,
            format: Format::Json,
            colors: false,
        },
        move |_, line| {
            let mut v: Value = serde_json::from_str(line).unwrap();
            for k in ["time", "level", "subsystem"] {
                v.as_object_mut().unwrap().remove(k);
            }
            l.lock().unwrap().push(v);
        },
    );
    let clock = Arc::new(AtomicI64::new(1_000_000));
    let c = clock.clone();
    let services = Services::new(ctx.clone())
        .with_config(AgentAuthConfig {
            mode: Some(mode),
            log: Some(log),
            now: Some(Arc::new(move || c.load(Ordering::SeqCst))),
        })
        .with_config(AgentsConfig {
            secret_rotate_after_ms: rotate_after,
            ..AgentsConfig::default()
        })
        .start();
    let auth = services.get::<AgentAuthService>();
    let outcomes = Arc::new(Mutex::new(Vec::new()));
    let o = outcomes.clone();
    // the unsubscribe function is dropped on purpose: the listener lives as long as the service
    let _ = auth.on_outcome(move |x| o.lock().unwrap().push(x));
    Fx {
        agents: services.get::<AgentsService>(),
        auth,
        ctx,
        lines,
        outcomes,
        clock,
    }
}

async fn fx(mode: AgentAuthMode) -> Fx {
    fx_with(mode, None).await
}

fn cred(
    agent_id: Option<&str>,
    secret: &str,
    source: CredentialSource,
) -> PresentedAgentCredential {
    PresentedAgentCredential {
        agent_id: agent_id.map(Into::into),
        secret: secret.into(),
        source,
    }
}

fn request(credentials: Vec<PresentedAgentCredential>) -> AgentRequestContext {
    AgentRequestContext {
        credentials,
        ip: Some("10.0.0.7".into()),
    }
}

fn input() -> RegisterAgentInput {
    serde_json::from_value(json!({"name": "a1", "project": "demo"})).unwrap()
}

impl Fx {
    async fn sql(&self, q: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(q))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn register(&self, creds: Vec<PresentedAgentCredential>) -> RegisterResult {
        self.register_with(creds, RegisterOptions::default()).await
    }

    async fn register_with(
        &self,
        creds: Vec<PresentedAgentCredential>,
        opts: RegisterOptions,
    ) -> RegisterResult {
        run_with_agent_request(request(creds), self.agents.register(input(), opts))
            .await
            .unwrap()
    }

    async fn stored_hash(&self, id: &str) -> Option<String> {
        self.agents.secret_hash_of(id).await.unwrap()
    }

    async fn seen_ago(&self, id: &str, ms: i64) {
        self.sql(&format!(
            "UPDATE agents SET last_seen_at = '{}' WHERE id = '{id}'",
            iso(Utc::now() - chrono::Duration::milliseconds(ms))
        ))
        .await;
    }

    async fn verify(
        &self,
        id: &str,
        creds: Vec<PresentedAgentCredential>,
        extra: &[PresentedAgentCredential],
    ) -> Option<AgentAuthOutcome> {
        run_with_agent_request(request(creds), self.auth.verify(id, &wh(), extra))
            .await
            .unwrap()
    }

    async fn enforce(
        &self,
        id: &str,
        creds: Vec<PresentedAgentCredential>,
    ) -> Result<Option<AgentAuthOutcome>, AwmError> {
        run_with_agent_request(request(creds), self.auth.enforce(id, &wh(), &[])).await
    }
}

fn wh() -> AgentAuthWhere {
    AgentAuthWhere {
        transport: Transport::Rest,
        route: "POST /api/tasks/x/claim".into(),
    }
}

// Ported from agent-auth.test.ts "issues a secret to a new agent, keeps it with proof, withholds it from a live agent without proof"
#[tokio::test]
async fn issues_to_a_new_agent_keeps_with_proof_withholds_without() {
    let f = fx(AgentAuthMode::Warn).await;
    let first = f.register(vec![]).await;
    assert_eq!(first.credential, AgentCredentialState::Issued);
    let secret = first.secret.clone().unwrap();
    assert_eq!(secret.len(), 22);
    assert!(
        secret
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    );
    let id = first.agent.id.clone();
    let stored = f.stored_hash(&id).await.unwrap();
    assert_eq!(stored, hash_agent_secret(&secret));
    // never on the Agent object
    assert!(
        serde_json::to_value(&first.agent)
            .unwrap()
            .get("secretHash")
            .is_none()
    );
    let got = f.agents.get(&id).await.unwrap().unwrap();
    assert!(
        serde_json::to_value(got)
            .unwrap()
            .get("secretHash")
            .is_none()
    );
    let list = serde_json::to_string(&f.agents.list(None, false).await.unwrap()).unwrap();
    assert!(!list.contains(&stored));

    for creds in [
        vec![cred(None, &secret, CredentialSource::Header)],
        vec![cred(Some(&id), &secret, CredentialSource::AgentHeader)],
        vec![cred(Some(&id), &secret, CredentialSource::Bearer)],
    ] {
        let kept = f.register(creds).await;
        assert_eq!(kept.credential, AgentCredentialState::Kept);
        assert_eq!(kept.secret, None);
    }
    // no proof, a wrong secret, or the secret presented for another agent: withheld, the stored hash is unchanged
    for creds in [
        vec![],
        vec![cred(None, "wrong", CredentialSource::Header)],
        vec![cred(Some("other"), &secret, CredentialSource::Bearer)],
    ] {
        let r = f.register(creds).await;
        assert_eq!(r.credential, AgentCredentialState::Withheld);
        assert_eq!(r.secret, None);
    }
    assert_eq!(f.stored_hash(&id).await.unwrap(), stored);
}

// Ported from agent-auth.test.ts "rotates the secret only of an agent silent for longer than the rotation threshold (default 60 min)"
#[tokio::test]
async fn rotates_only_an_agent_silent_past_the_default_threshold() {
    let f = fx(AgentAuthMode::Warn).await;
    assert_eq!(
        f.agents.secret_rotate_after_ms(),
        AGENT_SECRET_ROTATE_AFTER_MS
    );
    let first = f.register(vec![]).await;
    let id = first.agent.id.clone();
    // silent past the threshold: a new secret, the old one stops working
    f.seen_ago(&id, AGENT_SECRET_ROTATE_AFTER_MS + 60_000).await;
    let rotated = f.register(vec![]).await;
    assert_eq!(rotated.credential, AgentCredentialState::Issued);
    assert_ne!(rotated.secret, first.secret);
    assert_eq!(
        f.stored_hash(&id).await.unwrap(),
        hash_agent_secret(rotated.secret.as_deref().unwrap())
    );
    // canRotate lets a live agent rotate
    let opts = RegisterOptions {
        can_rotate: Some(Arc::new(|_| true)),
    };
    let r = f.register_with(vec![], opts).await;
    assert_eq!(r.credential, AgentCredentialState::Issued);
}

// Ported from agent-auth.test.ts "withholds the secret of a stale or removed agent that is not silent past the threshold (AWM-534)"
#[tokio::test]
async fn withholds_the_secret_of_a_stale_or_removed_agent_that_is_not_silent_past_the_threshold() {
    let f = fx(AgentAuthMode::Warn).await;
    let first = f.register(vec![]).await;
    let secret = first.secret.clone().unwrap();
    let id = first.agent.id.clone();
    let stored = f.stored_hash(&id).await;
    // An orchestrator waiting 20 min on its implementer: idle-removed (cleanup), then marked stale.
    let ago = |min: i64| iso(Utc::now() - chrono::Duration::minutes(min));
    f.sql(&format!(
        "UPDATE agents SET last_seen_at = '{}', stale_at = '{}', removed_at = '{}' WHERE id = '{id}'",
        ago(20),
        ago(5),
        ago(11)
    ))
    .await;
    let r = f.register(vec![]).await;
    assert_eq!(
        (r.credential, r.secret),
        (AgentCredentialState::Withheld, None)
    );
    assert_eq!(f.stored_hash(&id).await, stored);
    // the re-register still restores and un-marks it; its own secret keeps working (kept)
    let a = f.agents.get(&id).await.unwrap().unwrap();
    assert_eq!((a.stale_at, a.removed_at), (None, None));
    let r = f
        .register(vec![cred(None, &secret, CredentialSource::Header)])
        .await;
    assert_eq!(r.credential, AgentCredentialState::Kept);
    // removed after its last task was done, re-registering right away (e.g. /awm:awm-update): withheld as well
    f.sql(&format!(
        "UPDATE agents SET removed_at = '{}' WHERE id = '{id}'",
        iso(Utc::now())
    ))
    .await;
    assert_eq!(
        f.register(vec![]).await.credential,
        AgentCredentialState::Withheld
    );
    assert_eq!(f.stored_hash(&id).await, stored);
}

// Ported from agent-auth.test.ts "secretRotateAfterMs: a custom threshold, <= 0 never rotates on silence"
#[tokio::test]
async fn a_custom_rotation_threshold_and_zero_never_rotates_on_silence() {
    for (after, expected) in [
        (5 * 60_000, AgentCredentialState::Issued),
        (0, AgentCredentialState::Withheld),
    ] {
        let f = fx_with(AgentAuthMode::Warn, Some(after)).await;
        let id = f.register(vec![]).await.agent.id;
        f.seen_ago(&id, 10 * 60_000).await;
        assert_eq!(f.register(vec![]).await.credential, expected);
    }
}

// Ported from agent-auth.test.ts "issues a secret to a legacy agent (none stored yet)"
#[tokio::test]
async fn issues_a_secret_to_a_legacy_agent() {
    let f = fx(AgentAuthMode::Warn).await;
    let id = f.register(vec![]).await.agent.id;
    f.sql(&format!(
        "UPDATE agents SET secret_hash = NULL WHERE id = '{id}'"
    ))
    .await;
    assert_eq!(
        f.register(vec![]).await.credential,
        AgentCredentialState::Issued
    );
}

// Ported from agent-auth.test.ts "rotateSecret issues a new one and 404s an unknown agent"
#[tokio::test]
async fn rotate_secret_issues_a_new_one_and_404s_an_unknown_agent() {
    let f = fx(AgentAuthMode::Warn).await;
    let first = f.register(vec![]).await;
    let next = f.agents.rotate_secret(&first.agent.id).await.unwrap();
    assert_eq!(next.len(), 22);
    assert_ne!(Some(&next), first.secret.as_ref());
    assert_eq!(
        f.stored_hash(&first.agent.id).await.unwrap(),
        hash_agent_secret(&next)
    );
    match f.agents.rotate_secret("nope").await {
        Err(AwmError::NotFound(m)) => assert_eq!(m, "Agent not found: nope"),
        other => panic!("expected NotFound, got {other:?}"),
    }
}

// Ported from agent-auth.test.ts "outcomes ok / missing / mismatch / legacy; unknown agents are not verified"
#[tokio::test]
async fn verify_outcomes_ok_missing_mismatch_legacy_and_unknown_agents() {
    use AgentAuthOutcome::*;
    let f = fx(AgentAuthMode::Warn).await;
    let r = f.register(vec![]).await;
    let (id, secret) = (r.agent.id.clone(), r.secret.unwrap());
    let hdr = |s: &str| cred(None, s, CredentialSource::Header);
    assert_eq!(f.verify(&id, vec![hdr(&secret)], &[]).await, Some(Ok));
    let arg = [cred(Some(&id), &secret, CredentialSource::Argument)];
    assert_eq!(f.verify(&id, vec![], &arg).await, Some(Ok));
    assert_eq!(f.verify(&id, vec![], &[]).await, Some(Missing));
    // a credential for another agent is not one for this agent
    let other = cred(Some("other"), &secret, CredentialSource::AgentHeader);
    assert_eq!(f.verify(&id, vec![other], &[]).await, Some(Missing));
    assert_eq!(f.verify(&id, vec![hdr("nope")], &[]).await, Some(Mismatch));
    // one valid candidate among others is enough
    let both = vec![
        hdr("nope"),
        cred(Some(&id), &secret, CredentialSource::Bearer),
    ];
    assert_eq!(f.verify(&id, both, &[]).await, Some(Ok));
    f.sql(&format!(
        "UPDATE agents SET secret_hash = NULL WHERE id = '{id}'"
    ))
    .await;
    assert_eq!(f.verify(&id, vec![hdr(&secret)], &[]).await, Some(Legacy));
    assert_eq!(f.verify("unknown", vec![], &[]).await, None);
    assert_eq!(
        *f.outcomes.lock().unwrap(),
        vec![Ok, Ok, Missing, Missing, Mismatch, Ok, Legacy]
    );
}

// Ported from agent-auth.test.ts "off verifies nothing; warn never throws; on throws ForbiddenError for every outcome but ok"
#[tokio::test]
async fn off_verifies_nothing_warn_never_fails_on_fails_for_every_outcome_but_ok() {
    use AgentAuthOutcome::*;
    for mode in [AgentAuthMode::Off, AgentAuthMode::Warn, AgentAuthMode::On] {
        let f = fx(mode).await;
        let r = f.register(vec![]).await;
        let (id, secret) = (r.agent.id.clone(), r.secret.unwrap());
        assert_eq!(f.auth.mode(), mode);
        let off = mode == AgentAuthMode::Off;
        let pick = |o| if off { None } else { Some(o) };
        let good = vec![cred(None, &secret, CredentialSource::Header)];
        assert_eq!(f.enforce(&id, good).await.unwrap(), pick(Ok));
        let bad = || vec![cred(None, "x", CredentialSource::Header)];
        if mode == AgentAuthMode::On {
            let remedy = AGENT_AUTH_REMEDY;
            match f.enforce(&id, vec![]).await {
                Err(AwmError::Forbidden(m)) => assert_eq!(
                    m,
                    format!("Forbidden: agent credential required for {id}: {remedy}")
                ),
                other => panic!("expected Forbidden, got {other:?}"),
            }
            match f.enforce(&id, bad()).await {
                Err(AwmError::Forbidden(m)) => assert_eq!(
                    m,
                    format!("Forbidden: invalid agent credential for {id}: {remedy}")
                ),
                other => panic!("expected Forbidden, got {other:?}"),
            }
        } else {
            assert_eq!(f.enforce(&id, vec![]).await.unwrap(), pick(Missing));
            assert_eq!(f.enforce(&id, bad()).await.unwrap(), pick(Mismatch));
        }
        if off {
            assert!(f.outcomes.lock().unwrap().is_empty());
        }
    }
}

// Ported from agent-auth.test.ts "logs a non-ok outcome once per agent + outcome per 10 minutes, with ip, user and route; never the secret"
#[tokio::test]
async fn logs_a_non_ok_outcome_once_per_agent_and_outcome_per_window_without_the_secret() {
    let f = fx(AgentAuthMode::Warn).await;
    f.clock.store(5_000_000, Ordering::SeqCst);
    let r = f.register(vec![]).await;
    let (id, secret) = (r.agent.id.clone(), r.secret.unwrap());
    let user = RequestUser {
        id: "u1".into(),
        name: "Ola".into(),
        role: UserRole::Member,
        project_scope: None,
    };
    let call = |creds: Vec<PresentedAgentCredential>| {
        let (f, id, user) = (&f, id.clone(), user.clone());
        async move {
            run_as_user(Some(user), f.verify(&id, creds, &[])).await;
        }
    };
    call(vec![]).await;
    call(vec![]).await;
    call(vec![cred(
        None,
        &format!("{secret}x"),
        CredentialSource::Header,
    )])
    .await;
    call(vec![cred(None, &secret, CredentialSource::Header)]).await;
    let record = |outcome: &str| {
        json!({
            "msg": format!("agent credential {outcome}"),
            "agentId": id,
            "agentName": "a1",
            "outcome": outcome,
            "transport": "rest",
            "route": "POST /api/tasks/x/claim",
            "ip": "10.0.0.7",
            "user": "Ola",
            "mode": "warn",
        })
    };
    assert_eq!(
        *f.lines.lock().unwrap(),
        vec![record("missing"), record("mismatch")]
    );
    f.clock
        .fetch_add(AGENT_AUTH_LOG_WINDOW_MS, Ordering::SeqCst);
    call(vec![]).await;
    assert_eq!(f.lines.lock().unwrap().len(), 3);
    assert!(
        !serde_json::to_string(&*f.lines.lock().unwrap())
            .unwrap()
            .contains(&secret)
    );
    // the compound credential helper is the documented form of what the agent presents
    assert_eq!(agent_credential_of(&id, &secret), format!("{id}.{secret}"));
}
