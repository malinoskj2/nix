import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { object } from "./json-object.js";

const ownershipSql = String.raw`
WITH RECURSIVE
  me(handle) AS (SELECT value FROM json_each(:handles)),
  coordinated(id) AS (
    SELECT id FROM runs
     WHERE (:session <> '' AND coordinator_orca_session_id = :session)
        OR coordinator_handle IN (SELECT handle FROM me)
    UNION SELECT run_id FROM run_coordinator_handles WHERE terminal_handle IN (SELECT handle FROM me)
  ),
  mine(id, run_id, task_id) AS (
    SELECT id, run_id, task_id FROM dispatch_contexts
     WHERE assignee_handle IN (SELECT handle FROM me)
        OR (:pane <> '' AND assignee_pane_key = :pane)
        OR (:pane_pattern <> '' AND assignee_pane_key LIKE :pane_pattern ESCAPE '\')
  ),
  created(id, run_id, task_id, assignee) AS (
    SELECT id, run_id, task_id, assignee_handle FROM dispatch_contexts
     WHERE creator_handle IN (SELECT handle FROM me) OR run_id IN (SELECT id FROM coordinated)
    UNION
    SELECT d.id, d.run_id, d.task_id, d.assignee_handle
      FROM dispatch_contexts d JOIN created c ON d.creator_handle = c.assignee
  )
SELECT 'runs' AS bucket, id FROM coordinated
UNION SELECT 'runs', run_id FROM mine
UNION SELECT 'runs', run_id FROM created
UNION SELECT 'dispatches', id FROM mine
UNION SELECT 'dispatches', id FROM created
UNION SELECT 'tasks', task_id FROM mine
UNION SELECT 'tasks', task_id FROM created
UNION SELECT 'tasks', id FROM tasks WHERE run_id IN (SELECT id FROM coordinated)
UNION SELECT 'tasks', id FROM tasks
       WHERE created_by_terminal_handle IN (SELECT handle FROM me)
          OR created_by_terminal_handle IN (SELECT assignee FROM created)
UNION SELECT 'terminals', assignee FROM created WHERE assignee IS NOT NULL
UNION SELECT 'terminals', agent_terminal_handle FROM worker_dispatches
       WHERE agent_terminal_handle IS NOT NULL AND dispatch_id IN (SELECT id FROM created)
UNION SELECT 'terminals', terminal_handle FROM worker_terminal_resources
       WHERE owner_dispatch_id IN (SELECT id FROM created)
UNION SELECT 'worktrees', worktree_id FROM worker_dispatches
       WHERE worktree_id IS NOT NULL
         AND (dispatch_id IN (SELECT id FROM created) OR dispatch_id IN (SELECT id FROM mine))
`;

const request = object(workerData);
const { database, handles, session, pane, panePattern } = request;
if (
  typeof database !== "string" ||
  typeof handles !== "string" ||
  typeof session !== "string" ||
  typeof pane !== "string" ||
  typeof panePattern !== "string" ||
  parentPort === null
) {
  throw new Error("Invalid ownership query");
}
const db = new DatabaseSync(database, { readOnly: true, timeout: 5000 });
try {
  parentPort.postMessage(
    db.prepare(ownershipSql).all({
      handles,
      session,
      pane,
      pane_pattern: panePattern,
    }),
  );
} finally {
  db.close();
}
