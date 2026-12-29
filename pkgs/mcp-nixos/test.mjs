import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";

const [bare, ...configured] = process.argv.slice(2);

async function flakeInputs(command) {
  const flake = mkdtempSync(join(tmpdir(), "flake-"));
  writeFileSync(join(flake, "flake.nix"), "{ outputs = _: { }; }");
  const ran = join(flake, "nix-ran");
  const server = spawn(command, { cwd: flake, env: { ...process.env, NIX_RAN: ran }, stdio: ["pipe", "pipe", "inherit"] });
  const replies = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
  const send = message => server.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const reply = async id => {
    for (;;) {
      const { value, done } = await replies.next();
      assert(!done, "the server left before replying");
      const message = JSON.parse(value);
      if (message.id === id) return message;
    }
  };

  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
  await reply(1);
  send({ method: "notifications/initialized" });
  const answers = [];
  for (const [index, source] of [undefined, flake].entries()) {
    const id = index + 2;
    send({ id, method: "tools/call", params: { name: "nix", arguments: { action: "flake-inputs", ...(source && { source }) } } });
    answers.push(JSON.stringify((await reply(id)).result));
  }
  server.stdin.end();

  return { answers, nixRan: existsSync(ran) };
}

test("the server as nixpkgs ships it runs Nix for flake-inputs", async () => {
  assert.equal((await flakeInputs(bare)).nixRan, true);
});

for (const command of configured) {
  test("the configured server can't reach Nix", async () => {
    const { answers, nixRan } = await flakeInputs(command);
    assert.equal(nixRan, false);
    for (const answer of answers) assert.match(answer, /NIX_NOT_FOUND/);
  });
}
