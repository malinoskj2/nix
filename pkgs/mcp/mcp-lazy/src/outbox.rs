use std::cell::Cell;
use std::io::{self, Write};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::time::Duration;

use anyhow::Result;

use crate::server::background;

pub(crate) const MAX_PENDING: usize = 256;
pub(crate) const MAX_BYTES: usize = 32 * 1024 * 1024;

/// Writes lines from a thread of its own, so a reader that stops reading can't also hold up a
/// signal, a deadline or the other direction.
#[derive(Debug)]
pub(crate) struct Outbox {
    lines: SyncSender<Vec<u8>>,
    waiting: Arc<AtomicUsize>,
    overflow: Cell<bool>,
    unwritten: Receiver<(Vec<u8>, Receiver<Vec<u8>>)>,
}

impl Outbox {
    pub(crate) fn open(
        name: &str,
        mut pipe: impl Write + Send + 'static,
        lost: impl FnOnce(io::Error) + Send + 'static,
    ) -> Result<Self> {
        let (lines, queued) = mpsc::sync_channel::<Vec<u8>>(MAX_PENDING);
        let (leave, unwritten) = mpsc::sync_channel(1);
        let waiting = Arc::new(AtomicUsize::new(0));

        let left = Arc::clone(&waiting);
        background(name, move || {
            for line in &queued {
                if let Err(error) = pipe.write_all(&line).and_then(|()| pipe.flush()) {
                    lost(error);
                    let _ = leave.send((line, queued));
                    return;
                }
                left.fetch_sub(line.len(), Ordering::SeqCst);
            }
        })?;

        Ok(Self {
            lines,
            waiting,
            overflow: Cell::new(false),
            unwritten,
        })
    }

    pub(crate) fn send(&self, line: Vec<u8>) {
        if self.overflow.get() {
            return;
        }
        let bytes = self.waiting.fetch_add(line.len(), Ordering::SeqCst) + line.len();
        if bytes > MAX_BYTES || self.lines.try_send(line).is_err() {
            self.overflow.set(true);
        }
    }

    pub(crate) fn overflowed(&self) -> bool {
        self.overflow.get()
    }

    pub(crate) fn is_behind(&self) -> bool {
        self.waiting.load(Ordering::SeqCst) > 0
    }

    /// Closes the pipe once everything is written. Returns the lines that a reader who left never
    /// got, or nothing if that is still open when patience runs out.
    pub(crate) fn finish(self, patience: Duration) -> Option<Vec<Vec<u8>>> {
        drop(self.lines);
        let (first, rest) = self.unwritten.recv_timeout(patience).ok()?;
        Some(std::iter::once(first).chain(rest).collect())
    }
}
