import { spawn } from "node:child_process";
import { randomBytes, sign } from "node:crypto";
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

const USAGE = `usage: agent-github-setup [--port 8099] [--out FILE] [--bot NAME]...

Run on the host, never in a sandbox. Serves http://127.0.0.1:PORT/ with one button per bot. Each button
registers that bot's GitHub App from its manifest; the App's private key goes straight into
\`secret add github-app-<bot>-key\` and is never written to disk. The App IDs, bot user IDs and installation
IDs land in FILE (default ~/.local/state/agent-github-setup/apps.json), and /nix shows the Nix to paste.
`;

interface Result {
  ownerUserId?: number;
  ownerLogin?: string;
  bots: Record<string, { appId?: number; slug?: string; clientId?: string; botUserId?: number; installationId?: number }>;
}

function escape(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function load(path: string): Result {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (isObject(raw)) return { ...raw, bots: object(raw["bots"]) } as Result;
  } catch {
    // A missing or unreadable file starts a fresh record.
  }
  return { bots: {} };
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
    const fields = [
      app.appId === undefined ? "" : `appId = ${app.appId};`,
      app.installationId === undefined ? "" : `installationId = ${app.installationId};`,
      app.botUserId === undefined ? "" : `botUserId = ${app.botUserId};`,
      app.slug === undefined || app.slug === `${bot}-bot` ? "" : `slug = "${app.slug}";`,
    ].filter(Boolean);
    lines.push(`    ${bot} = { ${fields.join(" ")} repos = [ ]; };`);
  }
  lines.push("  };", "};");
  return lines.join("\n");
}

async function secretAdd(bot: string, pem: string): Promise<string> {
  const command = process.env["AGENT_GITHUB_SECRET_COMMAND"] ?? "secret";
  const name = `github-app-${bot}-key`;
  const run = (verb: string) => new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    const child = spawn(command, [verb, name], { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => { resolve({ code, stderr }); });
    child.stdin.end(pem);
  });
  let result = await run("add");
  if (result.code !== 0 && result.stderr.includes("exists")) result = await run("rotate");
  if (result.code !== 0) throw new Error(`secret ${name} failed: ${result.stderr.trim().slice(-300)}`);
  return name;
}

function jwt(appId: number, pem: string): string {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const payload = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: now - 60, exp: now + 540, iss: String(appId) })}`;
  return `${payload}.${sign("sha256", Buffer.from(payload), pem).toString("base64url")}`;
}

function page(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  response.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>GitHub App setup</title>
<style>body{font:16px system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem;background:#1e1e2e;color:#cdd6f4}
a{color:#89b4fa}button{font:inherit;padding:.4rem .9rem;border-radius:.4rem;border:1px solid #6c7086;background:#313244;color:inherit;cursor:pointer}
li{margin:.6rem 0}pre{background:#181825;padding:1rem;overflow:auto;border-radius:.4rem}</style>${body}`);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean", short: "h" },
      port: { type: "string", default: "8099" },
      out: { type: "string", default: join(homedir(), ".local", "state", "agent-github-setup", "apps.json") },
      bot: { type: "string", multiple: true },
    },
  });
  if (values.help === true) {
    process.stdout.write(USAGE);
    return;
  }
  if (process.env["AGENT_SANDBOX_INSTANCE"] !== undefined) {
    throw new Error("run agent-github-setup on the host, never in a sandbox: it handles the Apps' private keys");
  }
  const port = Number(values.port);
  const bots = (values.bot ?? Object.keys(MANIFESTS)).filter((bot) => Object.hasOwn(MANIFESTS, bot));
  const web = process.env["AGENT_GITHUB_WEB"] ?? "https://github.com";
  const github = new GitHub(process.env["AGENT_GITHUB_API"] ?? "https://api.github.com");
  const state = randomBytes(16).toString("hex");
  const base = `http://127.0.0.1:${port}`;
  const result = load(values.out);
  // Held only for this run, to check that an installation link belongs to the App just created.
  const keys = new Map<string, { appId: number; pem: string }>();

  const manifest = (bot: string): JsonObject => ({
    ...MANIFESTS[bot as keyof typeof MANIFESTS],
    redirect_url: `${base}/created/${bot}`,
    setup_url: `${base}/installed/${bot}`,
    setup_on_update: true,
    request_oauth_on_install: false,
  });

  const index = () => `<h1>GitHub Apps for the agent team</h1>
<p>One private App per bot. Create each, then install it on the repositories that bot works on. Keys go straight into <code>secret</code>.</p><ol>${
    bots.map((bot) => {
      const done = result.bots[bot];
      const status = done?.installationId !== undefined ? "created and installed"
        : done?.appId !== undefined ? `created; <a href="${escape(web)}/apps/${escape(done.slug ?? "")}/installations/new">install it</a>` : "not created";
      return `<li><form method="post" action="${escape(web)}/settings/apps/new?state=${state}" style="display:inline">
<input type="hidden" name="manifest" value="${escape(JSON.stringify(manifest(bot)))}">
<button>Create ${escape(MANIFESTS[bot as keyof typeof MANIFESTS].name)}</button></form> ${escape(ROLES[bot]?.name ?? bot)}: ${status}</li>`;
    }).join("")
  }</ol><p><a href="/nix">Nix configuration so far</a></p>`;

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", base);
    const [, route, bot = ""] = url.pathname.split("/");
    if (request.method !== "GET") return page(response, 405, "<p>GET only.</p>");
    if (url.pathname === "/") return page(response, 200, index());
    if (route === "nix") return page(response, 200, `<p>Paste into <code>hosts/home/configuration.nix</code>, fill in each bot's <code>repos</code>, and have Tohru land it. Then <code>secret apply</code>.</p><pre>${escape(nixSnippet(result))}</pre><p><a href="/">Back</a></p>`);
    if (!bots.includes(bot)) return page(response, 404, "<p>Unknown page.</p>");
    if (route === "created") {
      const code = url.searchParams.get("code") ?? "";
      if (url.searchParams.get("state") !== state || !/^[A-Za-z0-9_-]{1,200}$/.test(code)) {
        return page(response, 400, "<p>That link isn't from this setup run. Start again from <a href=\"/\">the setup page</a>.</p>");
      }
      const converted = object((await github.request("POST", `/app-manifests/${code}/conversions`, { auth: "" })).body);
      const pem = string(converted["pem"]);
      const slug = string(converted["slug"]);
      const appId = int(converted["id"]);
      if (!pem || !slug || appId === undefined) throw new Error("GitHub's conversion reply has no App key");
      const secret = await secretAdd(bot, pem);
      keys.set(bot, { appId, pem });
      const user = object((await github.request("GET", `/users/${encodeURIComponent(`${slug}[bot]`)}`, { auth: "" })).body);
      const owner = object(converted["owner"]);
      if (string(owner["type"]) === "User" && int(owner["id"]) !== undefined) {
        result.ownerUserId = int(owner["id"]);
        result.ownerLogin = string(owner["login"]);
      }
      const botUserId = int(user["id"]);
      result.bots[bot] = {
        ...result.bots[bot], appId, slug, clientId: string(converted["client_id"]), ...(botUserId === undefined ? {} : { botUserId }),
      };
      save(values.out, result);
      process.stdout.write(`created ${slug} (App ${appId}, bot user ${String(botUserId)}); key stored as ${secret}\n`);
      return page(response, 200, `<p>Created <b>${escape(slug)}</b> and stored its key as <code>${escape(secret)}</code>.</p>
<p>Next: <a href="${escape(web)}/apps/${escape(slug)}/installations/new">install it</a> on <i>Only select repositories</i>. GitHub brings you back here afterwards.</p><p><a href="/">Back</a></p>`);
    }
    if (route === "installed") {
      const installation = Number(url.searchParams.get("installation_id"));
      if (!Number.isSafeInteger(installation) || installation <= 0) return page(response, 400, "<p>No installation ID in that link.</p>");
      const key = keys.get(bot);
      if (key === undefined) {
        return page(response, 409, "<p>This run didn't create that App, so it can't check the installation. Restart from <a href=\"/\">the setup page</a> and create the App again, or read the installation ID from the App's settings.</p>");
      }
      const found = object((await github.request("GET", `/app/installations/${installation}`, { auth: `Bearer ${jwt(key.appId, key.pem)}`, allow: [404] })).body);
      if (int(found["app_id"]) !== key.appId) return page(response, 400, "<p>That installation doesn't belong to this App.</p>");
      result.bots[bot] = { ...result.bots[bot], installationId: installation };
      save(values.out, result);
      process.stdout.write(`${bot}: installation ${installation}\n`);
      return page(response, 200, `<p>${escape(ROLES[bot]?.name ?? bot)}'s App is installed (installation ${installation}).</p><p><a href="/">Back</a></p>`);
    }
    return page(response, 404, "<p>Unknown page.</p>");
  };

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      page(response, 500, `<p>${escape(error instanceof Error ? error.message : String(error))}</p><p><a href="/">Back</a></p>`);
    });
  });
  server.listen(port, "127.0.0.1", () => {
    process.stdout.write(`open ${base}/ on this host; results go to ${values.out}\n`);
  });
}

void main().catch((error: unknown) => {
  process.exitCode = 1;
  process.stderr.write(`agent-github-setup: ${error instanceof Error ? error.message : String(error)}\n`);
});
