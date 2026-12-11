import { readFile } from "node:fs/promises";
import { isObject, errorMessage, hasText } from "./json-object.js";
import { methods, sessionlessBotMethods } from "./relay-methods.js";
import type { Caller, Method, Target } from "./relay-methods.js";
import { Denied, Unavailable } from "./relay-ownership.js";
import type { Identity, Ownership, OwnershipBucket } from "./relay-ownership.js";

type Params = Record<string, unknown>;
export type Upstream = (method: string, params: Params | null) => Promise<unknown>;
export type ResultFilter = (result: unknown) => unknown;

interface Admission {
  params: Params;
  onResult?: ResultFilter;
}

interface Forwarded {
  params: Params | null;
  onResult?: ResultFilter;
  evidence?: Record<string, string>;
}

export interface PolicyOptions {
  agent: string;
  identity: Identity;
  bot: boolean;
  previewFile?: string;
  ownership: Ownership;
  upstream: Upstream;
}

const sandboxAgents = new Set(["antigravity", "claude", "codex", "opencode"]);
const previewProfileLabel = "Agent sandbox previews";
const evidenceKeys = new Set(["terminalHandle", "paneKey", "launchToken", "agentSessionId"]);
const lineageDepth = 8;
// isFinalAutomationRunStatus in Orca 1.4.302 (out/shared/automations/history/automation-run.js); recheck on Orca bumps.
const finalRunStatuses = new Set([
  "completed",
  "dispatch_failed",
  "skipped_precheck",
  "skipped_missed",
  "skipped_unavailable",
  "skipped_needs_interactive_auth",
]);
const liveRunStatuses = new Set(["pending", "dispatching", "dispatched"]);
const runStartWindowMs = 60_000;

function optional(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

function property(value: unknown, key: string): unknown {
  return isObject(value) ? value[key] : undefined;
}

function recordId(value: unknown): string | undefined {
  const id = property(value, "id");
  return typeof id === "string" ? id : undefined;
}

function origin(url: string): string | undefined {
  if (!/^https?:\/\//i.test(url)) return undefined;
  return URL.parse(url)?.origin;
}

export class Policy {
  readonly identity: Identity;
  private readonly options: PolicyOptions;
  private readonly pages = new Set<string>();
  private readonly worktrees = new Set<string>();
  private readonly startingRuns = new Map<string, number>();
  private botId?: string;
  private profileId?: string;

  constructor(options: PolicyOptions) {
    this.options = options;
    this.identity = options.identity;
  }

  private async checkUrl(value: unknown): Promise<void> {
    let contents = "";
    const previewFile = this.options.previewFile;
    if (previewFile !== undefined) {
      try {
        contents = await readFile(previewFile, "utf8");
      } catch {
        // A removed or unreadable preview reservation grants no browser access.
      }
    }
    const requested = typeof value === "string" ? origin(value) : undefined;
    if (
      requested === undefined ||
      !contents.split(/\r?\n/).some((line) => origin(line.trim()) === requested)
    ) {
      throw new Denied("Orca's browser opens only this sandbox's $AGENT_PREVIEW_URL_* addresses.");
    }
  }

  private checkAgent(agent: unknown): void {
    if (agent === undefined || agent === null) return;
    if (typeof agent !== "string" || !sandboxAgents.has(agent)) {
      throw new Denied(
        `Sandboxed agents start only ${[...sandboxAgents].join(", ")}, which Orca runs in a sandbox.`,
      );
    }
  }

  checkEvidence(evidence: unknown): void {
    if (evidence === undefined || evidence === null) return;
    if (!isObject(evidence)) throw new Denied("Malformed caller evidence.");
    const own = this.identity.evidence();
    for (const [key, value] of Object.entries(evidence)) {
      if (!evidenceKeys.has(key)) throw new Denied(`Caller evidence from a sandbox can't carry ${key}.`);
      if (!optional(value) && value !== own[key]) {
        throw new Denied("Caller evidence must name this sandbox's own Orca session.");
      }
    }
  }

  private checkCaller(key: string, kind: Caller, value: unknown): void {
    if (optional(value)) return;
    const valid =
      typeof value === "string" &&
      {
        sender: this.identity.senders(),
        pane: [this.identity.paneKey],
        session: [this.identity.sessionId, this.identity.sessionAddress],
      }[kind].includes(value);
    if (!valid) throw new Denied(`${key} must name this sandbox's own Orca session.`);
  }

  private async checkTarget(key: string, kind: Target, value: unknown): Promise<void> {
    if (kind === "page" && (typeof value !== "string" || !value)) {
      throw new Denied(
        "Name the tab with --page: sandboxed agents manage only the Orca browser tabs they opened.",
      );
    }
    if (kind === "automation" && (typeof value !== "string" || !value)) {
      throw new Denied("Name the automation with --id: a sandboxed bot reaches only its own automations.");
    }
    if (optional(value)) return;
    if (typeof value !== "string") throw new Denied(`Malformed ${key}.`);
    switch (kind) {
      case "page":
        if (!this.pages.has(value))
          throw new Denied("Sandboxed agents manage only the Orca browser tabs they opened.");
        return;
      case "worktree": {
        await this.checkWorktree(value);
        return;
      }
      case "tasks":
        for (const task of value
          .split(",")
          .map((part) => part.trim())
          .filter(Boolean)) {
          await this.checkOwned(key, "tasks", task);
        }
        return;
      case "run": {
        await this.checkOwned(key, "runs", value);
        return;
      }
      case "dispatch": {
        await this.checkOwned(key, "dispatches", value);
        return;
      }
      case "task": {
        await this.checkOwned(key, "tasks", value);
        return;
      }
      case "terminal": {
        await this.checkOwned(key, "terminals", value);
        return;
      }
      case "automation":
        await this.checkAutomation(value);
    }
  }

  private async checkOwned(key: string, bucket: OwnershipBucket, value: string): Promise<void> {
    if (!(await this.options.ownership.owns(bucket, value))) {
      throw new Denied(`${key} ${value} isn't this sandbox's own or one of its workers'.`);
    }
  }

  private async checkWorktree(selector: unknown): Promise<void> {
    if (typeof selector !== "string" || !selector) throw new Denied("Malformed worktree selector.");
    const direct = (await this.options.ownership.get("fresh")).worktrees;
    const owned = (id: string) => direct.has(id) || this.worktrees.has(id);
    let query = selector;
    for (let depth = 0; depth < lineageDepth; depth++) {
      if (query.startsWith("id:") && owned(query.slice(3))) return;
      const tree = await this.worktree(query, selector);
      const id = recordId(tree);
      if (id === undefined) break;
      if (owned(id)) return;
      const parent = property(tree, "parentWorktreeId");
      if (typeof parent !== "string" || !parent) break;
      query = `id:${parent}`;
    }
    throw new Denied(`worktree ${selector} isn't this sandbox's own worktree or one of its descendants.`);
  }

  private async worktree(query: string, selector: string): Promise<unknown> {
    try {
      return property(await this.options.upstream("worktree.show", { worktree: query }), "worktree");
    } catch (error) {
      if (!(error instanceof Unavailable)) throw error;
      throw new Denied(`worktree ${selector} can't be checked: ${errorMessage(error)}`, { cause: error });
    }
  }

  private async ownBotId(): Promise<string> {
    if (this.botId !== undefined) return this.botId;
    try {
      const chats = await this.options.upstream("bots.chats", { callerSessionId: this.identity.sessionId });
      const listed = await this.options.upstream("bots.list", null);
      const name = property(chats, "bot");
      const entries = property(listed, "bots");
      const matches = Array.isArray(entries)
        ? entries
            .filter((entry: unknown) => property(entry, "name") === name)
            .map(recordId)
            .filter((id) => id !== undefined)
        : [];
      if (!hasText(name) || matches.length !== 1 || matches[0] === undefined) {
        throw new Denied("This sandbox's bot can't be identified.");
      }
      this.botId = matches[0];
      return this.botId;
    } catch (error) {
      if (!(error instanceof Unavailable)) throw error;
      throw new Denied(`This sandbox's bot can't be identified: ${errorMessage(error)}`, { cause: error });
    }
  }

  private async checkAutomation(id: string): Promise<void> {
    const botId = await this.ownBotId();
    let shown: unknown;
    try {
      shown = await this.options.upstream("automation.show", { id });
    } catch (error) {
      if (!(error instanceof Unavailable)) throw error;
      throw new Denied(`automation ${id} can't be checked: ${errorMessage(error)}`, { cause: error });
    }
    if (property(property(property(shown, "automation"), "bot"), "botId") !== botId) {
      throw new Denied(`automation ${id} isn't this bot's own.`);
    }
  }

  // A run appears in Orca's history only once Orca handles runNow, so a run this relay passed
  // on, or is still checking, counts as live until Orca answers or the window ends.
  private async checkNoLiveRun(id: unknown): Promise<ResultFilter> {
    if (typeof id !== "string") throw new Denied("Malformed id.");
    const now = Date.now();
    const started = this.startingRuns.get(id);
    if (started !== undefined && now - started < runStartWindowMs) {
      throw new Denied(`automation ${id} is already starting a run.`);
    }
    this.startingRuns.set(id, now);
    const release = () => {
      if (this.startingRuns.get(id) === now) this.startingRuns.delete(id);
    };
    try {
      await this.checkRunsFinished(id);
    } catch (error) {
      release();
      throw error;
    }
    return (result) => {
      release();
      return result;
    };
  }

  private async checkRunsFinished(id: string): Promise<void> {
    let runs: unknown;
    try {
      runs = property(await this.options.upstream("automation.runs", { automationId: id }), "runs");
    } catch (error) {
      if (!(error instanceof Unavailable)) throw error;
      throw new Denied(`automation ${id}'s runs can't be checked: ${errorMessage(error)}`, { cause: error });
    }
    if (!Array.isArray(runs)) throw new Denied(`automation ${id}'s runs can't be checked.`);
    const live = runs.find((run: unknown) => {
      const status = property(run, "status");
      return typeof status !== "string" || !finalRunStatuses.has(status);
    });
    if (live !== undefined) {
      const status = property(live, "status");
      if (typeof status === "string" && liveRunStatuses.has(status)) {
        throw new Denied(`automation ${id} already has a ${status} run; wait for it to finish.`);
      }
      throw new Denied(
        `automation ${id} has a run in status ${typeof status === "string" ? status : "(none)"} that the relay doesn't recognise as finished.`,
      );
    }
  }

  private async ownAutomations(): Promise<ResultFilter> {
    const botId = await this.ownBotId();
    return (result) => {
      const entries = property(result, "automations");
      if (!Array.isArray(entries)) throw new TypeError("unexpected automations list");
      const automations = entries.filter(
        (entry: unknown) => property(property(entry, "bot"), "botId") === botId,
      );
      const ids = new Set(automations.map(recordId));
      const own = (id: unknown) => typeof id === "string" && ids.has(id);
      const items = property(result, "items");
      const fired = property(result, "firedWaits");
      return {
        automations,
        ...(Array.isArray(items)
          ? { items: items.filter((item) => own(property(item, "automationId"))) }
          : {}),
        ...(Array.isArray(fired) ? { firedWaits: fired.filter(own) } : {}),
      };
    };
  }

  private async previewProfile(): Promise<string> {
    if (this.profileId !== undefined) return this.profileId;
    try {
      const listed = await this.options.upstream("browser.profileList", null);
      const profiles = property(listed, "profiles");
      const found = Array.isArray(profiles)
        ? profiles
            .filter(
              (profile: unknown) =>
                property(profile, "label") === previewProfileLabel &&
                property(profile, "scope") === "isolated",
            )
            .map(recordId)
            .find((id) => id !== undefined)
        : undefined;
      if (found !== undefined) {
        this.profileId = found;
        return found;
      }
      const created = await this.options.upstream("browser.profileCreate", {
        label: previewProfileLabel,
        scope: "isolated",
      });
      const id = recordId(property(created, "profile"));
      if (id === undefined) throw new Unavailable("Orca created no profile");
      this.profileId = id;
      return id;
    } catch (error) {
      if (!(error instanceof Unavailable)) throw error;
      throw new Denied(`Orca's isolated preview profile is unavailable: ${errorMessage(error)}`, {
        cause: error,
      });
    }
  }

  private filtered(collection: string, key: string, bucket: OwnershipBucket | "pages"): ResultFilter {
    return async (result) => {
      if (!isObject(result)) throw new TypeError(`unexpected ${collection} list`);
      const entries = result[collection];
      if (!Array.isArray(entries)) throw new TypeError(`unexpected ${collection} list`);
      const allowed = bucket === "pages" ? this.pages : (await this.options.ownership.get("fresh"))[bucket];
      return {
        ...result,
        [collection]: entries.filter((entry: unknown) => {
          const value = property(entry, key);
          return typeof value === "string" && allowed.has(value);
        }),
      };
    };
  }

  private async checkWorkerStart(params: Admission["params"]): Promise<void> {
    if (!Object.hasOwn(params, "agent") && sandboxAgents.has(this.options.agent)) {
      params["agent"] = this.options.agent;
    }
    this.checkAgent(params["agent"]);
    const selector = params["worktree"];
    if (
      selector !== undefined &&
      selector !== null &&
      selector !== "current" &&
      selector !== "new-child" &&
      selector !== "new-top-level"
    )
      await this.checkWorktree(selector);
  }

  private async checkWorktreeCreate({ params }: Admission): Promise<ResultFilter> {
    this.checkAgent(params["startupAgent"]);
    this.checkAgent(params["createdWithAgent"]);
    for (const key of ["parentWorktree", "cwdParentWorktree", "envParentWorkspace"]) {
      if (!optional(params[key])) await this.checkWorktree(params[key]);
    }
    return (result) => {
      const id = recordId(property(result, "worktree"));
      if (id !== undefined) this.worktrees.add(id);
      return result;
    };
  }

  private async checkBot(params: Admission["params"], force: boolean): Promise<void> {
    for (const key of ["botId", "bot"]) {
      if (!optional(params[key]) && params[key] !== (await this.ownBotId())) {
        throw new Denied("A sandboxed bot acts only for itself: omit --bot.");
      }
    }
    if (force) params["botId"] = await this.ownBotId();
  }

  private async applyCheck(admission: Admission, check: NonNullable<Method["check"]>): Promise<void> {
    const { params } = admission;
    switch (check) {
      case "check_worker_start":
        await this.checkWorkerStart(params);
        return;
      case "check_worktree_create":
        admission.onResult = await this.checkWorktreeCreate(admission);
        return;
      case "local_host":
        if (params["hostId"] !== undefined && params["hostId"] !== null && params["hostId"] !== "local") {
          throw new Denied("Sandboxes act only on this machine's own worktrees.");
        }
        return;
      case "check_tab_create":
        await this.checkUrl(params["url"]);
        params["profileId"] = await this.previewProfile();
        admission.onResult = (result) => {
          const id = property(result, "browserPageId");
          if (typeof id === "string") this.pages.add(id);
          return result;
        };
        return;
      case "check_goto": {
        await this.checkUrl(params["url"]);
        return;
      }
      case "own_tabs":
        admission.onResult = this.filtered("tabs", "browserPageId", "pages");
        return;
      case "owned_workers":
        admission.onResult = this.filtered("workers", "dispatchId", "dispatches");
        return;
      case "owned_tasks":
        admission.onResult = this.filtered("tasks", "id", "tasks");
        return;
      case "own_inbox":
        params["terminal"] = this.identity.terminal || this.identity.sessionAddress;
        return;
      case "own_automations":
        admission.onResult = await this.ownAutomations();
        return;
      case "no_live_run":
        admission.onResult = await this.checkNoLiveRun(params["id"]);
        return;
      case "own_bot":
      case "only_own_bot":
        await this.checkBot(params, check === "only_own_bot");
    }
  }

  private async checkedParams(method: string, spec: Method, raw: unknown): Promise<Admission["params"]> {
    const params = raw ?? {};
    if (!isObject(params)) throw new Denied("Malformed params.");
    const keys = Object.keys(params);
    if (spec.nullParams && keys.length > 0) throw new Denied(`'${method}' takes no params.`);
    const unknown = keys.filter((key) => !spec.keys.has(key)).sort();
    if (unknown.length > 0) throw new Denied(`'${method}' from a sandbox can't set ${unknown.join(", ")}.`);
    for (const [key, kind] of Object.entries(spec.callers ?? {})) this.checkCaller(key, kind, params[key]);
    for (const [key, kind] of Object.entries(spec.targets ?? {}))
      await this.checkTarget(key, kind, params[key]);
    return { ...params };
  }

  async admit(method: string, raw: unknown): Promise<Forwarded> {
    const spec = methods.get(method);
    if (spec === undefined || (spec.botOnly && !this.options.bot)) {
      throw new Denied(`'${method}' is not available to sandboxed agents.`);
    }
    if (spec.needsIdentity && !this.identity.known) {
      throw new Denied("This sandbox was started without an Orca session, so it can't act as one.");
    }
    const admission: Admission = { params: await this.checkedParams(method, spec, raw) };
    if (spec.botOnly && !sessionlessBotMethods.has(method))
      admission.params["callerSessionId"] = this.identity.sessionId;
    if (method.startsWith("connector.")) {
      delete admission.params["paneKey"];
      admission.params["sessionId"] = this.identity.sessionId;
    }
    Object.assign(admission.params, spec.force);
    if (spec.check !== undefined) await this.applyCheck(admission, spec.check);
    const result: Forwarded = { ...admission, params: spec.nullParams ? null : admission.params };
    if (spec.evidence === "orchestration") result.evidence = this.identity.evidence();
    else if ((spec.evidence === "session" || method.startsWith("browser.")) && this.identity.sessionId) {
      result.evidence = { agentSessionId: this.identity.sessionId };
    }
    return result;
  }
}
