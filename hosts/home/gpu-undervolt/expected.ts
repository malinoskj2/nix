import { z } from "zod";

const lockClock = z.number().int().min(0).max(0xffff_ffff);
const lockBounds = z.tuple([lockClock, lockClock]).refine(([min, max]) => min <= max, {
  error: "expected the minimum clock to be at most the maximum",
});
const lockConfig = z.object({ locked_clocks: lockBounds }).readonly();

function indexed<T>(max: number, value: z.ZodType<T>) {
  return z.transform((raw, context) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      context.addIssue("expected an object keyed by decimal index");
      return z.NEVER;
    }

    const entries: [string, unknown][] = Object.entries(raw);
    const indexedValues = new Map<number, unknown>();
    for (const [key, entry] of entries) {
      const index = Number(key);
      if (!/^[+-]?\d+$/u.test(key.trim()) || index < 0 || index > max) {
        context.addIssue({ code: "custom", path: [key], message: `expected a decimal index from 0 to ${max}` });
      } else if (indexedValues.has(index)) {
        context.addIssue({ code: "custom", path: [key], message: `duplicate decimal index ${index}` });
      } else {
        indexedValues.set(index, entry);
      }
    }
    return indexedValues;
  }).pipe(z.map(z.number(), value)).readonly();
}

const point = z.object({ voltage: z.number().int(), offset: z.number().int() }).readonly();
const expectedConfig = lockConfig.unwrap().extend({
  cap_voltage: z.number().int(),
  power_limit_mw: z.number().int(),
  core_offsets: indexed(15, z.number().int()),
  memory_offset: z.number().int(),
  curve: indexed(254, point),
}).refine((config) => config.curve.values().some((p) => p.voltage === config.cap_voltage), {
  path: ["cap_voltage"],
  error: "expected a cap voltage present in the curve",
}).readonly();

export type LockConfig = z.infer<typeof lockConfig>;
export type ExpectedConfig = z.infer<typeof expectedConfig>;

export type ConfigResult<T> = { kind: "valid"; config: T } | { kind: "invalid"; issue: string };

function configResult<T>(parsed: z.ZodSafeParseResult<T>): ConfigResult<T> {
  if (parsed.success) return { kind: "valid", config: parsed.data };
  const issue = parsed.error.issues.map(({ path, message }) => `${path.map(String).join(".") || "expected"}: ${message}`).join("; ");
  return { kind: "invalid", issue };
}

export function readLockConfig(value: unknown): ConfigResult<LockConfig> {
  return configResult(lockConfig.safeParse(value));
}

export function readExpectedConfig(value: unknown): ConfigResult<ExpectedConfig> {
  return configResult(expectedConfig.safeParse(value));
}
