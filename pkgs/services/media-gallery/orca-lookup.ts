import { execFile } from 'node:child_process';
import { createConnection } from 'node:net';
import { text } from 'node:stream/consumers';
import { config } from './config.ts';
import { isRecord } from './manifest.ts';

export interface OrcaReply {
  stdout: string;
  stderr: string;
  ok: boolean;
}

const unanswered: OrcaReply = { stdout: '', stderr: '', ok: false };
const lookups = new Map([
  ['worker-show', { option: '--dispatch', id: /^ctx_[a-z0-9]{1,64}$/u }],
  ['request-show', { option: '--request', id: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u }],
]);

export async function callOrca(executable: string, args: string[], body?: string): Promise<OrcaReply> {
  return new Promise(resolve => {
    const child = execFile(executable, ['orchestration', ...args], {
      timeout: 15_000, maxBuffer: 128 * 1024, killSignal: 'SIGKILL',
    }, (error, stdout, stderr) => { resolve({ stdout, stderr, ok: error === null }); });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(body);
  });
}

export function decoded(data: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(data);
    return isRecord(value) ? value : undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

export interface Lookup {
  command: 'worker-show' | 'request-show';
  id: string;
}

function lookupArguments(value: unknown): string[] | undefined {
  if (!isRecord(value) || typeof value['command'] !== 'string' || typeof value['id'] !== 'string') return undefined;
  const { command, id } = value;
  const lookup = lookups.get(command);
  if (!lookup?.id.test(id)) return undefined;
  return [command, lookup.option, id, '--json', '--full', '--environment', 'local'];
}

async function askService(path: string, lookup: Lookup): Promise<OrcaReply> {
  const socket = createConnection({ path });
  const deadline = setTimeout(() => { socket.destroy(new Error('Orca lookup timed out')); }, 20_000);
  try {
    socket.end(`${JSON.stringify(lookup)}\n`);
    const reply = decoded(await text(socket));
    if (typeof reply?.['stdout'] !== 'string' || typeof reply['stderr'] !== 'string' || typeof reply['ok'] !== 'boolean') return unanswered;
    return { stdout: reply['stdout'], stderr: reply['stderr'], ok: reply['ok'] };
  } catch (error) {
    process.stderr.write(`media-gallery: Orca lookup failed: ${String(error)}\n`);
    return unanswered;
  } finally {
    clearTimeout(deadline);
    socket.destroy();
  }
}

// The hub's jail holds neither Orca's runtime token nor its socket, so there it asks the lookup service.
export async function hostOrca(lookup: Lookup): Promise<OrcaReply> {
  if (config.reviewSocket !== undefined) return askService(config.reviewSocket, lookup);
  const args = lookupArguments(lookup);
  return args === undefined ? unanswered : callOrca(config.reviewOrca, args);
}

// One connection of the lookup service: a request on stdin, its reply on stdout, and nothing but these two reads.
export async function answerLookup(): Promise<void> {
  let request = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    request += String(chunk);
    if (request.length > 1024) break;
  }
  const args = lookupArguments(decoded(request));
  process.stdout.write(JSON.stringify(args === undefined ? unanswered : await callOrca(config.reviewOrca, args)));
}
