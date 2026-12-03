import { createHmac, randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { integer, listen, name, object, origin, Rejected, request, string } from './protocol.mts';
import type { JsonObject } from './protocol.mts';
import { openVault, recoveryCodes, totp } from './storage.mts';
import type { Entry, State, Totp } from './storage.mts';

const [stateDir, socketDir, recipient, ...bots] = process.argv.slice(2);
if (!stateDir || !socketDir || !recipient) throw new Error('vault configuration is missing');
const vault = openVault(stateDir, recipient);
const browserPath = '/run/agent-vault-browser/control.sock';

function audit(op: string, bot: string, entry?: string, site?: string): void {
  process.stderr.write(`${JSON.stringify({ op, bot, entry, origin: site })}\n`);
}

function metadata(entry: Entry) {
  return { bot: entry.bot, name: entry.name, origin: entry.origin, created: entry.created,
    hasTotp: entry.totp !== undefined, hasRecovery: Boolean(entry.recovery?.length),
    hasNotes: entry.notes !== undefined };
}

function findEntry(state: State, bot: string, entryName: string): Entry {
  const entry = state.entries.find(item => item.bot === bot && item.name === entryName);
  if (!entry) throw new Rejected('vault entry not found');
  return entry;
}

function fromUri(value: unknown): Totp {
  try {
    const uri = new URL(string(value, 2048));
    if (uri.protocol !== 'otpauth:' || uri.hostname !== 'totp') throw new Error('invalid TOTP URI');
    return totp({
      seed: uri.searchParams.get('secret'),
      algorithm: (uri.searchParams.get('algorithm') ?? 'SHA1').toLowerCase(),
      digits: Number(uri.searchParams.get('digits') ?? 6),
      period: Number(uri.searchParams.get('period') ?? 30),
    });
  } catch {
    throw new Rejected('unsupported TOTP setup code');
  }
}

function currentCode(value: Totp): string {
  const bytes: number[] = [];
  let bits = 0;
  let buffer = 0;
  for (const character of value.seed) {
    buffer = (buffer << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 255);
    }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / (1000 * value.period))));
  const hash = createHmac(value.algorithm, Buffer.from(bytes)).update(counter).digest();
  const offset = hash.readUInt8(hash.length - 1) & 15;
  return String((hash.readUInt32BE(offset) & 0x7fffffff) % (10 ** value.digits)).padStart(value.digits, '0');
}

function createEntry(bot: string, message: JsonObject) {
  const state = vault.read();
  const entryName = name(message['name']);
  const site = origin(message['origin']);
  const username = string(message['username']);
  audit('create-request', bot, entryName, site);
  if (state.entries.some(row => row.bot === bot && row.name === entryName))
    throw new Rejected('vault entry already exists');
  const grant = state.grants.find(row => row.bot === bot && row.origin === site && row.expires > Date.now());
  if (!grant) throw new Rejected('an active owner grant is required');
  const entry: Entry = { bot, name: entryName, origin: site, username,
    password: `${randomBytes(24).toString('base64url')}aA1!`,
    created: new Date().toISOString() };
  const grants = state.grants.filter(row => row !== grant);
  if (grant.remaining > 1) grants.push({ ...grant, remaining: grant.remaining - 1 });
  vault.commit({ entries: [...state.entries, entry], grants });
  audit('create', bot, entryName, site);
  return metadata(entry);
}

function fillFields(entry: Entry, selectors: unknown) {
  const fields = Object.entries(object(selectors)).map(([kind, selector]) => {
    let value: string;
    if (kind === 'username') value = entry.username;
    else if (kind === 'password') value = entry.password;
    else if (kind === 'totp' && entry.totp) value = currentCode(entry.totp);
    else throw new Rejected('unavailable fill field');
    return { selector: string(selector, 512), kind, value };
  });
  if (!fields.length) throw new Rejected('at least one fill field is required');
  return fields;
}

const busy = new Set<string>();
async function browser(bot: string, message: JsonObject): Promise<unknown> {
  if (busy.has(bot)) throw new Rejected('browser is busy');
  busy.add(bot);
  try {
    return await request(browserPath, { ...message, bot });
  } catch {
    throw new Rejected('browser action failed or was refused');
  } finally {
    busy.delete(bot);
  }
}

async function agent(bot: string, message: JsonObject): Promise<unknown> {
  const op = message['op'];
  const state = vault.read();
  switch (op) {
    case 'list':
      return state.entries.filter(row => row.bot === bot).map(metadata);
    case 'create':
      return createEntry(bot, message);
    case 'store': {
      const entry = findEntry(state, bot, name(message['name']));
      const updated = { ...entry };
      if (message['field'] === 'notes') updated.notes = string(message['value']);
      else if (message['field'] === 'recovery') updated.recovery = recoveryCodes(message['value']);
      else if (message['field'] === 'totp') updated.totp = fromUri(message['value']);
      else throw new Rejected('unsupported storage field');
      vault.commit({ ...state, entries: state.entries.map(row => row === entry ? updated : row) });
      audit('store', bot, entry.name, entry.origin);
      return metadata(updated);
    }
    case 'navigate': {
      const url = string(message['url']);
      let site: string;
      try {
        const parsed = new URL(url);
        if (parsed.username || parsed.password) throw new Error('URL credentials are forbidden');
        site = origin(parsed.origin);
      } catch {
        throw new Rejected('invalid navigation URL');
      }
      audit('navigate-request', bot, undefined, site);
      return browser(bot, { op, url });
    }
    case 'click':
    case 'wait':
      return browser(bot, { op, selector: string(message['selector'], 512) });
    case 'type':
      return browser(bot, { op, selector: string(message['selector'], 512), text: string(message['text']) });
    case 'text':
    case 'tree':
    case 'screenshot':
      return browser(bot, { op });
    case 'fill': {
      const entry = findEntry(state, bot, name(message['name']));
      const fields = fillFields(entry, message['selectors']);
      audit('use', bot, entry.name, entry.origin);
      await browser(bot, { op, origin: entry.origin, fields });
      audit('fill', bot, entry.name, entry.origin);
      return metadata(entry);
    }
    case 'capture': {
      const entry = findEntry(state, bot, name(message['name']));
      audit('capture-request', bot, entry.name, entry.origin);
      const code = fromUri(await browser(bot, { op, origin: entry.origin, selector: string(message['selector'], 512) }));
      const latest = vault.read();
      if (!latest.entries.includes(entry)) throw new Rejected('entry changed during capture');
      const updated = { ...entry, totp: code };
      vault.commit({ ...latest, entries: latest.entries.map(row => row === entry ? updated : row) });
      audit('capture', bot, entry.name, entry.origin);
      return metadata(updated);
    }
    default:
      throw new Rejected('unknown agent operation');
  }
}

function owner(message: JsonObject): unknown {
  const state = vault.read();
  const op = message['op'];
  switch (op) {
    case 'list':
      return state.entries.map(metadata);
    case 'export':
      audit('owner-export', 'owner');
      return state.entries;
    case 'grant-list':
      return state.grants.filter(row => row.expires > Date.now());
    case 'show':
    case 'remove': {
      const bot = name(message['bot']);
      const entry = findEntry(state, bot, name(message['name']));
      audit(`owner-${op}`, bot, entry.name, entry.origin);
      if (op === 'show') return entry;
      vault.commit({ ...state, entries: state.entries.filter(row => row !== entry) });
      return metadata(entry);
    }
    case 'grant':
    case 'grant-revoke': {
      const bot = name(message['bot']);
      if (!bots.includes(bot)) throw new Rejected('unknown bot');
      const site = origin(message['origin']);
      const grants = state.grants.filter(row => row.expires > Date.now() && (row.bot !== bot || row.origin !== site));
      if (op === 'grant') grants.push({ bot, origin: site, expires: Date.now() + integer(message['ttl'], 604800) * 1000,
        remaining: integer(message['uses'], 100) });
      audit(op, bot, undefined, site);
      vault.commit({ ...state, grants });
      return grants.filter(row => row.bot === bot && row.origin === site);
    }
    default:
      throw new Rejected('unknown owner operation');
  }
}

const admin = join(socketDir, 'owner.sock');
rmSync(admin, { force: true });
await listen(admin, 0o600, owner);
for (const bot of bots) {
  const path = join(socketDir, 'agent', name(bot), 'vault.sock');
  rmSync(path, { force: true });
  await listen(path, 0o660, message => agent(bot, message));
}
