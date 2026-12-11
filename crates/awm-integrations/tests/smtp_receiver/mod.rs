//! A throwaway SMTP receiver on a free 127.0.0.1 port for the mail tests (plain text, optional `AUTH PLAIN`, no TLS):
//! it keeps what it was sent. The tests never contact an outside mail server.
#![allow(dead_code)]

use base64::Engine;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

/// What the receiver answers to `RCPT TO`.
#[derive(Clone, Copy)]
pub enum Reply {
    Ok,
    Rcpt(&'static str),
}

#[derive(Debug, Clone, Default)]
pub struct Received {
    pub mail_from: String,
    pub rcpt: Vec<String>,
    pub data: String,
    /// The user that logged in, when the receiver wants credentials.
    pub auth: Option<String>,
}

pub struct Receiver {
    pub port: u16,
    got: Arc<Mutex<Vec<Received>>>,
    task: JoinHandle<()>,
}

impl Receiver {
    pub fn mails(&self) -> Vec<Received> {
        self.got.lock().unwrap().clone()
    }
}

impl Drop for Receiver {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub async fn receiver(creds: Option<(&str, &str)>, reply: Reply) -> Receiver {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let got: Arc<Mutex<Vec<Received>>> = Arc::default();
    let creds = creds.map(|(u, p)| (u.to_string(), p.to_string()));
    let store = got.clone();
    let task = tokio::spawn(async move {
        loop {
            let Ok((sock, _)) = listener.accept().await else {
                return;
            };
            let (store, creds) = (store.clone(), creds.clone());
            tokio::spawn(async move {
                let _ = serve(sock, store, creds, reply).await;
            });
        }
    });
    Receiver { port, got, task }
}

async fn serve(
    sock: TcpStream,
    store: Arc<Mutex<Vec<Received>>>,
    creds: Option<(String, String)>,
    reply: Reply,
) -> std::io::Result<()> {
    let (rd, mut wr) = sock.into_split();
    let mut rd = BufReader::new(rd);
    wr.write_all(b"220 test ESMTP\r\n").await?;
    let mut cur = Received::default();
    let mut line = String::new();
    loop {
        line.clear();
        if rd.read_line(&mut line).await? == 0 {
            return Ok(());
        }
        let l = line.trim_end().to_string();
        let up = l.to_uppercase();
        if up.starts_with("EHLO") || up.starts_with("HELO") {
            let auth = if creds.is_some() {
                "250-AUTH PLAIN\r\n"
            } else {
                ""
            };
            wr.write_all(format!("250-test\r\n{auth}250 8BITMIME\r\n").as_bytes())
                .await?;
        } else if up.starts_with("AUTH PLAIN") {
            let mut token = l[10..].trim().to_string();
            if token.is_empty() {
                wr.write_all(b"334 \r\n").await?;
                line.clear();
                rd.read_line(&mut line).await?;
                token = line.trim().to_string();
            }
            let raw = base64::engine::general_purpose::STANDARD
                .decode(token)
                .unwrap_or_default();
            let parts: Vec<&[u8]> = raw.split(|b| *b == 0).collect();
            let ok = matches!((&creds, parts.as_slice()), (Some((u, p)), [_, user, pass])
                if user == &u.as_bytes() && pass == &p.as_bytes());
            if ok {
                cur.auth = creds.as_ref().map(|c| c.0.clone());
                wr.write_all(b"235 2.7.0 ok\r\n").await?;
            } else {
                wr.write_all(b"535 5.7.8 authentication failed\r\n").await?;
            }
        } else if up.starts_with("MAIL FROM") {
            if creds.is_some() && cur.auth.is_none() {
                wr.write_all(b"530 5.7.0 authentication required\r\n")
                    .await?;
                continue;
            }
            cur.mail_from = between(&l);
            cur.rcpt.clear();
            wr.write_all(b"250 ok\r\n").await?;
        } else if up.starts_with("RCPT TO") {
            match reply {
                Reply::Rcpt(r) => wr.write_all(format!("{r}\r\n").as_bytes()).await?,
                Reply::Ok => {
                    cur.rcpt.push(between(&l));
                    wr.write_all(b"250 ok\r\n").await?;
                }
            }
        } else if up == "DATA" {
            wr.write_all(b"354 go ahead\r\n").await?;
            let mut data = String::new();
            loop {
                line.clear();
                if rd.read_line(&mut line).await? == 0 {
                    return Ok(());
                }
                if line == ".\r\n" {
                    break;
                }
                data.push_str(
                    line.strip_prefix('.')
                        .filter(|_| line.starts_with(".."))
                        .unwrap_or(&line),
                );
            }
            cur.data = data;
            store.lock().unwrap().push(cur.clone());
            wr.write_all(b"250 2.0.0 queued\r\n").await?;
        } else if up == "QUIT" {
            wr.write_all(b"221 bye\r\n").await?;
            return Ok(());
        } else {
            wr.write_all(b"250 ok\r\n").await?;
        }
    }
}

/// The address between `<` and `>`.
fn between(l: &str) -> String {
    let (a, b) = (l.find('<'), l.rfind('>'));
    match (a, b) {
        (Some(a), Some(b)) if a < b => l[a + 1..b].to_string(),
        _ => String::new(),
    }
}
