import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import type { TestContext } from "node:test";

const TOKEN = "fixture-installation-token";
const TEST_SERVER = process.env["AGENT_GITHUB_TEST_PUSH_SERVER"] ?? "";

interface ApiCall {
  readonly method: string | undefined;
  readonly path: string | undefined;
  readonly body: unknown;
  readonly auth: string | undefined;
  readonly contentType: string | undefined;
  readonly userAgent?: string | undefined;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: {
      PATH: process.env["PATH"],
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function fixtureKey() {
  return generateKeyPairSync("rsa", { modulusLength: 2048 });
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "agent-push-test-"));
  const calls: ApiCall[] = [];
  const logs: string[] = [];
  let defaultBranch: string | undefined = "trunk";
  let workflowsGranted = true;
  const work = join(root, "work");
  const remote = join(root, "github", "owner", "repo.git");
  const socket = join(root, "agent", "tohru", "push.sock");
  const config = join(root, "github.json");
  const keyFile = join(root, "app.pem");
  const clone = join(root, "clone");
  const keys = fixtureKey();
  t.after(async () => rm(root, { recursive: true, force: true }));

  let port = 0;
  let lfsVerify: "credentials" | "authenticated" | "forbidden" = "credentials";
  const lfsStore = join(root, "lfs-store");
  mkdirSync(lfsStore, { recursive: true });
  const serve = createServer((request, response) => {
    const parts: Buffer[] = [];
    request.on("data", (chunk: Buffer) => { parts.push(chunk); });
    request.on("end", () => {
      const { method, url: path = "" } = request;
      const auth = request.headers.authorization;
      const raw = Buffer.concat(parts);
      if (path.startsWith("/lfs-store/")) {
        const oid = path.slice("/lfs-store/".length);
        calls.push({ method, path, auth, body: { bytes: raw.length }, contentType: request.headers["content-type"], userAgent: request.headers["user-agent"] });
        if (createHash("sha256").update(raw).digest("hex") !== oid) {
          response.writeHead(422).end();
          return;
        }
        writeFileSync(join(lfsStore, oid), raw);
        response.writeHead(200).end();
        return;
      }
      const body: unknown = raw.length > 0 ? JSON.parse(raw.toString("utf8")) : null;
      calls.push({ method, path, auth, body, contentType: request.headers["content-type"], userAgent: request.headers["user-agent"] });
      if (path.startsWith("/lfs-verify/")) {
        // Like GitHub's verify callback: no credentials in the action, so the client brings its own.
        const basic = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`;
        const allowed = lfsVerify === "authenticated" ? auth === undefined
          : lfsVerify === "credentials" && auth === basic && request.headers["user-agent"] !== undefined;
        if (!allowed) {
          response.writeHead(403, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ message: "Forbidden by fixture" }));
          return;
        }
        response.writeHead(existsSync(join(lfsStore, path.slice("/lfs-verify/".length))) ? 200 : 404).end();
      } else if (path.endsWith("/info/lfs/objects/batch")) {
        const objects = (body as { objects: { oid: string; size: number }[] }).objects.map(({ oid, size }) => (
          existsSync(join(lfsStore, oid)) ? { oid, size } : {
            oid, size, ...(lfsVerify === "authenticated" ? { authenticated: true } : {}), actions: {
              upload: { href: `http://127.0.0.1:${port}/lfs-store/${oid}`, header: { Authorization: "RemoteAuth upload" } },
              verify: { href: `http://127.0.0.1:${port}/lfs-verify/${oid}`, header: { Accept: "application/vnd.git-lfs+json" } },
            },
          }));
        response.writeHead(200, { "Content-Type": "application/vnd.git-lfs+json" });
        response.end(JSON.stringify({ transfer: "basic", objects }));
      } else if (method === "POST") {
        const requested = (body as { permissions: Record<string, string> }).permissions;
        if (requested["workflows"] !== undefined && !workflowsGranted) {
          response.writeHead(422, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ message: "The permissions requested are not granted to this installation." }));
          return;
        }
        response.writeHead(201, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ token: TOKEN, permissions: requested }));
      } else if (method === "GET") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ default_branch: defaultBranch }));
      } else {
        response.writeHead(204).end();
      }
    });
  });
  serve.listen(0, "127.0.0.1");
  await once(serve, "listening");
  const address = serve.address();
  assert(address !== null && typeof address !== "string");
  port = address.port;
  t.after(() => { serve.close(); });

  function configure(override: Record<string, unknown> = {}): void {
    const { appId = 1, installationId = 2, keyFile: key = keyFile, ...rest } = override;
    writeFileSync(config, JSON.stringify({
      bots: { tohru: { appId, installationId, keyFile: key, repos: ["owner/repo", "malinoskj2/nix"] } },
      clones: Object.fromEntries(["owner/repo", "owner/other", "malinoskj2/nix"].map((repo) => [repo, clone])),
      protectedBranches: ["main", "master"],
      api: `http://127.0.0.1:${port}`,
      gitBase: `file://${root}/github`,
      lfsBase: `http://127.0.0.1:${port}/lfs`,
      ...rest,
    }));
  }

  function commit(name: string, content: string): string {
    mkdirSync(dirname(join(work, name)), { recursive: true });
    writeFileSync(join(work, name), content);
    git(work, "add", name);
    git(work, "commit", "--quiet", "-m", `change ${name}`);
    return git(work, "rev-parse", "HEAD");
  }

  function branch(name: string): void {
    git(work, "checkout", "--quiet", "-B", name, "trunk");
  }

  function remoteHead(name: string): string {
    return git(remote, "for-each-ref", "--format=%(objectname)", `refs/heads/${name}`);
  }

  function localPush(): void {
    git(work, "push", "--quiet", remote, "trunk");
  }

  const env = {
    PATH: process.env["PATH"],
    HOME: root,
    TMPDIR: root,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    AGENT_PUSH_SOCKET: socket,
    HTTP_PROXY: "http://127.0.0.1:1",
    NO_PROXY: "127.0.0.1",
  };

  async function client(args: readonly string[] = [], override: NodeJS.ProcessEnv = {}) {
    return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      execFile("ghbot-push", args, {
        cwd: work, env: { ...env, ...override }, timeout: 60_000, encoding: "utf8",
      }, (error, stdout, stderr) => {
        if (error === null) resolve({ code: 0, stdout, stderr });
        else if (typeof error.code === "number") resolve({ code: error.code, stdout, stderr });
        else reject(new Error("ghbot-push fixture did not exit normally", { cause: error }));
      });
    });
  }

  async function raw(data: string | Buffer, mode: "end" | "keep-open" = "end") {
    const connection = createConnection({ path: socket, allowHalfOpen: true });
    connection.setTimeout(30_000, () => { connection.destroy(new Error("fixture socket timed out")); });
    if (mode === "keep-open") connection.write(data);
    else connection.end(data);

    try {
      const parts: Buffer[] = [];
      for await (const chunk of connection as AsyncIterable<Buffer>) parts.push(chunk);
      const reply: unknown = JSON.parse(Buffer.concat(parts).toString("utf8"));
      assert(reply !== null && typeof reply === "object" && "ok" in reply);
      return reply;
    } finally {
      connection.destroy();
    }
  }

  async function start() {
    await writeFile(keyFile, keys.privateKey.export({ format: "pem", type: "pkcs1" }));
    await mkdir(join(root, "github", "owner"), { recursive: true });
    git(root, "init", "--bare", "--quiet", "--initial-branch=trunk", remote);
    git(remote, "config", "uploadpack.allowFilter", "true");
    git(root, "init", "--quiet", "--initial-branch=trunk", work);
    commit("README", "hello\n");
    localPush();
    git(work, "remote", "add", "origin", "https://github.com/owner/repo.git");
    git(root, "init", "--quiet", clone);
    git(clone, "config", "--local", "agent.github", "true");
    configure({ appId: null });

    const server = spawn("mdwe-exec", [process.execPath, "--jitless", TEST_SERVER, root, config], { env, stdio: ["ignore", "pipe", "pipe"] });
    const stopped = once(server, "exit");
    const lines = createInterface({ input: server.stdout });
    lines.on("line", (line) => { logs.push(line); });
    server.stderr.setEncoding("utf8").on("data", (chunk: string) => { logs.push(chunk); });
    t.after(async () => {
      server.kill();
      await stopped;
      lines.close();
    });
    return Promise.race([once(lines, "line"), stopped.then(() => assert.fail(logs.join("\n")))]);
  }

  await start();
  function omitDefaultBranch(): void {
    defaultBranch = undefined;
  }

  function grantWorkflows(granted: boolean): void {
    workflowsGranted = granted;
  }

  // Writes the object where git-lfs keeps it and commits its pointer, without git-lfs.
  function commitLfs(name: string, content: Buffer | string, options: { readonly store?: boolean } = {}): { oid: string; tip: string } {
    const data = Buffer.from(content);
    const oid = createHash("sha256").update(data).digest("hex");
    if (options.store !== false) {
      const path = join(work, ".git", "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4), oid);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, data);
    }
    const tip = commit(name, `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${data.length}\n`);
    return { oid, tip };
  }

  function verifyLfs(mode: typeof lfsVerify): void {
    lfsVerify = mode;
  }

  return { branch, calls, commitLfs, lfsStore, verifyLfs, client, grantWorkflows, commit, configure, keys, localPush, logs, omitDefaultBranch, raw, remote, remoteHead, root, socket, work };
}

function fakeToken(): string {
  const suffix = randomBytes(27).toString("base64").replaceAll("+", "A").replaceAll("/", "B");
  return `ghp_${suffix}`;
}

await test("push server and installed client", { timeout: 600_000 }, async (t) => {
  const f = await fixture(t);
  assert.equal((await stat(f.socket)).mode & 0o777, 0o660);

  async function scenario(name: string, run: () => Promise<void>): Promise<void> {
    await t.test(name, async () => {
      f.configure();
      f.calls.length = 0;
      git(f.work, "checkout", "--quiet", "trunk");
      await run();
    });
  }

  await scenario("an unconfigured App fails closed with setup instructions", async () => {
    f.configure({ appId: null });
    f.branch("feature-a");
    const result = await f.client();
    assert.equal(result.code, 1);
    assert.match(result.stderr, /isn't set up yet/);
    f.configure({ keyFile: join(f.root, "absent.pem") });
    assert.match((await f.client()).stderr, /secret add/);
    assert.equal(f.calls.length, 0);
  });

  await scenario("new branch uses a scoped GitHub App token and revokes it", async () => {
    f.branch("feature-b");
    const tip = f.commit("b.txt", "b\n");

    const hook = join(f.remote, "hooks", "pre-receive");
    const marker = join(f.remote, "hook-ran");
    await writeFile(hook, "#!/bin/sh\n: >hook-ran\n", { mode: 0o700 });

    const result = await f.client();
    assert.equal(result.code, 0, result.stderr);
    assert.equal(f.remoteHead("feature-b"), tip);
    assert((await stat(marker)).isFile());
    const minted = f.calls.filter((entry) => entry.method === "POST");
    assert.equal(minted.length, 2);
    for (const entry of minted) {
      assert.equal(entry.path, "/app/installations/2/access_tokens");
      assert.equal(entry.contentType, "application/json");
      assert.deepEqual(entry.body, { repositories: ["repo"], permissions: { contents: "write" } });
      const [header, claims, signature] = entry.auth?.replace(/^Bearer /, "").split(".") ?? [];
      assert(header !== undefined && claims !== undefined && signature !== undefined && entry.auth?.startsWith("Bearer "));
      assert(verify("sha256", Buffer.from(`${header}.${claims}`), f.keys.publicKey, Buffer.from(signature, "base64url")));
    }
    const revoked = f.calls.filter((entry) => entry.method === "DELETE");
    assert.equal(revoked.length, minted.length);
    assert(revoked.every((entry) => entry.path === "/installation/token" && entry.auth === `token ${TOKEN}`));
    assert(!f.logs.join("\n").includes(TOKEN));

    const alreadyPushed = await f.client();
    assert.equal(alreadyPushed.code, 0, alreadyPushed.stderr);
    assert.match(alreadyPushed.stdout, /is already at/);
  });

  await scenario("a workflow change pushes with a workflows: write token", async () => {
    f.branch("feature-wf");
    f.commit("docs.txt", "docs\n");
    const tip = f.commit(".github/workflows/ci.yml", "on: push\n");
    const result = await f.client();
    assert.equal(result.code, 0, result.stderr);
    assert.equal(f.remoteHead("feature-wf"), tip);
    const minted = f.calls.filter((entry) => entry.method === "POST").map((entry) => entry.body);
    assert.deepEqual(minted, [
      { repositories: ["repo"], permissions: { contents: "write" } },
      { repositories: ["repo"], permissions: { contents: "write" } },
      { repositories: ["repo"], permissions: { contents: "write", workflows: "write" } },
    ]);
    assert.equal(f.calls.filter((entry) => entry.method === "DELETE").length, minted.length);
    assert.match(f.logs.join("\n"), /"workflows":true/);

    f.calls.length = 0;
    const after = f.commit("other.txt", "other\n");
    const followUp = await f.client();
    assert.equal(followUp.code, 0, followUp.stderr);
    assert.equal(f.remoteHead("feature-wf"), after);
    assert(f.calls.every((entry) => entry.method !== "POST"
      || JSON.stringify(entry.body) === JSON.stringify({ repositories: ["repo"], permissions: { contents: "write" } })));
  });

  await scenario("a workflow deletion without the App permission fails closed", async () => {
    f.grantWorkflows(false);
    try {
      f.branch("feature-wf-delete");
      git(f.work, "merge", "--quiet", "--ff-only", "feature-wf");
      git(f.work, "rm", "--quiet", ".github/workflows/ci.yml");
      git(f.work, "commit", "--quiet", "-m", "drop ci");
      const result = await f.client();
      assert.equal(result.code, 1);
      assert.match(result.stderr, /workflows: write/);
      assert.match(result.stderr, /Workflows permission/);
      assert.equal(f.remoteHead("feature-wf-delete"), "");
      assert.equal(f.calls.filter((entry) => entry.method === "DELETE").length, 2);
    } finally {
      f.grantWorkflows(true);
    }
  });

  await scenario("protected and default branches are refused", async () => {
    for (const name of ["main", "trunk"]) {
      f.branch(name);
      f.commit(`${name}.txt`, "x\n");
      const result = await f.client();
      assert.equal(result.code, 1);
      assert.match(result.stderr, /feature branch/);
    }
    git(f.work, "reset", "--quiet", "--hard", "HEAD~1");
    f.configure({ protectedBranches: [] });
    assert.match((await f.client(["main", "--repo", "malinoskj2/nix"])).stderr, /feature branch/);
  });

  await scenario("unlisted repositories are refused", async () => {
    f.branch("feature-c");
    f.commit("c.txt", "c\n");
    assert.match((await f.client(["--repo", "owner/other"])).stderr, /isn't in this bot's agentBroker\.github\.bots repos/);
  });

  await scenario("force pushes are refused", async () => {
    f.branch("feature-d");
    const tip = f.commit("d.txt", "d\n");
    const first = await f.client();
    assert.equal(first.code, 0, first.stderr);
    git(f.work, "reset", "--quiet", "--hard", "trunk");
    f.commit("d2.txt", "other\n");
    assert.match((await f.client()).stderr, /never force-pushes/);
    assert.equal(f.remoteHead("feature-d"), tip);
  });

  await scenario("a secret is redacted and the branch stays absent", async () => {
    f.branch("feature-e");
    const fake = fakeToken();
    f.commit("config.env", `GITHUB_TOKEN=${fake}\n`);
    const result = await f.client();
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Betterleaks/);
    assert(!result.stderr.includes(fake));
    assert.equal(f.remoteHead("feature-e"), "");
  });

  await scenario("Git LFS objects are scanned and uploaded before the branch", async () => {
    const hook = join(f.remote, "hooks", "pre-receive");
    await writeFile(hook, [
      "#!/bin/sh",
      "while read -r old new ref; do",
      '  for id in $(git rev-list --objects "$new" --not --all | cut -d" " -f1); do',
      '    oid=$(git cat-file -p "$id" 2>/dev/null | sed -n "s/^oid sha256://p")',
      `    [ -z "$oid" ] || [ -f '${f.lfsStore}'/"$oid" ] || { echo "missing LFS object $oid" >&2; exit 1; }`,
      "  done",
      "done",
      "",
    ].join("\n"), { mode: 0o700 });
    try {
      f.branch("feature-lfs");
      const image = randomBytes(4096);
      const first = f.commitLfs("art/a.bin", image);
      const result = await f.client();
      assert.equal(result.code, 0, result.stderr);
      assert.equal(f.remoteHead("feature-lfs"), first.tip);
      const batch = f.calls.filter((entry) => entry.path?.endsWith("/objects/batch"));
      assert.equal(batch.length, 1);
      assert.equal(batch[0]?.path, "/lfs/owner/repo.git/info/lfs/objects/batch");
      assert.equal(batch[0]?.auth, `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`);
      assert.deepEqual((batch[0]?.body as { objects: unknown }).objects, [{ oid: first.oid, size: 4096 }]);
      const put = f.calls.find((entry) => entry.method === "PUT");
      assert.equal(put?.auth, "RemoteAuth upload");
      assert.deepEqual(put?.body, { bytes: 4096 });
      assert.equal(put?.userAgent, "agent-push");
      const verified = f.calls.find((entry) => entry.path === `/lfs-verify/${first.oid}`);
      assert.equal(verified?.auth, `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`);
      assert.equal(verified?.userAgent, "agent-push");
      assert(!f.logs.join("\n").includes(TOKEN));

      f.calls.length = 0;
      const second = f.commitLfs("art/b.bin", randomBytes(100));
      git(f.work, "rm", "--quiet", "--cached", "art/a.bin");
      const again = f.commitLfs("art/c.bin", image);
      assert.equal(again.oid, first.oid);
      const update = await f.client();
      assert.equal(update.code, 0, update.stderr);
      assert.equal(f.remoteHead("feature-lfs"), git(f.work, "rev-parse", "HEAD"));
      assert.deepEqual(f.calls.filter((entry) => entry.method === "PUT").map((entry) => entry.path), [`/lfs-store/${second.oid}`]);

      f.calls.length = 0;
      f.verifyLfs("authenticated");
      const third = f.commitLfs("art/d.bin", randomBytes(100));
      const presigned = await f.client();
      assert.equal(presigned.code, 0, presigned.stderr);
      assert.equal(f.calls.find((entry) => entry.path === `/lfs-verify/${third.oid}`)?.auth, undefined);

      f.calls.length = 0;
      f.verifyLfs("forbidden");
      const before = f.remoteHead("feature-lfs");
      const fourth = f.commitLfs("art/e.bin", randomBytes(100));
      const refused = await f.client();
      assert.equal(refused.code, 1);
      assert.match(refused.stderr, new RegExp(`verifying LFS object ${fourth.oid} failed with 403: Forbidden by fixture`));
      assert(!refused.stderr.includes(TOKEN));
      assert.equal(f.remoteHead("feature-lfs"), before);
    } finally {
      f.verifyLfs("credentials");
      await writeFile(hook, "#!/bin/sh\n: >hook-ran\n", { mode: 0o700 });
    }
  });

  await scenario("a secret in a Git LFS object is refused before anything is uploaded", async () => {
    f.branch("feature-lfs-secret");
    const fake = fakeToken();
    f.commitLfs("secret.env", `GITHUB_TOKEN=${fake}\n`);
    const result = await f.client();
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Betterleaks found possible secrets in Git LFS objects/);
    assert(!result.stderr.includes(fake));
    assert.equal(f.remoteHead("feature-lfs-secret"), "");
    assert(!f.calls.some((entry) => entry.path?.includes("lfs")));
  });

  await scenario("an LFS object neither GitHub nor the checkout has is refused with no uploads", async () => {
    f.branch("feature-lfs-missing");
    const present = f.commitLfs("here.bin", randomBytes(64));
    const absent = f.commitLfs("gone.bin", randomBytes(64), { store: false });
    const corrupt = f.commitLfs("bad.bin", randomBytes(64));
    writeFileSync(join(f.work, ".git", "lfs", "objects", corrupt.oid.slice(0, 2), corrupt.oid.slice(2, 4), corrupt.oid), randomBytes(64));
    const result = await f.client();
    assert.equal(result.code, 1);
    assert.match(result.stderr, /lacks 2 LFS object/);
    assert(result.stderr.includes(absent.oid) && result.stderr.includes(corrupt.oid) && !result.stderr.includes(present.oid));
    assert.equal(f.remoteHead("feature-lfs-missing"), "");
    assert(f.calls.some((entry) => entry.path?.endsWith("/objects/batch")));
    assert(!f.calls.some((entry) => entry.method === "PUT" || entry.path?.startsWith("/lfs-verify/")));
    assert(!existsSync(join(f.lfsStore, present.oid)));
  });

  await scenario("the broker uploads only received LFS objects that match their id and the pushed pointers", async () => {
    f.branch("feature-lfs-raw");
    const real = randomBytes(32);
    const { oid, tip } = f.commitLfs("raw.bin", real);
    const bundle = join(f.root, "raw.bundle");
    git(f.work, "bundle", "create", "--quiet", bundle, "refs/heads/feature-lfs-raw", "^trunk");
    const data = await readFile(bundle);
    const send = async (objects: { oid: string; size: number }[], payload: Buffer) => f.raw(Buffer.concat([
      Buffer.from(`${JSON.stringify({ op: "push", repo: "owner/repo", branch: "feature-lfs-raw", tip, size: data.length, lfs: objects })}\n`),
      data, payload,
    ]));
    const tampered = await send([{ oid, size: 32 }], randomBytes(32));
    assert.deepEqual(tampered, { ok: false, error: `LFS object ${oid} doesn't match its content` });
    const other = randomBytes(16);
    const otherOid = createHash("sha256").update(other).digest("hex");
    const extra = await send([{ oid: otherOid, size: 16 }, { oid, size: 32 }], Buffer.concat([other, real]));
    assert.equal(extra.ok, true, JSON.stringify(extra));
    assert.equal(f.remoteHead("feature-lfs-raw"), tip);
    assert.deepEqual(f.calls.filter((entry) => entry.method === "PUT").map((entry) => entry.path), [`/lfs-store/${oid}`]);
  });

  await scenario("existing branches can be fast-forwarded", async () => {
    f.branch("feature-f");
    f.commit("f.txt", "f\n");
    const first = await f.client();
    assert.equal(first.code, 0, first.stderr);
    const tip = f.commit("f2.txt", "f2\n");
    const update = await f.client();
    assert.equal(update.code, 0, update.stderr);
    assert.equal(f.remoteHead("feature-f"), tip);
  });

  await scenario("a change to an existing file scans against the remote", async () => {
    f.branch("feature-g");
    f.commit("README", "hello\nmore\n");
    const result = await f.client();
    assert.equal(result.code, 0, result.stderr);
  });

  await scenario("a secret introduced by a merge and later removed is still refused", async () => {
    f.branch("side-h");
    f.commit("h-side.txt", "side\n");
    f.branch("feature-h");
    f.commit("h.txt", "h\n");
    git(f.work, "merge", "--quiet", "--no-ff", "--no-commit", "side-h");
    const fake = fakeToken();
    await writeFile(join(f.work, "merged.env"), `GITHUB_TOKEN=${fake}\n`);
    git(f.work, "add", "merged.env");
    git(f.work, "commit", "--quiet", "--no-edit");
    git(f.work, "rm", "--quiet", "merged.env");
    git(f.work, "commit", "--quiet", "-m", "drop it");
    const result = await f.client();
    assert.match(result.stderr, /Betterleaks/);
    assert(!result.stderr.includes(fake));
    assert.equal(f.remoteHead("feature-h"), "");
  });

  await scenario("contributor allow comments do not suppress findings", async () => {
    f.branch("feature-i");
    f.commit("allow.env", `GITHUB_TOKEN=${fakeToken()} # gitleaks:allow\n`);
    assert.match((await f.client()).stderr, /Betterleaks/);
    assert.equal(f.remoteHead("feature-i"), "");
  });

  await scenario("merging the remote default branch into a feature is accepted", async () => {
    f.branch("feature-j");
    f.commit("j.txt", "j\n");
    git(f.work, "checkout", "--quiet", "trunk");
    f.commit("trunk-j.txt", "trunk\n");
    f.localPush();
    git(f.work, "checkout", "--quiet", "feature-j");
    git(f.work, "merge", "--quiet", "--no-edit", "trunk");
    const result = await f.client();
    assert.equal(result.code, 0, result.stderr);
  });

  await scenario("repository spelling comes from the allowlist", async () => {
    f.branch("feature-k");
    f.commit("k.txt", "k\n");
    const result = await f.client(["--repo", "OWNER/Repo"]);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(f.calls.findLast((entry) => entry.method === "POST")?.body, {
      repositories: ["repo"], permissions: { contents: "write" },
    });
  });

  await scenario("malformed requests are refused", async () => {
    for (const bad of ["[]", "null"]) assert.equal((await f.raw(`${bad}\n`)).ok, false, bad);
    for (const size of ["true", "1.0", "1e0"]) {
      const invalid = await f.raw(`{"op":"push","repo":"owner/repo","size":${size}}\n`);
      assert.deepEqual(invalid, { ok: false, error: "the bundle must be between 1 byte and 512 MiB" });
    }
  });

  await scenario("oversized headers are refused", async () => {
    assert.deepEqual(await f.raw(`${"x".repeat(1024 * 1024 + 1)}\n`), { ok: false, error: "request too long" });
  });

  await scenario("a truncated bundle is refused", async () => {
    const header = JSON.stringify({ op: "push", repo: "owner/repo", branch: "x", tip: "0".repeat(40), size: 8 });
    assert.deepEqual(await f.raw(`${header}\nx`), { ok: false, error: "the bundle ended early" });
    assert.equal(f.calls.length, 0);
  });

  await scenario("a missing socket is explained", async () => {
    const result = await f.client([], { AGENT_PUSH_SOCKET: join(f.root, "absent.sock") });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /no push socket/);
  });

  await scenario("CLI accepts help, abbreviated options, and positional branches", async () => {
    const help = await f.client(["-h"], { NODE_OPTIONS: "--require=/nonexistent-fixture-module" });
    assert.equal(help.code, 0);
    assert.match(help.stdout, /^usage: ghbot-push/);
    const ambiguous = await f.client(["--r", "origin"]);
    assert.equal(ambiguous.code, 2);
    assert.match(ambiguous.stderr, /ambiguous option/);
    const repo = await f.client(["--rep=owner/other", "--", "trunk"]);
    assert.equal(repo.code, 1);
    assert.match(repo.stderr, /isn't in this bot's agentBroker\.github\.bots repos/);
    assert(f.logs.some((line) => line.includes('"bot":"tohru"') && line.includes('"event":"refused"')));
  });
});

await test("configured prepare under executable-memory protection", { timeout: 120_000 }, async (t) => {
  const f = await fixture(t);
  f.configure();
  const tip = git(f.work, "rev-parse", "HEAD");
  assert.deepEqual(await f.raw('{"op":"prepare","repo":"owner/repo","branch":"feature"}\n'), {
    ok: true, default: "trunk", heads: { trunk: tip },
  });
  assert.deepEqual(f.calls.map((call) => call.method), ["POST", "GET", "DELETE"]);

  f.omitDefaultBranch();
  const refused = await f.raw('{"op":"prepare","repo":"owner/repo","branch":"feature"}\n');
  assert.deepEqual(refused, { ok: false, error: "GitHub returned no valid default branch" });
  assert.deepEqual(f.calls.map((call) => call.method), ["POST", "GET", "DELETE", "POST", "GET", "DELETE"]);
});

await test("installed client reports busy and can retry after the slots free", { timeout: 120_000 }, async (t) => {
  const f = await fixture(t);
  f.configure();
  f.branch("feature-busy");
  git(f.remote, "branch", "feature-busy", "trunk");
  const tip = git(f.work, "rev-parse", "HEAD");
  const blockers = [];
  try {
    for (let i = 0; i < 2; i++) {
      const connection = createConnection(f.socket);
      blockers.push(connection);
      await once(connection, "connect");
      connection.write("{");
    }
    for (let i = 0; i < 6; i++) {
      assert.deepEqual(await f.client(), {
        code: 1, stdout: "", stderr: "ghbot-push: the GitHub broker's push is busy; try again shortly\n",
      });
    }
    assert.equal(f.calls.length, 0);
  } finally {
    for (const connection of blockers) {
      if (connection.destroyed) continue;
      const closed = once(connection, "close");
      connection.resume();
      connection.end();
      await closed;
    }
  }

  const retry = await f.client();
  assert.deepEqual(retry, {
    code: 0, stdout: `ghbot-push: feature-busy is already at ${tip.slice(0, 12)} on owner/repo\n`, stderr: "",
  });
});

await test("refusal arrives before any bundle bytes or client EOF", { timeout: 120_000 }, async (t) => {
  const f = await fixture(t);
  const reply = await f.raw(`${JSON.stringify({
    op: "push", repo: "owner/repo", branch: "x", tip: "0".repeat(40), size: 1 << 29,
  })}\n`, "keep-open");
  assert("error" in reply && typeof reply.error === "string");
  assert.match(reply.error, /isn't set up yet/);
  assert.equal(f.calls.length, 0);
});

await test("client runs nothing the checkout configures, even for objects it lacks", { timeout: 120_000 }, async (t) => {
  const f = await fixture(t);
  f.configure();
  f.branch("feature-hostile");
  const tip = f.commit("h.txt", "h\n");
  const tree = git(f.remote, "rev-parse", "trunk^{tree}");
  const unknown = git(f.remote, "commit-tree", "-p", "trunk", "-m", "only on the remote", tree);
  git(f.remote, "update-ref", "refs/heads/elsewhere", unknown);
  const marker = join(f.root, "planted-ran");
  const plant = process.env["SAFE_GIT_PLANT"] ?? new URL("../../../cli/safe-git/plant.sh", import.meta.url).pathname;
  execFileSync("bash", ["-c", 'source "$1"; plant_hostile "$2" "" "$3"', "_", plant, f.work, marker]);

  const result = await f.client();
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.remoteHead("feature-hostile"), tip);
  await assert.rejects(stat(marker), "a planted program ran");
});
