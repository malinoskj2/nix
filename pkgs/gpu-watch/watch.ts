export interface Lease {
  readonly id: string
  readonly label: string
  readonly state: 'waiting' | 'running'
  readonly game: boolean
}

export interface Activity {
  readonly identity: string
  readonly cpu: number
  readonly read: number
  readonly write: number
  readonly loading: string
}

export interface Observation {
  readonly leases: readonly Lease[]
  readonly activity: Readonly<Record<string, Activity>>
  readonly gpuBusy: boolean | null
  readonly issues: readonly string[]
}

interface History {
  readonly id: string
  readonly phase: string
  readonly since: number
  readonly activity: Activity | null
}

export interface State {
  readonly at: number
  readonly history: readonly History[]
  readonly alerts: Readonly<Record<string, number>>
}

export const emptyState: State = { at: 0, history: [], alerts: {} }
const minute = 60_000
const cooldown = 6 * 60 * minute
export const staleAfter = 60 * minute

// The scheduler uses hand-validated JSON too; this dependency-free reader accepts
// only the fields the watch needs, without importing its lease-reaping API.
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function parseLease(value: unknown): Lease {
  if (!record(value) || typeof value['id'] !== 'string' || !/^[a-f0-9]{32}$/u.test(value['id']) ||
    typeof value['label'] !== 'string' || value['label'].length > 4096 ||
    (value['state'] !== 'waiting' && value['state'] !== 'running') || typeof value['game'] !== 'boolean') {
    throw new Error('Invalid lease observation')
  }
  return { id: value['id'], label: value['label'], state: value['state'], game: value['game'] }
}

function parseActivity(value: unknown): Activity {
  if (!record(value) || typeof value['identity'] !== 'string' || value['identity'].length > 32768 ||
    !finite(value['cpu']) || !finite(value['read']) || !finite(value['write']) ||
    typeof value['loading'] !== 'string' || value['loading'].length > 32768) throw new Error('Invalid activity')
  return { identity: value['identity'], cpu: value['cpu'], read: value['read'], write: value['write'], loading: value['loading'] }
}

export function parseState(value: unknown): State {
  if (!record(value) || !finite(value['at']) || !Array.isArray(value['history']) ||
    value['history'].length > 257 || !record(value['alerts'])) throw new Error('Invalid watch state')
  const history = value['history'].map((entry: unknown) => {
    if (!record(entry) || typeof entry['id'] !== 'string' || typeof entry['phase'] !== 'string' ||
      !finite(entry['since'])) throw new Error('Invalid watch history')
    return { id: entry['id'], phase: entry['phase'], since: entry['since'],
      activity: entry['activity'] === null ? null : parseActivity(entry['activity']) }
  })
  const alerts: Record<string, number> = {}
  for (const [key, at] of Object.entries(value['alerts'])) {
    if (!finite(at) || key.length > 256 || Object.keys(alerts).length >= 512) throw new Error('Invalid alert history')
    alerts[key] = at
  }
  return { at: value['at'], history, alerts }
}

function phaseOf(lease: Lease, observation: Observation, activity: Activity | null, old: Activity | null | undefined): string {
  if (lease.state === 'waiting') return 'queued'
  if (lease.game) return 'game; inactivity checks skipped'
  if (observation.issues.length > 0) return 'observation incomplete'
  if (activity === null) return 'no visible workload'
  if (activity.identity !== old?.identity) return 'observing'
  if (activity.read > old.read || activity.loading !== old.loading && activity.loading !== '') return 'storage progressing; inference unverified'
  if (activity.cpu > old.cpu || activity.write > old.write) return 'process activity; inference unverified'
  if (observation.gpuBusy === true) return 'GPU busy; per-job progress unverified'
  if (observation.gpuBusy === null) return 'GPU activity unavailable'
  return 'inactive'
}

export function evaluate(observation: Observation, prior: State, now: number): {
  state: State, lines: readonly string[], anomalies: readonly string[], keys: readonly string[]
} {
  // A reboot, clock rollback or missing timer intervals cannot establish continuity.
  const previous = now >= prior.at && now - prior.at <= 25 * minute ? prior : emptyState
  const history: History[] = []
  const lines: string[] = []
  const anomalies: string[] = []
  const keys: string[] = []
  const live = new Set(['monitor', ...observation.leases.map(lease => lease.id)])
  const alerts = Object.fromEntries(Object.entries(prior.alerts).filter(([id, at]) => live.has(id) && now >= at && now - at < cooldown))
  const consider = ({ id, phase, activity, threshold, message, label }: {
    id: string, phase: string, activity: Activity | null, threshold: number, message: string, label?: string
  }): void => {
    const old = previous.history.find(item => item.id === id)
    const since = old?.phase === phase ? old.since : now
    history.push({ id, phase, since, activity })
    const key = id
    const alert = now - since >= threshold && alerts[key] === undefined
    // Direct bot chat speaks as the owner. Keep untrusted labels and errors in the journal.
    lines.push(`${id}: ${phase}${alert && label ? ' ' + JSON.stringify(label) : ''}`)
    if (alert) {
      keys.push(key)
      anomalies.push(message)
    }
  }
  for (const lease of observation.leases) {
    const activity = observation.activity[lease.id] ?? null
    const old = previous.history.find(item => item.id === lease.id)?.activity
    const phase = phaseOf(lease, observation, activity, old)
    const suspect = phase === 'inactive' || phase === 'no visible workload'
    const label = lease.label.length > 128 ? `${lease.label.slice(0, 128)}…` : lease.label
    consider({ id: lease.id, phase, activity, label, threshold: suspect ? staleAfter : Infinity,
      message: `${lease.id}: ${phase} for at least 60 minutes; possible stall or idle resident service, inspect owner and workload before acting` })
  }
  const issues = [...observation.issues, ...(observation.gpuBusy === null ? ['GPU activity unavailable'] : [])]
  if (issues.length > 0) consider({ id: 'monitor', phase: 'observation unavailable', activity: null, threshold: 30 * minute,
    message: 'GPU watch cannot establish health for at least 30 minutes. Inspect journalctl --user -u gpu-watch.service.' })
  if (observation.leases.length === 0) lines.push('idle: no lease records')
  return { state: { at: now, history, alerts }, lines, anomalies, keys }
}
