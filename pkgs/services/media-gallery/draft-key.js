const n = value => Math.round(value * 10000) / 10000;
const canonical = shape => shape.type === 'circle' ? ['circle', n(shape.x), n(shape.y), n(shape.rx), n(shape.ry)]
  : shape.type === 'arrow' ? ['arrow', n(shape.x1), n(shape.y1), n(shape.x2), n(shape.y2)]
    : ['note', n(shape.x), n(shape.y), shape.text.trim()];

// Names one item's marks and comment exactly, so the HTTP gallery page can drop a draft once the hub has saved that
// same draft, without the hub sending anything back but this key. It only has to tell a person's own drafts apart.
export function draftKey({ id, rev, comment, shapes }) {
  const text = JSON.stringify([id, rev, comment.trim(), shapes.map(canonical)]);
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return `${id}:${(b >>> 0).toString(16).padStart(8, '0')}${(a >>> 0).toString(16).padStart(8, '0')}`;
}
