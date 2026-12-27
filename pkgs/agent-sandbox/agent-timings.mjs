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
const gaps = { malformed: 0, oversized: 0, missingId: 0, conflict: 0 };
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
  const opaque = key(kind, scope, id);
  let row = intervals.get(opaque);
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
  if (!dispatch || !worker || !Array.isArray(worker.effects)) return;
  const stamp = kind => date(worker.effects.find(effect => effect?.kind === kind)?.createdAt);
  record("orca", "worker", dispatch.id, {
    request: date(dispatch.createdAt), dispatched: date(dispatch.dispatchedAt),
    checkout: stamp("worktree"), terminal: stamp("terminal"), input: stamp("dispatch_input"),
    result: date(dispatch.completedAt),
    parent: token(dispatch.creatorDispatchId) ? key("orca", "worker", dispatch.creatorDispatchId) : undefined,
    project: token(worker.worktreeId) ? project(worker.worktreeId.split("::").at(-1)) : undefined,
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
        record("codex", session, p.call_id, { request: at, project: repo, poll: p.name === "write_stdin" });
      } else if (["function_call_output", "custom_tool_call_output"].includes(p.type)) {
        record("codex", session, p.call_id, { result: at, project: repo });
      }
    } else if (r.type === "event_msg" && p?.type === "item_completed" && p.item?.type === "CommandExecution") {
      const { item } = p;
      const parent = item.call_id ?? p.call_id;
      const duration = item.duration;
      const elapsed = ms(duration?.secs) !== undefined && ms(duration.nanos) !== undefined
        ? ms(Math.round(duration.secs * 1000 + duration.nanos / 1e6)) : undefined;
      record("execution", session, item.id, {
        project: repo, start: ms(p.started_at_ms), result: ms(p.completed_at_ms), elapsed,
        failed: item.status === "failed", cancelled: item.status === "cancelled",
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

function summarize(rows) {
  const spans = [];
  let measured = 0, error = 0, matched = 0;
  for (const row of rows) {
    const begin = row.request ?? row.start;
    if (begin === undefined || row.result === undefined || begin > row.result) continue;
    spans.push([begin, row.result]);
    if (row.elapsed !== undefined && row.start !== undefined) {
      matched++;
      measured += row.elapsed;
      error += Math.abs(row.result - row.start - row.elapsed);
    }
  }
  let end = 0, occupiedMs = 0, totalMs = 0;
  for (const [start, stop] of spans.sort((a, b) => a[0] - b[0])) {
    occupiedMs += Math.max(0, stop - Math.max(start, end));
    totalMs += stop - start;
    end = Math.max(stop, end);
  }
  const missing = {};
  const fields = ["project", "request", "start", "result", "parent"];
  if (rows[0]?.kind === "orca") fields.push("checkout", "terminal", "input");
  if (rows[0]?.kind === "execution") fields.push("process");
  for (const field of fields) {
    missing[field] = rows.filter(row => row[field] === undefined).length;
  }
  const polls = rows.filter(row => row.poll).length;
  const failures = rows.filter(row => row.failed).length;
  const cancellations = rows.filter(row => row.cancelled || row.cancel !== undefined).length;
  return { count: rows.length, linked: spans.length, totalMs, occupiedMs, matched, measured, error, polls, failures, cancellations, missing };
}

const args = process.argv.slice(2);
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
  console.log("agent-timings [--events] [--week YYYY-MM-DD] FILE...   Codex, Claude, job or compact worker-show JSONL. Use - for stdin.");
} else {
  try {
    for (const file of args) await ingest(file);
    const rows = [...intervals.values()].filter(row => {
      const at = row.request ?? row.start ?? row.result ?? 0;
      return at >= since && at < until;
    });
    if (events) {
      for (const row of rows) if (!process.stdout.write(JSON.stringify(row) + "\n")) await once(process.stdout, "drain");
    } else {
      const groups = Object.groupBy(rows, row => row.kind);
      const summary = Object.fromEntries(Object.entries(groups).map(([kind, group]) => [kind, summarize(group)]));
      console.log(JSON.stringify({ ...summary, duplicates, gaps, occupiedMs: summarize(rows).occupiedMs }));
    }
  } catch {
    console.error("agent-timings: could not process input");
    process.exitCode = 1;
  }
}
