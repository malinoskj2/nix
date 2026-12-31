import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { isPrivateIpv4, NAME, type DisplayOutput, type OutputMode } from "./config.ts";

const run = promisify(execFile);

export async function swayOutputs(): Promise<DisplayOutput[]> {
  const display = process.env.WAYLAND_DISPLAY || "wayland-1";
  try {
    const { stdout } = await run("swaymsg", ["-r", "-t", "get_outputs"], { timeout: 5000 });
    type Out = { name: string; active: boolean; focused: boolean; scale?: number; current_mode?: { width: number; height: number; refresh: number } };
    return (JSON.parse(stdout) as Out[])
      .filter((o) => o.active && o.current_mode)
      .map((o) => ({
        compositor: "sway" as const,
        display,
        name: o.name,
        width: o.current_mode!.width,
        height: o.current_mode!.height,
        refresh: o.current_mode!.refresh,
        ...(o.scale && o.scale > 0 ? { scale: o.scale } : {}),
        focused: o.focused,
      }));
  } catch {
    return [];
  }
}

export async function hyprlandOutputs(): Promise<DisplayOutput[]> {
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (!runtime || !existsSync(join(runtime, "hyprland-1"))) return [];
  try {
    const { stdout } = await run("hyprctl", ["monitors", "-j"], { timeout: 5000 });
    type Mon = { name: string; width: number; height: number; refreshRate?: number; focused: boolean; disabled?: boolean };
    return (JSON.parse(stdout) as Mon[])
      .filter((m) => !m.disabled)
      .map((m) => ({
        compositor: "hyprland" as const,
        display: "hyprland-1",
        name: m.name,
        width: m.width,
        height: m.height,
        ...(m.refreshRate ? { refresh: Math.round(m.refreshRate * 1000) } : {}),
        focused: m.focused,
      }));
  } catch {
    return [];
  }
}

export async function displayOutputs(): Promise<DisplayOutput[]> {
  return [...(await swayOutputs()), ...(await hyprlandOutputs())];
}

// Windows on sway's outputs, so the page can say whether anything but the desktop is showing.
export async function swayWindows(output: string): Promise<number> {
  try {
    const { stdout } = await run("swaymsg", ["-r", "-t", "get_tree"], { timeout: 5000 });
    type Node = { type: string; name?: string; pid?: number; nodes?: Node[]; floating_nodes?: Node[] };
    const count = (node: Node): number =>
      (node.pid ? 1 : 0) + [...(node.nodes ?? []), ...(node.floating_nodes ?? [])].reduce((n, c) => n + count(c), 0);
    const root = JSON.parse(stdout) as Node;
    const out = root.nodes?.find((n) => n.type === "output" && n.name === output);
    return out ? count(out) : 0;
  } catch {
    return 0;
  }
}

export async function bringDisplayUp(): Promise<void> {
  await run("sandbox-display", ["up"], { timeout: 60_000 });
}

export async function defaultAudioSource(): Promise<string | false> {
  try {
    const sink = (await run("pactl", ["get-default-sink"], { timeout: 5000 })).stdout.trim();
    const sources = (await run("pactl", ["list", "short", "sources"], { timeout: 5000 })).stdout;
    const monitor = `${sink}.monitor`;
    if (!NAME.test(monitor)) return false;
    return sink && sources.split("\n").some((l) => l.split("\t")[1] === monitor) ? monitor : false;
  } catch {
    return false;
  }
}

export function containerIp(): string | null {
  const interfaces = networkInterfaces();
  const ordered = Object.keys(interfaces).sort((a, b) => Number(b === "eth0") - Number(a === "eth0"));
  for (const name of ordered) {
    for (const addr of interfaces[name] ?? []) {
      if (addr.family === "IPv4" && !addr.internal && isPrivateIpv4(addr.address)) return addr.address;
    }
  }
  return null;
}

export function nvencPossible(): boolean {
  return existsSync("/dev/nvidia0");
}

export async function setSwayMode(output: string, mode: string, scale: number): Promise<void> {
  await run("swaymsg", ["output", output, "mode", mode, "scale", String(scale)], { timeout: 5000 });
}

export async function swayOutputSize(output: string): Promise<OutputMode | null> {
  try {
    const { stdout } = await run("swaymsg", ["-r", "-t", "get_outputs"], { timeout: 5000 });
    type Out = { name: string; scale?: number; current_mode?: { width: number; height: number } };
    const found = (JSON.parse(stdout) as Out[]).find((o) => o.name === output);
    const mode = found?.current_mode;
    return mode ? { width: mode.width, height: mode.height, scale: found.scale && found.scale > 0 ? found.scale : 1 } : null;
  } catch {
    return null;
  }
}
