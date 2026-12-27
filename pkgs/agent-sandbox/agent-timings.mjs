import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { once } from "node:events";
import { basename } from "node:path";

const key = (...values) => createHash("sha256").update(JSON.stringify(values)).digest("hex").slice(0, 24);
const token = value => typeof value === "string" && value.length > 0 && value.length <= 512;
const ms = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15 ? value : undefined;
const date = value => typeof value === "string" ? ms(Date.parse(value.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/, "$1T$2Z"))) : ms(value);

function project(path) {
  if (!token(path)) return;
  const repo = path.match(/\/(?:orca\/workspaces|projects(?:-archive)?)\/([^/]+)/)?.[1];
  const name = repo ?? (path.match(/^\/home\/[^/]+\/nix(?:\/|$)/) ? "nix" : path);
  return createHash("sha256").update(name).digest("hex").slice(0, 24);
}

const limit = 2 * 1024 * 1024;
const gaps = { malformed: 0, oversized: 0, missingId: 0, conflict: 0, undated: 0 };
const maxRows = 250_000;
async function* records(stream) {
  let chunks = [];
  let length = 0;
  function parse() {
    try {
      if (length > limit) gaps.oversized++;
      else if (length) return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      gaps.malformed++;
    } finally {
      chunks = [];
      length = 0;
    }
  }
  for await (const chunk of stream) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end === -1 ? undefined : end);
      length += part.length;
      if (length <= limit) chunks.push(part);
      if (end === -1) break;
      yield parse();
      start = end + 1;
    }
  }
  if (length) yield parse();
}

const intervals = new Map();
let duplicates = 0;
function record(kind, scope, id, times) {
  if (!token(id)) {
    gaps.missingId++;
    return;
  }
  return merge(kind, key(kind, scope, id), times);
}

function merge(kind, opaque, times) {
  let row = intervals.get(opaque);
  if (row && row.kind !== kind) {
    gaps.conflict++;
    return;
  }
  if (!row) {
    if (intervals.size >= maxRows) throw new Error("input too large");
    row = { kind, id: opaque };
    intervals.set(opaque, row);
  }
  let changed = false;
  for (const [field, value] of Object.entries(times)) {
    if (value === undefined) continue;
    if (row[field] === undefined) {
      row[field] = value;
      changed = true;
    } else if (row[field] !== value && field !== "observed") {
      gaps.conflict++;
    }
  }
  if (!changed) duplicates++;
  return opaque;
}

function worker({ dispatch, worker }) {
  if (worker?.dispatchId != null && worker.dispatchId !== dispatch.id) {
    gaps.conflict++;
    worker = undefined;
  }
  const effects = Array.isArray(worker?.effects) ? worker.effects : [];
  const agent = kind => effects.find(e => e?.kind === kind && (e.role == null || e.role === "agent") &&
    (e.id == null || worker.agentTerminalHandle == null || e.id === worker.agentTerminalHandle) &&
    (kind !== "dispatch_input" || e.state == null || e.state === "accepted"));
  const terminal = agent("terminal");
  const input = agent("dispatch_input");
  record("orca", "worker", dispatch.id, {
    request: date(worker?.startOptions?.requestedAt), created: date(dispatch.createdAt),
    dispatched: date(dispatch.dispatchedAt), accepted: date(input?.acceptedAt) ?? date(dispatch.acceptedAt),
    checkout: date(effects.find(e => e?.kind === "worktree")?.createdAt),
    terminal: date(terminal?.readyAt) ?? date(terminal?.createdAt),
    input: date(input?.readyAt) ?? date(input?.createdAt),
    followUp: dispatch.followUpOf === null ? false : token(dispatch.followUpOf) ? true : undefined,
    inPlace: worker?.startOptions?.terminal === null ? false : token(worker?.startOptions?.terminal) ? true : undefined,
    queued: typeof input?.queued === "boolean" ? input.queued : undefined,
    result: date(dispatch.completedAt),
    parent: token(dispatch.creatorDispatchId) ? key("orca", "worker", dispatch.creatorDispatchId) : undefined,
    project: token(worker?.worktreeId) ? project(worker.worktreeId.split("::").at(-1)) : undefined,
  });
}

function job(r) {
  const times = {
    request: ms(r.requested), start: ms(r.started), ready: ms(r.ready), result: ms(r.finished),
    cancel: ms(r.cancelRequested), observed: r.finished ? ms(r.observed) : undefined,
    parent: token(r.parent) ? key("job", "sandbox", r.parent) : undefined,
    project: token(r.project) && /^[a-f0-9]{24}$/.test(r.project) ? r.project : undefined,
    failed: r.finished ? r.state === "failed" : undefined, cancelled: r.finished ? r.state === "cancelled" : undefined,
  };
  for (const phase of ["setup", "reuse", "compute", "wait", "retrieve", "unclassified"]) {
    times[phase] = ms(r.phasesMs?.[phase]);
  }
  const parent = record("job", "sandbox", r.id, times);
  if (parent && token(r.reader)) {
    record("reader", parent, r.reader, {
      parent, project: times.project, request: ms(r.waitRequested), result: ms(r.observed),
      exit: times.result,
      poll: r.action === "status", cancel: r.action === "cancel" ? ms(r.waitRequested) : undefined,
    });
  }
}

async function ingest(file) {
  let session = basename(file);
  let repo;
  for await (const r of records(file === "-" ? process.stdin : createReadStream(file))) {
    if (!r || typeof r !== "object") continue;
    if (r.result?.dispatch) {
      worker(r.result);
      continue;
    }
    if (r.event === "worker_first_tool") {
      if (token(r.worker) && /^[a-f0-9]{24}$/.test(r.worker)) merge("orca", r.worker, { firstTool: ms(r.at) });
      else gaps.missingId++;
      continue;
    }
    if (r.event === "job_resumed" && token(r.id) && token(r.reader)) {
      const parent = key("job", "sandbox", r.id);
      record("reader", parent, r.reader, { parent, nextAction: ms(r.at) });
      continue;
    }
    if (r.requested && r.state) {
      job(r);
      continue;
    }
    const at = date(r.timestamp);
    const p = r.payload;
    if (r.type === "session_meta") {
      session = token(p?.id) ? p.id : token(p?.session_id) ? p.session_id : session;
      repo = project(p?.cwd);
    } else if (r.type === "response_item" && p) {
      if (["function_call", "custom_tool_call"].includes(p.type)) {
        const turn = p.internal_chat_message_metadata_passthrough?.turn_id;
        record("codex", session, p.call_id, {
          request: at, project: repo, poll: p.name === "write_stdin",
          turn: token(turn) ? key("turn", session, turn) : undefined,
        });
      } else if (["function_call_output", "custom_tool_call_output"].includes(p.type)) {
        record("codex", session, p.call_id, { result: at, project: repo });
      }
    } else if (r.type === "event_msg" && ["item_started", "item_completed"].includes(p?.type) && p.item?.type === "CommandExecution") {
      const { item } = p;
      const parent = item.call_id ?? p.call_id;
      const duration = item.duration;
      const complete = p.type === "item_completed";
      const reportedMs = complete && ms(duration?.secs) !== undefined && ms(duration.nanos) < 1e9
        ? ms(Math.round(duration.secs * 1000 + duration.nanos / 1e6)) : undefined;
      record("execution", session, item.id, {
        project: repo,
        request: complete ? undefined : ms(p.started_at_ms) ?? at,
        start: complete ? ms(p.started_at_ms) : undefined,
        result: complete ? ms(p.completed_at_ms) : undefined, reportedMs,
        turn: token(p.turn_id) ? key("turn", session, p.turn_id) : undefined,
        failed: complete ? item.status === "failed" : undefined,
        cancelled: complete ? item.status === "cancelled" : undefined,
        parent: token(parent) ? key("codex", session, parent) : undefined,
        process: token(item.process_id) ? key("process", session, item.process_id) : undefined,
      });
    } else if (token(r.sessionId)) {
      repo ??= project(r.cwd);
      if (r.type === "call-started") record("claude", r.sessionId, r.toolUseId, { project: repo, start: at });
      if (!["assistant", "user"].includes(r.type) || !Array.isArray(r.message?.content)) continue;
      for (const item of r.message.content) {
        if (r.type === "assistant" && item?.type === "tool_use") {
          record("claude", r.sessionId, item.id, { project: repo, request: at });
        } else if (r.type === "user" && item?.type === "tool_result") {
          record("claude", r.sessionId, item.tool_use_id, { result: at, failed: item.is_error === true });
        }
      }
    }
  }
}

// Containment supplies a candidate only. A detached child can outlive its actual wrapper.
function findWindows(rows) {
  const events = [];
  for (const row of rows) {
    if (!row.turn) continue;
    if (row.kind === "codex" && row.request !== undefined) {
      events.push({ row, at: row.request, order: 0 });
      if (row.result >= row.request) events.push({ row, at: row.result, order: 2 });
    }
    const start = row.request ?? row.start;
    if (row.kind === "execution" && !row.parent && row.result >= start) {
      events.push({ row, at: start, order: 1 });
    }
  }
  const active = new Map();
  for (const { row, order } of events.sort((a, b) => a.at - b.at || a.order - b.order)) {
    const open = active.get(row.turn) ?? new Set();
    if (order === 0) active.set(row.turn, open.add(row));
    else if (order === 2) open.delete(row);
    else if (open.size === 1) {
      const [wrapper] = open;
      if (wrapper.result >= row.result && wrapper.project && wrapper.project === row.project)
        row.windowParent = wrapper.id;
    }
  }
}

const p95 = values => values.sort((a, b) => a - b)[Math.ceil(0.95 * values.length) - 1] ?? null;

function resumeStats(rows) {
  const delivered = [], resumed = [], afterDelivery = [];
  for (const row of rows) {
    if (row.poll || row.cancel !== undefined || !(row.request <= row.exit && row.exit <= row.result)) continue;
    delivered.push(row.result - row.exit);
    if (row.nextAction >= row.result) {
      resumed.push(row.nextAction - row.exit);
      afterDelivery.push(row.nextAction - row.result);
    }
  }
  return { waitingAtExit: delivered.length, resumed: resumed.length, deliveryP95Ms: p95(delivered),
    exitToActionP95Ms: p95(resumed), deliveryToActionP95Ms: p95(afterDelivery) };
}

function timing(rows, from, to) {
  const values = [];
  let missing = 0, reversed = 0, totalMs = 0;
  for (const row of rows) {
    if (row[from] === undefined || row[to] === undefined) missing++;
    else if (row[to] < row[from]) reversed++;
    else {
      const elapsed = row[to] - row[from];
      values.push(elapsed);
      totalMs += elapsed;
    }
  }
  return { count: values.length, missing, reversed, totalMs: values.length ? totalMs : null, p95Ms: p95(values) };
}

function route(row) {
  if (row.queued) return "queued";
  if (row.followUp === undefined) return "unknown";
  if (!row.followUp) return "initial";
  return row.inPlace && row.accepted !== undefined ? "idle" : "otherFollowUp";
}

function readiness(rows) {
  const groups = Object.groupBy(rows, row => row.route);
  return Object.fromEntries(Object.entries(groups).map(([name, group]) => [name, {
    count: group.length,
    requestToTerminal: timing(group, "request", "terminal"),
    terminalToInput: timing(group, "terminal", "input"),
    inputToAcceptance: timing(group, "input", "accepted"),
    acceptanceToFirstTool: timing(group, "accepted", "firstTool"),
    requestToFirstTool: timing(group, "request", "firstTool"),
  }]));
}

function spanStats(rows) {
  const spans = [];
  let measured = 0, error = 0, matched = 0;
  for (const row of rows) {
    const begin = row.request ?? row.start ?? row.created;
    if (begin === undefined || row.result === undefined || begin > row.result) continue;
    spans.push([begin, row.result]);
    if (row.reportedMs !== undefined && row.result >= row.start) {
      matched++;
      measured += row.reportedMs;
      error += Math.abs(row.result - row.start - row.reportedMs);
    }
  }
  let end = 0, occupiedMs = 0, totalMs = 0;
  for (const [start, stop] of spans.sort((a, b) => a[0] - b[0])) {
    occupiedMs += Math.max(0, stop - Math.max(start, end));
    totalMs += stop - start;
    end = Math.max(stop, end);
  }
  return { linked: spans.length, totalMs, occupiedMs, matched, measured, error };
}

function summarize(kind, rows) {
  const missing = {};
  const fields = ["project", "request", "start", "result", "parent"];
  if (kind === "orca") fields.push("created", "dispatched", "accepted", "checkout", "terminal", "input", "firstTool");
  if (kind === "execution") fields.push("process", "reportedMs");
  if (kind === "reader") fields.push("exit", "nextAction");
  for (const field of fields) {
    missing[field] = rows.filter(row => row[field] === undefined).length;
  }
  const polls = rows.filter(row => row.poll).length;
  const failures = rows.filter(row => row.failed).length;
  const cancellations = rows.filter(row => row.cancelled || row.cancel !== undefined).length;
  const summary = { count: rows.length, ...spanStats(rows), polls, failures, cancellations, missing };
  if (kind === "reader") summary.wake = resumeStats(rows);
  if (kind === "orca") summary.readiness = readiness(rows);
  if (kind === "execution") summary.windowCandidates = rows.filter(row => row.windowParent).length;
  if (["codex", "claude", "execution"].includes(kind)) summary.elapsed = timing(rows, "request", "result");
  return summary;
}

const args = process.argv.slice(2);
if (args[0] === "--first-tool") {
  if (args.length !== 2 || !token(args[1])) {
    console.error("expected --first-tool DISPATCH");
    process.exit(2);
  }
  console.log(JSON.stringify({ event: "worker_first_tool", worker: key("orca", "worker", args[1]), at: Date.now() }));
  process.exit(0);
}
const events = args[0] === "--events";
if (events) args.shift();
let since = 0;
let until = Infinity;
if (args[0] === "--week") {
  args.shift();
  const day = args.shift();
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || date(day) === undefined) {
    console.error("expected UTC date YYYY-MM-DD");
    process.exit(2);
  }
  since = date(day);
  until = since + 7 * 86_400_000;
}
if (!args.length || args[0] === "--help") {
  console.log("agent-timings [--events] [--week YYYY-MM-DD] FILE...   Codex, Claude, job or compact worker-show JSONL. Use - for stdin.\nagent-timings --first-tool DISPATCH   Emit a timing marker in the worker's first tool call.");
} else {
  try {
    for (const file of args) await ingest(file);
    findWindows(intervals.values());
    const rows = [...intervals.values()].filter(row => {
      if (row.kind === "orca") row.route = route(row);
      if (["codex", "claude", "execution"].includes(row.kind) && row.result >= row.request) {
        row.elapsed = row.result - row.request;
      }
      const at = row.request ?? row.start ?? row.created ?? row.result ?? row.nextAction ??
        row.dispatched ?? row.terminal ?? row.input ?? row.accepted ?? row.firstTool;
      if (at === undefined) {
        gaps.undated++;
        return until === Infinity;
      }
      return at >= since && at < until;
    });
    if (events) {
      for (const row of rows) if (!process.stdout.write(JSON.stringify(row) + "\n")) await once(process.stdout, "drain");
    } else {
      const groups = Object.groupBy(rows, row => row.kind);
      const summary = Object.fromEntries(Object.entries(groups).map(([kind, group]) => [kind, summarize(kind, group)]));
      console.log(JSON.stringify({ ...summary, duplicates, gaps, occupiedMs: spanStats(rows).occupiedMs }));
    }
  } catch {
    console.error("agent-timings: could not process input");
    process.exitCode = 1;
  }
}
