import { mkdir, open, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Arguments } from './arguments.ts'
import { cargoMetadata, compilerMessages, runCargo, RunError } from './cargo.ts'
import type { CargoMetadata } from './cargo.ts'
import { buildEnv, clippyGroups, dylintLints, libraryPath } from './data.ts'
import { collect } from './diagnostics.ts'
import { compareNames, mergeClippyConfig, mergeLevels, nestedClippyConfigs, ourSettings, workspaceMembers } from './policy.ts'
import type { Member } from './policy.ts'
import type { Report } from './report.ts'
import { renderToml } from './toml.ts'

interface Pass {
  label: string
  command: [string, ...string[]]
  env: NodeJS.ProcessEnv
}

function selectMembers(metadata: CargoMetadata, names: string[]): Map<string, Member> {
  const members = workspaceMembers(metadata)
  if (!names.length) return members
  const requested = new Set(names)
  const available = new Set([...members.values()].map(member => member.name))
  const unknown = [...requested.difference(available)].sort(compareNames)
  if (unknown.length) throw new RunError(`not workspace members: ${unknown.join(', ')}`)
  return new Map([...members].filter(([, member]) => requested.has(member.name)))
}

function createPasses({ args, members, flags, work, configDir, data, baseEnv }: {
  args: Arguments
  members: ReadonlyMap<string, Member>
  flags: ReadonlyMap<string, string[]>
  work: string
  configDir: string
  data: string
  baseEnv: NodeJS.ProcessEnv
}): Pass[] {
  const env = buildEnv(data, baseEnv)
  const common = ['--message-format=json', '--all-targets', '--keep-going', '--locked']
  if (args.offline) common.push('--offline')
  const manifestPath = args.manifest_path ?? ''
  const manifest = manifestPath === '' ? [] : ['--manifest-path', manifestPath]
  const sorted = [...members].sort(([first], [second]) => compareNames(first, second))
  const selection = sorted.flatMap(([, member]) => ['-p', member.name])
  const groups = new Map<string, { flags: string[]; names: string[] }>()

  // Members with different lint settings need separate Clippy invocations.
  for (const [label, member] of sorted) {
    const memberFlags = flags.get(label) ?? []
    const key = JSON.stringify(memberFlags)
    const group = groups.get(key) ?? { flags: memberFlags, names: [] }
    group.names.push(member.name)
    groups.set(key, group)
  }

  const passes: Pass[] = []
  if (!args.no_clippy) {
    for (const [index, group] of [...groups.values()].entries()) {
      const packages = group.names.flatMap(name => ['-p', name])
      passes.push({
        label: groups.size === 1 ? 'clippy' : `clippy[${index}]`,
        command: [
          'cargo', 'clippy', '--no-deps', '--target-dir', join(work, 'clippy'),
          ...manifest, ...packages, ...common, ...args.cargo_args, '--', ...group.flags,
        ],
        env: { ...env, CLIPPY_CONF_DIR: configDir },
      })
    }
  }
  if (!args.no_dylint) {
    passes.push({
      label: 'dylint',
      command: [
        baseEnv['RUST_LINTS_CARGO_DYLINT'] ?? 'cargo-dylint', 'dylint', '--lib-path', libraryPath(data),
        ...manifest, '--', ...selection, ...common, ...args.cargo_args,
      ],
      env,
    })
  }
  return passes
}

export async function run(args: Arguments, data: string, env: NodeJS.ProcessEnv): Promise<Report> {
  const metadata = await cargoMetadata({ manifestPath: args.manifest_path, offline: args.offline, env })
  const root = metadata.workspace_root
  const ours = ourSettings(data)
  const dylint = dylintLints(data)
  const groups = clippyGroups(data)
  const members = selectMembers(metadata, args.package)
  const { flags, overrides } = mergeLevels(ours, members)
  const clippy = mergeClippyConfig({ data, root, configDir: env['CLIPPY_CONF_DIR'] })

  const report: Report = {
    workspace_root: root,
    flags: Object.fromEntries(flags),
    project_overrides: overrides,
    clippy_config_overrides: clippy.overrides,
    notes: [...clippy.notes, ...nestedClippyConfigs(metadata).map(path => `member clippy config not merged: ${path}`)],
    findings: [],
    errors: [],
    passes: {},
  }
  if (args.print_flags) return report

  const work = join(metadata.target_directory, 'rust-lints')
  const configDir = join(work, 'clippy-conf')
  await mkdir(configDir, { recursive: true })
  await writeFile(join(configDir, 'clippy.toml'), renderToml(clippy.config))
  const passes = createPasses({ args, members, flags, work, configDir, data, baseEnv: env })
  const logPath = join(work, 'cargo.log')
  const log = await open(logPath, 'w')

  const seen = new Set<string>()
  try {
    for (const { label, command, env: passEnv } of passes) {
      await log.writeFile(`$ ${command.join(' ')}\n`)
      const { status, stdout, stderr } = await runCargo(command, passEnv)
      await log.writeFile(stderr)
      const messages = compilerMessages(stdout)
      const { findings, errors, accounted } = collect({ messages, root, ours, dylint, groups, seen })
      if (status !== 0 && !accounted) {
        const tail = stderr.trim().split('\n').slice(-5).join('\n')
        errors.push(`${label} pass exited with status ${status} without a compiler error:\n${tail}`)
      }
      for (const finding of findings) report.findings.push(finding)
      for (const error of errors) report.errors.push(error)
      report.passes[label] = status
    }
  } finally {
    await log.close()
  }
  report.log = logPath
  return report
}
