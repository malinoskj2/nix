use std::collections::BTreeMap;
use std::mem;
use std::ops::ControlFlow;
use std::process::ExitCode;
use std::sync::mpsc::SyncSender;
use std::time::{Duration, Instant};

use rustix::process::Signal;
use serde_json::Value;

use crate::client::{Client, Front, Verdict};
use crate::message::{self, INITIALIZE_ID, Message, Outcome};
use crate::outbox::{MAX_BYTES, MAX_PENDING};
use crate::report;
use crate::serve::{START_GRACE, STOP_GRACE, Session};
use crate::server::{Event, Leftovers, Server, ServerCommand};

/// Fronts a server that exits by itself when nothing runs in it, and starts it again for the
/// next call. A lost answer is ambiguous even after a clean exit, so only requests that never
/// reached a server are sent to the next one.
#[derive(Debug)]
pub(crate) struct Restartable {
    front: Front,
    command: ServerCommand,
    events: SyncSender<Event>,
    running: Option<Running>,
    queue: Vec<Queued>,
    in_flight: Vec<InFlight>,
    closing: bool,
    signalled: bool,
    stop_at: Option<Instant>,
}

#[derive(Debug)]
struct Running {
    server: Server,
    ready: bool,
}

#[derive(Debug)]
struct Queued {
    id: Option<Value>,
    line: Vec<u8>,
    attempt: Attempt,
}

/// A server can exit just as a call is written to it. The next one gets the call too, but a
/// server that never reads would otherwise be started again for as long as the client waits.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Attempt {
    First,
    Last,
}

#[derive(Debug)]
struct InFlight {
    id: Value,
    cancelled: bool,
    attempt: Attempt,
}

impl Session for Restartable {
    fn handle(&mut self, event: Event) -> ControlFlow<ExitCode> {
        match event {
            Event::Client(line) if !self.closing => self.take_client_line(line),
            Event::Client(_) => {}
            Event::Server(line) => self.take_server_line(line),
            Event::ClientGone => self.close(),
            Event::Signal(_) => {
                self.signalled = true;
                self.close();
            }
            Event::ServerEnded(_) => self.end(),
            Event::Deadline => {
                self.stop_at = None;
                if self.is_stuck() {
                    return self.abandon();
                }
            }
        }

        if self.closing && self.running.is_none() {
            ControlFlow::Break(ExitCode::SUCCESS)
        } else {
            ControlFlow::Continue(())
        }
    }

    fn server(&self) -> Option<&Server> {
        self.running.as_ref().map(|running| &running.server)
    }

    fn deadline(&self) -> Option<Instant> {
        self.stop_at
    }

    fn client(&mut self) -> &mut Client {
        &mut self.front.client
    }
}

impl Restartable {
    pub(crate) fn new(front: Front, command: ServerCommand, events: SyncSender<Event>) -> Self {
        Self {
            front,
            command,
            events,
            running: None,
            queue: Vec::new(),
            in_flight: Vec::new(),
            closing: false,
            signalled: false,
            stop_at: None,
        }
    }

    /// Zword cancels background jobs on EOF, so its pipe stays open until its own idle check
    /// clears calls, worker jobs and attached local clients. Only a server that has stopped
    /// reading, and so may never get there, is killed.
    fn close(&mut self) {
        self.closing = true;
        let grace = if self.signalled || self.is_ready() {
            STOP_GRACE
        } else {
            START_GRACE
        };
        let stop_at = Instant::now() + grace;
        self.stop_at = Some(self.stop_at.map_or(stop_at, |earlier| earlier.min(stop_at)));
    }

    fn is_stuck(&self) -> bool {
        self.running
            .as_ref()
            .is_some_and(|running| !running.ready || running.server.is_behind())
    }

    fn abandon(&mut self) -> ControlFlow<ExitCode> {
        if let Some(running) = self.running.take() {
            running.server.signal(Signal::KILL);
        }
        for call in mem::take(&mut self.in_flight) {
            self.give_up(&call);
        }
        self.refuse_queue();

        ControlFlow::Break(ExitCode::FAILURE)
    }

    fn restart_grace(&mut self, grace: Duration) {
        self.stop_at = Some(Instant::now() + grace);
    }

    fn take_client_line(&mut self, line: Vec<u8>) {
        match Message::parse(&line) {
            Message::Request { id, method, params } => {
                match self.front.answer(&id, &method, message::fields(params)) {
                    Verdict::Settled => {}
                    Verdict::NeedsLists => {
                        self.front.client.reject(&id, message::UNREADABLE_CATALOG);
                    }
                    Verdict::NeedsServer => self.call(id, &method, line),
                }
            }
            Message::Notification { method, params } => {
                let relevant = match method.as_str() {
                    "notifications/initialized" => false,
                    "notifications/cancelled" => {
                        self.cancel(message::fields(params).get("requestId"))
                    }
                    _ => true,
                };
                if relevant {
                    self.notify(line);
                }
            }
            Message::Reply { .. } => {
                if self.is_ready() {
                    self.notify(line);
                }
            }
            Message::Invalid(fault) => self.front.client.reject(&Value::Null, fault),
        }
    }

    fn call(&mut self, id: Value, method: &str, line: Vec<u8>) {
        if !matches!(method, "tools/call" | "resources/read") {
            self.front.client.reject(&id, message::UNKNOWN_METHOD);
            return;
        }
        let queued = self.queue.iter().any(|call| call.id.as_ref() == Some(&id));
        if queued || self.in_flight.iter().any(|call| call.id == id) {
            self.front
                .client
                .reject(&Value::Null, message::DUPLICATE_ID);
            return;
        }

        if !id.is_string() && !id.is_number() {
            self.front
                .client
                .reject(&Value::Null, message::INVALID_REQUEST);
            return;
        }
        if self.full(&line) {
            self.front.client.reject(&id, message::BUSY);
            return;
        }
        self.deliver(id, line, Attempt::First);
        self.start();
    }

    fn full(&self, line: &[u8]) -> bool {
        let queued = self.queue.iter().map(|call| call.line.len()).sum::<usize>();
        let ids = self
            .in_flight
            .iter()
            .filter_map(|call| call.id.as_str())
            .map(str::len)
            .sum::<usize>();
        self.queue.len() + self.in_flight.len() >= MAX_PENDING
            || queued + ids + line.len() > MAX_BYTES
    }

    /// Whether the server has the request and so has to hear of its cancellation.
    fn cancel(&mut self, target: Option<&Value>) -> bool {
        let Some(target) = target else {
            return false;
        };
        if let Some(call) = self.in_flight.iter_mut().find(|call| call.id == *target) {
            call.cancelled = true;
            return true;
        }

        let position = self
            .queue
            .iter()
            .position(|call| call.id.as_ref() == Some(target));
        if let Some(position) = position {
            self.queue.remove(position);
        }
        false
    }

    /// Late notifications and client replies belong to a server that is retiring, so they are
    /// never kept for the next one.
    fn notify(&mut self, line: Vec<u8>) {
        if !self.is_ready() && self.full(&line) {
            return;
        }
        match &mut self.running {
            Some(Running {
                server,
                ready: true,
            }) => server.send(line),
            Some(Running { ready: false, .. }) => self.queue.push(Queued {
                id: None,
                line,
                attempt: Attempt::First,
            }),
            None => {}
        }
    }

    fn deliver(&mut self, id: Value, line: Vec<u8>, attempt: Attempt) {
        match &self.running {
            Some(Running {
                server,
                ready: true,
            }) => {
                server.send(line);
                self.in_flight.push(InFlight {
                    id,
                    cancelled: false,
                    attempt,
                });
            }
            Some(Running { ready: false, .. }) | None => self.queue.push(Queued {
                id: Some(id),
                line,
                attempt,
            }),
        }
    }

    fn is_ready(&self) -> bool {
        self.running.as_ref().is_some_and(|running| running.ready)
    }

    /// Starts a server for the queue unless one runs or nothing waits for one.
    fn start(&mut self) {
        if self.running.is_some() || self.queue.is_empty() {
            return;
        }

        match Server::start(&self.command, &self.events, Leftovers::Keep) {
            Ok(server) => {
                server.send(self.front.initialize_request());
                self.running = Some(Running {
                    server,
                    ready: false,
                });
                self.restart_grace(START_GRACE);
            }
            Err(error) => {
                report(format_args!("{error:#}"));
                self.refuse_queue();
            }
        }
    }

    fn take_server_line(&mut self, line: Vec<u8>) {
        if !self.is_ready()
            && let Some(outcome) = message::reply_to(&line, INITIALIZE_ID)
        {
            self.initialized(outcome);
            return;
        }

        match Message::parse(&line) {
            Message::Invalid(_) => return,
            Message::Reply { id, .. } => self.in_flight.retain(|call| call.id != id),
            Message::Request { .. } | Message::Notification { .. } => {}
        }
        self.front.client.send(line);
    }

    fn initialized(&mut self, outcome: Outcome<'_>) {
        let Some(running) = &mut self.running else {
            return;
        };
        if let Err(error) = outcome {
            report(format_args!("server refused initialize: {}", error.get()));
            running.server.signal(Signal::KILL);
            return;
        }

        running
            .server
            .send(message::notification("notifications/initialized"));
        running.ready = true;
        self.stop_at = None;
        for waiting in mem::take(&mut self.queue) {
            match waiting.id {
                Some(id) => self.deliver(id, waiting.line, waiting.attempt),
                None => self.notify(waiting.line),
            }
        }
        if self.closing {
            self.restart_grace(STOP_GRACE);
        }
    }

    fn end(&mut self) {
        self.stop_at = None;
        let Some(running) = self.running.take() else {
            return;
        };
        if !running.ready {
            self.refuse_queue();
        }

        let mut unread = calls(running.server.unread());
        for call in mem::take(&mut self.in_flight) {
            match unread.remove(&call.id.to_string()) {
                Some(line)
                    if !call.cancelled && call.attempt == Attempt::First && !self.signalled =>
                {
                    self.queue.push(Queued {
                        id: Some(call.id),
                        line,
                        attempt: Attempt::Last,
                    });
                }
                _ => self.give_up(&call),
            }
        }
        self.start();
    }

    fn give_up(&mut self, call: &InFlight) {
        if !call.cancelled {
            self.front.client.reject(&call.id, message::OUTCOME_UNKNOWN);
        }
    }

    fn refuse_queue(&mut self) {
        for call in mem::take(&mut self.queue) {
            if let Some(id) = call.id {
                self.front.client.reject(&id, message::NOT_STARTED);
            }
        }
    }
}

/// The requests among these lines, by ID.
fn calls(lines: Vec<Vec<u8>>) -> BTreeMap<String, Vec<u8>> {
    lines
        .into_iter()
        .filter_map(|line| match Message::parse(&line) {
            Message::Request { id, .. } => Some((id.to_string(), line)),
            Message::Notification { .. } | Message::Reply { .. } | Message::Invalid(_) => None,
        })
        .collect()
}
