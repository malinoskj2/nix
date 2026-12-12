const childProcess = require('node:child_process')

const [launchModule, launcher, replayLauncher] = process.argv.slice(2)
const calls = []
const spawn = childProcess.spawn
childProcess.spawn = (command, args, options) => {
  calls.push({ command, args, env: options.env })
  return { once() {}, unref() {} }
}
require(launchModule).launchOrcaApp()
childProcess.spawn = spawn

const fail = (message) => {
  console.error(`orca open: ${message}`)
  process.exit(1)
}
if (calls.length !== 1 || calls[0].command !== launcher) {
  fail(`spawned ${JSON.stringify(calls.map((call) => call.command))}, not ${launcher}`)
}
const [{ args, env }] = calls
console.log(`orca open spawns ${launcher} ${args.join(' ')}`)
if ('ELECTRON_RUN_AS_NODE' in env) fail('the GUI inherits ELECTRON_RUN_AS_NODE')

if (replayLauncher) {
  const result = childProcess.spawnSync(replayLauncher, args, { env, encoding: 'utf8' })
  if (result.status !== 0) fail(`replaying the launcher failed: ${result.stderr}`)
  const lines = result.stdout.split('\n')
  const features = lines.find((line) => line.startsWith('argv --enable-features='))
  const singleBuffer = lines.find((line) => line === 'env NVD_SINGLE_BUFFER=1')
  console.log(`the launcher then runs Electron with ${features ?? 'no --enable-features'} and ${singleBuffer ?? 'no NVD_SINGLE_BUFFER'}`)
  if (!features?.includes('VaapiOnNvidiaGPUs') || !singleBuffer) fail('the GUI lacks the VA-API decode flags')
}
