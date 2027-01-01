export const RESOLUTIONS = ["1280x720", "1280x800", "1600x900", "1920x1080", "2560x1440"] as const;

const BTN_MIN = 272;
const BTN_MAX = 279;
const KEY_MAX = 511;
const MAX_DELTA = 10_000;
const MAX_EXTENT = 16_384;
const MAX_SCROLL = 1_000;
const MAX_NOTCHES = 100;
const MAX_WINDOW = 16_384;
const MAX_SEQ = 0xffff_ffff;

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
  // seq numbers a motion, for the cursor position that includes it.
  | { kind: "bridge"; line: string; seq?: number }
  | { kind: "resolution"; width: number; height: number }
  | { kind: "fit"; width: number; height: number; scale: number }
  | { kind: "clipboard"; on: boolean };

// Rebuilds each accepted command from parsed numbers, so nothing the page sends reaches the bridge verbatim.
export function parseInputLine(raw: string): InputCommand | null {
  const parts = raw.trim().split(/\s+/);
  const [verb, ...args] = parts;
  switch (verb) {
    case "m": {
      if (args.length !== 3) return null;
      const dx = finite(args[0], MAX_DELTA);
      const dy = finite(args[1], MAX_DELTA);
      const seq = integer(args[2], 1, MAX_SEQ);
      return dx === null || dy === null || seq === null ? null : { kind: "bridge", line: `m ${dx} ${dy} ${seq}`, seq };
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
    // Wheel notches; s is smooth scrolling, as from a touchpad, and s with 0 ends it.
    case "w": {
      if (args.length !== 2) return null;
      const axis = integer(args[0], 0, 1);
      const notches = finite(args[1], MAX_NOTCHES);
      return axis === null || !notches || !Number.isInteger(notches) ? null : { kind: "bridge", line: `w ${axis} ${notches}` };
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
      if (args.length !== 1 || !mode) return null;
      const [width, height] = mode.split("x").map(Number);
      return { kind: "resolution", width, height };
    }
    case "F": {
      if (args.length !== 3) return null;
      const width = integer(args[0], 1, MAX_WINDOW);
      const height = integer(args[1], 1, MAX_WINDOW);
      const scale = finite(args[2], 8);
      return width === null || height === null || scale === null || scale < 0.25 ? null : { kind: "fit", width, height, scale };
    }
    case "C":
      return args.length === 1 && (args[0] === "0" || args[0] === "1") ? { kind: "clipboard", on: args[0] === "1" } : null;
    default:
      return null;
  }
}
