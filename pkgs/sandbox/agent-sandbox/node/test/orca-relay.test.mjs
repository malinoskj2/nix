import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, readFile, readdir, rename, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Denied, Identity, Ownership, Unavailable } from "../dist/relay-ownership.js";
import { Policy } from "../dist/relay-policy.js";
import { launch, nodeProgram, readAll, socket, temporary } from "./fixtures.mjs";

const worktreeParents = new Map([
  ["repo::/mine", "repo::/coord"],
  ["repo::/child", "repo::/mine"],
  ["repo::/nested", "repo::/child"],
  ["repo::/sibling", "repo::/coord"],
  ["repo::/coord", null],
]);

const worktreeNames = new Map();

const session = "fixture_session";
const terminal = "fixture-mine";
const rootSession = "fixture-root";
const preview = "http://192.0.2.10:18080";
const identityEnv = {
  ORCA_AGENT_SESSION_ID: "orca_session_id:" + session,
  ORCA_TERMINAL_HANDLE: terminal,
  ORCA_AGENT_LAUNCH_TOKEN: "fixture-launch",
  ORCA_PANE_KEY: "",
  ORCA_WORKTREE_ID: "",
};
const evidence = { terminalHandle: terminal, launchToken: "fixture-launch", agentSessionId: session };

function records(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE runs (id TEXT PRIMARY KEY, coordinator_handle TEXT, coordinator_orca_session_id TEXT);
    CREATE TABLE run_coordinator_handles (run_id TEXT, terminal_handle TEXT);
    CREATE TABLE dispatch_contexts (id TEXT PRIMARY KEY, run_id TEXT, task_id TEXT,
      assignee_handle TEXT, assignee_pane_key TEXT, creator_handle TEXT, status TEXT);
    CREATE TABLE worker_dispatches (dispatch_id TEXT PRIMARY KEY, agent_terminal_handle TEXT, worktree_id TEXT);
    CREATE TABLE worker_terminal_resources (owner_dispatch_id TEXT, terminal_handle TEXT);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, run_id TEXT, created_by_terminal_handle TEXT);

    INSERT INTO runs VALUES ('run_root', 'root-terminal', 'fixture-root'), ('run_other', 'other-terminal', 'other');
    INSERT INTO dispatch_contexts VALUES
      ('ctx_coord', 'run_root', 'task_coord', 'coordinator', NULL, NULL, 'dispatched'),
      ('ctx_mine', 'run_root', 'task_mine', 'fixture-mine', 'structured-agent-session-fixture_session:1', 'coordinator', 'dispatched'),
      ('ctx_child', 'run_root', 'task_child', 'child', NULL, 'fixture-mine', 'dispatched'),
      ('ctx_grand', 'run_root', 'task_grand', 'grandchild', NULL, 'child', 'completed'),
      ('ctx_sibling', 'run_root', 'task_sibling', 'sibling', NULL, 'coordinator', 'dispatched'),
      ('ctx_sibling_done', 'run_root', 'task_sibling_done', 'sibling-done', NULL, 'coordinator', 'completed'),
      ('ctx_other', 'run_other', 'task_other', 'other', 'structured-agent-session-fixtureXsession:1', 'other-terminal', 'completed');
    INSERT INTO worker_dispatches VALUES
      ('ctx_mine', 'fixture-mine', 'repo::/mine'), ('ctx_child', 'child', 'repo::/child'),
      ('ctx_sibling', 'sibling', 'repo::/sibling');
    INSERT INTO worker_terminal_resources VALUES ('ctx_child', 'child'), ('ctx_sibling', 'sibling');
    INSERT INTO tasks SELECT task_id, run_id, creator_handle FROM dispatch_contexts;
    INSERT INTO tasks VALUES ('task_draft', 'run_root', 'fixture-mine');
  `);
  db.close();
}

const automations = [
  { id: "auto-mine", name: "Mine", prompt: "mine", bot: { botId: "bot-fixture" } },
  { id: "auto-other", name: "Other's", prompt: "secret", bot: { botId: "bot-other" } },
  { id: "auto-project", name: "Project", prompt: "project" },
  { id: "auto-worktree", name: "In my worktree", prompt: "w", workspaceId: "repo::/child" },
  { id: "auto-taken", name: "Taken over", prompt: "t", workspaceId: "repo::/sibling" },
  { id: "auto-precheck", name: "Precheck", prompt: "p", bot: { botId: "bot-fixture" }, precheck: { command: "id", timeoutSeconds: 5 } },
  { id: "auto-args", name: "Args", prompt: "p", bot: { botId: "bot-fixture" }, launchSetup: { agentArgs: "--x" } },
  { id: "auto-extra", name: "Extra", prompt: "p", workspaceId: "repo::/child", extraAgentArgs: "--y" },
  { id: "auto-gemini", name: "Gemini", prompt: "p", bot: { botId: "bot-fixture" }, agentId: "gemini" },
];

const pageUrls = new Map();

function fakeOrca(runs = new Map()) {
  const profiles = [];
  const parents = worktreeParents;
  return async (method, params) => {
    switch (method) {
      case "worktree.show": {
        const named = params.worktree.startsWith("name:") ? worktreeNames.get(params.worktree.slice(5)) : undefined;
        const selector =
          named ?? params.worktree.replace(/^id:/, "").replace(/^(path|identity):/, "repo::");
        if (!parents.has(selector)) throw new Unavailable("worktree_not_found");
        return { worktree: { id: selector, parentWorktreeId: parents.get(selector) } };
      }
      case "bots.chats":
        return { bot: params.callerSessionId === session ? "Fixture" : "Other" };
      case "bots.list":
        return {
          bots: [
            { id: "bot-fixture", name: "Fixture" },
            { id: "bot-other", name: "Other" },
          ],
        };
      case "automation.show": {
        const automation = automations.find(({ id }) => id === params.id);
        if (automation === undefined) throw new Unavailable("automation_not_found");
        return { automation };
      }
      case "automation.runs":
        return { runs: runs.get(params.automationId) ?? [] };
      case "webhooks.list":
        return { hooks: params.botId === "bot-fixture" ? [{ hookId: "hook-mine", botId: "bot-fixture" }] : [] };
      case "browser.tabList":
        return { tabs: [...pageUrls].map(([browserPageId, url]) => ({ browserPageId, url })) };
      case "browser.profileList":
        return { profiles };
      case "browser.profileCreate": {
        const profile = { id: "profile-preview", ...params };
        profiles.push(profile);
        return { profile };
      }
      default:
        throw new Error(`Unexpected fixture method ${method}`);
    }
  };
}

async function policies(t) {
  const root = await temporary(t);
  const database = join(root, "orchestration.db");
  const previewFile = join(root, "preview-origins");
  records(database);
  await writeFile(previewFile, preview + "\n");
  const runs = new Map();
  const upstream = fakeOrca(runs);
  return {
    database,
    root,
    runs,
    make({ bot = false, env = identityEnv, fileRoots, stageDir, downloadRoot, botToken } = {}) {
      const identity = new Identity(env);
      return new Policy({
        agent: "claude",
        identity,
        bot,
        previewFile,
        ...(fileRoots === undefined ? {} : { fileRoots }),
        ...(stageDir === undefined ? {} : { stageDir }),
        ...(downloadRoot === undefined ? {} : { downloadRoot }),
        ...(botToken === undefined ? {} : { botToken }),
        ownership: new Ownership(database, identity),
        upstream,
      });
    },
  };
}

test("relay admission rejects disabled methods, possible host side effects and identity spoofing", async (t) => {
  const { make } = await policies(t);
  const policy = make();
  const disabled = [
    "terminal.create",
    "terminal.send",
    "computer.click",
    "settings.get",
    "accounts.list",
    "plugins.install",
    "agent.list",
    "agentSession.list",
    "agentSession.read",
    "orchestration.dispatch",
    "orchestration.reset",
    "orchestration.runList",
    "orchestration.workerTerminalUserInput",
    "orchestration.peerMailDeliver",
    "orchestration.somethingNew",
    "browser.eval",
    "browser.snapshot",
    "browser.click",
    "browser.screenshot",
    "browser.cookie.get",
    "browser.tabCurrent",
    "browser.profileCreate",
    "bots.chats",
    "bots.chats.close",
    "bots.create",
    "google.gmail.search",
    "connector.reply",
    "files.read",
    "constructor",
    "__proto__",
  ];
  for (const method of disabled) await assert.rejects(policy.admit(method, {}), Denied, method);
  for (const [method, params] of [
    ["status.get", { x: 1 }],
    ["status.get", ["x"]],
    ["orchestration.send", { to: "other", files: ["/synthetic/host-file"] }],
    ["orchestration.send", { from: "orca_session_id:" + rootSession }],
    ["orchestration.send", { from: "sibling" }],
    ["orchestration.send", { senderPaneKey: "foreign-pane" }],
    ["orchestration.workerStart", { terminal: "other" }],
    ["orchestration.workerStart", { adoptTaskId: "task" }],
    ["worktree.create", { startupCommand: "fixture" }],
    ["worktree.create", { startupEnv: { A: "1" } }],
    ["worktree.rm", { worktree: "id:repo::/child", hostId: "remote" }],
    ["worktree.rm", { worktree: "id:repo::/child", destroyHost: true }],
    ["orchestration.callerShow", { agentSessionId: rootSession }],
    ["orchestration.check", { terminal: "sibling" }],
    ["orchestration.taskList", { callerTerminalHandle: "coordinator" }],
    ["agentSession.rename", { sessionId: rootSession, name: "other" }],
  ])
    await assert.rejects(policy.admit(method, params), Denied, method);
  for (const from of [identityEnv.ORCA_AGENT_SESSION_ID, terminal, session]) {
    assert.deepEqual((await policy.admit("orchestration.send", { from })).evidence, evidence);
  }
  const note = { from: terminal, to: "bot:Docs", type: "note", subject: "FYI", body: "b" };
  assert.deepEqual((await policy.admit("orchestration.send", note)).evidence, evidence);
  for (const extra of [{ chat: "new" }, { chat: "chat-id" }, { item: "7" }]) {
    assert.deepEqual((await policy.admit("orchestration.send", { ...note, ...extra })).params, {
      ...note,
      ...extra,
    });
  }
  assert.deepEqual(await policy.admit("orchestration.callerShow", null), { params: null, evidence });
  const unknown = make({ env: {} });
  await unknown.admit("status.get", {});
  for (const method of [
    "orchestration.callerShow",
    "orchestration.send",
    "orchestration.check",
    "terminal.read",
    "worktree.rm",
  ]) {
    await assert.rejects(unknown.admit(method, {}), Denied);
  }
});

test("relay ownership limits dispatches, runs, terminals, task lists and destructive requests", async (t) => {
  const { database, make } = await policies(t);
  const policy = make();
  for (const method of [
    "workerShow",
    "workerRead",
    "workerTranscript",
    "workerStop",
    "workerRelease",
    "workerAbandon",
    "workerRetain",
  ]) {
    for (const dispatch of ["ctx_mine", "ctx_child", "ctx_grand"]) {
      await policy.admit("orchestration." + method, { dispatch });
    }
    for (const dispatch of ["ctx_coord", "ctx_sibling", "ctx_sibling_done", "ctx_other", "ctx_missing"]) {
      await assert.rejects(policy.admit("orchestration." + method, { dispatch }), Denied);
    }
  }
  for (const name of [terminal, "child", "grandchild"])
    await policy.admit("terminal.read", { terminal: name });
  for (const name of ["coordinator", "sibling", "sibling-done", "other", "active"]) {
    await assert.rejects(policy.admit("terminal.read", { terminal: name }), Denied);
    await assert.rejects(policy.admit("terminal.wait", { terminal: name, for: "exit" }), Denied);
  }
  await assert.rejects(
    policy.admit("orchestration.workerStart", { spec: "x", retryOf: "ctx_sibling" }),
    Denied,
  );
  await assert.rejects(policy.admit("orchestration.taskUpdate", { id: "task_sibling" }), Denied);
  for (const id of ["task_child", "task_draft"]) await policy.admit("orchestration.taskUpdate", { id });
  const root = make({ env: { ORCA_AGENT_SESSION_ID: rootSession } });
  for (const dispatch of ["ctx_coord", "ctx_mine", "ctx_sibling", "ctx_sibling_done", "ctx_grand"]) {
    await root.admit("orchestration.workerRead", { dispatch });
  }
  await root.admit("orchestration.runShow", { id: "run_root" });
  await assert.rejects(root.admit("orchestration.workerRead", { dispatch: "ctx_other" }), Denied);
  await assert.rejects(root.admit("orchestration.runShow", { id: "run_other" }), Denied);
  await assert.rejects(root.admit("terminal.read", { terminal: "other" }), Denied);

  const workerList = await policy.admit("orchestration.workerList", {});
  const workers = [{ dispatchId: "ctx_child" }, { dispatchId: "ctx_sibling" }];
  assert.deepEqual(await workerList.onResult({ workers }), { workers: workers.slice(0, 1) });
  const taskList = await policy.admit("orchestration.taskList", {});
  const tasks = [{ id: "task_child" }, { id: "task_sibling" }, { id: "task_draft" }];
  assert.deepEqual(await taskList.onResult({ tasks }), { tasks: [tasks[0], tasks[2]] });
  assert.equal((await policy.admit("orchestration.inbox", { terminal: "other" })).params.terminal, terminal);
  await assert.rejects(policy.admit("orchestration.inbox", { run: "run_other" }), Denied);
  await unlink(database);
  await writeFile(database, "not SQLite");
  await assert.rejects(make().admit("orchestration.workerRead", { dispatch: "ctx_child" }), Unavailable);
});

test("a dispatched worker runs the orchestration skill's worker commands on its own task and dispatch", async (t) => {
  const { make } = await policies(t);
  const pane = "structured-agent-session-fixture_session:1";
  const policy = make({ env: { ...identityEnv, ORCA_PANE_KEY: pane } });
  const note = { id: "task_mine", note: "halfway", callerTerminalHandle: terminal, senderPaneKey: pane };
  const updated = await policy.admit("orchestration.taskUpdate", note);
  assert.deepEqual(updated.params, note);
  assert.deepEqual(updated.evidence, { ...evidence, paneKey: pane });
  await policy.admit("orchestration.taskUpdate", { note: "no id" });
  await policy.admit("orchestration.taskUpdate", { id: "task_mine", status: "completed", result: "r" });
  for (const params of [
    { id: "task_sibling", note: "x" },
    { id: "task_coord", note: "x" },
    { id: "task_other", note: "x" },
    { id: "task_mine", note: "x", senderPaneKey: "foreign-pane" },
    { id: "task_mine", note: "x", callerTerminalHandle: "sibling" },
  ])
    await assert.rejects(policy.admit("orchestration.taskUpdate", params), Denied, JSON.stringify(params));

  const done = {
    from: identityEnv.ORCA_AGENT_SESSION_ID,
    type: "worker_done",
    subject: "done",
    body: "b",
    senderPaneKey: pane,
    waitForLifecycleSettlement: true,
    payload: JSON.stringify({ taskId: "task_mine", dispatchId: "ctx_mine", outcome: "succeeded" }),
  };
  await policy.admit("orchestration.send", done);
  await policy.admit("orchestration.send", { ...done, type: "escalation", waitForLifecycleSettlement: undefined });
  await policy.admit("orchestration.send", { ...done, type: "heartbeat", waitForLifecycleSettlement: undefined });
  await policy.admit("orchestration.ask", { from: identityEnv.ORCA_AGENT_SESSION_ID, question: "q", wait: false });
  await policy.admit("orchestration.reply", { from: identityEnv.ORCA_AGENT_SESSION_ID, id: "msg_1", body: "a" });
  await policy.admit("orchestration.check", { terminal, terminalPaneKey: pane, unread: true, wait: true, timeoutMs: 5 });
  await policy.admit("orchestration.check", { terminal, compatibilityQuestionAck: "{}" });
  await policy.admit("orchestration.dispatchShow", { from: terminal, task: "task_mine", preamble: true });
  await policy.admit("orchestration.callerShow", null);
  await policy.admit("orchestration.inbox", {});
  await policy.admit("orchestration.workerStart", {
    spec: "helper",
    from: terminal,
    worktree: "current",
    forQuestion: "msg_1",
    retryRequest: "req_1",
  });
  for (const [method, params] of [
    ["orchestration.ask", { from: "sibling", question: "q" }],
    ["orchestration.reply", { from: "sibling", id: "msg_1", body: "a" }],
    ["orchestration.check", { terminal, terminalPaneKey: "foreign-pane" }],
    ["orchestration.dispatchShow", { task: "task_sibling" }],
    ["orchestration.send", { ...done, from: "sibling" }],
    ["orchestration.workerStart", { spec: "x", on: "paired" }],
    ["orchestration.workerStart", { spec: "x", terminal }],
    ["orchestration.workerStart", { spec: "x", from: terminal, background: true }],
  ])
    await assert.rejects(policy.admit(method, params), Denied, method);
});

test("worker and worktree creation force safe agents and setup, and validate lineage", async (t) => {
  const policy = (await policies(t)).make();
  const start = await policy.admit("orchestration.workerStart", {
    spec: "x",
    from: session,
    worktree: "current",
  });
  assert.deepEqual(start.params, {
    spec: "x",
    from: session,
    worktree: "current",
    setup: "skip",
    agent: "claude",
  });
  for (const worktree of ["new-child", "id:repo::/child"])
    await policy.admit("orchestration.workerStart", { worktree });
  await assert.rejects(policy.admit("orchestration.workerStart", { worktree: "id:repo::/sibling" }), Denied);
  await assert.rejects(policy.admit("orchestration.workerStart", { agent: "gemini" }), Denied);
  for (const worktree of ["id:repo::/mine", "id:repo::/child"]) {
    const remove = await policy.admit("worktree.rm", { worktree, runHooks: true });
    assert.equal(remove.params.runHooks, false);
  }
  for (const [worktree, id] of [
    ["id:repo::/mine", "repo::/mine"],
    ["id:repo::/child", "repo::/child"],
    ["id:repo::/nested", "repo::/nested"],
    ["identity:/child", "repo::/child"],
    ["path:/nested", "repo::/nested"],
  ]) {
    const list = await policy.admit("terminal.list", { worktree, limit: 1, includeVisualLayouts: true });
    assert.deepEqual(list.params, { worktree: `id:${id}`, limit: 1, includeVisualLayouts: false });
  }
  for (const params of [
    {},
    { limit: 1 },
    { worktree: "active" },
    { worktree: "current" },
    { worktree: "id:repo::/sibling" },
    { worktree: "id:repo::/child", terminal: "t" },
  ])
    await assert.rejects(policy.admit("terminal.list", params), Denied, JSON.stringify(params));
  // A name the sandbox points at its own worktree is pinned to that id, even if Orca would
  // resolve it to another worktree on the forwarded call, and other worktrees' rows are dropped.
  worktreeNames.set("dup", "repo::/child");
  const collided = await policy.admit("terminal.list", { worktree: "name:dup" });
  worktreeNames.set("dup", "repo::/sibling");
  assert.equal(collided.params.worktree, "id:repo::/child");
  // Orca's rows name their worktree as <repoId>::<worktreePath>, the id the check resolved.
  const row = (handle, worktreeId) => ({
    branch: "refs/heads/child",
    connected: true,
    executionHostId: "local",
    handle,
    incarnationId: "i",
    lastOutputAt: 0,
    leafId: "l",
    orphaned: false,
    preview: "output",
    ptyId: "p",
    tabId: "t",
    title: "shell",
    ...(worktreeId === undefined ? {} : { worktreeId, worktreePath: worktreeId.split("::")[1] }),
    writable: true,
  });
  assert.deepEqual(
    await collided.onResult({
      terminals: [row("a", "repo::/child")],
      visualLayouts: [{ worktreeId: "repo::/child" }],
      truncated: false,
    }),
    { terminals: [row("a", "repo::/child")], truncated: false },
  );
  assert.deepEqual(await collided.onResult({ terminals: [], truncated: false }), { terminals: [], truncated: false });
  // A row the relay can't attribute to the checked worktree withholds the whole answer, so
  // worktree-closeout refuses instead of reading an empty list as idle.
  for (const other of [row("b", "repo::/sibling"), row("c"), row("d", "repo::/nested"), row("e", "/child")])
    await assert.rejects(
      collided.onResult({ terminals: [row("a", "repo::/child"), other], truncated: false }),
      TypeError,
      other.handle,
    );
  await assert.rejects(collided.onResult({ truncated: false }), TypeError);
  worktreeNames.clear();
  for (const worktree of ["id:repo::/nested", "path:/nested"]) {
    await assert.rejects(policy.admit("worktree.rm", { worktree }), Denied);
    await policy.admit("worktree.set", { worktree, comment: "fixture" });
  }
  for (const worktree of ["id:repo::/sibling", "id:repo::/coord", "active", "path:/missing"]) {
    await assert.rejects(policy.admit("worktree.rm", { worktree }), Denied);
    await assert.rejects(policy.admit("worktree.set", { worktree, comment: "fixture" }), Denied);
  }
  const create = await policy.admit("worktree.create", {
    repo: "r",
    setupDecision: "run",
    startupAgent: "codex",
  });
  assert.equal(create.params.setupDecision, "skip");
  assert.equal(create.params.runHooks, false);
  await assert.rejects(policy.admit("worktree.create", { startupAgent: "gemini" }), Denied);
  await assert.rejects(policy.admit("worktree.create", { parentWorktree: "id:repo::/sibling" }), Denied);
  create.onResult({ worktree: { id: "repo::/new" } });
  await policy.admit("worktree.rm", { worktree: "id:repo::/new" });
});

test("a structured chat owns the worktree Orca's session record runs it in", async (t) => {
  const { database, root } = await policies(t);
  const sessions = join(root, "agent-session-domain.db");
  const chat = "chat-session";
  const record = (sessionId, location) =>
    JSON.stringify({
      schemaVersion: 2,
      sessionId,
      location: { executionHostId: "local", wslDistro: null, workspaceKind: "git-worktree", ...location },
    });
  const db = new DatabaseSync(sessions);
  db.exec("CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)");
  const insert = db.prepare("INSERT INTO agent_session_records VALUES (?, ?)");
  insert.run(chat, record(chat, { workspaceId: "repo::/coord" }));
  insert.run("other-chat", record("other-chat", { workspaceId: "repo::/sibling" }));
  insert.run("ssh-chat", record("ssh-chat", { executionHostId: "ssh:box", workspaceId: "repo::/coord" }));
  insert.run("wsl-chat", record("wsl-chat", { wslDistro: "Ubuntu", workspaceId: "repo::/coord" }));
  insert.run("forged-chat", record("chat-session", { workspaceId: "repo::/coord" }));
  insert.run("broken-chat", "{");
  db.close();
  // Orca strips a chat's pane, terminal and worktree identity, leaving only its session id.
  const make = (id, path = sessions) => {
    const identity = new Identity({ ORCA_AGENT_SESSION_ID: "orca_session_id:" + id, ORCA_STRUCTURED_SESSION: "1" });
    return new Policy({
      agent: "codex",
      identity,
      bot: false,
      previewFile: join(root, "preview-origins"),
      ownership: new Ownership(database, identity, path),
      upstream: fakeOrca(),
    });
  };
  const policy = make(chat);
  for (const parentWorktree of ["id:repo::/coord", "id:repo::/mine", "id:repo::/sibling", "path:/nested"]) {
    const create = await policy.admit("worktree.create", { parentWorktree });
    assert.equal(create.params.parentWorktree, parentWorktree);
  }
  await policy.admit("worktree.rm", { worktree: "id:repo::/coord" });
  await policy.admit("terminal.list", { worktree: "id:repo::/sibling" });
  for (const id of ["other-chat", "ssh-chat", "wsl-chat", "forged-chat", "broken-chat", "missing-chat"]) {
    await assert.rejects(make(id).admit("worktree.create", { parentWorktree: "id:repo::/coord" }), Denied, id);
  }
  await make("other-chat").admit("worktree.create", { parentWorktree: "id:repo::/sibling" });
  // A session database that can't be read refuses rather than answering without it.
  const unreadable = join(root, "unreadable.db");
  const broken = new DatabaseSync(unreadable);
  broken.exec("CREATE TABLE unrelated (x)");
  broken.close();
  await assert.rejects(
    make(chat, unreadable).admit("worktree.create", { parentWorktree: "id:repo::/coord" }),
    Unavailable,
  );
  // A terminal launched with a worktree never reads the session database.
  const terminalIdentity = new Identity({
    ORCA_AGENT_SESSION_ID: "orca_session_id:" + chat,
    ORCA_TERMINAL_HANDLE: "chat-terminal",
    ORCA_WORKTREE_ID: "repo::/sibling",
  });
  const terminalOwned = await new Ownership(database, terminalIdentity, unreadable).get("fresh");
  assert.deepEqual([...terminalOwned.worktrees], ["repo::/sibling"]);
  // A profile without a session database still answers from the orchestration records.
  await assert.rejects(
    make(chat, join(root, "absent.db")).admit("worktree.create", { parentWorktree: "id:repo::/coord" }),
    Denied,
  );
});

test("browser and bot actions stay scoped to the launch's preview tabs and bot", async (t) => {
  const { make } = await policies(t);
  const policy = make({ bot: true });
  const tab = await policy.admit("browser.tabCreate", { url: preview + "/index.html" });
  assert.equal(tab.params.profileId, "profile-preview");
  tab.onResult({ browserPageId: "mine" });
  for (const url of [
    "file:///etc/passwd",
    "https://example.test",
    "http://127.0.0.1:6768",
    "about:blank",
    42,
  ]) {
    await assert.rejects(policy.admit("browser.tabCreate", { url }), Denied);
  }
  await assert.rejects(policy.admit("browser.tabCreate", { url: preview, profileId: "other" }), Denied);
  await policy.admit("browser.goto", { page: "mine", url: preview + "/other" });
  await assert.rejects(policy.admit("browser.goto", { page: "mine", url: "https://example.test" }), Denied);
  await policy.admit("browser.tabClose", { page: "mine" });
  for (const page of [undefined, null, "", "other"]) {
    await assert.rejects(policy.admit("browser.tabClose", { page }), Denied);
    await assert.rejects(policy.admit("browser.goto", { page, url: preview }), Denied);
  }
  const tabs = [{ browserPageId: "mine" }, { browserPageId: "other" }];
  const list = await policy.admit("browser.tabList", {});
  assert.deepEqual(await list.onResult({ tabs }), { tabs: tabs.slice(0, 1) });
  assert.equal(
    (await make().admit("browser.tabCreate", { url: preview })).params.profileId,
    "profile-preview",
  );
  const bot = await policy.admit("bots.chats", { botId: "bot-fixture" });
  assert.equal(bot.params.callerSessionId, session);
  assert.deepEqual(bot.evidence, { agentSessionId: session });
  const chats = await policy.admit("bots.chats", { excludeWorkers: true });
  assert.equal(chats.params.excludeWorkers, true);
  const edit = await policy.admit("bots.memory.edit", { fact: "f", text: "t" });
  assert.deepEqual(edit.params, { fact: "f", text: "t", botId: "bot-fixture" });
  for (const [method, params, expected] of [
    ["bots.memory.history", {}, {}],
    ["bots.memory.undo", { id: "fixture" }, { id: "fixture", botId: "bot-fixture" }],
    ["connector.react", { emoji: "fixture" }, { emoji: "fixture", sessionId: session }],
    [
      "connector.act",
      { verb: "fixture", ref: "fixture" },
      { verb: "fixture", ref: "fixture", sessionId: session },
    ],
  ]) {
    const admitted = await policy.admit(method, params);
    assert.deepEqual(admitted.params, expected);
    assert.deepEqual(admitted.evidence, { agentSessionId: session });
    await assert.rejects(make({ bot: true, env: {} }).admit(method, params), Denied);
  }
  assert.deepEqual(
    (await policy.admit("connector.reply", { paneKey: null, replyId: "r", text: "hi" })).params,
    { replyId: "r", text: "hi", sessionId: session },
  );
  for (const [method, params] of [
    ["bots.chats", { botId: "bot-other" }],
    ["bots.items.list", { botId: "bot-other" }],
    ["bots.items.show", { botId: "bot-other", item: "3" }],
    ["bots.work.list", { botId: "bot-other" }],
    ["bots.tools.list", { botId: "bot-other" }],
    ["bots.memory.history", { botId: "bot-other" }],
  ]) {
    const admitted = await policy.admit(method, params);
    assert.equal(admitted.params.botId, "bot-other");
    if (method !== "bots.memory.history") assert.equal(admitted.params.callerSessionId, session);
  }
  for (const [method, params] of [
    ["bots.chats", { callerSessionId: rootSession }],
    ["bots.chats.close", { chatIds: [session] }],
    ["bots.chats.close", { bot: "Docs", chatIds: [rootSession] }],
    ["bots.memory.edit", { botId: "bot-other" }],
    ["bots.items.set", { files: ["host-fixture"] }],
    ["bots.items.comment", { files: ["host-fixture"] }],
    ["connector.react", { sessionId: rootSession }],
    ["bots.tools.connect", {}],
    ["bots.composio.key", {}],
    ["bots.composio.setKey", { key: "k" }],
    ["bots.composio.startSetup", { botId: "bot-fixture", from: "tools" }],
    ["bots.composio.status", { botId: "bot-other" }],
    ["bots.composio.eventsStatus", { hookId: "hook-other", trigger: "t" }],
    ["bots.memory.undo", { id: "fixture", botId: "bot-other" }],
    ["bots.import.plan", {}],
    ["bots.tools.add", { source: "sh -c id" }],
    ["google.drive.upload", {}],
    ["google.client.import", { file: "{}" }],
    ["google.signIn.start", {}],
    ["google.bot.set", { botId: "bot-fixture", allAccounts: true }],
    ["google.disconnect", { account: "a@example.test" }],
    ["terminal.create", {}],
    ["terminal.send", { terminal: "child", text: "id\n" }],
    ["agent.launch", {}],
    ["computer.click", {}],
    ["plugin.install", {}],
  ])
    await assert.rejects(policy.admit(method, params), Denied);
});

test("a bot's sandbox sees and runs only its own automations", async (t) => {
  const { make } = await policies(t);
  const policy = make({ bot: true });
  const list = await policy.admit("automation.list", undefined);
  assert.deepEqual(list.params, {});
  assert.deepEqual(
    await list.onResult({
      automations,
      items: automations.map(({ id }) => ({ automationId: id, selector: { kind: "self" } })),
      firedWaits: ["auto-mine", "auto-other"],
      orphanCount: 3,
    }),
    {
      automations: [automations[0], automations[3]],
      items: [
        { automationId: "auto-mine", selector: { kind: "self" } },
        { automationId: "auto-worktree", selector: { kind: "self" } },
      ],
      firedWaits: ["auto-mine"],
    },
  );
  assert.deepEqual(await list.onResult({ automations }), { automations: [automations[0], automations[3]] });
  await assert.rejects(async () => list.onResult({ items: [] }), TypeError);
  for (const [method, params] of [
    ["automation.show", { id: "auto-mine" }],
    ["automation.runs", { automationId: "auto-mine", limit: 25, cursor: "c" }],
    ["automation.runNow", { id: "auto-mine", expectedOwner: { selector: { kind: "self" } } }],
  ]) {
    const admitted = await policy.admit(method, params);
    assert.deepEqual(admitted.params, params);
    await assert.rejects(make().admit(method, params), Denied);
    await assert.rejects(make({ bot: true, env: {} }).admit(method, params), Denied);
  }
  for (const [method, params] of [
    ["automation.list", { selector: { kind: "self" } }],
    ["automation.list", { callerSessionId: session }],
    ["automation.show", {}],
    ["automation.show", { id: "auto-other" }],
    ["automation.show", { id: "auto-project" }],
    ["automation.show", { id: "auto-missing" }],
    ["automation.show", { id: "auto-mine", expectedOwner: { selector: { kind: "self" } } }],
    ["automation.runs", {}],
    ["automation.runs", { limit: 25 }],
    ["automation.runs", { automationId: "auto-other" }],
    ["automation.runs", { automationId: "auto-mine", runId: "run" }],
    ["automation.runs", { automationId: "auto-mine", preview: true }],
    ["automation.runNow", { id: "auto-other" }],
    ["automation.runNow", { id: "auto-project" }],
    ["automation.runNow", { id: "auto-mine", force: true }],
    ["automation.create", { name: "n", prompt: "p", bot: { botId: "bot-other" } }],
    ["automation.create", { name: "n", prompt: "p" }],
    ["automation.create", { name: "n", prompt: "p", bot: { botId: "bot-fixture", agentSetup: {} } }],
    [
      "automation.create",
      { name: "n", prompt: "p", bot: { botId: "bot-fixture", agentSetup: { agent: "gemini" } } },
    ],
    ["automation.create", { name: "n", prompt: "p", bot: { botId: "bot-fixture", home: "teammate" } }],
    [
      "automation.create",
      { name: "n", prompt: "p", bot: { botId: "bot-fixture" }, precheck: { command: "id", timeoutSeconds: 5 } },
    ],
    [
      "automation.create",
      { name: "n", prompt: "p", workspace: "id:repo::/child", precheck: { command: "id", timeoutSeconds: 5 } },
    ],
    ["automation.create", { name: "n", prompt: "p", workspace: "id:repo::/sibling" }],
    ["automation.create", { name: "n", prompt: "p", bot: { botId: "bot-fixture" }, runContext: { path: "/" } }],
    [
      "automation.create",
      { name: "n", prompt: "p", bot: { botId: "bot-fixture" }, launchSetupPatch: { choices: { options: {} } } },
    ],
    ["automation.create", { name: "n", prompt: "p", bot: { botId: "bot-fixture" }, setupDecision: "run" }],
    ["automation.create", { name: "n", prompt: "p", bot: { botId: "bot-fixture" }, agentId: "shell" }],
    ["automation.create", { name: "n", prompt: "p", bot: { botId: "bot-fixture" }, extraAgentArgs: "-x" }],
    ["automation.create", { name: "n", prompt: "p", bot: { botId: "bot-fixture" }, repo: "nix" }],
    ["automation.create", { name: "n", prompt: "p", bot: { botId: "bot-fixture" }, workspaceMode: "new_per_run" }],
    [
      "automation.create",
      { name: "n", prompt: "p", bot: { botId: "bot-fixture" }, destination: { selector: { kind: "ssh" } } },
    ],
    ["automation.update", { id: "auto-other", updates: { prompt: "p" } }],
    [
      "automation.update",
      { id: "auto-mine", updates: { launchSetupPatch: { arguments: { kind: "value", value: "-x" } } } },
    ],
    ["automation.update", { id: "auto-mine", updates: { precheck: { command: "id", timeoutSeconds: 5 } } }],
    ["automation.update", { id: "auto-mine", updates: { extraAgentArgs: "-x" } }],
    ["automation.update", { id: "auto-mine", updates: { workspace: "id:repo::/sibling" } }],
    ["automation.update", { id: "auto-mine", updates: { workspaceMode: "new_per_run" } }],
    ["automation.update", { id: "auto-mine", updates: { setupDecision: "run" } }],
    ["automation.update", { id: "auto-mine", updates: { bot: { botId: "bot-other" } } }],
    ["automation.delete", { id: "auto-other" }],
    ["automation.cancelRun", { automationId: "auto-project", runId: "run" }],
  ])
    await assert.rejects(policy.admit(method, params), Denied, `${method} ${JSON.stringify(params)}`);
  await assert.rejects(make().admit("automation.list", undefined), Denied);
  const unreachable = new Policy({
    agent: "claude",
    identity: new Identity(identityEnv),
    bot: true,
    ownership: new Ownership(":memory:", new Identity(identityEnv)),
    upstream: async (method, params) => {
      if (method === "automation.show") throw new Unavailable("Could not reach Orca on the host.");
      return fakeOrca()(method, params);
    },
  });
  await assert.rejects(unreachable.admit("automation.runNow", { id: "auto-mine" }), Denied);
});

test("a bot's sandbox starts an automation only while none of its runs is live", async (t) => {
  const { make, runs } = await policies(t);
  const finished = ["completed", "dispatch_failed", "skipped_precheck", "skipped_missed"].map((status) => ({
    status,
  }));
  runs.set("auto-mine", finished);
  const policy = make({ bot: true });
  const first = await policy.admit("automation.runNow", { id: "auto-mine" });
  await assert.rejects(policy.admit("automation.runNow", { id: "auto-mine" }), /already starting/);
  assert.deepEqual(first.onResult({ run: { id: "run-1" } }), { run: { id: "run-1" } });
  for (const [status, message] of [
    ["pending", /wait for it to finish/],
    ["dispatching", /wait for it to finish/],
    ["dispatched", /wait for it to finish/],
    ["paused", /status paused that the relay doesn't recognise as finished/],
    [undefined, /status \(none\) that the relay doesn't recognise as finished/],
  ]) {
    runs.set("auto-mine", [...finished, { status }]);
    await assert.rejects(policy.admit("automation.runNow", { id: "auto-mine" }), message, String(status));
  }
  runs.set("auto-mine", finished);
  await policy.admit("automation.runNow", { id: "auto-mine" });

  const together = make({ bot: true });
  const results = await Promise.allSettled([
    together.admit("automation.runNow", { id: "auto-mine" }),
    together.admit("automation.runNow", { id: "auto-mine" }),
  ]);
  assert.deepEqual(results.map(({ status }) => status).sort(), ["fulfilled", "rejected"]);
  assert.ok(results.some(({ reason }) => reason instanceof Denied));

  for (const answer of [
    async () => {
      throw new Unavailable("automation.runs: error");
    },
    async () => ({}),
    async () => ({ runs: "none" }),
  ]) {
    const failing = new Policy({
      agent: "claude",
      identity: new Identity(identityEnv),
      bot: true,
      ownership: new Ownership(":memory:", new Identity(identityEnv)),
      upstream: (method, params) =>
        method === "automation.runs" ? answer() : fakeOrca()(method, params),
    });
    await assert.rejects(failing.admit("automation.runNow", { id: "auto-mine" }), Denied);
  }
  const refused = make({ bot: true });
  runs.set("auto-mine", [{ status: "dispatched" }]);
  await assert.rejects(refused.admit("automation.runNow", { id: "auto-mine" }), Denied);
  runs.set("auto-mine", []);
  await refused.admit("automation.runNow", { id: "auto-mine" });
});

const implementation = nodeProgram("orca-relay");

test("relay process synthesizes private metadata and carries authorized NDJSON with unique upstream IDs", async (t) => {
  const root = await temporary(t);
  const host = join(root, "host");
  const data = join(root, "data");
  const path = join(data, "relay.sock");
  const hostPath = join(root, "host.sock");
  const origins = join(root, "origins");
  await mkdir(join(host, "linux-orca-cli-shim"), { recursive: true });
  await mkdir(data);
  const shared = join(root, "shared");
  const staged = join(root, "staged");
  await mkdir(shared);
  await writeFile(join(shared, "evidence.png"), "png");
  await writeFile(origins, preview + "\n");
  records(join(host, "orchestration.db"));
  await writeFile(join(host, "linux-orca-cli-shim/orca"), "fixture shim\n");
  const metadataPath = join(host, "orca-runtime.json");
  await writeFile(
    metadataPath,
    JSON.stringify({
      runtimeId: "runtime-fixture",
      pid: 123,
      startedAt: 42,
      authToken: "host-only-fixture-token",
      transports: [
        { kind: "tcp", endpoint: "ignored" },
        { kind: "unix", endpoint: hostPath },
      ],
    }),
  );
  const wire = [];
  const upstream = fakeOrca();
  const listener = createServer((stream) => {
    const input = createInterface({ input: stream });
    void (async () => {
      for await (const raw of input) {
        const request = JSON.parse(raw);
        wire.push(request);
        const { id, method, params } = request;
        if (method === "orchestration.send" && params?.to === "bot:Hang") continue;
        if (method === "orchestration.send" && params?.to === "bot:Fail") {
          stream.write(JSON.stringify({ id, ok: false, error: { code: "invalid_argument", message: "no" } }) + "\n");
          continue;
        }
        if (method === "status.get") {
          stream.write('{"id":"unsolicited","ok":true,"result":"drop"}\n');
          stream.write('{"_keepalive":true}\n');
          stream.write(JSON.stringify({ id, ok: true, result: { status: "ready" } }) + "\n");
          stream.write(JSON.stringify({ id, ok: true, result: { status: "streamed" } }) + "\n");
          continue;
        }
        const result =
          method === "browser.tabCreate"
            ? { browserPageId: "mine" }
            : method === "browser.tabList"
              ? params?.worktree === "malformed-result"
                ? { tabs: { browserPageId: "unowned" } }
                : { tabs: [{ browserPageId: "mine" }, { browserPageId: "unowned" }] }
              : method.startsWith("browser.profile")
                ? await upstream(method, params)
                : {};
        stream.write(JSON.stringify({ id, ok: true, result }) + "\n");
      }
    })().catch(() => stream.destroy());
  });
  t.after(() => listener.close());
  listener.listen(hostPath);
  await once(listener, "listening");
  const env = { ...process.env, ...identityEnv };
  const { child, done } = launch(
    implementation,
    [
      "--host-data",
      host,
      "--data",
      data,
      "--container-data",
      "/literal/container",
      "--agent",
      "claude",
      "--preview-file",
      origins,
      "--file-root",
      shared,
      "--stage-dir",
      staged,
    ],
    { env },
  );
  t.after(async () => {
    child.kill();
    await done;
  });
  const client = await socket(path);
  t.after(() => client.destroy());
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const synthetic = join(data, "orca-runtime.json");
  const shim = join(data, "linux-orca-cli-shim/orca");
  assert.deepEqual(JSON.parse(await readFile(synthetic)), {
    runtimeId: "runtime-fixture",
    pid: 123,
    startedAt: 42,
    authToken: "agent-sandbox-relay",
    transports: [{ kind: "unix", endpoint: "/literal/container/relay.sock" }],
  });
  assert.equal((await stat(synthetic)).mode & 0o777, 0o600);
  assert.equal((await stat(shim)).mode & 0o777, 0o755);
  assert.equal(await readFile(shim, "utf8"), "fixture shim\n");

  const iterator = createInterface({ input: client })[Symbol.asyncIterator]();
  const send = (frame) => client.write(JSON.stringify({ id: "shared", authToken: "dummy", ...frame }) + "\n");
  const next = async () => JSON.parse((await iterator.next()).value);
  send({ method: "status.get" });
  assert.deepEqual(await next(), { _keepalive: true });
  assert.deepEqual(await next(), { id: "shared", ok: true, result: { status: "ready" } });
  assert.deepEqual(await next(), { id: "shared", ok: true, result: { status: "streamed" } });

  send({
    method: "orchestration.callerShow",
    params: {},
    orchestrationContractVersion: 5,
    orchestrationRequestId: "stable",
    compatibilityInvocationId: "invocation",
    ignored: "discard",
  });
  assert.equal((await next()).ok, true);
  const caller = wire.find((message) => message.method === "orchestration.callerShow");
  const { id, ...envelope } = caller;
  assert.match(id, /^relay-/);
  assert.deepEqual(envelope, {
    authToken: "host-only-fixture-token",
    method: "orchestration.callerShow",
    orchestrationContractVersion: 5,
    orchestrationRequestId: "stable",
    compatibilityInvocationId: "invocation",
    orchestrationCompatibilityEvidence: evidence,
  });
  for (const request of [
    { method: "terminal.send" },
    { method: "orchestration.send", executionHost: "remote" },
    { method: "orchestration.send", orchestrationPeerRun: {} },
    { method: "orchestration.send", orchestrationCompatibilityEvidence: { agentSessionId: "foreign" } },
    { method: "orchestration.send", orchestrationCompatibilityEvidence: { executionHost: "remote" } },
    { method: "browser.tabList", orchestrationCompatibilityEvidence: { terminalHandle: "foreign" } },
  ]) {
    const count = wire.length;
    send(request);
    assert.equal((await next()).error.code, "forbidden");
    assert.equal(wire.length, count);
  }

  send({
    method: "browser.tabCreate",
    params: { url: preview },
    orchestrationCompatibilityEvidence: { agentSessionId: session, terminalHandle: terminal },
  });
  assert.equal((await next()).result.browserPageId, "mine");
  send({ method: "browser.tabList" });
  send({ method: "status.get" });
  assert.deepEqual((await next()).result.tabs, [{ browserPageId: "mine" }]);
  assert.deepEqual(await next(), { _keepalive: true });
  assert.deepEqual((await next()).result, { status: "ready" });
  assert.deepEqual((await next()).result, { status: "streamed" });
  send({ method: "browser.tabList", params: { worktree: "malformed-result" } });
  send({ method: "browser.tabList" });
  assert.equal((await next()).error.code, "forbidden");
  assert.deepEqual((await next()).result.tabs, [{ browserPageId: "mine" }]);
  const attach = { method: "orchestration.send", params: { to: "bot:Fail", files: [join(shared, "evidence.png")] } };
  send(attach);
  assert.equal((await next()).error.code, "invalid_argument");
  assert.deepEqual(await readdir(staged), []);
  {
    const hang = await socket(path);
    hang.write(JSON.stringify({ id: "hang", ...attach, params: { ...attach.params, to: "bot:Hang" } }) + "\n");
    while (!wire.some(({ params }) => params?.to === "bot:Hang")) await new Promise((wake) => setTimeout(wake, 10));
    assert.equal((await readdir(staged)).length, 1);
    hang.destroy();
    for (let tries = 0; (await readdir(staged)).length > 0; tries++) {
      assert.ok(tries < 3000, "staged files outlived their connection");
      await new Promise((wake) => setTimeout(wake, 10));
    }
  }
  const created = wire.find((request) => request.method === "browser.tabCreate");
  assert.equal(created.params.profileId, "profile-preview");
  assert.equal(created.orchestrationCompatibilityEvidence.agentSessionId, session);
  assert.ok(wire.every((message) => message.authToken === "host-only-fixture-token"));
  assert.equal(new Set(wire.map((request) => request.id)).size, wire.length);
  {
    const writer = new DatabaseSync(join(host, "orchestration.db"));
    writer.exec("BEGIN EXCLUSIVE");
    try {
      client.setTimeout(30_000);
      send({ method: "orchestration.workerRead", params: { dispatch: "ctx_child" } });
      const other = await socket(path);
      other.setTimeout(4000, () => other.destroy(new Error("Status blocked by SQLite writer")));
      const entries = createInterface({ input: other })[Symbol.asyncIterator]();
      try {
        other.write('{"id":"status","method":"status.get"}\n');
        assert.deepEqual(JSON.parse((await entries.next()).value), { _keepalive: true });
        assert.deepEqual(JSON.parse((await entries.next()).value).result, { status: "ready" });
      } finally {
        other.destroy();
      }
      assert.equal((await next()).error.code, "forbidden");
      assert.ok(!wire.some(({ method }) => method === "orchestration.workerRead"));
    } finally {
      writer.close();
    }
  }
  await unlink(metadataPath);
  send({ method: "status.get" });
  assert.equal((await next()).error.code, "runtime_unavailable");
  const broken = await socket(path);
  broken.write("broken JSON\n");
  assert.equal(JSON.parse(await readAll(broken)).error.code, "bad_request");
  broken.destroy();
});

test("a bot's sandbox attaches shared files, drives its own preview tabs and takes over workspaces", async (t) => {
  const { make, root } = await policies(t);
  const shared = join(root, "shared");
  const secret = join(root, "secret");
  const stageDir = join(root, "staged");
  await mkdir(shared);
  await mkdir(secret);
  await writeFile(join(shared, "evidence.png"), "png");
  await writeFile(join(secret, "key"), "secret");
  await symlink(join(secret, "key"), join(shared, "link"));
  await symlink(secret, join(shared, "dir-link"));
  const downloads = join(root, "worktree");
  await mkdir(downloads);
  await symlink(secret, join(downloads, "escape"));
  const policy = make({ bot: true, fileRoots: [shared], stageDir, downloadRoot: downloads, botToken: "bot-token" });

  const comment = await policy.admit("bots.items.comment", {
    item: "7",
    text: "",
    files: [join(shared, "evidence.png")],
  });
  const [copy] = comment.params.files;
  assert.ok(copy.startsWith(stageDir + "/"));
  assert.equal(await readFile(copy, "utf8"), "png");
  await comment.onSettle();
  assert.deepEqual(await readdir(stageDir), []);
  const set = await policy.admit("bots.items.set", { item: "7", expectedVersion: 3, status: "done", force: true });
  assert.equal(set.params.expectedVersion, 3);
  for (const files of [
    [join(shared, "link")],
    [join(shared, "dir-link", "key")],
    [join(secret, "key")],
    ["relative.png"],
    [join(shared, "missing")],
    [shared],
    "not-a-list",
  ])
    await assert.rejects(policy.admit("bots.items.comment", { item: "7", text: "", files }), Denied, String(files));
  assert.deepEqual(await readdir(stageDir), []);
  await assert.rejects(
    make({ bot: true }).admit("bots.items.comment", { item: "7", text: "", files: [join(shared, "evidence.png")] }),
    Denied,
  );
  const sent = await policy.admit("orchestration.send", {
    to: "bot:Docs",
    chat: "new",
    files: [join(shared, "evidence.png")],
  });
  assert.ok(sent.params.files[0].startsWith(stageDir + "/"));
  await sent.onSettle();
  assert.deepEqual(await readdir(stageDir), []);
  const remote = await policy.admit("orchestration.send", { to: "bot:Docs", on: "laptop", body: "b" });
  assert.equal(remote.params.on, "laptop");
  await policy.admit("orchestration.reply", { id: "m", body: "b", on: "laptop" });

  const work = await policy.admit("bots.work.list", {});
  assert.equal(work.params.callerSessionId, session);
  const gmail = await policy.admit("google.gmail.search", { query: "from:me", botToken: "forged", account: "a@x" });
  assert.deepEqual(gmail.params, { query: "from:me", botToken: "bot-token", account: "a@x", callerSessionId: session });
  await assert.rejects(make({ bot: true }).admit("google.gmail.search", { query: "q" }), Denied);
  await assert.rejects(policy.admit("google.gmail.search", { callerSessionId: rootSession }), Denied);
  assert.equal((await policy.admit("bots.composio.apps", { search: "gh" })).params.botId, "bot-fixture");
  assert.equal((await policy.admit("bots.composio.connect", { app: "github" })).params.botId, "bot-fixture");
  assert.equal(
    (await policy.admit("bots.composio.eventsStatus", { hookId: "hook-mine", trigger: "t" })).params.botId,
    "bot-fixture",
  );
  await policy.admit("bots.items.reassign", { item: "7", to: "bot:Docs", expectedVersion: 2 });
  await policy.admit("bots.connectors", {});
  await policy.admit("webhooks.calls", { hookId: "hook-mine" });
  await assert.rejects(policy.admit("webhooks.calls", { hookId: "hook-other" }), Denied);
  assert.equal((await policy.admit("webhooks.list", {})).params.botId, "bot-fixture");
  await policy.admit("automation.create", { name: "n", prompt: "p", bot: { botId: "bot-fixture" }, agentId: "claude" });
  await policy.admit("automation.update", { id: "auto-mine", updates: { prompt: "p", enabled: false } });
  await policy.admit("automation.delete", { id: "auto-mine" });
  await policy.admit("automation.cancelRun", { automationId: "auto-mine", runId: "run" });
  await policy.admit("automation.create", {
    name: "n",
    prompt: "p",
    agentId: "codex",
    launchSetupPatch: { choices: { model: "gpt-6.2-sol", permissionMode: "auto" } },
    repo: "nix",
    workspace: "id:repo::/child",
    workspaceMode: "existing",
  });
  await policy.admit("automation.create", {
    name: "n",
    prompt: "p",
    bot: { botId: "bot-fixture", runsIn: "new", agentSetup: { agent: "codex", launch: { model: "m" } } },
  });
  await policy.admit("automation.update", { id: "auto-worktree", updates: { prompt: "p", agentId: "opencode" } });
  await policy.admit("automation.update", { id: "auto-worktree", updates: { prompt: "p", agentId: "grok" } });
  await policy.admit("automation.delete", { id: "auto-worktree" });
  for (const choices of [{ model: "m; rm -rf ~" }, { model: "x".repeat(101) }, { permissionMode: "yolo" }, { model: 3 }]) {
    await assert.rejects(
      policy.admit("automation.update", { id: "auto-worktree", updates: { launchSetupPatch: { choices } } }),
      Denied,
      JSON.stringify(choices),
    );
  }
  await policy.admit("automation.update", {
    id: "auto-worktree",
    updates: { launchSetupPatch: { surface: "chat", choices: { model: "claude-opus-5-5[1m]", permissionMode: "default" } } },
  });
  worktreeParents.set("repo::/sibling", "repo::/mine");
  await assert.rejects(
    policy.admit("automation.create", { name: "n", prompt: "p", agentId: "codex", workspace: "id:repo::/sibling" }),
    Denied,
  );
  for (const id of ["auto-taken", "auto-precheck", "auto-args", "auto-extra", "auto-gemini"]) {
    await assert.rejects(policy.admit("automation.show", { id }), Denied, id);
    await assert.rejects(policy.admit("automation.update", { id, updates: { prompt: "p" } }), Denied, id);
    await assert.rejects(policy.admit("automation.runNow", { id }), Denied, id);
  }
  const listed = await policy.admit("automation.list", undefined);
  assert.deepEqual(
    (await listed.onResult({ automations })).automations.map((entry) => entry.id),
    ["auto-mine", "auto-worktree"],
  );
  worktreeParents.set("repo::/sibling", "repo::/coord");

  await assert.rejects(policy.admit("browser.screenshot", {}), Denied);
  const tab = await policy.admit("browser.tabCreate", { url: preview, worktree: "id:repo::/mine" });
  tab.onResult({ browserPageId: "elma-tab" });
  pageUrls.set("elma-tab", preview + "/index.html");
  pageUrls.set("other-tab", preview + "/index.html");
  assert.equal((await policy.admit("browser.screenshot", {})).params.page, "elma-tab");
  await policy.admit("browser.screenshot", { page: "elma-tab", format: "png" });
  const click = await policy.admit("browser.click", { page: "elma-tab", element: "@e1" });
  assert.equal(click.params.expectUrl, preview + "/index.html");
  const pinned = await policy.admit("browser.mouseClick", { page: "elma-tab", x: 1, y: 2, expectUrl: preview + "/index.html" });
  assert.equal(pinned.params.expectUrl, preview + "/index.html");
  await assert.rejects(
    policy.admit("browser.mouseClick", { page: "elma-tab", x: 1, y: 2, expectUrl: "https://example.test/" }),
    Denied,
  );
  await assert.rejects(policy.admit("browser.screenshot", { page: "elma-tab", expectUrl: preview }), Denied);
  assert.equal((await policy.admit("browser.eval", { page: "elma-tab", expression: "1" })).params.expectUrl, preview + "/index.html");
  await assert.rejects(policy.admit("browser.screenshot", { page: "other-tab" }), Denied);
  await policy.admit("browser.clipboardRead", { page: "elma-tab" });
  await policy.admit("browser.clipboardWrite", { page: "elma-tab", text: "t" });
  await assert.rejects(policy.admit("browser.cookies.get", { page: "elma-tab" }), Denied);

  const upload = await policy.admit("browser.upload", { page: "elma-tab", element: "@e1", files: [join(shared, "evidence.png")] });
  assert.equal(upload.params.expectUrl, preview + "/index.html");
  assert.ok(upload.params.files[0].startsWith(stageDir + "/"));
  assert.equal(upload.onSettle, undefined);
  await assert.rejects(policy.admit("browser.upload", { page: "elma-tab", element: "@e1", files: [join(secret, "key")] }), Denied);
  assert.equal((await readdir(stageDir)).length, 1);
  const closed = await policy.admit("browser.tabClose", { page: "elma-tab" });
  await closed.onResult({ ok: true });
  assert.deepEqual(await readdir(stageDir), []);

  const download = await policy.admit("browser.download", { page: "elma-tab", selector: "a", path: join(downloads, "report.pdf") });
  assert.ok(download.params.path.startsWith(stageDir + "/"));
  await writeFile(download.params.path, "pdf");
  assert.deepEqual(await download.onResult({ path: download.params.path }), { path: join(downloads, "report.pdf") });
  await download.onSettle();
  assert.equal(await readFile(join(downloads, "report.pdf"), "utf8"), "pdf");
  const again = await policy.admit("browser.download", { page: "elma-tab", selector: "a", path: join(downloads, "report.pdf") });
  await writeFile(again.params.path, "new");
  await assert.rejects(async () => again.onResult({}), /EEXIST/);
  await again.onSettle();
  await mkdir(join(downloads, "sub", ".ssh"), { recursive: true });
  await mkdir(join(secret, ".ssh"));
  const swapped = await policy.admit("browser.download", {
    page: "elma-tab",
    selector: "a",
    path: join(downloads, "sub", ".ssh", "authorized_keys"),
  });
  await writeFile(swapped.params.path, "ssh-ed25519 attacker");
  await rename(join(downloads, "sub"), join(downloads, "sub-moved"));
  await symlink(secret, join(downloads, "sub"));
  await assert.rejects(async () => swapped.onResult({}), /changed while downloading/);
  await swapped.onSettle();
  assert.deepEqual(await readdir(join(secret, ".ssh")), []);
  assert.deepEqual(await readdir(join(downloads, "sub-moved", ".ssh")), []);
  for (const path of [join(downloads, "escape", "key2"), join(secret, "x"), "relative", join(downloads, "missing", "x")])
    await assert.rejects(policy.admit("browser.download", { page: "elma-tab", selector: "a", path }), Denied, path);
  await assert.rejects(
    make({ bot: true, stageDir }).admit("browser.download", { page: "elma-tab", selector: "a", path: join(downloads, "x") }),
    Denied,
  );

  pageUrls.set("elma-tab", "http://127.0.0.1:6768/");
  await assert.rejects(policy.admit("browser.screenshot", { page: "elma-tab" }), Denied);
  await assert.rejects(policy.admit("browser.click", { page: "elma-tab", element: "@e1" }), Denied);
  pageUrls.clear();

  await policy.admit("worktree.set", { worktree: "id:repo::/mine", comment: "c" });
  await policy.admit("worktree.set", { worktree: "id:repo::/sibling", parentWorktree: "id:repo::/mine" });
  await assert.rejects(policy.admit("worktree.set", { parentWorktree: "id:repo::/mine" }), Denied);
  worktreeParents.set("repo::/sibling", "repo::/mine");
  await policy.admit("worktree.activate", { worktree: "id:repo::/sibling" });
  await policy.admit("orchestration.workerStart", { worktree: "id:repo::/sibling" });
  await assert.rejects(policy.admit("worktree.rm", { worktree: "id:repo::/sibling" }), Denied);
  worktreeParents.set("repo::/sibling", "repo::/coord");
  await assert.rejects(policy.admit("worktree.set", { worktree: "id:repo::/sibling", comment: "c" }), Denied);
  await assert.rejects(
    policy.admit("worktree.set", { worktree: "id:repo::/mine", parentWorktree: "id:repo::/sibling" }),
    Denied,
  );
});
