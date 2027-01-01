import { execFile } from "node:child_process";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const maxContainers = 128;
const logTail = 100;
const namePattern = /^[a-zA-Z0-9][\w.-]{0,127}$/u;
const idPattern = /^[a-f0-9]{64}$/u;
const states = new Set(["created", "running", "paused", "restarting", "removing", "exited", "dead"]);
const healthStates = new Set(["starting", "healthy", "unhealthy"]);
const logLevelPattern = /^\s*(?:\d{4}-\d{2}-\d{2}T\S+\s+)?(?:\[|level=)?(fatal|error|warn(?:ing)?)\b/iu;

async function docker(dockerPath: string, args: readonly string[]) {
  try {
    const { stdout, stderr } = await execute(dockerPath, ["--host", "unix:///run/docker.sock", ...args], {
      env: { PATH: "/var/empty", HOME: "/var/empty" },
      timeout: 2_000,
      maxBuffer: 256 * 1024,
      killSignal: "SIGKILL",
    });
    return { kind: "collected", stdout, stderr } as const;
  } catch {
    return { kind: "unavailable" } as const;
  }
}

function parseContainer(line: string) {
  const [id = "", name = ""] = line.split("\t");
  return idPattern.test(id) && namePattern.test(name) ? { id, name } : undefined;
}

function countValue(value: string) {
  const parsed = Number(value);
  return /^-?\d+$/u.test(value) && Number.isSafeInteger(parsed) ? parsed : null;
}

async function inspectContainer(dockerPath: string, id: string) {
  const fields = [
    "{{.State.Status}}",
    "{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}",
    "{{.RestartCount}}",
    "{{.State.ExitCode}}",
    "{{.State.OOMKilled}}",
  ];
  const result = await docker(dockerPath, [
    "inspect", "--type", "container", "--format", fields.join("\t"), "--", id,
  ]);
  if (result.kind === "unavailable") return null;

  const [state = "", health = "", restarts = "", exitCode = "", oom = ""] = result.stdout.trimEnd().split("\t");
  return {
    state: states.has(state) ? state : null,
    health: healthStates.has(health) ? health : null,
    restarts: countValue(restarts),
    exitCode: countValue(exitCode),
    oomKilled: oom === "true" ? true : oom === "false" ? false : null,
  };
}

async function summarizeLogs(dockerPath: string, id: string) {
  const result = await docker(dockerPath, ["logs", "--tail", String(logTail), "--", id]);
  if (result.kind === "unavailable") return null;

  const summary = { lines: 0, warnings: 0, errors: 0 };
  // Container stderr is data too. Release only counters, never message text.
  for (const line of [...result.stdout.split("\n"), ...result.stderr.split("\n")]) {
    if (line === "") continue;
    summary.lines += 1;
    const level = logLevelPattern.exec(line)?.[1]?.toLowerCase();
    if (level === "error" || level === "fatal") summary.errors += 1;
    if (level === "warn" || level === "warning") summary.warnings += 1;
  }
  return summary;
}

async function readContainer(dockerPath: string, container: { readonly name: string; readonly id: string }) {
  const [inspect, logs] = await Promise.all([
    inspectContainer(dockerPath, container.id),
    summarizeLogs(dockerPath, container.id),
  ]);
  return { name: container.name, inspect, logs };
}

async function publish(dockerPath: string, destination: string) {
  const capturedAt = new Date().toISOString().replace(/\.\d{3}Z$/u, "Z");
  const result = await docker(dockerPath, [
    "ps", "--no-trunc", "--last", String(maxContainers), "--format", "{{.ID}}\t{{.Names}}",
  ]);
  if (result.kind === "unavailable") throw new Error("cannot list containers");

  const listed = result.stdout.split("\n").slice(0, maxContainers)
    .map(parseContainer).filter((container) => container !== undefined);
  const containers = [];
  for (let start = 0; start < listed.length; start += 8) {
    const batch = listed.slice(start, start + 8);
    // eslint-disable-next-line jesse/no-unbounded-promise-all -- each batch has at most eight containers.
    containers.push(...await Promise.all(batch.map((container) => readContainer(dockerPath, container))));
  }

  const staging = await mkdtemp(join(destination, ".snapshot-"));
  try {
    const snapshot = join(staging, "status.json");
    await writeFile(snapshot, JSON.stringify({ capturedAt, containers }), { mode: 0o444, flag: "wx" });
    await rename(snapshot, join(destination, "status.json"));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

const [, , dockerPath, destination] = process.argv;
if (!dockerPath?.startsWith("/") || !destination?.startsWith("/")) {
  process.stderr.write("Usage: media-inspect-collect DOCKER_PATH SNAPSHOT_DIRECTORY\n");
  process.exitCode = 2;
} else {
  try {
    await publish(dockerPath, destination);
  } catch {
    process.stderr.write("media-inspect: could not collect or publish snapshot\n");
    process.exitCode = 1;
  }
}
