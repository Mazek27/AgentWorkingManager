//! HTTPS for `awm serve` (`--tls-cert` / `--tls-key`, as the Node server): an [`axum::serve::Listener`] that yields
//! connections after their TLS handshake. HTTP/1.1 only.

use awm_core::config::Tls;
use axum::serve::Listener;
use std::io;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio_rustls::TlsAcceptor;
use tokio_rustls::rustls::ServerConfig;
use tokio_rustls::rustls::crypto::aws_lc_rs;
use tokio_rustls::rustls::pki_types::pem::{self, PemObject};
use tokio_rustls::rustls::pki_types::{CertificateDer, PrivateKeyDer};
use tokio_rustls::server::TlsStream;

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

/// Reads the PEM certificate chain and private key; the error names the file that is wrong.
pub fn load(tls: &Tls) -> Result<TlsAcceptor, String> {
    let bad = |file: &str, e: &dyn std::fmt::Display| format!("TLS: {file}: {e}");
    let certs = CertificateDer::pem_file_iter(&tls.cert_file)
        .and_then(Iterator::collect::<Result<Vec<_>, _>>)
        .map_err(|e| bad(&tls.cert_file, &pem_reason(&e)))?;
    if certs.is_empty() {
        return Err(bad(&tls.cert_file, &"no certificate in the file"));
    }
    let key = PrivateKeyDer::from_pem_file(&tls.key_file)
        .map_err(|e| bad(&tls.key_file, &pem_reason(&e)))?;
    let config = ServerConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
        .with_safe_default_protocol_versions()
        .and_then(|b| b.with_no_client_auth().with_single_cert(certs, key))
        .map_err(|e| bad(&tls.key_file, &e))?;
    Ok(TlsAcceptor::from(Arc::new(config)))
}

/// Never the `Display` of a PEM error: it can quote bytes of the file, which may be the private key.
fn pem_reason(e: &pem::Error) -> String {
    match e {
        pem::Error::Io(e) => e.to_string(),
        pem::Error::NoItemsFound => "no PEM block of this kind in the file".into(),
        _ => "not a valid PEM file".into(),
    }
}

pub struct TlsListener {
    ready: mpsc::Receiver<(TlsStream<TcpStream>, SocketAddr)>,
    addr: SocketAddr,
}

/// Handshakes run in their own tasks, so a slow client does not hold up the others. Dropping the listener ends the
/// accept task and frees the port.
pub fn listen(mut tcp: TcpListener, acceptor: TlsAcceptor) -> io::Result<TlsListener> {
    let addr = tcp.local_addr()?;
    let (tx, ready) = mpsc::channel(64);
    tokio::spawn(async move {
        loop {
            let (stream, peer) = tokio::select! {
                c = Listener::accept(&mut tcp) => c,
                () = tx.closed() => break,
            };
            let (tx, acceptor) = (tx.clone(), acceptor.clone());
            tokio::spawn(async move {
                // A failed or stalled handshake only drops that connection.
                if let Ok(Ok(s)) =
                    tokio::time::timeout(HANDSHAKE_TIMEOUT, acceptor.accept(stream)).await
                {
                    let _ = tx.send((s, peer)).await;
                }
            });
        }
    });
    Ok(TlsListener { ready, addr })
}

impl Listener for TlsListener {
    type Io = TlsStream<TcpStream>;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        match self.ready.recv().await {
            Some(c) => c,
            None => std::future::pending().await,
        }
    }

    fn local_addr(&self) -> io::Result<Self::Addr> {
        Ok(self.addr)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::ConnectInfo;
    use axum::routing::get;
    use axum::serve::ListenerExt;

    /// A fresh self-signed certificate and key for `localhost` in a new temp directory (removed on drop).
    struct Files(std::path::PathBuf);

    impl Files {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("awm-tls-{name}-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let files = Self(dir);
            for n in ["a", "b"] {
                let made = rcgen::generate_simple_self_signed(["localhost".to_string()]).unwrap();
                files.write(&format!("{n}.crt"), &made.cert.pem());
                files.write(&format!("{n}.key"), &made.signing_key.serialize_pem());
            }
            files
        }

        fn write(&self, file: &str, content: &str) {
            std::fs::write(self.0.join(file), content).unwrap();
        }

        fn tls(&self, cert: &str, key: &str) -> Tls {
            let path = |f: &str| self.0.join(f).to_string_lossy().into_owned();
            Tls {
                cert_file: path(cert),
                key_file: path(key),
            }
        }
    }

    impl Drop for Files {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_bad_file_or_a_mismatch_is_an_error_that_names_the_file_and_quotes_nothing() {
        let files = Files::new("bad");
        files.write("broken.key", "-----BEGIN TOPSECRET\n");
        for (cert, key, named) in [
            ("missing.crt", "a.key", "missing.crt"),
            ("a.key", "a.key", "a.key"),
            ("a.crt", "missing.key", "missing.key"),
            ("a.crt", "a.crt", "a.crt"),
            ("a.crt", "broken.key", "broken.key"),
            ("a.crt", "b.key", "b.key"),
        ] {
            let err = load(&files.tls(cert, key)).err().unwrap();
            assert!(err.contains(named), "{err}");
            // Neither the text of the PEM error's `Debug` bytes nor the text itself.
            assert!(!err.contains("TOPSECRET") && !err.contains('['), "{err}");
        }
    }

    #[tokio::test]
    async fn serves_https_with_the_peer_address_and_refuses_plain_http() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let files = Files::new("serve");
        let tls = files.tls("a.crt", "a.key");
        let tcp = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let listener = listen(tcp, load(&tls).unwrap()).unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = axum::Router::new().route(
            "/",
            get(|ConnectInfo(a): ConnectInfo<SocketAddr>| async move { a.ip().to_string() }),
        );
        tokio::spawn(async move {
            axum::serve(
                listener.tap_io(|_| {}),
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
        });
        let _silent = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let pem = std::fs::read(&tls.cert_file).unwrap();
        let client = reqwest::Client::builder()
            .tls_certs_only([reqwest::Certificate::from_pem(&pem).unwrap()])
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        let body = client
            .get(format!("https://localhost:{port}/"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(body, "127.0.0.1");

        let mut plain = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        plain
            .write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .await
            .unwrap();
        let mut answer = Vec::new();
        let _ = tokio::time::timeout(Duration::from_secs(5), plain.read_to_end(&mut answer))
            .await
            .expect("the server closes a plain HTTP connection");
        assert!(!answer.starts_with(b"HTTP/"), "{answer:?}");
    }
}
