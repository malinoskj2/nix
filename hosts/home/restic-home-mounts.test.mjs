import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const script = readFileSync(new URL('./restic-home-mounts.sh', import.meta.url), 'utf8');
const main = ['/ 259:1', '/home/jesse/projects/river-boy 259:2'];

function check(t, mounts, { stale = false, fails = false } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'mounts-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const warnings = join(base, 'warnings');
  if (stale) writeFileSync(warnings, 'old');
  writeFileSync(join(base, 'findmnt'),
    `#!${process.env.TEST_BASH ?? '/usr/bin/env bash'}\nprintf '%s\\n' "$MOUNTS"\nexit ${fails ? 1 : 0}\n`, { mode: 0o700 });
  const settings = `set -euo pipefail
LISTED=(/home/jesse/projects /home/jesse/.config /home/jesse/listed-mount)
EXCLUDED_NAMES=(node_modules .tmp '.tmp-*')
EXCLUDED_PATHS=(/home/jesse/.config/discord '/home/jesse/.config/orca/*.db')
WARNINGS=${warnings}
`;
  const run = spawnSync('bash', ['-c', settings + script], {
    env: { ...process.env, PATH: `${base}:${process.env.PATH}`, MOUNTS: mounts.join('\n') },
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  return existsSync(warnings) ? readFileSync(warnings, 'utf8') : '';
}

test('warns about a mount below a listed path', (t) => {
  assert.match(check(t, main), /^\/home\/jesse\/projects\/river-boy is a separate mount/);
});

test('names every uncovered mount, with escaped spaces decoded', (t) => {
  const lines = check(t, [...main, '/home/jesse/projects/a\\x20b 0:50']).trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\/home\/jesse\/projects\/a b is/);
});

test('accepts listed mounts, mounts elsewhere and mounts of the same disk', (t) => {
  assert.equal(check(t, ['/ 259:1', '/home/jesse/listed-mount 259:2', '/mnt/scratch 259:2', '/home/jesse/projects/same 259:1']), '');
});

test('compares with the disk of the listed path, not the root disk', (t) => {
  const mounts = ['/ 259:1', '/home/jesse/listed-mount 259:2'];
  assert.equal(check(t, [...mounts, '/home/jesse/listed-mount/a 259:2']), '');
  assert.match(check(t, [...mounts, '/home/jesse/listed-mount/a 259:1']), /listed-mount\/a is/);
});

test('ignores mounts in excluded folders only', (t) => {
  assert.equal(check(t, ['/ 259:1', '/home/jesse/projects/x/.tmp/sbox 259:2', '/home/jesse/projects/.tmp-x 259:2',
    '/home/jesse/.config/discord/a 0:9', '/home/jesse/.config/orca/a.db 0:9']), '');
  assert.match(check(t, ['/ 259:1', '/home/jesse/.config/orca/sub/a.db 0:9']), /sub\/a\.db is/);
});

test('clears an old warning, and warns when the mounts cannot be listed', (t) => {
  assert.equal(check(t, ['/ 259:1'], { stale: true }), '');
  assert.match(check(t, [], {}), /^Couldn't list the mounts/);
  assert.match(check(t, main, { fails: true }), /^Couldn't list the mounts/);
});
