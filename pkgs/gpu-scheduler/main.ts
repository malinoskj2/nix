import { commandProgram, commandUsage, parseArguments, UsageError } from './arguments.ts'

async function main(): Promise<number> {
  const parsed = parseArguments(process.argv.slice(2))
  if ('help' in parsed) {
    process.stdout.write(parsed.help)
    return 0
  }
  const { args } = parsed
  const { handleQueuedStops } = await import('./supervise.ts')
  handleQueuedStops()
  if (args.action === 'serve-telemetry') {
    const { serveTelemetry } = await import('./telemetry.ts')
    await serveTelemetry(process.env)
    return 0
  }
  const { Scheduler } = await import('./leases.ts')
  const directory = process.env['GPU_SCHEDULER_DIR'] ?? `/run/user/${process.getuid?.()}/gpu-scheduler`
  const scheduler = await Scheduler.open(directory || '.', process.env['AGENT_SANDBOX_INSTANCE'])

  try {
    if (args.action === 'status') {
      const { status } = await import('./status.ts')
      await status(scheduler, args.json)
      return 0
    }
    const { run, decode, encode } = await import('./workload.ts')
    if (args.action === 'encode') return await encode(scheduler, args)
    return await (args.action === 'decode' ? decode(scheduler, args) : run(scheduler, args, process.argv[1] ?? ''))
  } finally {
    await scheduler.close()
  }
}

try {
  process.exitCode = await main()
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof UsageError) {
    const action = process.argv[2]
    process.stderr.write(`${commandUsage(action)}\n${commandProgram(action)}: error: ${message}\n`)
    process.exitCode = 2
  } else {
    process.stderr.write(`gpu-run: ${message}\n`)
    process.exitCode = 1
  }
}
