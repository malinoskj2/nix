import type { Command } from './processes.ts'

export const SUPERVISOR = 'qwen-supervise'

// OpenCode's local models run outside the GPU scheduler by the owner's decision: no
// reservation, no queue. The supervisor still reaps every descendant on stop and clears
// GPU_LEASE_ID so the server's VRAM is never credited to an enclosing lease.
export function supervised(killAfter: number, command: Command): Command {
  return [SUPERVISOR, '--kill-after', String(killAfter), '--', ...command]
}
