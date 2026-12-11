// Reads Discord's message list. Discord's class names are hashed and change between releases,
// so everything here keys on element ids and ARIA roles that Discord derives from message IDs:
//   li#chat-messages-<channel>-<message>       one row per message
//   #message-username-<message>                only on the first message of a group
//   #message-content-<message>                 the message's own text
//   #message-accessories-<message>             attachments and embeds
//   #message-reply-context-<message>           the quoted message a reply points at
// Author IDs come from the avatar URL, then from React's props as a fallback.

export const OWN_CLASS_PREFIX = "dss-";

const MESSAGE_ROW = /^chat-messages-(\d+)-(\d+)$/;
const AVATAR_URL =
  /\/(?:avatars\/(\d{15,22})\/|guilds\/\d+\/users\/(\d{15,22})\/avatars\/|users\/(\d{15,22})\/avatars\/)/;
const SNOWFLAKE = /^\d{15,22}$/;
const MAX_GROUP_WALK = 200;
const MAX_FIBER_DEPTH = 30;

export function isOwn(el: Element): boolean {
  return (el.getAttribute("class") ?? "").split(/\s+/).some((c) => c.startsWith(OWN_CLASS_PREFIX));
}

export interface MessageParts {
  id: string;
  row: HTMLElement;
  article: HTMLElement | null;
  content: HTMLElement | null;
  accessories: HTMLElement | null;
  replyContext: HTMLElement | null;
  groupStart: boolean;
}

function byId(root: ParentNode, id: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[id="${id}"]`);
}

export function messageRows(root: ParentNode): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('li[id^="chat-messages-"]')].filter((li) =>
    MESSAGE_ROW.test(li.id),
  );
}

export function messageIdOf(row: Element): string | null {
  return MESSAGE_ROW.exec(row.id)?.[2] ?? null;
}

export function messageParts(row: HTMLElement): MessageParts | null {
  const id = messageIdOf(row);
  if (id === null) return null;
  return {
    id,
    row,
    article: row.querySelector<HTMLElement>('[role="article"]'),
    content: byId(row, `message-content-${id}`),
    accessories: byId(row, `message-accessories-${id}`),
    replyContext: byId(row, `message-reply-context-${id}`),
    groupStart: byId(row, `message-username-${id}`) !== null,
  };
}

export function avatarAuthorId(container: Element, exclude: readonly (Element | null)[]): string | null {
  for (const img of container.querySelectorAll("img")) {
    if (exclude.some((el) => el !== null && el.contains(img))) continue;
    const match = AVATAR_URL.exec(img.getAttribute("src") ?? "");
    const id = match?.[1] ?? match?.[2] ?? match?.[3];
    if (id !== undefined) return id;
  }
  return null;
}

// React keeps the message object, author included, in the props of the components that
// render each row; follow-up messages and default avatars have no other source for it.
// Firefox content scripts see page objects through Xray wrappers, so read them through
// wrappedJSObject.
export function reactAuthorId(element: Element, messageId: string): string | null {
  try {
    const page = ((element as unknown as { wrappedJSObject?: object }).wrappedJSObject ??
      element) as Record<string, unknown>;
    const key = Object.keys(page).find((k) => k.startsWith("__reactFiber$"));
    if (key === undefined) return null;
    let fiber = page[key] as { memoizedProps?: unknown; return?: unknown } | null | undefined;
    for (let depth = 0; fiber && depth < MAX_FIBER_DEPTH; depth++) {
      const message = (fiber.memoizedProps as { message?: { id?: unknown; author?: { id?: unknown } } } | null)
        ?.message;
      if (message && message.id === messageId) {
        const authorId = message.author?.id;
        return typeof authorId === "string" && SNOWFLAKE.test(authorId) ? authorId : null;
      }
      fiber = fiber.return as typeof fiber;
    }
  } catch {
    return null;
  }
  return null;
}

function ownAuthorId(parts: MessageParts): string | null {
  if (parts.article === null) return null;
  if (parts.groupStart) {
    const fromAvatar = avatarAuthorId(parts.article, [
      parts.replyContext,
      parts.content,
      parts.accessories,
    ]);
    if (fromAvatar !== null) return fromAvatar;
  }
  return reactAuthorId(parts.article, parts.id);
}

export interface AuthorName {
  name: string;
  color: string;
}

// The display name in a group start's header, with its role colour if it has one.
export function authorName(parts: MessageParts): AuthorName | null {
  const header = byId(parts.row, `message-username-${parts.id}`);
  if (header === null) return null;
  const named = header.querySelector<HTMLElement>("[data-text]") ?? header;
  const name = (named.getAttribute("data-text") ?? named.textContent ?? "").trim();
  return name === "" ? null : { name, color: named.style.color };
}

// The author of a follow-up message is the author of the nearest group start above it. Discord
// renders the list contiguously, so if that row isn't rendered the walk reaches the top of the
// list and gives up rather than borrowing an older group's author.
export function resolveAuthorId(parts: MessageParts): string | null {
  const own = ownAuthorId(parts);
  if (own !== null || parts.groupStart) return own;
  let row = parts.row.previousElementSibling;
  for (let steps = 0; row !== null && steps < MAX_GROUP_WALK; steps++) {
    if (messageIdOf(row) !== null) {
      const previous = messageParts(row as HTMLElement);
      if (previous?.groupStart) return ownAuthorId(previous);
    }
    row = row.previousElementSibling;
  }
  return null;
}

// The message's own words: text nodes plus emoji alt text, without timestamps such as
// "(edited)" or anything this extension added.
export function messageText(content: Element | null): string | null {
  if (content === null) return null;
  let text = "";
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      text += node.nodeValue ?? "";
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    if (el.tagName === "TIME" || isOwn(el)) return;
    if (el.tagName === "IMG") {
      const alt = el.getAttribute("alt");
      if (alt) text += ` ${alt} `;
      return;
    }
    if (el.tagName === "BR") text += "\n";
    for (const child of el.childNodes) walk(child);
  };
  walk(content);
  const trimmed = text.replace(/\s+/g, " ").trim();
  return trimmed === "" ? null : trimmed;
}

export interface ReplyParts {
  messageId: string | null;
  authorId: string | null;
  preview: HTMLElement | null;
}

export function replyParts(replyContext: HTMLElement): ReplyParts {
  const preview = replyContext.querySelector<HTMLElement>('[id^="message-content-"]');
  const messageId = preview?.id.replace(/^message-content-/, "") ?? null;
  return {
    messageId: messageId !== null && SNOWFLAKE.test(messageId) ? messageId : null,
    authorId: avatarAuthorId(replyContext, [preview]),
    preview,
  };
}
