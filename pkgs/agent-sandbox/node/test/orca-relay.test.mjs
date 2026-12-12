import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, readFile, readdir, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Denied, Identity, Ownership, Unavailable } from "../dist/relay-ownership.js";
import { Policy } from "../dist/relay-policy.js";
import { launch, nodeProgram, readAll, socket, temporary } from "./fixtures.mjs";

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
];

const pageUrls = new Map();

function fakeOrca(runs = new Map()) {
  const profiles = [];
  const parents = new Map([
    ["repo::/mine", "repo::/coord"],
    ["repo::/child", "repo::/mine"],
    ["repo::/nested", "repo::/child"],
    ["repo::/sibling", "repo::/coord"],
    ["repo::/coord", null],
  ]);
  return async (method, params) => {
    switch (method) {
      case "worktree.show": {
        const selector = params.worktree.replace(/^id:/, "").replace(/^path:/, "repo::");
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
    make({ bot = false, env = identityEnv, fileRoots, stageDir } = {}) {
      const identity = new Identity(env);
      return new Policy({
        agent: "claude",
        identity,
        bot,
        previewFile,
        ...(fileRoots === undefined ? {} : { fileRoots }),
        ...(stageDir === undefined ? {} : { stageDir }),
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
    "terminal.list",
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
    ["orchestration.send", { on: "paired" }],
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
  for (const worktree of ["id:repo::/mine", "id:repo::/child", "id:repo::/nested", "path:/nested"]) {
    const remove = await policy.admit("worktree.rm", { worktree, runHooks: true });
    assert.equal(remove.params.runHooks, false);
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
  const edit = await policy.admit("bots.memory.edit", { fact: "f", text: "t" });
  assert.deepEqual(edit.params, { fact: "f", text: "t", botId: "bot-fixture" });
  for (const [method, params, expected] of [
    ["bots.memory.history", {}, { botId: "bot-fixture" }],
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
    ["bots.chats", { callerSessionId: rootSession }],
    ["bots.memory.edit", { botId: "bot-other" }],
    ["bots.items.set", { files: ["host-fixture"] }],
    ["bots.items.comment", { files: ["host-fixture"] }],
    ["connector.react", { sessionId: rootSession }],
    ["bots.tools.connect", {}],
    ["bots.composio.key", {}],
    ["bots.import.plan", {}],
    ["google.drive.upload", {}],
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
      automations: automations.slice(0, 1),
      items: [{ automationId: "auto-mine", selector: { kind: "self" } }],
      firedWaits: ["auto-mine"],
    },
  );
  assert.deepEqual(await list.onResult({ automations }), { automations: automations.slice(0, 1) });
  assert.throws(() => list.onResult({ items: [] }), TypeError);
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
    ["automation.create", { name: "n", prompt: "p", bot: { botId: "bot-fixture" }, agentId: "shell" }],
    ["automation.create", { name: "n", prompt: "p", bot: { botId: "bot-fixture" }, extraAgentArgs: "-x" }],
    ["automation.create", { name: "n", prompt: "p", bot: { botId: "bot-fixture" }, repo: "nix" }],
    ["automation.create", { name: "n", prompt: "p", bot: { botId: "bot-fixture" }, workspaceMode: "new_per_run" }],
    [
      "automation.create",
      { name: "n", prompt: "p", bot: { botId: "bot-fixture" }, destination: { selector: { kind: "ssh" } } },
    ],
    ["automation.update", { id: "auto-other", updates: { prompt: "p" } }],
    ["automation.update", { id: "auto-mine", updates: { launchSetupPatch: {} } }],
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
  ]) {
    const count = wire.length;
    send(request);
    assert.equal((await next()).error.code, "forbidden");
    assert.equal(wire.length, count);
  }

  send({ method: "browser.tabCreate", params: { url: preview } });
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
  const created = wire.find((request) => request.method === "browser.tabCreate");
  assert.equal(created.params.profileId, "profile-preview");
  assert.equal(created.orchestrationCompatibilityEvidence.agentSessionId, session);
  assert.ok(wire.every((message) => message.authToken === "host-only-fixture-token"));
  assert.equal(new Set(wire.map((request) => request.id)).size, wire.length);
  {
    const writer = new DatabaseSync(join(host, "orchestration.db"));
    writer.exec("BEGIN EXCLUSIVE");
    try {
      client.setTimeout(7000);
      send({ method: "orchestration.workerRead", params: { dispatch: "ctx_child" } });
      const other = await socket(path);
      other.setTimeout(900, () => other.destroy(new Error("Status blocked by SQLite writer")));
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
  const policy = make({ bot: true, fileRoots: [shared], stageDir });

  const comment = await policy.admit("bots.items.comment", {
    item: "7",
    text: "",
    files: [join(shared, "evidence.png")],
  });
  const [copy] = comment.params.files;
  assert.ok(copy.startsWith(stageDir + "/"));
  assert.equal(await readFile(copy, "utf8"), "png");
  await comment.onResult({ ok: true });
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

  const work = await policy.admit("bots.work.list", {});
  assert.equal(work.params.callerSessionId, session);
  await assert.rejects(policy.admit("bots.work.list", { botId: "bot-other" }), Denied);
  await policy.admit("bots.items.reassign", { item: "7", to: "bot:Docs", expectedVersion: 2 });
  await policy.admit("bots.connectors", {});
  await policy.admit("webhooks.calls", { hookId: "hook-mine" });
  await assert.rejects(policy.admit("webhooks.calls", { hookId: "hook-other" }), Denied);
  assert.equal((await policy.admit("webhooks.list", {})).params.botId, "bot-fixture");
  await policy.admit("automation.create", { name: "n", prompt: "p", bot: { botId: "bot-fixture" }, agentId: "claude" });
  await policy.admit("automation.update", { id: "auto-mine", updates: { prompt: "p", enabled: false } });
  await policy.admit("automation.delete", { id: "auto-mine" });
  await policy.admit("automation.cancelRun", { automationId: "auto-mine", runId: "run" });

  await assert.rejects(policy.admit("browser.screenshot", {}), Denied);
  const tab = await policy.admit("browser.tabCreate", { url: preview, worktree: "id:repo::/mine" });
  tab.onResult({ browserPageId: "elma-tab" });
  pageUrls.set("elma-tab", preview + "/index.html");
  pageUrls.set("other-tab", preview + "/index.html");
  assert.equal((await policy.admit("browser.screenshot", {})).params.page, "elma-tab");
  await policy.admit("browser.screenshot", { page: "elma-tab", format: "png" });
  await policy.admit("browser.click", { page: "elma-tab", element: "@e1" });
  await policy.admit("browser.eval", { page: "elma-tab", expression: "1" });
  await assert.rejects(policy.admit("browser.screenshot", { page: "other-tab" }), Denied);
  await assert.rejects(policy.admit("browser.upload", { page: "elma-tab", element: "@e1", files: ["/x"] }), Denied);
  await assert.rejects(policy.admit("browser.clipboardRead", { page: "elma-tab" }), Denied);
  pageUrls.set("elma-tab", "http://127.0.0.1:6768/");
  await assert.rejects(policy.admit("browser.screenshot", { page: "elma-tab" }), Denied);
  pageUrls.clear();

  await policy.admit("worktree.set", { worktree: "id:repo::/mine", comment: "c" });
  await policy.admit("worktree.set", { worktree: "id:repo::/sibling", parentWorktree: "id:repo::/mine" });
  await assert.rejects(policy.admit("worktree.set", { worktree: "id:repo::/sibling", comment: "c" }), Denied);
  await assert.rejects(
    policy.admit("worktree.set", { worktree: "id:repo::/mine", parentWorktree: "id:repo::/sibling" }),
    Denied,
  );
});
