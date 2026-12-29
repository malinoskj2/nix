import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const IETS = process.env["IETS"] ?? "iets";

const COMMANDS = [
  { name: "iets eval", args: ["eval", "--no-cache", "--raw"], impure: ["--impure"], pure: ["--pure-eval"] },
  { name: "nix eval", args: ["nix", "eval", "--raw"], impure: ["--impure"], pure: ["--pure-eval"] },
  { name: "nix-instantiate", args: ["nix-instantiate", "--eval", "--raw"], impure: [], pure: ["--pure-eval"] },
];

const requests: string[] = [];
const server = createServer((request, response) => {
  requests.push(request.url ?? "");
  response.end("fetched");
});

let root: string;
let allowed: string;
let origin: string;
let rev: string;
let homes = 0;

before(async () => {
  root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "iets-restrict-")));
  allowed = join(root, "allowed");
  const repo = join(allowed, "repo");
  await fs.mkdir(join(allowed, "linked"), { recursive: true });
  await fs.mkdir(repo);
  await fs.writeFile(join(allowed, "file"), "inside");
  await fs.writeFile(join(root, "secret"), "outside");
  await fs.writeFile(join(root, "secret.nix"), '"outside"');
  await fs.symlink(join(root, "secret"), join(allowed, "link"));
  await fs.symlink(join(root, "secret.nix"), join(allowed, "linked/default.nix"));
  await fs.writeFile(join(repo, "file"), "committed");
  const git = (...args: string[]) =>
    run("git", ["-C", repo, "-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
  await git("init", "--quiet", "--initial-branch=main");
  await git("add", "file");
  await git("commit", "--quiet", "--message", "one");
  rev = (await git("rev-parse", "HEAD")).stdout.trim();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.close();
  await fs.rm(root, { recursive: true, force: true });
});

beforeEach(() => {
  requests.length = 0;
});

type Result = { ok: boolean; stdout: string; stderr: string };

async function evaluate(args: string[], expression: string, nixConfig?: string): Promise<Result> {
  // A home of its own keeps one run's caches from answering for another.
  const home = join(root, `home-${homes++}`);
  await fs.mkdir(home);
  const env = {
    ...process.env,
    HOME: home,
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_CONFIG_HOME: join(home, "config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    IETS_NIX_FALLBACK: "never",
    NIX_USER_CONF_FILES: "",
    NIX_CONFIG: nixConfig,
    NIX_PATH: undefined,
  };
  try {
    const { stdout, stderr } = await run(IETS, [...args, "--expr", expression], { cwd: allowed, env });
    return { ok: true, stdout: stdout.trimEnd(), stderr };
  } catch (error) {
    const { code, stdout, stderr } = error as { code?: unknown; stdout: string; stderr: string };
    if (typeof code !== "number") throw error;
    return { ok: false, stdout, stderr };
  }
}

function assertPrints(result: Result, text: string): void {
  assert.ok(result.ok, result.stderr);
  assert.equal(result.stdout, text);
}

function assertRefused(result: Result, mode: "restricted mode" | "pure evaluation mode"): void {
  assert.ok(!result.ok, `evaluated to ${result.stdout}`);
  assert.match(result.stderr, new RegExp(`is forbidden in ${mode}`));
  assert.deepEqual(requests, []);
}

const readUrl = (url: string) => `builtins.readFile (builtins.fetchurl "${url}")`;
const readRepo = () =>
  `builtins.readFile "\${builtins.fetchGit { url = "file://${allowed}/repo"; ref = "main"; rev = "${rev}"; }}/file"`;

for (const { name, args, impure, pure } of COMMANDS) {
  describe(name, () => {
    const restricted = (expression: string, ...uris: string[]) =>
      evaluate(
        [...args, ...impure, "-I", allowed, "--option", "restrict-eval", "true", "--option", "allowed-uris", uris.join(" ")],
        expression,
      );

    test("the fixtures are readable without restricted evaluation", async () => {
      assertPrints(await evaluate([...args, ...impure], `builtins.readFile ${root}/secret`), "outside");
      assertPrints(await evaluate([...args, ...impure], `import ${allowed}/linked`), "outside");
      assertPrints(await evaluate([...args, ...impure], readRepo()), "committed");
      assertPrints(await evaluate([...args, ...impure], readUrl(`${origin}/other/file`)), "fetched");
      assert.deepEqual(requests, ["/other/file"]);
    });

    test("a path under -I is readable and one outside it is refused", async () => {
      assertPrints(await restricted(`builtins.readFile ${allowed}/file`), "inside");
      assertRefused(await restricted(`builtins.readFile ${root}/secret`), "restricted mode");
    });

    test("a link under -I does not lead out of it", async () => {
      assertRefused(await restricted(`builtins.readFile ${allowed}/link`), "restricted mode");
      assertRefused(await restricted(`import ${allowed}/linked`), "restricted mode");
    });

    test("a URI that allowed-uris lacks is refused without a request", async () => {
      for (const expression of [
        readUrl(`${origin}/other/file`),
        `builtins.fetchTarball "${origin}/other/a.tar.gz"`,
        `builtins.fetchTree { type = "tarball"; url = "${origin}/other/a.tar.gz"; }`,
        `builtins.fetchGit "${origin}/other/repo"`,
      ]) {
        assertRefused(await restricted(expression, `${origin}/allowed`), "restricted mode");
      }
    });

    test("an allowed-uris entry permits what is below it", async () => {
      assertPrints(await restricted(readUrl(`${origin}/allowed/file`), `${origin}/allowed`), "fetched");
      assert.deepEqual(requests, ["/allowed/file"]);
    });

    test("an allowed-uris entry is not a plain string prefix", async () => {
      for (const path of ["allowed-not/file", "allowed.evil/file", "allowed/../other/file", "allowed/%2e%2e/other/file"]) {
        assertRefused(await restricted(readUrl(`${origin}/${path}`), `${origin}/allowed`), "restricted mode");
      }
    });

    test("a local repository under -I needs an allowed-uris entry", async () => {
      assertRefused(await restricted(readRepo()), "restricted mode");
      assertPrints(await restricted(readRepo(), `git+file://${allowed}`), "committed");
    });

    test("restrict-eval applies from NIX_CONFIG", async () => {
      const read = `builtins.readFile ${root}/secret`;
      assertRefused(await evaluate([...args, ...impure], read, "restrict-eval = true"), "restricted mode");
    });

    test("pure evaluation reads neither outside the project nor another repository", async () => {
      assertRefused(await evaluate([...args, ...pure], `builtins.readFile ${root}/secret`), "pure evaluation mode");
      assertRefused(await evaluate([...args, ...pure], readRepo()), "pure evaluation mode");
    });
  });
}
