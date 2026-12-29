use std::io;
use std::ops::ControlFlow;
use std::path::Path;
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use rustix::process::Signal;
use signal_hook::consts::{SIGHUP, SIGINT, SIGTERM};
use signal_hook::flag;
use signal_hook::iterator::Signals;

use crate::catalog::{Catalog, exits_when_idle};
use crate::client::{Client, Front, Lists};
use crate::outbox::unbounded;
use crate::relay::Relay;
use crate::restartable::Restartable;
use crate::server::{Event, ServerCommand, background, read_line};

const TERMINATION: [i32; 3] = [SIGHUP, SIGINT, SIGTERM];

/// A server that ignores its signal or closed stdin is killed, so no JVM outlives the session. A
/// client that has stopped reading gets as long to take the last answers.
pub(crate) const STOP_GRACE: Duration = Duration::from_secs(5);

/// A client that leaves during startup may still have queued a call worth finishing.
pub(crate) const START_GRACE: Duration = Duration::from_secs(60);

pub(crate) trait Session {
    fn handle(&mut self, event: Event) -> ControlFlow<ExitCode>;

    /// Whether no server runs, so only the client can have anything to say.
    fn is_idle(&self) -> bool;

    fn deadline(&self) -> Option<Instant>;

    fn client(&mut self) -> &mut Client;
}

pub fn serve(manifest: &Path, command: ServerCommand) -> Result<ExitCode> {
    let catalog = Catalog::open(manifest)?;
    let initialize = catalog.initialize()?;
    let (sender, receiver) = unbounded();
    let client = Client::new(sender.clone());

    if exits_when_idle(&initialize) {
        let front = Front::new(catalog, client, Lists::Fixed);
        run(
            Restartable::new(front, command, sender.clone()),
            &sender,
            &receiver,
        )
    } else {
        let front = Front::new(catalog, client, Lists::MayChange);
        run(
            Relay::new(front, command, sender.clone()),
            &sender,
            &receiver,
        )
    }
}

/// Every agent keeps one stand-in per server and most never start theirs, so until then a single
/// thread waits for the client. The others come with the first server.
fn run(
    mut session: impl Session,
    sender: &Sender<Event>,
    receiver: &Receiver<Event>,
) -> Result<ExitCode> {
    let idle = Arc::new(AtomicBool::new(true));
    for signal in TERMINATION {
        flag::register_conditional_shutdown(signal, 0, Arc::clone(&idle))
            .context("cannot handle signals")?;
    }

    while session.is_idle() {
        if let ControlFlow::Break(code) = session.handle(next_from_client()) {
            return Ok(code);
        }
    }

    watch_signals(sender.clone())?;
    idle.store(false, Ordering::SeqCst);
    watch_client(sender.clone())?;
    session.client().queue_output()?;

    loop {
        let event = next(receiver, session.deadline())?;
        if let ControlFlow::Break(code) = session.handle(event) {
            session.client().finish(STOP_GRACE);
            return Ok(code);
        }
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

fn watch_client(events: Sender<Event>) -> Result<()> {
    background("client", move || {
        loop {
            let event = next_from_client();
            let last = matches!(event, Event::ClientGone);
            if events.send(event).is_err() || last {
                return;
            }
        }
    })
}

fn watch_signals(events: Sender<Event>) -> Result<()> {
    let mut signals = Signals::new(TERMINATION).context("cannot handle signals")?;
    background("signals", move || {
        for signal in signals.forever().filter_map(Signal::from_named_raw) {
            if events.send(Event::Signal(signal)).is_err() {
                return;
            }
        }
    })
}
