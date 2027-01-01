import { isRecord } from "./stream.ts";

export interface Citation {
  readonly quote: string;
  readonly url: string;
  readonly subreddit: string | null;
  readonly id: string | null;
}

export interface Thread {
  readonly id: string;
  readonly title: string | null;
  readonly subreddit: string | null;
  readonly url: string;
  readonly score: number | null;
  readonly comments: number | null;
}

export interface RenderedAnswer {
  readonly text: string;
  readonly citations: readonly Citation[];
}

const origin = "https://www.reddit.com";

function nodes(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function str(node: Record<string, unknown>, key: string): string | null {
  const value = node[key];
  return typeof value === "string" ? value : null;
}

function subredditFromUrl(url: string): string | null {
  const match = /^https:\/\/(?:www\.)?reddit\.com\/(r\/\w+)\//u.exec(url);
  return match?.[1] ?? null;
}

function prefixed(name: string | null): string | null {
  if (name === null || name === "") return null;
  return name.startsWith("r/") ? name : `r/${name}`;
}

const inlineKinds = new Set(["text", "raw", "link", "ra:source", "ra:inline_quote"]);

class Renderer {
  readonly citations: Citation[] = [];

  #link(link: Record<string, unknown>, source: Record<string, unknown> | null): string {
    const url = str(link, "u");
    const quote = (str(link, "t") ?? "").trim();
    if (url === null) return quote;
    const subreddit = prefixed(source === null ? null : str(source, "subreddit_name")) ?? subredditFromUrl(url);
    this.citations.push({ quote, url, subreddit, id: source === null ? null : str(source, "id") });
    const label = subreddit === null ? url : `${subreddit} ${url}`;
    return `${quote}${quote === "" ? "" : " "}[${label}]`;
  }

  #inlineNode(node: Record<string, unknown>): string {
    const kind = str(node, "e");
    if (kind === "ra:source") {
      const subreddit = prefixed(str(node, "subreddit_name"));
      return subreddit === null ? "" : ` [${subreddit}]`;
    }
    if (kind !== null && kind.startsWith("ra:") && kind !== "ra:inline_quote") return "";
    if (Array.isArray(node["c"]) && node["c"].length > 0) return this.inline(nodes(node["c"]));
    return str(node, "t") ?? "";
  }

  inline(children: readonly Record<string, unknown>[]): string {
    let out = "";
    for (let index = 0; index < children.length; index++) {
      const node = children[index];
      if (node === undefined) continue;
      if (str(node, "e") !== "link") {
        out += this.#inlineNode(node);
        continue;
      }
      const next = children[index + 1];
      const source = next !== undefined && str(next, "e") === "ra:source" ? next : null;
      if (source !== null) index++;
      out += this.#link(node, source);
    }
    return out;
  }

  #list(node: Record<string, unknown>): string {
    const items = nodes(node["c"]).filter((item) => str(item, "e") === "li");
    return items
      .map((item, index) => {
        const marker = node["o"] === true ? `${index + 1}. ` : "- ";
        const body = this.blocks(nodes(item["c"])).join("\n");
        return marker + body.replaceAll("\n", `\n${" ".repeat(marker.length)}`);
      })
      .join("\n");
  }

  #block(node: Record<string, unknown>): string[] {
    const kind = str(node, "e");
    const children = nodes(node["c"]);
    switch (kind) {
      case "par":
        return [tidy(this.inline(children))];
      case "h": {
        const level = typeof node["l"] === "number" ? Math.min(Math.max(Math.trunc(node["l"]), 1), 6) : 2;
        const text = tidy(this.inline(children));
        return text === "" ? [] : [`${"#".repeat(level)} ${text}`];
      }
      case "list":
        return [this.#list(node)];
      case "blockquote":
      case "ra:block_quote":
        return [this.blocks(children).join("\n\n").replaceAll(/^/gmu, "> ")];
      case null:
        return this.blocks(children);
      default:
        return kind.startsWith("ra:") ? [] : this.blocks(children);
    }
  }

  blocks(children: readonly Record<string, unknown>[]): string[] {
    const out: string[] = [];
    let run: Record<string, unknown>[] = [];
    const flush = (): void => {
      if (run.length > 0) out.push(tidy(this.inline(run)));
      run = [];
    };
    for (const node of children) {
      const kind = str(node, "e");
      if ((kind !== null && inlineKinds.has(kind)) || (!Array.isArray(node["c"]) && typeof node["t"] === "string")) {
        run.push(node);
        continue;
      }
      flush();
      out.push(...this.#block(node));
    }
    flush();
    return out.filter((block) => block.trim() !== "" && block.trim() !== ">");
  }
}

function tidy(text: string): string {
  return text.replaceAll(/[ \t]+/gu, " ").replaceAll(/ +([.,;:!?])/gu, "$1").trim();
}

export function renderDocument(document: unknown): RenderedAnswer {
  const renderer = new Renderer();
  const text = renderer.blocks(nodes(document)).join("\n\n");
  return { text, citations: renderer.citations };
}

export function decodeEntities(value: string): string {
  return value.replaceAll(/&(#x[0-9a-f]+|#\d+|quot|amp|apos|lt|gt);/giu, (_, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith("#x")) return String.fromCodePoint(Number.parseInt(lower.slice(2), 16));
    if (lower.startsWith("#")) return String.fromCodePoint(Number.parseInt(lower.slice(1), 10));
    return { quot: '"', amp: "&", apos: "'", lt: "<", gt: ">" }[lower] ?? `&${entity};`;
  });
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function parseThreadCards(html: string): Map<string, Thread> {
  const threads = new Map<string, Thread>();
  for (const match of html.matchAll(/data-faceplate-tracking-context="([^"]*)"/gu)) {
    let context: unknown;
    try {
      context = JSON.parse(decodeEntities(match[1] ?? ""));
    } catch {
      continue;
    }
    if (!isRecord(context) || !isRecord(context["post"])) continue;
    const post = context["post"];
    const id = str(post, "id");
    const permalink = str(post, "url");
    if (id === null || !id.startsWith("t3_") || threads.has(id)) continue;
    const subreddit = isRecord(context["subreddit"]) ? prefixed(str(context["subreddit"], "name")) : null;
    const url = permalink?.startsWith("/r/") ? origin + permalink : fallbackUrl(id);
    threads.set(id, {
      id,
      title: str(post, "title"),
      subreddit: subreddit ?? subredditFromUrl(url),
      url,
      score: count(post["score"]),
      comments: count(post["number_comments"]),
    });
  }
  return threads;
}

export function fallbackUrl(id: string): string {
  return `${origin}/comments/${id.replace(/^t3_/u, "")}/`;
}

export function idList(value: unknown, prefix: string): string[] {
  const ids: string[] = [];
  for (const entry of nodes(value)) {
    const id = str(entry, "ID") ?? str(entry, "id");
    if (id !== null && id.startsWith(prefix) && /^t\d_[a-z0-9]+$/u.test(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

export function followUps(value: unknown): string[] {
  return nodes(value)
    .map((entry) => str(entry, "query"))
    .filter((query): query is string => query !== null && query.trim() !== "");
}

export function threadsFor(ids: readonly string[], cards: ReadonlyMap<string, Thread>, citations: readonly Citation[]): Thread[] {
  return ids.map((id) => {
    const card = cards.get(id);
    if (card !== undefined) return card;
    const base = id.replace(/^t3_/u, "");
    const cited = citations.find((citation) => citation.url.includes(`/comments/${base}/`));
    return {
      id,
      title: null,
      subreddit: cited?.subreddit ?? null,
      url: fallbackUrl(id),
      score: null,
      comments: null,
    };
  });
}
