mod capture;
mod catalog;
mod client;
mod message;
mod outbox;
mod relay;
mod restartable;
mod serve;
mod server;

use std::fmt::Display;
use std::io::{self, Write};

pub use capture::capture;
pub use serve::serve;
pub use server::ServerCommand;

pub fn report(message: impl Display) {
    let _ = writeln!(io::stderr(), "mcp-lazy: {message}");
}
