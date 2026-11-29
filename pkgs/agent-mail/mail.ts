import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Config } from "./config.ts";
import { addresses, admitSend, Grants } from "./grants.ts";
import type { Jmap, Replies, Roles } from "./jmap.ts";
import { headerValues, MAX_SUBJECT, MAX_TEXT, messageIds, Messages } from "./messages.ts";
import { characters, clip, display, DOMAIN, isObject, object, objects, repr, Refused, string } from "./protocol.ts";
import type { JsonObject, Log } from "./protocol.ts";
import { nowSeconds } from "./state.ts";
import type { Grant, SendRecord, State } from "./state.ts";

interface Identity {
  id: string;
  name: unknown;
}

interface Submission {
  email: JsonObject;
  identityId: string;
  me: string;
  recipients: string[];
  roles: Roles;
}

export class Mail {
  readonly grants: Grants;
  private readonly config: Config;
  private readonly jmap: Jmap;
  private readonly state: State;
  private readonly messages: Messages;
  private readonly log: Log;
  private readonly identityCreations = new Map<string, Promise<unknown>>();

  constructor(config: Config, jmap: Jmap, state: State, log: Log) {
    this.config = config;
    this.jmap = jmap;
    this.state = state;
    this.messages = new Messages(state, jmap, log);
    this.log = log;
    this.grants = new Grants(state, Object.keys(config.agents), log);
  }

  private domain(): string {
    let domain: string;
    try {
      domain = readFileSync(this.config.domainFile, "utf8").trim().toLowerCase();
    } catch {
      domain = "";
    }
    if (!DOMAIN.test(domain)) {
      throw new Refused(
        "the mail broker has no mail domain yet; the owner adds fastmail-domain-agent with `secret add`",
      );
    }
    return domain;
  }

  private name(agent: string): string {
    const profile = this.config.agents[agent];
    if (!profile) throw new Error("unknown configured agent");
    return profile.name;
  }

  private async findIdentity(me: string): Promise<Identity | undefined> {
    const reply = await this.jmap.call(["Identity/get", {}, "i"]);
    const entry = objects(reply.get("i")["list"]).find((identity) => string(identity["email"]).toLowerCase() === me);
    if (!entry) return undefined;
    const id = string(entry["id"]);
    if (!id) throw new Refused("Fastmail returned an identity without an id");
    return { id, name: entry["name"] ?? null };
  }

  private async identityStatus(agent: string) {
    const address = `${agent}@${this.domain()}`;
    const identity = await this.findIdentity(address);
    if (!identity) return { ok: true, exists: false, address, name: this.name(agent) };
    return { ok: true, exists: true, address, ...identity };
  }

  private async identityCreate(agent: string, address: string) {
    const previous = this.identityCreations.get(agent) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(async () => {
      const existing = await this.findIdentity(address);
      if (existing) {
        this.log({ event: "identity-create", agent, result: "exists", id: existing.id });
        return { ok: true, exists: true, address, ...existing, created: false };
      }
      const name = this.name(agent);
      const reply = (await this.jmap.call(["Identity/set", { create: { n: { name, email: address } } }, "s"])).get("s");
      const id = string(object(object(reply["created"])["n"])["id"]);
      if (!id) {
        const error = object(object(reply["notCreated"])["n"]);
        this.log({ event: "identity-create", agent, result: "refused", error: clip(error["type"]) });
        throw new Refused(`Fastmail refused the identity: ${display(error["type"])} ${clip(error["description"])}`);
      }
      this.log({ event: "identity-create", agent, result: "created", id });
      return { ok: true, exists: true, address, name, id, created: true };
    });
    this.identityCreations.set(agent, operation);
    try {
      return await operation;
    } finally {
      if (this.identityCreations.get(agent) === operation) this.identityCreations.delete(agent);
    }
  }

  private async send(agent: string, request: JsonObject) {
    const to = addresses(request["to"]);
    const cc = addresses(request["cc"]);
    const recipients = [...new Set([...to, ...cc])];
    if (!to.length) throw new Refused("a message needs at least one To address");
    if (recipients.length > 10) throw new Refused("at most 10 recipients");
    const { subject: rawSubject, text, grant: grantId, replyTo } = request;
    if (typeof rawSubject !== "string" || !rawSubject.trim()) throw new Refused("a message needs a subject");
    const subject = characters(rawSubject.replaceAll(/[\r\n]+/g, " ").trim(), MAX_SUBJECT);
    if (typeof text !== "string" || Buffer.byteLength(text) > MAX_TEXT) {
      throw new Refused(`the text must be a string of at most ${MAX_TEXT >> 10} KiB`);
    }
    if (!text.isWellFormed()) throw new Refused("the text must contain valid Unicode");
    return this.state.withLock(async () => {
      const domain = this.domain();
      const owners = new Set([
        ...this.config.ownerLocalParts.map((part) => `${part}@${domain}`),
        ...this.config.ownerAddresses.map((address) => address.toLowerCase()),
      ]);
      const grant = admitSend({ state: this.state, agent, recipients, grantId, owners, limits: this.config.limits });
      const me = `${agent}@${domain}`;
      const parent = replyTo == null ? undefined : await this.messages.fetch(me, replyTo, "summary");
      const identity = await this.findIdentity(me) ?? await this.identityCreate(agent, me);
      const messageId = `${randomBytes(16).toString("hex")}.agent-mail@${domain}`;
      const roles = await this.jmap.roles();
      const email: JsonObject = {
        mailboxIds: { [roles.drafts]: true },
        keywords: { "$draft": true, "$seen": true },
        from: [{ name: this.name(agent), email: me }],
        to: to.map((address) => ({ email: address })),
        cc: cc.map((address) => ({ email: address })),
        subject,
        messageId: [messageId],
        bodyValues: { b: { value: text } },
        textBody: [{ partId: "b", type: "text/plain" }],
      };
      if (parent) {
        const parentId = messageIds(headerValues(parent, "Message-ID").join(" "))[0];
        if (parentId !== undefined) {
          email["inReplyTo"] = [parentId];
          email["references"] = [...messageIds(headerValues(parent, "References").join(" ")), parentId].slice(-20);
        }
      }
      const record: SendRecord = {
        agent, ts: nowSeconds(), messageId, grant: grant?.id ?? null, status: "pending", to: recipients, subject: clip(subject),
      };
      // The reservation survives a lost HTTP reply or a process crash after submission.
      this.state.sends.push(record);
      if (grant) {
        grant.sends++;
        grant.messageIds.push(messageId);
      }
      this.state.save();
      const id = await this.deliver(record, grant, { email, identityId: identity.id, me, recipients, roles });
      this.log({ event: "send", agent, result: "sent", to: recipients, subject: record.subject, grant: record.grant, id });
      return { ok: true, id, messageId, from: me, to: recipients, grant: record.grant };
    });
  }

  private uncertain(record: SendRecord, message: string, error?: unknown): never {
    record.status = "uncertain";
    this.state.save();
    this.log({
      event: "send", agent: record.agent, result: "uncertain", to: record.to, subject: record.subject,
      ...(error === undefined ? {} : { error: clip(error) }),
    });
    throw new Refused(
      `${message} It still counts against your limits; don't send it again. \`agent-mail sent\` checks Fastmail for it by Message-ID.`,
    );
  }

  private async deliver(record: SendRecord, grant: Grant | undefined, submission: Submission): Promise<string> {
    let reply: Replies;
    try {
      reply = await this.submit(submission);
    } catch (error) {
      this.uncertain(record, `the send's outcome is unknown (${clip(error, 120)}).`, error);
    }
    const draft = object(object(reply.get("e")["created"])["e"]);
    const id = string(draft["id"]);
    const result = reply.get("s");
    const submissionId = string(object(object(result["created"])["s"])["id"]).trim();
    const refusal = object(result["notCreated"])["s"];
    if (!submissionId && isObject(refusal) && Object.keys(refusal).length) {
      return this.release(record, grant, id, object(resultForEmail(reply, refusal)));
    }
    if (!submissionId || !id) {
      this.uncertain(record, "Fastmail's answer neither confirmed nor refused the submission.");
    }

    const filing = reply.extra.find(([name, , tag]) => name === "Email/set" && tag === "s")?.[1];
    if (!filing || !Object.keys(object(filing["updated"])).length || Object.keys(object(filing["notUpdated"])).length) {
      this.log({ event: "send-filing", agent: record.agent, result: "failed", messageId: record.messageId });
    }
    record.status = "sent";
    record.emailId = id;
    this.state.save();
    return id;
  }

  private async release(record: SendRecord, grant: Grant | undefined, id: string, error: JsonObject): Promise<never> {
    this.state.sends = this.state.sends.filter((entry) => entry !== record);
    if (grant) {
      grant.sends--;
      grant.messageIds = grant.messageIds.filter((mid) => mid !== record.messageId);
    }
    this.state.save();
    if (id) {
      try {
        await this.jmap.call(["Email/set", { destroy: [id] }, "d"]);
      } catch (cause) {
        if (!(cause instanceof Refused)) throw cause;
      }
    }
    this.log({
      event: "send", agent: record.agent, result: "failed", to: record.to, subject: record.subject, error: clip(error["type"]),
    });
    throw new Refused(`Fastmail didn't send it: ${display(error["type"])} ${clip(error["description"])}`);
  }

  private async submit({ email, identityId, me, recipients, roles }: Submission): Promise<Replies> {
    return this.jmap.call(
      ["Email/set", { create: { e: email } }, "e"],
      ["EmailSubmission/set", {
        create: {
          s: {
            identityId, emailId: "#e",
            envelope: { mailFrom: { email: me }, rcptTo: recipients.map((address) => ({ email: address })) },
          },
        },
        onSuccessUpdateEmail: {
          "#s": { [`mailboxIds/${roles.drafts}`]: null, [`mailboxIds/${roles.sent}`]: true, "keywords/$draft": null },
        },
      }, "s"],
    );
  }

  private async sent(agent: string) {
    return this.state.withLock(async () => {
      const records = this.state.sends.filter((entry) => entry.agent === agent);
      let changed = false;
      for (const record of records) {
        if (record.status === "sent" || !record.messageId) continue;
        const reply = await this.jmap.call(
          ["Email/query", { filter: { header: ["Message-ID", `<${record.messageId}>`] }, limit: 5 }, "q"],
          ["Email/get", {
            "#ids": { resultOf: "q", name: "Email/query", path: "/ids" },
            properties: ["mailboxIds", "keywords", "headers"],
          }, "g"],
        );
        const { sent } = await this.jmap.roles();
        if (objects(reply.get("g")["list"]).some((email) =>
          messageIds(headerValues(email, "Message-ID").join(" ")).includes(record.messageId)
          && Object.hasOwn(object(email["mailboxIds"]), sent) && !Object.hasOwn(object(email["keywords"]), "$draft")
        )) {
          record.status = "sent";
          changed = true;
          this.log({ event: "reconcile", agent, messageId: record.messageId, result: "sent" });
        }
      }
      if (changed) this.state.save();
      return {
        ok: true,
        sends: records.map(({ ts, messageId, status, to, subject, grant }) => ({ ts, messageId, status, to, subject, grant })),
      };
    });
  }

  agent(agent: string, request: JsonObject): JsonObject | Promise<JsonObject> {
    const { op } = request;
    switch (op) {
      case "identity-status": return this.identityStatus(agent);
      case "identity-create": return this.identityCreate(agent, `${agent}@${this.domain()}`);
      case "list": return this.messages.list(agent, `${agent}@${this.domain()}`, request);
      case "get": return this.messages.get(agent, `${agent}@${this.domain()}`, request);
      case "send": return this.send(agent, request);
      case "grants": return this.grants.list([agent]);
      case "sent": return this.sent(agent);
      default: throw new Refused(`unknown op ${repr(op)}`);
    }
  }
}

function resultForEmail(reply: Replies, refusal: JsonObject): JsonObject {
  const error = object(object(reply.get("e")["notCreated"])["e"]);
  return Object.keys(error).length ? error : refusal;
}
