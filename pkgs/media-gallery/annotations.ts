import { isRecord } from './manifest.ts';

// Coordinates are fractions of the image's width and height, so marks keep their place at any zoom or size.
export type Shape = { type: 'circle'; x: number; y: number; rx: number; ry: number }
  | { type: 'arrow'; x1: number; y1: number; x2: number; y2: number }
  | { type: 'note'; x: number; y: number; text: string };

export const shapeLimit = 40;
export const noteLimit = 500;

export class ShapeError extends Error {
  override readonly name = 'ShapeError';
}

function fraction(value: unknown, lower = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < lower || value > 1) {
    throw new ShapeError('Mark coordinates must be fractions of the image between 0 and 1.');
  }
  return Math.round(value * 10_000) / 10_000;
}

function shape(value: unknown): Shape {
  if (!isRecord(value)) throw new ShapeError('Each mark must be an object.');
  const allowed: Record<string, string[]> = {
    circle: ['type', 'x', 'y', 'rx', 'ry'], arrow: ['type', 'x1', 'y1', 'x2', 'y2'], note: ['type', 'x', 'y', 'text'],
  };
  const type = value['type'];
  const keys = typeof type === 'string' ? allowed[type] : undefined;
  if (keys === undefined) throw new ShapeError('Marks are circles, arrows or notes.');
  if (Object.keys(value).some(key => !keys.includes(key))) throw new ShapeError(`Unexpected field on a ${String(type)} mark.`);
  if (type === 'circle') {
    return { type, x: fraction(value['x']), y: fraction(value['y']), rx: fraction(value['rx'], 0.001), ry: fraction(value['ry'], 0.001) };
  }
  if (type === 'arrow') {
    return { type, x1: fraction(value['x1']), y1: fraction(value['y1']), x2: fraction(value['x2']), y2: fraction(value['y2']) };
  }
  const text = value['text'];
  if (typeof text !== 'string' || text.trim() === '' || text.length > noteLimit) {
    throw new ShapeError(`A note needs text of at most ${noteLimit} characters.`);
  }
  return { type: 'note', x: fraction(value['x']), y: fraction(value['y']), text: text.trim() };
}

export function parseShapes(value: unknown): Shape[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > shapeLimit) throw new ShapeError(`Send at most ${shapeLimit} marks per image.`);
  return value.map(shape);
}

export function isShapes(value: unknown): value is Shape[] {
  try {
    parseShapes(value);
    return true;
  } catch (error) {
    if (error instanceof ShapeError) return false;
    throw error;
  }
}

const percent = (value: number): string => `${Math.round(value * 100)}%`;
const point = (x: number, y: number): string => `(${percent(x)} across, ${percent(y)} down)`;

export function describeShape(mark: Shape): string {
  if (mark.type === 'circle') return `circle around ${point(mark.x, mark.y)}, ${percent(mark.rx * 2)} wide`;
  if (mark.type === 'arrow') return `arrow from ${point(mark.x1, mark.y1)} to ${point(mark.x2, mark.y2)}`;
  return `note at ${point(mark.x, mark.y)}: ${mark.text}`;
}

// Numbered as the overlay, the marked PNG and every list number them: by position in the list, whatever the kind.
export function marksText(shapes: readonly Shape[], indent: string, limit = Infinity): string[] {
  const lines = shapes.slice(0, limit).map((shape, index) => `${indent}${index + 1}. ${describeShape(shape)}`);
  if (shapes.length > limit) lines.push(`${indent}${shapes.length - limit} more marks`);
  return lines;
}
