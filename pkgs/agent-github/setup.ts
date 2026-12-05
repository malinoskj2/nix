import { spawn } from "node:child_process";
import { createPrivateKey, randomBytes, sign } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { MANIFESTS, ROLES } from "./apps.ts";
import { GitHub } from "./github.ts";
import { int, isObject, object, string } from "./protocol.ts";
import type { JsonObject } from "./protocol.ts";

const USAGE = `usage: agent-github-setup [--port 8099] [--out FILE] [--bot NAME]... [--owner-id ID] [--rotate]
       agent-github-setup --owner-id ID --import BOT --app-id ID --key-file PEM [--port 8099] [--out FILE] [--rotate]

Run on the host, never in a sandbox. Serves http://127.0.0.1:PORT/ with one button per bot. Each button
registers that bot's GitHub App from its manifest; the App's private key goes straight into
\`secret add github-app-<bot>-key\` and is never written to disk. The App IDs, bot user IDs and installation
IDs land in FILE (default ~/.local/state/agent-github-setup/apps.json), and /nix shows the Nix to paste.
A bot whose key is already in \`secret\` is skipped unless --rotate is given.

--import adopts an App created by hand on github.com: it checks the App against BOT's manifest with the
private key in PEM, stores that key the same way, and then serves the page to install the App.
`;

const SLUG = /^[a-z\d][a-z\d-]{0,33}$/;
const SECRET_TIMEOUT = 120_000;
const KEY_FILE_LIMIT = 16_384;

interface AppRecord {
  appId?: number;
  slug?: string;
  clientId?: string;
  botUserId?: number;
  installationId?: number;
}

interface Result {
  ownerUserId?: number;
  ownerLogin?: string;
  bots: Record<string, AppRecord>;
}

interface Manifest {
  readonly name: string;
  readonly default_permissions: Readonly<Record<string, string>>;
}

function manifestOf(bot: string): Manifest | undefined {
  return Object.entries(MANIFESTS).find(([name]) => name === bot)?.[1];
}

function escape(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function appRecord(app: JsonObject): AppRecord {
  const appId = int(app["appId"]);
  const slug = string(app["slug"]);
  const clientId = string(app["clientId"]);
  const botUserId = int(app["botUserId"]);
  const installationId = int(app["installationId"]);
  return {
    ...(appId === undefined ? {} : { appId }),
    ...(SLUG.test(slug) ? { slug } : {}),
    ...(clientId === "" ? {} : { clientId }),
    ...(botUserId === undefined ? {} : { botUserId }),
    ...(installationId === undefined ? {} : { installationId }),
  };
}

function load(path: string): Result {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (isObject(error) && error["code"] === "ENOENT") return { bots: {} };
    throw new Error(`${path} isn't readable JSON; move it aside to start a fresh record`, { cause: error });
  }
  const record = object(raw);
  const bots: Record<string, AppRecord> = {};
  for (const [bot, value] of Object.entries(object(record["bots"]))) bots[bot] = appRecord(object(value));
  const ownerUserId = int(record["ownerUserId"]);
  return {
    ...(ownerUserId === undefined ? {} : { ownerUserId }),
    ...(string(record["ownerLogin"]) === "" ? {} : { ownerLogin: string(record["ownerLogin"]) }),
    bots,
  };
}

function save(path: string, result: Result): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
}

export function nixSnippet(result: Result): string {
  const lines = ["agentBroker.github = {", "  enable = true;"];
  if (result.ownerUserId !== undefined) lines.push(`  ownerUserId = ${result.ownerUserId};`);
  lines.push("  bots = {");
  for (const [bot, app] of Object.entries(result.bots)) {
    if (manifestOf(bot) === undefined) continue;
    const fields = [
      app.appId === undefined ? "" : `appId = ${app.appId};`,
      app.installationId === undefined ? "" : `installationId = ${app.installationId};`,
      app.botUserId === undefined ? "" : `botUserId = ${app.botUserId};`,
      app.slug === undefined || app.slug === manifestOf(bot)?.name || !SLUG.test(app.slug) ? "" : `slug = "${app.slug}";`,
    ].filter((field) => field !== "");
    lines.push(`    ${bot} = { ${fields.join(" ")} repos = [ ]; };`);
  }
  lines.push("  };", "};");
  return lines.join("\n");
}

async function runSecret(args: readonly string[], input?: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const command = process.env["AGENT_GITHUB_SECRET_COMMAND"] ?? "secret";
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "pipe", timeout: SECRET_TIMEOUT });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => { resolve({ code, stdout, stderr }); });
    child.stdin.on("error", () => undefined);
    child.stdin.end(input ?? "");
  });
}

// `secret` re-runs itself through sudo, which can't prompt from here, so this runs before any App
// exists: a conversion code works once, and a key that can't be stored would be lost with it.
async function storedSecrets(): Promise<Set<string>> {
  const { code, stdout, stderr } = await runSecret(["list"]);
  if (code !== 0) {
    throw new Error(`\`secret list\` failed (${stderr.trim().slice(-200)}); run \`sudo -v\` and \`secret unlock\` in this terminal, then start again`);
  }
  return new Set(stdout.split("\n").slice(1).map((line) => line.split(/\s+/)[0] ?? "").filter((name) => name !== ""));
}

function jwt(appId: number, pem: string): string {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const payload = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: now - 60, exp: now + 540, iss: String(appId) })}`;
  return `${payload}.${sign("sha256", Buffer.from(payload), pem).toString("base64url")}`;
}

interface Reply {
  readonly status: number;
  readonly body: string;
}

function reply(status: number, body: string): Reply {
  return { status, body };
}

function page(response: ServerResponse, { status, body }: Reply): void {
  response.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  response.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>GitHub App setup</title>
<style>body{font:16px system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem;background:#1e1e2e;color:#cdd6f4}
a{color:#89b4fa}button{font:inherit;padding:.4rem .9rem;border-radius:.4rem;border:1px solid #6c7086;background:#313244;color:inherit;cursor:pointer}
li{margin:.6rem 0}pre{background:#181825;padding:1rem;overflow:auto;border-radius:.4rem}</style>${body}`);
}

function permissionProblems(manifest: Manifest, have: JsonObject): string[] {
  const wanted: Record<string, string> = { metadata: "read", ...manifest.default_permissions };
  const names = [...new Set([...Object.keys(have), ...Object.keys(wanted)])].sort();
  return names
    .filter((name) => string(have[name]) !== (wanted[name] ?? ""))
    .map((name) => `${name.slice(0, 60)}: have ${string(have[name]).slice(0, 20) || "no access"}, want ${wanted[name] ?? "no access"}`);
}

function events(app: JsonObject): string[] {
  return Array.isArray(app["events"]) ? app["events"].map((event) => (typeof event === "string" ? event.slice(0, 60) : "?")) : [];
}

// Checks GitHub's conversion reply against what this run asked for before anything is stored.
export function checkConversion(bot: string, converted: JsonObject, known: Result, ownerId: number | undefined): string | undefined {
  const manifest = manifestOf(bot);
  if (manifest === undefined) return "unknown bot";
  if (string(converted["slug"]) !== manifest.name || !SLUG.test(string(converted["slug"]))) return `GitHub created ${string(converted["slug"]).slice(0, 40)}, not ${manifest.name}`;
  const appId = int(converted["id"]);
  if (appId === undefined || appId <= 0) return "GitHub's reply has no App ID";
  if (!string(converted["pem"]).startsWith("-----BEGIN ")) return "GitHub's reply has no private key";
  if (converted["public"] === true) return "the App is public";
  const owner = object(converted["owner"]);
  const id = int(owner["id"]);
  if (string(owner["type"]) !== "User" || id === undefined) return "the App isn't owned by a user account";
  const expected = ownerId ?? known.ownerUserId;
  if (expected !== undefined && id !== expected) return `the App belongs to user ${id}, not ${expected}`;
  const [permission] = permissionProblems(manifest, object(converted["permissions"]));
  if (permission !== undefined) return `the App's permission ${permission}`;
  if (events(converted).length > 0) return "the App subscribes to webhook events";
  return undefined;
}

// Checks an App the owner made by hand (GET /app with its key) against the bot's manifest. Every
// problem is phrased as the change to make on the App's settings page.
export function checkImport(bot: string, app: JsonObject, { appId, ownerId, isPublic }: { appId: number; ownerId: number; isPublic: boolean }): string[] {
  const manifest = manifestOf(bot);
  if (manifest === undefined) return ["unknown bot"];
  const problems: string[] = [];
  if (int(app["id"]) !== appId) problems.push(`GitHub answered for App ${int(app["id"]) ?? "?"}, not ${appId}`);
  if (!SLUG.test(string(app["slug"]))) problems.push("GitHub's reply has no usable slug");
  if (isPublic || app["public"] === true) problems.push("Advanced → Danger zone: make the App private (only on this account)");
  const owner = object(app["owner"]);
  const id = int(owner["id"]);
  if (string(owner["type"]) !== "User" || id !== ownerId) {
    problems.push(`the App belongs to ${string(owner["type"]).slice(0, 20) || "an account"} ${id ?? "?"}, not user ${ownerId}: transfer it to your account (Advanced → Transfer ownership) or create it there`);
  }
  for (const permission of permissionProblems(manifest, object(app["permissions"]))) problems.push(`Permissions & events → ${permission}`);
  const subscribed = events(app);
  if (subscribed.length > 0) problems.push(`Permissions & events → Subscribe to events: untick ${subscribed.join(", ")}`);
  return problems;
}

export function readKeyFile(path: string): string {
  const pem = readFileSync(path, "utf8");
  if (pem.length > KEY_FILE_LIMIT || !pem.trimStart().startsWith("-----BEGIN ")) throw new Error(`${path} isn't a PEM private key`);
  try {
    createPrivateKey(pem);
  } catch (error) {
    throw new Error(`${path} isn't a PEM private key`, { cause: error });
  }
  return pem;
}

interface Options {
  readonly port: number;
  readonly out: string;
  readonly bots: readonly string[];
  readonly rotate: boolean;
  readonly ownerId: number | undefined;
  readonly adopt: { readonly bot: string; readonly appId: number; readonly keyFile: string } | undefined;
}

function positiveId(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`${flag} must be a positive integer`);
  return id;
}

function options(): Options | undefined {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean", short: "h" },
      port: { type: "string", default: "8099" },
      out: { type: "string", default: join(homedir(), ".local", "state", "agent-github-setup", "apps.json") },
      bot: { type: "string", multiple: true },
      "owner-id": { type: "string" },
      rotate: { type: "boolean", default: false },
      import: { type: "string" },
      "app-id": { type: "string" },
      "key-file": { type: "string" },
    },
  });
  if (values.help === true) {
    process.stdout.write(USAGE);
    return undefined;
  }
  const ownerId = positiveId(values["owner-id"], "--owner-id");
  const appId = positiveId(values["app-id"], "--app-id");
  const bot = values.import;
  const keyFile = values["key-file"];
  let adopt: Options["adopt"];
  if (bot !== undefined || appId !== undefined || keyFile !== undefined) {
    if (bot === undefined || appId === undefined || keyFile === undefined) throw new Error("--import needs --app-id and --key-file");
    if (manifestOf(bot) === undefined) throw new Error(`--import: no manifest for ${bot}; one of ${Object.keys(MANIFESTS).join(", ")}`);
    adopt = { bot, appId, keyFile };
  }
  const bots = (values.bot ?? Object.keys(MANIFESTS)).filter((name) => manifestOf(name) !== undefined);
  return {
    port: Number(values.port),
    out: values.out,
    bots: adopt === undefined || bots.includes(adopt.bot) ? bots : [...bots, adopt.bot],
    rotate: values.rotate,
    ownerId,
    adopt,
  };
}

class Setup {
  private readonly options: Options;
  private readonly base: string;
  private readonly host: string;
  private readonly web = process.env["AGENT_GITHUB_WEB"] ?? "https://github.com";
  private readonly github = new GitHub(process.env["AGENT_GITHUB_API"] ?? "https://api.github.com");
  private readonly result: Result;
  private readonly stored: Set<string>;
  // One-time state per bot: each Create button carries a fresh one, consumed by GitHub's redirect.
  private readonly states = new Map<string, string>();
  // Held only until the installation is checked, or until a failed store is retried.
  private readonly keys = new Map<string, { appId: number; pem: string; stored: boolean; retry: string }>();

  constructor(options: Options, stored: Set<string>) {
    this.options = options;
    this.base = `http://127.0.0.1:${options.port}`;
    this.host = `127.0.0.1:${options.port}`;
    this.result = load(options.out);
    this.stored = stored;
  }

  private secretName(bot: string): string {
    return `github-app-${bot}-key`;
  }

  private manifest(bot: string, manifest: Manifest): JsonObject {
    return {
      ...manifest,
      redirect_url: `${this.base}/created/${bot}`,
      setup_url: `${this.base}/installed/${bot}`,
      setup_on_update: true,
      request_oauth_on_install: false,
    };
  }

  private entry(bot: string): string {
    const manifest = manifestOf(bot);
    if (manifest === undefined) return "";
    const done = this.result.bots[bot];
    const label = `${escape(ROLES[bot]?.name ?? bot)}: `;
    if (done?.installationId !== undefined) return `<li>${label}created and installed</li>`;
    const install = done?.slug === undefined ? "" : ` <a href="${escape(this.web)}/apps/${escape(done.slug)}/installations/new">install it</a>`;
    if (this.keys.get(bot)?.stored === true) {
      return `<li>${label}its key is stored.${install}, then <a href="/installed/${escape(bot)}">record the installation</a>.</li>`;
    }
    if (this.stored.has(this.secretName(bot)) && !this.options.rotate) {
      return `<li>${label}its key is already stored.${install} To replace the App, restart with <code>--rotate</code>.</li>`;
    }
    const state = randomBytes(16).toString("hex");
    this.states.set(bot, state);
    return `<li><form method="post" action="${escape(this.web)}/settings/apps/new?state=${state}" style="display:inline">
<input type="hidden" name="manifest" value="${escape(JSON.stringify(this.manifest(bot, manifest)))}">
<button>Create ${escape(manifest.name)}</button></form> ${label}${done?.appId === undefined ? "not created" : `created;${install}`}</li>`;
  }

  private index(): string {
    return `<h1>GitHub Apps for the agent team</h1>
<p>One private App per bot. Create each, then install it on the repositories that bot works on. Keys go straight into <code>secret</code>.</p>
<ol>${this.options.bots.map((bot) => this.entry(bot)).join("")}</ol><p><a href="/nix">Nix configuration so far</a></p>`;
  }

  async handle(request: IncomingMessage): Promise<Reply> {
    // A page on another origin can rebind a name to 127.0.0.1, but it can't send this Host.
    if (request.headers.host !== this.host) return reply(421, "<p>Open this page as http://127.0.0.1 on this host.</p>");
    const url = new URL(request.url ?? "/", this.base);
    const [, route, bot = ""] = url.pathname.split("/");
    if (request.method !== "GET") return reply(405, "<p>GET only.</p>");
    if (url.pathname === "/") return reply(200, this.index());
    if (route === "nix") {
      return reply(200, `<p>Paste into <code>hosts/home/configuration.nix</code>, fill in each bot's <code>repos</code>, and have Tohru land it. Then <code>secret apply</code>.</p><pre>${escape(nixSnippet(this.result))}</pre><p><a href="/">Back</a></p>`);
    }
    if (!this.options.bots.includes(bot)) return reply(404, "<p>Unknown page.</p>");
    if (route === "created") return this.created(bot, url);
    if (route === "store") return this.store(bot, url);
    if (route === "installed") return this.installed(bot, url);
    return reply(404, "<p>Unknown page.</p>");
  }

  private async created(bot: string, url: URL): Promise<Reply> {
    const code = url.searchParams.get("code") ?? "";
    const state = this.states.get(bot);
    if (state === undefined || url.searchParams.get("state") !== state || !/^[\w-]{1,200}$/.test(code)) {
      return reply(400, "<p>That link isn't from this setup run. Start again from <a href=\"/\">the setup page</a>.</p>");
    }
    this.states.delete(bot);
    const converted = object((await this.github.request("POST", `/app-manifests/${code}/conversions`, { auth: "" })).body);
    const problem = checkConversion(bot, converted, this.result, this.options.ownerId);
    if (problem !== undefined) {
      return reply(400, `<p>Not storing that App's key: ${escape(problem)}. Delete the App on GitHub and start again.</p>`);
    }
    const slug = string(converted["slug"]);
    const appId = int(converted["id"]) ?? 0;
    const owner = object(converted["owner"]);
    const ownerUserId = int(owner["id"]);
    if (ownerUserId !== undefined) this.result.ownerUserId = ownerUserId;
    this.result.ownerLogin = string(owner["login"]);
    const user = object((await this.github.request("GET", `/users/${encodeURIComponent(`${slug}[bot]`)}`, { auth: "" })).body);
    const botUserId = int(user["id"]);
    this.result.bots[bot] = {
      ...this.result.bots[bot], appId, slug, clientId: string(converted["client_id"]), ...(botUserId === undefined ? {} : { botUserId }),
    };
    save(this.options.out, this.result);
    this.keys.set(bot, { appId, pem: string(converted["pem"]), stored: false, retry: randomBytes(16).toString("hex") });
    return this.storeKey(bot);
  }

  // Returns what to change on the App's settings page, or nothing once the key is stored. Nothing is
  // recorded or stored for an App that fails a check.
  async adopt(bot: string, appId: number, pem: string): Promise<string[]> {
    const name = this.secretName(bot);
    if (this.stored.has(name) && !this.options.rotate) return [`${name} is already stored; pass --rotate to replace it`];
    const ownerId = this.options.ownerId ?? this.result.ownerUserId;
    if (ownerId === undefined) return ["pass --owner-id with your GitHub user ID (gh api user --jq .id)"];
    const found = await this.github.request("GET", "/app", { auth: `Bearer ${jwt(appId, pem)}`, allow: [401, 404] });
    if (found.status !== 200) return [`GitHub refused that key for App ${appId} (HTTP ${found.status}): check the App ID on the App's settings page and that the key is that App's`];
    const app = object(found.body);
    const slug = string(app["slug"]);
    const anonymous = SLUG.test(slug) ? await this.github.request("GET", `/apps/${slug}`, { auth: "", allow: [404] }) : undefined;
    const problems = checkImport(bot, app, { appId, ownerId, isPublic: anonymous?.status === 200 });
    if (problems.length > 0) return problems;
    const user = object((await this.github.request("GET", `/users/${encodeURIComponent(`${slug}[bot]`)}`, { auth: "" })).body);
    const botUserId = int(user["id"]);
    if (botUserId === undefined || string(user["login"]) !== `${slug}[bot]`) return [`GitHub has no bot user ${slug}[bot]`];
    const { code, stderr } = await runSecret([this.stored.has(name) ? "rotate" : "add", name], pem);
    if (code !== 0) return [`\`secret\` failed (${stderr.trim().slice(-300)}); fix it (for example \`sudo -v\` or \`secret unlock\`) and run this again`];
    this.stored.add(name);
    this.result.ownerUserId = ownerId;
    this.result.ownerLogin = string(object(app["owner"])["login"]);
    this.result.bots[bot] = { appId, slug, clientId: string(app["client_id"]), botUserId };
    save(this.options.out, this.result);
    this.keys.set(bot, { appId, pem, stored: true, retry: "" });
    const installed = await this.ownedInstallation(appId, pem, ownerId);
    if (installed !== undefined) this.record(bot, installed);
    return [];
  }

  private async ownedInstallation(appId: number, pem: string, ownerId: number): Promise<number | undefined> {
    const listed = await this.github.request("GET", "/app/installations?per_page=100", { auth: `Bearer ${jwt(appId, pem)}` });
    const owned = (Array.isArray(listed.body) ? listed.body : [])
      .map((entry) => object(entry))
      .filter((entry) => int(entry["app_id"]) === appId && int(object(entry["account"])["id"]) === ownerId);
    const [only] = owned;
    return owned.length === 1 && only !== undefined ? int(only["id"]) : undefined;
  }

  private record(bot: string, installation: number): void {
    this.keys.delete(bot);
    this.result.bots[bot] = { ...this.result.bots[bot], installationId: installation };
    save(this.options.out, this.result);
    process.stdout.write(`${bot}: installation ${installation}\n`);
  }

  private async storeKey(bot: string): Promise<Reply> {
    const key = this.keys.get(bot);
    const slug = this.result.bots[bot]?.slug ?? "";
    if (key === undefined) return reply(409, "<p>This run holds no key for that App.</p>");
    const name = this.secretName(bot);
    const verb = this.stored.has(name) ? "rotate" : "add";
    const { code, stderr } = await runSecret([verb, name], key.pem);
    if (code !== 0) {
      key.retry = randomBytes(16).toString("hex");
      return reply(500, `<p>Created <b>${escape(slug)}</b>, but <code>secret ${verb}</code> failed: ${escape(stderr.trim().slice(-300))}</p>
<p>The key is still held in memory. Fix the cause (for example <code>sudo -v</code> or <code>secret unlock</code> in the setup terminal), then <a href="/store/${escape(bot)}?token=${key.retry}">store it again</a>.</p>`);
    }
    key.stored = true;
    this.stored.add(name);
    process.stdout.write(`created ${slug} (App ${key.appId}); key stored as ${name}\n`);
    return reply(200, `<p>Created <b>${escape(slug)}</b> and stored its key as <code>${escape(name)}</code>.</p>
<p>Next: <a href="${escape(this.web)}/apps/${escape(slug)}/installations/new">install it</a> on <i>Only select repositories</i>. GitHub brings you back here afterwards.</p><p><a href="/">Back</a></p>`);
  }

  private async store(bot: string, url: URL): Promise<Reply> {
    const key = this.keys.get(bot);
    if (key === undefined || key.stored || url.searchParams.get("token") !== key.retry) return reply(400, "<p>Nothing to store.</p>");
    return this.storeKey(bot);
  }

  private async installed(bot: string, url: URL): Promise<Reply> {
    const key = this.keys.get(bot);
    const given = url.searchParams.get("installation_id");
    if (key?.stored !== true) {
      return reply(409, "<p>This run didn't create that App, so it can't check the installation. Restart from <a href=\"/\">the setup page</a> and create the App again, or read the installation ID from the App's settings.</p>");
    }
    let installation: number;
    if (given === null && this.options.adopt?.bot === bot) {
      const ownerId = this.result.ownerUserId ?? 0;
      const found = await this.ownedInstallation(key.appId, key.pem, ownerId);
      if (found === undefined) return reply(409, `<p>The App isn't installed on your account yet. <a href="${escape(this.web)}/apps/${escape(this.result.bots[bot]?.slug ?? "")}/installations/new">Install it</a>, then <a href="/installed/${escape(bot)}">check again</a>.</p>`);
      installation = found;
    } else {
      installation = Number(given);
      if (!Number.isSafeInteger(installation) || installation <= 0) return reply(400, "<p>No installation ID in that link.</p>");
      const found = object((await this.github.request("GET", `/app/installations/${installation}`, { auth: `Bearer ${jwt(key.appId, key.pem)}`, allow: [404] })).body);
      if (int(found["app_id"]) !== key.appId) return reply(400, "<p>That installation doesn't belong to this App.</p>");
    }
    this.record(bot, installation);
    return reply(200, `<p>${escape(ROLES[bot]?.name ?? bot)}'s App is installed (installation ${installation}).</p><p><a href="/">Back</a></p>`);
  }
}

async function main(): Promise<void> {
  const parsed = options();
  if (parsed === undefined) return;
  if (process.env["AGENT_SANDBOX_INSTANCE"] !== undefined) {
    throw new Error("run agent-github-setup on the host, never in a sandbox: it handles the Apps' private keys");
  }
  const setup = new Setup(parsed, await storedSecrets());
  if (parsed.adopt !== undefined) {
    const { bot, appId, keyFile } = parsed.adopt;
    const problems = await setup.adopt(bot, appId, readKeyFile(keyFile));
    if (problems.length > 0) {
      process.stderr.write(`agent-github-setup: not adopting App ${appId} for ${bot}; nothing was stored. On the App's settings page:\n${problems.map((problem) => `  - ${problem}\n`).join("")}`);
      // GitHub's kept-alive connection would hold the process open.
      process.exit(1);
    }
    process.stdout.write(`adopted App ${appId} for ${bot}; key stored as github-app-${bot}-key. Delete ${keyFile} now.\n`);
  }
  const server = createServer((request, response) => {
    setup.handle(request).then((answer) => { page(response, answer); }, (error: unknown) => {
      page(response, reply(500, `<p>${escape(error instanceof Error ? error.message : String(error))}</p><p><a href="/">Back</a></p>`));
    });
  });
  server.listen(parsed.port, "127.0.0.1", () => {
    process.stdout.write(`open http://127.0.0.1:${parsed.port}/ on this host; results go to ${parsed.out}\n`);
  });
}

main().catch((error: unknown) => {
  process.stderr.write(`agent-github-setup: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
