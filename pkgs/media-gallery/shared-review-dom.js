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
