use std::ffi::OsString;
use std::io::{self, BufRead, BufReader};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, ChildStdout, Command, ExitCode, ExitStatus, Stdio};
use std::sync::mpsc::{self, Sender};
use std::thread;
use std::time::Duration;

use anyhow::{Context, Result};
use rustix::process::{Pid, Signal, kill_process_group};

use crate::outbox::Outbox;

/// How long output that is already written may take to arrive once the server is gone.
const DRAIN: Duration = Duration::from_secs(1);

#[derive(Debug)]
pub struct ServerCommand {
    program: OsString,
    args: Vec<OsString>,
}

impl ServerCommand {
    pub fn new(program: OsString, args: Vec<OsString>) -> Self {
        Self { program, args }
    }
}

#[derive(Debug)]
pub(crate) enum Event {
    Client(Vec<u8>),
    ClientGone,
    Server(Vec<u8>),
    ServerEnded(ExitStatus),
    Signal(Signal),
    Deadline,
}

/// What happens to processes the server started once it exits itself.
#[derive(Debug, Clone, Copy)]
pub(crate) enum Leftovers {
    Kill,
    Keep,
}

/// A running server in a process group of its own, so a signal also reaches what it started,
/// such as REA's Ghidra JVM.
#[derive(Debug)]
pub(crate) struct Server {
    group: Pid,
    input: Option<Outbox>,
}

impl Server {
    pub(crate) fn start(
        command: &ServerCommand,
        events: &Sender<Event>,
        leftovers: Leftovers,
    ) -> Result<Self> {
        let mut child = Command::new(&command.program)
            .args(&command.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .process_group(0)
            .spawn()
            .with_context(|| format!("cannot start {}", Path::new(&command.program).display()))?;
        let group = Pid::from_child(&child);
        let stdin = child.stdin.take().context("the server has no stdin")?;
        let stdout = child.stdout.take().context("the server has no stdout")?;

        // A server that has gone reports its own end, so a failed write says nothing new.
        let input = Outbox::open("server-input", stdin, |_| {})
            .and_then(|input| {
                watch(group, child, stdout, events, leftovers)?;
                Ok(input)
            })
            .inspect_err(|_| signal_group(group, Signal::KILL))?;

        Ok(Self {
            group,
            input: Some(input),
        })
    }

    pub(crate) fn send(&self, line: Vec<u8>) {
        if let Some(input) = &self.input {
            input.send(line);
        }
    }

    /// Whether the server has yet to read something it was sent.
    pub(crate) fn is_behind(&self) -> bool {
        self.input.as_ref().is_some_and(Outbox::is_behind)
    }

    pub(crate) fn close_input(&mut self) {
        self.input = None;
    }

    /// The lines that a server which has ended never read whole.
    pub(crate) fn unread(self) -> Vec<Vec<u8>> {
        self.input
            .and_then(|input| input.finish(DRAIN))
            .unwrap_or_default()
    }

    pub(crate) fn signal(&self, signal: Signal) {
        signal_group(self.group, signal);
    }
}

fn watch(
    group: Pid,
    mut child: Child,
    stdout: ChildStdout,
    events: &Sender<Event>,
    leftovers: Leftovers,
) -> Result<()> {
    let (open, closed) = mpsc::sync_channel::<()>(0);

    let output = events.clone();
    background("server-output", move || {
        let _open = open;
        let mut stdout = BufReader::new(stdout);
        while let Ok(Some(line)) = read_line(&mut stdout) {
            if output.send(Event::Server(line)).is_err() {
                return;
            }
        }
    })?;

    let exit = events.clone();
    background("server-exit", move || {
        let Ok(status) = child.wait() else {
            return;
        };
        match leftovers {
            Leftovers::Kill => {
                signal_group(group, Signal::KILL);
                let _ = closed.recv_timeout(DRAIN);
            }
            Leftovers::Keep => {
                let _ = closed.recv();
            }
        }
        let _ = exit.send(Event::ServerEnded(status));
    })
}

fn signal_group(group: Pid, signal: Signal) {
    let _ = kill_process_group(group, signal);
}

pub(crate) fn exit_code(status: ExitStatus) -> ExitCode {
    status
        .code()
        .and_then(|code| u8::try_from(code).ok())
        .map_or(ExitCode::FAILURE, ExitCode::from)
}

pub(crate) fn background(name: &str, work: impl FnOnce() + Send + 'static) -> Result<()> {
    thread::Builder::new()
        .name(name.to_owned())
        .spawn(work)
        .with_context(|| format!("cannot start the {name} thread"))?;

    Ok(())
}

/// The next line with anything on it, ending in exactly one newline.
pub(crate) fn read_line(input: &mut impl BufRead) -> io::Result<Option<Vec<u8>>> {
    loop {
        let mut line = Vec::new();
        if input.read_until(b'\n', &mut line)? == 0 {
            return Ok(None);
        }

        let length = line.trim_ascii_end().len();
        if length > 0 {
            line.truncate(length);
            line.push(b'\n');
            return Ok(Some(line));
        }
    }
}
