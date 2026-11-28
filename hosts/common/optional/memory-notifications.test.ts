import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  GIB,
  MAX_CONTEXTS,
  MemoryAlert,
  OomAlerts,
  escapeMarkup,
  readMemory,
  sendNotification,
  type JournalEntry,
  type MemoryFields,
  type Notify,
} from "./memory-notifications.ts";

function memory(used: number, total = 100): MemoryFields {
  return {
    MemTotal: total * GIB,
    MemAvailable: (total - used) * GIB,
    SwapTotal: 32 * GIB,
    SwapFree: 31 * GIB,
  };
}

function recorder(results: boolean[] = []): Notify & { calls: number } {
  const notify = Object.assign(
    (): boolean => {
      const result = results[notify.calls] ?? true;
      notify.calls += 1;
      return result;
    },
    { calls: 0 },
  );
  return notify;
}

const kernel = (message: unknown): JournalEntry => ({ _TRANSPORT: "kernel", MESSAGE: message });

const context = (pid: number, cgroup: string): JournalEntry =>
  kernel(
    `oom-kill:constraint=CONSTRAINT_MEMCG,nodemask=(null),cpuset=/,mems_allowed=0,oom_memcg=${cgroup},` +
      `task_memcg=${cgroup},task=python3,pid=${pid},uid=1000`,
  );

const victim = (pid: number, reason = "Memory cgroup out of memory"): JournalEntry =>
  kernel(
    `${reason}: Killed process ${pid} (python3) total-vm:123456kB, anon-rss:100000kB, file-rss:0kB, ` +
      "shmem-rss:0kB, UID:1000 pgtables:100kB oom_score_adj:0",
  );

function feed(alerts: OomAlerts, entry: JournalEntry, now: number): readonly [string, string] {
  const alert = alerts.feed(entry, now);
  assert.ok(alert);
  return alert;
}

test("threshold hysteresis and rearm", () => {
  const alert = new MemoryAlert();
  const notify = recorder();
  for (const used of [90, 90.1, 91, 86, 89.5]) alert.check(memory(used), notify);
  assert.equal(notify.calls, 1);
  alert.check(memory(85), notify);
  alert.check(memory(91), notify);
  assert.equal(notify.calls, 2);
});

test("threshold scales with total memory", () => {
  const notify = recorder();
  new MemoryAlert().check(memory(36, 94), notify);
  new MemoryAlert().check(memory(80, 94), notify);
  assert.equal(notify.calls, 0);
  new MemoryAlert().check(memory(29, 32), notify);
  assert.equal(notify.calls, 1);
});

test("failed delivery is retried", () => {
  const alert = new MemoryAlert();
  const notify = recorder([false, true]);
  alert.check(memory(91), notify);
  alert.check(memory(91), notify);
  assert.equal(notify.calls, 2);
});

test("available memory is used instead of free memory", () => {
  const path = join(mkdtempSync(join(tmpdir(), "meminfo-")), "meminfo");
  writeFileSync(
    path,
    "MemTotal: 33554432 kB\nMemAvailable: 8388608 kB\nMemFree: 1048576 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n",
  );
  const fields = readMemory(path);
  assert.equal(fields.MemAvailable, 8 * GIB);
  const notify = recorder();
  new MemoryAlert().check(fields, notify);
  assert.equal(notify.calls, 0);
});

test("low memory alert text", () => {
  let seen: [string, string, number] | undefined;
  new MemoryAlert().check(memory(91), (title, body, expireMs) => {
    seen = [title, body, expireMs];
    return true;
  });
  assert.deepEqual(seen, [
    "Low memory: under 10% of RAM available",
    "RAM: 9.0 GiB available, 91.0 / 100.0 GiB used.\nSwap: 1.0 / 32.0 GiB used.\n" +
      "Another alert is enabled once 15% of RAM is available.",
    10_000,
  ]);
});

test("overlapping host and sandbox kills match the victim", () => {
  const alerts = new OomAlerts();
  const sandbox = "/agent-sandbox.slice/docker-abc.scope";
  const host = "/system.slice/nix-daemon.service";
  assert.equal(alerts.feed(context(42, sandbox), 1), null);
  assert.equal(alerts.feed(context(43, host), 2), null);
  let [title, body] = feed(alerts, victim(42), 3);
  assert.match(title, /sandbox/);
  assert.ok(body.includes(sandbox));
  assert.match(body, /Cgroup memory limit/);
  [title, body] = feed(alerts, victim(43), 4);
  assert.match(title, /host/);
  assert.ok(body.includes(host));
});

test("global OOM can kill a sandbox process", () => {
  const alerts = new OomAlerts();
  alerts.feed(context(42, "/agent-sandbox.slice/docker-abc.scope"), 1);
  const [title, body] = feed(alerts, victim(42, "Out of memory"), 2);
  assert.match(title, /sandbox/);
  assert.match(body, /Host out of memory/);
});

test("missing or expired context still reports the kill", () => {
  const alerts = new OomAlerts();
  alerts.feed(context(42, "/agent-sandbox.slice/docker-old.scope"), 1);
  let [title, body] = feed(alerts, victim(42, "Out of memory"), 32);
  assert.match(title, /host/);
  assert.doesNotMatch(body, /docker-old/);
  [title, body] = feed(alerts, victim(43), 33);
  assert.match(title, /cgroup/);
  assert.match(body, /PID 43/);
});

test("oomd memory pressure and swap kills", () => {
  const alerts = new OomAlerts();
  for (const [cgroup, scope] of [
    ["/agent-sandbox.slice", "sandbox"],
    ["/user.slice/user-1000.slice/app.scope", "host"],
  ]) {
    for (const reason of ["memory pressure", "memory used and swap used"]) {
      const message = `Killed ${cgroup} due to ${reason} being too high`;
      const [title, body] = feed(alerts, { _SYSTEMD_UNIT: "systemd-oomd.service", MESSAGE: message }, 1);
      assert.ok(title.includes(scope));
      assert.equal(body, message);
    }
  }
});

test("non-kills and untrusted messages do not alert", () => {
  const alerts = new OomAlerts();
  for (const entry of [
    kernel("python3 invoked oom-killer: gfp_mask=0x0"),
    kernel("oom_reaper: reaped process 42 (python3)"),
    { MESSAGE: victim(42).MESSAGE },
    kernel([98, 97, 100]),
    { _SYSTEMD_UNIT: "systemd-oomd.service", MESSAGE: "Failed to kill any cgroups based on swap" },
  ]) {
    assert.equal(alerts.feed(entry, 1), null);
  }
});

test("context storage is bounded", () => {
  const alerts = new OomAlerts();
  for (let pid = 0; pid < 200; pid += 1) alerts.feed(context(pid, "/agent-sandbox.slice"), 1);
  assert.equal(alerts.contexts.size, MAX_CONTEXTS);
});

test("bodies are escaped for notification markup", () => {
  assert.equal(escapeMarkup(`a<b>&"c'`), "a&lt;b&gt;&amp;&quot;c&#x27;");
});

function fakeNotifySend(status: number): { command: string; argsFile: string } {
  const directory = mkdtempSync(join(tmpdir(), "notify-send-"));
  const command = join(directory, "notify-send");
  const argsFile = join(directory, "args");
  writeFileSync(command, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\nexit ${status}\n`);
  chmodSync(command, 0o755);
  return { command, argsFile };
}

test("critical notification escapes markup without a shell", () => {
  const { command, argsFile } = fakeNotifySend(0);
  assert.equal(sendNotification(command, "OOM", "<python>&; echo $HOME", 0), true);
  const args = readFileSync(argsFile, "utf8").trimEnd().split("\n");
  assert.ok(args.includes("--urgency=critical"));
  assert.ok(args.includes("--expire-time=0"));
  assert.equal(args.at(-1), "&lt;python&gt;&amp;; echo $HOME");
});

test("failed notification is reported without stopping the monitor", () => {
  assert.equal(sendNotification(fakeNotifySend(1).command, "OOM", "python", 0), false);
  assert.equal(sendNotification("/nonexistent/notify-send", "OOM", "python", 0), false);
});
