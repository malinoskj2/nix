import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

export const GIB = 1024 ** 3;
const POLL_MS = 30_000;
const ALERT_AVAILABLE = 0.1;
const REARM_AVAILABLE = 0.15;
const ALERT_EXPIRE_MS = 10_000;
const NEVER_EXPIRE = 0;
const CONTEXT_SECONDS = 30;
export const MAX_CONTEXTS = 128;

export type MemoryFields = Record<string, number>;
export type Notify = (title: string, body: string, expireMs: number) => boolean;
export type Alert = readonly [title: string, body: string];
export type JournalEntry = Record<string, unknown>;

const percent = (fraction: number): string => `${Math.round(fraction * 100)}%`;
const gib = (bytes: number): string => (bytes / GIB).toFixed(1);

export function scopeOf(cgroup: string): "sandbox" | "host" {
  return cgroup.split("/").includes("agent-sandbox.slice") ? "sandbox" : "host";
}

export function readMemory(path = "/proc/meminfo"): MemoryFields {
  const fields: MemoryFields = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const separator = line.indexOf(":");
    if (separator === -1) continue;
    fields[line.slice(0, separator)] = Number.parseInt(line.slice(separator + 1), 10) * 1024;
  }
  return fields;
}

export class MemoryAlert {
  active = false;

  check(fields: MemoryFields, notify: Notify): void {
    const total = fields.MemTotal ?? 0;
    const available = fields.MemAvailable ?? 0;
    const swapTotal = fields.SwapTotal ?? 0;
    if (available >= REARM_AVAILABLE * total) this.active = false;
    if (available < ALERT_AVAILABLE * total && !this.active) {
      const swap = swapTotal - (fields.SwapFree ?? 0);
      const body =
        `RAM: ${gib(available)} GiB available, ${gib(total - available)} / ${gib(total)} GiB used.\n` +
        `Swap: ${gib(swap)} / ${gib(swapTotal)} GiB used.\n` +
        `Another alert is enabled once ${percent(REARM_AVAILABLE)} of RAM is available.`;
      this.active = notify(`Low memory: under ${percent(ALERT_AVAILABLE)} of RAM available`, body, ALERT_EXPIRE_MS);
    }
  }
}

function oomdAlert(message: string): Alert | null {
  const killed = /^Killed (\/\S+) due to /.exec(message);
  return killed ? [`OOM killed a ${scopeOf(killed[1])} cgroup`, message] : null;
}

export class OomAlerts {
  // Kernel context by victim PID, so overlapping OOMs do not borrow each other's cgroup. Kept
  // bounded even if a kill line is lost.
  contexts = new Map<string, { seen: number; fields: Map<string, string> }>();

  feed(entry: JournalEntry, now: number): Alert | null {
    const message = entry.MESSAGE ?? "";
    if (typeof message !== "string") return null;
    if (entry._SYSTEMD_UNIT === "systemd-oomd.service") return oomdAlert(message);
    if (entry._TRANSPORT !== "kernel") return null;

    this.expire(now);
    if (message.startsWith("oom-kill:")) {
      this.remember(message, now);
      return null;
    }
    return this.victimAlert(message);
  }

  private expire(now: number): void {
    for (const [pid, { seen }] of this.contexts) {
      if (now - seen >= CONTEXT_SECONDS) this.contexts.delete(pid);
    }
  }

  private remember(message: string, now: number): void {
    const fields = new Map<string, string>();
    for (const [, name, value] of message.slice("oom-kill:".length).matchAll(/(?:^|,)(\w+)=([^,]+)/g)) {
      fields.set(name, value);
    }
    const pid = fields.get("pid");
    if (!pid) return;
    if (this.contexts.size >= MAX_CONTEXTS && !this.contexts.has(pid)) {
      const oldest = this.contexts.keys().next();
      if (!oldest.done) this.contexts.delete(oldest.value);
    }
    this.contexts.delete(pid);
    this.contexts.set(pid, { seen: now, fields });
  }

  private victimAlert(message: string): Alert | null {
    const victim = /^(Out of memory|Memory cgroup out of memory): Killed process (\d+) \((.*)\) total-vm:/.exec(message);
    if (!victim) return null;

    const [, reason, pid, name] = victim;
    const fields = this.contexts.get(pid)?.fields ?? new Map<string, string>();
    this.contexts.delete(pid);
    const cgroup = fields.get("task_memcg") || fields.get("oom_memcg");
    const cgroupLimit = reason.startsWith("Memory cgroup");
    const scope = cgroup ? scopeOf(cgroup) : cgroupLimit ? "cgroup" : "host";
    const cause = cgroupLimit ? "Cgroup memory limit" : "Host out of memory";
    let body = `${name} (PID ${pid}) was killed.\nCause: ${cause}.`;
    if (cgroup) body += `\nCgroup: ${cgroup}`;
    return [`OOM killed ${name} (${scope})`, body];
  }
}

const MARKUP_ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#x27;",
};

export function escapeMarkup(text: string): string {
  return text.replaceAll(/[&<>"']/g, (c) => MARKUP_ENTITIES[c]);
}

export function sendNotification(command: string, title: string, body: string, expireMs: number): boolean {
  process.stdout.write(`${title}: ${body}\n`);
  const result = spawnSync(
    command,
    [
      "--app-name=Memory monitor",
      "--urgency=critical",
      "--icon=dialog-warning",
      `--expire-time=${expireMs}`,
      "--",
      title,
      escapeMarkup(body),
    ],
    { stdio: "inherit", timeout: 5000 },
  );
  if (result.error || result.status !== 0) {
    process.stderr.write(`Notification failed: ${result.error?.message ?? `exit ${result.status ?? result.signal}`}\n`);
    return false;
  }
  return true;
}

function main(): void {
  const { values } = parseArgs({
    options: {
      journalctl: { type: "string" },
      "notify-send": { type: "string" },
    },
  });
  const journalctl = values.journalctl;
  const notifySend = values["notify-send"];
  if (!journalctl || !notifySend) {
    process.stderr.write("usage: memory-notifications --journalctl PATH --notify-send PATH\n");
    process.exit(2);
  }
  const notify: Notify = (title, body, expireMs) => sendNotification(notifySend, title, body, expireMs);

  const journal = spawn(
    journalctl,
    [
      "--boot",
      "--follow",
      "--lines=0",
      "--output=json",
      "--grep=oom-kill:|[Oo]ut of memory: Killed process|Killed .* due to",
      "_TRANSPORT=kernel",
      "+",
      "_SYSTEMD_UNIT=systemd-oomd.service",
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );

  const memory = new MemoryAlert();
  const oom = new OomAlerts();
  const checkMemory = (): void => memory.check(readMemory(), notify);
  checkMemory();
  const poll = setInterval(checkMemory, POLL_MS);

  const stop = (): void => {
    clearInterval(poll);
    journal.kill("SIGTERM");
  };
  process.on("SIGTERM", () => {
    stop();
    process.exit(0);
  });

  createInterface({ input: journal.stdout }).on("line", (line) => {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch (error) {
      process.stderr.write(`Skipping unreadable journal line: ${String(error)}\n`);
      return;
    }
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return;
    const alert = oom.feed(entry as JournalEntry, performance.now() / 1000);
    if (alert) notify(alert[0], alert[1], NEVER_EXPIRE);
  });

  journal.on("exit", () => {
    stop();
    process.stderr.write("Host journal follower stopped\n");
    process.exit(1);
  });
}

if (import.meta.main) main();
