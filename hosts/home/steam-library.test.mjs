import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'steam-fixture-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const mount = join(base, 'scratch');
  const device = join(base, 'disk');
  const library = join(mount, 'SteamLibrary');
  const log = join(base, 'actions');
  mkdirSync(mount);
  writeFileSync(device, '');
  const stub = (name, script) => writeFileSync(join(base, name),
    `#!${process.env.TEST_BASH ?? '/usr/bin/env bash'}\nset -eu\n${script}\n`, { mode: 0o700 });
  stub('findmnt', '[[ $* == "-rn -M $mount -o SOURCE,FSTYPE,FSROOT,OPTIONS" && -n $record ]] && printf "%s\\n" "$record"');
  stub('chown', 'echo "$*" >> "$log"');
  stub('mountpoint', 'if [[ $3 == "$nested" ]]; then exit 0; fi\nexit 32');
  stub('setpriv', '[[ $1 == --reuid=jesse && $2 == --regid=users && $3 == --init-groups && $4 == -- && -z $denied ]]\nshift 4\nexec "$@"');
  const run = (record = `${device} xfs / rw,noatime`, { nested = '', denied = '' } = {}) => spawnSync('bash',
    [fileURLToPath(new URL('./steam-library.sh', import.meta.url))], {
      env: { ...process.env, PATH: `${base}:${process.env.PATH}`, mount, device, record, log, nested, denied },
      encoding: 'utf8',
    });
  return { mount, device, library, log, run };
}

test('creates once on the selected SSD and preserves existing games and settings', (t) => {
  const { mount, library, log, run } = fixture(t);
  writeFileSync(join(mount, 'other'), 'existing');
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(statSync(library).mode & 0o777, 0o700);
  mkdirSync(join(library, 'steamapps'));
  writeFileSync(join(library, 'steamapps', 'existing'), 'game');
  assert.equal(run().status, 0);
  assert.equal(readFileSync(log, 'utf8'), '-h jesse:users -- SteamLibrary\n');
  assert.equal(readFileSync(join(library, 'steamapps', 'existing'), 'utf8'), 'game');
  assert.equal(readFileSync(join(mount, 'other'), 'utf8'), 'existing');
});

test('missing, wrong, nested, read-only and noexec mounts leave no fallback directory', (t) => {
  const { device, library, log, run } = fixture(t);
  for (const record of ['', 'other xfs / rw', `${device} xfs /sub rw`, `${device} btrfs / rw`, `${device} ext4 / rw`,
    `${device} xfs / ro`, `${device} xfs / rw,noexec`, `${device} xfs / rw\nother xfs / rw`]) {
    assert.notEqual(run(record).status, 0, record);
    assert(!existsSync(library) && !existsSync(log));
  }
});

test('refuses links at the library root and inside an existing library', (t) => {
  for (const child of [false, true]) {
    const { mount, library, log, run } = fixture(t);
    if (child) mkdirSync(library);
    symlinkSync(mount, child ? join(library, 'steamapps') : library);
    assert.notEqual(run().status, 0);
    assert(!existsSync(log));
  }
});

test('leaves an unwritable library or an unexpected mount alone', (t) => {
  const { library, log, run } = fixture(t);
  mkdirSync(join(library, 'steamapps'), { recursive: true });
  for (const options of [{ denied: 'yes' }, { nested: 'SteamLibrary' }, { nested: 'SteamLibrary/steamapps' }]) {
    assert.notEqual(run(undefined, options).status, 0);
    assert(!existsSync(log));
  }
});
