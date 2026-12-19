import type { Command } from './processes.ts'

export const SUPERVISOR = 'qwen-supervise'

export function supervised(killAfter: number, command: Command): Command {
  return [SUPERVISOR, '--kill-after', String(killAfter), '--', ...command]
}
