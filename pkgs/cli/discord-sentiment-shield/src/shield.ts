import { decide, type Verdict } from "./decide.ts";
import {
  authorName,
  isOwn,
  messageParts,
  messageRows,
  messageText,
  replyParts,
  resolveAuthorId,
  type AuthorName,
  type MessageParts,
} from "./discord-dom.ts";
import type { Settings } from "./settings.ts";

export const STATE_ATTR = "data-dss-state";
export const BLUR_ATTR = "data-dss-blur";
export const REPLY_ATTR = "data-dss-reply";
export const NOTICE_CLASS = "dss-notice";
export const AUTHOR_CLASS = "dss-author";

const CACHE_LIMIT = 5000;

type Scorer = (text: string) => number;

export class Shield {
  private settings: Settings;
  private readonly doc: Document;
  private readonly scorer: Scorer;
  private readonly scores = new Map<string, number>();
  private readonly verdicts = new Map<string, Verdict>();
  private readonly revealed = new Set<string>();
  private observer: MutationObserver | null = null;

  constructor(doc: Document, scorer: Scorer, settings: Settings) {
    this.doc = doc;
    this.scorer = scorer;
    this.settings = settings;
  }

  start(): void {
    const view = this.doc.defaultView;
    if (view === null || this.observer !== null) return;
    this.observer = new view.MutationObserver((records) => this.onMutations(records));
    this.observer.observe(this.doc.body, { childList: true, subtree: true, characterData: true });
    // Capturing on the document runs before Discord's React root sees the event.
    this.doc.addEventListener("click", this.onClick, true);
    this.doc.addEventListener("keydown", this.onKeyDown, true);
    this.processAll();
  }

  stop(): void {
    this.observer?.disconnect();
    this.observer = null;
    this.doc.removeEventListener("click", this.onClick, true);
    this.doc.removeEventListener("keydown", this.onKeyDown, true);
  }

  setSettings(settings: Settings): void {
    this.settings = settings;
    this.processAll();
  }

  processAll(): void {
    this.processRows(messageRows(this.doc));
  }

  score(text: string): number {
    let score = this.scores.get(text);
    if (score === undefined) {
      if (this.scores.size >= CACHE_LIMIT) this.scores.clear();
      score = this.scorer(text);
      this.scores.set(text, score);
    }
    return score;
  }

  reveal(messageId: string): void {
    this.revealed.add(messageId);
    this.processAll();
  }

  private onMutations(records: MutationRecord[]): void {
    const lists = new Set<Element>();
    for (const record of records) {
      if (isOwnMutation(record)) continue;
      const target = record.target.nodeType === 1 ? (record.target as Element) : record.target.parentElement;
      const row = target?.closest('li[id^="chat-messages-"]');
      if (row?.parentElement) {
        lists.add(row.parentElement);
        continue;
      }
      for (const node of record.addedNodes) {
        if (node.nodeType !== 1) continue;
        const el = node as Element;
        if (el.matches('li[id^="chat-messages-"]') && el.parentElement) lists.add(el.parentElement);
        else if (el.querySelector('li[id^="chat-messages-"]')) lists.add(el);
      }
    }
    for (const list of lists) this.processRows(messageRows(list));
  }

  // Message rows are processed in document order so a follow-up message sees the verdict of
  // the replies and group start above it. When a notice replaces a group start, its header goes
  // with it, so the group's first shown follow-up gets the author's name instead.
  private processRows(rows: readonly HTMLElement[]): void {
    let headless: AuthorName | null = null;
    for (const row of rows) {
      const parts = messageParts(row);
      if (parts === null) continue;
      const verdict = this.verdictFor(parts);
      if (this.verdicts.size >= CACHE_LIMIT) this.verdicts.clear();
      this.verdicts.set(parts.id, verdict);
      this.apply(parts, verdict);
      this.applyReply(parts);
      if (parts.groupStart) headless = null;
      const blocked = verdict.action === "block";
      this.applyAuthor(parts, blocked ? null : headless);
      if (parts.groupStart && blocked) headless = authorName(parts);
      else if (!blocked) headless = null;
    }
  }

  private applyAuthor(parts: MessageParts, author: AuthorName | null): void {
    const existing = parts.row.querySelector<HTMLElement>(`.${AUTHOR_CLASS}`);
    const anchor = parts.content ?? parts.accessories;
    if (author === null || anchor === null) {
      existing?.remove();
      return;
    }
    if (existing?.textContent === author.name && existing.nextElementSibling === anchor) {
      if (existing.style.color !== author.color) existing.style.color = author.color;
      return;
    }
    existing?.remove();
    const label = this.doc.createElement("div");
    label.className = AUTHOR_CLASS;
    label.textContent = author.name;
    label.style.color = author.color;
    anchor.before(label);
  }

  private verdictFor(parts: MessageParts): Verdict {
    const authorId = resolveAuthorId(parts);
    const text = messageText(parts.content);
    const verdict = decide(this.settings, authorId, text === null ? null : this.score(text));
    if (verdict.action === "shield" && this.revealed.has(parts.id)) return { action: "none" };
    return verdict;
  }

  private apply(parts: MessageParts, verdict: Verdict): void {
    const { row } = parts;
    const state = verdict.action === "block" ? "blocked" : verdict.action === "shield" ? "shielded" : null;
    setAttr(row, STATE_ATTR, state ?? (this.revealed.has(parts.id) ? "revealed" : null));

    const blurred = verdict.action === "shield";
    // The blurred block is the reveal control, as a Discord spoiler is: the text, or the media
    // when there is no text. Any other blurred part stays hidden from assistive technology.
    const control = blurred ? (parts.content ?? parts.accessories) : null;
    for (const el of [parts.content, parts.accessories]) {
      if (el === null) continue;
      const isControl = el === control;
      setAttr(el, BLUR_ATTR, blurred ? "" : null);
      setAttr(el, "aria-hidden", (blurred && !isControl) || verdict.action === "block" ? "true" : null);
      setAttr(el, "role", isControl ? "button" : null);
      setAttr(el, "tabindex", isControl ? "0" : null);
      setAttr(el, "aria-label", isControl ? revealLabel(verdict) : null);
      setAttr(el, "title", isControl ? revealTitle(verdict) : null);
    }
    setAttr(parts.article, "aria-hidden", verdict.action === "block" ? "true" : null);

    this.ensureChild(row, NOTICE_CLASS, verdict.action === "block", () => {
      const notice = this.doc.createElement("div");
      notice.className = NOTICE_CLASS;
      notice.setAttribute("role", "note");
      notice.textContent = "A message was blocked";
      return notice;
    });
  }

  private applyReply(parts: MessageParts): void {
    if (parts.replyContext === null) return;
    const reply = replyParts(parts.replyContext);
    let verdict = reply.messageId === null ? undefined : this.verdicts.get(reply.messageId);
    if (verdict === undefined) {
      const text = messageText(reply.preview);
      verdict = decide(this.settings, reply.authorId, text === null ? null : this.score(text));
    }
    if (verdict.action === "shield" && reply.messageId !== null && this.revealed.has(reply.messageId)) {
      verdict = { action: "none" };
    }
    const mode = verdict.action === "none" ? null : verdict.action;
    setAttr(parts.replyContext, REPLY_ATTR, mode);
    if (reply.preview !== null) setAttr(reply.preview, "aria-hidden", mode === null ? null : "true");
  }

  private ensureChild(row: HTMLElement, className: string, wanted: boolean, create: () => HTMLElement): void {
    const existing = [...row.children].find((child) => child.classList.contains(className));
    if (!wanted) existing?.remove();
    else if (existing === undefined) row.append(create());
  }

  // Only the click that reveals is taken from Discord, so it can't also open the image viewer,
  // follow a link or jump to a reply. Once revealed, the content behaves as Discord's own.
  private readonly onClick = (event: MouseEvent): void => {
    const row = this.shieldedRowOf(event.target);
    if (row === null) return;
    event.preventDefault();
    event.stopPropagation();
    this.revealRow(row);
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Enter" && event.key !== " ") return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const row = this.shieldedRowOf(event.target);
    if (row === null) return;
    event.preventDefault();
    event.stopPropagation();
    this.revealRow(row);
    // The control stops being focusable once revealed; keep focus on the message.
    const focusable = row.querySelector<HTMLElement>('[role="article"][tabindex]') ?? row;
    focusable.focus({ preventScroll: true });
  };

  private shieldedRowOf(target: EventTarget | null): HTMLElement | null {
    const el = target as Element | null;
    if (typeof el?.closest !== "function") return null;
    const row = el.closest<HTMLElement>(`li[${STATE_ATTR}="shielded"]`);
    if (row === null || el.closest(`[${BLUR_ATTR}]`) === null) return null;
    return row;
  }

  private revealRow(row: HTMLElement): void {
    const id = messageParts(row)?.id;
    if (id !== undefined) this.reveal(id);
  }
}

function revealLabel(verdict: Verdict): string {
  return verdict.action === "shield" && verdict.list === "block"
    ? "Hidden message from a blocked user. Press Enter or click to show it."
    : "Message hidden for its tone. Press Enter or click to show it.";
}

function revealTitle(verdict: Verdict): string {
  return verdict.action === "shield" && verdict.list === "block"
    ? "This message is from a blocked user. Click to show it."
    : "This message was shielded for its tone. Click to show it.";
}

function setAttr(el: Element | null, name: string, value: string | null): void {
  if (el === null) return;
  if (value === null) {
    if (el.hasAttribute(name)) el.removeAttribute(name);
  } else if (el.getAttribute(name) !== value) {
    el.setAttribute(name, value);
  }
}

function isOwnMutation(record: MutationRecord): boolean {
  if (record.type !== "childList") return false;
  const nodes = [...record.addedNodes, ...record.removedNodes];
  return nodes.length > 0 && nodes.every((node) => node.nodeType === 1 && isOwn(node as Element));
}
