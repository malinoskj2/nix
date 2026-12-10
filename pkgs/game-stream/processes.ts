import { readdirSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

export interface ProcessRef {
  pid: number;
  start: string;
}

interface Stat {
  ppid: number;
  start: string;
}

function readStat(pid: number): Stat | null {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    // comm may hold spaces and parentheses; fields resume after the last ')'.
    const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
    if (fields[0] === "Z" || fields[0] === "X") return null;
    return { ppid: Number(fields[1]), start: fields[19] };
  } catch {
    return null;
  }
}

export function processRef(pid: number): ProcessRef | null {
  const stat = readStat(pid);
  return stat ? { pid, start: stat.start } : null;
}

// A recorded pid counts only while it is the same process, never a reused number.
export function alive(ref: ProcessRef): boolean {
  return readStat(ref.pid)?.start === ref.start;
}

export function descendants(root: number): ProcessRef[] {
  const children = new Map<number, ProcessRef[]>();
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    const stat = readStat(pid);
    if (!stat) continue;
    const list = children.get(stat.ppid) ?? [];
    list.push({ pid, start: stat.start });
    children.set(stat.ppid, list);
  }
  const out: ProcessRef[] = [];
  const queue = [root];
  while (queue.length) {
    for (const child of children.get(queue.shift()!) ?? []) {
      out.push(child);
      queue.push(child.pid);
    }
  }
  return out;
}

export function signal(ref: ProcessRef, sig: NodeJS.Signals): void {
  if (!alive(ref)) return;
  try {
    process.kill(ref.pid, sig);
  } catch {
    // Exited between the check and the signal.
  }
}

export async function waitGone(refs: ProcessRef[], ms: number): Promise<ProcessRef[]> {
  const deadline = Date.now() + ms;
  for (;;) {
    const left = refs.filter(alive);
    if (!left.length || Date.now() >= deadline) return left;
    await sleep(100);
  }
}
