import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { integer, name, object, origin, string } from './protocol.mts';

export interface Totp {
  seed: string;
  digits: number;
  period: number;
  algorithm: 'sha1' | 'sha256' | 'sha512';
}

export interface Entry {
  bot: string;
  name: string;
  origin: string;
  username: string;
  password: string;
  created: string;
  totp?: Totp;
  recovery?: string[];
  notes?: string;
}

export interface Grant {
  bot: string;
  origin: string;
  expires: number;
  remaining: number;
}

export interface State {
  entries: Entry[];
  grants: Grant[];
}

interface Vault {
  read: () => State;
  commit: (state: State) => void;
}

const maxBuffer = 8 * 1024 * 1024;

function command(executable: string, args: string[], input?: string, key?: string): string {
  const result = spawnSync(executable, args, {
    input, encoding: 'utf8', maxBuffer, timeout: 60_000,
    env: { PATH: process.env['PATH'], HOME: '/var/empty', SOPS_AGE_KEY_FILE: key },
  });
  if (result.status !== 0 || result.error) {
    const code = result.error && 'code' in result.error ? result.error.code : result.status;
    process.stderr.write(`${JSON.stringify({ op: 'storage-command-failed', executable, code })}\n`);
    throw new Error(`vault ${executable} operation failed`);
  }
  return result.stdout;
}

export function recoveryCodes(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 64) throw new Error('invalid recovery codes');
  return value.map(item => string(item, 256));
}

export function totp(value: unknown): Totp {
  const data = object(value);
  const algorithm = data['algorithm'];
  if (algorithm !== 'sha1' && algorithm !== 'sha256' && algorithm !== 'sha512')
    throw new Error('invalid algorithm');
  const digits = integer(data['digits'], 8);
  if (digits !== 6 && digits !== 8) throw new Error('invalid digit count');
  const seed = string(data['seed'], 512).toUpperCase().replace(/=+$/, '');
  if (!/^[A-Z2-7]{16,512}$/.test(seed)) throw new Error('invalid seed');
  return { algorithm, digits, seed, period: integer(data['period'], 300) };
}

function parseState(value: unknown): State {
  const state = object(value);
  if (!Array.isArray(state['entries']) || !Array.isArray(state['grants']))
    throw new TypeError('invalid vault document');
  return {
    entries: state['entries'].map(value => {
      const row = object(value);
      const entry: Entry = {
        bot: name(row['bot']), name: name(row['name']), origin: origin(row['origin']),
        username: string(row['username']), password: string(row['password']), created: string(row['created']),
      };
      if (row['totp'] !== undefined) entry.totp = totp(row['totp']);
      if (row['recovery'] !== undefined) entry.recovery = recoveryCodes(row['recovery']);
      if (row['notes'] !== undefined) entry.notes = string(row['notes']);
      return entry;
    }),
    grants: state['grants'].map(value => {
      const row = object(value);
      return { bot: name(row['bot']), origin: origin(row['origin']),
        expires: integer(row['expires'], Number.MAX_SAFE_INTEGER),
        remaining: integer(row['remaining'], 100) };
    }),
  };
}

function writeAtomic(directory: string, filename: string, content: string): void {
  const pending = join(directory, `.${filename}.new`);
  const fd = openSync(pending, 'w', 0o600);
  try {
    writeFileSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(pending, join(directory, filename));
  const dir = openSync(directory, 'r');
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

export function openVault(directory: string, recipientFile: string): Vault {
  const file = join(directory, 'agents.yaml');
  const key = join(directory, 'vault.age-key');
  const host = readFileSync(recipientFile, 'utf8').trim();
  if (!/^age1[0-9a-z]{58}$/.test(host)) throw new Error('invalid host recipient');
  if (!existsSync(key)) writeAtomic(directory, 'vault.age-key', command('age-keygen', ['-pq=false']));
  const recipient = command('age-keygen', ['-y', key]).trim();
  const sops = ['--config', '/dev/null'];
  let state: State = { entries: [], grants: [] };
  if (existsSync(file)) {
    const decrypted = object(JSON.parse(command('sops', [...sops, 'decrypt', '--output-type', 'json', file], undefined, key)));
    state = parseState(JSON.parse(string(decrypted['document'], maxBuffer)));
  }

  function commit(next: State): void {
    const plain = JSON.stringify({ document: JSON.stringify(next) });
    if (Buffer.byteLength(plain) > maxBuffer / 2) throw new Error('vault is full');
    const encrypted = command('sops', [
      ...sops, 'encrypt', '--age', `${host},${recipient}`,
      '--input-type', 'json', '--output-type', 'yaml', '--filename-override', file,
    ], plain);
    try {
      writeAtomic(directory, 'agents.yaml', encrypted);
    } catch {
      // The rename may have succeeded. Stop so no stale in-memory state can be committed.
      process.stderr.write('agent vault commit failed, exiting\n');
      process.exit(1);
    }
    state = next;
  }

  // The host key can be replaced while a service is stopped. Preserve the broker
  // recipient and refresh the host recipient before opening client sockets.
  if (existsSync(file)) commit(state);
  const abandoned = join(directory, '.agents.yaml.new');
  if (existsSync(abandoned)) unlinkSync(abandoned);
  return { read: () => state, commit };
}
