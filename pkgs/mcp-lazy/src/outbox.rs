use std::io::{self, Write};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::time::Duration;

use anyhow::Result;

use crate::server::background;

/// Writes lines from a thread of its own, so a reader that stops reading can't also hold up a
/// signal, a deadline or the other direction.
#[derive(Debug)]
pub(crate) struct Outbox {
    lines: Sender<Vec<u8>>,
    waiting: Arc<AtomicUsize>,
    unwritten: Receiver<Vec<Vec<u8>>>,
}

impl Outbox {
    pub(crate) fn open(
        name: &str,
        mut pipe: impl Write + Send + 'static,
        lost: impl FnOnce(io::Error) + Send + 'static,
    ) -> Result<Self> {
        let (lines, queued) = unbounded::<Vec<u8>>();
        let (leave, unwritten) = mpsc::sync_channel(1);
        let waiting = Arc::new(AtomicUsize::new(0));

        let left = Arc::clone(&waiting);
        background(name, move || {
            let mut refused = Vec::new();
            for line in &queued {
                if let Err(error) = pipe.write_all(&line).and_then(|()| pipe.flush()) {
                    lost(error);
                    refused.push(line);
                    break;
                }
                left.fetch_sub(1, Ordering::SeqCst);
            }
            refused.extend(queued);
            let _ = leave.send(refused);
        })?;

        Ok(Self {
            lines,
            waiting,
            unwritten,
        })
    }

    pub(crate) fn send(&self, line: Vec<u8>) {
        self.waiting.fetch_add(1, Ordering::SeqCst);
        let _ = self.lines.send(line);
    }

    pub(crate) fn is_behind(&self) -> bool {
        self.waiting.load(Ordering::SeqCst) > 0
    }

    /// Closes the pipe once everything is written. Returns the lines that a reader who left never
    /// got, or nothing if that is still open when patience runs out.
    pub(crate) fn finish(self, patience: Duration) -> Option<Vec<Vec<u8>>> {
        drop(self.lines);
        self.unwritten.recv_timeout(patience).ok()
    }
}

#[expect(
    clippy::disallowed_methods,
    reason = "a bound would let a peer that is blocked on its output also block the input it has yet to read"
)]
pub(crate) fn unbounded<T>() -> (Sender<T>, Receiver<T>) {
    mpsc::channel()
}
