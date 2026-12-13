import { constants } from "node:fs";
import { mkdir, open, readFile, readlink, realpath, rm, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { isObject, errorMessage, hasText } from "./json-object.js";
import { expectUrlMethods, methods, sessionlessBotMethods } from "./relay-methods.js";
import type { Caller, Method, Target } from "./relay-methods.js";
import { Denied, Unavailable } from "./relay-ownership.js";
import type { Identity, Ownership, OwnershipBucket } from "./relay-ownership.js";

type Params = Record<string, unknown>;
export type Upstream = (method: string, params: Params | null) => Promise<unknown>;
export type ResultFilter = (result: unknown) => unknown;
export type Settle = () => Promise<void>;

interface Admission {
  method: string;
  params: Params;
  onResult?: ResultFilter;
  onSettle?: Settle;
}

interface Forwarded {
  params: Params | null;
  onResult?: ResultFilter;
  onSettle?: Settle;
  evidence?: Record<string, string>;
}

export interface PolicyOptions {
  agent: string;
  identity: Identity;
  bot: boolean;
  previewFile?: string;
  fileRoots?: readonly string[];
  downloadRoot?: string;
  stageDir?: string;
  botToken?: string;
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
const maxStagedFile = 64 * 1024 * 1024;
const maxStagedFiles = 32;
const maxStagedTotal = 1024 * 1024 * 1024;
const maxDownload = 1024 * 1024 * 1024;
const uploadLifetimeMs = 10 * 60 * 1000;
const automationModel = /^[A-Za-z0-9._:/[\]-]{1,100}$/;
const automationPermissionModes = new Set(["own", "ask", "accept-edits", "auto", "full-access", "default"]);
const automationUpdateKeys = new Set([
  "name",
  "prompt",
  "agentId",
  "launchSetupPatch",
  "bot",
  "on",
  "once",
  "repo",
  "workspace",
  "workspaceMode",
  "reuseSession",
  "timezone",
  "timezoneExplicit",
  "rrule",
  "dtstart",
  "enabled",
  "missedRunGraceMinutes",
]);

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

// Reads at most `limit` bytes plus one, so a file that grows while it is copied is still refused.
async function copyBounded(
  input: FileHandle,
  output: FileHandle,
  limit: number,
  reserve: (bytes: number) => void,
): Promise<void> {
  const buffer = Buffer.alloc(1024 * 1024);
  let total = 0;
  for (;;) {
    const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, limit + 1 - total), null);
    if (bytesRead === 0) return;
    total += bytesRead;
    if (total > limit) throw new Denied(`The file is larger than ${limit} bytes.`);
    reserve(bytesRead);
    await output.write(buffer, 0, bytesRead);
  }
}

function origin(url: string): string | undefined {
  if (!/^https?:\/\//i.test(url)) return undefined;
  return URL.parse(url)?.origin;
}

export class Policy {
  readonly identity: Identity;
  private readonly options: PolicyOptions;
  private readonly pages = new Set<string>();
  private readonly pageWorktrees = new Map<string, string>();
  private lastPage?: string;
  private roots?: Promise<string[]>;
  private stagedBytes = 0;
  private readonly uploads = new Map<string, Settle[]>();
  private readonly worktrees = new Set<string>();
  private readonly startingRuns = new Map<string, number>();
  private botId?: string;
  private profileId?: string;

  constructor(options: PolicyOptions) {
    this.options = options;
    this.identity = options.identity;
  }

  private async previewOrigins(): Promise<Set<string | undefined>> {
    let contents = "";
    const previewFile = this.options.previewFile;
    if (previewFile !== undefined) {
      try {
        contents = await readFile(previewFile, "utf8");
      } catch {
        // A removed or unreadable preview reservation grants no browser access.
      }
    }
    return new Set(
      contents
        .split(/\r?\n/)
        .map((line) => origin(line.trim()))
        .filter((value) => value !== undefined),
    );
  }

  private async checkUrl(value: unknown): Promise<void> {
    const requested = typeof value === "string" ? origin(value) : undefined;
    if (requested === undefined || !(await this.previewOrigins()).has(requested)) {
      throw new Denied("Orca's browser opens only this sandbox's $AGENT_PREVIEW_URL_* addresses.");
    }
  }

  // A page can navigate itself anywhere, so a command that reads or drives it runs only while the
  // tab still shows one of this sandbox's previews.
  private async checkOwnPage(method: string, params: Params): Promise<void> {
    if (optional(params["page"])) {
      if (this.lastPage === undefined) {
        throw new Denied("Open a preview with `orca tab create` first, or name the tab with --page.");
      }
      params["page"] = this.lastPage;
    }
    const page = params["page"];
    if (typeof page !== "string" || !this.pages.has(page)) {
      throw new Denied("Sandboxed agents manage only the Orca browser tabs they opened.");
    }
    const worktree = this.pageWorktrees.get(page);
    let listed: unknown;
    try {
      listed = await this.options.upstream("browser.tabList", worktree === undefined ? {} : { worktree });
    } catch (error) {
      if (!(error instanceof Unavailable)) throw error;
      throw new Denied(`The tab can't be checked: ${errorMessage(error)}`, { cause: error });
    }
    const tabs = property(listed, "tabs");
    const tab = Array.isArray(tabs) ? tabs.find((entry) => property(entry, "browserPageId") === page) : undefined;
    const url = property(tab, "url");
    if (typeof url !== "string") throw new Denied("The tab can't be found.");
    if (url !== "about:blank" && !(await this.previewOrigins()).has(origin(url))) {
      throw new Denied("The tab has left this sandbox's preview; `orca goto` it back first.");
    }
    if (!expectUrlMethods.has(method)) return;
    if (!optional(params["expectUrl"]) && params["expectUrl"] !== url) {
      throw new Denied(`The tab shows ${url}, not ${String(params["expectUrl"])}.`);
    }
    params["expectUrl"] = url;
  }

  private async fileRoots(): Promise<string[]> {
    this.roots ??= Promise.all(
      (this.options.fileRoots ?? []).map(async (root) => {
        try {
          return await realpath(root);
        } catch {
          return undefined;
        }
      }),
    ).then((roots) => roots.filter((root) => root !== undefined));
    return this.roots;
  }

  // Orca copies attached files from the host's own disk, where a sandbox's symlink could point
  // anywhere. Each file is opened without following its last component, its real path checked
  // against the directories the sandbox shares with the host, and Orca gets a private copy on the
  // relay's disk, removed once Orca answers or the connection closes; Orca copies attachments into
  // its own store before answering.
  private async stageFiles(params: Params): Promise<Settle | undefined> {
    const files = params["files"];
    if (optional(files)) return undefined;
    if (!Array.isArray(files) || files.length === 0 || files.length > maxStagedFiles) {
      throw new Denied("Malformed files.");
    }
    const roots = await this.fileRoots();
    if (roots.length === 0) throw new Denied("This sandbox's relay was started without files to share.");
    const batch = await this.stageBatch();
    try {
      const staged: string[] = [];
      for (const [index, file] of files.entries()) {
        staged.push(await this.stageFile(file, roots, join(batch.dir, String(index)), batch));
      }
      params["files"] = staged;
    } catch (error) {
      await batch.cleanup();
      throw error;
    }
    return batch.cleanup;
  }

  private async stageBatch(): Promise<{ dir: string; bytes: number; cleanup: Settle }> {
    const stageDir = this.options.stageDir;
    if (stageDir === undefined) throw new Denied("This sandbox's relay was started without a place to stage files.");
    const dir = join(stageDir, randomUUID());
    await mkdir(dir, { recursive: true, mode: 0o700 });
    let done = false;
    const batch = {
      dir,
      bytes: 0,
      cleanup: async () => {
        if (done) return;
        done = true;
        this.stagedBytes -= batch.bytes;
        await rm(dir, { recursive: true, force: true });
      },
    };
    return batch;
  }

  private reserve(batch: { bytes: number }, bytes: number, what: string): void {
    if (this.stagedBytes + bytes > maxStagedTotal) {
      throw new Denied(`${what} doesn't fit: this sandbox already has ${this.stagedBytes} bytes staged on the host.`);
    }
    this.stagedBytes += bytes;
    batch.bytes += bytes;
  }

  private async stageFile(
    file: unknown,
    roots: readonly string[],
    dir: string,
    batch: { bytes: number },
  ): Promise<string> {
    if (typeof file !== "string" || !file.startsWith("/") || file.includes("\0")) {
      throw new Denied("Attach files by absolute path.");
    }
    let handle;
    try {
      handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      throw new Denied(`Can't open ${file}: ${errorMessage(error)}`, { cause: error });
    }
    try {
      const real = await readlink(`/proc/self/fd/${handle.fd}`);
      if (!roots.some((root) => real === root || real.startsWith(root + sep))) {
        throw new Denied(
          `${file} isn't in a directory this sandbox shares with the host (${roots.join(", ")}); copy it into the worktree first.`,
        );
      }
      const info = await handle.stat();
      if (!info.isFile()) throw new Denied(`${file} isn't a regular file.`);
      if (info.size > maxStagedFile) throw new Denied(`${file} is larger than ${maxStagedFile} bytes.`);
      await mkdir(dir, { mode: 0o700 });
      const target = join(dir, basename(real));
      const out = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      try {
        await copyBounded(handle, out, maxStagedFile, (bytes) => this.reserve(batch, bytes, file));
      } finally {
        await out.close();
      }
      return target;
    } finally {
      await handle.close();
    }
  }

  // The page reads an upload when it submits, so its copies stay until its tab closes or ten
  // minutes pass.
  private async pageUpload(admission: Admission): Promise<void> {
    await this.checkOwnPage(admission.method, admission.params);
    const cleanup = await this.stageFiles(admission.params);
    if (cleanup === undefined) return;
    const page = String(admission.params["page"]);
    const release = async () => {
      const left = (this.uploads.get(page) ?? []).filter((entry) => entry !== release);
      if (left.length > 0) this.uploads.set(page, left);
      else this.uploads.delete(page);
      await cleanup();
    };
    this.uploads.set(page, [...(this.uploads.get(page) ?? []), release]);
    setTimeout(() => void release().catch(() => undefined), uploadLifetimeMs).unref();
  }

  private releaseUploads(page: unknown): ResultFilter {
    return async (result) => {
      if (typeof page === "string") {
        for (const release of this.uploads.get(page) ?? []) await release();
      }
      return result;
    };
  }

  // Orca saves a download where it is told, so it saves into the relay's staging directory and the
  // relay moves the file into the sandbox's own directory without following a link there.
  private async pageDownload(admission: Admission): Promise<void> {
    const { params } = admission;
    await this.checkOwnPage(admission.method, params);
    const requested = params["path"];
    const root = this.options.downloadRoot === undefined ? undefined : await realpath(this.options.downloadRoot).catch(() => undefined);
    if (root === undefined) throw new Denied("This sandbox's relay was started without a download directory.");
    if (typeof requested !== "string" || !requested.startsWith("/") || requested.includes("\0")) {
      throw new Denied("Name the download's absolute path in this sandbox's worktree.");
    }
    const name = basename(requested);
    if (!name || name === "." || name === "..") throw new Denied("Name the download's file.");
    let parent: string;
    try {
      parent = await realpath(dirname(requested));
    } catch (error) {
      throw new Denied(`Can't use ${dirname(requested)}: ${errorMessage(error)}`, { cause: error });
    }
    if (parent !== root && !parent.startsWith(root + sep)) {
      throw new Denied(`Downloads go into this sandbox's worktree, ${root}.`);
    }
    const batch = await this.stageBatch();
    params["path"] = join(batch.dir, name);
    admission.onSettle = batch.cleanup;
    let placed: Promise<void> | undefined;
    admission.onResult = async (result) => {
      placed ??= this.placeDownload(join(batch.dir, name), parent, name, batch);
      await placed;
      return isObject(result) ? { ...result, path: join(parent, name) } : result;
    };
  }

  // The sandbox can swap any directory on the way to parent for a link while Orca downloads, so
  // the directory opened must still be the one checked at admission.
  private async placeDownload(staged: string, parent: string, name: string, batch: { bytes: number }) {
    const input = await open(staged, constants.O_RDONLY | constants.O_NOFOLLOW);
    let dir: FileHandle | undefined;
    try {
      dir = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const opened = await readlink(`/proc/self/fd/${dir.fd}`);
      if (opened !== parent) throw new Denied(`${parent} changed while downloading; nothing was saved.`);
      const target = `/proc/self/fd/${dir.fd}/${name}`;
      const out = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
      try {
        await copyBounded(input, out, maxDownload, (bytes) => this.reserve(batch, bytes, name));
      } catch (error) {
        await unlink(target).catch(() => undefined);
        throw error;
      } finally {
        await out.close();
      }
    } finally {
      await dir?.close();
      await input.close();
    }
  }

  private async ownsWorktree(selector: unknown): Promise<boolean> {
    try {
      await this.checkWorktree(selector);
      return true;
    } catch (error) {
      if (error instanceof Denied) return false;
      throw error;
    }
  }

  // Taking over a workspace the owner hands a bot: any worktree may be moved under one of the
  // sandbox's own, after which it is the sandbox's descendant.
  private async checkWorktreeSet(params: Params): Promise<void> {
    const parent = params["parentWorktree"];
    if (!optional(parent) && optional(params["worktree"])) {
      throw new Denied("Name the worktree to take over with --worktree.");
    }
    if (!optional(parent)) await this.checkWorktree(parent);
    if (await this.ownsWorktree(params["worktree"])) return;
    if (optional(parent)) {
      throw new Denied(
        `worktree ${String(params["worktree"])} isn't this sandbox's own; take it over with --parent-worktree <one of yours>.`,
      );
    }
  }

  private async checkOwnBotTarget(target: unknown): Promise<void> {
    if (!isObject(target) || target["botId"] !== (await this.ownBotId())) {
      throw new Denied("A sandboxed bot's automations run only as itself: --bot <your name>.");
    }
    if (!optional(target["home"])) throw new Denied("A sandboxed bot's automations act for their owner.");
    const setup = target["agentSetup"];
    const agent = property(setup, "agent");
    if (setup !== undefined && (typeof agent !== "string" || !sandboxAgents.has(agent))) {
      throw new Denied(`A sandboxed bot's automations start only ${[...sandboxAgents].join(", ")}.`);
    }
  }

  private checkDestination(params: Params): void {
    const destination = params["destination"];
    if (optional(destination)) return;
    if (property(property(destination, "selector"), "kind") !== "self") {
      throw new Denied("A sandboxed bot's automations stay on this computer.");
    }
  }

  // A model and permission mode only: launch arguments run on the agent's command line.
  private checkLaunchSetupPatch(patch: unknown): void {
    if (patch === undefined) return;
    const extra = isObject(patch) ? Object.keys(patch).filter((key) => key !== "surface" && key !== "choices") : [];
    const choices = property(patch, "choices");
    const extraChoices = isObject(choices)
      ? Object.keys(choices).filter((key) => key !== "model" && key !== "permissionMode")
      : [];
    if (!isObject(patch) || (choices !== undefined && !isObject(choices)) || extra.length + extraChoices.length > 0) {
      throw new Denied("A sandboxed bot's automations choose only their model and permission mode.");
    }
    const surface = patch["surface"];
    if (!optional(surface) && surface !== "chat" && surface !== "terminal") throw new Denied("Malformed surface.");
    const model = property(choices, "model");
    if (!optional(model) && (typeof model !== "string" || !automationModel.test(model))) {
      throw new Denied("Malformed model.");
    }
    const mode = property(choices, "permissionMode");
    if (!optional(mode) && (typeof mode !== "string" || !automationPermissionModes.has(mode))) {
      throw new Denied(`Permission mode is one of ${[...automationPermissionModes].join(", ")}.`);
    }
  }

  // Its own runs, or an agent in one of the sandbox's worktrees, which Orca starts in its sandbox.
  private async checkAutomationPlace(fields: Params, hasBot: boolean): Promise<void> {
    const mode = fields["workspaceMode"];
    if (!optional(mode) && mode !== "existing") {
      throw new Denied("A sandboxed bot's automations run in an existing worktree of its own, not a new one each run.");
    }
    const workspace = fields["workspace"];
    if (!optional(fields["repo"]) && optional(workspace)) {
      throw new Denied("Name the worktree with --workspace as well as --repo.");
    }
    if (!optional(workspace)) await this.checkDirectWorktree(workspace);
    else if (!hasBot) throw new Denied("Name --bot <your name> or --workspace <one of this sandbox's worktrees>.");
  }

  private async checkAutomationCreate(params: Params): Promise<void> {
    if (params["bot"] !== undefined) await this.checkOwnBotTarget(params["bot"]);
    this.checkAgent(params["agentId"]);
    this.checkLaunchSetupPatch(params["launchSetupPatch"]);
    this.checkDestination(params);
    await this.checkAutomationPlace(params, params["bot"] !== undefined);
  }

  private async checkAutomationUpdate(params: Params): Promise<void> {
    const updates = params["updates"];
    if (!isObject(updates)) throw new Denied("Malformed updates.");
    const unknown = Object.keys(updates).filter((key) => !automationUpdateKeys.has(key));
    if (unknown.length > 0) {
      throw new Denied(`A sandboxed bot can't change an automation's ${unknown.sort().join(", ")}.`);
    }
    if (updates["bot"] !== undefined) await this.checkOwnBotTarget(updates["bot"]);
    this.checkAgent(updates["agentId"]);
    this.checkLaunchSetupPatch(updates["launchSetupPatch"]);
    this.checkDestination(params);
    await this.checkAutomationPlace(updates, true);
  }

  private checkBotGoogle(params: Params): void {
    const token = this.options.botToken;
    if (token === undefined || token === "") {
      throw new Denied("This sandbox's relay has no bot token, so Google would act as the owner.");
    }
    params["botToken"] = token;
  }

  private async checkOwnHook(params: Params): Promise<void> {
    const hookId = params["hookId"];
    let listed: unknown;
    try {
      listed = await this.options.upstream("webhooks.list", { botId: await this.ownBotId() });
    } catch (error) {
      if (!(error instanceof Unavailable)) throw error;
      throw new Denied(`webhook ${String(hookId)} can't be checked: ${errorMessage(error)}`, { cause: error });
    }
    const hooks = property(listed, "hooks");
    if (typeof hookId !== "string" || !Array.isArray(hooks) || !hooks.some((hook) => property(hook, "hookId") === hookId)) {
      throw new Denied(`webhook ${String(hookId)} isn't this bot's own.`);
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
      case "own_worktree": {
        await this.checkDirectWorktree(value);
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

  // Returns the id the selector resolved to, which may differ from a later resolution of it.
  private async checkWorktree(selector: unknown): Promise<string> {
    if (typeof selector !== "string" || !selector) throw new Denied("Malformed worktree selector.");
    const direct = (await this.options.ownership.get("fresh")).worktrees;
    const owned = (id: string) => direct.has(id) || this.worktrees.has(id);
    let query = selector;
    let resolved: string | undefined;
    for (let depth = 0; depth < lineageDepth; depth++) {
      if (query.startsWith("id:") && owned(query.slice(3))) return resolved ?? query.slice(3);
      const tree = await this.worktree(query, selector);
      const id = recordId(tree);
      if (id === undefined) break;
      resolved ??= id;
      if (owned(id)) return resolved;
      const parent = property(tree, "parentWorktreeId");
      if (typeof parent !== "string" || !parent) break;
      query = `id:${parent}`;
    }
    throw new Denied(`worktree ${selector} isn't this sandbox's own worktree or one of its descendants.`);
  }

  // Only a worktree the sandbox made or Orca records as its own, never one it took over.
  private async checkDirectWorktree(selector: unknown): Promise<void> {
    if (typeof selector !== "string" || !selector) throw new Denied("Malformed worktree selector.");
    const direct = (await this.options.ownership.get("fresh")).worktrees;
    const owned = (id: string) => direct.has(id) || this.worktrees.has(id);
    if (selector.startsWith("id:") && owned(selector.slice(3))) return;
    const id = recordId(await this.worktree(selector, selector));
    if (id !== undefined && owned(id)) return;
    throw new Denied(`worktree ${selector} isn't one this sandbox or its workers made.`);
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
    if (!(await this.ownsAutomation(property(shown, "automation"), botId))) {
      throw new Denied(`automation ${id} isn't this bot's own.`);
    }
  }

  // An automation the owner set up to run a command on the host stays the owner's, even in the
  // bot's name or the sandbox's worktree.
  private async ownsAutomation(automation: unknown, botId: string): Promise<boolean> {
    if (runsOnHost(automation)) return false;
    const bot = property(automation, "bot");
    if (bot !== undefined && bot !== null) return property(bot, "botId") === botId;
    const workspace = property(automation, "workspaceId");
    if (typeof workspace !== "string" || workspace === "") return false;
    try {
      await this.checkDirectWorktree(`id:${workspace}`);
      return true;
    } catch (error) {
      if (error instanceof Denied) return false;
      throw error;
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
    return async (result) => {
      const entries = property(result, "automations");
      if (!Array.isArray(entries)) throw new TypeError("unexpected automations list");
      const owned = await Promise.all(entries.map((entry: unknown) => this.ownsAutomation(entry, botId)));
      const automations = entries.filter((_entry: unknown, index) => owned[index]);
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
      case "named_worktree": {
        const selector = params["worktree"];
        if (optional(selector) || selector === "active" || selector === "current") {
          throw new Denied("Name one of this sandbox's worktrees with --worktree, by id, path, name or branch.");
        }
        params["worktree"] = `id:${await this.checkWorktree(selector)}`;
        admission.onResult = async (result) => {
          if (!isObject(result) || !Array.isArray(result["terminals"])) throw new TypeError("unexpected terminal list");
          const verdicts = new Map<string, Promise<boolean>>();
          const owns = (id: unknown) => {
            if (typeof id !== "string" || !id) return Promise.resolve(false);
            let verdict = verdicts.get(id);
            if (verdict === undefined) {
              verdict = this.ownsWorktree(`id:${id}`);
              verdicts.set(id, verdict);
            }
            return verdict;
          };
          const kept = [];
          for (const terminal of result["terminals"]) {
            if (await owns(property(terminal, "worktreeId"))) kept.push(terminal);
          }
          const { visualLayouts: _layouts, ...rest } = result;
          return { ...rest, terminals: kept };
        };
        return;
      }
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
          if (typeof id === "string") {
            this.pages.add(id);
            this.lastPage = id;
            if (typeof params["worktree"] === "string") this.pageWorktrees.set(id, params["worktree"]);
          }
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
        return;
      case "stage_files": {
        const settle = await this.stageFiles(params);
        if (settle !== undefined) admission.onSettle = settle;
        return;
      }
      case "own_page":
        await this.checkOwnPage(admission.method, params);
        return;
      case "page_upload":
        await this.pageUpload(admission);
        return;
      case "page_close":
        admission.onResult = this.releaseUploads(params["page"]);
        return;
      case "page_download":
        await this.pageDownload(admission);
        return;
      case "bot_google":
        this.checkBotGoogle(params);
        return;
      case "own_bot_hook":
        await this.checkBot(params, true);
        await this.checkOwnHook(params);
        return;
      case "check_worktree_set":
        await this.checkWorktreeSet(params);
        return;
      case "own_automation_create":
        await this.checkAutomationCreate(params);
        return;
      case "own_automation_update":
        await this.checkAutomationUpdate(params);
        return;
      case "own_webhooks":
        await this.checkBot(params, true);
        return;
      case "own_hook":
        await this.checkOwnHook(params);
    }
  }

  private async checkedParams(method: string, spec: Method, raw: unknown): Promise<Admission["params"]> {
    const params = raw ?? {};
    if (!isObject(params)) throw new Denied("Malformed params.");
    const keys = Object.keys(params);
    if (spec.nullParams && keys.length > 0) throw new Denied(`'${method}' takes no params.`);
    const unknown = spec.openKeys ? [] : keys.filter((key) => !spec.keys.has(key)).sort();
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
    const admission: Admission = { method, params: await this.checkedParams(method, spec, raw) };
    if (spec.botOnly && !sessionlessBotMethods.has(method))
      admission.params["callerSessionId"] = this.identity.sessionId;
    if (method.startsWith("connector.")) {
      delete admission.params["paneKey"];
      admission.params["sessionId"] = this.identity.sessionId;
    }
    Object.assign(admission.params, spec.force);
    if (spec.check !== undefined) await this.applyCheck(admission, spec.check);
    const { method: _method, ...admitted } = admission;
    const result: Forwarded = { ...admitted, params: spec.nullParams ? null : admitted.params };
    if (spec.evidence === "orchestration") result.evidence = this.identity.evidence();
    else if ((spec.evidence === "session" || method.startsWith("browser.")) && this.identity.sessionId) {
      result.evidence = { agentSessionId: this.identity.sessionId };
    }
    return result;
  }
}

function runsOnHost(automation: unknown): boolean {
  const setup = property(automation, "launchSetup");
  const agent = property(automation, "agentId");
  const filled = (value: unknown) => !optional(value) && !(typeof value === "string" && value.trim() === "");
  return (
    filled(property(automation, "precheck")) ||
    filled(property(automation, "extraAgentArgs")) ||
    filled(property(automation, "agentArgs")) ||
    filled(property(setup, "extraAgentArgs")) ||
    filled(property(setup, "agentArgs")) ||
    filled(property(automation, "setupDecision")) ||
    property(automation, "workspaceMode") === "new_per_run" ||
    (typeof agent === "string" ? !sandboxAgents.has(agent) : agent !== undefined)
  );
}
