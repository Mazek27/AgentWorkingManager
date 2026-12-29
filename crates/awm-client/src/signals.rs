//! SIGINT / SIGTERM (Ctrl-C on Windows) for the commands that wait. The only user of tokio: a thread with a
//! current-thread runtime, started by `watch` and by nothing else. The rest of the client blocks.

use std::io;
use std::sync::mpsc;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Signal {
    Interrupt,
    Terminate,
}

#[cfg(unix)]
struct Signals(tokio::signal::unix::Signal, tokio::signal::unix::Signal);

#[cfg(unix)]
impl Signals {
    fn new() -> io::Result<Self> {
        use tokio::signal::unix::{SignalKind, signal};
        Ok(Signals(
            signal(SignalKind::interrupt())?,
            signal(SignalKind::terminate())?,
        ))
    }

    async fn next(&mut self) -> Signal {
        std::future::poll_fn(|cx| {
            if self.0.poll_recv(cx).is_ready() {
                std::task::Poll::Ready(Signal::Interrupt)
            } else {
                self.1.poll_recv(cx).map(|_| Signal::Terminate)
            }
        })
        .await
    }
}

#[cfg(windows)]
struct Signals(tokio::signal::windows::CtrlC);

#[cfg(windows)]
impl Signals {
    fn new() -> io::Result<Self> {
        Ok(Signals(tokio::signal::windows::ctrl_c()?))
    }

    async fn next(&mut self) -> Signal {
        self.0.recv().await;
        Signal::Interrupt
    }
}

/// Runs `on_signal` in a thread of its own for the first signal from now on; the ones after it are ignored. Returns
/// once the handlers are in place. They stay for the life of the process.
pub fn watch(on_signal: impl FnOnce(Signal) + Send + 'static) -> io::Result<()> {
    let (ready, installed) = mpsc::channel();
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build();
        let runtime = match runtime {
            Ok(runtime) => runtime,
            Err(err) => return drop(ready.send(Err(err))),
        };
        let signal = runtime.block_on(async {
            match Signals::new() {
                Ok(mut signals) => {
                    let _ = ready.send(Ok(()));
                    Some(signals.next().await)
                }
                Err(err) => {
                    let _ = ready.send(Err(err));
                    None
                }
            }
        });
        if let Some(signal) = signal {
            on_signal(signal);
        }
    });
    installed
        .recv()
        .unwrap_or_else(|_| Err(io::Error::other("no signal thread")))
}
