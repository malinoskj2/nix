import { GalleryError } from './config.ts';
import { isFloat, isRounded, setFloat } from './json.ts';
import { isRecord } from './manifest.ts';

export interface Generation {
  model?: string;
  prompt?: string;
  negative_prompt?: string;
  seed?: string;
  width?: number;
  height?: number;
  duration?: number;
  parameters?: Record<string, string | number | boolean>;
}

const textFields = { model: 200, prompt: 20_000, negative_prompt: 20_000 } as const;
const keys = [...Object.keys(textFields), 'seed', 'width', 'height', 'duration', 'parameters'];
const parameterKey = /^[A-Za-z0-9][\w .:/+-]{0,63}$/u;
// The gallery and review pages are readable by anyone who can reach them, so refuse fields that carry
// credentials or local paths rather than publish them.
const privateKey = /secret|token|passw|api.?key|credential|cookie|auth|private|session/iu;
const localPath = /(?:^|[\s"'=(])(?:~\/|\/(?:home|Users|root|nix\/store|run|tmp|var|etc|mnt)\/)|file:\/\/|[A-Za-z]:\\/u;

function fail(where: string, message: string): never {
  throw new GalleryError(`${where}: ${message}`);
}

interface TextRule { field: string; max: number; paths: 'allow' | 'refuse' }

function publicText(where: string, value: unknown, { field, max, paths }: TextRule): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) {
    fail(where, `generation ${field} must be nonempty text of at most ${max} characters`);
  }
  if (paths === 'refuse' && localPath.test(value)) {
    fail(where, `generation ${field} looks like a local path; publish a name, not a path`);
  }
  return value.trim();
}

function seed(where: string, value: unknown): string {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string' && /^-?\d{1,40}$/u.test(value.trim())) return value.trim();
  return fail(where, 'generation seed must be an integer; pass seeds above 2^53 as a string of digits');
}

function dimension(where: string, field: string, value: unknown): number {
  const number = typeof value === 'bigint' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1 || number > 65_536) {
    fail(where, `generation ${field} must be a whole number of pixels`);
  }
  return number;
}

// A float stays a float when the gallery manifest is written back, so 7.0 isn't saved as 7.
function keepFloats<T extends object>(target: T, ...sources: (object | undefined)[]): T {
  for (const key of Object.keys(target)) {
    const owner = sources.findLast(source => source !== undefined && Object.hasOwn(source, key));
    if (owner !== undefined && isFloat(owner, key)) setFloat(target, key);
  }
  return target;
}

// The pages read numbers as doubles, so an integer beyond 2^53 or a decimal with more digits than a double holds
// would show changed; refuse it rather than round it or quietly turn it into text.
function exactNumber(where: string, field: string, value: number | bigint, rounded: boolean): number {
  if (typeof value === 'bigint' || !Number.isFinite(value) || rounded) {
    fail(where, `generation ${field} can't be kept exactly as a number; pass it as text`);
  }
  return value;
}

function duration(where: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 31 * 86_400) {
    fail(where, 'generation duration must be the number of seconds the generation took');
  }
  return value;
}

function parameters(where: string, value: unknown): Record<string, string | number | boolean> {
  if (!isRecord(value)) fail(where, 'generation parameters must map names to text, numbers or booleans');
  const names = Object.keys(value);
  if (names.length > 32) fail(where, 'generation parameters may hold at most 32 entries');
  const result: Record<string, string | number | boolean> = {};
  for (const name of names) {
    if (!parameterKey.test(name)) fail(where, `generation parameter name ${JSON.stringify(name)} is not allowed`);
    if (privateKey.test(name)) fail(where, `generation parameter ${JSON.stringify(name)} looks private; leave it out`);
    const entry = value[name];
    if (typeof entry === 'boolean') result[name] = entry;
    else if (typeof entry === 'number' || typeof entry === 'bigint') result[name] = exactNumber(where, `parameter ${name}`, entry, isRounded(value, name));
    else result[name] = publicText(where, entry, { field: `parameter ${name}`, max: 500, paths: 'refuse' });
  }
  return keepFloats(result, value);
}

export function parseGeneration(value: unknown, where: string): Generation | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) fail(where, '"generation" must be an object');
  const unknown = Object.keys(value).filter(key => !keys.includes(key)).sort();
  if (unknown.length) fail(where, `unknown generation keys: ${unknown.join(', ')}`);
  const text = (field: keyof typeof textFields) => value[field] === undefined ? undefined
    : publicText(where, value[field], { field, max: textFields[field], paths: field === 'model' ? 'refuse' : 'allow' });
  const given = <T>(key: string, parse: (entry: unknown) => T) => value[key] === undefined ? undefined : parse(value[key]);
  const result: Generation = {};
  const model = text('model');
  if (model !== undefined) result.model = model;
  const prompt = text('prompt');
  if (prompt !== undefined) result.prompt = prompt;
  const negative = text('negative_prompt');
  if (negative !== undefined) result.negative_prompt = negative;
  const exact = given('seed', entry => seed(where, entry));
  if (exact !== undefined) result.seed = exact;
  const width = given('width', entry => dimension(where, 'width', entry));
  if (width !== undefined) result.width = width;
  const height = given('height', entry => dimension(where, 'height', entry));
  if (height !== undefined) result.height = height;
  const took = given('duration', entry => exactNumber(where, 'duration', duration(where, entry), isRounded(value, 'duration')));
  if (took !== undefined) result.duration = took;
  const settings = given('parameters', entry => parameters(where, entry));
  if (settings !== undefined) result.parameters = settings;
  return Object.keys(result).length ? keepFloats(result, value) : undefined;
}

export interface StoredGeneration { generation?: Generation; generation_error?: string }

// One record whose generation details no longer pass, from an older release or a hand edit, keeps the rest of its
// gallery or review readable: the details are left out of the view and flagged, and the file keeps them as they were.
export function storedGeneration(value: unknown, where: string): StoredGeneration {
  try {
    const generation = parseGeneration(value, where);
    return generation === undefined ? {} : { generation };
  } catch (error) {
    if (error instanceof GalleryError) return { generation_error: error.message };
    throw error;
  }
}

export function mergeGeneration(base: Generation | undefined, overrides: Generation | undefined): Generation | undefined {
  if (!base) return overrides;
  if (!overrides) return base;
  const parameters = base.parameters || overrides.parameters
    ? keepFloats({ ...base.parameters, ...overrides.parameters }, base.parameters, overrides.parameters) : undefined;
  return keepFloats({ ...base, ...overrides, ...(parameters && { parameters }) }, base, overrides);
}
