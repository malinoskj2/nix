import assert from "node:assert/strict";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { launch, shell, shellSource, temporary } from "./fixtures.mjs";

test("shell mounts of the Nix daemon socket pass the launching UID and GID", async () => {
  const scripts = (await readdir(shellSource, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sh"))
    .filter((entry) => !entry.parentPath.includes("/node/"));
  const mounts = [];
  for (const entry of scripts) {
    const text = await readFile(join(entry.parentPath, entry.name), "utf8");
    if (!text.includes("/nix/var/nix/daemon-socket:")) continue;
    mounts.push(entry.name);
    assert.match(text, /--user "\$uid:\$gid"/, entry.name);
    assert.doesNotMatch(text, /--user[ "=,\n]+(?:0|root)\b/, entry.name);
  }
  assert.deepEqual(mounts.sort(), ["agent-sandbox.sh"]);
});

test("shell entry points exit as root before reaching Docker", async (t) => {
  const root = await temporary(t);
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "id"), shell + 'case "$1" in -u|-g) echo 0;; *) echo user;; esac\n', {
    mode: 0o755,
  });
  await writeFile(join(bin, "docker"), shell + 'touch "$FIXTURE_DOCKER_MARKER"\n', { mode: 0o755 });
  const marker = join(root, "docker-ran");
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: root,
    XDG_RUNTIME_DIR: root,
    FIXTURE_DOCKER_MARKER: marker,
  };
  for (const name of ["agent-sandbox.sh", "agent-sandbox-codex-server.sh", "entrypoint.sh"]) {
    const result = await launch([process.env.UNREAL_BASH ?? "/bin/bash"], [join(shellSource, name), "true"], {
      cwd: root,
      env,
    }).done;
    assert.notEqual(result.code, 0, name);
    assert.match(result.stderr, /refusing to/, name);
    await assert.rejects(stat(marker), { code: "ENOENT" });
  }
});
