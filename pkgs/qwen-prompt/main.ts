import { help, interactiveArguments, Interrupted, promptArguments, usage, UsageError } from './arguments.ts'
import { runDeepSeek } from './deepseek.ts'
import { runInteractive } from './interactive.ts'
import { runLocalModels } from './local-models.ts'
import { modelServer, tierCommand } from './model-tiers.ts'
import { hasModelTiers, modelEntry } from './models.ts'
import { cli, guard, launcher, replaceProcess } from './processes.ts'
import { runPrompt } from './run.ts'
import { refuseNesting, settings } from './settings.ts'

const [, , command, ...argv] = process.argv

async function main(): Promise<number> {
  const config = settings(process.env)
  if (command === 'guard') return guard(config, argv)
  if (command === 'deepseek') return runDeepSeek(config, argv)
  if (command === 'model-server') return modelServer(config, argv)
  if (command === 'local') return runLocalModels(config, argv)
  if (command === 'prompt') {
    const args = promptArguments(argv)
    if (args.kind === 'run') return runPrompt(config, args, argv)
  } else {
    const args = interactiveArguments(argv, config.idleMinutes)
    if (args.kind === 'run') {
      if (args.selection.mode === 'moe' && config.env['MODEL_LOAD_ROOT'] === undefined && hasModelTiers(config)) {
        refuseNesting(config)
        return replaceProcess(tierCommand(config, { alias: modelEntry(args.selection)[0] }, [launcher, cli, 'interactive', ...argv]))
      }
      return runInteractive(config, args)
    }
  }
  process.stdout.write(`${help(command === 'prompt' ? 'prompt' : 'interactive')}\n`)
  return 0
}

try {
  process.exitCode = await main()
} catch (error) {
  if (error instanceof Interrupted) process.exitCode = 130
  else if (error instanceof UsageError) {
    process.stderr.write(`${usage(command === 'prompt' ? 'prompt' : 'interactive', error)}\n`)
    process.exitCode = 2
  } else {
    const name = command === 'prompt' ? 'prompt' : command === 'guard' ? 'guard' : 'opencode'
    process.stderr.write(`qwen-${name}: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
