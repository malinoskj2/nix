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

function inventory() {
  const rows = new Map()
  const cursors = new Set()
  let scope, total, cursor
  for (let i = 0; i < 100; i++) {
    const result = inspect('worker-list', '--limit', '100', ...(cursor ? ['--cursor', cursor] : []))
    const { workers, page } = result
    if (i === 0) {
      scope = result.scope
      total = page?.total
    }
    if (!(scope?.source === 'all' || (scope?.source === 'bound' && present(scope.run))) ||
        !isDeepStrictEqual(scope, result.scope) || !Array.isArray(workers) ||
        !Number.isSafeInteger(total) || total !== page?.total ||
        result.warnings?.length || result.partialHostErrors?.length || result.truncated || result.partial) {
      throw Error('incomplete or incompatible worker-list accounting')
    }
    for (const row of workers) {
      if (!present(row.dispatchId) || rows.has(row.dispatchId) ||
          (scope.source === 'bound' && row.runId !== scope.run)) {
        throw Error('ambiguous worker-list inventory')
      }
      rows.set(row.dispatchId, row)
    }
    // The sandbox relay can filter rows without changing the inventory total.
    if (page.hasMore === false && page.nextCursor === null && rows.size === total) {
      return { scope, rows: [...rows.values()] }
    }
    cursor = page.nextCursor
    if (page.hasMore !== true || !present(cursor) || cursors.has(cursor)) break
    cursors.add(cursor)
  }
  throw Error('incomplete or filtered worker-list inventory')
}

function released(row, id) {
  const { dispatchId, taskId, runId, workerState, dispatchStatus, terminalState, resource, projection } = row
  if (!((workerState === 'succeeded' && dispatchStatus === 'completed') ||
        (workerState === 'failed' && dispatchStatus === 'failed')) ||
      projection.outcome !== workerState || projection.liveness?.verdict !== 'exited') {
    throw Error(`${dispatchId} is not proven settled and exited (${dispatchStatus}, ${workerState})`)
  }
  if (terminalState !== 'released' || resource?.releaseState !== 'released' ||
      resource.ownershipState !== 'released' || resource.retainedReason != null || resource.releaseError != null) {
    const hint = resource?.autoReleaseAt != null ? 'retry after automatic release' : 'inspect worker-show before retrying'
    throw Error(`${dispatchId} terminal is ${terminalState}, release unconfirmed, ${hint}`)
  }
  if (!['captured', 'empty'].includes(resource.archive?.status)) {
    throw Error(`${dispatchId} has no confirmed terminal archive`)
  }
  if (!present(taskId) || !present(resource.id) || !present(resource.terminalHandle) ||
      (row.agentTerminalHandle != null && row.agentTerminalHandle !== resource.terminalHandle) ||
      resource.originDispatchId !== dispatchId || resource.ownerDispatchId !== dispatchId ||
      !isDeepStrictEqual(resource.priorOwnerDispatchIds, []) || resource.worktreeId !== id ||
      row.coordinatedFrom != null || row.server != null || projection.host?.kind !== 'local' ||
      projection.workspace?.id !== id || projection.dispatchId !== dispatchId ||
      projection.taskId !== taskId || projection.runId !== runId || projection.resource?.state !== 'released') {
    throw Error(`${dispatchId} has ambiguous terminal ownership or workspace`)
  }

  const current = inspect('worker-show', '--dispatch', dispatchId)
  const { worker, dispatch, observation, projection: latest } = current
  // Release may already have removed the pane. Missing alone proves nothing.
  const removed = ['missing', 'unattached'].includes(observation?.status) &&
    latest?.liveness?.source === 'resource_release'
  if (dispatch?.id !== dispatchId || dispatch.runId !== runId || dispatch.taskId !== taskId ||
      (worker?.agentTerminalHandle != null && worker.agentTerminalHandle !== resource.terminalHandle) ||
      (dispatch.assigneeHandle != null && dispatch.assigneeHandle !== resource.terminalHandle) ||
      dispatch.status !== dispatchStatus || worker?.dispatchId !== dispatchId || worker.state !== workerState ||
      worker.worktreeId !== id || current.coordinatedFrom != null || current.server != null ||
      current.handedOnTo != null || latest?.liveness?.verdict !== 'exited' ||
      latest.host?.kind !== 'local' || latest.workspace?.id !== id || latest.outcome !== workerState ||
      latest.resource?.state !== 'released' || latest.dispatchId !== dispatchId ||
      latest.runId !== runId || latest.taskId !== taskId ||
      (observation?.status !== 'exited' && !removed) || !isDeepStrictEqual(current.terminalResource, resource)) {
    throw Error(`${dispatchId} worker-show cannot confirm the same exited worker and released resource`)
  }
  return { dispatchId, runId, taskId, workerState, resource, incarnation: dispatch.processIncarnation,
    pane: dispatch.assigneePaneKey, runtime: worker.runtimeEpoch }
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

function check(worktree) {
  const { scope, rows } = inventory()
  const lineage = worktree.workspaceLineage ?? worktree.lineage
  const run = worktree.orchestrationRunId ?? lineage?.orchestrationRunId
  const task = worktree.taskId ?? lineage?.taskId
  const matches = rows.filter(row => {
    const workspace = row.projection?.workspace?.id
    const resource = row.resource?.worktreeId
    if (!present(workspace) && !present(resource)) throw Error(`unknown workspace for ${row.dispatchId}`)
    return [workspace, resource].some(key => key === worktree.id || key === worktree.path ||
      key?.endsWith('::' + worktree.path))
  })
  if ((run || task || lineage?.origin === 'orchestration') &&
      (!present(run) || !present(task) ||
       (lineage?.taskId != null && lineage.taskId !== task) ||
       (lineage?.orchestrationRunId != null && lineage.orchestrationRunId !== run) ||
       !matches.some(row => row.runId === run && row.taskId === task))) {
    throw Error('worker inventory does not include the worktree’s original task and Run')
  }
  if (!matches.length && scope.source !== 'all') {
    throw Error('a Run-scoped list cannot prove this worktree has no workers')
  }
  if (matches.length) {
    const owner = coordinator(scope, worktree)
    // A follow-up can have a new task ID. Check every Dispatch, including
    // earlier ones, and reject conflicting claims to one terminal resource.
    const workers = matches.map(row => released(row, worktree.id))
    const resources = new Set(workers.map(worker => worker.resource.id))
    if (rows.filter(row => resources.has(row.resource?.id)).length !== resources.size) {
      throw Error('ambiguous worker terminal resource ownership')
    }
    return { scope, coordinator: owner, workers }
  }
  return { scope, workers: [] }
}

try {
  console.log(JSON.stringify(check(JSON.parse(readFileSync(0, 'utf8')))))
} catch (error) {
  console.error('worktree-closeout:', error.message)
  process.exitCode = 1
}
