export type Attributes = ReadonlyMap<string, string>;

interface Element {
  readonly tag: string;
  readonly attributes: Attributes;
  readonly children: HtmlNode[];
}

type HtmlNode = Element | string;

const attributeText = String.raw`(?:"[^"]*"|'[^']*'|[^'">])*`;
const voidTags = new Set(["br", "hr", "img", "input", "source"]);
const hiddenTags = new Set(["button", "script", "style", "svg", "template"]);

function decodeEntities(value: string): string {
  return value.replaceAll(/&(#x[0-9a-f]+|#\d+|quot|amp|apos|lt|gt);/giu, (_, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith("#x")) return String.fromCodePoint(Number.parseInt(lower.slice(2), 16));
    if (lower.startsWith("#")) return String.fromCodePoint(Number.parseInt(lower.slice(1), 10));
    return { quot: '"', amp: "&", apos: "'", lt: "<", gt: ">" }[lower] ?? `&${entity};`;
  });
}

function parseAttributes(text: string): Attributes {
  const attributes = new Map<string, string>();
  for (const match of text.matchAll(/([^\s=/"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/gu)) {
    const name = match[1]?.toLowerCase() ?? "";
    if (!attributes.has(name)) attributes.set(name, decodeEntities(match[2] ?? match[3] ?? ""));
  }
  return attributes;
}

export function withoutScripts(html: string): string {
  return html.replaceAll(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "");
}

export function openTags(html: string, tag: string): Attributes[] {
  return [...html.matchAll(new RegExp(`<${tag}(?:\\s(${attributeText}))?>`, "gu"))].map((match) => parseAttributes(match[1] ?? ""));
}

export function formCursors(html: string): { readonly source: string; readonly cursor: string }[] {
  const pattern = new RegExp(`<faceplate-partial\\s(${attributeText})>\\s*<input\\s(${attributeText})>`, "gu");
  return [...html.matchAll(pattern)].flatMap((match) => {
    const source = parseAttributes(match[1] ?? "").get("src");
    const input = parseAttributes(match[2] ?? "");
    const cursor = input.get("value");
    return source === undefined || cursor === undefined || input.get("name") !== "cursor" ? [] : [{ source, cursor }];
  });
}

function closeElement(stack: Element[], tag: string): boolean {
  const open = stack.findLastIndex((element) => element.tag === tag);
  if (open > 0) stack.length = open;
  return stack.length === 1;
}

function parseElementAt(html: string, start: number): HtmlNode[] {
  const root: Element = { tag: "", attributes: new Map(), children: [] };
  const stack = [root];
  const top = (): Element => stack.at(-1) ?? root;
  const tags = new RegExp(`<!--[\\s\\S]*?-->|<(/?)([a-z][\\w-]*)(?:[\\s/](${attributeText}))?>`, "giu");
  tags.lastIndex = start;
  let position = start;
  for (const match of html.matchAll(tags)) {
    if (match.index > position) top().children.push(decodeEntities(html.slice(position, match.index)));
    position = match.index + match[0].length;
    const tag = match[2]?.toLowerCase();
    if (tag === undefined) continue;
    if (match[1] === "/") {
      if (closeElement(stack, tag)) break;
      continue;
    }
    const element: Element = { tag, attributes: parseAttributes(match[3] ?? ""), children: [] };
    top().children.push(element);
    if (!voidTags.has(tag)) stack.push(element);
  }
  return root.children;
}

function wrapped(text: string, mark: string): string {
  const core = text.trim();
  if (core === "") return text;
  const start = text.indexOf(core);
  return `${text.slice(0, start)}${mark}${core}${mark}${text.slice(start + core.length)}`;
}

function rawText(nodes: readonly HtmlNode[]): string {
  return nodes
    .map((node) => {
      if (typeof node === "string") return node;
      return node.tag === "br" ? "\n" : rawText(node.children);
    })
    .join("");
}

function link(element: Element): string {
  const label = inline(element.children).trim();
  const href = element.attributes.get("href") ?? "";
  const url = href.startsWith("/") ? `https://www.reddit.com${href}` : href;
  if (url === "" || label === url) return label;
  return label === "" ? url : `[${label}](${url})`;
}

function inlineElement(element: Element): string {
  if (hiddenTags.has(element.tag)) return "";
  switch (element.tag) {
    case "br":
      return "\n";
    case "img": {
      const source = element.attributes.get("src") ?? "";
      return source === "" ? "" : `![${element.attributes.get("alt") ?? ""}](${source})`;
    }
    case "a":
      return link(element);
    case "code":
      return wrapped(rawText(element.children), "`");
    case "strong":
    case "b":
      return wrapped(inline(element.children), "**");
    case "em":
    case "i":
      return wrapped(inline(element.children), "*");
    case "del":
    case "s":
      return wrapped(inline(element.children), "~~");
    case "shreddit-spoiler":
      return `>!${inline(element.children).trim()}!<`;
    default:
      return inline(element.children);
  }
}

function inline(nodes: readonly HtmlNode[]): string {
  return nodes
    .map((node) => (typeof node === "string" ? node.replaceAll(/\s+/gu, " ") : inlineElement(node)))
    .join("")
    .replaceAll(/ *\n */gu, "\n");
}

function indented(text: string, prefix: string, first = prefix): string {
  return text
    .split("\n")
    .map((line, index) => `${index === 0 ? first : prefix}${line}`.trimEnd())
    .join("\n");
}

function elements(nodes: readonly HtmlNode[], ...tags: readonly string[]): Element[] {
  return nodes.filter((node) => typeof node !== "string").filter((node) => tags.includes(node.tag));
}

function list(element: Element): string {
  return elements(element.children, "li")
    .map((item, index) => {
      const marker = element.tag === "ol" ? `${index + 1}. ` : "- ";
      return indented(blocks(item.children, "\n"), " ".repeat(marker.length), marker);
    })
    .join("\n");
}

function table(element: Element): string {
  const sections = elements(element.children, "thead", "tbody");
  const rows = (sections.length === 0 ? [element] : sections)
    .flatMap((section) => elements(section.children, "tr"))
    .map((row) => elements(row.children, "th", "td").map((cell) => inline(cell.children).trim().replaceAll("\n", " ").replaceAll("|", String.raw`\|`)))
    .filter((cells) => cells.length > 0);
  return rows
    .flatMap((cells, index) => {
      const line = `| ${cells.join(" | ")} |`;
      return index === 0 ? [line, `|${" --- |".repeat(cells.length)}`] : [line];
    })
    .join("\n");
}

const blockRenderers = new Map<string, (element: Element) => string>([
  ["p", (element) => inline(element.children).trim()],
  ["ul", list],
  ["ol", list],
  ["table", table],
  ["hr", () => "---"],
  ["pre", (element) => `\`\`\`\n${rawText(element.children).replaceAll(/^\n+|\s+$/gu, "")}\n\`\`\``],
  ["blockquote", (element) => indented(blocks(element.children), "> ")],
  ["div", (element) => blocks(element.children)],
  ["figure", (element) => blocks(element.children)],
  ...[1, 2, 3, 4, 5, 6].map((level): [string, (element: Element) => string] => [
    `h${level}`,
    (element) => `${"#".repeat(level)} ${inline(element.children).trim()}`,
  ]),
]);

function blocks(nodes: readonly HtmlNode[], separator = "\n\n"): string {
  const out: string[] = [];
  let run: HtmlNode[] = [];
  const flush = (): void => {
    out.push(inline(run).trim());
    run = [];
  };
  for (const node of nodes) {
    const render = typeof node === "string" ? undefined : blockRenderers.get(node.tag);
    if (typeof node === "string" || render === undefined) {
      run.push(node);
      continue;
    }
    flush();
    out.push(render(node));
  }
  flush();
  return out.filter((block) => block !== "").join(separator);
}

export function markdownById(html: string, id: string): string | null {
  const at = html.indexOf(` id="${id}"`);
  if (at === -1) return null;
  return blocks(parseElementAt(html, html.lastIndexOf("<", at)));
}
