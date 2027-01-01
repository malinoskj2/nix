import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);

interface Display {
  env: NodeJS.ProcessEnv;
  alive: () => boolean;
  close: () => Promise<void>;
}

async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (child?.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<boolean>(resolve => {
    child.once('exit', () => resolve(true));
  });
  const timer = new AbortController();
  try {
    child.kill();
    if (await Promise.race([exited, setTimeout(1000, false, { signal: timer.signal })])) return;
    child.kill('SIGKILL');
    await Promise.race([exited, setTimeout(1000, false, { signal: timer.signal })]);
  } finally {
    timer.abort();
  }
}

async function waitForDisplay(env: NodeJS.ProcessEnv, alive: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20 && alive(); attempt++) {
    try {
      await run('xdpyinfo', [], { env, timeout: 500 });
      return;
    } catch {
      await setTimeout(50);
    }
  }
  throw new Error('display did not start');
}

async function publishViewer(path: string, alive: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50 && alive(); attempt++) {
    try {
      await chmod(path, 0o660);
      return;
    } catch {
      await setTimeout(100);
    }
  }
  throw new Error('browser viewer did not start');
}

export async function startDisplay(bot: string, index: number, stateDir: string, displayDir: string): Promise<Display> {
  const id = `:${191 + index}`;
  const auth = join(stateDir, `${bot}.xauth`);
  const path = join(displayDir, `${bot}.vnc`);
  await rm(auth, { force: true });
  await rm(path, { force: true });
  const xauth = run('xauth', ['-q', '-f', auth], { timeout: 6000 });
  xauth.child.stdin?.on('error', () => undefined);
  xauth.child.stdin?.end(`add ${id} . ${randomBytes(16).toString('hex')}\n`);
  await xauth;
  await chmod(auth, 0o600);

  const env: NodeJS.ProcessEnv = { ...process.env, DISPLAY: id, XAUTHORITY: auth, XDG_SESSION_TYPE: 'x11' };
  delete env['WAYLAND_DISPLAY'];
  let xvfb: ChildProcess | undefined;
  let viewer: ChildProcess | undefined;
  let available = true;
  let closing: Promise<void> | undefined;
  const alive = () => available;
  function launch(command: string, args: string[]): ChildProcess {
    const child = spawn(command, args, { env, stdio: 'ignore' });
    const failed = () => { available = false; };
    child.once('error', failed);
    child.once('exit', failed);
    return child;
  }
  function close(): Promise<void> {
    available = false;
    closing ??= (async () => {
      await Promise.allSettled([stopChild(viewer), stopChild(xvfb)]);
      await rm(path, { force: true });
    })();
    return closing;
  }

  try {
    xvfb = launch('Xvfb', [id, '-screen', '0', '1280x900x24', '-nolisten', 'tcp', '-auth', auth]);
    await waitForDisplay(env, alive);
    viewer = launch('x11vnc', [
      '-unixsock', path, '-rfbport', '0', '-rfbportv6', '0', '-no6', '-noipv6',
      '-forever', '-norc', '-nopw', '-nosel', '-quiet',
    ]);
    await publishViewer(path, alive);
    return { env, alive, close };
  } catch (error) {
    await close();
    throw error;
  }
}
