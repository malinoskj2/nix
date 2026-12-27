import { spawnSync } from 'node:child_process';
import {
  constants, fstatSync, ftruncateSync, lstatSync, readFileSync, readdirSync, unlinkSync,
} from 'node:fs';
import { pathToFileURL } from 'node:url';
import { expired, ifMissing, readAt, shardId, withFile, writeAt } from './files.mjs';

const maxLine = 64 * 1024;

function text(path) {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch (error) {
    if (!['ENOENT', 'EIO', 'ENODEV', 'ENODATA', 'EACCES'].includes(error.code)) throw error;
    return null;
  }
}

export function temperatures(root = '/sys/class/hwmon') {
  const chips = ifMissing(() => readdirSync(root), []);
  const samples = [];
  for (const chip of chips) {
    const path = `${root}/${chip}`;
    const driver = text(`${path}/name`);
    if (!['k10temp', 'coretemp', 'zenpower', 'cpu_thermal', 'x86_pkg_temp', 'spd5118', 'jc42'].includes(driver)) continue;
    for (const input of ifMissing(() => readdirSync(path), [])) {
      const match = /^(temp\d+)_input$/.exec(input);
      if (!match) continue;
      const number = text(`${path}/${input}`);
      if (number === null || !/^-?\d+$/.test(number)) continue;
      samples.push({
        chip, driver,
        label: text(`${path}/${match[1]}_label`) ?? match[1],
        celsius: Number(number) / 1000,
      });
    }
  }
  return samples;
}

export function gpus(nvidiaSmi) {
  const result = spawnSync(nvidiaSmi, [
    '--query-gpu=uuid,power.draw,temperature.gpu,memory.used,memory.total,utilization.gpu',
    '--format=csv,noheader,nounits',
  ], { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 });
  if (result.status !== 0) {
    return { error: result.error?.code ?? result.signal ?? `exit ${result.status}` };
  }
  const number = (value) => /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : null;
  return result.stdout.trim().split('\n').filter(Boolean).map((line) => {
    const [uuid, power, temperature, used, total, utilization] = line.split(',').map((v) => v.trim());
    return {
      uuid, watts: number(power), celsius: number(temperature),
      vramUsedMiB: number(used), vramTotalMiB: number(total), utilizationPct: number(utilization),
    };
  });
}

export function appendSample(store, now, sample) {
  const line = Buffer.from(`${JSON.stringify(sample)}\n`);
  if (line.length > maxLine) throw new Error('Sensor sample exceeds 64 KiB');
  const flags = constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  withFile(`${store}/sensors_${shardId(now)}.jsonl`, flags, (fd) => {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid()) {
      throw new Error('Sensor shard must be an owned regular file');
    }
    const tailSize = Math.min(maxLine, stat.size);
    const tail = readAt(fd, stat.size - tailSize, tailSize);
    const newline = tail.lastIndexOf(10);
    if (newline < 0 && stat.size >= maxLine) throw new Error('Invalid sensor shard tail');
    const end = stat.size - tailSize + newline + 1;
    if (end !== stat.size) ftruncateSync(fd, end);
    writeAt(fd, end, line);
  });
}

export function expireSensors(store, now, retention) {
  for (const name of readdirSync(store)) {
    const id = /^sensors_(\d{11})\.jsonl$/.exec(name)?.[1];
    if (!id || !expired(id, now, retention)) continue;
    const path = `${store}/${name}`;
    const stat = ifMissing(() => lstatSync(path), null);
    if (stat?.isFile() && stat.nlink === 1 && stat.uid === process.getuid()) unlinkSync(path);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , store, nvidiaSmi, retention] = process.argv;
  const timestamp = Date.now();
  const now = Math.floor(timestamp / 1000);
  appendSample(store, now, {
    timestamp: new Date(timestamp).toISOString(), temperatures: temperatures(), gpus: gpus(nvidiaSmi),
  });
  expireSensors(store, now, Number(retention));
}
