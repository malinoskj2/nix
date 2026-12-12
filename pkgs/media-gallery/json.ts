interface Shape {
  keys: string[];
  numbers: Map<string, 'integer' | 'float'>;
  rounded?: Set<string>;
}

const shapes = new WeakMap<object, Shape>();

export function orderedKeys(record: object): string[] {
  const shape = shapes.get(record);
  if (!shape) return Object.keys(record);
  const previous = new Set(shape.keys);
  return [...shape.keys.filter(key => Object.hasOwn(record, key)), ...Object.keys(record).filter(key => !previous.has(key))];
}

export function copyNumbers(source: object, target: object): void {
  const shape = shapes.get(source);
  if (shape) shapes.set(target, { keys: Object.keys(target), numbers: new Map(shape.numbers) });
}

export function setFloat(owner: object, key: string): void {
  const shape = shapes.get(owner) ?? { keys: Object.keys(owner), numbers: new Map<string, 'integer' | 'float'>() };
  shape.numbers.set(key, 'float');
  shapes.set(owner, shape);
}

export function isFloat(owner: object, key: string): boolean {
  return shapes.get(owner)?.numbers.get(key) === 'float';
}

// A decimal literal that no double holds, such as 0.1000000000000000001, reads as the nearest double, which writes
// back as different digits.
export function isRounded(owner: object, key: string): boolean {
  return shapes.get(owner)?.rounded?.has(key) ?? false;
}

function decimal(text: string): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/iu.exec(text);
  if (!match) return text;
  const [, sign = '', whole = '', fraction = '', exponent = '0'] = match;
  const digits = `${whole}${fraction}`.replace(/^0+/u, '');
  if (digits === '') return '0';
  const significant = digits.replace(/0+$/u, '');
  return `${sign}${significant}e${Number(exponent) - fraction.length + digits.length - significant.length}`;
}

interface Token {
  value: unknown;
  numeric?: 'integer' | 'float';
  rounded?: boolean;
}

function remember(shape: Shape, key: string, { numeric, rounded }: Token): void {
  if (numeric === undefined) shape.numbers.delete(key);
  else shape.numbers.set(key, numeric);
  if (rounded === true) shape.rounded?.add(key);
  else shape.rounded?.delete(key);
}

class JsonReader {
  readonly #input: string;
  #offset = 0;

  constructor(input: string) {
    this.#input = input;
  }

  read(): unknown {
    if (this.#input.startsWith('\uFEFF')) this.#fail('Unexpected UTF-8 BOM (decode using utf-8-sig)');
    const result = this.#value(0);
    this.#spaces();
    if (this.#offset !== this.#input.length) this.#fail('Extra data');
    return result.value;
  }

  #fail(message: string, offset = this.#offset): never {
    const before = this.#input.slice(0, offset);
    const lines = before.split('\n');
    const column = Array.from(lines.at(-1) ?? '').length + 1;
    throw new SyntaxError(`${message}: line ${lines.length} column ${column} (char ${Array.from(before).length})`);
  }

  #spaces(): void {
    while (' \r\n\t'.includes(this.#input[this.#offset] ?? '\0')) this.#offset += 1;
  }

  #value(depth: number): Token {
    this.#spaces();
    if (depth > 1000) this.#fail('Maximum JSON nesting exceeded');
    const character = this.#input[this.#offset];
    if (character === '{') return { value: this.#object(depth) };
    if (character === '[') return { value: this.#array(depth) };
    if (character === '"') return { value: this.#string() };
    for (const [word, value] of [['true', true], ['false', false], ['null', null],
      ['NaN', NaN], ['Infinity', Infinity], ['-Infinity', -Infinity]] as const) {
      if (this.#input.startsWith(word, this.#offset)) {
        this.#offset += word.length;
        return { value };
      }
    }
    const number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?/iuy;
    number.lastIndex = this.#offset;
    const literal = number.exec(this.#input)?.[0];
    if (literal === undefined) this.#fail('Expecting value');
    this.#offset += literal.length;
    const value = Number(literal);
    if (/[.e]/iu.test(literal)) return { value, numeric: 'float', rounded: decimal(literal) !== decimal(String(value)) };
    return { value: Number.isSafeInteger(value) ? (value === 0 ? 0 : value) : BigInt(literal), numeric: 'integer' };
  }

  #string(): string {
    const start = this.#offset++;
    for (; this.#offset < this.#input.length; this.#offset++) {
      const character = this.#input[this.#offset];
      if (character === '"') {
        this.#offset += 1;
        return String(JSON.parse(this.#input.slice(start, this.#offset)));
      }
      if (this.#input.charCodeAt(this.#offset) < 32) this.#fail('Invalid control character at');
      if (character === '\\') this.#escape(start);
    }
    return this.#fail('Unterminated string starting at', start);
  }

  #escape(start: number): void {
    const slash = this.#offset++;
    const character = this.#input[this.#offset];
    if (character === undefined) this.#fail('Unterminated string starting at', start);
    if (character === 'u') {
      const hex = this.#input.slice(this.#offset + 1, this.#offset + 5);
      if (!/^[\da-f]{4}$/iu.test(hex)) this.#fail('Invalid \\uXXXX escape');
      this.#offset += 4;
    } else if (!'"\\/bfnrt'.includes(character)) this.#fail('Invalid \\escape', slash);
  }

  #end(close: '}' | ']'): boolean {
    this.#spaces();
    if (this.#input[this.#offset] !== close) return false;
    this.#offset += 1;
    return true;
  }

  #comma(close: '}' | ']'): void {
    const comma = this.#offset++;
    if (this.#input[comma] !== ',') this.#fail("Expecting ',' delimiter", comma);
    this.#spaces();
    if (this.#input[this.#offset] === close) {
      this.#fail(`Illegal trailing comma before end of ${close === '}' ? 'object' : 'array'}`, comma);
    }
  }

  #object(depth: number): Record<string, unknown> {
    this.#offset += 1;
    const result: Record<string, unknown> = {};
    const shape: Shape = { keys: [], numbers: new Map(), rounded: new Set() };
    shapes.set(result, shape);
    if (this.#end('}')) return result;
    for (;;) {
      if (this.#input[this.#offset] !== '"') this.#fail('Expecting property name enclosed in double quotes');
      const key = this.#string();
      this.#spaces();
      if (this.#input[this.#offset] !== ':') this.#fail("Expecting ':' delimiter");
      this.#offset += 1;
      const token = this.#value(depth + 1);
      if (!Object.hasOwn(result, key)) shape.keys.push(key);
      Object.defineProperty(result, key, { value: token.value, enumerable: true, writable: true, configurable: true });
      remember(shape, key, token);
      if (this.#end('}')) return result;
      this.#comma('}');
    }
  }

  #array(depth: number): unknown[] {
    this.#offset += 1;
    const result: unknown[] = [];
    const shape: Shape = { keys: [], numbers: new Map() };
    shapes.set(result, shape);
    if (this.#end(']')) return result;
    for (;;) {
      const { value, numeric } = this.#value(depth + 1);
      if (numeric !== undefined) shape.numbers.set(String(result.length), numeric);
      result.push(value);
      if (this.#end(']')) return result;
      this.#comma(']');
    }
  }
}

export function parseJson(text: string): unknown {
  return new JsonReader(text.replaceAll(/\r\n?/gu, '\n')).read();
}

function asciiString(value: string): string {
  return JSON.stringify(value).replaceAll(/[\u007f-\u{10ffff}]/gu, character =>
    character.split('').map(unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''));
}

function float(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Infinity) return 'Infinity';
  if (value === -Infinity) return '-Infinity';
  if (Object.is(value, -0)) return '-0.0';
  const magnitude = Math.abs(value);
  if (magnitude >= 1e16 || (magnitude > 0 && magnitude < 1e-4)) {
    return value.toExponential().replace(/e([+-])(\d)$/u, 'e$10$2');
  }
  return Number.isInteger(value) ? `${value}.0` : String(value);
}

function serialize(value: unknown, indent: number, depth: number, numeric?: 'integer' | 'float'): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return asciiString(value);
  if (typeof value === 'number') return numeric === 'float' || !Number.isInteger(value) ? float(value) : String(value);
  if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (typeof value !== 'object') throw new TypeError('cannot serialize gallery JSON value');

  const shape = shapes.get(value);
  function child(entry: unknown, key: string): string {
    return serialize(entry, indent, depth + 1, shape?.numbers.get(key));
  }
  if (Array.isArray(value)) return collection('array', Array.from(value, (entry: unknown, index) => child(entry, String(index))), indent, depth);
  const output: string[] = [];
  for (const key of orderedKeys(value)) {
    const entry: unknown = Reflect.get(value, key);
    if (entry !== undefined) output.push(`${asciiString(key)}: ${child(entry, key)}`);
  }
  return collection('object', output, indent, depth);
}

function collection(kind: 'array' | 'object', entries: string[], indent: number, depth: number): string {
  const [open, close] = kind === 'array' ? ['[', ']'] : ['{', '}'];
  if (entries.length === 0) return open + close;
  if (indent === 0) return open + entries.join(', ') + close;
  const inner = ' '.repeat(indent * (depth + 1));
  const outer = ' '.repeat(indent * depth);
  return `${open}\n${inner}${entries.join(`,\n${inner}`)}\n${outer}${close}`;
}

export function json(value: unknown, indent = 0): string {
  return serialize(value, indent, 0);
}
