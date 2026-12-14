import { Worker } from "node:worker_threads";
import { performance } from "node:perf_hooks";
import { isObject, errorMessage } from "./json-object.js";

export class Denied extends Error {}

export class Unavailable extends Error {}

const sessionPrefix = "orca_session_id:";

export class Identity {
  readonly sessionId: string;
  readonly terminal: string;
  readonly paneKey: string;
  readonly launchToken: string;
  readonly worktreeId: string;

  constructor(env: NodeJS.ProcessEnv) {
    const value = (key: string) => {
      const raw = (env[key] ?? "").trim();
      return Array.from(raw).length <= 512 ? raw : "";
    };
    const session = value("ORCA_AGENT_SESSION_ID");
    this.sessionId = session.startsWith(sessionPrefix) ? session.slice(sessionPrefix.length) : session;
    this.terminal = value("ORCA_TERMINAL_HANDLE");
    this.paneKey = value("ORCA_PANE_KEY");
    this.launchToken = value("ORCA_AGENT_LAUNCH_TOKEN");
    this.worktreeId = value("ORCA_WORKTREE_ID");
  }

  get known(): boolean {
    return Boolean(this.sessionId || this.terminal);
  }

  get sessionAddress(): string {
    return this.sessionId ? sessionPrefix + this.sessionId : "";
  }

  handles(): string[] {
    return [this.terminal, this.sessionAddress].filter(Boolean);
  }

  senders(): string[] {
    return [...this.handles(), this.sessionId].filter(Boolean);
  }

  evidence(): Record<string, string> {
    return Object.fromEntries(
      Object.entries({
        terminalHandle: this.terminal,
        paneKey: this.paneKey,
        launchToken: this.launchToken,
        agentSessionId: this.sessionId,
      }).filter(([, value]) => value),
    );
  }
}

function emptyOwned() {
  return {
    runs: new Set<string>(),
    dispatches: new Set<string>(),
    terminals: new Set<string>(),
    tasks: new Set<string>(),
    worktrees: new Set<string>(),
  };
}

type Owned = ReturnType<typeof emptyOwned>;
export type OwnershipBucket = keyof Owned;

const ownershipTtl = 2000;

export class Ownership {
  private pending: Promise<Owned> | undefined;
  private cached?: { since: number; owned: Owned };
  private readonly database: string;
  private readonly sessions: string;
  private readonly identity: Identity;

  constructor(database: string, identity: Identity, sessions = "") {
    this.database = database;
    this.identity = identity;
    this.sessions = sessions;
  }

  private async query(): Promise<Owned> {
    const owned = emptyOwned();
    if (this.identity.terminal) owned.terminals.add(this.identity.terminal);
    if (this.identity.worktreeId) owned.worktrees.add(this.identity.worktreeId);
    if (!this.identity.known) return owned;
    const session = this.identity.sessionId;
    const escaped = session.replaceAll(/[\\%_]/g, "\\$&");
    const panePattern = session ? `structured-agent-session-${escaped}:%` : "";
    try {
      const rows = await new Promise<unknown>((resolve, reject) => {
        const worker = new Worker(new URL("./relay-ownership-query.js", import.meta.url), {
          workerData: {
            database: this.database,
            // A terminal's worktree comes from its launch, so only a Chat reads the session records.
            sessions: this.identity.worktreeId ? "" : this.sessions,
            handles: JSON.stringify(this.identity.handles().sort()),
            session,
            pane: this.identity.paneKey,
            panePattern,
          },
        });
        worker.once("message", resolve);
        worker.once("error", reject);
        worker.once("exit", (code) => {
          reject(new Error(`Ownership query ended before returning rows (${code})`));
        });
      });
      if (!Array.isArray(rows)) throw new TypeError("Ownership query returned invalid rows");
      for (const row of rows) {
        if (!isObject(row)) continue;
        const bucket = row["bucket"];
        const value = row["id"];
        if (
          (bucket === "runs" ||
            bucket === "dispatches" ||
            bucket === "terminals" ||
            bucket === "tasks" ||
            bucket === "worktrees") &&
          typeof value === "string" &&
          value.length > 0
        ) {
          owned[bucket].add(value);
        }
      }
    } catch (error) {
      throw new Unavailable(`Orca's orchestration records can't be read: ${errorMessage(error)}`, {
        cause: error,
      });
    }
    return owned;
  }

  async get(mode: "cached" | "fresh" = "cached"): Promise<Owned> {
    const since = performance.now();
    if (mode === "cached" && this.cached !== undefined && since - this.cached.since <= ownershipTtl) {
      return this.cached.owned;
    }
    this.pending ??= this.query()
      .then((owned) => {
        this.cached = { since, owned };
        return owned;
      })
      .finally(() => {
        this.pending = undefined;
      });
    return this.pending;
  }

  async owns(bucket: OwnershipBucket, value: string): Promise<boolean> {
    return (await this.get())[bucket].has(value) || (await this.get("fresh"))[bucket].has(value);
  }
}
