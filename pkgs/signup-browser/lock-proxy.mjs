// Serializes use of the one sign-up browser without blocking MCP startup.
//
// Every agent session starts this server, so a lock held for the whole process
// would let one idle chat monopolise it while every other session fails. So the
// lock is taken just before the first tool that touches the browser and given
// back on `browser_close` (or when this process ends); `initialize`, tool
// discovery and screenshot reads stay responsive meanwhile.
import { spawn } from "node:child_process";
import fs from "node:fs";

const [lockPath, waitMsText, command, ...args] = process.argv.slice(2);
const waitMs = Number(waitMsText) || 90_000;

let lockFd = null;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const holderAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const acquire = async () => {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      lockFd = fs.openSync(lockPath, "wx");
      fs.writeSync(lockFd, String(process.pid));
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      // A holder that died left the file behind.
      const holder = Number(fs.readFileSync(lockPath, "utf8").trim() || 0);
      if (holder && !holderAlive(holder)) {
        try {
          fs.unlinkSync(lockPath);
        } catch {}
        continue;
      }
      if (Date.now() > deadline) return false;
      await sleep(200);
    }
  }
};

const release = () => {
  if (lockFd === null) return;
  try {
    fs.closeSync(lockFd);
  } catch {}
  try {
    fs.unlinkSync(lockPath);
  } catch {}
  lockFd = null;
};

const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
const waiting = new Map();
let input = "";

const busyReply = (id) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    error: {
      code: -32000,
      message: "The sign-up browser is in use by another chat; try again in a moment.",
    },
  }) + "\n";

const handle = async (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    child.stdin.write(line + "\n");
    return;
  }
  const isToolCall = message.method === "tools/call";
  const tool = message.params?.name;
  if (isToolCall && tool === "browser_close") waiting.set(message.id, release);
  if (isToolCall && lockFd === null) {
    if (!(await acquire())) {
      process.stdout.write(busyReply(message.id));
      return;
    }
  }
  child.stdin.write(line + "\n");
};

process.stdin.on("data", (chunk) => {
  input += chunk;
  let newline;
  while ((newline = input.indexOf("\n")) >= 0) {
    const line = input.slice(0, newline);
    input = input.slice(newline + 1);
    if (line.trim()) void handle(line);
  }
});

child.stdout.on("data", (chunk) => {
  process.stdout.write(chunk);
  // Release once the reply to `browser_close` has gone out.
  let newline;
  let seen = chunk.toString();
  while ((newline = seen.indexOf("\n")) >= 0) {
    const line = seen.slice(0, newline);
    seen = seen.slice(newline + 1);
    try {
      const message = JSON.parse(line);
      const onReply = waiting.get(message.id);
      if (onReply) {
        waiting.delete(message.id);
        onReply();
      }
    } catch {}
  }
});

const done = () => {
  release();
  process.exit(0);
};
child.on("exit", done);
process.on("SIGTERM", done);
process.on("SIGINT", done);
