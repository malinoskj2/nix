import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

// Explicit worker-release clears a concurrent worker-keep-open, and even a
// retained or pending receipt can exit zero. Only observe Orca's own release.
// Never stop a worker, settle a Dispatch or close a terminal by handle here.
function inspect(command, ...args) {
  const reply = JSON.parse(execFileSync('orca-json', [
    'orchestration', command, ...args, '--full', '--environment', 'local',
  ], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] }))
  if (reply.ok !== true || !reply.result) throw Error(`cannot verify ${command}`)
  return reply.result
}

function present(value) {
  return typeof value === 'string' && value.length > 0
}

// Orca counts this page's Dispatches in the advisory, even after page one.
// Only a verified continuation can carry it. Other warnings still block.
function validWarnings(warnings = [], count, total, more) {
  if (!Array.isArray(warnings)) return false
  if (warnings.length === 0) return true
  return more && warnings.length === 1 && warnings[0] ===
    `Showing ${count} of ${total} Dispatches, newest first; more are on later pages. Follow page.nextCursor with --cursor.`
}

function inventory() {
  const rows = new Map()
  const cursors = new Set()
  let scope, total, limit, cursor
  for (let i = 0; i < 100; i++) {
    const result = inspect('worker-list', '--limit', '100', ...(cursor ? ['--cursor', cursor] : []))
    const { workers, page } = result
    if (i === 0) {
      scope = result.scope
      total = page?.total
      limit = page?.limit
    }
    if (!(scope?.source === 'all' || (scope?.source === 'bound' && present(scope.run))) ||
        !isDeepStrictEqual(scope, result.scope) || !Array.isArray(workers) ||
        !Number.isSafeInteger(total) || total < 0 || total !== page?.total || limit !== page.limit ||
        (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) ||
        (result.partialHostErrors !== undefined && !isDeepStrictEqual(result.partialHostErrors, [])) ||
        (result.truncated !== undefined && result.truncated !== false) ||
        (result.partial !== undefined && result.partial !== false)) {
      throw Error('incomplete or incompatible worker-list accounting')
    }
    // Relay filtering can shrink a page without changing the inventory total.
    const count = workers.length
    const remaining = total - rows.size
    const more = count < remaining
    cursor = page.nextCursor
    if (count > remaining || count > 100 || (count === 0 && total !== 0) ||
        (limit !== undefined && count !== Math.min(limit, remaining)) ||
        page.hasMore !== more || (more ? !present(cursor) || !cursor.trim() || cursors.has(cursor) : cursor !== null) ||
        !validWarnings(result.warnings, count, total, more)) {
      throw Error('incomplete or incompatible worker-list accounting')
    }
    for (const row of workers) {
      if (!present(row.dispatchId) || rows.has(row.dispatchId) ||
          (scope.source === 'bound' && row.runId !== scope.run)) {
        throw Error('ambiguous worker-list inventory')
      }
      rows.set(row.dispatchId, row)
    }
    if (!more) return { scope, rows: [...rows.values()] }
    cursors.add(cursor)
  }
  throw Error('incomplete or filtered worker-list inventory')
}

function releasedResource(row, id) {
  const { dispatchId, terminalState, resource } = row
  if (terminalState !== 'released' || resource?.releaseState !== 'released' ||
      resource.ownershipState !== 'released' || resource.retainedReason != null || resource.releaseError != null) {
    const hint = resource?.autoReleaseAt != null ? 'retry after automatic release' : 'inspect worker-show before retrying'
    throw Error(`${dispatchId} terminal is ${terminalState}, release unconfirmed, ${hint}`)
  }
  if (!['captured', 'empty'].includes(resource.archive?.status)) {
    throw Error(`${dispatchId} has no confirmed terminal archive`)
  }
  if (!present(resource.id) || !present(resource.terminalHandle) || resource.worktreeId !== id ||
      resource.ownerDispatchId !== dispatchId || !Array.isArray(resource.priorOwnerDispatchIds) ||
      resource.originDispatchId !== (resource.priorOwnerDispatchIds[0] ?? dispatchId)) {
    throw Error(`${dispatchId} has ambiguous terminal ownership or workspace`)
  }
  return resource
}

// worker-list can omit resource details from its projection. worker-show
// must corroborate the final owner's resource on every hop of a transfer.
function projected(projection, row, resource, required) {
  const former = row.dispatchId !== resource.ownerDispatchId
  const detail = projection?.resource
  return projection?.host?.kind === 'local' && projection.workspace?.id === resource.worktreeId &&
    projection.dispatchId === row.dispatchId && projection.taskId === row.taskId && projection.runId === row.runId &&
    projection.outcome === row.workerState && projection.liveness?.verdict === 'exited' &&
    detail?.state === (former ? 'transferred' : 'released') &&
    (detail.terminalState === undefined || detail.terminalState === row.terminalState) &&
    ['id', 'ownerDispatchId', 'releaseState'].every(key =>
      (!required && detail[key] === undefined) || detail[key] === resource[key])
}

function releasedWorker(row, resource, previous, next, reopened) {
  const { dispatchId, taskId, runId, workerState, dispatchStatus, projection } = row
  const shared = reopened || resource.priorOwnerDispatchIds.length > 0
  if (!present(taskId) || !((workerState === 'succeeded' && dispatchStatus === 'completed') ||
        (workerState === 'failed' && dispatchStatus === 'failed')) ||
      row.coordinatedFrom != null || row.server != null || !projected(projection, row, resource, false)) {
    throw Error(`${dispatchId} is not proven settled and exited (${dispatchStatus}, ${workerState})`)
  }
  if (next) {
    if (row.resource !== null || row.terminalState !== null || row.agentTerminalHandle !== null ||
        projection.liveness.source !== 'resource_release') {
      throw Error(`${dispatchId} has an unconfirmed terminal transfer`)
    }
  } else if (row.agentTerminalHandle != null && row.agentTerminalHandle !== resource.terminalHandle) {
    throw Error(`${dispatchId} has a conflicting terminal handle`)
  }

  const current = inspect('worker-show', '--dispatch', dispatchId)
  const { worker, dispatch, observation, projection: latest } = current
  // Release may already have removed a single owner's pane. Missing alone
  // proves nothing, and every member of a transfer needs an exited observation.
  const removed = !shared && ['missing', 'unattached'].includes(observation?.status) &&
    latest?.liveness?.source === 'resource_release'
  const sameHandle = handle => (!shared && handle == null) || handle === resource.terminalHandle
  if (dispatch?.id !== dispatchId || dispatch.runId !== runId || dispatch.taskId !== taskId ||
      !sameHandle(worker?.agentTerminalHandle) || !sameHandle(dispatch.assigneeHandle) ||
      dispatch.status !== dispatchStatus || worker?.dispatchId !== dispatchId || worker.state !== workerState ||
      worker.worktreeId !== resource.worktreeId || current.coordinatedFrom != null || current.server != null ||
      (shared ? current.handedOnTo !== next : current.handedOnTo != null) ||
      !projected(latest, row, resource, shared) ||
      (observation?.status !== 'exited' && !removed) || !isDeepStrictEqual(current.terminalResource, resource)) {
    throw Error(`${dispatchId} worker-show cannot confirm the same exited worker and released resource`)
  }
  if (shared && (!present(dispatch.processIncarnation) ||
      (dispatch.followUpOf ?? null) !== (previous?.dispatchId ?? null))) {
    throw Error(`${dispatchId} has a broken terminal handoff`)
  }
  if (previous && (dispatch.processIncarnation !== previous.incarnation ||
      !isDeepStrictEqual(dispatch.hostScope, previous.host))) {
    throw Error(`${dispatchId} does not continue the preceding worker's terminal`)
  }
  if (reopened && (projection.liveness.source !== 'resource_release' || latest.liveness.source !== 'resource_release' ||
      !/^structured:\S+$/u.test(dispatch.processIncarnation) || dispatch.hostScope?.kind !== 'local' ||
      dispatch.hostScope.hostId !== 'local' || (previous && dispatch.assigneePaneKey !== previous.pane))) {
    throw Error(`${dispatchId} lacks a verified local structured worker identity or release`)
  }
  return { dispatchId, runId, taskId, workerState, incarnation: dispatch.processIncarnation,
    followUpOf: dispatch.followUpOf, createdAt: dispatch.createdAt,
    host: dispatch.hostScope, pane: dispatch.assigneePaneKey, runtime: worker.runtimeEpoch }
}

// Orca stores these UTC timestamps at second precision. Reject malformed
// dates and require a strict gap between release and the next resource.
function timestamp(value) {
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/u.test(value)) {
    const iso = value.replace(' ', 'T') + '.000Z'
    const time = Date.parse(iso)
    if (Number.isFinite(time) && new Date(time).toISOString() === iso) return time
  }
  throw Error('cannot establish structured worker release chronology')
}

// Only the last Dispatch for each resource carries it in worker-list.
// A handoff points forward within a resource. A reopen follows the prior
// released owner, whose handedOnTo must stay null.
function terminalHistory(group, remaining) {
  const reopened = group.length > 1
  const ordered = group.map(resource => {
    if (reopened && (!/^structworker_[\w-]+$/u.test(resource.terminalHandle) || resource.archive.status !== 'captured')) {
      throw Error(`${resource.ownerDispatchId} shares an unverified terminal`)
    }
    return { resource, releasedAt: reopened ? timestamp(resource.releaseCompletedAt) : null }
  })
  if (reopened) ordered.sort((a, b) => a.releasedAt - b.releasedAt)
  const tasks = new Set()
  let previous
  return ordered.map(({ resource, releasedAt }, position) => {
    const history = [...resource.priorOwnerDispatchIds, resource.ownerDispatchId]
    const members = []
    for (const [index, dispatchId] of history.entries()) {
      const row = remaining.get(dispatchId)
      if (!row || tasks.has(row.taskId)) throw Error(`${dispatchId} has ambiguous terminal history`)
      remaining.delete(dispatchId)
      tasks.add(row.taskId)
      const member = releasedWorker(row, resource, previous, history[index + 1] ?? null, reopened)
      if (reopened) {
        const created = timestamp(member.createdAt)
        if (created > releasedAt || (position > 0 && created <= ordered[position - 1].releasedAt) ||
            (index > 0 && created < timestamp(previous.createdAt))) {
          throw Error(`${dispatchId} has overlapping or out-of-order terminal history`)
        }
      }
      members.push(member)
      previous = member
    }
    return { resource, members }
  })
}

function releasedWorkers(matches, rows, id) {
  const remaining = new Map(matches.map(row => [row.dispatchId, row]))
  const resources = new Set()
  const handles = new Map()
  for (const owner of matches) {
    if (owner.resource == null) continue
    const resource = releasedResource(owner, id)
    if (resources.has(resource.id)) {
      throw Error(`${owner.dispatchId} shares an already claimed terminal`)
    }
    resources.add(resource.id)
    if (!handles.has(resource.terminalHandle)) handles.set(resource.terminalHandle, [])
    handles.get(resource.terminalHandle).push(resource)
  }
  const sessions = new Set()
  const workers = [...handles.values()].flatMap(group => {
    const history = terminalHistory(group, remaining)
    const { incarnation } = history[0].members[0]
    if (present(incarnation) && incarnation.startsWith('structured:')) {
      if (sessions.has(incarnation)) throw Error('multiple handles claim the same structured worker')
      sessions.add(incarnation)
    }
    return history
  })
  if (remaining.size) throw Error('incomplete worker terminal history')
  const members = new Set(matches.map(row => row.dispatchId))
  for (const row of rows) {
    if (members.has(row.dispatchId)) continue
    const { resource, projection } = row
    if (resources.has(resource?.id) || resources.has(projection?.resource?.id) ||
        handles.has(row.agentTerminalHandle) || handles.has(resource?.terminalHandle) ||
        members.has(resource?.originDispatchId) || members.has(resource?.ownerDispatchId) ||
        members.has(projection?.resource?.ownerDispatchId) ||
        resource?.priorOwnerDispatchIds?.some(dispatchId => members.has(dispatchId))) {
      throw Error(`${row.dispatchId} claims a terminal from another workspace`)
    }
  }
  return workers
}

function coordinator(scope, worktree) {
  const current = inspect('run-current').run
  if (scope.source !== 'bound' || current?.id !== scope.run) {
    throw Error('worker inventory is not bound to the current Run')
  }

  const lineage = worktree.workspaceLineage ?? worktree.lineage
  const handle = current.coordinator_handle
  if (lineage?.coordinatorHandle != null && lineage.coordinatorHandle !== handle) {
    throw Error('worktree coordinator differs from the current Run')
  }
  if (present(handle)) {
    const session = process.env.ORCA_AGENT_SESSION_ID?.replace(/^orca_session_id:/, '')
    if (handle === process.env.ORCA_TERMINAL_HANDLE || (session && handle === 'orca_session_id:' + session)) {
      return handle
    }
  }

  // A Home chat can lack a terminal handle. The CLI resolves both calls from
  // the caller, without --from or --run. Tie that binding to the original
  // task and this exact checkout instance, not just a reusable path.
  const link = worktree.workspaceLineage
  if (handle === null && current.legacy === 0 && link?.origin === 'orchestration' &&
      link.capture?.source === 'orchestration-context' && link.capture.confidence === 'explicit' &&
      link.orchestrationRunId === scope.run && present(link.taskId) &&
      present(worktree.id) && link.childWorkspaceKey === 'worktree:' + worktree.id &&
      present(worktree.instanceId) && link.childInstanceId === worktree.instanceId &&
      (worktree.lineage?.worktreeInstanceId == null || worktree.lineage.worktreeInstanceId === worktree.instanceId)) {
    return { run: scope.run, task: link.taskId, instance: link.childInstanceId }
  }
  throw Error('cannot verify this coordinator owns the worker Run')
}

// A released worker can have had a checkout. Git resolves the base before it creates the branch or
// the checkout, so this one failure of the recorded start proves there never was one.
function missingBase(error, start) {
  const failed = /^Command failed: \/nix\/store\/[0-9a-z]{32}-orca-host-git\/git -c core\.fsmonitor= -c checkout\.workers=4 worktree add --no-track -b ([a-zA-Z0-9._-]+) (?:\/[a-zA-Z0-9._-]+)+\/\1 ([a-zA-Z0-9._-]+\/[a-zA-Z0-9._/-]+)\nfatal: invalid reference: \2\n$/u.exec(error)
  return failed !== null && failed[1] === start?.name && failed[2] === start.baseBranch
}

// Orca records a checkout left behind during creation in residualResources.
// worktree_creating (a restart cut) lacks that guarantee.
function neverMaterialized(row) {
  const { dispatchId, dispatchStatus, taskId, runId } = row
  const legacy = row.projection?.liveness?.reason === 'missing_status'
  const released = row.projection?.stage?.detail === 'released'
  const stage = released ? 'released' : 'worktree_create'
  const liveness = released
    ? { verdict: 'exited', source: 'execution_host' }
    : { verdict: 'unverifiable', reason: legacy ? 'missing_status' : 'never_attached' }
  const attention = legacy && !released
    ? { categories: ['failure', 'unverifiable'], requiresAction: true }
    : { categories: ['failure'], requiresAction: false }
  function absent(projection) {
    return projection?.dispatchId === dispatchId && projection.taskId === taskId && projection.runId === runId &&
      projection.workspace === null && projection.host?.kind === 'local' && projection.host.id === 'local' &&
      projection.outcome === 'failed' && projection.stage?.detail === stage &&
      projection.stage.worker === 'failed' && projection.stage.dispatch === dispatchStatus &&
      projection.stage.activity === 'unknown' && projection.provider == null &&
      isDeepStrictEqual(projection.liveness, liveness) && isDeepStrictEqual(projection.attention, attention) &&
      isDeepStrictEqual(projection.resource, { state: 'absent', reason: 'not_materialized' })
  }

  if (!present(taskId) || !present(runId) || row.workerState !== 'failed' ||
      !(released ? ['failed'] : ['failed', 'circuit_broken']).includes(dispatchStatus) || row.resource !== null ||
      row.terminalState !== null || row.agentTerminalHandle !== null || row.coordinatedFrom != null ||
      row.server != null || !absent(row.projection)) return false

  const current = inspect('worker-show', '--dispatch', dispatchId)
  const { worker, dispatch, observation } = current
  const start = worker?.startOptions
  // Older hosts cannot attest never_attached. A failed base refresh precedes checkout
  // creation. Require the same specific error in both durable records as well as custody.
  if (legacy && (worker?.lastError !== dispatch?.lastFailure ||
      !/^Could not refresh base ref "([a-zA-Z0-9._-]+)\/[a-zA-Z0-9._/-]+" from "\1"\. Check your network and try again\.$/u.test(worker?.lastError))) {
    return false
  }
  if (released && !(worker?.lastError === dispatch?.lastFailure && missingBase(worker?.lastError, start))) return false
  return dispatch?.id === dispatchId && dispatch.runId === runId && dispatch.taskId === taskId &&
    dispatch.status === dispatchStatus && dispatch.assigneeHandle === null && dispatch.assigneePaneKey == null &&
    dispatch.processIncarnation == null && dispatch.followUpOf == null &&
    (dispatch.hostScope == null || isDeepStrictEqual(dispatch.hostScope, { kind: 'local', hostId: 'local' })) &&
    worker?.dispatchId === dispatchId && worker.state === 'failed' && worker.stage === stage &&
    ['new-child', 'new-top-level'].includes(start?.worktree) && start.resolvedWorktreeId == null &&
    start.terminal == null && worker.worktreeId === null && worker.agentTerminalHandle === null &&
    isDeepStrictEqual(worker.effects, []) && isDeepStrictEqual(worker.residualResources, []) &&
    current.terminalResource === null && current.terminal == null && current.handedOnTo == null &&
    current.coordinatedFrom == null && current.server == null && observation?.status === 'unattached' &&
    observation.exactWorker === false && observation.addressable !== true && observation.agentWait == null &&
    absent(current.projection)
}

const [, , item, dispatch] = process.argv

function checkLanding(worktree, matches, scope) {
  const link = worktree.workspaceLineage
  if (link?.origin !== 'orchestration' || link.capture?.source !== 'orchestration-context' ||
      link.capture.confidence !== 'explicit' || link.orchestrationRunId !== scope.run ||
      !present(link.taskId) || !present(worktree.instanceId) ||
      link.childWorkspaceKey !== 'worktree:' + worktree.id || link.childInstanceId !== worktree.instanceId ||
      matches.filter(row => row.taskId === link.taskId).length !== 1 ||
      !matches.some(row => row.dispatchId === dispatch && row.workerState === 'succeeded' &&
        row.dispatchStatus === 'completed')) {
    throw Error('cannot tie the landed Dispatch to this original Run, task and checkout instance')
  }
  const reply = JSON.parse(execFileSync('orca-json', [
    'bot', 'item', 'show', item, '--environment', 'local',
  ], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] }))
  const record = reply.result?.item
  if (reply.ok !== true || record?.status !== 'done' || !Array.isArray(record.links) ||
      !record.links.some(l => l.kind === 'dispatch' && l.neverStarted !== true &&
        (l.latest ?? l.ref) === dispatch && l.state === 'completed') ||
      record.links.some(l => l.kind === 'dispatch' && l.neverStarted !== true &&
        !['completed', 'failed', 'stopped'].includes(l.state))) {
    throw Error('item must be done with the completed Dispatch linked and no pending workers')
  }
  for (const row of matches) {
    const r = row.resource
    if (['reclaimable', 'release_pending'].includes(row.terminalState) &&
        r?.autoReleaseAt != null && r.retainedReason == null && r.releaseError == null &&
        r.worktreeId === worktree.id && r.ownerDispatchId === row.dispatchId &&
        row.dispatchStatus === 'completed' && row.workerState === 'succeeded') {
      throw new PendingRelease(row.dispatchId + ' awaits automatic release')
    }
  }
}

class PendingRelease extends Error {}

function check(worktree) {
  const { scope, rows } = inventory()
  const lineage = worktree.workspaceLineage ?? worktree.lineage
  const provenance = worktree.orchestrationProvenance
  const run = worktree.orchestrationRunId ?? lineage?.orchestrationRunId ?? provenance?.orchestrationRunId
  const task = worktree.taskId ?? lineage?.taskId ?? provenance?.taskId
  const matches = rows.filter(row => {
    const workspace = row.projection?.workspace?.id
    const resource = row.resource?.worktreeId
    if (!present(workspace) && !present(resource)) {
      if (neverMaterialized(row)) return false
      throw Error(`unknown workspace for ${row.dispatchId}`)
    }
    return [workspace, resource].some(key => key === worktree.id || key === worktree.path ||
      key?.endsWith('::' + worktree.path))
  })
  if ((item || run || task || lineage?.origin === 'orchestration') &&
      (!present(run) || !present(task) ||
       (lineage?.taskId != null && lineage.taskId !== task) ||
       (lineage?.orchestrationRunId != null && lineage.orchestrationRunId !== run) ||
       (provenance != null && (provenance.taskId !== task || provenance.orchestrationRunId !== run)) ||
       !matches.some(row => row.runId === run && row.taskId === task))) {
    throw Error('worker inventory does not include the worktree’s original task and Run')
  }
  if (!matches.length && scope.source !== 'all') {
    throw Error('a Run-scoped list cannot prove this worktree has no workers')
  }
  if (matches.length) {
    const owner = coordinator(scope, worktree)
    if (item) checkLanding(worktree, matches, scope)
    return { scope, coordinator: owner, workers: releasedWorkers(matches, rows, worktree.id) }
  }
  return { scope, workers: [] }
}

try {
  // Node 24.21+ overflows its buffer when readFileSync decodes a slowly written pipe itself (nodejs/node#66341).
  console.log(JSON.stringify(check(JSON.parse(readFileSync(0).toString('utf8')))))
} catch (error) {
  console.error('worktree-closeout:', error.message)
  process.exitCode = error instanceof PendingRelease ? 75 : 1
}
