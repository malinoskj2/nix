const SVG = 'http://www.w3.org/2000/svg';
const UNITS = 1000;
export const LIMIT = 40;

const clamp = value => Math.min(1, Math.max(0, value));
const round = value => Math.round(value * 10000) / 10000;
const percent = value => `${Math.round(value * 100)}%`;
const point = (x, y) => `(${percent(x)} across, ${percent(y)} down)`;

export function describe(shape) {
  if (shape.type === 'circle') return `circle around ${point(shape.x, shape.y)}, ${percent(shape.rx * 2)} wide`;
  if (shape.type === 'arrow') return `arrow from ${point(shape.x1, shape.y1)} to ${point(shape.x2, shape.y2)}`;
  return `note at ${point(shape.x, shape.y)}: ${shape.text}`;
}

const sides = [[-1, -1], [1, -1], [-1, 1], [1, 1], [-1, 0], [1, 0], [0, -1], [0, 1]];

// Where a mark's number sits, in the drawing's own units (width w, height h): a note's pin is its number and an
// arrow's sits on its tail. A circle's sits just outside its stroke, offset along the outline's outward normal by
// `clear` (the badge's radius plus the stroke's half-width and a gap), so even a tiny circle stays visible. It tries
// the upper-left first and moves to another side when the badge wouldn't fit inside the image.
export function badgeAt(shape, w = 1, h = 1, clear = 0) {
  if (shape.type === 'arrow') return { x: shape.x1 * w, y: shape.y1 * h };
  if (shape.type !== 'circle') return { x: shape.x * w, y: shape.y * h };
  const [cx, cy, a, b] = [shape.x * w, shape.y * h, Math.max(shape.rx * w, 1e-6), Math.max(shape.ry * h, 1e-6)];
  const at = ([sx, sy], outward) => {
    const t = Math.atan2(sy * a, sx * b);
    const [nx, ny] = [b * Math.cos(t), a * Math.sin(t)];
    const length = Math.hypot(nx, ny) * outward;
    return { x: cx + a * Math.cos(t) + clear * nx / length, y: cy + b * Math.sin(t) + clear * ny / length };
  };
  const inside = ({ x, y }, r) => x >= r && x <= w - r && y >= r && y <= h - r;
  const margin = clear * 0.7;
  for (const side of sides) {
    const spot = at(side, 1);
    if (inside(spot, margin)) return spot;
  }
  const inner = at(sides[0], -1);
  return { x: Math.min(w - margin, Math.max(margin, inner.x)), y: Math.min(h - margin, Math.max(margin, inner.y)) };
}

function el(tag, attributes = {}, parent) {
  const node = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  parent?.append(node);
  return node;
}

function arrowHead(x1, y1, x2, y2, size) {
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const spread = Math.PI / 7;
  const a = [x2 - size * Math.cos(angle - spread), y2 - size * Math.sin(angle - spread)];
  const b = [x2 - size * Math.cos(angle + spread), y2 - size * Math.sin(angle + spread)];
  return `${x2},${y2} ${a[0]},${a[1]} ${b[0]},${b[1]}`;
}

// Draws marks over an image. Marks are stored as fractions of the image, and the overlay follows the image's own
// box and transform, so they stay on the same spot through zoom, pan and resizes.
export class Annotator {
  #image;
  #svg;
  #shapes;
  #history = [];
  #tool = null;
  #draft = null;
  #unit = 1;
  #ratio = 1;
  #observer;
  #onChange;
  #onNote;

  constructor(image, { shapes = [], onChange = () => {}, onNote = () => {} } = {}) {
    this.#image = image;
    this.#shapes = shapes.slice(0, LIMIT);
    this.#onChange = onChange;
    this.#onNote = onNote;
    this.#svg = el('svg', { class: 'marks', 'aria-hidden': 'true', preserveAspectRatio: 'none' });
    image.after(this.#svg);
    this.#svg.addEventListener('pointerdown', event => this.#down(event));
    this.#svg.addEventListener('pointermove', event => this.#move(event));
    this.#svg.addEventListener('pointerup', event => this.#up(event));
    this.#svg.addEventListener('pointercancel', () => { this.#draft = null; this.render(); });
    this.#observer = new ResizeObserver(() => this.sync());
    this.#observer.observe(image);
    if (image.parentElement) this.#observer.observe(image.parentElement);
    image.addEventListener('load', () => this.sync());
    image.addEventListener('transitionend', () => this.sync());
    this.sync();
  }

  get element() { return this.#svg; }
  get shapes() { return this.#shapes.map(shape => ({ ...shape })); }
  get tool() { return this.#tool; }
  get canUndo() { return this.#history.length > 0; }

  setShapes(shapes) {
    this.#shapes = shapes.slice(0, LIMIT);
    this.#history = [];
    this.render();
  }

  setTool(tool) {
    this.#tool = tool;
    this.#draft = null;
    this.#svg.classList.toggle('drawing', tool !== null);
    this.render();
  }

  add(shape) {
    if (this.#shapes.length >= LIMIT) return false;
    this.#commit([...this.#shapes, shape]);
    return true;
  }

  undo() {
    const previous = this.#history.pop();
    if (previous === undefined) return;
    this.#shapes = previous;
    this.render();
    this.#onChange(this.shapes);
  }

  clear() {
    if (this.#shapes.length) this.#commit([]);
  }

  destroy() {
    this.#observer.disconnect();
    this.#svg.remove();
  }

  #commit(shapes) {
    this.#history.push(this.#shapes);
    this.#shapes = shapes;
    this.render();
    this.#onChange(this.shapes);
  }

  sync() {
    const image = this.#image;
    const width = image.naturalWidth || image.videoWidth || image.offsetWidth;
    const height = image.naturalHeight || image.videoHeight || image.offsetHeight;
    if (!width || !height || !image.offsetWidth) return;
    this.#ratio = height / width;
    const style = this.#svg.style;
    const parent = image.offsetParent;
    // While a zoom animates, follow the image's own transform; once it settles, size the layer to the
    // drawn image so the marks are rasterized at screen resolution rather than scaled up.
    if (image.getAnimations().length || !parent) {
      Object.assign(style, { left: `${image.offsetLeft}px`, top: `${image.offsetTop}px`, width: `${image.offsetWidth}px`,
        height: `${image.offsetHeight}px`, transform: image.style.transform, transition: image.style.transition });
    } else {
      const box = image.getBoundingClientRect();
      const frame = parent.getBoundingClientRect();
      Object.assign(style, { left: `${box.left - frame.left - parent.clientLeft + parent.scrollLeft}px`,
        top: `${box.top - frame.top - parent.clientTop + parent.scrollTop}px`, width: `${box.width}px`, height: `${box.height}px`,
        transform: 'none', transition: 'none' });
    }
    this.#svg.setAttribute('viewBox', `0 0 ${UNITS} ${UNITS * this.#ratio}`);
    const scale = image.getBoundingClientRect().width / image.offsetWidth || 1;
    this.#unit = UNITS / (image.offsetWidth * scale);
    this.render();
  }

  render() {
    const svg = this.#svg;
    const unit = this.#unit;
    const h = UNITS * this.#ratio;
    svg.replaceChildren();
    const shapes = this.#draft ? [...this.#shapes, this.#draft] : this.#shapes;
    for (const [index, shape] of shapes.entries()) {
      const group = el('g', { class: shape === this.#draft ? 'mark draft' : 'mark' }, svg);
      const strokes = (tag, attributes) => {
        el(tag, { ...attributes, class: 'halo', 'stroke-width': 6 * unit }, group);
        el(tag, { ...attributes, class: 'ink', 'stroke-width': 3 * unit }, group);
      };
      if (shape.type === 'circle') {
        strokes('ellipse', { cx: shape.x * UNITS, cy: shape.y * h, rx: shape.rx * UNITS, ry: shape.ry * h });
      } else if (shape.type === 'arrow') {
        const [x1, y1, x2, y2] = [shape.x1 * UNITS, shape.y1 * h, shape.x2 * UNITS, shape.y2 * h];
        strokes('line', { x1, y1, x2, y2 });
        strokes('polygon', { points: arrowHead(x1, y1, x2, y2, 16 * unit), class: 'head' });
      }
      const { x: bx, y: by } = badgeAt(shape, UNITS, h, 19 * unit);
      el('circle', { cx: bx, cy: by, r: 12 * unit, class: 'pin', 'stroke-width': 2 * unit }, group);
      el('text', { x: bx, y: by, 'font-size': 13 * unit, class: 'pin-number', dy: '.35em' }, group).textContent = String(index + 1);
      if (shape.type === 'note') {
        const [x, y] = [bx, by];
        const label = shape.text.length > 48 ? `${shape.text.slice(0, 47)}…` : shape.text;
        const flip = shape.x > 0.6;
        const text = el('text', { x: x + (flip ? -18 : 18) * unit, y, dy: '.35em', 'font-size': 14 * unit, class: 'mark-label',
          'text-anchor': flip ? 'end' : 'start', 'stroke-width': 4 * unit }, group);
        text.textContent = label;
      }
    }
  }

  #point(event) {
    const box = this.#svg.getBoundingClientRect();
    return { x: clamp((event.clientX - box.left) / box.width), y: clamp((event.clientY - box.top) / box.height), px: event.clientX, py: event.clientY };
  }

  #down(event) {
    if (this.#tool === null || !event.isPrimary) return;
    event.preventDefault();
    event.stopPropagation();
    this.#svg.setPointerCapture(event.pointerId);
    this.#start = this.#point(event);
    this.#draft = null;
  }

  #start = null;

  #move(event) {
    if (this.#start === null || this.#tool === null) return;
    event.preventDefault();
    event.stopPropagation();
    const end = this.#point(event);
    if (Math.hypot(end.px - this.#start.px, end.py - this.#start.py) < 6) return;
    this.#draft = this.#shape(this.#start, end);
    this.render();
  }

  #up(event) {
    if (this.#start === null || this.#tool === null) return;
    event.preventDefault();
    event.stopPropagation();
    const start = this.#start;
    const end = this.#point(event);
    this.#start = null;
    this.#draft = null;
    const moved = Math.hypot(end.px - start.px, end.py - start.py) >= 6;
    if (this.#tool === 'note') {
      this.render();
      if (this.#shapes.length < LIMIT) this.#onNote({ x: round(end.x), y: round(end.y) });
      return;
    }
    if (this.#tool === 'arrow' && !moved) {
      this.render();
      return;
    }
    this.add(this.#shape(start, end, moved));
  }

  #shape(start, end, moved = true) {
    if (this.#tool === 'arrow') {
      return { type: 'arrow', x1: round(start.x), y1: round(start.y), x2: round(end.x), y2: round(end.y) };
    }
    if (!moved) {
      return { type: 'circle', x: round(start.x), y: round(start.y), rx: 0.06, ry: round(Math.min(1, 0.06 / this.#ratio)) };
    }
    return {
      type: 'circle', x: round((start.x + end.x) / 2), y: round((start.y + end.y) / 2),
      rx: round(Math.max(0.002, Math.abs(end.x - start.x) / 2)), ry: round(Math.max(0.002, Math.abs(end.y - start.y) / 2)),
    };
  }
}

// Burns the marks into a copy of the image for export. The original file is never changed.
export async function composite(image, shapes) {
  const width = image.naturalWidth;
  const height = image.naturalHeight;
  const scale = Math.min(1, 4096 / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  const [w, h] = [canvas.width, canvas.height];
  const line = Math.max(2, Math.round(Math.max(w, h) / 320));
  const stroke = draw => {
    context.lineWidth = line * 2;
    context.strokeStyle = 'rgba(20,18,14,.85)';
    draw();
    context.stroke();
    context.lineWidth = line;
    context.strokeStyle = '#ff6a1a';
    draw();
    context.stroke();
  };
  context.lineJoin = context.lineCap = 'round';
  const radius = line * 5;
  for (const [index, shape] of shapes.entries()) {
    if (shape.type === 'circle') {
      stroke(() => { context.beginPath(); context.ellipse(shape.x * w, shape.y * h, shape.rx * w, shape.ry * h, 0, 0, Math.PI * 2); });
    } else if (shape.type === 'arrow') {
      const [x1, y1, x2, y2] = [shape.x1 * w, shape.y1 * h, shape.x2 * w, shape.y2 * h];
      const head = arrowHead(x1, y1, x2, y2, line * 6).split(' ').map(pair => pair.split(',').map(Number));
      stroke(() => {
        context.beginPath();
        context.moveTo(x1, y1);
        context.lineTo(x2, y2);
        context.moveTo(head[1][0], head[1][1]);
        context.lineTo(head[0][0], head[0][1]);
        context.lineTo(head[2][0], head[2][1]);
      });
    }
    const badge = badgeAt(shape, w, h, radius + line * 2.5);
    context.beginPath();
    context.arc(badge.x, badge.y, radius, 0, Math.PI * 2);
    context.fillStyle = '#ff6a1a';
    context.fill();
    context.lineWidth = Math.max(1, line / 2);
    context.strokeStyle = 'rgba(20,18,14,.85)';
    context.stroke();
    context.font = `600 ${radius * 1.1}px system-ui, sans-serif`;
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillStyle = '#14120e';
    context.fillText(String(index + 1), badge.x, badge.y);
    if (shape.type === 'note') {
      context.font = `500 ${radius * 1.2}px system-ui, sans-serif`;
      const flip = shape.x > 0.6;
      context.textAlign = flip ? 'right' : 'left';
      context.lineWidth = line * 2;
      context.strokeStyle = 'rgba(20,18,14,.85)';
      const at = shape.x * w + (flip ? -1 : 1) * radius * 1.5;
      context.strokeText(shape.text, at, shape.y * h);
      context.fillStyle = '#fff';
      context.fillText(shape.text, at, shape.y * h);
    }
  }
  return new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    return copied;
  }
}

export const markStyles = `
svg.marks { position: absolute; overflow: visible; pointer-events: none; transform-origin: center center; touch-action: none; }
svg.marks.drawing { pointer-events: auto; cursor: crosshair; }
svg.marks .halo { fill: none; stroke: rgba(20,18,14,.8); vector-effect: none; stroke-linecap: round; stroke-linejoin: round; }
svg.marks .ink { fill: none; stroke: #ff6a1a; stroke-linecap: round; stroke-linejoin: round; }
svg.marks .head.halo { fill: rgba(20,18,14,.8); }
svg.marks .head.ink { fill: #ff6a1a; }
svg.marks .draft .ink { stroke-dasharray: 2 1.5; }
svg.marks .pin { fill: #ff6a1a; stroke: rgba(20,18,14,.85); }
svg.marks .pin-number { fill: #14120e; font-family: system-ui, sans-serif; font-weight: 600; text-anchor: middle; }
svg.marks .mark-label { fill: #fff; stroke: rgba(20,18,14,.85); paint-order: stroke; font-family: system-ui, sans-serif; font-weight: 500; }
`;
