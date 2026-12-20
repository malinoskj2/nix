import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { pathToFileURL } from 'node:url';
import { day, directory, expired, fdPath, ifMissing, readAt, withFile, writeAt } from './files.mjs';

const mountPoint = '/mnt/media';
const exportSource = '192.168.1.200:/media';
const archiveName = /^(?:(?:data|index)_(\d{11})|sensors_(\d{11})\.jsonl)$/;
const retiredName = /^retired_(\d{11})_\d+$/;
const indexEntry = 32; // Below 0.11, little-endian IndexEntry on home.
const batch = 16 * 1024 * 1024;
const chunk = 1024 * 1024;
const tail = 4096;
const pathOnly = 0o10000000; // Linux O_PATH pins an inode without opening it for I/O.
const noFollow = constants.O_NOFOLLOW;
const create = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow;

function mountId(fd) {
  return /^mnt_id:\s*(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))?.[1];
}

export function isExpectedMount(mountinfo, id) {
  return mountinfo.split('\n').some((line) => {
    const [location, filesystem] = line.split(' - ');
    const [mount, , , , path] = location.split(' ');
    const [type, source] = filesystem?.split(' ') ?? [];
    return mount === id && path === mountPoint && type === 'nfs4' && source === exportSource;
  });
}

function requireSameMount(fd, mount) {
  if (mountId(fd) !== mount) throw new Error('Archive path crosses a mount boundary');
}

function privateDirectory(parent, name, mount, run) {
  const path = `${fdPath(parent)}/${name}`;
  try {
    mkdirSync(path, 0o700);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return withFile(path, directory, (fd) => {
    requireSameMount(fd, mount);
    const stat = fstatSync(fd);
    if (stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700) {
      throw new Error(`Archive directory ${name} must be owned by the mirror user and mode 0700`);
    }
    return run(fd);
  });
}

export function withArchive(run, path = mountPoint) {
  // Open the existing automount first, then authenticate the mount that owns
  // this exact descriptor. Subsequent lookups stay under the pinned descriptors.
  return withFile(path, directory, (root) => {
    const mount = mountId(root);
    if (!isExpectedMount(readFileSync('/proc/self/mountinfo', 'utf8'), mount)) {
      throw new Error(`${mountPoint} is not the expected nfs4 mount from ${exportSource}`);
    }
    return privateDirectory(root, 'below', mount, (below) =>
      privateDirectory(below, 'home', mount, (home) =>
        privateDirectory(home, 'store', mount, (store) => run(store, mount))));
  });
}

function ownedFile(dir, name, mount, inode, links, run) {
  const path = `${fdPath(dir)}/${name}`;
  return withFile(path, pathOnly | noFollow, (fd) => {
    requireSameMount(fd, mount);
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o7777n) !== 0o600n
      || !links.includes(Number(stat.nlink)) || (inode !== undefined && stat.ino.toString() !== inode)) {
      throw new Error(`Archive entry ${name} is not the expected private file`);
    }
    return run(fd, stat, path);
  });
}

// The local file is no longer the one whose prefix is archived.
class Diverged extends Error {}

function localIdentity(fd) {
  const stat = fstatSync(fd, { bigint: true });
  return `${stat.ino}:${stat.birthtimeNs}`;
}

class Archive {
  constructor(store, mount, state) {
    this.store = store;
    this.mount = mount;
    this.state = state;
  }

  receipt(name) {
    const path = `${fdPath(this.state)}/${name}`;
    return ifMissing(() => withFile(path, noFollow | constants.O_NONBLOCK, (fd) => {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || stat.size > 1024) {
        throw new Error(`Invalid local mirror receipt for ${name}`);
      }
      const receipt = JSON.parse(readFileSync(fd, 'utf8'));
      if (!/^\d+:\d+$/.test(receipt.source) || !Number.isSafeInteger(receipt.bytes) || receipt.bytes < 0
        || (receipt.stage !== undefined && !/^[0-9a-f-]{36}$/.test(receipt.stage))
        || (receipt.inode === undefined ? !receipt.stage : !/^\d+$/.test(receipt.inode))) {
        throw new Error(`Invalid local mirror receipt for ${name}`);
      }
      return receipt;
    }), null);
  }

  save(name, receipt) {
    const path = `${fdPath(this.state)}/${name}`;
    const next = `${path}.next`;
    ifMissing(() => unlinkSync(next));
    withFile(next, create, (fd) => {
      writeFileSync(fd, JSON.stringify(receipt));
      fsyncSync(fd);
    });
    renameSync(next, path);
    fsyncSync(this.state);
  }

  withOwned(name, inode, links, run) {
    return ownedFile(this.store, name, this.mount, inode, links, run);
  }

  publish(name, receipt) {
    // Record our creation intent and inode before publishing with a no-clobber
    // link. A retry can recover between file creation, linking and cleanup.
    const stage = `.${name}.${receipt.stage}`;
    if (receipt.inode === undefined) {
      try {
        withFile(`${fdPath(this.store)}/${stage}`, create, () => {});
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      receipt.inode = this.withOwned(stage, undefined, [1], (_fd, stat) => {
        if (stat.size !== 0n) throw new Error(`Unexpected contents in ${stage}`);
        return stat.ino.toString();
      });
      this.save(name, receipt);
    }
    const published = ifMissing(() => this.withOwned(name, receipt.inode, [1, 2], () => true), false);
    if (!published) {
      this.withOwned(stage, receipt.inode, [1], (_fd, _stat, path) =>
        linkSync(path, `${fdPath(this.store)}/${name}`));
    }
    this.withOwned(name, receipt.inode, [1, 2], () => {});
    ifMissing(() => this.withOwned(stage, receipt.inode, [2], (_fd, _stat, path) => unlinkSync(path)));
    delete receipt.stage;
    this.save(name, receipt);
  }

  copy(name, source, max, sourceDir, sourceSize = max) {
    let receipt = this.receipt(name);
    const identity = localIdentity(source);
    if (receipt && (receipt.source !== identity || receipt.bytes > sourceSize)) {
      throw new Diverged(`Local source ${name} changed or shrank`);
    }
    if (!receipt && max === 0) return 0;
    const previous = receipt?.bytes ?? 0;
    const end = Math.min(previous + batch, max);
    if (end > previous) {
      // Make the local prefix durable first so a home reboot cannot reuse
      // offsets already published on media. Both files are append-only.
      fsyncSync(source);
    }
    if (!receipt) {
      if (ifMissing(() => lstatSync(`${fdPath(this.store)}/${name}`), null)) {
        throw new Error(`Refusing to adopt existing archive entry ${name}`);
      }
      fsyncSync(sourceDir);
      receipt = { source: identity, stage: randomUUID(), bytes: 0 };
      this.save(name, receipt);
    }
    if (receipt.stage) this.publish(name, receipt);
    return this.withOwned(name, receipt.inode, [1], (remote, stat) => {
      if (stat.size < BigInt(previous) || stat.size > BigInt(sourceSize)) {
        throw new Error(`Unexpected archived length for ${name}`);
      }
      if (end <= previous) return previous;
      withFile(fdPath(remote), constants.O_RDWR, (fd) => {
        // A local file truncated and regrown past the checkpoint keeps its
        // identity, so compare the archived tail before appending after it.
        const size = Math.min(tail, previous);
        if (size > 0 && !readAt(fd, previous - size, size).equals(readAt(source, previous - size, size))) {
          throw new Diverged(`Local source ${name} no longer matches its archived prefix`);
        }
        for (let offset = previous; offset < end;) {
          const bytes = readAt(source, offset, Math.min(chunk, end - offset));
          writeAt(fd, offset, bytes);
          offset += bytes.length;
        }
        fsyncSync(fd);
      });
      // A failed checkpoint only repeats this increment, at the same offsets.
      receipt.bytes = end;
      this.save(name, receipt);
      return end;
    });
  }

  // Move a diverged shard's archived files, still a readable Below store or
  // sensor log, into retired_<id>_<inode> and forget them, so the local file
  // can be mirrored afresh. Each step can be repeated after an interruption.
  retire(id, names) {
    const held = [];
    for (const name of names) {
      const receipt = this.receipt(name);
      if (receipt?.stage) this.remove(name);
      else if (receipt) held.push([name, receipt]);
    }
    if (held.length === 0) return null;
    const retired = `retired_${id}_${held[0][1].inode}`;
    privateDirectory(this.store, retired, this.mount, (dir) => {
      for (const [name, receipt] of held) {
        if (ifMissing(() => ownedFile(dir, name, this.mount, receipt.inode, [1, 2], () => true), false)) continue;
        ifMissing(() => this.withOwned(name, receipt.inode, [1], (_fd, _stat, path) =>
          linkSync(path, `${fdPath(dir)}/${name}`)));
      }
      fsyncSync(dir);
    });
    // Index before data, as Below's own reader expects.
    for (const [name, receipt] of held.reverse()) {
      ifMissing(() => this.withOwned(name, receipt.inode, [2], (_fd, _stat, path) => unlinkSync(path)));
      unlinkSync(`${fdPath(this.state)}/${name}`);
      fsyncSync(this.state);
    }
    return retired;
  }

  expireRetired(name) {
    privateDirectory(this.store, name, this.mount, (dir) => {
      const files = readdirSync(fdPath(dir));
      for (const file of files.filter((file) => !file.startsWith('data_')).concat(
        files.filter((file) => file.startsWith('data_')),
      )) {
        if (!archiveName.test(file)) throw new Error(`Unexpected entry ${file} in ${name}`);
        ownedFile(dir, file, this.mount, undefined, [1], (_fd, _stat, path) => unlinkSync(path));
      }
    });
    rmdirSync(`${fdPath(this.store)}/${name}`);
  }

  remove(name) {
    const receipt = this.receipt(name);
    if (!receipt) return;
    if (receipt.inode !== undefined) {
      ifMissing(() => this.withOwned(name, receipt.inode, receipt.stage ? [1, 2] : [1],
        (_fd, _stat, path) => unlinkSync(path)));
    }
    if (receipt.stage) {
      ifMissing(() => this.withOwned(`.${name}.${receipt.stage}`, receipt.inode, [1],
        (_fd, stat, path) => {
          if (stat.size !== 0n) throw new Error(`Unexpected contents in staged entry for ${name}`);
          unlinkSync(path);
        }));
    }
    unlinkSync(`${fdPath(this.state)}/${name}`);
    fsyncSync(this.state);
  }
}

function withSource(dir, name, run) {
  const source = ifMissing(() => openSync(`${fdPath(dir)}/${name}`, pathOnly | noFollow), null);
  if (source === null) return;
  try {
    const stat = fstatSync(source);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Invalid local shard ${name}`);
    return withFile(fdPath(source), constants.O_RDONLY, run);
  } finally {
    closeSync(source);
  }
}

function retrying(archive, id, names, notify, run) {
  try {
    run();
  } catch (error) {
    if (!(error instanceof Diverged)) throw error;
    const retired = archive.retire(id, names);
    notify(`${error.message}; kept the archived copy in ${retired ?? 'nothing'} and restarted ${names.join(' and ')}`);
    run();
  }
}

function copyPair(archive, local, id, notify) {
  const index = `index_${id}`;
  const data = `data_${id}`;
  retrying(archive, id, [data, index], notify, () => copyFrames(archive, local, index, data, notify));
}

function copyFrames(archive, local, index, data, notify) {
  // Freeze the complete index entries before looking at data length. The
  // recorder writes a whole frame before appending its index entry.
  withSource(local, index, (indexFd) => {
    const indexSize = Math.floor(fstatSync(indexFd).size / indexEntry) * indexEntry;
    withSource(local, data, (dataFd) => {
      const dataSize = fstatSync(dataFd).size;
      const dataEnd = archive.copy(data, dataFd, dataSize, local);
      // Publish only entries backed by durable data. Zero padding in Below's
      // index can pass through unchanged once there is a data file.
      const start = archive.receipt(index)?.bytes ?? 0;
      const size = Math.min(chunk, indexSize - start);
      if (size < 0) throw new Diverged(`Local source ${index} shrank`);
      const entries = readAt(indexFd, start, size);
      // Below writes a frame before its entry, so once every local data byte
      // is archived an entry past them points at data that is gone. Below's
      // reader skips it by its checksum.
      const complete = dataEnd === dataSize;
      let indexEnd = start;
      let dead = 0;
      for (let offset = 0; offset < entries.length; offset += indexEntry) {
        const frameOffset = entries.readBigUInt64LE(offset + 8);
        const length = entries.readUInt32LE(offset + 16);
        if (dataEnd === 0) break;
        if (frameOffset + BigInt(length) > BigInt(dataEnd)) {
          if (!complete) break;
          dead += 1;
        }
        indexEnd += indexEntry;
      }
      archive.copy(index, indexFd, indexEnd, local, indexSize);
      if (dead > 0) notify(`${index}: ${dead} entries point past the end of ${data}`);
    });
  });
}

function copySensors(archive, local, name, id, notify) {
  retrying(archive, id, [name], notify, () => withSource(local, name, (fd) => {
    const size = fstatSync(fd).size;
    const start = archive.receipt(name)?.bytes ?? 0;
    const candidate = Math.min(start + batch, size);
    const tailSize = Math.min(64 * 1024, candidate);
    const tail = readAt(fd, candidate - tailSize, tailSize);
    const newline = tail.lastIndexOf(10);
    if (newline < 0 && candidate >= 64 * 1024) throw new Error('Invalid sensor shard tail');
    const end = candidate - tailSize + newline + 1;
    archive.copy(name, fd, end, local, size);
  }));
}

// One pass does bounded work per shard. Take newest first, and keep going
// when an unrelated shard or the sensor stream has a problem.
export function mirrorPass(store, statePath, localPath, sensorsPath, now, retention,
  notify = (message) => console.warn(message)) {
  const errors = [];
  const attempt = (label, run) => {
    try {
      run();
    } catch (error) {
      errors.push(`${label}: ${error.message}`);
    }
  };
  return withFile(statePath, directory, (state) => {
    const archive = new Archive(store, mountId(store), state);
    const receipts = readdirSync(fdPath(state));
    for (const name of receipts.filter((name) => name.startsWith('index_')).concat(
      receipts.filter((name) => !name.startsWith('index_')),
    )) {
      const match = archiveName.exec(name);
      if (!match || !expired(match[1] ?? match[2], now, retention)) continue;
      attempt(`Expire ${name}`, () => {
        // A failed index removal must leave its data intact.
        if (!name.startsWith('data_') || !archive.receipt(`index_${match[1]}`)) archive.remove(name);
      });
    }
    for (const name of readdirSync(fdPath(store))) {
      const id = retiredName.exec(name)?.[1];
      if (id && expired(id, now, retention)) attempt(`Expire ${name}`, () => archive.expireRetired(name));
    }
    const scan = (path, pattern, copy) => ifMissing(() => withFile(path, directory, (local) => {
      for (const name of readdirSync(fdPath(local)).sort().reverse()) {
        const id = pattern.exec(name)?.[1];
        if (id && Number(id) % day === 0 && Number(id) <= now && !expired(id, now, retention)) {
          attempt(name, () => copy(local, name, id));
        }
      }
    }));
    attempt('Below store', () => scan(localPath, /^index_(\d{11})$/, (local, _name, id) =>
      copyPair(archive, local, id, notify)));
    attempt('Sensors', () => scan(sensorsPath, /^sensors_(\d{11})\.jsonl$/, (local, name, id) =>
      copySensors(archive, local, name, id, notify)));
    return errors;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , local, sensors, state, retention] = process.argv;
  try {
    const errors = withArchive((archive) =>
      mirrorPass(archive, state, local, sensors, Math.floor(Date.now() / 1000), Number(retention)));
    for (const error of errors) console.error(error);
    if (errors.length > 0) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
