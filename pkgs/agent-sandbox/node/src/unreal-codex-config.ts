import { parseTOML } from "toml-eslint-parser";
import type { AST } from "toml-eslint-parser";

interface Edit {
  start: number;
  end: number;
  content: string;
  commentAnchor: number;
}

const namespace = "mcp_servers";
const name = "unreal-mcp";
const target = [namespace, name];

function keyNames(key: AST.TOMLKey): string[] {
  return key.keys.map((part) => (part.type === "TOMLBare" ? part.name : part.value));
}

function startsWith(parts: readonly (string | number)[], prefix: readonly string[]): boolean {
  return prefix.every((key, index) => parts[index] === key);
}

function displacedComments(source: string, newline: string, edits: Edit[], comments: AST.Comment[]) {
  const byOffset = new Map<number, string[]>();
  const removed = edits.filter(({ start, end }) => start < end).sort((a, b) => a.start - b.start);
  let editIndex = 0;
  for (const comment of comments) {
    const [start, end] = comment.range;
    while ((removed[editIndex]?.end ?? Infinity) <= start) editIndex++;
    const replacement = removed[editIndex];
    if (replacement === undefined || start < replacement.start || end > replacement.end) continue;
    const offset = replacement.commentAnchor;
    const line = source.lastIndexOf("\n", start - 1) + 1;
    const indent = /^[ \t]*/.exec(source.slice(line, start))?.[0] ?? "";
    const extracted = byOffset.get(offset) ?? [];
    extracted.push(`${indent}${source.slice(start, end)}${newline}`);
    byOffset.set(offset, extracted);
  }
  return byOffset;
}

export function refreshCodexConfig(source: string, url: string): string {
  const values = new Map([
    ["enabled", "false"],
    ["url", JSON.stringify(url)],
    ["startup_timeout_sec", "30"],
    ["tool_timeout_sec", "120"],
  ]);
  const inline = `{ ${[...values].map(([key, value]) => `${key} = ${value}`).join(", ")} }`;
  const ast = parseTOML(source);
  const edits: Edit[] = [];
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const entry: { insertion?: { at: number; prefix: string }; complete: boolean } = { complete: false };
  let assignmentEnd: number | undefined;

  function edit(range: AST.Range, content: string): void {
    edits.push({ start: range[0], end: range[1], content, commentAnchor: assignmentEnd ?? range[1] });
  }

  function insertAfterLine(offset: number, content: string): void {
    const end = source.indexOf("\n", offset);
    if (end === -1) edit([source.length, source.length], newline + content);
    else edit([end + 1, end + 1], content);
  }

  function setValue(node: AST.TOMLContentNode, desired: string): void {
    const expected: unknown = JSON.parse(desired);
    if (node.type !== "TOMLValue" || node.value !== expected) edit(node.range, desired);
  }

  function removeInlineFields(
    body: AST.TOMLKeyValue[],
    kept: Set<AST.TOMLKeyValue>,
    lastKept: AST.TOMLKeyValue,
  ) {
    let skipped: number | undefined;
    for (const item of body) {
      if (!kept.has(item)) skipped ??= item.range[0];
      else if (skipped !== undefined) {
        edit([skipped, item.range[0]], "");
        skipped = undefined;
      }
    }
    const last = body.at(-1);
    if (skipped !== undefined && last) edit([lastKept.range[1], last.range[1]], "");
  }

  function setInlineEntry(node: AST.TOMLContentNode): void {
    if (node.type !== "TOMLInlineTable") {
      edit(node.range, inline);
      return;
    }
    const missing = new Map(values);
    const kept = new Set<AST.TOMLKeyValue>();
    for (const item of node.body) {
      const [key, nested] = keyNames(item.key);
      if (key === undefined || nested !== undefined) continue;
      const desired = missing.get(key);
      if (desired === undefined) continue;
      kept.add(item);
      missing.delete(key);
      setValue(item.value, desired);
    }
    const lastKept = [...kept].at(-1);
    if (lastKept === undefined) {
      const fields = inline.slice(2, -2);
      const first = node.body[0];
      const last = node.body.at(-1);
      if (first && last) edit([first.range[0], last.range[1]], fields);
      else edit([node.range[0] + 1, node.range[0] + 1], ` ${fields} `);
      return;
    }
    removeInlineFields(node.body, kept, lastKept);
    if (missing.size > 0) {
      const start = lastKept.range[1];
      edit([start, start], `, ${[...missing].map(([key, value]) => `${key} = ${value}`).join(", ")}`);
    }
  }

  function setInlineNamespace(node: AST.TOMLContentNode): void {
    if (node.type !== "TOMLInlineTable") throw new Error("mcp_servers must be a TOML table");
    const fields = node.body.filter((item) => keyNames(item.key)[0] === name);
    const first = fields[0];
    if (first === undefined) {
      const last = node.body.at(-1);
      const offset = last?.range[1] ?? node.range[0] + 1;
      edit([offset, offset], last ? `, ${name} = ${inline}` : ` ${name} = ${inline} `);
      return;
    }
    if (keyNames(first.key).length === 1) {
      setInlineEntry(first.value);
      return;
    }
    // Inline tables have no trailing comma (TOML 1.0). Retain sibling text and commas.
    edit(first.range, `${name} = ${inline}`);
    for (const [index, item] of node.body.entries()) {
      if (item === first || !fields.includes(item)) continue;
      const prior = node.body[index - 1];
      const delimiter = source.lastIndexOf(",", item.range[0]);
      if (prior && delimiter >= prior.range[1]) edit([delimiter, item.range[1]], "");
    }
  }

  function assignment(node: AST.TOMLKeyValue, prefix: readonly (string | number)[]): void {
    assignmentEnd = node.range[1];
    const parts = [...prefix, ...keyNames(node.key)];
    if (parts.length === 1 && parts[0] === namespace) {
      setInlineNamespace(node.value);
      entry.complete = true;
      return;
    }
    if (!startsWith(parts, target)) return;
    if (parts.length === 2) {
      setInlineEntry(node.value);
      entry.complete = true;
      return;
    }
    entry.insertion ??= {
      at: node.range[1],
      prefix: prefix.length === 0 ? `${target.join(".")}.` : `${name}.`,
    };
    const field = parts.length === 3 && typeof parts[2] === "string" ? parts[2] : undefined;
    if (field !== undefined) {
      const value = values.get(field);
      if (value !== undefined) {
        setValue(node.value, value);
        values.delete(field);
        return;
      }
    }
    edit(node.range, "");
  }

  function editTable(statement: AST.TOMLTable): void {
    const parts = statement.resolvedKey;
    if (parts.length === 1 && parts[0] === namespace && statement.kind !== "standard") {
      throw new Error("mcp_servers must be a TOML table");
    }
    if (parts.length === 2 && startsWith(parts, target) && statement.kind === "standard") {
      const headerEnd = source.indexOf("]", statement.key.range[1]) + 1;
      entry.insertion = { at: statement.body.at(-1)?.range[1] ?? headerEnd, prefix: "" };
      for (const node of statement.body) assignment(node, parts);
    } else if (startsWith(parts, target)) {
      const headerEnd = source.indexOf("]", statement.key.range[1]) + (statement.kind === "array" ? 2 : 1);
      edit([statement.range[0], headerEnd], "");
      for (const node of statement.body) edit(node.range, "");
    } else {
      for (const node of statement.body) assignment(node, parts);
    }
  }

  function insertMissingFields(): void {
    if (entry.complete || values.size === 0) return;
    if (entry.insertion) {
      const { at, prefix } = entry.insertion;
      insertAfterLine(at, [...values].map(([key, value]) => `${prefix}${key} = ${value}${newline}`).join(""));
    } else {
      const separator = source.length === 0 ? "" : source.endsWith(newline) ? newline : newline + newline;
      edit(
        [source.length, source.length],
        `${separator}[${target.join(".")}]${newline}${[...values]
          .map(([key, value]) => `${key} = ${value}${newline}`)
          .join("")}`,
      );
    }
  }

  for (const statement of ast.body.flatMap((top) => top.body)) {
    assignmentEnd = undefined;
    if (statement.type === "TOMLKeyValue") assignment(statement, []);
    else editTable(statement);
  }
  insertMissingFields();
  assignmentEnd = undefined;
  for (const [offset, extracted] of displacedComments(source, newline, edits, ast.comments)) {
    insertAfterLine(offset, extracted.join(""));
  }

  let updated = source;
  for (const { start, end, content } of edits.sort((a, b) => b.start - a.start || b.end - a.end)) {
    updated = updated.slice(0, start) + content + updated.slice(end);
  }
  parseTOML(updated);
  return updated;
}
