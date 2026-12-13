//! Ported from `mail/config.test.ts`, `mail/templates.test.ts` and `mail/transport.test.ts`, plus the SMTP transport
//! against a throwaway SMTP receiver on a free 127.0.0.1 port (no outside mail server is ever contacted) and the
//! byte-for-byte comparison of the templates with what Node renders (`golden/mail-templates.json`, recorded by
//! `golden/mail-templates-record.mjs`; never hand-edited, never re-recorded to make Rust pass).

mod smtp_receiver;

use awm_integrations::mail::config::{
    DEFAULT_MAIL_FROM, MailConfig, parse_mail_config, redacted_summary,
};
use awm_integrations::mail::templates::{
    MAIL_ITEM_CAP, MailContext, render_digest_mail, render_notification_mail, render_test_mail,
};
use awm_integrations::mail::transport::{MailMessage, MailTransport, SmtpTransport};
use awm_shared::model_d::{MailNotificationItem, ProjectDigest};
use serde_json::{Value, json};
use smtp_receiver::{Reply, receiver};

fn env_of(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
    let m: Vec<(String, String)> = pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    move |k| m.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone())
}

fn cfg(pairs: &[(&str, &str)]) -> Result<Option<MailConfig>, String> {
    parse_mail_config(&env_of(pairs))
}

// config.test.ts "is null when unset or empty"
#[test]
fn config_is_null_when_unset_or_empty() {
    assert_eq!(cfg(&[]), Ok(None));
    assert_eq!(cfg(&[("AWM_SMTP_URL", "  ")]), Ok(None));
}

// "defaults ports and from"
#[test]
fn config_defaults_ports_and_from() {
    assert_eq!(
        cfg(&[("AWM_SMTP_URL", "smtp://mail.example.com")]),
        Ok(Some(MailConfig {
            host: "mail.example.com".into(),
            port: 587,
            secure: false,
            user: None,
            pass: None,
            from: DEFAULT_MAIL_FROM.into(),
        }))
    );
    let s = cfg(&[
        ("AWM_SMTP_URL", "smtps://mail.example.com"),
        ("AWM_MAIL_FROM", "Board <b@x.io>"),
    ])
    .unwrap()
    .unwrap();
    assert!(s.secure);
    assert_eq!((s.port, s.from.as_str()), (465, "Board <b@x.io>"));
}

// "takes an explicit port and decodes credentials"
#[test]
fn config_takes_an_explicit_port_and_decodes_credentials() {
    let c = cfg(&[("AWM_SMTP_URL", "smtp://us%40er:p%3Ass%2Fw@h.io:2525")])
        .unwrap()
        .unwrap();
    assert_eq!(c.host, "h.io");
    assert_eq!(c.port, 2525);
    assert_eq!(c.user.as_deref(), Some("us@er"));
    assert_eq!(c.pass.as_deref(), Some("p:ss/w"));
    assert_eq!(redacted_summary(&c), "h.io:2525");
}

// "rejects bad values without echoing the password"
#[test]
fn config_rejects_bad_values_without_echoing_the_password() {
    for url in [
        "http://u:secretpw@h.io",
        "smtp://u:secretpw@h.io:99999",
        "smtp://u:secretpw@h.io:0",
        "not a url secretpw",
        "smtp://u:%E0%A4%A@h.io",
        "smtp://u:%@h.io",
    ] {
        let msg = cfg(&[("AWM_SMTP_URL", url)]).expect_err(url);
        assert!(msg.contains("AWM_SMTP_URL"), "{url}: {msg}");
        assert!(!msg.contains("secretpw"), "{url}: {msg}");
    }
}

// "rejects a multi-line from"
#[test]
fn config_rejects_a_multi_line_from() {
    let msg = cfg(&[
        ("AWM_SMTP_URL", "smtp://h.io"),
        ("AWM_MAIL_FROM", "a\r\nBcc: x"),
    ])
    .unwrap_err();
    assert!(msg.contains("AWM_MAIL_FROM"));
}

fn ctx() -> MailContext {
    MailContext {
        public_url: "https://awm.example.com".into(),
    }
}

fn item(n: usize, over: Value) -> MailNotificationItem {
    let mut v = json!({
        "title": format!("Task {n}"), "body": format!("body {n}"), "url": format!("/tasks/t{n}"),
        "kind": "done", "reason": "watching", "projectName": "Proj", "actorName": "Ann"
    });
    v.as_object_mut()
        .unwrap()
        .extend(over.as_object().unwrap().clone());
    serde_json::from_value(v).unwrap()
}

// templates.test.ts "single item: subject is the title, absolute link, footer"
#[test]
fn notification_single_item() {
    let m = render_notification_mail(&[item(1, json!({}))], &ctx());
    assert_eq!(m.subject, "AWM: Task 1");
    assert!(m.html.contains("href=\"https://awm.example.com/tasks/t1\""));
    assert!(
        m.html
            .contains("href=\"https://awm.example.com/settings/notifications\"")
    );
    assert!(m.text.contains("https://awm.example.com/tasks/t1"));
    assert!(!m.html.to_lowercase().contains("<img"));
}

// "escapes user text and drops non-path urls"
#[test]
fn notification_escapes_user_text_and_drops_non_path_urls() {
    let m = render_notification_mail(
        &[item(
            1,
            json!({"title": "<script>alert(1)</script>", "body": "\"x\" & <b>", "url": "javascript:alert(1)"}),
        )],
        &ctx(),
    );
    assert!(!m.html.contains("<script>"));
    assert!(m.html.contains("&lt;script&gt;"));
    assert!(m.html.contains("&amp;"));
    assert!(!m.html.contains("javascript:"));
    let evil = render_notification_mail(&[item(1, json!({"url": "//evil.io/x"}))], &ctx());
    assert!(!evil.html.contains("evil.io"));
}

// "strips CR/LF from the subject and caps it"
#[test]
fn notification_subject_is_one_line_and_capped() {
    let m = render_notification_mail(&[item(1, json!({"title": "Hi\r\nBcc: evil@x.io"}))], &ctx());
    assert!(!m.subject.contains(['\r', '\n']));
    let long = render_notification_mail(&[item(1, json!({"title": "x".repeat(500)}))], &ctx());
    assert_eq!(long.subject.chars().count(), 200);
}

// "batch of 3" and "batch of 25 shows 20 and +5 more"
#[test]
fn notification_batches() {
    let three: Vec<_> = (1..=3).map(|n| item(n, json!({}))).collect();
    let m = render_notification_mail(&three, &ctx());
    assert_eq!(m.subject, "AWM: 3 updates");
    assert!(m.text.contains("Task 3") && !m.text.contains("more"));
    let many: Vec<_> = (1..=25).map(|n| item(n, json!({}))).collect();
    let m = render_notification_mail(&many, &ctx());
    assert_eq!(m.subject, "AWM: 25 updates");
    assert!(m.text.contains(&format!("Task {MAIL_ITEM_CAP}\n")));
    assert!(!m.text.contains("Task 21"));
    assert!(m.text.contains("+5 more") && m.html.contains("+5 more"));
}

// "tolerates a trailing slash in publicUrl"
#[test]
fn notification_tolerates_a_trailing_slash() {
    let c = MailContext {
        public_url: "https://a.io/".into(),
    };
    assert!(
        render_notification_mail(&[item(1, json!({}))], &c)
            .html
            .contains("href=\"https://a.io/tasks/t1\"")
    );
}

// "renderTestMail names the recipient, escaped"
#[test]
fn test_mail_names_the_recipient_escaped() {
    let m = render_test_mail(&ctx(), "a<b>@x.io");
    assert_eq!(m.subject, "AWM: test mail");
    assert!(m.html.contains("a&lt;b&gt;@x.io"));
}

// What Node renders for the same inputs, byte for byte.
#[test]
fn templates_match_the_node_renderers_byte_for_byte() {
    let all: Vec<Value> =
        serde_json::from_str(include_str!("../golden/mail-templates.json")).unwrap();
    assert!(all.len() >= 24);
    for c in all {
        let name = c["name"].as_str().unwrap();
        let ctx = MailContext {
            public_url: c["publicUrl"].as_str().unwrap().into(),
        };
        let got = match c["kind"].as_str().unwrap() {
            "notification" => {
                let items: Vec<MailNotificationItem> = serde_json::from_value(c["input"].clone())
                    .unwrap_or_else(|e| panic!("{name}: {e}"));
                render_notification_mail(&items, &ctx)
            }
            "digest" => {
                let d: ProjectDigest = serde_json::from_value(c["input"].clone())
                    .unwrap_or_else(|e| panic!("{name}: {e}"));
                render_digest_mail(&d, &ctx)
            }
            _ => render_test_mail(&ctx, c["input"].as_str().unwrap()),
        };
        for part in ["subject", "text", "html"] {
            let want = c["expected"][part].as_str().unwrap();
            let have = match part {
                "subject" => &got.subject,
                "text" => &got.text,
                _ => &got.html,
            };
            assert_eq!(have, want, "{name}: {part}");
        }
    }
}

fn smtp_cfg(port: u16, user: Option<(&str, &str)>) -> MailConfig {
    MailConfig {
        host: "127.0.0.1".into(),
        port,
        secure: false,
        user: user.map(|u| u.0.into()),
        pass: user.map(|u| u.1.into()),
        from: "AWM <awm@localhost>".into(),
    }
}

fn mail(to: &str) -> MailMessage {
    MailMessage {
        to: to.into(),
        subject: "AWM: Task 1 \u{2014} \u{00fc}".into(),
        text: "plain body\nline two".into(),
        html: "<p>html body</p>".into(),
    }
}

// transport.test.ts "builds a transport without touching the network"
#[tokio::test]
async fn transport_builds_without_touching_the_network() {
    assert!(SmtpTransport::new(&smtp_cfg(2525, None)).is_ok());
    let mut bad = smtp_cfg(2525, None);
    bad.from = "not a mailbox".into();
    assert!(
        SmtpTransport::new(&bad)
            .err()
            .unwrap()
            .contains("AWM_MAIL_FROM")
    );
}

#[tokio::test]
async fn sends_a_multipart_mail_over_plain_smtp() {
    let r = receiver(None, Reply::Ok).await;
    let t = SmtpTransport::new(&smtp_cfg(r.port, None)).unwrap();
    t.verify().await.unwrap();
    let id = t.send(&mail("ann@example.com")).await.unwrap();
    assert!(id.starts_with('<') && id.ends_with("@localhost>"), "{id}");
    let got = r.mails();
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].mail_from, "awm@localhost");
    assert_eq!(got[0].rcpt, vec!["ann@example.com".to_string()]);
    let data = got[0].data.replace("\r\n", "\n");
    assert!(data.contains("Subject: "), "{data}");
    assert!(data.contains(&format!("Message-ID: {id}")), "{data}");
    assert!(data.contains("multipart/alternative"), "{data}");
    assert!(
        data.contains("text/plain") && data.contains("text/html"),
        "{data}"
    );
    assert!(
        data.contains("plain body") && data.contains("<p>html body</p>"),
        "{data}"
    );
    assert!(got[0].auth.is_none());
}

#[tokio::test]
async fn logs_in_with_the_credentials_of_the_url() {
    let r = receiver(Some(("us@er", "p:ss/w")), Reply::Ok).await;
    let t = SmtpTransport::new(&smtp_cfg(r.port, Some(("us@er", "p:ss/w")))).unwrap();
    t.verify().await.unwrap();
    t.send(&mail("ann@example.com")).await.unwrap();
    assert_eq!(r.mails()[0].auth.as_deref(), Some("us@er"));

    // A wrong password is refused with 535: permanent.
    let t = SmtpTransport::new(&smtp_cfg(r.port, Some(("us@er", "wrong")))).unwrap();
    let err = t.send(&mail("ann@example.com")).await.unwrap_err();
    assert!(err.permanent, "{err:?}");
    assert!(!err.message.contains("wrong"), "{err:?}");
    assert_eq!(r.mails().len(), 1);
}

// "isPermanentMailError flags 5xx only"
#[tokio::test]
async fn only_5xx_replies_are_permanent() {
    let r = receiver(None, Reply::Rcpt("550 5.1.1 mailbox unavailable")).await;
    let t = SmtpTransport::new(&smtp_cfg(r.port, None)).unwrap();
    let err = t.send(&mail("ann@example.com")).await.unwrap_err();
    assert!(
        err.permanent && err.message.contains("mailbox unavailable"),
        "{err:?}"
    );

    let r = receiver(None, Reply::Rcpt("451 4.3.0 try again later")).await;
    let t = SmtpTransport::new(&smtp_cfg(r.port, None)).unwrap();
    let err = t.send(&mail("ann@example.com")).await.unwrap_err();
    assert!(
        !err.permanent && err.message.contains("try again later"),
        "{err:?}"
    );

    // Nothing listens: a connection error is temporary.
    let free = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    let t = SmtpTransport::new(&smtp_cfg(free, None)).unwrap();
    let err = t.send(&mail("ann@example.com")).await.unwrap_err();
    assert!(!err.permanent, "{err:?}");
    assert!(t.verify().await.is_err());

    // An address that is no mailbox never reaches the wire and cannot succeed later.
    let t = SmtpTransport::new(&smtp_cfg(free, None)).unwrap();
    assert!(t.send(&mail("nope")).await.unwrap_err().permanent);
}

// `smtps://` speaks TLS from the first byte: against a server that talks plain SMTP the handshake fails (temporary).
#[tokio::test]
async fn smtps_needs_a_tls_server() {
    let r = receiver(None, Reply::Ok).await;
    let mut c = smtp_cfg(r.port, None);
    c.secure = true;
    let t = SmtpTransport::new(&c).unwrap();
    let err = t.send(&mail("ann@example.com")).await.unwrap_err();
    assert!(!err.permanent, "{err:?}");
    assert!(r.mails().is_empty());
}
