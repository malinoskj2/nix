export const RESOLUTIONS = ["1280x720", "1280x800", "1600x900", "1920x1080", "2560x1440"] as const;

const BTN_MIN = 272;
const BTN_MAX = 279;
const KEY_MAX = 511;
const MAX_DELTA = 10_000;
const MAX_EXTENT = 16_384;
const MAX_SCROLL = 1_000;

function finite(text: string | undefined, limit: number): number | null {
  if (text === undefined || !/^-?\d+(\.\d+)?$/.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) && Math.abs(value) <= limit ? value : null;
}

function integer(text: string | undefined, min: number, max: number): number | null {
  if (text === undefined || !/^\d+$/.test(text)) return null;
  const value = Number(text);
  return value >= min && value <= max ? value : null;
}

export type InputCommand =
  | { kind: "bridge"; line: string }
  | { kind: "resolution"; mode: (typeof RESOLUTIONS)[number] };

// Rebuilds each accepted command from parsed numbers, so nothing the page sends reaches the bridge verbatim.
export function parseInputLine(raw: string): InputCommand | null {
  const parts = raw.trim().split(/\s+/);
  const [verb, ...args] = parts;
  switch (verb) {
    case "m": {
      if (args.length !== 2) return null;
      const dx = finite(args[0], MAX_DELTA);
      const dy = finite(args[1], MAX_DELTA);
      return dx === null || dy === null ? null : { kind: "bridge", line: `m ${dx} ${dy}` };
    }
    case "a": {
      if (args.length !== 4) return null;
      const w = integer(args[2], 1, MAX_EXTENT);
      const h = integer(args[3], 1, MAX_EXTENT);
      if (w === null || h === null) return null;
      const x = integer(args[0], 0, w);
      const y = integer(args[1], 0, h);
      return x === null || y === null ? null : { kind: "bridge", line: `a ${x} ${y} ${w} ${h}` };
    }
    case "b": {
      if (args.length !== 2) return null;
      const button = integer(args[0], BTN_MIN, BTN_MAX);
      const state = integer(args[1], 0, 1);
      return button === null || state === null ? null : { kind: "bridge", line: `b ${button} ${state}` };
    }
    case "s": {
      if (args.length !== 2) return null;
      const axis = integer(args[0], 0, 1);
      const value = finite(args[1], MAX_SCROLL);
      return axis === null || value === null ? null : { kind: "bridge", line: `s ${axis} ${value}` };
    }
    case "k": {
      if (args.length !== 2) return null;
      const code = integer(args[0], 1, KEY_MAX);
      const state = integer(args[1], 0, 1);
      return code === null || state === null ? null : { kind: "bridge", line: `k ${code} ${state}` };
    }
    case "r":
      return args.length === 0 ? { kind: "bridge", line: "r" } : null;
    case "R": {
      const mode = RESOLUTIONS.find((m) => m === args[0]);
      return args.length === 1 && mode ? { kind: "resolution", mode } : null;
    }
    default:
      return null;
  }
}
