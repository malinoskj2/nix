import { writeFileSync } from 'node:fs';
import { name, Rejected, request, string } from './protocol.mts';
import type { JsonObject } from './protocol.mts';

const root = '/run/agent-broker/vault';
const args = process.argv.slice(2);
const owner = args[0] === '--owner';
let socket = process.env['AGENT_VAULT_SOCKET'] ?? '/run/agent-vault/vault.sock';
const usage = `agent-vault list | create NAME ORIGIN USERNAME
agent-vault store NAME username|password|notes|recovery|totp < FILE
agent-vault navigate URL | click SELECTOR | type SELECTOR TEXT | wait SELECTOR
agent-vault text | tree | screenshot FILE
agent-vault fill NAME FIELD SELECTOR [FIELD SELECTOR ...] | capture NAME SELECTOR
Host bot sessions use agent-vault --host-bot BOT COMMAND.

secret agent-vault list | show BOT NAME | remove BOT NAME | export FILE
secret agent-vault grant BOT ORIGIN TTL_SECONDS MAX_USES | grant-list | grant-revoke BOT ORIGIN
secret agent-vault audit`;

async function input(): Promise<string> {
  process.stdin.setEncoding('utf8');
  let text = '';
  for await (const chunk of process.stdin) {
    if (typeof chunk !== 'string') throw new Rejected('expected text input');
    text += chunk;
    if (text.length > 16_000) throw new Rejected('input is too large');
  }
  return text.trimEnd();
}

interface Command {
  message: JsonObject;
  output?: string;
}

function exact(words: string[], count: number): void {
  if (words.length !== count) throw new Rejected(usage);
}

function ownerCommand(words: string[]): Command {
  const [op, first, second, third, fourth] = words;
  switch (op) {
    case 'list':
    case 'grant-list':
      exact(words, 1);
      return { message: { op } };
    case 'export':
      exact(words, 2);
      return { message: { op }, output: string(first) };
    case 'show':
    case 'remove':
      exact(words, 3);
      return { message: { op, bot: first, name: second } };
    case 'grant':
      exact(words, 5);
      return { message: { op, bot: first, origin: second, ttl: Number(third), uses: Number(fourth) } };
    case 'grant-revoke':
      exact(words, 3);
      return { message: { op, bot: first, origin: second } };
    default:
      throw new Rejected(usage);
  }
}

function fillSelectors(words: string[]): Record<string, string> {
  if (words.length < 2 || words.length % 2 !== 0) throw new Rejected(usage);
  const selectors = new Map<string, string>();
  for (let i = 0; i < words.length; i += 2) {
    const kind = words[i];
    const selector = words[i + 1];
    if (!kind || !selector || selectors.has(kind)) throw new Rejected('invalid fill field');
    selectors.set(kind, selector);
  }
  return Object.fromEntries(selectors);
}

async function agentCommand(words: string[]): Promise<Command> {
  const [op, first, second, third] = words;
  switch (op) {
    case 'list':
    case 'text':
    case 'tree':
      exact(words, 1);
      return { message: { op } };
    case 'create':
      exact(words, 4);
      return { message: { op, name: first, origin: second, username: third } };
    case 'store': {
      exact(words, 3);
      const body = await input();
      return { message: { op, name: first, field: second,
        value: second === 'recovery' ? body.split(/\r?\n/).filter(Boolean) : body } };
    }
    case 'navigate':
      exact(words, 2);
      return { message: { op, url: first } };
    case 'click':
    case 'wait':
      exact(words, 2);
      return { message: { op, selector: first } };
    case 'type':
      exact(words, 3);
      return { message: { op, selector: first, text: second } };
    case 'screenshot':
      exact(words, 2);
      return { message: { op }, output: string(first) };
    case 'fill':
      return { message: { op, name: first, selectors: fillSelectors(words.slice(2)) } };
    case 'capture':
      exact(words, 3);
      return { message: { op, name: first, selector: second } };
    default:
      throw new Rejected(usage);
  }
}

try {
  if (owner) {
    args.shift();
    if (process.geteuid?.() !== 0) throw new Rejected('the owner commands require root');
    socket = `${root}/owner.sock`;
  } else if (args[0] === '--host-bot') {
    socket = `${root}/agent/${name(args[1])}/vault.sock`;
    args.splice(0, 2);
  }
  if (!args.length || args[0] === '--help') {
    process.stdout.write(`${usage}\n`);
  } else {
    const { message, output } = owner ? ownerCommand(args) : await agentCommand(args);
    const result = await request(socket, message, owner ? 75_000 : 155_000);
    if (output) {
      const screenshot = message['op'] === 'screenshot';
      if (screenshot && typeof result !== 'string') throw new Rejected('invalid screenshot reply');
      const data = typeof result === 'string' && screenshot ? Buffer.from(result, 'base64') : `${JSON.stringify(result, null, 2)}\n`;
      writeFileSync(output, data, { mode: 0o600, flag: 'wx' });
    } else {
      process.stdout.write(`${typeof result === 'string' ? result : JSON.stringify(result, null, 2)}\n`);
    }
  }
} catch (error) {
  process.stderr.write(`agent-vault: ${error instanceof Rejected ? error.message : 'request or output failed'}\n`);
  process.exitCode = 1;
}
