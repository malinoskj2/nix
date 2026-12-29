use std::io::{self, Write};
use std::mem;
use std::sync::mpsc::SyncSender;
use std::time::Duration;

use anyhow::Result;
use serde_json::{Value, json};

use crate::catalog::{Catalog, Listing};
use crate::message::{self, Fault, Fields, Message};
use crate::outbox::Outbox;
use crate::report;
use crate::server::Event;

/// The harness's end of the connection.
#[derive(Debug)]
pub(crate) struct Client {
    events: SyncSender<Event>,
    output: Output,
}

#[derive(Debug)]
enum Output {
    Direct,
    Queued(Outbox),
    Lost,
}

impl Client {
    pub(crate) fn new(events: SyncSender<Event>) -> Self {
        Self {
            events,
            output: Output::Direct,
        }
    }

    /// Once a server runs, a client that stops reading must not hold up what ends that server.
    pub(crate) fn queue_output(&mut self) -> Result<()> {
        if matches!(self.output, Output::Direct) {
            let events = self.events.clone();
            let lost = move |error| lose(&events, &error);
            self.output = Output::Queued(Outbox::open("client-output", io::stdout(), lost)?);
        }

        Ok(())
    }

    pub(crate) fn finish(&mut self, patience: Duration) {
        if let Output::Queued(outbox) = mem::replace(&mut self.output, Output::Lost) {
            outbox.finish(patience);
        }
    }

    pub(crate) fn overflowed(&self) -> bool {
        matches!(&self.output, Output::Queued(outbox) if outbox.overflowed())
    }

    pub(crate) fn lost(&self) -> bool {
        matches!(self.output, Output::Lost)
    }

    pub(crate) fn send(&mut self, line: Vec<u8>) {
        match &self.output {
            Output::Queued(outbox) => outbox.send(line),
            Output::Direct | Output::Lost => self.write(|out| out.write_all(&line)),
        }
    }

    pub(crate) fn respond(&mut self, id: &Value, result: &Fields) {
        self.send(message::response(id, result));
    }

    pub(crate) fn reject(&mut self, id: &Value, fault: Fault) {
        self.send(message::rejection(id, fault));
    }

    fn write(&mut self, fill: impl FnOnce(&mut dyn Write) -> io::Result<()>) {
        let written = match &self.output {
            Output::Direct => {
                let mut out = io::stdout().lock();
                fill(&mut out).and_then(|()| out.flush())
            }
            Output::Queued(outbox) => {
                let mut line = Vec::new();
                fill(&mut line).map(|()| outbox.send(line))
            }
            Output::Lost => Ok(()),
        };
        if let Err(error) = written {
            report(format_args!("cannot write to the client: {error}"));
            self.output = Output::Lost;
        }
    }
}

fn lose(events: &SyncSender<Event>, error: &io::Error) {
    report(format_args!("cannot write to the client: {error}"));
    let _ = events.send(Event::ClientGone);
}

/// Whether a client that asks again can be told that the lists changed since the capture.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Lists {
    Fixed,
    MayChange,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Verdict {
    Settled,
    NeedsLists,
    NeedsServer,
}

/// The part of the server that the stand-in plays itself, from the capture.
#[derive(Debug)]
pub(crate) struct Front {
    pub(crate) catalog: Catalog,
    pub(crate) client: Client,
    lists: Lists,
    params: Option<Fields>,
}

impl Front {
    pub(crate) fn new(catalog: Catalog, client: Client, lists: Lists) -> Self {
        Self {
            catalog,
            client,
            lists,
            params: None,
        }
    }

    /// The handshake for a server that starts now, in the client's name.
    pub(crate) fn initialize_request(&self) -> Vec<u8> {
        message::request(
            message::INITIALIZE_ID,
            "initialize",
            &self.initialize_params(),
        )
    }

    pub(crate) fn initialize_params(&self) -> Fields {
        self.params.clone().unwrap_or_default()
    }

    /// Settles a line that arrives while no server runs, if it can.
    pub(crate) fn settle(&mut self, line: &[u8]) -> Verdict {
        match Message::parse(line) {
            Message::Request { id, method, params } => {
                self.answer(&id, &method, message::fields(params))
            }
            Message::Notification { .. } | Message::Reply { .. } => Verdict::Settled,
            Message::Invalid(fault) => {
                self.client.reject(&Value::Null, fault);
                Verdict::Settled
            }
        }
    }

    pub(crate) fn answer(&mut self, id: &Value, method: &str, params: Fields) -> Verdict {
        match method {
            "initialize" => self.initialize(id, params),
            "ping" => self.client.respond(id, &Fields::new()),
            // Claude Code opens with this probe for the MCP revisions that have no initialize.
            // Method not found is the answer after which it falls back to initialize.
            "server/discover" => self.client.reject(id, message::UNKNOWN_METHOD),
            _ => match Listing::from_method(method) {
                Some(listing) if self.catalog.has(listing) => self.list(id, listing),
                Some(_) if self.catalog.is_listed() => {
                    self.client.reject(id, message::UNKNOWN_METHOD);
                }
                _ if self.params.is_none() => self.client.reject(id, message::UNINITIALIZED),
                Some(_) => return Verdict::NeedsLists,
                None => return Verdict::NeedsServer,
            },
        }

        Verdict::Settled
    }

    fn initialize(&mut self, id: &Value, mut params: Fields) {
        let mut answer = match self.catalog.initialize() {
            Ok(answer) => answer,
            Err(error) => {
                report(format_args!("{error:#}"));
                self.client.reject(id, message::UNREADABLE_CATALOG);
                return;
            }
        };

        let newest = answer
            .get("protocolVersion")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let version = match params.get("protocolVersion").and_then(Value::as_str) {
            Some(asked) if asked <= newest => asked.to_owned(),
            _ => newest.to_owned(),
        };
        params.insert("protocolVersion".to_owned(), json!(version));
        answer.insert("protocolVersion".to_owned(), json!(version));
        if self.lists == Lists::MayChange {
            announce_changes(&mut answer);
        }

        self.params = Some(params);
        self.client.respond(id, &answer);
    }

    fn list(&mut self, id: &Value, listing: Listing) {
        let Self {
            catalog, client, ..
        } = self;
        client.write(|out| {
            write!(out, r#"{{"jsonrpc":"2.0","id":{id},"result":"#)?;
            catalog.write_result(listing, out)?;
            out.write_all(b"}\n")
        });
    }
}

fn announce_changes(initialize: &mut Fields) {
    let Some(Value::Object(capabilities)) = initialize.get_mut("capabilities") else {
        return;
    };
    for listing in Listing::ALL {
        if let Some(Value::Object(capability)) = capabilities.get_mut(listing.capability()) {
            capability.insert("listChanged".to_owned(), json!(true));
        }
    }
}
