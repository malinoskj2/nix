export type Caller = "sender" | "pane" | "session";
export type Target = "page" | "worktree" | "tasks" | "run" | "dispatch" | "task" | "terminal" | "automation";

type Check =
  | "check_worker_start"
  | "check_worktree_create"
  | "local_host"
  | "check_tab_create"
  | "check_goto"
  | "own_tabs"
  | "owned_workers"
  | "owned_tasks"
  | "own_inbox"
  | "own_bot"
  | "only_own_bot"
  | "own_automations"
  | "no_live_run";

interface Options {
  callers?: Readonly<Record<string, Caller>>;
  targets?: Readonly<Record<string, Target>>;
  force?: Readonly<Record<string, unknown>>;
  check?: Check;
  nullParams?: boolean;
  needsIdentity?: boolean;
  botOnly?: boolean;
  evidence?: "orchestration" | "session";
}

export interface Method extends Options {
  keys: ReadonlySet<string>;
}

function spec(keys: string[], options: Options = {}): Method {
  return {
    ...options,
    keys: new Set([
      ...keys,
      ...Object.keys(options.callers ?? {}),
      ...Object.keys(options.targets ?? {}),
      ...Object.keys(options.force ?? {}),
    ]),
  };
}

function owned(keys: string[], options: Options = {}): Method {
  return spec(keys, { ...options, needsIdentity: true });
}

function orchestration(keys: string[], options: Options = {}): Method {
  return owned(keys, { ...options, evidence: "orchestration" });
}

function bot(keys: string[], options: Options = {}): Method {
  return owned(keys, {
    callers: { callerSessionId: "session" },
    ...options,
    evidence: "session",
    botOnly: true,
  });
}

function botAutomation(keys: string[], options: Options = {}): Method {
  return bot(keys, { callers: {}, ...options });
}

const TERMINAL = { terminal: "terminal" } as const;
const DISPATCH = { dispatch: "dispatch" } as const;

export const methods: ReadonlyMap<string, Method> = new Map<string, Method>([
  ["status.get", spec([])],
  ["repo.list", spec(["repos"])],
  ["repo.show", spec(["repo", "repoHostId"])],
  ["repo.searchRefs", spec(["limit", "namespace", "query", "repo"])],
  ["worktree.list", spec(["limit", "repo"])],
  ["worktree.show", spec(["worktree", "matchFolderWorkspaces"])],
  ["worktree.lineageList", spec([], { nullParams: true })],
  ["folderWorkspace.list", spec([], { nullParams: true })],
  ["projectGroup.list", spec([], { nullParams: true })],
  [
    "worktree.resolveCallerParent",
    spec(["comment", "cwdParentAmbiguous", "cwdParentWorktree", "envParentWorkspace"], {
      callers: { callerTerminalHandle: "sender" },
    }),
  ],
  ["skills.discover", spec([])],
  ["bots.list", spec([], { nullParams: true })],
  ["bots.roster", spec(["allComputers", "withoutChats"], { callers: { callerSessionId: "session" } })],
  ["terminal.read", owned(["cursor", "limit", "screen"], { targets: TERMINAL })],
  ["terminal.show", owned([], { targets: TERMINAL })],
  ["terminal.wait", owned(["for", "timeoutMs"], { targets: TERMINAL })],
  ["terminal.resolveIdentity", owned([], { targets: TERMINAL })],
  ["terminal.rename", owned(["title"], { targets: TERMINAL })],
  ["terminal.setPaneTitle", owned(["title"], { targets: TERMINAL })],
  ["terminal.focus", owned(["navigation"], { targets: TERMINAL })],
  ["agentSession.rename", owned(["name", "legacyAlias"], { callers: { sessionId: "session" } })],
  [
    "worktree.set",
    owned(
      [
        "displayName",
        "comment",
        "workspaceStatus",
        "isUnread",
        "isPinned",
        "linkedIssue",
        "linkedPR",
        "acknowledgeAttention",
        "matchFolderWorkspaces",
      ],
      { targets: { worktree: "worktree" } },
    ),
  ],
  ["worktree.activate", owned(["navigation", "notifyClients"], { targets: { worktree: "worktree" } })],
  [
    "worktree.rm",
    owned(
      [
        "deleteBranch",
        "force",
        "allowUnverifiedPtyStop",
        "waitForBackgroundRemoval",
        "approvedNestedWorktrees",
        "allowFailedArchiveHook",
        "hostId",
      ],
      { targets: { worktree: "worktree" }, force: { runHooks: false }, check: "local_host" },
    ),
  ],
  [
    "worktree.create",
    owned(
      [
        "repo",
        "repoHostId",
        "name",
        "nameWasGenerated",
        "baseBranch",
        "compareBaseRef",
        "branchNameOverride",
        "branchIntent",
        "comment",
        "displayName",
        "displayNameKind",
        "workspaceStatus",
        "activate",
        "navigation",
        "parentWorktree",
        "cwdParentWorktree",
        "cwdParentAmbiguous",
        "envParentWorkspace",
        "noParent",
        "matchFolderWorkspaces",
        "startupAgent",
        "startupPrompt",
        "createdWithAgent",
        "launchSource",
        "telemetrySource",
        "clientMutationId",
        "creationId",
        "cliProvenanceRequest",
      ],
      {
        callers: { callerTerminalHandle: "sender", callerAgentSessionId: "session" },
        force: { setupDecision: "skip", runHooks: false },
        check: "check_worktree_create",
      },
    ),
  ],
  ["orchestration.callerShow", orchestration([], { nullParams: true })],
  [
    "orchestration.check",
    orchestration(
      [
        "unread",
        "peek",
        "all",
        "types",
        "format",
        "ack",
        "compatibilityAck",
        "compatibilityQuestionAck",
        "compatibilityCliCommand",
        "wait",
        "timeoutMs",
      ],
      { callers: { terminal: "sender", terminalPaneKey: "pane" }, targets: { run: "run" } },
    ),
  ],
  [
    "orchestration.send",
    orchestration(
      [
        "to",
        "subject",
        "body",
        "type",
        "priority",
        "threadId",
        "payload",
        "waitForLifecycleSettlement",
        "devMode",
      ],
      { callers: { from: "sender", senderPaneKey: "pane" }, targets: { run: "run" } },
    ),
  ],
  [
    "orchestration.ask",
    orchestration(
      [
        "to",
        "question",
        "resume",
        "options",
        "timeoutMs",
        "wait",
        "compatibilityCliCommand",
        "compatibilityWindowsCommand",
      ],
      { callers: { from: "sender" }, targets: { run: "run" } },
    ),
  ],
  [
    "orchestration.reply",
    orchestration(["id", "body"], { callers: { from: "sender" }, targets: { run: "run" } }),
  ],
  [
    "orchestration.inbox",
    orchestration(["limit", "terminal"], { targets: { run: "run" }, check: "own_inbox" }),
  ],
  ["orchestration.runCurrent", orchestration([], { callers: { from: "sender" } })],
  [
    "orchestration.runShow",
    orchestration(["removed", "cursor"], { callers: { from: "sender" }, targets: { id: "run" } }),
  ],
  ["orchestration.runCreate", orchestration(["objective"], { callers: { from: "sender" } })],
  ["orchestration.runUse", orchestration([], { callers: { from: "sender" }, targets: { id: "run" } })],
  [
    "orchestration.taskCreate",
    orchestration(["spec", "taskTitle", "displayName"], {
      callers: { callerTerminalHandle: "sender" },
      targets: { run: "run", parent: "task", deps: "tasks" },
    }),
  ],
  [
    "orchestration.taskList",
    orchestration(["status", "ready", "brief"], {
      callers: { callerTerminalHandle: "sender" },
      targets: { run: "run" },
      check: "owned_tasks",
    }),
  ],
  [
    "orchestration.taskUpdate",
    orchestration(["status", "result"], {
      callers: { callerTerminalHandle: "sender" },
      targets: { id: "task", run: "run" },
    }),
  ],
  [
    "orchestration.dispatchShow",
    orchestration(["preamble", "devMode"], { callers: { from: "sender" }, targets: { task: "task" } }),
  ],
  [
    "orchestration.workerStart",
    orchestration(
      [
        "spec",
        "taskTitle",
        "worktree",
        "name",
        "repo",
        "baseBranch",
        "displayName",
        "comment",
        "agent",
        "model",
        "effort",
        "timeoutMs",
        "origin",
        "devMode",
      ],
      {
        callers: { from: "sender" },
        targets: { task: "task", parent: "task", deps: "tasks", run: "run", retryOf: "dispatch" },
        force: { setup: "skip" },
        check: "check_worker_start",
      },
    ),
  ],
  [
    "orchestration.workerList",
    orchestration(["cursor", "limit", "paginate", "terminalState"], {
      targets: { run: "run" },
      check: "owned_workers",
    }),
  ],
  ["orchestration.workerShow", orchestration([], { targets: DISPATCH })],
  ["orchestration.workerRead", orchestration(["cursor", "limit", "source"], { targets: DISPATCH })],
  ["orchestration.workerTranscript", orchestration([], { targets: DISPATCH })],
  ["orchestration.workerStop", orchestration([], { targets: DISPATCH })],
  ["orchestration.workerRelease", orchestration([], { targets: DISPATCH })],
  ["orchestration.workerRetain", orchestration([], { targets: DISPATCH })],
  ["orchestration.workerAbandon", orchestration([], { targets: DISPATCH })],
  [
    "orchestration.approvalAnswer",
    orchestration(["decision", "prompt", "reason"], { callers: { from: "sender" }, targets: DISPATCH }),
  ],
  ["orchestration.requestShow", orchestration(["request"])],
  [
    "orchestration.gateCreate",
    orchestration(["options", "question"], {
      callers: { from: "sender" },
      targets: { run: "run", task: "task" },
    }),
  ],
  [
    "orchestration.gateResolve",
    orchestration(["id", "resolution"], { callers: { from: "sender" }, targets: { run: "run" } }),
  ],
  [
    "orchestration.gateList",
    orchestration(["status"], { callers: { from: "sender" }, targets: { run: "run", task: "task" } }),
  ],
  [
    "browser.tabCreate",
    spec(["url", "activate", "placement", "worktree", "waitForRegistration"], { check: "check_tab_create" }),
  ],
  ["browser.tabList", spec(["worktree"], { check: "own_tabs" })],
  ["browser.goto", spec(["url", "worktree"], { targets: { page: "page" }, check: "check_goto" })],
  ["browser.tabClose", spec(["worktree"], { targets: { page: "page" } })],
  ["bots.chats", bot(["all", "botId"], { check: "own_bot" })],
  [
    "bots.items.list",
    bot(["all", "botId", "chat", "cursor", "here", "limit", "link", "statuses"], { check: "own_bot" }),
  ],
  ["bots.items.show", bot(["after", "botId", "item", "limit"], { check: "own_bot" })],
  [
    "bots.items.add",
    bot(["bot", "chat", "description", "doneMeans", "forBot", "links", "status", "title", "retryRequest"], {
      check: "own_bot",
    }),
  ],
  [
    "bots.items.set",
    bot([
      "ask",
      "comment",
      "description",
      "doneMeans",
      "item",
      "note",
      "reason",
      "status",
      "title",
      "retryRequest",
    ]),
  ],
  ["bots.items.comment", bot(["item", "text", "retryRequest"])],
  ["bots.items.done", bot(["item", "note", "retryRequest"])],
  ["bots.items.cancel", bot(["item", "reason", "retryRequest"])],
  ["bots.items.link", bot(["item", "refs", "retryRequest"])],
  ["bots.memory.edit", bot(["fact", "text", "botId"], { check: "only_own_bot" })],
  ["bots.memory.forget", bot(["fact", "botId"], { check: "only_own_bot" })],
  ["bots.memory.history", bot(["botId"], { check: "only_own_bot" })],
  ["bots.memory.undo", bot(["id", "botId"], { check: "only_own_bot" })],
  [
    "connector.reply",
    bot(["replyId", "text", "review"], { callers: { paneKey: "pane", sessionId: "session" } }),
  ],
  ["automation.list", botAutomation([], { check: "own_automations" })],
  ["automation.show", botAutomation([], { targets: { id: "automation" } })],
  ["automation.runs", botAutomation(["limit", "cursor"], { targets: { automationId: "automation" } })],
  [
    "automation.runNow",
    botAutomation(["expectedOwner"], { targets: { id: "automation" }, check: "no_live_run" }),
  ],
  ["connector.react", bot(["emoji"], { callers: { sessionId: "session" } })],
  ["connector.act", bot(["args", "ref", "verb"], { callers: { sessionId: "session" } })],
]);

export const sessionlessBotMethods: ReadonlySet<string> = new Set([
  "automation.list",
  "automation.show",
  "automation.runs",
  "automation.runNow",
  "bots.memory.edit",
  "bots.memory.history",
  "bots.memory.undo",
  "connector.reply",
  "connector.react",
  "connector.act",
]);
