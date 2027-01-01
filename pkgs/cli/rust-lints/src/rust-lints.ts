import { dirname, join } from 'node:path'
import { ArgumentExit, parseArguments } from './arguments.ts'
import type { Arguments } from './arguments.ts'
import { RunError } from './cargo.ts'
import { libraryPath } from './data.ts'
import { EXIT_CLEAN, EXIT_FAILURE, exitStatus, printHuman, printJson, statusNames } from './report.ts'
import type { Report } from './report.ts'
import { run } from './run.ts'
import { ConfigError } from './toml.ts'

function printPaths(data: string): void {
  const paths: [string, string][] = [
    ['lints.toml', join(data, 'lints.toml')],
    ['clippy.toml', join(data, 'clippy.toml')],
    ['dylint sources', join(data, 'dylint', 'src')],
    ['dylint library', libraryPath(data)],
  ]
  for (const [name, path] of paths) process.stdout.write(`${name}: ${path}\n`)
}

function printResult(report: Report, args: Arguments): number {
  const status = exitStatus(report)
  if (args.message_format === 'json') {
    const output = args.print_flags ? report : { ...report, status: statusNames[status] }
    process.stdout.write(`${printJson(output, 2)}\n`)
  } else {
    printHuman(report, args.verbose && !args.print_flags)
    if (args.print_flags) {
      for (const [member, flags] of Object.entries(report.flags)) {
        process.stdout.write(`${member}: ${flags.join(' ')}\n`)
      }
    }
  }
  return args.print_flags ? EXIT_CLEAN : status
}

async function main(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const data = env['RUST_LINTS_DATA'] ?? dirname(import.meta.dirname)
  let args: Arguments
  try {
    args = parseArguments(argv)
  } catch (error) {
    if (!(error instanceof ArgumentExit)) throw error
    process.stderr.write(error.message)
    return error.status
  }

  if (args.paths) {
    printPaths(data)
    return EXIT_CLEAN
  }
  try {
    return printResult(await run(args, data, env), args)
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`rust-lints: ${error.message}\n`)
      return 1
    }
    if (!(error instanceof RunError)) throw error
    if (args.message_format === 'json') {
      process.stdout.write(`{"status": "failed", "errors": [${printJson(error.message)}]}\n`)
    } else {
      process.stderr.write(`rust-lints: ${error.message}\n`)
    }
    return EXIT_FAILURE
  }
}

process.exitCode = await main(process.argv.slice(2), process.env)
