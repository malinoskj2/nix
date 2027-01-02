import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const tool = process.env.AGENT_TIMINGS;
const exec = promisify(execFile);

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "timings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("next action markers match the waiting reader and exclude late arrivals, polls and duplicate samples", async t => {
  const dir = scratch(t);
  const id = randomUUID();
  const reader = randomUUID();
  const wait = {
    id, project: "a".repeat(24), requested: 1000, state: "succeeded", started: 1010, finished: 1300, code: 0, signal: null,
    phasesMs: { unclassified: 290 }, observed: 1304, action: "wait", reader, waitRequested: 1100,
  };
  const mark = { event: "job_resumed", id, reader, at: 1350 };
  const path = join(dir, "metrics");
  const action = { ...mark, at: wait.observed + 400 };
  const records = [
    action, wait, action, wait,
    { ...wait, reader: "late", waitRequested: wait.finished + 1, observed: wait.finished + 2 },
    { ...mark, reader: "late", at: wait.finished + 9000 },
    { ...wait, reader: "status", action: "status" },
    { ...mark, reader: "other" },
  ];
  writeFileSync(path, records.map(value => JSON.stringify(value)).join("\n"));
  const { stdout } = await exec(tool, [path]);
  assert.deepEqual(JSON.parse(stdout).reader.wake, {
    waitingAtExit: 1, resumed: 1, deliveryP95Ms: wait.observed - wait.finished,
    exitToActionP95Ms: action.at - wait.finished, deliveryToActionP95Ms: 400,
  });
});

test("wrapper candidates require one complete enclosing window in the same turn and never replace explicit IDs", async t => {
  const dir = scratch(t);
  const path = join(dir, "trace");
  const start = (id, time) => ({
    type: "response_item", timestamp: time, payload: { type: "custom_tool_call", call_id: id,
      internal_chat_message_metadata_passthrough: { turn_id: "secret-turn" } },
  });
  const end = (id, time) => ({ type: "response_item", timestamp: time, payload: { type: "custom_tool_call_output", call_id: id } });
  const event = (id, time, finish, turn = "secret-turn", call_id) => ({
    type: "event_msg", payload: { type: "item_completed", turn_id: turn, started_at_ms: time, completed_at_ms: finish,
      item: { id, type: "CommandExecution", call_id } },
  });
  const records = [
    { type: "session_meta", payload: { id: "secret-session", cwd: "/projects/secret" } },
    start("a", 0), start("b", 20), end("b", 40), end("a", 50),
    event("unique", 1, 10), event("ambiguous", 21, 32), event("other-turn", 1, 3, "other"),
    event("explicit", 5, 7, "secret-turn", "a"), event("overrun", 41, 51),
    { result: { dispatch: { id: "worker", acceptedAt: 9 }, worker: { effects: [] } } },
  ];
  writeFileSync(path, records.map(value => JSON.stringify(value)).join("\n"));
  const { stdout } = await exec(tool, ["--events", path]);
  assert.doesNotMatch(stdout, /secret/);
  const rows = stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rows.filter(row => row.windowParent).length, 1);
  assert.equal(rows.find(row => row.windowParent).windowParent, rows[0].id);
  assert.equal(rows.filter(row => row.parent).length, 1);
  assert.equal(rows.find(row => row.parent).parent, rows[0].id);
  assert.equal(rows.find(row => row.kind === "orca").accepted, 9);
});

test("native wrapper elapsed time stays separate from reported command duration and missing starts", async t => {
  const dir = scratch(t);
  const path = join(dir, "trace");
  const response = (call_id, type, timestamp) => ({ type: "response_item", timestamp, payload: { type, call_id } });
  const command = (id, type, start, end) => ({
    type: "event_msg", payload: { type, started_at_ms: start, completed_at_ms: end,
      item: { id, type: "CommandExecution", duration: { secs: 0, nanos: 20_000_000 } } },
  });
  const records = [
    response("one", "custom_tool_call", 0), response("one", "custom_tool_call_output", 160),
    response("two", "function_call_output", 200), response("three", "function_call", 300),
    response("reversed", "function_call", 400), response("reversed", "function_call_output", 399),
    command("a", "item_completed", 130, 150),
    command("b", "item_completed", 235, 255), command("b", "item_started", 210),
    command("c", "item_started", 300),
  ];
  writeFileSync(path, records.map(value => JSON.stringify(value)).join("\n"));
  const collect = async (...args) => (await exec(tool, [...args, path])).stdout;
  const summary = JSON.parse(await collect());
  assert.deepEqual(summary.codex.elapsed, { count: 1, missing: 2, reversed: 1, totalMs: 160, p95Ms: 160 });
  assert.deepEqual(summary.execution.elapsed, { count: 1, missing: 2, reversed: 0, totalMs: 45, p95Ms: 45 });
  const rows = (await collect("--events")).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rows[0].elapsed, 160);
  const unpaired = rows.find(row => row.start === 130);
  assert.equal(unpaired.reportedMs, 20);
  assert.equal(unpaired.elapsed, undefined);
  assert.equal(unpaired.parent, undefined);
});

test("idle readiness uses agent effects and exact first-tool markers, separate from active wait delivery", async t => {
  const dir = scratch(t);
  const path = join(dir, "trace");
  const collect = async (...args) => (await exec(tool, [...args])).stdout;
  const id = "private-dispatch";
  const marker = JSON.parse(await collect("--first-tool", id));
  assert.doesNotMatch(JSON.stringify(marker), /private/);
  const at = marker.at;
  const worker = (dispatchId, followUpOf, effects) => ({ result: {
    dispatch: { id: dispatchId, followUpOf, createdAt: at - 8000 },
    worker: { dispatchId, agentTerminalHandle: "private", startOptions: { requestedAt: at - 8100, terminal: "private" }, effects },
  } });
  const terminal = { kind: "terminal", role: "agent", action: "reused", id: "private", readyAt: at - 8050 };
  const input = { kind: "dispatch_input", state: "accepted", readyAt: at - 8030, acceptedAt: at - 8000 };
  const reopened = worker("reopened", "old", [terminal, input]);
  reopened.result.worker.startOptions.terminal = null;
  const records = [
    reopened, marker, marker, worker(id, "old", [
      { kind: "terminal", role: "setup", readyAt: at - 8099 },
      { kind: "terminal", role: "agent", id: "other", readyAt: at - 8098 },
      { kind: "dispatch_input", state: "turn_unobserved", readyAt: at - 8097 },
      terminal, input,
    ]),
    worker("busy", "old", [terminal, { kind: "dispatch_input", state: "accepted", queued: true }]),
    worker("fresh", null, [terminal, { ...input, readyAt: at - 8070 }]),
    worker("incomplete", "old"),
    { result: { dispatch: { id: "legacy", createdAt: at }, worker: { updatedAt: at } } },
    { result: { dispatch: { id: "undated" } } },
    { id: "job", state: "succeeded", requested: at - 40, finished: at - 10,
      reader: "reader", action: "wait", waitRequested: at - 20, observed: at - 8 },
  ];
  writeFileSync(path, records.map(value => JSON.stringify(value)).join("\n"));
  const { orca, reader, gaps } = JSON.parse(await collect(path));
  assert.equal(orca.count, 7);
  assert.equal(orca.missing.request, 2);
  assert.equal(orca.missing.firstTool, 6);
  assert.equal(orca.missing.accepted, 4);
  assert.equal(gaps.undated, 1);
  assert.equal(reader.wake.deliveryP95Ms, 2);
  assert.equal(reader.wake.resumed, 0);
  const { idle, initial, queued, otherFollowUp } = orca.readiness;
  assert.equal(idle.count, 1);
  assert.equal(idle.requestToTerminal.p95Ms, 50);
  assert.equal(idle.terminalToInput.p95Ms, 20);
  assert.equal(idle.inputToAcceptance.p95Ms, 30);
  assert.equal(idle.acceptanceToFirstTool.p95Ms, 8000);
  assert.equal(idle.requestToFirstTool.p95Ms, 8100);
  assert.equal(initial.terminalToInput.reversed, 1);
  assert.equal(queued.inputToAcceptance.p95Ms, null);
  assert.equal(otherFollowUp.requestToTerminal.missing, 1);
  assert.doesNotMatch(await collect("--events", path), /private/);
});

test("offline timings join opaque IDs across archives, count gaps and union overlaps without content", async (t) => {
  const dir = scratch(t);
  const path = join(dir, "private");
  const id = "private";
  const at = Date.parse("2026-12-20");
  const row = (type, time, data) => ({ type, sessionId: id, timestamp: at + time, ...data });
  const input = [
    row("session_meta", 0, { payload: { id, cwd: "/projects-archive/private", prompt: id } }),
    row("response_item", 0, { payload: { call_id: id, type: "function_call", name: "write_stdin", arguments: id } }),
    row("response_item", 50, { payload: { call_id: id, type: "function_call_output", output: id } }),
    row("event_msg", 45, { payload: { type: "item_completed", started_at_ms: at + 15, completed_at_ms: at + 45,
      item: { type: "CommandExecution", id, call_id: id, process_id: id, status: "failed", duration: { secs: 0, nanos: 30_000_000 } } } }),
    row("assistant", 25, { cwd: "/orca/workspaces/private/lane", message: { content: [{ type: "tool_use", id, input: id }] } }),
    row("user", 75, { message: { content: [{ type: "tool_result", tool_use_id: id, content: id }] } }),
    row("call-started", 80, { toolUseId: "gap" }),
    row("call-started", -1, { toolUseId: "out-of-range" }),
    { result: { dispatch: { id, createdAt: at }, worker: { effects: [{ kind: "worktree", createdAt: at + 10 }] } } },
    { id, state: "cancelled", requested: at, finished: at + 10, phasesMs: { wait: 5, command: id },
      reader: id, action: "status", waitRequested: at + 10, observed: at + 15 },
  ];
  writeFileSync(path, input.map(value => JSON.stringify(value)).join("\n") + "\n{invalid");
  const collect = async (...args) => (await exec(tool, [...args, "--week", "2026-12-20", path, path])).stdout;
  const summary = JSON.parse(await collect());
  assert.equal(summary.occupiedMs, 75);
  assert.equal(summary.claude.count, 2);
  assert.equal(summary.claude.linked, 1);
  assert.equal(summary.execution.error, 0);
  assert.equal(summary.execution.matched, 1);
  assert.equal(summary.orca.missing.terminal, 1);
  assert.equal(summary.orca.missing.checkout, 0);
  assert.equal(summary.gaps.malformed, 2);
  const events = await collect("--events");
  assert.doesNotMatch(events, /private|prompt|arguments|output|command|content/);
  const rows = events.trim().split("\n").map(line => JSON.parse(line));
  const find = kind => rows.find(row => row.kind === kind);
  assert.equal(find("codex").project, find("claude").project);
  assert.equal(find("codex").id, find("execution").parent);
  assert.match(find("execution").process, /^[a-f0-9]{24}$/);
  assert.equal(find("codex").poll, true);
  assert.equal(find("job").cancelled, true);
  assert.equal(find("job").wait, 5);
  assert.equal(find("reader").parent, find("job").id);
  assert.equal(summary.reader.polls, 1);
});

test("damaged and oversized lines are counted and the rest is still read, from a file or standard input", async t => {
  const dir = scratch(t);
  const path = join(dir, "damaged");
  const job = id => JSON.stringify({ id, state: "succeeded", requested: 1000, finished: 1200 });
  writeFileSync(path, [job("a"), "", "{", `"${"x".repeat(2 * 1024 * 1024)}"`, "null", "[]", "7", job("a"), job("é\u{1f600}")].join("\n"));
  const fromFile = (await exec(tool, [path])).stdout;
  const { job: jobs, gaps, duplicates } = JSON.parse(fromFile);
  assert.equal(jobs.count, 2);
  assert.equal(duplicates, 1);
  assert.equal(gaps.malformed, 1);
  assert.equal(gaps.oversized, 1);
  const piped = exec(tool, ["-"]);
  createReadStream(path).pipe(piped.child.stdin);
  assert.equal((await piped).stdout, fromFile);
});

test("mistakes name the option or file and say what to do", async t => {
  const missing = join(scratch(t), "missing.jsonl");
  const failure = async (...args) => {
    const { code, stdout, stderr } = await exec(tool, args).then(() => assert.fail("accepted"), error => error);
    assert.equal(stdout, "");
    return { code, stderr };
  };
  const absent = await failure("--events", missing);
  assert.equal(absent.code, 1);
  assert.ok(absent.stderr.includes(missing));
  for (const [args, named] of [
    [[], /--help/], [["--week", "2026-13-01", missing], /--week/], [["--first-tool", "id", missing], /--first-tool/],
    [["--first-tool", ""], /--first-tool/],
  ]) {
    const { code, stderr } = await failure(...args);
    assert.equal(code, 2);
    assert.match(stderr, named);
  }
});
