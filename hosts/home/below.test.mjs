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
import { appendSample, expireSensors, gpus, temperatures } from './below/sensors.mjs';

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
  paths.notices = [];
  paths.pass = (seconds = now) => {
    const fd = openSync(paths.remote, directory);
    try {
      return mirrorPass(fd, paths.state, paths.local, paths.sensors, seconds, keep,
        (message) => paths.notices.push(message));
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

});

test('a shrunk shard retires its archived copy and mirrors the local file afresh', (t) => {
  const { local, remote, state, pass, notices } = fixture(t);
  const index = `index_${id}`;
  const data = `data_${id}`;
  const other = shardId(now - day);
  pair(local, other, [Buffer.from('yesterday')]);
  pair(local, id, [Buffer.from('first'), Buffer.from('second')]);
  assert.deepEqual(pass(), []);
  const inode = statSync(join(remote, data)).ino;
  const archivedIndex = readFileSync(join(remote, index));

  pair(local, id, [Buffer.from('new')]);
  appendFileSync(join(local, `data_${other}`), 'more');
  assert.deepEqual(pass(), []);
  const retired = join(remote, `retired_${id}_${inode}`);
  assert.match(notices.join('\n'), /changed or shrank/);
  assert.equal(readFileSync(join(retired, data), 'utf8'), 'firstsecond');
  assert.deepEqual(readFileSync(join(retired, index)), archivedIndex);
  assert.equal(statSync(join(retired, data)).nlink, 1);
  assert.equal(readFileSync(join(remote, data), 'utf8'), 'new');
  assert.deepEqual(readFileSync(join(remote, index)), readFileSync(join(local, index)));
  assert.equal(readFileSync(join(remote, `data_${other}`), 'utf8'), 'yesterdaymore');
  assert.equal(existsSync(join(state, `retired_${id}_${inode}`)), false);
  assert.deepEqual(pass(), []);

  const expired = Number(id) + day + keep;
  assert.deepEqual(pass(expired - 1), []);
  assert.equal(existsSync(retired), true);
  assert.deepEqual(pass(expired), []);
  assert.equal(existsSync(retired), false);
});

test('a shard truncated and regrown past the checkpoint is retired, not spliced', (t) => {
  const { local, remote, pass, notices } = fixture(t);
  const data = `data_${id}`;
  pair(local, id, [Buffer.from('first')]);
  assert.deepEqual(pass(), []);
  const inode = statSync(join(remote, data)).ino;
  truncateSync(join(local, data), 0);
  appendFileSync(join(local, data), 'replaced!');
  writeFileSync(join(local, `index_${id}`), indexEntry(0, 9));
  assert.deepEqual(pass(), []);
  assert.match(notices.join('\n'), /no longer matches/);
  assert.equal(readFileSync(join(remote, `retired_${id}_${inode}`, data), 'utf8'), 'first');
  assert.equal(readFileSync(join(remote, data), 'utf8'), 'replaced!');
});

test('a retirement interrupted after moving the index finishes on the next pass', (t) => {
  const { local, remote, state, pass } = fixture(t);
  const index = `index_${id}`;
  const data = `data_${id}`;
  pair(local, id, [Buffer.from('first')]);
  assert.deepEqual(pass(), []);
  const inode = statSync(join(remote, data)).ino;
  const retired = join(remote, `retired_${id}_${inode}`);
  mkdirSync(retired, { mode: 0o700 });
  linkSync(join(remote, data), join(retired, data));
  renameSync(join(remote, index), join(retired, index));
  unlinkSync(join(state, index));

  pair(local, id, [Buffer.from('new')]);
  assert.deepEqual(pass(), []);
  assert.equal(readFileSync(join(retired, data), 'utf8'), 'first');
  assert.equal(statSync(join(retired, index)).size, 32);
  assert.equal(readFileSync(join(remote, data), 'utf8'), 'new');
});

test('a replaced sensor log is retired and mirrored afresh', (t) => {
  const { local, sensors, remote, pass } = fixture(t);
  pair(local, id, [Buffer.from('frame')]);
  appendSample(sensors, now, { first: 1 });
  appendSample(sensors, now + 1, { second: 2 });
  assert.deepEqual(pass(), []);
  const inode = statSync(join(remote, sampleName)).ino;
  unlinkSync(join(sensors, sampleName));
  appendSample(sensors, now + 2, { third: 3 });
  assert.deepEqual(pass(), []);
  assert.equal(readFileSync(join(remote, `retired_${id}_${inode}`, sampleName), 'utf8'),
    '{"first":1}\n{"second":2}\n');
  assert.equal(readFileSync(join(remote, sampleName), 'utf8'), '{"third":3}\n');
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

test('an index entry past fully archived data passes through instead of stalling the index', (t) => {
  const { local, remote, pass, notices } = fixture(t);
  const index = `index_${id}`;
  pair(local, id, [Buffer.from('first')]);
  appendFileSync(join(local, index), indexEntry(5, 10));
  appendFileSync(join(local, index), indexEntry(5, 0));
  assert.deepEqual(pass(), []);
  assert.match(notices.join('\n'), /1 entries point past the end/);
  assert.deepEqual(readFileSync(join(remote, index)), readFileSync(join(local, index)));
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

test('local UTC rollover keeps yesterday and cannot expire seven-day mirror receipts', (t) => {
  const { local, sensors, state, remote, pass } = fixture(t);
  const start = Number(id);
  const midnight = start + 2 * day;
  const yesterday = shardId(midnight - day);
  const today = shardId(midnight);
  pair(local, id, [Buffer.from('first')]);
  pair(local, yesterday, [Buffer.from('second')]);
  appendSample(sensors, start, { first: true });
  appendSample(sensors, start + day - 1, { last: true });
  appendSample(sensors, start + day, { next: true });
  expireSensors(sensors, midnight - 1, day);
  assert.deepEqual(readdirSync(sensors).sort(), [sampleName, `sensors_${yesterday}.jsonl`]);
  assert.deepEqual(pass(midnight - 1), []);

  const saved = [sampleName, `index_${id}`, `data_${id}`].map((name) => ({
    name, bytes: readFileSync(join(remote, name)), receipt: readFileSync(join(state, name)),
  }));
  appendSample(sensors, midnight, { today: true });
  expireSensors(sensors, midnight, day);
  assert.deepEqual(readdirSync(sensors).sort(), [`sensors_${yesterday}.jsonl`, `sensors_${today}.jsonl`]);
  unlinkSync(join(local, `index_${id}`));
  unlinkSync(join(local, `data_${id}`));
  const archiveExpiry = start + day + keep;
  for (const at of [midnight, archiveExpiry - 1]) {
    assert.deepEqual(pass(at), []);
    for (const { name, bytes, receipt } of saved) {
      assert.deepEqual(readFileSync(join(remote, name)), bytes);
      assert.deepEqual(readFileSync(join(state, name)), receipt);
    }
  }
  assert.deepEqual(pass(archiveExpiry), []);
  for (const { name } of saved) {
    assert(!existsSync(join(remote, name)));
    assert(!existsSync(join(state, name)));
  }
  assert(existsSync(join(remote, `index_${yesterday}`)));
});
