import { spawn } from 'node:child_process'
import { constants } from 'node:os'
import { z } from 'zod'

const metadataSchema = z.object({
  workspace_root: z.string(),
  target_directory: z.string(),
  workspace_members: z.array(z.string()),
  packages: z.array(z.object({
    id: z.string(),
    name: z.string(),
    manifest_path: z.string(),
  })),
})

export type CargoMetadata = z.infer<typeof metadataSchema>

const diagnosticMessage = z.object({
  reason: z.literal('compiler-message'),
  message: z.object({
    level: z.enum(['warning', 'error']),
    code: z.object({ code: z.string() }).nullish(),
    spans: z.array(z.object({
      is_primary: z.boolean(),
      file_name: z.string(),
      line_start: z.number(),
      column_start: z.number(),
    })).default([]),
    message: z.string(),
    rendered: z.string().nullish(),
  }),
})

export type Diagnostic = z.infer<typeof diagnosticMessage>

export class RunError extends Error {}

function newlines(text: string): string {
  return text.replaceAll(/\r\n?/g, '\n')
}

interface CargoOutput {
  status: number
  stdout: string
  stderr: string
}

export async function runCargo(
  [program, ...args]: [string, ...string[]], env: NodeJS.ProcessEnv,
): Promise<CargoOutput> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { env, stdio: ['inherit', 'pipe', 'pipe'] })
    const stdout: string[] = []
    const stderr: string[] = []
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout.push(chunk) })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr.push(chunk) })
    child.once('error', reject)
    child.once('close', (code, signal) => {
      resolve({
        status: code ?? (signal ? -constants.signals[signal] : 1),
        stdout: newlines(stdout.join('')),
        stderr: newlines(stderr.join('')),
      })
    })
  })
}

export async function cargoMetadata({ manifestPath, offline, env }: {
  manifestPath: string | null
  offline: boolean
  env: NodeJS.ProcessEnv
}): Promise<CargoMetadata> {
  const command: [string, ...string[]] = ['cargo', 'metadata', '--locked', '--format-version', '1']
  if (manifestPath !== null && manifestPath !== '') command.push('--manifest-path', manifestPath)
  if (offline) command.push('--offline')
  const result = await runCargo(command, env)
  if (result.status) {
    const hint = result.stderr.includes('--locked')
      ? '\nrust-lints runs Cargo with --locked and never writes Cargo.lock; create or update it first.'
      : ''
    throw new RunError(`cargo metadata failed:\n${result.stderr.trim()}${hint}`)
  }
  return metadataSchema.parse(JSON.parse(result.stdout))
}

function compilerMessage(line: string): Diagnostic | undefined {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
  const result = diagnosticMessage.safeParse(value)
  return result.success ? result.data : undefined
}

export function compilerMessages(stdout: string): Diagnostic[] {
  return stdout.split('\n').filter(line => line.startsWith('{')).flatMap(line => {
    const diagnostic = compilerMessage(line)
    return diagnostic ? [diagnostic] : []
  })
}
