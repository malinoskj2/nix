// Serializes use of the one sign-up browser without blocking MCP startup.
//
// Every agent session starts this server, so a lock held for the whole process
// would let one idle chat monopolise it while every other session fails. So the
// lock is taken just before the first tool that touches the browser and given
// back when `browser_close` returns — after the child has the profile, not when
// the client merely asks — or when this proxy shuts down.
import { spawn } from "node:child_process";
import fs from "node:fs";

const [lockPath, waitMsText, command, ...args] = process.argv.slice(2);
const waitMs = Number(waitMsText) || 90_000;
const killGraceMs = 5_000;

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
let output = "";
let closing = false;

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
  if (isToolCall && message.params?.name === "browser_close") {
    // Released only once the child answers, so the profile is really free.
    waiting.set(message.id, release);
  }
  if (isToolCall && lockFd === null) {
    if (!(await acquire())) {
      process.stdout.write(busyReply(message.id));
      return;
    }
  }
  child.stdin.write(line + "\n");
};

const takeLine = (buffer, sink) => {
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    sink(buffer.slice(0, newline));
    buffer = buffer.slice(newline + 1);
  }
  return buffer;
};

process.stdin.on("data", (chunk) => {
  input += chunk;
  takeLine(input, (line) => {
    input = input.slice(line.length + 1);
    if (line.trim()) void handle(line);
  });
});

child.stdout.on("data", (chunk) => {
  process.stdout.write(chunk);
  output += chunk;
  takeLine(output, (line) => {
    output = output.slice(line.length + 1);
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const onReply = waiting.get(message.id);
    if (onReply) {
      waiting.delete(message.id);
      onReply();
    }
  });
});

child.stdout.on("end", () => process.stdout.end());

// The client went away: let the child finish, and release only when it is gone.
// Release before that and the next chat opens Chrome on a profile still in use.
process.stdin.on("end", () => {
  if (closing) return;
  closing = true;
  try {
    child.stdin.end();
  } catch {}
});

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => {
    if (closing) return;
    closing = true;
    child.kill("SIGTERM");
    const escalate = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    }, killGraceMs);
    escalate.unref();
  });
}

child.on("exit", () => {
  release();
  process.exit(0);
});
