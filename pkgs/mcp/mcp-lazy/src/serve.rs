use std::io;
use std::ops::ControlFlow;
use std::path::Path;
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use rustix::process::Signal;
use signal_hook::consts::{SIGHUP, SIGINT, SIGTERM};
use signal_hook::flag;
use signal_hook::iterator::Signals;

use crate::catalog::{Catalog, exits_when_idle};
use crate::client::{Client, Front, Lists, Verdict};
use crate::relay::Relay;
use crate::restartable::Restartable;
use crate::server::{Event, Server, ServerCommand, background, read_line};

const TERMINATION: [i32; 3] = [SIGHUP, SIGINT, SIGTERM];

/// A server that ignores its signal or closed stdin is killed, so no JVM outlives the session. A
/// client that has stopped reading gets as long to take the last answers.
pub(crate) const STOP_GRACE: Duration = Duration::from_secs(5);

/// A client that leaves during startup may still have queued a call worth finishing.
pub(crate) const START_GRACE: Duration = Duration::from_secs(60);

pub(crate) trait Session {
    fn handle(&mut self, event: Event) -> ControlFlow<ExitCode>;

    fn server(&self) -> Option<&Server>;

    fn deadline(&self) -> Option<Instant>;

    fn client(&mut self) -> &mut Client;
}

pub fn serve(manifest: &Path, command: ServerCommand) -> Result<ExitCode> {
    let catalog = Catalog::open(manifest)?;
    let initialize = catalog.initialize()?;
    let (sender, receiver) = crate::server::events();
    let client = Client::new(sender.clone());

    let restartable = exits_when_idle(&initialize);
    let lists = if restartable {
        Lists::Fixed
    } else {
        Lists::MayChange
    };
    let mut front = Front::new(catalog, client, lists);
    let idle = Arc::new(AtomicBool::new(true));
    for signal in TERMINATION {
        flag::register_conditional_shutdown(signal, 0, Arc::clone(&idle))
            .context("cannot handle signals")?;
    }

    // Stay single-threaded for captured lists, but disarm immediate exit before any spawn.
    let first = loop {
        let Event::Client(line) = next_from_client() else {
            return Ok(ExitCode::SUCCESS);
        };
        if front.settle(&line) != Verdict::Settled {
            break Event::Client(line);
        }
        if front.client.lost() {
            return Ok(ExitCode::FAILURE);
        }
    };

    let closing = Arc::new(AtomicBool::new(false));
    watch_signals(sender.clone(), Arc::clone(&closing))?;
    idle.store(false, Ordering::SeqCst);
    watch_client(sender.clone(), Arc::clone(&closing))?;
    front.client.queue_output()?;

    if restartable {
        run(Restartable::new(front, command, sender), first, &receiver)
    } else {
        run(
            Relay::new(front, command, sender, closing),
            first,
            &receiver,
        )
    }
}

fn run(
    mut session: impl Session,
    mut event: Event,
    receiver: &Receiver<Event>,
) -> Result<ExitCode> {
    loop {
        if let ControlFlow::Break(code) = session.handle(event) {
            session.client().finish(STOP_GRACE);
            return Ok(code);
        }
        if session.client().overflowed() || session.server().is_some_and(Server::overflowed) {
            if let Some(server) = session.server() {
                server.signal(Signal::KILL);
            }
            anyhow::bail!("MCP output queue full");
        }
        event = next(receiver, session.deadline())?;
    }
}

fn next(receiver: &Receiver<Event>, deadline: Option<Instant>) -> Result<Event> {
    let Some(deadline) = deadline else {
        return receiver.recv().context("nothing is left to wait for");
    };
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return Ok(Event::Deadline);
    }

    match receiver.recv_timeout(left) {
        Err(RecvTimeoutError::Timeout) => Ok(Event::Deadline),
        event => event.context("nothing is left to wait for"),
    }
}

/// Stdin's buffer belongs to the process, so another thread can take over between two lines.
fn next_from_client() -> Event {
    match read_line(&mut io::stdin().lock()) {
        Ok(Some(line)) => Event::Client(line),
        Ok(None) | Err(_) => Event::ClientGone,
    }
}

fn watch_client(events: SyncSender<Event>, closing: Arc<AtomicBool>) -> Result<()> {
    background("client", move || {
        loop {
            let event = next_from_client();
            let last = matches!(event, Event::ClientGone);
            if last {
                closing.store(true, Ordering::Release);
            }
            if events.send(event).is_err() || last {
                return;
            }
        }
    })
}

fn watch_signals(events: SyncSender<Event>, closing: Arc<AtomicBool>) -> Result<()> {
    let mut signals = Signals::new(TERMINATION).context("cannot handle signals")?;
    background("signals", move || {
        for signal in signals.forever().filter_map(Signal::from_named_raw) {
            closing.store(true, Ordering::Release);
            if events.send(Event::Signal(signal)).is_err() {
                return;
            }
        }
    })
}
