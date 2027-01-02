import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const program = process.env.RUST_LINTS

const warning = (code, text, more = {}) => JSON.stringify({
  reason: 'compiler-message',
  message: {
    level: 'warning', code: { code }, message: text, rendered: `${text} é\n`,
    spans: [{ is_primary: true, file_name: 'app/src/lib.rs', line_start: 3, column_start: 1 }], ...more,
  },
})

function fixture(check, { clippy = [], clippyStatus = 0, dylint = [], dylintStatus = 0, members = ['app'] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'rust-lints-cli-'))
  try {
    const data = join(root, 'data')
    const bin = join(root, 'bin')
    for (const directory of [data, bin, join(data, 'lib')]) mkdirSync(directory)
    const calls = join(root, 'calls')
    const metadata = {
      workspace_root: root, target_directory: join(root, 'target'), workspace_members: members,
      packages: [...members, 'outsider'].map(name => ({ id: name, name, manifest_path: join(root, name, 'Cargo.toml') })),
    }
    for (const name of members) {
      mkdirSync(join(root, name))
      writeFileSync(join(root, name, 'Cargo.toml'), '')
    }
    const fake = (lines, status) => `process.stdout.write(${JSON.stringify(lines.map(line => `${line}\n`).join(''))}); process.stderr.write('one\\ntwo\\nthree\\nfour\\nfive\\nsix\\n'); process.exitCode = ${status}`
    writeFileSync(join(bin, 'cargo'), `#!${process.execPath}
const { appendFileSync } = process.getBuiltinModule('node:fs')
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args: process.argv.slice(2), env: Object.fromEntries(['CLIPPY_CONF_DIR', 'RUSTC_WRAPPER', 'RUST_LINTS_RUSTC_WRAPPER', 'RUSTUP_TOOLCHAIN'].map(name => [name, process.env[name]])) }) + '\\n')
if (process.argv[2] === 'metadata') process.stdout.write(${JSON.stringify(JSON.stringify(metadata))})
else if (process.argv[2] === 'clippy') { ${fake(clippy, clippyStatus)} }
else { ${fake(dylint, dylintStatus)} }
`, { mode: 0o755 })
    writeFileSync(join(data, 'clippy.toml'), '')
    writeFileSync(join(data, 'dylint-lints.txt'), 'detached_spawn\n')
    writeFileSync(join(data, 'clippy-groups.json'), '{"pedantic": ["doc_markdown"]}')
    writeFileSync(join(data, 'lib', 'libx.so'), '')
    writeFileSync(join(data, 'lints.toml'), '[workspace.lints.clippy]\npedantic = { level = "deny", priority = -1 }\nunwrap_used = "warn"\n')
    check({
      data, root, member: join(root, members[0]),
      calls: () => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [],
      generated: join(root, 'target', 'rust-lints', 'clippy-conf', 'clippy.toml'),
      run: (args, env = {}) => {
        const { status, stdout, stderr, error } = spawnSync(program, args, {
          encoding: 'utf8', cwd: root,
          env: { ...process.env, PATH: bin, RUST_LINTS_DATA: data, CLIPPY_CONF_DIR: '', RUST_LINTS_CARGO_DYLINT: join(bin, 'cargo'), RUSTC_WRAPPER: '/opt/sccache', RUSTUP_TOOLCHAIN: 'nightly', ...env },
        })
        if (error) throw error
        return { status, stdout: stdout.replaceAll(root, 'ROOT'), stderr: stderr.replaceAll(root, 'ROOT') }
      },
    })
  } finally {
    rmSync(root, { recursive: true })
  }
}

test('runs both passes and reports what they find', () => {
  fixture(({ run, calls, root, data }) => {
    const report = run(['--json', '--offline', '--', '--features', 'x'])
    assert.equal(report.status, 1, report.stderr)
    assert.match(report.stdout, /one \\u00e9/)
    const { status, findings, errors, passes, log, flags } = JSON.parse(report.stdout)
    assert.deepEqual([status, errors, passes, log], ['findings', [], { clippy: 0, dylint: 0 }, 'ROOT/target/rust-lints/cargo.log'])
    assert.deepEqual(findings.map(({ lint, tool, policy }) => [lint, tool, policy]), [
      ['clippy::doc_markdown', 'clippy', 'deny'], ['clippy::other', 'clippy', null], ['detached_spawn', 'dylint', 'warn'],
    ])
    assert.deepEqual(flags, { 'app/Cargo.toml': ['-W', 'clippy::pedantic', '-W', 'clippy::unwrap_used'] })
    const common = ['--message-format=json', '--all-targets', '--keep-going', '--locked', '--offline', '--features', 'x']
    const [metadata, clippy, dylint] = calls()
    assert.deepEqual(metadata.args, ['metadata', '--locked', '--format-version', '1', '--offline'])
    assert.deepEqual(clippy.args, ['clippy', '--no-deps', '--target-dir', join(root, 'target/rust-lints/clippy'), '-p', 'app', ...common, '--', '-W', 'clippy::pedantic', '-W', 'clippy::unwrap_used'])
    assert.deepEqual(dylint.args, ['dylint', '--lib-path', join(data, 'lib/libx.so'), '--', '-p', 'app', ...common])
    assert.deepEqual(clippy.env, { CLIPPY_CONF_DIR: join(root, 'target/rust-lints/clippy-conf'), RUSTC_WRAPPER: join(data, 'rust-lints-rustc-wrapper'), RUST_LINTS_RUSTC_WRAPPER: '/opt/sccache' })
    assert.deepEqual(dylint.env, { ...clippy.env, CLIPPY_CONF_DIR: '' })
    assert.equal(run(['--manifest-path', 'x/Cargo.toml', '-vpapp']).stdout, `one é
one é
two é

findings by lint:
      1 clippy::doc_markdown
      1 clippy::other
      1 detached_spawn

rust-lints: 3 findings (cargo log: ROOT/target/rust-lints/cargo.log)
`.replace('one é\none é\ntwo é', 'one é\ntwo é\none é'))
    assert.deepEqual(calls()[3].args.slice(-2), ['--manifest-path', 'x/Cargo.toml'])
    assert.match(readFileSync(join(root, 'target/rust-lints/cargo.log'), 'utf8'), /^\$ cargo clippy --no-deps .*\none\ntwo\n.*\nfive\nsix\n\$ .*cargo dylint /s)
  }, {
    clippy: [warning('clippy::doc_markdown', 'one'), warning('clippy::doc_markdown', 'one'), warning('clippy::other', 'two'), 'not json', '{"reason":"build-finished"}', warning('dead_code', 'x', { spans: [{ is_primary: true, file_name: '/elsewhere/a.rs', line_start: 1, column_start: 1 }] })],
    dylint: [warning('clippy::other', 'two'), warning('detached_spawn', 'one'), warning(null, '3 warnings emitted', { code: null, spans: [] })],
  })
})

test('a pass that fails without a compiler error fails the run', () => {
  fixture(({ run }) => {
    const human = run([])
    assert.equal(human.status, 2)
    assert.equal(human.stdout, `app/src/lib.rs:3:1: warning [dead_code] d
E0425 é
dylint pass exited with status 42 without a compiler error:
two
three
four
five
six

findings by lint:
      1 dead_code

rust-lints: failed (cargo log: ROOT/target/rust-lints/cargo.log)
`)
    assert.equal(JSON.parse(run(['--json']).stdout).status, 'failed')
  }, { clippy: [warning('E0425', 'E0425', { level: 'error' }), warning('dead_code', 'd')], clippyStatus: 101, dylint: [warning('dead_code', 'd')], dylintStatus: 42 })
})

test('members with their own levels get their own Clippy pass', () => {
  fixture(({ run, root, calls }) => {
    writeFileSync(join(root, 'Cargo.toml'), '[workspace.lints.rust]\nunsafe_code = "forbid"\n')
    writeFileSync(join(root, 'b/Cargo.toml'), '[lints]\nworkspace = true\n')
    writeFileSync(join(root, 'c/Cargo.toml'), '[lints.clippy]\nunwrap_used = { level = "allow", priority = 1 }\n')
    assert.equal(run(['--no-dylint']).stdout, `project sets clippy::unwrap_used = allow (ours: warn, differs between members) in c/Cargo.toml
project sets unsafe_code = forbid (ours: unset, differs between members) in b/Cargo.toml

rust-lints: clean (cargo log: ROOT/target/rust-lints/cargo.log)
`)
    const passes = calls().slice(1).map(({ args }) => args.filter((arg, index) => args[index - 1] === '-p').concat(args.slice(args.indexOf('--'))))
    assert.deepEqual(passes, [
      ['a', 'd', '--', '-W', 'clippy::pedantic', '-W', 'clippy::unwrap_used'],
      ['b', '--', '-W', 'clippy::pedantic', '-W', 'clippy::unwrap_used', '-F', 'unsafe_code'],
      ['c', '--', '-W', 'clippy::pedantic', '-A', 'clippy::unwrap_used'],
    ])
    const flags = run(['--print-flags', '-p', 'c'])
    assert.equal(flags.status, 0)
    assert.match(flags.stdout, /\nrust-lints: clean\nc\/Cargo.toml: -W clippy::pedantic -A clippy::unwrap_used\n$/)
    const unknown = run(['--json', '-p', 'zz', '-p', 'outsider'])
    assert.equal(unknown.status, 2)
    assert.deepEqual(JSON.parse(unknown.stdout), { status: 'failed', errors: ['not workspace members: outsider, zz'] })
  }, { members: ['d', 'c', 'b', 'a'] })
})

test('the generated Clippy config holds ours and the project\'s settings', () => {
  fixture(({ data, root, run, generated }) => {
    writeFileSync(join(data, 'clippy.toml'), [
      'threshold = 6', 'same = 1', 'nested = [{ enabled = true, count = 2 }]', 'names = ["a", "b\\"c"]', '2 = 2',
      'disallowed-types = ["a", { path = "b", reason = "old" }, "c"]',
      '[section]', 'x = 1.5', '[section.inner]', '"y z" = []', '',
    ].join('\n'))
    writeFileSync(join(root, 'clippy.toml'), [
      'threshold = 9', 'same = 1.0', 'nested = [{ count = 2, enabled = true }]', 'extra = "tab\\there"',
      'disallowed-types = [{ path = "a", reason = "new" }, "b"]',
      `disallowed-methods = [{ path = "m", reason = "${'long '.repeat(20)}" }]`, '',
    ].join('\n'))
    const result = run(['--json', '--no-clippy', '--no-dylint'])
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout).clippy_config_overrides, ['threshold'])
    assert.equal(readFileSync(generated, 'utf8'), `threshold = 9
same = 1.0
nested = [
    { count = 2, enabled = true },
]
names = [
    "a",
    "b\\"c",
]
2 = 2
disallowed-types = [
    "c",
    { path = "a", reason = "new" },
    "b",
]
extra = "tab\\there"

[section]
x = 1.5

[section.inner]
"y z" = []

[[disallowed-methods]]
path = "m"
reason = "${'long '.repeat(20)}"
`)
  })
})

test('invalid settings stop the run before it writes a config', () => {
  fixture(({ root, run, generated }) => {
    for (const [input, error] of [
      ['a = 1\ndate = 2024-02-30', /^ROOT\/clippy\.toml:2:/],
      ['a = 1\r\nb = "\\e"', /^ROOT\/clippy\.toml:2:/],
      ['a = 1\na = 2', /^ROOT\/clippy\.toml:2:/],
      [Buffer.from([0x61, 0x3d, 0x22, 0xff, 0x22]), /^ROOT\/clippy\.toml:/],
      ['disallowed-methods = "x"', /^ROOT\/clippy\.toml: disallowed-methods must be an array$/],
      ['disallowed-types = [{ reason = "x" }]', /^ROOT\/clippy\.toml: disallowed-types\[0\] must supply a scalar path$/],
      ['disallowed-macros = ["a", { path = [] }]', /^ROOT\/clippy\.toml: disallowed-macros\[1\] must supply a scalar path$/],
    ]) {
      writeFileSync(join(root, 'clippy.toml'), input)
      for (const flag of ['--print-flags', '--no-dylint']) {
        const json = run(['--json', flag])
        assert.equal(json.status, 2)
        const { status, errors } = JSON.parse(json.stdout)
        assert.equal(status, 'failed')
        assert.match(errors[0], error)
        const human = run([flag])
        assert.equal(human.status, 2)
        assert.equal(human.stderr, `rust-lints: ${errors[0]}\n`)
        assert.equal(existsSync(generated), false)
      }
    }
  })
})

test('Clippy, not this tool, judges what kind of scalar a disallowed path is', () => {
  fixture(({ root, run, generated }) => {
    writeFileSync(join(root, 'clippy.toml'), 'disallowed-macros = [{ path = 7 }]\n')
    assert.doesNotMatch(run(['--json', '--print-flags']).stdout, /"status"/)
    assert.equal(run(['--no-clippy', '--no-dylint']).status, 0)
    assert.equal(readFileSync(generated, 'utf8'), 'disallowed-macros = [\n    { path = 7 },\n]\n')
  })
})

test('finds the preferred config and skips symlink loops', () => {
  fixture(({ data, root, member, run }) => {
    writeFileSync(join(root, 'clippy.toml'), 'a = 1\n')
    symlinkSync('.clippy.toml', join(root, '.clippy.toml'))
    symlinkSync('clippy.toml', join(member, 'clippy.toml'))
    rmSync(join(data, 'clippy-groups.json'))
    symlinkSync('clippy-groups.json', join(data, 'clippy-groups.json'))
    writeFileSync(join(member, '.clippy.toml'), '')
    const quiet = ['--json', '--no-clippy', '--no-dylint']
    assert.deepEqual(JSON.parse(run(quiet).stdout).notes, [
      'merged project clippy config ROOT/clippy.toml', 'member clippy config not merged: ROOT/app/.clippy.toml',
    ])
    assert.equal(JSON.parse(run(quiet, { CLIPPY_CONF_DIR: member }).stdout).notes[0], 'merged project clippy config ROOT/app/.clippy.toml')
  })
})

test('refuses a wrong command line before it runs Cargo', () => {
  fixture(({ run, calls }) => {
    for (const args of [['--message-format', 'xml'], ['--json=x'], ['--no'], ['-vx'], ['--package']]) {
      assert.equal(run(args).status, 2, args.join(' '))
    }
    assert.match(run(['--paths']).stdout, /^lints\.toml: ROOT\/data\/lints\.toml\n.*\ndylint library: ROOT\/data\/lib\/libx\.so\n$/s)
    assert.deepEqual(calls(), [])
  })
})

test('explains a missing lock file', () => {
  fixture(({ root, run }) => {
    writeFileSync(join(root, 'bin/cargo'), '#!/bin/sh\necho "needs to be updated but --locked was passed" >&2\nexit 101\n', { mode: 0o755 })
    const failed = run(['--json'])
    assert.equal(failed.status, 2)
    assert.deepEqual(JSON.parse(failed.stdout).errors, ['cargo metadata failed:\nneeds to be updated but --locked was passed\nrust-lints runs Cargo with --locked and never writes Cargo.lock; create or update it first.'])
  })
})
