import { copyText, describe, LIMIT } from './annotate.js';
import { announcement, append, forgetControl, node, noticeLabels, postJson, rememberKey, reviewerKey } from './shared-review-dom.js';

const main = document.querySelector('#main');
const slug = decodeURIComponent(location.pathname.split('/').filter(Boolean)[1] ?? '');
const draftSlot = `gallery-feedback-draft:${slug}`;
const api = `/api/gallery-feedback/${encodeURIComponent(slug)}`;
const settled = new Set(['delivered', 'undeliverable', 'unknown', 'unregistered']);
const timestamp = value => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const button = (text, properties = {}) => node('button', text, { type: 'button', ...properties });

rememberKey();
const forget = forgetControl(() => void load());
if (forget) document.querySelector('.topbar nav')?.append(forget);

function decode(text) {
  const base64 = text.replaceAll('-', '+').replaceAll('_', '/');
  const bytes = Uint8Array.from(atob(base64), character => character.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

// A draft arrives in the fragment from the gallery page, which can't hold the reviewer key. It's only a proposal:
// nothing is sent until the reviewer presses Send here, and where it goes comes from the hub's link, not the draft.
function takeDraft() {
  const params = new URLSearchParams(location.hash.slice(1));
  const encoded = params.get('draft');
  if (encoded) {
    try {
      const value = decode(encoded);
      const items = Array.isArray(value.items) ? value.items.slice(0, 50).map(item => ({
        id: String(item.id ?? ''), rev: String(item.rev ?? ''), comment: typeof item.comment === 'string' ? item.comment.slice(0, 8000) : '',
        shapes: Array.isArray(item.shapes) ? item.shapes.slice(0, LIMIT) : [],
      })) : [];
      const link = typeof value.link === 'string' ? value.link : null;
      const scope = typeof value.scope === 'string' ? value.scope : null;
      sessionStorage.setItem(draftSlot, JSON.stringify({ items, message: '', link, scope, submission: crypto.randomUUID() }));
    } catch {
      sessionStorage.removeItem(draftSlot);
    }
    history.replaceState(null, '', location.pathname);
  }
  try {
    return JSON.parse(sessionStorage.getItem(draftSlot) ?? 'null');
  } catch {
    return null;
  }
}

function itemLabel(info, id) {
  const item = info.items.find(entry => entry.id === id);
  return item ? `#${id} ${item.name}${item.caption ? ` (${item.caption})` : ''}` : `#${id}`;
}

function feedbackText(info, items, message) {
  const lines = [`Feedback on “${info.title}”`];
  if (message) lines.push(`Message: ${message}`);
  for (const item of items) {
    const label = item.name ? `#${item.id} ${item.name}${item.caption ? ` (${item.caption})` : ''}` : itemLabel(info, item.id);
    lines.push(`${label}, revision ${item.rev}${item.comment ? `: ${item.comment}` : ''}`);
    item.shapes.forEach((shape, index) => lines.push(`  ${index + 1}. ${describe(shape)}`));
  }
  return lines.join('\n');
}

function itemBlock(info, item) {
  const current = info.items.find(entry => entry.id === item.id);
  const stale = current && current.rev !== item.rev;
  const box = append(node('div', '', { className: `draft-item${stale || !current ? ' stale' : ''}` }), node('strong', itemLabel(info, item.id)));
  if (!current) box.append(node('p', 'This item is no longer in the gallery.'));
  else if (stale) box.append(node('p', 'This item was re-rendered after you marked it. Go back to the gallery and check your marks.'));
  if (item.comment || item.shapes.length) {
    const imported = append(node('div', '', { className: 'imported' }), node('span', 'From the link', { className: 'badge imported-tag' }));
    if (item.comment) imported.append(node('p', item.comment, { className: 'copy' }));
    if (item.shapes.length) imported.append(append(node('ol', '', { className: 'marks-list' }), ...item.shapes.map(shape => node('li', describe(shape)))));
    box.append(imported);
  }
  return box;
}

function copyControl(text, label = 'Copy feedback') {
  const control = button(label);
  control.addEventListener('click', async () => {
    control.textContent = await copyText(text()) ? 'Copied' : 'Copy failed';
    setTimeout(() => { control.textContent = label; }, 1600);
  });
  return control;
}

function draftForm(info, draft) {
  const box = node('section', '', { className: 'round' });
  box.append(node('h2', 'Ready to send'));
  if (info.link && draft.link && draft.link !== info.link.id) {
    box.append(node('p', `The agent receiving this gallery’s feedback changed after you opened it. It now goes to the agent working on ${info.link.scope}.`, { className: 'notice-change' }));
  }
  if (draft.items.some(item => item.comment || item.shapes.length)) {
    box.append(node('p', 'Comments and marks tagged “From the link” came in the address that opened this page, not from this page. Check they’re what you wrote before sending.', { className: 'imported-note' }));
  }
  for (const item of draft.items) box.append(itemBlock(info, item));
  const message = node('textarea', '', { maxLength: 8000, value: draft.message ?? '' });
  message.addEventListener('input', () => sessionStorage.setItem(draftSlot, JSON.stringify({ ...draft, message: message.value })));
  const status = announcement();
  const send = button('Send to agent', { className: 'primary' });
  const discard = button('Discard draft');
  const blocked = !info.link ? 'This gallery isn’t linked to an agent the host authorized, so copy the feedback and paste it into chat.'
    : !info.link.listening ? 'The agent isn’t listening for feedback right now. Copy the feedback and paste it into chat, or try again later.'
    : !reviewerKey() ? 'Open your reviewer access link on this device to send. You can still copy the feedback.'
    : draft.items.some(item => info.items.find(entry => entry.id === item.id)?.rev !== item.rev) ? 'Some marks are on an older version. Recheck them in the gallery before sending.'
    : '';
  send.disabled = Boolean(blocked);
  let sending = false;
  send.addEventListener('click', async () => {
    if (sending) return;
    sending = true;
    send.disabled = true;
    status.textContent = `Sending to the agent working on ${info.link.scope}…`;
    try {
      const entry = await postJson(api, { message: message.value, items: draft.items, link: info.link.id, submission: draft.submission });
      sessionStorage.removeItem(draftSlot);
      history.replaceState(null, '', `#feedback-${entry.id}`);
      await load();
    } catch (error) {
      // Most refusals already say to copy the feedback; only add it where they don't.
      status.textContent = `Not sent: ${error.message} Your draft is kept${/\bcopy\b/iu.test(error.message) ? '.' : '; you can copy the feedback instead.'}`;
      send.disabled = false;
    } finally {
      sending = false;
    }
  });
  discard.addEventListener('click', () => {
    discarded = { ...draft, message: message.value };
    sessionStorage.removeItem(draftSlot);
    void load();
  });
  const fields = append(node('div', '', { className: 'fields' }), append(node('label', 'Your message for the agent, written here'), message));
  const actions = append(node('div', '', { className: 'actions' }), send,
    copyControl(() => feedbackText(info, draft.items, message.value)), discard);
  box.append(fields, actions);
  if (blocked) box.append(node('p', blocked, { className: 'muted' }));
  box.append(status);
  return box;
}

function entryBlock(info, entry) {
  const box = node('article', '', { className: 'entry', id: `feedback-${entry.id}` });
  const notice = entry.notice;
  const state = node('span', `${noticeLabels[notice.state] ?? notice.state}${notice.error ? ` (${notice.error})` : ''}`, { className: `badge notice ${notice.state}` });
  box.append(append(node('div', '', { className: 'split' }), node('strong', `Sent ${timestamp(entry.at)}${entry.to ? ` to the agent working on ${entry.to}` : ''}`), state));
  if (entry.message) box.append(node('p', entry.message, { className: 'copy' }));
  for (const item of entry.items) {
    const block = append(node('div', '', { className: 'draft-item' }), node('strong', `#${item.id} ${item.name}${item.caption ? ` (${item.caption})` : ''}`));
    if (item.comment) block.append(node('p', item.comment, { className: 'copy' }));
    if (item.shapes.length) block.append(append(node('ol', '', { className: 'marks-list' }), ...item.shapes.map(shape => node('li', describe(shape)))));
    box.append(block);
  }
  if (notice.state === 'undeliverable' || notice.state === 'unknown') {
    box.append(node('p', 'The agent may not have received this. Copy it and paste it into chat.', { className: 'muted' }));
  }
  box.append(append(node('div', '', { className: 'actions' }), copyControl(() => feedbackText(info, entry.items, entry.message))));
  return box;
}

let timer;
let discarded = null;

function undoBlock() {
  const box = node('section', '', { className: 'round' });
  const undo = button('Undo', { className: 'primary' });
  undo.addEventListener('click', () => {
    sessionStorage.setItem(draftSlot, JSON.stringify(discarded));
    discarded = null;
    void load();
  });
  const what = discarded.message.trim() ? 'Discarded the draft and your message.' : 'Discarded the draft.';
  box.append(node('p', `${what} Your marks are still in the gallery.`, { role: 'status' }), append(node('div', '', { className: 'actions' }), undo));
  return box;
}

async function load() {
  clearTimeout(timer);
  const response = await fetch(api, { cache: 'no-store' });
  const info = await response.json();
  if (!response.ok) throw new Error(info.error ?? 'Could not load the gallery.');
  document.title = `Feedback · ${info.title}`;
  const draft = takeDraft();
  const header = append(node('section', '', { className: 'hero' }), node('p', 'Gallery feedback', { className: 'eyebrow' }), node('h1', info.title));
  const destination = !info.link
    ? node('p', 'Not linked to an agent the host authorized. Copy the feedback and paste it into chat.', { className: 'destination unlinked' })
    : info.link.listening ? node('p', `Sends to the agent working on ${info.link.scope}.`, { className: 'destination' })
      : node('p', `The agent working on ${info.link.scope} isn’t listening right now. Copy the feedback and paste it into chat.`, { className: 'destination unlinked' });
  const parts = [header, destination];
  if (draft?.items?.length) {
    discarded = null;
    parts.push(draftForm(info, draft));
  } else if (discarded) parts.push(undoBlock());
  if (info.entries.length) {
    const history = append(node('section'), node('h2', 'Sent'), ...[...info.entries].reverse().map(entry => entryBlock(info, entry)));
    parts.push(history);
  } else if (!draft?.items?.length) {
    parts.push(node('p', 'Nothing sent yet. Mark up items in the gallery and choose Send to agent.', { className: 'muted' }));
  }
  main.replaceChildren(...parts);
  document.getElementById(location.hash.slice(1))?.scrollIntoView();
  if (info.entries.some(entry => !settled.has(entry.notice.state))) timer = setTimeout(() => void load().catch(() => {}), 4000);
}

load().catch(error => main.replaceChildren(node('p', error.message, { role: 'alert', className: 'status-error' })));
