import { sign } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import type { IncomingMessage, RequestOptions } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { jsonObject, Refused, TimedOut } from "./protocol.ts";

interface AppConfig {
  readonly appId: unknown;
  readonly installationId: unknown;
  readonly keyFile: unknown;
  readonly api: string;
}

interface AppCredentials {
  readonly appId: string | number;
  readonly installationId: string | number;
  readonly keyFile: string;
}

function configuredId(value: unknown): value is string | number {
  return (typeof value === "string" && value.length > 0) || (typeof value === "number" && value !== 0);
}

export const httpAgent = new HttpAgent({ keepAlive: true, proxyEnv: process.env });
export const httpsAgent = new HttpsAgent({ keepAlive: true, proxyEnv: process.env });
const MAX_API_BODY = 2 * 1024 * 1024;

async function exchange(url: URL, options: RequestOptions, body: Buffer | undefined): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = url.protocol === "https:"
      ? httpsRequest(url, { ...options, agent: httpsAgent }, resolve)
      : httpRequest(url, { ...options, agent: httpAgent }, resolve);
    request.once("error", reject);
    request.end(body);
  });
}

async function readBody(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > MAX_API_BODY) throw new Refused("GitHub response is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length).toString("utf8");
}

async function exchangeFollowingRedirects(url: URL, options: RequestOptions, body: Buffer | undefined): Promise<IncomingMessage> {
  let target = url;
  for (let redirects = 0; ; redirects++) {
    const response = await exchange(target, options, body);
    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    if (options.method !== "GET" || status < 300 || status >= 400 || location === undefined) return response;

    response.destroy();
    target = new URL(location, target);
    if (target.origin !== url.origin || redirects >= 4) throw new Refused("GitHub returned an unexpected redirect");
  }
}

export class GitHub {
  private readonly config: AppConfig;

  constructor(config: AppConfig) {
    this.config = config;
  }

  async credentials(): Promise<AppCredentials> {
    const { appId, installationId, keyFile } = this.config;
    if (!configuredId(appId) || !configuredId(installationId)) {
      throw new Refused(
        "pushing isn't set up yet: the owner has to create this bot's GitHub App and set its appId and "
        + "installationId in agentBroker.github.bots (see docs/agent-github-setup.md)",
      );
    }

    const missingKey = "the broker has no key for this bot's GitHub App yet: the owner has to add github-app-<bot>-key with `secret add`";
    if (typeof keyFile !== "string" || !keyFile) throw new Refused(missingKey);
    try {
      await access(keyFile);
    } catch (error) {
      throw new Refused(missingKey, { cause: error });
    }
    return { appId, installationId, keyFile };
  }

  private async jwt(credentials: AppCredentials): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
    const claims = Buffer.from(JSON.stringify({
      iat: now - 60,
      exp: now + 540,
      iss: String(credentials.appId),
    })).toString("base64url");
    const payload = `${header}.${claims}`;

    try {
      const signature = sign("sha256", Buffer.from(payload), await readFile(credentials.keyFile));
      return `${payload}.${signature.toString("base64url")}`;
    } catch (error) {
      throw new Refused("could not sign with the GitHub App key", { cause: error });
    }
  }

  private async request(
    method: string,
    path: string,
    authorization: string,
    body?: object,
  ): Promise<Record<string, unknown>> {
    const signal = AbortSignal.timeout(30_000);
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers = {
      Accept: "application/vnd.github+json",
      Authorization: authorization,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "agent-push",
      ...(data === undefined ? {} : { "Content-Type": "application/json", "Content-Length": data.byteLength }),
    };
    let payload: string;
    try {
      const url = new URL(`${this.config.api}${path}`);
      const response = await exchangeFollowingRedirects(url, { method, headers, signal }, data);
      const status = response.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        response.destroy();
        throw new Refused(`GitHub answered ${status} for ${method} ${path.split("?")[0]}`);
      }
      payload = await readBody(response);
    } catch (error) {
      if (error instanceof Refused) throw error;
      if (signal.aborted) throw new TimedOut("GitHub request timed out", { cause: error });
      throw new Refused("GitHub is unreachable", { cause: error });
    }

    try {
      return payload ? jsonObject(payload) : {};
    } catch (error) {
      throw new Refused("GitHub returned invalid JSON", { cause: error });
    }
  }

  async token(repo: string, credentials: AppCredentials, options: { readonly workflows?: boolean } = {}): Promise<string> {
    const workflows = options.workflows === true;
    const missing = `this push changes .github/workflows/, which needs the GitHub App's workflows: write; `
      + "the owner has to grant the App the Workflows permission and accept it on the installation";
    let reply: Record<string, unknown>;
    try {
      reply = await this.request(
        "POST",
        `/app/installations/${credentials.installationId}/access_tokens`,
        `Bearer ${await this.jwt(credentials)}`,
        {
          repositories: [repo.split("/")[1]],
          permissions: workflows ? { contents: "write", workflows: "write" } : { contents: "write" },
        },
      );
    } catch (error) {
      if (workflows && error instanceof Refused) throw new Refused(`${missing} (${error.message})`, { cause: error });
      throw error;
    }
    const token = reply["token"];
    if (typeof token !== "string" || !token) throw new Refused("GitHub gave no installation token");
    if (workflows) {
      const granted = reply["permissions"];
      if (typeof granted !== "object" || granted === null || (granted as Record<string, unknown>)["workflows"] !== "write") {
        await this.revoke(token);
        throw new Refused(missing);
      }
    }
    return token;
  }

  async defaultBranch(repo: string, token: string): Promise<string> {
    const branch = (await this.request("GET", `/repos/${repo}`, `token ${token}`))["default_branch"];
    if (typeof branch !== "string" || branch.length === 0) throw new Refused("GitHub returned no valid default branch");
    return branch;
  }

  async revoke(token: string): Promise<void> {
    try {
      await this.request("DELETE", "/installation/token", `token ${token}`);
    } catch (error) {
      if (!(error instanceof Refused || error instanceof TimedOut)) throw error;
    }
  }
}
