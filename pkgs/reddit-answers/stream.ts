import { isDeepStrictEqual } from "node:util";

export interface SseEvent {
  readonly event: string;
  readonly data: string;
}

export class StreamFormatError extends Error {}

export function parseSse(text: string): SseEvent[] {
  const events: SseEvent[] = [];
  let event = "message";
  let data: string[] = [];
  const dispatch = (): void => {
    if (data.length > 0) events.push({ event, data: data.join("\n") });
    event = "message";
    data = [];
  };
  for (const line of text.split(/\r\n|\r|\n/u)) {
    if (line === "") {
      dispatch();
      continue;
    }
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  dispatch();
  return events;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Container = Record<string, unknown> | unknown[];

function pointer(path: string): string[] {
  if (path === "") return [];
  if (!path.startsWith("/")) throw new StreamFormatError(`invalid JSON Patch path ${JSON.stringify(path)}`);
  return path.slice(1).split("/").map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));
}

function child(container: unknown, key: string, path: string): unknown {
  if (Array.isArray(container)) {
    const index = arrayIndex(container, key, path, "existing");
    return container[index];
  }
  if (isRecord(container) && Object.hasOwn(container, key)) return container[key];
  throw new StreamFormatError(`JSON Patch path ${JSON.stringify(path)} does not exist`);
}

type Position = "existing" | "insert";

function arrayIndex(array: readonly unknown[], key: string, path: string, position: Position): number {
  if (position === "insert" && key === "-") return array.length;
  if (!/^(?:0|[1-9]\d*)$/u.test(key)) throw new StreamFormatError(`invalid array index in ${JSON.stringify(path)}`);
  const index = Number(key);
  if (index > array.length || (position === "existing" && index === array.length)) {
    throw new StreamFormatError(`array index out of range in ${JSON.stringify(path)}`);
  }
  return index;
}

function parent(state: unknown, path: string): { container: Container; key: string } {
  const parts = pointer(path);
  const key = parts.pop();
  if (key === undefined) throw new StreamFormatError("JSON Patch path has no parent");
  let container = state;
  for (const part of parts) container = child(container, part, path);
  if (!Array.isArray(container) && !isRecord(container)) {
    throw new StreamFormatError(`JSON Patch path ${JSON.stringify(path)} is not inside an object or array`);
  }
  return { container, key };
}

function get(state: unknown, path: string): unknown {
  let value = state;
  for (const part of pointer(path)) value = child(value, part, path);
  return value;
}

function remove(state: unknown, path: string): unknown {
  const { container, key } = parent(state, path);
  if (Array.isArray(container)) return container.splice(arrayIndex(container, key, path, "existing"), 1)[0];
  const value = child(container, key, path);
  Reflect.deleteProperty(container, key);
  return value;
}

function put(state: unknown, path: string, value: unknown, position: Position): unknown {
  if (path === "") return value;
  const { container, key } = parent(state, path);
  if (Array.isArray(container)) {
    const index = arrayIndex(container, key, path, position);
    if (position === "insert") container.splice(index, 0, value);
    else container[index] = value;
  } else {
    if (position === "existing") child(container, key, path);
    container[key] = value;
  }
  return state;
}

function valueField(op: Record<string, unknown>): unknown {
  if (!Object.hasOwn(op, "value")) throw new StreamFormatError(`JSON Patch ${String(op["op"])} operation lacks a value`);
  return structuredClone(op["value"]);
}

function stringField(op: Record<string, unknown>, name: string): string {
  const value = op[name];
  if (typeof value !== "string") throw new StreamFormatError(`JSON Patch operation lacks a string ${name}`);
  return value;
}

export function applyPatch(state: unknown, operations: unknown): unknown {
  if (!Array.isArray(operations)) throw new StreamFormatError("patch event is not a JSON Patch array");
  let next = state;
  for (const op of operations) {
    if (!isRecord(op)) throw new StreamFormatError("JSON Patch operation is not an object");
    const kind = stringField(op, "op");
    const path = stringField(op, "path");
    switch (kind) {
      case "add":
        next = put(next, path, valueField(op), "insert");
        break;
      case "replace":
        next = put(next, path, valueField(op), "existing");
        break;
      case "remove":
        remove(next, path);
        break;
      case "move": {
        const from = stringField(op, "from");
        if (from !== path) next = put(next, path, remove(next, from), "insert");
        break;
      }
      case "copy":
        next = put(next, path, structuredClone(get(next, stringField(op, "from"))), "insert");
        break;
      case "test":
        if (!isDeepStrictEqual(get(next, path), valueField(op))) {
          throw new StreamFormatError(`JSON Patch test failed at ${JSON.stringify(path)}`);
        }
        break;
      default:
        throw new StreamFormatError(`unknown JSON Patch operation ${JSON.stringify(kind)}`);
    }
  }
  return next;
}
