use std::env;
use std::ffi::OsString;
use std::io::{self, Write};
use std::path::PathBuf;
use std::process::ExitCode;

use mcp_lazy::{ServerCommand, capture, report, serve};

const USAGE: &str = "usage: mcp-lazy (--capture|--manifest) FILE -- COMMAND [ARG...]";

enum Mode {
    Capture,
    Serve,
}

struct Invocation {
    mode: Mode,
    manifest: PathBuf,
    server: ServerCommand,
}

fn parse(mut args: impl Iterator<Item = OsString>) -> Option<Invocation> {
    let mode = args.next()?;
    let mode = match mode.to_str()? {
        "--capture" => Mode::Capture,
        "--manifest" => Mode::Serve,
        _ => return None,
    };
    let manifest = args.next().filter(|file| !file.is_empty())?;
    args.next().filter(|separator| separator == "--")?;
    let program = args.next().filter(|program| !program.is_empty())?;

    Some(Invocation {
        mode,
        manifest: manifest.into(),
        server: ServerCommand::new(program, args.collect()),
    })
}

fn main() -> ExitCode {
    let Some(invocation) = parse(env::args_os().skip(1)) else {
        let _ = writeln!(io::stderr(), "{USAGE}");
        return ExitCode::from(2);
    };
    let outcome = match invocation.mode {
        Mode::Capture => capture(&invocation.manifest, &invocation.server),
        Mode::Serve => serve(&invocation.manifest, invocation.server),
    };

    outcome.unwrap_or_else(|error| {
        report(format_args!("{error:#}"));
        ExitCode::FAILURE
    })
}
