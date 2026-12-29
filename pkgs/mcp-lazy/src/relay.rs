use std::mem;
use std::ops::ControlFlow;
use std::process::{ExitCode, ExitStatus};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::sync::mpsc::SyncSender;
use std::time::{Duration, Instant};

use rustix::process::Signal;
use serde_json::Value;

use crate::capture::discover;
use crate::catalog::{Catalog, Listing, Pages};
use crate::client::{Client, Front, Verdict};
use crate::message::{self, Fault, Fields, INITIALIZE_ID, Message, Outcome};
use crate::outbox::{MAX_BYTES, MAX_PENDING};
use crate::report;
use crate::serve::{START_GRACE, STOP_GRACE, Session};
use crate::server::{Event, Leftovers, Server, ServerCommand, exit_code};

const LIST_ID: &str = "mcp-lazy-list";

/// Starts the server for the first request it has to answer, then only passes lines on. The
/// server stays until the client leaves.
#[derive(Debug)]
pub(crate) struct Relay {
    front: Front,
    command: ServerCommand,
    events: SyncSender<Event>,
    disconnected: Arc<AtomicBool>,
    state: State,
    closing: bool,
    stop_at: Option<Instant>,
}

#[derive(Debug)]
enum State {
    Idle,
    Starting {
        server: Server,
        queue: Vec<Vec<u8>>,
    },
    Ready {
        server: Server,
        check: Option<ListCheck>,
    },
}

impl State {
    fn server(&self) -> Option<&Server> {
        match self {
            Self::Idle => None,
            Self::Starting { server, .. } | Self::Ready { server, .. } => Some(server),
        }
    }
}

impl Session for Relay {
    fn handle(&mut self, event: Event) -> ControlFlow<ExitCode> {
        match event {
            Event::Client(line) => self.take_client_line(line),
            Event::Server(line) => self.take_server_line(line),
            Event::ClientGone => return self.close(None),
            Event::Signal(signal) => return self.close(Some(signal)),
            Event::ServerEnded(status) => return self.end(status),
            Event::Deadline => {
                self.stop_at = None;
                self.signal(Signal::KILL);
            }
        }

        ControlFlow::Continue(())
    }

    fn server(&self) -> Option<&Server> {
        self.state.server()
    }

    fn deadline(&self) -> Option<Instant> {
        self.stop_at
    }

    fn client(&mut self) -> &mut Client {
        &mut self.front.client
    }
}

impl Relay {
    pub(crate) fn new(
        front: Front,
        command: ServerCommand,
        events: SyncSender<Event>,
        disconnected: Arc<AtomicBool>,
    ) -> Self {
        Self {
            front,
            command,
            events,
            disconnected,
            state: State::Idle,
            closing: false,
            stop_at: None,
        }
    }

    fn take_client_line(&mut self, line: Vec<u8>) {
        match &mut self.state {
            State::Idle => match self.front.settle(&line) {
                Verdict::Settled => {}
                Verdict::NeedsLists => self.discover(line),
                Verdict::NeedsServer => self.start(line),
            },
            State::Starting { queue, .. } => {
                if queue.len() >= MAX_PENDING
                    || queue.iter().map(Vec::len).sum::<usize>() + line.len() > MAX_BYTES
                {
                    self.refuse(&[line], message::BUSY);
                } else {
                    queue.push(line);
                }
            }
            State::Ready { server, .. } => server.send(line),
        }
    }

    /// Every harness asks for the lists as it starts, so this run ends with the answer and only a
    /// call starts the server that stays.
    fn discover(&mut self, line: Vec<u8>) {
        match discover(
            &self.command,
            &self.front.initialize_params(),
            &self.disconnected,
        ) {
            Ok(catalog) => {
                self.front.catalog = catalog;
                self.front.settle(&line);
            }
            Err(error) => {
                report(format_args!("{error:#}"));
                self.refuse(&[line], message::NOT_LISTED);
            }
        }
    }

    fn start(&mut self, line: Vec<u8>) {
        match Server::start(&self.command, &self.events, Leftovers::Kill) {
            Ok(server) => {
                server.send(self.front.initialize_request());
                self.state = State::Starting {
                    server,
                    queue: vec![line],
                };
            }
            Err(error) => {
                report(format_args!("{error:#}"));
                self.refuse(&[line], message::NOT_STARTED);
            }
        }
    }

    fn take_server_line(&mut self, line: Vec<u8>) {
        match &mut self.state {
            State::Idle => {}
            State::Starting { .. } => {
                if let Some(outcome) = message::reply_to(&line, INITIALIZE_ID) {
                    self.initialized(outcome);
                } else if !matches!(Message::parse(&line), Message::Invalid(_)) {
                    self.front.client.send(line);
                }
            }
            State::Ready { server, check } => {
                let Some(pending) = check else {
                    self.front.client.send(line);
                    return;
                };
                let Some(outcome) = message::reply_to(&line, LIST_ID) else {
                    self.front.client.send(line);
                    return;
                };

                if let Some(changed) = pending.take(outcome, &self.front.catalog) {
                    self.front.client.send(message::notification(changed));
                }
                match pending.request() {
                    Some(request) => server.send(request),
                    None => *check = None,
                }
            }
        }
    }

    fn initialized(&mut self, outcome: Outcome<'_>) {
        let answer = match outcome {
            Ok(answer) => message::fields(Some(answer)),
            Err(error) => {
                report(format_args!("server refused initialize: {}", error.get()));
                self.signal(Signal::TERM);
                self.stop_within(STOP_GRACE);
                return;
            }
        };
        let State::Starting { mut server, queue } = mem::replace(&mut self.state, State::Idle)
        else {
            return;
        };

        server.send(message::notification("notifications/initialized"));
        for line in queue {
            server.send(line);
        }

        let check = ListCheck::new(&self.front.catalog, &answer);
        if self.closing {
            server.close_input();
            self.stop_within(STOP_GRACE);
        } else if let Some(request) = check.request() {
            server.send(request);
        }
        self.state = State::Ready {
            server,
            check: Some(check).filter(ListCheck::is_pending),
        };
    }

    fn close(&mut self, signal: Option<Signal>) -> ControlFlow<ExitCode> {
        self.closing = true;
        if let Some(signal) = signal {
            self.signal(signal);
        }

        let patience = match (&mut self.state, signal) {
            (State::Idle, _) => return ControlFlow::Break(ExitCode::SUCCESS),
            (State::Starting { .. }, None) => START_GRACE,
            (State::Ready { server, .. }, None) => {
                server.close_input();
                STOP_GRACE
            }
            (State::Starting { .. } | State::Ready { .. }, Some(_)) => STOP_GRACE,
        };
        self.stop_within(patience);

        ControlFlow::Continue(())
    }

    /// A server that never got as far as a call can be started again by the next one, once
    /// whatever stopped it (a missing display, say) is fixed.
    fn end(&mut self, status: ExitStatus) -> ControlFlow<ExitCode> {
        self.stop_at = None;
        let queue = match mem::replace(&mut self.state, State::Idle) {
            State::Starting { queue, .. } => queue,
            State::Idle | State::Ready { .. } => return ControlFlow::Break(exit_code(status)),
        };

        report(format_args!("server ended before initializing: {status}"));
        self.refuse(&queue, message::NOT_STARTED);
        if self.closing {
            ControlFlow::Break(exit_code(status))
        } else {
            ControlFlow::Continue(())
        }
    }

    fn refuse(&mut self, lines: &[Vec<u8>], fault: Fault) {
        for line in lines {
            if let Message::Request { id, .. } = Message::parse(line) {
                self.front.client.reject(&id, fault);
            }
        }
    }

    fn signal(&self, signal: Signal) {
        if let Some(server) = self.state.server() {
            server.signal(signal);
        }
    }

    fn stop_within(&mut self, grace: Duration) {
        let stop_at = Instant::now() + grace;
        self.stop_at = Some(self.stop_at.map_or(stop_at, |earlier| earlier.min(stop_at)));
    }
}

/// Asks the server for the lists that the client was given from the capture. What a server offers
/// can depend on the workspace, settings or network it finds, which the build didn't have.
#[derive(Debug)]
struct ListCheck {
    waiting: Vec<Listing>,
    pages: Pages,
    items: Vec<Value>,
    cursor: Option<Value>,
}

impl ListCheck {
    fn new(catalog: &Catalog, initialize: &Fields) -> Self {
        let waiting = Listing::ALL
            .into_iter()
            .filter(|listing| catalog.has(*listing) && listing.offered_by(initialize))
            .collect();

        Self {
            waiting,
            pages: Pages::default(),
            items: Vec::new(),
            cursor: None,
        }
    }

    fn is_pending(&self) -> bool {
        !self.waiting.is_empty()
    }

    fn request(&self) -> Option<Vec<u8>> {
        let listing = self.waiting.last()?;
        let mut params = Fields::new();
        if let Some(cursor) = &self.cursor {
            params.insert("cursor".to_owned(), cursor.clone());
        }

        Some(message::request(LIST_ID, listing.method(), &params))
    }

    /// Takes one page. Once its list is complete and differs from the capture, returns the
    /// notification that makes the client ask again.
    fn take(&mut self, outcome: Outcome<'_>, catalog: &Catalog) -> Option<&'static str> {
        let listing = *self.waiting.last()?;
        let page = match outcome {
            Ok(page) => page,
            Err(error) => {
                report(format_args!("{} failed: {}", listing.method(), error.get()));
                self.next_listing();
                return None;
            }
        };

        let bytes = page.get().len();
        let mut page = message::fields(Some(page));
        self.cursor = page.remove("nextCursor").filter(Value::is_string);
        if let Err(error) = self
            .pages
            .record(bytes, self.cursor.as_ref().and_then(Value::as_str))
        {
            report(format_args!("{} failed: {error}", listing.method()));
            self.next_listing();
            return None;
        }
        if let Some(Value::Array(items)) = page.remove(listing.items()) {
            self.items.extend(items);
        }
        if self.cursor.is_some() {
            return None;
        }

        let offered = self.next_listing();
        match catalog.list(listing) {
            Ok(captured) if in_any_order(&captured) == in_any_order(&offered) => None,
            Ok(_) => Some(listing.changed()),
            Err(error) => {
                report(format_args!(
                    "cannot compare {}: {error:#}",
                    listing.method()
                ));
                Some(listing.changed())
            }
        }
    }

    fn next_listing(&mut self) -> Vec<Value> {
        self.waiting.pop();
        self.pages = Pages::default();
        self.cursor = None;
        mem::take(&mut self.items)
    }
}

fn in_any_order(items: &[Value]) -> Vec<String> {
    let mut items: Vec<String> = items.iter().map(Value::to_string).collect();
    items.sort_unstable();
    items
}
