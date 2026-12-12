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

// Preferred sides for a circle's number, upper-left first, then the other corners, edges and the angles between.
const sides = [[-1, -1], [1, -1], [-1, 1], [1, 1], [-1, 0], [1, 0], [0, -1], [0, 1],
  [-2, -1], [-1, -2], [1, -2], [2, -1], [-2, 1], [-1, 2], [1, 2], [2, 1]];

function ringDistance(shape, w, h, x, y) {
  const [cx, cy, a, b] = [shape.x * w, shape.y * h, Math.max(shape.rx * w, 1e-6), Math.max(shape.ry * h, 1e-6)];
  const at = t => Math.hypot(cx + a * Math.cos(t) - x, cy + b * Math.sin(t) - y);
  let [best, step] = [0, Math.PI / 32];
  for (let t = 0; t < Math.PI * 2; t += step) if (at(t) < at(best)) best = t;
  for (let round = 0; round < 3; round++) {
    const span = step;
    step /= 8;
    for (let t = best - span; t <= best + span; t += step) if (at(t) < at(best)) best = t;
  }
  return at(best);
}

function segmentDistance(x1, y1, x2, y2, x, y) {
  const [dx, dy] = [x2 - x1, y2 - y1];
  const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(x1 + dx * t - x, y1 + dy * t - y);
}

// A point offset from a circle's outline along its outward normal (inward when `offset` is negative). The nearest
// point of the outline is then the foot of that normal, so the offset is exactly the distance to the stroke.
function normalSpot(shape, w, h, [sx, sy], offset) {
  const [cx, cy, a, b] = [shape.x * w, shape.y * h, Math.max(shape.rx * w, 1e-6), Math.max(shape.ry * h, 1e-6)];
  const t = Math.atan2(sy * a, sx * b);
  const [nx, ny] = [b * Math.cos(t), a * Math.sin(t)];
  const length = Math.hypot(nx, ny);
  return { x: cx + a * Math.cos(t) + offset * nx / length, y: cy + b * Math.sin(t) + offset * ny / length };
}

// Where each mark's number sits, in the drawing's own units (width w, height h). `radius` is the badge's outer radius
// and `clear` how far its centre must stay from a stroke's centre line (radius, the stroke's halo and a gap).
// A note's pin is its number. An arrow's sits on its tail, or just behind it when that spot would cover another mark.
// A circle's sits just outside its own stroke, trying the upper-left first. Every badge stays whole inside the image
// and avoids the other marks' strokes and the numbers already placed; when nothing fits, the spot that comes closest
// wins, so a mark mostly off the image still gets a number near its visible part. `fixed` holds numbers already
// placed for the leading shapes, which stay put while the rest avoid them.
export function badges(shapes, w = 1, h = 1, { radius = 0, clear = radius } = {}, fixed = []) {
  const gap = Math.max(0, clear - radius) / 3;
  const ring = clear - gap;
  const inset = point => ({ x: Math.min(w - radius, Math.max(radius, point.x)), y: Math.min(h - radius, Math.max(radius, point.y)) });
  const placed = shapes.map((_, index) => fixed[index] ?? null);
  const slack = (index, point) => {
    let worst = Infinity;
    for (const [other, shape] of shapes.entries()) {
      if (other === index) continue;
      if (shape.type === 'circle') {
        const [a, b, centre] = [shape.rx * w, shape.ry * h, Math.hypot(shape.x * w - point.x, shape.y * h - point.y)];
        const bound = Math.max(centre - Math.max(a, b), Math.min(a, b) - centre);
        if (bound - ring < worst) worst = Math.min(worst, ringDistance(shape, w, h, point.x, point.y) - ring);
      } else if (shape.type === 'arrow') worst = Math.min(worst, segmentDistance(shape.x1 * w, shape.y1 * h, shape.x2 * w, shape.y2 * h, point.x, point.y) - ring);
      const badge = placed[other];
      if (badge) worst = Math.min(worst, Math.hypot(badge.x - point.x, badge.y - point.y) - 2 * radius - gap);
    }
    const own = shapes[index];
    if (own.type === 'circle') worst = Math.min(worst, ringDistance(own, w, h, point.x, point.y) - ring);
    return worst;
  };
  const choose = (index, candidates) => {
    let best = null;
    for (const candidate of candidates) {
      const point = inset(candidate);
      const score = slack(index, point);
      if (score >= -1e-6) return point;
      if (!best || score > best.score) best = { point, score };
    }
    return best.point;
  };
  for (const [index, shape] of shapes.entries()) {
    if (shape.type === 'note' && !placed[index]) placed[index] = inset({ x: shape.x * w, y: shape.y * h });
  }
  for (const [index, shape] of shapes.entries()) {
    if (placed[index]) continue;
    if (shape.type === 'arrow') {
      const [x1, y1, x2, y2] = [shape.x1 * w, shape.y1 * h, shape.x2 * w, shape.y2 * h];
      const length = Math.hypot(x2 - x1, y2 - y1) || 1;
      const [ux, uy] = [(x1 - x2) / length, (y1 - y2) / length];
      const step = 2 * radius + gap;
      const candidates = [{ x: x1, y: y1 }];
      for (const distance of [step, step * 1.6, step * 2.4]) {
        for (const turn of [0, Math.PI / 4, -Math.PI / 4, Math.PI / 2, -Math.PI / 2]) {
          const [c, s] = [Math.cos(turn), Math.sin(turn)];
          candidates.push({ x: x1 + distance * (ux * c - uy * s), y: y1 + distance * (ux * s + uy * c) });
        }
      }
      placed[index] = choose(index, candidates);
    } else if (shape.type === 'circle') {
      const candidates = [];
      for (const scale of [1, 1.6, 2.4]) for (const side of sides) candidates.push(normalSpot(shape, w, h, side, clear * scale));
      for (const side of sides) candidates.push(normalSpot(shape, w, h, side, -clear));
      placed[index] = choose(index, candidates);
    }
  }
  return placed;
}

// A note's label reads to the right of its pin unless it would run off the image and the left has more room.
function labelFlips(x, offset, width, w) {
  const right = w - x - offset;
  return width > right && x - offset > right;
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
  #layout = null;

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
    svg.style.setProperty('--u', String(unit));
    const shapes = this.#draft ? [...this.#shapes, this.#draft] : this.#shapes;
    for (const shape of shapes) {
      const group = el('g', { class: shape === this.#draft ? 'mark draft' : 'mark' }, svg);
      const strokes = (tag, attributes) => {
        const kind = attributes.class ? `${attributes.class} ` : '';
        el(tag, { ...attributes, class: `${kind}halo`, 'stroke-width': 6 * unit }, group);
        el(tag, { ...attributes, class: `${kind}ink`, 'stroke-width': 3 * unit }, group);
      };
      if (shape.type === 'circle') {
        strokes('ellipse', { cx: shape.x * UNITS, cy: shape.y * h, rx: shape.rx * UNITS, ry: shape.ry * h });
      } else if (shape.type === 'arrow') {
        const [x1, y1, x2, y2] = [shape.x1 * UNITS, shape.y1 * h, shape.x2 * UNITS, shape.y2 * h];
        strokes('line', { x1, y1, x2, y2 });
        strokes('polygon', { points: arrowHead(x1, y1, x2, y2, 18 * unit), class: 'head' });
      }
    }
    const layer = el('g', { class: 'badges' }, svg);
    const size = { radius: 13 * unit, clear: 18 * unit };
    const cached = this.#layout;
    if (cached?.shapes !== this.#shapes || cached.h !== h || cached.unit !== unit) {
      this.#layout = { shapes: this.#shapes, h, unit, spots: badges(this.#shapes, UNITS, h, size) };
    }
    const spots = this.#draft ? badges(shapes, UNITS, h, size, this.#layout.spots) : this.#layout.spots;
    for (const [index, shape] of shapes.entries()) {
      const { x, y } = spots[index];
      const group = el('g', { class: shape === this.#draft ? 'badge draft' : 'badge' }, layer);
      el('circle', { cx: x, cy: y, r: 12 * unit, class: 'pin', 'stroke-width': 2 * unit }, group);
      el('text', { x, y, 'font-size': 13 * unit, class: 'pin-number', dy: '.35em' }, group).textContent = String(index + 1);
      if (shape.type === 'note') {
        const label = shape.text.length > 48 ? `${shape.text.slice(0, 47)}…` : shape.text;
        const flip = labelFlips(x, 18 * unit, label.length * 14 * unit * 0.55, UNITS);
        el('text', { x: x + (flip ? -18 : 18) * unit, y, dy: '.35em', 'font-size': 14 * unit, class: 'mark-label',
          'text-anchor': flip ? 'end' : 'start', 'stroke-width': 4 * unit }, group).textContent = label;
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
  for (const shape of shapes) {
    if (shape.type === 'circle') {
      stroke(() => { context.beginPath(); context.ellipse(shape.x * w, shape.y * h, shape.rx * w, shape.ry * h, 0, 0, Math.PI * 2); });
    } else if (shape.type === 'arrow') {
      const [x1, y1, x2, y2] = [shape.x1 * w, shape.y1 * h, shape.x2 * w, shape.y2 * h];
      const head = arrowHead(x1, y1, x2, y2, line * 6).split(' ').map(pair => pair.split(',').map(Number));
      stroke(() => {
        context.beginPath();
        context.moveTo(x1, y1);
        context.lineTo(x2, y2);
      });
      const triangle = () => {
        context.beginPath();
        context.moveTo(head[0][0], head[0][1]);
        context.lineTo(head[1][0], head[1][1]);
        context.lineTo(head[2][0], head[2][1]);
        context.closePath();
      };
      stroke(triangle);
      triangle();
      context.fillStyle = '#ff6a1a';
      context.fill();
    }
  }
  const outline = Math.max(1, line / 2);
  const spots = badges(shapes, w, h, { radius: radius + outline / 2, clear: radius + line * 2.5 });
  for (const [index, shape] of shapes.entries()) {
    const badge = spots[index];
    context.beginPath();
    context.arc(badge.x, badge.y, radius, 0, Math.PI * 2);
    context.fillStyle = '#ff6a1a';
    context.fill();
    context.lineWidth = outline;
    context.strokeStyle = 'rgba(20,18,14,.85)';
    context.stroke();
    context.font = `600 ${radius * 1.1}px system-ui, sans-serif`;
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillStyle = '#14120e';
    context.fillText(String(index + 1), badge.x, badge.y);
    if (shape.type === 'note') {
      context.font = `500 ${radius * 1.2}px system-ui, sans-serif`;
      const offset = radius * 1.5;
      const flip = labelFlips(badge.x, offset, context.measureText(shape.text).width, w);
      const room = flip ? badge.x - offset - line : w - badge.x - offset - line;
      let text = shape.text;
      while (text.length > 1 && context.measureText(text).width > room) text = `${text.slice(0, -2)}…`;
      context.textAlign = flip ? 'right' : 'left';
      context.lineWidth = line * 2;
      context.strokeStyle = 'rgba(20,18,14,.85)';
      const at = badge.x + (flip ? -1 : 1) * offset;
      context.strokeText(text, at, badge.y);
      context.fillStyle = '#fff';
      context.fillText(text, at, badge.y);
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
svg.marks { position: absolute; overflow: hidden; pointer-events: none; transform-origin: center center; touch-action: none; }
svg.marks.drawing { pointer-events: auto; cursor: crosshair; }
svg.marks .halo { fill: none; stroke: rgba(20,18,14,.8); vector-effect: none; stroke-linecap: round; stroke-linejoin: round; }
svg.marks .ink { fill: none; stroke: #ff6a1a; stroke-linecap: round; stroke-linejoin: round; }
svg.marks .head.halo { fill: rgba(20,18,14,.8); }
svg.marks .head.ink { fill: #ff6a1a; }
svg.marks .draft .ink { stroke-dasharray: calc(var(--u, 1) * 6) calc(var(--u, 1) * 6); }
svg.marks .pin { fill: #ff6a1a; stroke: rgba(20,18,14,.85); }
svg.marks .pin-number { fill: #14120e; font-family: system-ui, sans-serif; font-weight: 600; text-anchor: middle; }
svg.marks .mark-label { fill: #fff; stroke: rgba(20,18,14,.85); paint-order: stroke; font-family: system-ui, sans-serif; font-weight: 500; }
`;
