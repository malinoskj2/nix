import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const run = (stderr: string, status: number, log = "") => {
  const bin = mkdtempSync(join(tmpdir(), "nix-annotate-"));
  writeFileSync(join(bin, "stderr"), stderr);
  writeFileSync(join(bin, "log"), log);
  writeFileSync(
    join(bin, "nix"),
    `#!${process.env["TEST_SHELL"] ?? "/bin/sh"}
if [ "$1" = log ]; then while IFS= read -r l; do printf '%s\\n' "$l"; done <"${bin}/log"; exit; fi
while IFS= read -r l; do printf '%s\\n' "$l"; done <"${bin}/stderr" >&2
exit ${status}
`,
    { mode: 0o755 },
  );
  const result = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "nix-annotate.ts"), "build", ".#x"],
    { encoding: "utf8", env: { ...process.env, PATH: bin } },
  );
  return {
    ...result,
    annotations: result.stdout.split("\n").filter((line) => line.startsWith("::error")),
  };
};

const drv = (name: string) => `/nix/store/${"a".repeat(32)}-${name}.drv`;
const failed = (name: string, reason = "builder failed with exit code 1.") =>
  `error: Cannot build '${drv(name)}'.\n       Reason: ${reason}\n       Output paths:\n         /nix/store/out\n       Last 1 log lines:\n       > repeated\n`;

test("success prints no annotation", () => {
  const result = run("building\n", 0);
  assert.equal(result.status, 0);
  assert.deepEqual(result.annotations, []);
});

test("each failed derivation is named with its log, its dependents are not", () => {
  const log = Array.from({ length: 90 }, (_, i) => `line ${i} 100%`).join("\n");
  const result = run(
    `one> error: from a build\n${failed("one")}${failed("two")}${failed("top", "2 dependencies failed.")}`,
    1,
    `${log}\n`,
  );
  assert.equal(result.status, 1);
  assert.equal(result.annotations.length, 2);
  assert.match(result.annotations[0] ?? "", /^::error title=one::.*line 30 100%25%0A.*line 89/);
  assert.doesNotMatch(result.annotations[0] ?? "", /line 29 |repeated/);
  assert.match(result.annotations[1] ?? "", /^::error title=two::/);
  assert.match(result.stderr, /from a build/);
});

test("without a readable build log, Nix's own copy of its end is kept", () => {
  const { annotations } = run(failed("one"), 1);
  assert.match(annotations[0] ?? "", /title=one::error: Cannot build.*> repeated$/);
});

test("a hash mismatch keeps Nix's own message", () => {
  const { annotations } = run(
    `error: hash mismatch in fixed-output derivation '${drv("src")}':\n         specified: x\n            got:    y\n`,
    102,
  );
  assert.match(annotations[0] ?? "", /title=src::error: hash mismatch.*got: {4}y/);
});

test("more failures than the runner shows are listed in the last annotation", () => {
  const { annotations } = run(Array.from({ length: 12 }, (_, i) => failed(`d${i}`)).join(""), 1);
  assert.equal(annotations.length, 10);
  assert.match(annotations[9] ?? "", /title=3 more failed derivations::d9%0Ad10%0Ad11$/);
});

test("an evaluation error keeps the end of its trace", () => {
  const trace = Array.from({ length: 60 }, (_, i) => `       … frame ${i}`).join("\n");
  const { annotations } = run(`error:\n${trace}\n\n       error: path is not valid\n`, 1);
  assert.equal(annotations.length, 1);
  assert.match(annotations[0] ?? "", /title=nix build .#x failed::.*error: path is not valid$/);
});

test("long messages keep their end, without tokens or colors", () => {
  const { annotations } = run(
    failed("one"),
    1,
    `${"y".repeat(9000)}\n${`${"x".repeat(200)}\n`.repeat(30)}\u001b[31mghs_abc123\u001b[0m\naccess-tokens = github.com=abc\nend\n`,
  );
  const message = (annotations[0] ?? "").replace("::error title=one::", "").replaceAll("%0A", "\n");
  assert.equal(message.length, 4000);
  assert.doesNotMatch(message, /y/);
  assert.ok(message.endsWith("\n***\naccess-tokens = ***\nend"));
});
