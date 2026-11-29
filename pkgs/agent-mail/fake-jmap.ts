import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { once } from "node:events";
import { array, object, objects, parseJson, string, strings } from "./protocol.ts";
import type { JsonObject } from "./protocol.ts";

export const TOKEN = "test-token-value";
export const KANNA = "kanna@example.com";
export const TOHRU = "tohru@example.com";
export const OWNER = "jesse@example.com";
export const BOB = "bob@gmail.test";
const RECEIVED = "2026-11-28T12:00:00Z";

interface Header { name: string; value: string }

export function header(name: string, value: string): Header {
  return { name, value: ` ${value}` };
}

export function fastmailAuth(domain: string, result = "pass"): Header {
  return header(
    "Authentication-Results",
    `phl-mx-03.messagingengine.com;\r\n    dkim=none;\r\n    dmarc=${result
       } policy.published-domain-policy=none\r\n      header.from=${domain}`,
  );
}

export function email(id: string, from: string, to: string, {
  subject, receivedAt = RECEIVED, cc = [], headers = [], mailbox = "inbox", delivered = to,
}: {
  subject: string;
  receivedAt?: string;
  cc?: string[];
  headers?: ReturnType<typeof header>[];
  mailbox?: string;
  delivered?: string;
}): JsonObject {
  return {
    id, threadId: `t${id}`, receivedAt, from: [{ name: "Someone", email: from }],
    to: [{ name: null, email: to }], cc: cc.map((address) => ({ name: null, email: address })),
    subject, keywords: {}, mailboxIds: { [mailbox]: true }, preview: "",
    headers: [header("X-Delivered-to", delivered), ...headers, header("Message-ID", `<${id}@sender.test>`)],
    body: `secret body of ${id}`,
  };
}

function matches(message: JsonObject, condition: JsonObject): boolean {
  const { operator, conditions, inMailboxOtherThan, notKeyword, to, cc } = condition;
  if (typeof operator === "string") {
    const results = objects(conditions).map((part) => matches(message, part));
    return operator === "AND" ? results.every(Boolean) : results.some(Boolean);
  }
  if (Array.isArray(inMailboxOtherThan)) {
    return Object.keys(object(message["mailboxIds"])).some((box) => !inMailboxOtherThan.includes(box));
  }
  if (typeof notKeyword === "string") return !Object.hasOwn(object(message["keywords"]), notKeyword);
  if (typeof to === "string") return objects(message["to"]).some((address) => string(address["email"]).includes(to));
  if (typeof cc === "string") return objects(message["cc"]).some((address) => string(address["email"]).includes(cc));
  const [name = "", value = ""] = strings(condition["header"]);
  if (!name) return true;
  return objects(message["headers"]).some((item) =>
    string(item["name"]).toLowerCase() === name.toLowerCase() && string(item["value"]).includes(value)
  );
}

function patch(message: JsonObject, changes: JsonObject): void {
  for (const [path, value] of Object.entries(changes)) {
    const [kind = "", key = ""] = path.split("/");
    const field = object(message[kind]);
    if (value === null) Reflect.deleteProperty(field, key);
    else field[key] = value;
  }
}

function useReference(args: JsonObject, replies: Map<string, JsonObject>): JsonObject {
  const ref = object(args["#ids"]);
  if (args["#ids"] === undefined) return args;
  return { ...args, ids: replies.get(string(ref["resultOf"]))?.[string(ref["path"]).slice(1)] };
}

export class FakeJmap {
  readonly emails = new Map<string, JsonObject>();
  readonly identities = [{ id: "jesse-id", name: "Jesse", email: OWNER }];
  readonly submissions: JsonObject[] = [];
  readonly server: Server;
  identitySets = 0;
  dropSubmissionReply = 0;
  refuseSubmission = false;
  failFiling = false;
  submissionReached: (() => void) | undefined;
  rewriteResponses: ((responses: unknown[][]) => unknown[][]) | undefined;
  private lastCreated = "";
  private nextEmail = 0;

  constructor() {
    this.server = createServer((request, response) => {
      void this.serve(request, response).catch((error: unknown) => response.destroy(error instanceof Error ? error : undefined));
    });
  }

  async listen(): Promise<string> {
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    return `${this.baseUrl()}/session`;
  }

  private baseUrl(): string {
    const address = this.server.address();
    if (address === null || typeof address === "string") throw new Error("fixture is not listening");
    return `http://127.0.0.1:${address.port}`;
  }

  private async serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.headers.authorization !== `Bearer ${TOKEN}`) {
      response.writeHead(401).end();
      return;
    }
    if (request.method === "GET" && request.url === "/session") {
      response.end(JSON.stringify({
        apiUrl: `${this.baseUrl()}/api/`,
        primaryAccounts: { "urn:ietf:params:jmap:mail": "acct" },
      }));
      return;
    }
    if (request.url !== "/api/" || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      if (Buffer.isBuffer(chunk)) chunks.push(chunk);
    }
    const calls = array(object(parseJson(Buffer.concat(chunks).toString("utf8")))["methodCalls"]).map(array);
    const isSubmission = calls.some(([name]) => name === "EmailSubmission/set");
    if (isSubmission && this.submissionReached) {
      this.submissionReached();
      return;
    }

    const replies = new Map<string, JsonObject>();
    const responses: unknown[][] = [];
    for (const [name, input, tag] of calls) {
      const args = useReference(object(input), replies);
      const [reply, implicit] = this.run(string(name), args);
      replies.set(string(tag), reply);
      responses.push([name, reply, tag]);
      if (implicit) responses.push(["Email/set", implicit, tag]);
    }
    if (isSubmission && this.dropSubmissionReply > 0) {
      this.dropSubmissionReply--;
      response.destroy();
      return;
    }
    response.end(JSON.stringify({ methodResponses: this.rewriteResponses?.(responses) ?? responses }));
  }

  private run(name: string, args: JsonObject): [JsonObject, JsonObject?] {
    switch (name) {
      case "Mailbox/get":
        return [{ list: ["inbox", "drafts", "sent", "trash", "junk"].map((role) => ({ id: role, role })) }];
      case "Identity/get": return [{ list: this.identities }];
      case "Identity/set": {
        this.identitySets++;
        const identity = { id: `id-${this.identities.length}`, name: "", email: "", ...object(object(args["create"])["n"]) };
        this.identities.push(identity);
        return [{ created: { n: { id: identity.id } } }];
      }
      case "Email/query": return [this.query(args)];
      case "Email/get": return [this.get(args)];
      case "Email/set": return [this.set(args)];
      case "EmailSubmission/set": return this.submit(args);
      default: throw new Error(`unknown fixture method ${name}`);
    }
  }

  private query(args: JsonObject): JsonObject {
    const found = [...this.emails.values()].filter((item) => matches(item, object(args["filter"])));
    found.sort((a, b) => string(b["receivedAt"]).localeCompare(string(a["receivedAt"])));
    const limit = typeof args["limit"] === "number" ? args["limit"] : 50;
    return { ids: found.slice(0, limit).map((item) => item["id"]) };
  }

  private get(args: JsonObject): JsonObject {
    const properties = strings(args["properties"]);
    const list = strings(args["ids"]).flatMap((id) => {
      const original = this.emails.get(id);
      if (!original) return [];
      const item = Object.fromEntries(properties.map((key) => [key, original[key] ?? null]));
      item["id"] = id;
      if (properties.includes("textBody")) {
        item["textBody"] = [{ partId: "1", type: "text/plain" }];
        item["bodyValues"] = { "1": { value: original["body"], isTruncated: false } };
      }
      return [item];
    });
    return { list };
  }

  private set(args: JsonObject): JsonObject {
    const created: JsonObject = {};
    for (const [key, input] of Object.entries(object(args["create"]))) {
      const value = object(input);
      const id = `m${this.nextEmail++}`;
      this.emails.set(id, {
        ...value, id, receivedAt: "2026-11-28T13:00:00Z",
        headers: [header("Message-ID", `<${strings(value["messageId"])[0]}>`)],
        body: object(object(value["bodyValues"])["b"])["value"],
      });
      this.lastCreated = id;
      created[key] = { id };
    }
    for (const id of strings(args["destroy"])) this.emails.delete(id);
    for (const [id, changes] of Object.entries(object(args["update"]))) {
      const item = this.emails.get(id);
      if (item) patch(item, object(changes));
    }
    return { created };
  }

  private submit(args: JsonObject): [JsonObject, JsonObject?] {
    if (this.refuseSubmission) return [{ notCreated: { s: { type: "forbiddenToSend" } } }];
    this.submissions.push(object(object(args["create"])["s"]));
    const id = this.lastCreated;
    const created = { s: { id: `sub${this.submissions.length}` } };
    if (this.failFiling) return [{ created }, { updated: null, notUpdated: { [id]: { type: "serverFail" } } }];
    const message = this.emails.get(id);
    if (!message) throw new Error("fixture has no draft");
    patch(message, object(object(args["onSuccessUpdateEmail"])["#s"]));
    return [{ created }, { updated: { [id]: null }, notUpdated: null }];
  }
}
