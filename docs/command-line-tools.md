# Command-line tools

How our command-line tools behave, and how to write one.

## Language

Write a command-line tool in [Blood](https://blood-lang.org). Write a script that
does one straightforward thing, such as calling a few programs in order, in Bash.
Tools in another language stay in it until they are ported.

- Blood's encryption and TLS are unaudited. Use `curl`, `ssh`, `sops` and similar
  programs for anything secret or encrypted.
- Its ownership checker still accepts some unsafe programs, so a passing build
  doesn't prove memory safety.
- `pkgs.blood` is the official x86_64 and arm64 Linux release, so tools that
  `mac-vm` or `pi` installs can be written in it. `home` can't run the arm64
  one: `checks.aarch64-linux` tests it on `mac-vm` or GitHub's arm64 runner.
- If Blood can't do something a tool needs, leave the tool as it is and report it.

## Standard

1. **Help.** `-h` and `--help` work at every level, print on stdout and exit 0.
   `tool help` is the same as `tool --help`, even for a tool whose argument could be
   that word. Write `tool -- help` to mean the word. Only a tool that hands its words to
   another program, such as `qwen-opencode`, passes `help` on.
   Help describes each command and option, gives the defaults and has an example.
2. **Arguments.** Every argument is used or refused, including extra ones. An option
   with a value is refused when it's repeated, unless it takes a list. Repeating an
   on/off flag changes nothing. A value that starts with `--`, or with one of the tool's short
   options such as `-h`, is written `--option=value`. A tool that deletes, switches
   or stops something does nothing without arguments.
3. **Exit codes.** 0 is success, 1 is a failure or findings, and 2 is a command
   line the tool refuses. Help lists any other code.
4. **Output.** Data goes to stdout and everything else to stderr. An error is
   `tool: what failed; what to do next`.
5. **JSON.** `--json` prints one value on stdout. A failure is
   `{"error": {"kind": "failed", "message": "…"}}` with the same exit code, where
   `kind` is `usage` for exit 2. A tool whose last line on stdout is its verdict, such as
   `LANDED <sha>` or `FAILED <stage> <reason>`, has no `--json`. It prints that line on every exit.
6. **Names.** One name for each concept. An option that had another name keeps it
   as an alias.

   | Option | Meaning |
   | --- | --- |
   | `--dry-run` | Show what would change and change nothing |
   | `--yes` | Confirm something that can't be undone |
   | `--force` | Override a refusal, such as overwriting a file |
   | `--out` | The file or folder to write |
   | `--limit` | The most items to return |
   | `--timeout` | Seconds to wait |

## Writing a tool

[`pkgs/cli/game-latency-check`](../pkgs/cli/game-latency-check) is a complete
example. A tool's folder holds:

- `package.blood`: the package, its `entry`, and the `caps` it needs. List only
  those. Without `.Net`, the tool can't open a connection itself.
- `src/`: the code, with tests in `*_tests.blood`.
- `package.nix`: a call to `blood-kit.buildTool` with the name, folder,
  description and the programs the tool runs.

Options and help come from Blood's own `cli` library. The shared library, `kit`
in [`pkgs/cli/blood-kit`](../pkgs/cli/blood-kit), adds what the standard needs:

| Call | Use |
| --- | --- |
| `kit.run<Args>(name) { args => try work(args) }` | Parses, runs, reports and picks the exit code |
| `kit.run_for_code<Args>(name) { args => try work(args) }` | The same when `work` answers the exit code itself |
| `kit.run_args_for_code<Args>(name, args) { args => try work(args) }` | The same with a command line the tool changed first |
| `kit.parse<Args>(name, args)` | Only parses, for a tool that words its own refusals |
| `fail kit.failed(message)`, `fail kit.usage(message)` | Stop with exit 1 or 2 |
| `kit.print(text)`, `kit.print_json(value)` | Write data to stdout |
| `kit.capture(argv, seconds)` | Run a program and take its output, with a time limit |
| `kit.outcome(argv, seconds)` | The same when its exit code is an answer |
| `kit.orca(args)` | Run an Orca command and take its result. Add `orca-json` to `runtimeInputs` |
| `kit.orca_reply(args, seconds)` | The same when Orca's refusal is an answer, with a time limit |
| `kit.Http.send(request)` | Make a web request through `curl`, which does the TLS and keeps headers out of the process list. Add `curl` to `runtimeInputs` |
| `kit.Scripted(answers)` | Replace those programs in tests |
| `kit.Recorded(exchanges)` | Replace web servers in tests |

Only the top-level help shows `after_help`, so put an example for each subcommand
there.

Code that only some tools share goes in a library of its own, built with
`blood-kit.buildLibrary`. A tool names it in `libraries` and in its `deps`.
[`landing-kit`](../pkgs/services/landing-kit) is one. It holds what `nix-land`, `repo-land` and
`host-switch` share, such as Git's safe settings, the landing log and the lock.

Blood has more packages, such as `toml`, outside its standard library. Depend on
one with `source: .Blood` in `package.blood`, name it in `buildTool`'s `packages`
so the Nix build gets it, and run `blood pkg lock` to record it in
`pkgs/package.lock`.

`pkgs/workspace.blood` joins the tools for work outside Nix. In a tool's folder,
run `blood test`, `blood lint` and `blood build -o /tmp/tool`. Nix gives each tool
only its own folder, its `libraries` and `kit`, so a change to one tool never rebuilds another:

```sh
nix build '.#game-latency-check'
nix build '.#game-latency-check.tests.unit'
```

`tests.unit` runs the tool's tests and lints, then checks help, refused options,
exit codes and JSON errors on the built program. A tool that hands its whole
command line to another program sets `passesArguments = true` in `buildTool`, which
skips those last checks. A tool that ends with a verdict sets `endsWithVerdict = true`,
which checks for the `FAILED usage` line instead of the JSON errors. Add `tests.unit` to
`flake/checks.nix`, for both systems if `mac-vm` or `pi` installs the tool.

Test real processes, files and signals on the built program: pass `buildTool` a
`tests` function that takes the tool and returns more derivations for
`passthru.tests`.

Blood moves only when someone moves it ([updating.md](updating.md)). Build every
Blood tool's tests when you do.
