import assert from 'node:assert/strict';
import {
  appendFileSync, closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { day, directory, shardId } from './below/files.mjs';
import { isExpectedMount, mirrorPass, withArchive } from './below/mirror.mjs';
import { appendSample, gpus, temperatures } from './below/sensors.mjs';

const now = 1_800_000_000;
const keep = 7 * day;
const id = shardId(now);
const sampleName = `sensors_${id}.jsonl`;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'below-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = { root };
  for (const name of ['local', 'remote', 'state', 'sensors']) {
    paths[name] = join(root, name);
    mkdirSync(paths[name], { mode: 0o700 });
  }
  paths.pass = (seconds = now) => {
    const fd = openSync(paths.remote, directory);
    try {
      return mirrorPass(fd, paths.state, paths.local, paths.sensors, seconds, keep);
    } finally {
      closeSync(fd);
    }
  };
  return paths;
}

function indexEntry(offset, length) {
  const entry = Buffer.alloc(32);
  entry.writeBigUInt64LE(BigInt(now));
  entry.writeBigUInt64LE(BigInt(offset), 8);
  entry.writeUInt32LE(length, 16);
  return entry;
}

function pair(store, id, contents) {
  let offset = 0;
  const entries = contents.map((data) => {
    const entry = indexEntry(offset, data.length);
    offset += data.length;
    return entry;
  });
  writeFileSync(join(store, `index_${id}`), Buffer.concat(entries));
  writeFileSync(join(store, `data_${id}`), Buffer.concat(contents));
}

test('mount verification requires the pinned mount ID, target, NFSv4 type and exact source', (t) => {
  const { root } = fixture(t);
  const mount = '25 1 0:43 / /mnt/media rw - nfs4 192.168.1.200:/media rw';
  assert.equal(isExpectedMount(mount, '25'), true);
  assert.equal(isExpectedMount(mount, '26'), false);
  for (const wrong of [
    mount.replace('nfs4', 'nfs'),
    mount.replace('/mnt/media ', '/mnt/media3 '),
    mount.replace(':/media ', ':/media/other '),
    mount.replace('192.168.1.200', '192.168.1.201'),
  ]) assert.equal(isExpectedMount(wrong, '25'), false);
  assert.throws(() => withArchive(() => assert.fail('accepted a local mount'), root), /expected nfs4/);
  assert.equal(existsSync(join(root, 'below')), false);
});

test('active shard resumes at the checkpoint with complete index entries only', (t) => {
  const { local, remote, state, pass } = fixture(t);
  const index = `index_${id}`;
  const data = `data_${id}`;
  pair(local, id, [Buffer.from('first')]);
  assert.deepEqual(pass(), []);
  const inode = statSync(join(remote, data)).ino;

  const second = indexEntry(5, 6);
  appendFileSync(join(local, data), 'second');
  appendFileSync(join(local, index), second.subarray(0, 10));
  assert.deepEqual(pass(), []);
  assert.equal(statSync(join(remote, index)).size, 32);
  assert.equal(statSync(join(remote, data)).size, 11);

  // Simulate a failed remote index write followed by a retry.
  appendFileSync(join(remote, index), second.subarray(0, 2));
  appendFileSync(join(local, index), second.subarray(10));
  assert.deepEqual(pass(), []);
  assert.equal(statSync(join(remote, data)).ino, inode);
  assert.equal(readFileSync(join(remote, data), 'utf8'), 'firstsecond');
  assert.deepEqual(readFileSync(join(remote, index)), readFileSync(join(local, index)));
  assert.equal(JSON.parse(readFileSync(join(state, index))).bytes, 64);

  truncateSync(join(local, data), 5);
  assert.match(pass().join('\n'), /changed or shrank/);
  assert.equal(readFileSync(join(remote, data), 'utf8'), 'firstsecond');
});

test('catch-up commits a bounded data range before the corresponding index prefix', (t) => {
  const { local, remote, pass } = fixture(t);
  const first = Buffer.alloc(15 * 1024 * 1024, 65);
  const second = Buffer.alloc(2 * 1024 * 1024, 66);
  pair(local, id, [first, second]);
  assert.deepEqual(pass(), []);
  assert.equal(statSync(join(remote, `data_${id}`)).size, 16 * 1024 * 1024);
  assert.equal(statSync(join(remote, `index_${id}`)).size, 32);
  assert.deepEqual(pass(), []);
  assert.equal(statSync(join(remote, `index_${id}`)).size, 64);
  assert.deepEqual(readFileSync(join(remote, `data_${id}`)), Buffer.concat([first, second]));
});

test('an out-of-range source entry leaves the last backed index prefix replayable', (t) => {
  const { local, remote, pass } = fixture(t);
  const index = `index_${id}`;
  pair(local, id, [Buffer.from('first')]);
  appendFileSync(join(local, index), indexEntry(5, 10));
  assert.match(pass().join('\n'), /extends past available data/);
  assert.equal(statSync(join(remote, index)).size, 32);
});

test('recovers interruption between linking a new shard file and checkpointing publication', (t) => {
  const { local, state, remote, pass } = fixture(t);
  const data = `data_${id}`;
  pair(local, id, [Buffer.from('frame')]);
  const stage = '10890c75-d04b-49f9-b039-b285f5f0f368';
  const hidden = join(remote, `.${data}.${stage}`);
  writeFileSync(hidden, '', { mode: 0o600 });
  linkSync(hidden, join(remote, data));
  const source = statSync(join(local, data), { bigint: true });
  const dest = statSync(hidden, { bigint: true });
  writeFileSync(join(state, data), JSON.stringify({
    source: `${source.ino}:${source.birthtimeNs}`, inode: String(dest.ino), stage, bytes: 0,
  }));
  assert.deepEqual(pass(), []);
  assert.equal(existsSync(hidden), false);
  assert.equal(readFileSync(join(remote, data), 'utf8'), 'frame');
});

test('UTC rollover and retention only remove journaled, matching archive files', (t) => {
  const { local, remote, pass } = fixture(t);
  const previous = shardId(now - day);
  const untouched = shardId(now - 8 * day);
  pair(local, previous, [Buffer.from('yesterday')]);
  assert.deepEqual(pass(now - day), []);
  pair(local, id, [Buffer.from('today')]);
  assert.deepEqual(pass(), []);
  writeFileSync(join(remote, `data_${untouched}`), 'unclaimed');
  writeFileSync(join(remote, 'README'), 'unrelated');

  const expired = Number(previous) + day + keep;
  assert.deepEqual(pass(expired - 1), []);
  assert.equal(existsSync(join(remote, `index_${previous}`)), true);
  assert.deepEqual(pass(expired), []);
  assert.deepEqual(readdirSync(remote).sort(), [
    'README', `data_${id}`, `data_${untouched}`, `index_${id}`,
  ].sort());
  assert.equal(existsSync(join(local, `data_${previous}`)), true);
});

test('refuses symlinks, hardlinks and missing owned destinations without touching their index', (t) => {
  const { root, local, remote, pass } = fixture(t);
  const data = `data_${id}`;
  const index = `index_${id}`;
  const target = join(root, 'unrelated');
  pair(local, id, [Buffer.from('safe')]);
  writeFileSync(target, 'unrelated');
  symlinkSync(target, join(remote, data));
  assert.match(pass().join('\n'), /Refusing to adopt/);
  assert.equal(readFileSync(target, 'utf8'), 'unrelated');
  assert.equal(existsSync(join(remote, index)), false);
  unlinkSync(join(remote, data));
  assert.deepEqual(pass(), []);

  appendFileSync(join(local, data), 'tail');
  appendFileSync(join(local, index), indexEntry(4, 4));
  const hardlink = join(root, 'hardlink');
  linkSync(join(remote, data), hardlink);
  assert.match(pass().join('\n'), /not the expected private file/);
  assert.equal(readFileSync(hardlink, 'utf8'), 'safe');
  assert.equal(statSync(join(remote, index)).size, 32);
  unlinkSync(join(remote, data));
  assert.match(pass().join('\n'), /ENOENT/);
  assert.equal(statSync(join(remote, index)).size, 32);
});

test('sensor log mirrors complete lines, repairs a local torn tail and catches up after outage', (t) => {
  const { local, sensors, remote, pass } = fixture(t);
  pair(local, id, [Buffer.from('before')]);
  appendSample(sensors, now, { first: 1 });
  assert.deepEqual(pass(), []);
  appendFileSync(join(sensors, sampleName), '{"unfinished');
  assert.deepEqual(pass(), []);
  assert.equal(readFileSync(join(remote, sampleName), 'utf8'), '{"first":1}\n');

  // Make the archive unavailable while both local producers keep recording.
  const old = `${remote}-outage`;
  renameSync(remote, old);
  pair(local, shardId(now + day), [Buffer.from('after')]);
  appendSample(sensors, now + 5, { second: 2 });
  assert.throws(() => pass(now + day), /ENOENT/);
  assert.equal(existsSync(remote), false);
  renameSync(old, remote);
  assert.deepEqual(pass(now + day), []);
  assert.equal(readFileSync(join(remote, sampleName), 'utf8'), '{"first":1}\n{"second":2}\n');
  assert.equal(readFileSync(join(remote, `data_${shardId(now + day)}`), 'utf8'), 'after');
});

test('hwmon reads CPU and DIMM sensors and GPU query maps data and failures independently', (t) => {
  const { root } = fixture(t);
  for (const [chip, driver, value] of [['hwmon0', 'k10temp', '52500'], ['hwmon1', 'spd5118', '39000']]) {
    const path = join(root, chip);
    mkdirSync(path);
    writeFileSync(join(path, 'name'), driver);
    writeFileSync(join(path, 'temp1_input'), value);
  }
  writeFileSync(join(root, 'hwmon0', 'temp1_label'), 'Tctl');
  assert.deepEqual(temperatures(root), [
    { chip: 'hwmon0', driver: 'k10temp', label: 'Tctl', celsius: 52.5 },
    { chip: 'hwmon1', driver: 'spd5118', label: 'temp1', celsius: 39 },
  ]);
  const fake = join(root, 'fake-nvidia-smi');
  writeFileSync(fake, `#!${process.execPath}\nconsole.log('GPU-id, 155.12, 53, 1024, 24576, 38');\n`, { mode: 0o700 });
  assert.deepEqual(gpus(fake), [
    { uuid: 'GPU-id', watts: 155.12, celsius: 53, vramUsedMiB: 1024, vramTotalMiB: 24576, utilizationPct: 38 },
  ]);
  assert.deepEqual(gpus(join(root, 'missing-nvidia-smi')), { error: 'ENOENT' });
});
