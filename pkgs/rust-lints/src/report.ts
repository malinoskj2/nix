import type { Finding } from './diagnostics.ts'
import { compareNames } from './policy.ts'
import type { Override } from './policy.ts'

export const EXIT_CLEAN = 0
export const EXIT_FINDINGS = 1
export const EXIT_FAILURE = 2
export const statusNames = ['clean', 'findings', 'failed'] as const

export interface Report {
  workspace_root: string
  flags: Record<string, string[]>
  project_overrides: Override[]
  clippy_config_overrides: string[]
  notes: string[]
  findings: Finding[]
  errors: string[]
  passes: Record<string, number>
  log?: string
}

export function exitStatus({ errors, findings }: Pick<Report, 'errors' | 'findings'>): 0 | 1 | 2 {
  if (errors.length) return EXIT_FAILURE
  return findings.length ? EXIT_FINDINGS : EXIT_CLEAN
}

export function printJson(value: object | string, indent?: number): string {
  // Preserve the escaped Unicode representation of the CLI's JSON output.
  return JSON.stringify(value, null, indent).replaceAll(/[\u007f-\uffff]/g, character =>
    `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

function compareFinding(first: Finding, second: Finding): number {
  return compareNames(first.file ?? '', second.file ?? '') ||
    (first.line ?? 0) - (second.line ?? 0) ||
    (first.column ?? 0) - (second.column ?? 0) ||
    compareNames(first.lint, second.lint)
}

function printOverrides(report: Report): void {
  for (const override of report.project_overrides) {
    const mixed = override.mixed ? ', differs between members' : ''
    const ours = override.ours === '' ? 'unset' : override.ours ?? 'unset'
    process.stdout.write(`project sets ${override.lint} = ${override.project} (ours: ${ours}${mixed}) in ${override.sources.join(', ')}\n`)
  }
}

function formatFinding(finding: Finding, verbose: boolean): string {
  if (verbose && finding.rendered) return finding.rendered
  const location = finding.file === null || finding.file === ''
    ? '<no location>'
    : `${finding.file}:${String(finding.line)}:${String(finding.column)}`
  return `${location}: ${finding.level} [${finding.lint}] ${finding.message}\n`
}

export function printHuman(report: Report, verbose: boolean): void {
  const out = process.stdout
  printOverrides(report)
  for (const key of report.clippy_config_overrides) out.write(`project clippy.toml overrides \`${key}\`\n`)
  for (const note of report.notes) out.write(`note: ${note}\n`)

  const findings = report.findings.toSorted(compareFinding)
  const counts = new Map<string, number>()
  for (const finding of findings) {
    counts.set(finding.lint, (counts.get(finding.lint) ?? 0) + 1)
    out.write(formatFinding(finding, verbose))
  }
  for (const error of report.errors) out.write(error.endsWith('\n') ? error : `${error}\n`)
  if (counts.size) {
    out.write('\nfindings by lint:\n')
    for (const [lint, count] of [...counts].sort(([first, a], [second, b]) => b - a || compareNames(first, second))) {
      out.write(`  ${String(count).padStart(5)} ${lint}\n`)
    }
  }

  const status = exitStatus(report)
  const summary = status === EXIT_FINDINGS ? `${findings.length} findings` : statusNames[status]
  const log = report.log === undefined ? '' : ` (cargo log: ${report.log})`
  out.write(`\nrust-lints: ${summary}${log}\n`)
}
