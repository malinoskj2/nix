import { access, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

const root = process.env.MEDIA_GALLERY_TEST_GATE;
const ffmpeg = process.env.MEDIA_GALLERY_TEST_FFMPEG;
const source = process.argv[process.argv.indexOf('-i') + 1];
await writeFile(join(root, `${process.pid}.started`), source);
const deadline = performance.now() + 10_000;
for (;;) {
  try {
    await access(join(root, 'release'));
    break;
  } catch (error) {
    if (error.code !== 'ENOENT' || performance.now() > deadline) throw error;
  }
  await setTimeout(20);
}
const result = spawnSync(ffmpeg, process.argv.slice(2), { stdio: ['inherit', 'inherit', 'inherit', 3] });
process.exitCode = result.status ?? 1;
