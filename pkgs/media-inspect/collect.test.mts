import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("publishes only container state and counters from Docker", () => {
  const root = mkdtempSync(join(tmpdir(), "media-inspect-"));
  try {
    const docker = join(root, "docker");
    const id = "a".repeat(64);
    writeFileSync(docker, `#!${process.execPath}
const [hostFlag, host, command, ...args] = process.argv.slice(2);
if (hostFlag !== "--host" || host !== "unix:///run/docker.sock") process.exit(2);
switch (command) {
  case "ps":
    process.stdout.write("${id}\\tdemo\\n--format\\tbad\\n");
    break;
  case "inspect":
    if (args.at(-1) !== "${id}" || !args.includes("--format")) process.exit(2);
    process.stdout.write("running\\thealthy\\t1\\t0\\tfalse\\n");
    process.stderr.write("SECRET_FROM_INSPECT");
    break;
  case "logs":
    if (args.join(" ") !== "--tail 100 -- ${id}") process.exit(2);
    process.stdout.write("WARN SECRET_FROM_STDOUT\\n");
    process.stderr.write("ERROR SECRET_FROM_STDERR\\n");
    break;
  default:
    process.exit(2);
}
`);
    chmodSync(docker, 0o755);
    const collector = process.env["MEDIA_INSPECT_COLLECTOR"];
    assert.ok(collector);
    const result = spawnSync(collector, [docker, root], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");

    const path = join(root, "status.json");
    const raw = readFileSync(path, "utf8");
    assert.doesNotMatch(raw, /SECRET|--format/u);
    const snapshot: unknown = JSON.parse(raw);
    assert.ok(snapshot !== null && typeof snapshot === "object" && "containers" in snapshot);
    assert.deepEqual(snapshot.containers, [{
      name: "demo",
      inspect: { state: "running", health: "healthy", restarts: 1, exitCode: 0, oomKilled: false },
      logs: { lines: 2, warnings: 1, errors: 1 },
    }]);

    writeFileSync(docker, `#!${process.execPath}
process.stderr.write("SECRET_ON_FAILURE");
process.exit(1);
`);
    const failed = spawnSync(collector, [docker, root], { encoding: "utf8" });
    assert.equal(failed.status, 1);
    assert.doesNotMatch(failed.stderr, /SECRET/u);
    assert.equal(readFileSync(path, "utf8"), raw);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
