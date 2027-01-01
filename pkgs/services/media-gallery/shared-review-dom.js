export function node(tag, text = '', properties = {}) {
  const element = Object.assign(document.createElement(tag), properties);
  if (text) element.textContent = text;
  return element;
}

export function append(parent, ...children) {
  parent.append(...children);
  return parent;
}

export function mediaUrl(review, round, asset) {
  return `/review-media/${review.repo}/${review.change}/${round.id}/${asset.file}`;
}

export function announcement() {
  const message = node('p', '', { className: 'status-error' });
  message.setAttribute('role', 'status');
  return message;
}

const keySlot = 'gallery-review-key';

// The access link puts the reviewer key in the fragment; keep it on this device so the gallery's send page,
// opened in a new tab, can use it too.
export function rememberKey() {
  const params = new URLSearchParams(location.hash.slice(1));
  const offered = params.get('key');
  if (!offered) return;
  localStorage.setItem(keySlot, offered);
  sessionStorage.removeItem(keySlot);
  params.delete('key');
  const rest = params.toString();
  history.replaceState(null, '', `${location.pathname}${rest ? `#${rest}` : ''}`);
}

export function reviewerKey() {
  return localStorage.getItem(keySlot) ?? sessionStorage.getItem(keySlot) ?? '';
}

export function forgetKey() {
  localStorage.removeItem(keySlot);
  sessionStorage.removeItem(keySlot);
}

export function forgetControl(onForget) {
  if (!reviewerKey()) return null;
  const control = node('button', 'Forget this device', { type: 'button', className: 'link-button' });
  control.addEventListener('click', () => {
    forgetKey();
    control.remove();
    onForget();
  });
  return control;
}

export async function postJson(url, payload) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reviewerKey()}` },
    body: JSON.stringify(payload),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? 'The request failed.');
  return data;
}

export const noticeLabels = {
  unregistered: 'No agent to notify',
  waiting: 'Waiting for the agent to pick it up',
  sending: 'Sending to the agent',
  delivered: 'Delivered to the agent',
  undeliverable: 'Not delivered',
  unknown: 'Delivery unconfirmed',
};
