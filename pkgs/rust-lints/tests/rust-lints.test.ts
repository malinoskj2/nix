import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArguments } from '../src/arguments.ts'
import { collect } from '../src/diagnostics.ts'
import { mergeClippyConfig, mergeLevels } from '../src/policy.ts'
import type { Member, Settings } from '../src/policy.ts'
import type { Diagnostic } from '../src/cargo.ts'
import { EXIT_FAILURE, exitStatus } from '../src/report.ts'

const ours: Settings = new Map([
  ['clippy::pedantic', { level: 'warn', priority: -1n }],
  ['clippy::unwrap_used', { level: 'warn', priority: 0n }],
  ['unsafe_code', { level: 'deny', priority: 0n }],
])

function member(settings: Settings = new Map()): ReadonlyMap<string, Member> {
  return new Map([['Cargo.toml', { name: 'app', settings }]])
}

void test('shared levels run as warnings with groups first', () => {
  const { flags, overrides } = mergeLevels(ours, member())
  assert.deepEqual(flags.get('Cargo.toml'), [
    '-W', 'clippy::pedantic', '-W', 'clippy::unwrap_used', '-W', 'unsafe_code',
  ])
  assert.deepEqual(overrides, [])
})

void test('project allows replace shared levels and are reported', () => {
  const project: Settings = new Map([
    ['clippy::unwrap_used', { level: 'allow', priority: 0n }],
    ['clippy::module_name_repetitions', { level: 'allow', priority: 0n }],
  ])
  const result = mergeLevels(ours, member(project))
  const flags = result.flags.get('Cargo.toml')
  assert.ok(flags)
  assert.ok(!flags.slice(0, flags.indexOf('unsafe_code')).includes('clippy::unwrap_used'))
  assert.deepEqual(flags.slice(-4), ['-A', 'clippy::module_name_repetitions', '-A', 'clippy::unwrap_used'])
  const reported = new Map(result.overrides.map(item => [item.lint, item]))
  assert.equal(reported.get('clippy::unwrap_used')?.ours, 'warn')
  assert.equal(reported.get('clippy::module_name_repetitions')?.ours, null)
  assert.equal(reported.get('clippy::unwrap_used')?.mixed, false)
})

void test('individual levels follow every group', () => {
  const shared = new Map(ours).set('clippy::must_use_candidate', { level: 'allow', priority: 0n })
  const project: Settings = new Map([['clippy::pedantic', { level: 'warn', priority: -1n }]])
  const flags = mergeLevels(shared, member(project)).flags.get('Cargo.toml')
  assert.ok(flags)
  assert.deepEqual(flags.slice(0, 2), ['-W', 'clippy::pedantic'])
  assert.ok(flags.indexOf('clippy::pedantic') < flags.indexOf('clippy::must_use_candidate'))
  assert.equal(flags[flags.indexOf('clippy::must_use_candidate') - 1], '-A')
})

void test('project forbid keeps its level', () => {
  const project: Settings = new Map([['unsafe_code', { level: 'forbid', priority: 0n }]])
  const { flags } = mergeLevels(ours, member(project))
  assert.deepEqual(flags.get('Cargo.toml')?.slice(-2), ['-F', 'unsafe_code'])
})

void test('workspace members retain their own levels', () => {
  const members = new Map<string, Member>([
    ['a/Cargo.toml', { name: 'a', settings: new Map([['unsafe_code', { level: 'allow', priority: 0n }]]) }],
    ['b/Cargo.toml', { name: 'b', settings: new Map([['unsafe_code', { level: 'deny', priority: 0n }]]) }],
    ['c/Cargo.toml', { name: 'c', settings: new Map() }],
  ])
  const { flags, overrides } = mergeLevels(ours, members)
  assert.deepEqual(flags.get('a/Cargo.toml')?.slice(-2), ['-A', 'unsafe_code'])
  assert.deepEqual(flags.get('b/Cargo.toml')?.slice(-2), ['-D', 'unsafe_code'])
  assert.deepEqual(flags.get('c/Cargo.toml')?.slice(-2), ['-W', 'unsafe_code'])
  assert.deepEqual(overrides.map(({ project, sources, mixed }) => [project, sources, mixed]), [
    ['allow', ['a/Cargo.toml'], true],
    ['deny', ['b/Cargo.toml'], true],
  ])
})

void test('project Clippy scalars win and disallowed lists extend by path', () => {
  const root = mkdtempSync(join(tmpdir(), 'rust-lints-test-'))
  try {
    writeFileSync(join(root, 'clippy.toml'), [
      'excessive-nesting-threshold = 9',
      'disallowed-methods = [{ path = "std::sync::mpsc::channel", reason = "ok" }, "std::process::exit"]',
    ].join('\n'))
    const data = fileURLToPath(new URL('..', import.meta.url))
    const { config, notes, overrides } = mergeClippyConfig({ data, root })
    assert.equal(config.get('excessive-nesting-threshold'), 9n)
    assert.deepEqual(overrides, ['excessive-nesting-threshold'])
    const entries = config.get('disallowed-methods')
    assert.ok(Array.isArray(entries))
    const paths = entries.map(entry => entry instanceof Map ? entry.get('path') : entry)
    assert.equal(paths.filter(path => path === 'std::sync::mpsc::channel').length, 1)
    assert.ok(paths.includes('std::process::exit'))
    assert.ok(paths.includes('tokio::sync::mpsc::unbounded_channel'))
    assert.deepEqual(notes, [`merged project clippy config ${join(root, 'clippy.toml')}`])
  } finally {
    rmSync(root, { recursive: true })
  }
})

function message(code: string | null, { file = 'src/lib.rs', level = 'warning' }: {
  file?: string
  level?: Diagnostic['message']['level']
} = {}): Diagnostic {
  return {
    reason: 'compiler-message',
    message: {
      message: 'm',
      level,
      code: code === null ? null : { code },
      rendered: 'r',
      spans: [{ is_primary: true, file_name: file, line_start: 3, column_start: 1 }],
    },
  }
}

void test('unexplained pass failure takes precedence over findings', () => {
  const { findings } = collect({
    messages: [message('dead_code')], root: '/w', ours, dylint: new Set(), groups: new Map(), seen: new Set(),
  })
  assert.equal(findings.length, 1)
  assert.equal(exitStatus({ findings, errors: ['dylint pass exited with status 42'] }), EXIT_FAILURE)
})

void test('diagnostics are deduplicated and classified by lint tool and policy', () => {
  const groups = new Map([['clippy::pedantic', new Set(['clippy::doc_markdown'])]])
  const messages = [
    message('clippy::doc_markdown'),
    message('clippy::doc_markdown'),
    message('detached_spawn'),
    message(null, { level: 'error' }),
    message('dead_code', { file: '/elsewhere/dep.rs' }),
  ]
  const { findings, errors, accounted } = collect({
    messages, root: '/w', ours, dylint: new Set(['detached_spawn']), groups, seen: new Set(),
  })
  assert.deepEqual(findings.map(finding => [finding.lint, finding.tool, finding.policy]), [
    ['clippy::doc_markdown', 'clippy', 'warn'],
    ['detached_spawn', 'dylint', 'warn'],
  ])
  assert.equal(errors.length, 1)
  assert.equal(accounted, true)
})

void test('dependency errors are preserved and account for a failed pass', () => {
  const messages = [
    message('E0425', { file: '../dep/src/lib.rs', level: 'error' }),
    message('dead_code', { file: '../dep/src/lib.rs' }),
  ]
  const { findings, errors, accounted } = collect({
    messages, root: '/w/app', ours, dylint: new Set(), groups: new Map(), seen: new Set(),
  })
  assert.deepEqual(findings, [])
  assert.deepEqual(errors, ['r'])
  assert.equal(accounted, true)
})

void test('warnings alone cannot account for a failed pass', () => {
  const { accounted } = collect({
    messages: [message('dead_code')], root: '/w', ours, dylint: new Set(), groups: new Map(), seen: new Set(),
  })
  assert.equal(accounted, false)
})

void test('a repeated error still accounts for a later failed pass', () => {
  const context = {
    messages: [message('E0425', { level: 'error' })],
    root: '/w',
    ours,
    dylint: new Set<string>(),
    groups: new Map<string, Set<string>>(),
    seen: new Set<string>(),
  }
  collect(context)
  const { errors, accounted } = collect(context)
  assert.deepEqual(errors, [])
  assert.equal(accounted, true)
})

void test('argument aliases and Cargo passthrough preserve their order', () => {
  const args = parseArguments(['-vpfirst', '--package=second', '--json', '--message-format', 'human', '--', '--features', 'foo'])
  assert.equal(args.verbose, true)
  assert.equal(args.message_format, 'human')
  assert.deepEqual(args.package, ['first', 'second'])
  assert.deepEqual(args.cargo_args, ['--features', 'foo'])
})

void test('the Clippy group generator normalizes, sorts and emits only loaded groups', () => {
  const generator = fileURLToPath(new URL('../src/clippy-groups.ts', import.meta.url))
  const result = spawnSync(process.execPath, [generator], {
    encoding: 'utf8',
    input: [
      '    clippy::individual-lint    clippy::omit-this',
      'Lint groups loaded by this crate:',
      '    clippy::restriction    clippy::z-lint, clippy::a-lint',
      '    clippy::cargo-group    clippy::c-lint',
    ].join('\n'),
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, '{\n "cargo_group": [\n  "c_lint"\n ],\n "restriction": [\n  "a_lint",\n  "z_lint"\n ]\n}')
})

void test('the Clippy group generator reads a long list that arrives in small pieces', async () => {
  const generator = fileURLToPath(new URL('../src/clippy-groups.ts', import.meta.url))
  const child = spawn(process.execPath, [generator], { stdio: ['pipe', 'pipe', 'inherit'] })
  let output = ''
  child.stdout.setEncoding('utf8').on('data', (text: string) => { output += text })
  const closed = once(child, 'close')
  const lints = Array.from({ length: 12000 }, (_, index) => `lint_${String(index).padStart(5, '0')}`)
  const input = `Lint groups loaded by this crate:\n    clippy::all    ${lints.map(name => `clippy::${name}`).join(', ')}\n`
  child.stdin.on('error', () => undefined)
  await delay(500)
  for (let start = 0; start < 100000; start += 4000) {
    child.stdin.write(input.slice(start, start + 4000))
    await delay(10)
  }
  child.stdin.end(input.slice(100000))
  assert.deepEqual(await closed, [0, null])
  assert.deepEqual(JSON.parse(output), { all: lints })
})

const runner = fileURLToPath(new URL('../src/rust-lints.ts', import.meta.url))

const usage = [
  'usage: rust-lints [-h] [--manifest-path MANIFEST_PATH]',
  '                  [--message-format {human,json}] [--json] [--verbose]',
  '                  [--offline] [--package PACKAGE] [--no-clippy] [--no-dylint]',
  '                  [--print-flags] [--paths]',
  '                  [cargo_args ...]',
  '',
].join('\n')

for (const { value, repr } of [
  { value: "a\"b'c", repr: "'a\"b\\'c'" },
  { value: 'a\n\u0001\u007f', repr: "'a\\n\\x01\\x7f'" },
]) {
  void test(`argument errors quote ${repr} like the existing CLI`, () => {
    const choice = spawnSync(process.execPath, [runner, '--message-format', value], {
      encoding: 'utf8', env: { ...process.env, COLUMNS: '80' },
    })
    assert.equal(choice.status, 2)
    assert.equal(choice.stdout, '')
    assert.equal(choice.stderr,
      `${usage}rust-lints: error: argument --message-format: invalid choice: ${repr} (choose from 'human', 'json')\n`)

    const explicit = spawnSync(process.execPath, [runner, `--json=${value}`], {
      encoding: 'utf8', env: { ...process.env, COLUMNS: '80' },
    })
    assert.equal(explicit.status, 2)
    assert.equal(explicit.stdout, '')
    assert.equal(explicit.stderr, `${usage}rust-lints: error: argument --json: ignored explicit argument ${repr}\n`)
  })
}

interface CliFixture {
  data: string
  root: string
  member: string
  generated: string
  dispatched: string
  run: (...args: string[]) => { status: number | null; stdout: string; stderr: string }
}

function withCliFixture(check: (fixture: CliFixture) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'rust-lints-cli-'))
  try {
    const data = join(root, 'data')
    const bin = join(root, 'bin')
    const member = join(root, 'app')
    for (const directory of [data, bin, member]) mkdirSync(directory)
    const manifest = join(member, 'Cargo.toml')
    const target = join(root, 'target')
    const dispatched = join(root, 'cargo-invoked')
    const metadata = {
      workspace_root: root,
      target_directory: target,
      workspace_members: ['app'],
      packages: [{ id: 'app', name: 'app', manifest_path: manifest }],
    }
    const output = JSON.stringify(JSON.stringify(metadata))
    writeFileSync(join(bin, 'cargo'), [
      `#!${process.execPath}`,
      `process.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(dispatched)}, '')`,
      `process.stdout.write(${output})`,
      '',
    ].join('\n'), { mode: 0o755 })
    for (const file of ['clippy.toml', 'dylint-lints.txt']) writeFileSync(join(data, file), '')
    writeFileSync(join(data, 'lints.toml'), '[workspace.lints]\n')
    writeFileSync(manifest, '')
    check({
      data, root, member, dispatched,
      generated: join(target, 'rust-lints', 'clippy-conf', 'clippy.toml'),
      run: (...args) => {
        const { status, stdout, stderr, error } = spawnSync(process.execPath, [runner, '--json', ...args], {
          encoding: 'utf8', cwd: root,
          env: { ...process.env, PATH: bin, RUST_LINTS_DATA: data, CLIPPY_CONF_DIR: '' },
        })
        if (error) throw error
        return { status, stdout, stderr }
      },
    })
  } finally {
    rmSync(root, { recursive: true })
  }
}

void test('the generated Clippy config retains TOML dates and compares overrides at Python precision', () => {
  withCliFixture(({ data, root, run, generated }) => {
    writeFileSync(join(data, 'clippy.toml'), [
      'offset = 2024-01-01T12:34:56.123456Z',
      'count = 1',
      'large = 9007199254740993',
      'same-offset = 2024-01-01t12:34:56.6543211z',
      'same-nested = [{ enabled = true, count = 2 }]',
      'date = 3200-02-29',
      '2 = 2',
      '1 = 1',
    ].join('\n'))
    writeFileSync(join(root, 'clippy.toml'), [
      'offset = 2024-01-01 12:34:56.123457-00:00',
      'count = 1.0',
      'large = 9007199254740993.0',
      'same-offset = 2024-01-01T09:04:56.654321999-03:30',
      'same-nested = [{ count = 2.0, enabled = 1 }]',
      'datetime = 2024-01-01T12:34:56.123456789',
      'time = 12:34:56.000001',
      'other-zone = 2024-01-01 12:34:56.999999-03:30',
      'same-date = 3200-02-29',
    ].join('\n'))
    const result = run('--no-clippy', '--no-dylint')
    assert.equal(result.status, 0, result.stderr)
    const report: unknown = JSON.parse(result.stdout)
    assert.ok(report !== null && typeof report === 'object' && 'clippy_config_overrides' in report)
    assert.deepEqual(report.clippy_config_overrides, ['offset', 'large'])
    assert.equal(readFileSync(generated, 'utf8'), [
      'offset = 2024-01-01 12:34:56.123457+00:00',
      'count = 1.0',
      'large = 9007199254740992.0',
      'same-offset = 2024-01-01 09:04:56.654321-03:30',
      'same-nested = [',
      '    { count = 2.0, enabled = 1 },',
      ']',
      'date = 3200-02-29',
      '2 = 2',
      '1 = 1',
      'datetime = 2024-01-01 12:34:56.123456',
      'time = 12:34:56.000001',
      'other-zone = 2024-01-01 12:34:56.999999-03:30',
      'same-date = 3200-02-29',
      '',
    ].join('\n'))
  })
})

void test('invalid TOML dates and disallowed lists fail before writing a config', () => {
  withCliFixture(({ root, run, generated }) => {
    const cases = [
      ['date = 2024-02-30', /invalid date/],
      ['time = 12:34', /Unexpected character/],
      ['escape = "\\e"', /escape sequence/],
      ['disallowed-methods = "x"', /disallowed-methods must be an array/],
      ['disallowed-types = [{ reason = "x" }]', /disallowed-types\[0\] must supply a scalar path/],
      ['disallowed-macros = [{ path = [] }]', /disallowed-macros\[0\] must supply a scalar path/],
    ] as const
    for (const [input, error] of cases) {
      writeFileSync(join(root, 'clippy.toml'), input)
      for (const args of [['--no-clippy', '--no-dylint'], ['--print-flags']]) {
        const result = run(...args)
        assert.equal(result.status, 1, result.stderr)
        assert.equal(result.stdout, '')
        assert.match(result.stderr, error)
        assert.equal(existsSync(generated), false)
      }
    }
  })
})

void test('malformed short switches follow argparse grammar without dispatching Cargo', () => {
  withCliFixture(({ run, dispatched }) => {
    const cases = [
      ['-v=vpapp', "argument --verbose/-v: ignored explicit argument 'vpapp'"],
      ['-vv=p', "argument --verbose/-v: ignored explicit argument 'p'"],
      ['-hv=p', "argument --verbose/-v: ignored explicit argument 'p'"],
      ['-vx', 'unrecognized arguments: -x'],
      ['-v1', 'unrecognized arguments: -1'],
      ['--no', 'ambiguous option: --no could match --no-clippy, --no-dylint'],
    ] as const
    for (const [argument, diagnostic] of cases) {
      const result = run('--print-flags', argument)
      assert.equal(result.status, 2)
      assert.equal(result.stdout, '')
      assert.equal(result.stderr, `${usage}rust-lints: error: ${diagnostic}\n`)
      assert.equal(existsSync(dispatched), false)
    }

    const help = run('--help')
    for (const args of [['-hx'], ['-vhx'], ['-hvx'], ['-vx', '-h'], ['-hx', '--no']]) {
      assert.deepEqual(run(...args), help)
      assert.equal(existsSync(dispatched), false)
    }

    const valid = run('--print-flags', '-vpapp', '--', '-v=vpapp')
    assert.equal(valid.status, 0, valid.stderr)
    assert.equal(existsSync(dispatched), true)
    const args = parseArguments(['-vp=app', '--', '-v=vpapp', '-vx'])
    assert.deepEqual(args.package, ['app'])
    assert.deepEqual(args.cargo_args, ['-v=vpapp', '-vx'])
  })
})

void test('long invalid values identify the offending option without truncating', () => {
  const prefix = 'x'.repeat(10_002)
  const position = `${prefix}A`
  const value = `${prefix}B`
  for (const { args, diagnostic } of [
    {
      args: [position, '--message-format', value],
      diagnostic: `argument --message-format: invalid choice: '${value}' (choose from 'human', 'json')`,
    },
    {
      args: [position, `--json=${value}`],
      diagnostic: `argument --json: ignored explicit argument '${value}'`,
    },
  ]) {
    const result = spawnSync(process.execPath, [runner, ...args], {
      encoding: 'utf8', env: { ...process.env, COLUMNS: '80' },
    })
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, `${usage}rust-lints: error: ${diagnostic}\n`)
  }
})

void test('early TOML failures identify the source coordinate or zero-based byte offset', () => {
  withCliFixture(({ root, run, generated }) => {
    const path = join(root, 'clippy.toml')
    const header = '# 😺\r\nok = 1\r\n'
    const bytesBeforeError = Buffer.from('# é\r\nx = "')
    const cases = [
      { contents: Buffer.concat([Buffer.from('doc-valid-idents = ["'), Buffer.from([0xff]), Buffer.from('"]')]),
        diagnostic: ': invalid UTF-8 at byte offset 21 (0xff): invalid start byte' },
      { contents: Buffer.concat([bytesBeforeError, Buffer.from([0xe2, 0x5a])]),
        diagnostic: ': invalid UTF-8 at byte offset 11 (0xe2): invalid continuation byte' },
      { contents: Buffer.concat([bytesBeforeError, Buffer.from([0xe2, 0x82])]),
        diagnostic: ': invalid UTF-8 at byte offset 11 (0xe2): unexpected end of data' },
      { contents: `${header}"😺" = [ \r ]`, diagnostic: ':3:9: bare carriage return in TOML' },
      { contents: `${header}"😺" = 0000-01-01`, diagnostic: ':3:7: invalid date or time 0000-01-01' },
      { contents: `${header}"😺" = [ 12:34:60 ]`, diagnostic: ':3:11: invalid date or time 12:34:60' },
      { contents: `${header}"😺" = [ 01:34:60 ]`, diagnostic: ':3:10: invalid date or time 01:34:60' },
      { contents: `${header}"😺" = 2024-01-01T12:34:60Z`, diagnostic: ':3:17: invalid date or time 2024-01-01T12:34:60Z' },
      { contents: `${header}"😺" = 2024-01-01 12:34:60`, diagnostic: ':3:18: invalid date or time 2024-01-01 12:34:60' },
    ]
    for (const { contents, diagnostic } of cases) {
      writeFileSync(path, contents)
      for (const flag of ['--print-flags', '--no-clippy']) {
        const result = run(flag, '--no-dylint')
        assert.equal(result.status, 1, result.stderr)
        assert.equal(result.stdout, '')
        assert.equal(result.stderr, `rust-lints: ${path}${diagnostic}\n`)
        assert.equal(existsSync(generated), false)
      }
    }
  })
})

void test('scalar disallowed paths reach Clippy and are retained when its pass is skipped', () => {
  withCliFixture(({ root, run, generated }) => {
    writeFileSync(join(root, 'clippy.toml'), 'disallowed-macros = [{ path = 7 }]\n')
    const flags = run('--print-flags')
    assert.equal(flags.status, 0, flags.stderr)
    assert.doesNotMatch(flags.stdout, /"status"/)
    assert.equal(existsSync(generated), false)
    const skipped = run('--no-clippy', '--no-dylint')
    assert.equal(skipped.status, 0, skipped.stderr)
    assert.match(skipped.stdout, /"status": "clean"/)
    assert.equal(readFileSync(generated, 'utf8'), 'disallowed-macros = [\n    { path = 7 },\n]\n')
  })
})

void test('config discovery uses the preferred file and skips optional symlink loops', () => {
  withCliFixture(({ data, root, member, run, generated }) => {
    writeFileSync(join(data, 'clippy.toml'), 'disallowed-types = ["a", { path = "b", reason = "old" }, "c"]\n')
    writeFileSync(join(root, 'clippy.toml'), 'disallowed-types = [{ path = "a", reason = "new" }, "b"]\n')
    symlinkSync('.clippy.toml', join(root, '.clippy.toml'))
    symlinkSync('clippy.toml', join(member, 'clippy.toml'))
    symlinkSync('clippy-groups.json', join(data, 'clippy-groups.json'))
    writeFileSync(join(member, '.clippy.toml'), '')
    const result = run('--no-clippy', '--no-dylint')
    assert.equal(result.status, 0, result.stderr)
    const report: unknown = JSON.parse(result.stdout)
    assert.ok(report !== null && typeof report === 'object' && 'notes' in report)
    assert.deepEqual(report.notes, [
      `merged project clippy config ${join(root, 'clippy.toml')}`,
      `member clippy config not merged: ${join(member, '.clippy.toml')}`,
    ])
    assert.equal(readFileSync(generated, 'utf8'), 'disallowed-types = [\n    "c",\n    { path = "a", reason = "new" },\n    "b",\n]\n')
  })
})
