use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::process::{ExitCode, ExitStatus};
use std::sync::mpsc::Receiver;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail, ensure};
use rustix::process::Signal;
use serde_json::json;
use serde_json::value::RawValue;

use crate::catalog::{Catalog, Listing, exits_when_idle};
use crate::message::{self, Fields};
use crate::outbox::unbounded;
use crate::server::{Event, Leftovers, Server, ServerCommand, exit_code};

/// Asked with a version no server supports, a server answers with its newest.
const PROBE_VERSION: &str = "9999-12-31";

const BUILD_PATIENCE: Duration = Duration::from_secs(300);
const SESSION_PATIENCE: Duration = Duration::from_secs(60);

type Answer = Result<Box<RawValue>, Box<RawValue>>;
type Results = BTreeMap<&'static str, BTreeMap<&'static str, Vec<Box<RawValue>>>>;

/// Runs the server once and writes what it answers to the handshake and the list requests.
pub fn capture(manifest: &Path, command: &ServerCommand) -> Result<ExitCode> {
    let mut params = Fields::new();
    params.insert("protocolVersion".to_owned(), json!(PROBE_VERSION));
    params.insert("capabilities".to_owned(), json!({}));
    params.insert(
        "clientInfo".to_owned(),
        json!({ "name": "mcp-lazy", "version": "1" }),
    );

    let mut probe = Probe::start(command, BUILD_PATIENCE)?;
    let captured = probe
        .collect(&params)
        .and_then(|captured| {
            ensure!(captured.has_tools(), "the server offers no tools");
            Ok(captured)
        })
        .inspect_err(|_| probe.server.signal(Signal::KILL))?;
    fs::write(manifest, captured.manifest()?)
        .with_context(|| format!("cannot write {}", manifest.display()))?;

    if exits_when_idle(&message::fields(Some(&captured.initialize))) {
        probe.server.close_input();
        return probe.ended().map(exit_code);
    }
    probe.server.signal(Signal::KILL);

    Ok(ExitCode::SUCCESS)
}

/// Runs the server just long enough to learn what it offers in this session's folder.
pub(crate) fn discover(command: &ServerCommand, params: &Fields) -> Result<Catalog> {
    let mut probe = Probe::start(command, SESSION_PATIENCE)?;
    let captured = probe.collect(params);
    probe.server.signal(Signal::KILL);

    Catalog::from_manifest(captured?.manifest()?)
}

struct Captured {
    initialize: Box<RawValue>,
    results: Results,
}

impl Captured {
    fn has_tools(&self) -> bool {
        self.results
            .get(Listing::Tools.method())
            .and_then(|result| result.get(Listing::Tools.items()))
            .is_some_and(|tools| !tools.is_empty())
    }

    fn manifest(&self) -> Result<String> {
        let results = serde_json::to_string(&self.results)?;
        Ok(format!(
            r#"{{"initialize":{},"results":{results}}}"#,
            self.initialize.get()
        ))
    }
}

struct Probe {
    server: Server,
    events: Receiver<Event>,
    deadline: Instant,
    requests: u32,
}

impl Probe {
    fn start(command: &ServerCommand, patience: Duration) -> Result<Self> {
        let (sender, events) = unbounded();
        Ok(Self {
            server: Server::start(command, &sender, Leftovers::Kill)?,
            events,
            deadline: Instant::now() + patience,
            requests: 0,
        })
    }

    fn collect(&mut self, params: &Fields) -> Result<Captured> {
        let initialize = self
            .request("initialize", params)?
            .map_err(|error| anyhow!("server refused initialize: {}", error.get()))?;
        self.server
            .send(message::notification("notifications/initialized"));

        let offered = message::fields(Some(&initialize));
        let mut results = Results::new();
        for listing in Listing::ALL {
            if !listing.offered_by(&offered) {
                continue;
            }
            if let Some(items) = self.list(listing)? {
                results.insert(listing.method(), BTreeMap::from([(listing.items(), items)]));
            }
        }

        Ok(Captured {
            initialize,
            results,
        })
    }

    /// The whole list, or nothing if the server has no such request. No capability announces
    /// resource templates, so a server with resources may still lack them.
    fn list(&mut self, listing: Listing) -> Result<Option<Vec<Box<RawValue>>>> {
        let mut items = Vec::new();
        let mut params = Fields::new();
        loop {
            let page = match self.request(listing.method(), &params)? {
                Ok(page) => page,
                Err(error)
                    if listing == Listing::ResourceTemplates
                        && message::is_unknown_method(&error) =>
                {
                    return Ok(None);
                }
                Err(error) => bail!("{} failed: {}", listing.method(), error.get()),
            };
            let page: BTreeMap<String, &RawValue> = serde_json::from_str(page.get())?;
            let part = page
                .get(listing.items())
                .with_context(|| format!("{} has no {}", listing.method(), listing.items()))?;
            items.extend(serde_json::from_str::<Vec<Box<RawValue>>>(part.get())?);

            let cursor = page
                .get("nextCursor")
                .and_then(|cursor| serde_json::from_str::<String>(cursor.get()).ok());
            let Some(cursor) = cursor else {
                return Ok(Some(items));
            };
            params.insert("cursor".to_owned(), json!(cursor));
        }
    }

    fn request(&mut self, method: &str, params: &Fields) -> Result<Answer> {
        self.requests += 1;
        let id = format!("mcp-lazy-{}", self.requests);
        self.server.send(message::request(&id, method, params));

        loop {
            match self.next()? {
                Event::Server(line) => match message::reply_to(&line, &id) {
                    Some(Ok(result)) => return Ok(Ok(result.to_owned())),
                    Some(Err(error)) => return Ok(Err(error.to_owned())),
                    None => {}
                },
                Event::ServerEnded(status) => bail!("server ended during {method}: {status}"),
                Event::Client(_) | Event::ClientGone | Event::Signal(_) | Event::Deadline => {}
            }
        }
    }

    fn ended(&mut self) -> Result<ExitStatus> {
        loop {
            if let Event::ServerEnded(status) = self.next()? {
                return Ok(status);
            }
        }
    }

    fn next(&self) -> Result<Event> {
        let left = self.deadline.saturating_duration_since(Instant::now());
        self.events
            .recv_timeout(left)
            .context("no answer from the server")
    }
}
