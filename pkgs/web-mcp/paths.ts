import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface Endpoints {
  firecrawl: string
  token: string
  searxng: string
}

export type Hello = ({ ok: true } & Endpoints) | { ok: false; error: string }

export function runtimeDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const base = env['WEB_MCP_RUNTIME_DIR']
    ?? (env['XDG_RUNTIME_DIR'] ? join(env['XDG_RUNTIME_DIR'], 'web-mcp') : join(tmpdir(), `web-mcp-${String(process.getuid?.() ?? 'user')}`))
  mkdirSync(base, { recursive: true, mode: 0o700 })
  return base
}

export const socketPath = (dir: string): string => join(dir, 'control.sock')
export const lockPath = (dir: string): string => join(dir, 'lock')
export const logPath = (dir: string): string => join(dir, 'supervisor.log')

export function milliseconds(value: string | undefined, fallback: number): number {
  const parsed = Number(value)
  return value !== undefined && value !== '' && Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}
