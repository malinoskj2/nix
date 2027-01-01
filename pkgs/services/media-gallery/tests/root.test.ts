import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { repoRoot } from '../manifest.ts';

await test('the gallery checkout is found without reading its git files', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'gallery-root-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const checkout = join(base, 'checkout');
  const deep = join(checkout, 'a', 'b');
  await mkdir(deep, { recursive: true });
  // A FIFO .git would block git, and a gitdir's config could move the top elsewhere.
  execFileSync('mkfifo', [join(checkout, '.git')]);
  assert.equal(repoRoot(deep), checkout);
  await rm(join(checkout, '.git'));
  await writeFile(join(checkout, '.git'), `gitdir: ${join(base, 'elsewhere')}\n`);
  assert.equal(repoRoot(deep), checkout);
  assert.equal(repoRoot(base), base);
});
