import assert from 'node:assert/strict';
import { test } from 'node:test';
import { badges } from '../annotate.js';
import type { Shape } from '../annotations.ts';

type Circle = Extract<Shape, { type: 'circle' }>;
const circle = (x: number, y: number, rx: number, ry: number): Circle => ({ type: 'circle', x, y, rx, ry });
const arrow = (x1: number, y1: number, x2: number, y2: number): Shape => ({ type: 'arrow', x1, y1, x2, y2 });
const note = (x: number, y: number, text = 'here'): Shape => ({ type: 'note', x, y, text });

// Distance from a point to a circle's stroke, sampled densely enough for these sizes.
function gap(shape: Circle, w: number, h: number, at: { x: number; y: number }): number {
  let nearest = Infinity;
  for (let i = 0; i < 4096; i++) {
    const t = i / 4096 * Math.PI * 2;
    nearest = Math.min(nearest, Math.hypot(shape.x * w + shape.rx * w * Math.cos(t) - at.x, shape.y * h + shape.ry * h * Math.sin(t) - at.y));
  }
  return nearest;
}

// The viewer's overlay (1000 units wide, badge radius 13 units with its outline, ink halo 3 units each side) and the
// marked PNG (badge radius 5 lines plus a quarter-line outline, halo one line each side).
const surfaces = [
  { name: 'viewer landscape', w: 1000, h: 562.5, radius: 13 * 1.6, halo: 3 * 1.6, clear: 19 * 1.6 },
  { name: 'viewer portrait', w: 1000, h: 1333, radius: 13 * 2.2, halo: 3 * 2.2, clear: 19 * 2.2 },
  { name: 'phone portrait', w: 1000, h: 1333, radius: 13 * 2.7, halo: 3 * 2.7, clear: 19 * 2.7 },
  { name: 'png landscape', w: 1600, h: 900, radius: 5 * 5 + 1.25, halo: 5, clear: 5 * 5 + 5 * 2.5 },
  { name: 'png portrait', w: 900, h: 1200, radius: 4 * 5 + 1, halo: 4, clear: 4 * 5 + 4 * 2.5 },
];

const cases: [string, Circle][] = [
  ['small 2.4% circle', circle(0.43, 0.38, 0.012, 0.021)],
  ['tiny circle', circle(0.5, 0.5, 0.002, 0.002)],
  ['top-left corner', circle(0.01, 0.01, 0.02, 0.03)],
  ['top-right corner', circle(0.99, 0.02, 0.03, 0.03)],
  ['bottom-left corner', circle(0.02, 0.98, 0.012, 0.02)],
  ['bottom-right corner, mostly off the image', circle(1, 1, 0.025, 0.02)],
  ['top-left corner, mostly off the image', circle(0, 0, 0.04, 0.04)],
  ['left edge', circle(0.0, 0.5, 0.05, 0.08)],
  ['bottom edge', circle(0.5, 1, 0.1, 0.05)],
  ['default tap circle', circle(0.4, 0.3, 0.06, 0.1)],
];

const inside = (at: { x: number; y: number }, surface: { w: number; h: number; radius: number }) =>
  at.x >= surface.radius - 1e-6 && at.x <= surface.w - surface.radius + 1e-6 && at.y >= surface.radius - 1e-6 && at.y <= surface.h - surface.radius + 1e-6;

const only = (shapes: Shape[], surface: { w: number; h: number; radius: number; clear: number }, index = 0) =>
  badges(shapes, surface.w, surface.h, surface)[index] ?? assert.fail('No badge');

void test('a circle’s number sits clear of its stroke and whole inside the image on every surface', () => {
  for (const surface of surfaces) {
    for (const [name, shape] of cases) {
      const at = only([shape], surface);
      const label = `${surface.name}, ${name}: ${JSON.stringify(at)}`;
      assert.ok(gap(shape, surface.w, surface.h, at) >= surface.radius + surface.halo - 0.01, label);
      assert.ok(inside(at, surface), label);
    }
  }
});

void test('a circle’s number prefers its upper-left and faces into the image near edges', () => {
  const surface = surfaces[3] ?? assert.fail('No surface');
  const { w, h } = surface;
  const middle = only([circle(0.5, 0.5, 0.05, 0.05)], surface);
  assert.ok(middle.x < 0.5 * w && middle.y < 0.5 * h);
  const corner = only([circle(0.01, 0.01, 0.02, 0.03)], surface);
  assert.ok(corner.x > 0.01 * w && corner.y > 0.01 * h);
  const right = only([circle(0.99, 0.5, 0.03, 0.03)], surface);
  assert.ok(right.x < 0.99 * w);
  const off = only([circle(1, 1, 0.025, 0.02)], surface);
  assert.ok(off.x < w && off.y < h && Math.hypot(w - off.x, h - off.y) < 0.15 * w, JSON.stringify(off));
});

void test('a circle covering the image keeps its number inside the image', () => {
  for (const surface of surfaces) {
    const at = only([circle(0.5, 0.5, 0.6, 0.6)], surface);
    assert.ok(inside(at, surface), surface.name);
  }
});

void test('a number keeps clear of neighbouring rings and of the other numbers', () => {
  const groups: [string, Shape[]][] = [
    ['big circle next to a small one', [circle(0.5, 0.5, 0.1, 0.1), circle(0.345, 0.43, 0.015, 0.01), circle(0.017, 0.012, 0.013, 0.008)]],
    ['a cluster of small circles', [circle(0.4, 0.4, 0.01, 0.01), circle(0.43, 0.4, 0.01, 0.01), circle(0.4, 0.43, 0.01, 0.01), circle(0.43, 0.43, 0.01, 0.01)]],
    ['nested circles', [circle(0.5, 0.5, 0.2, 0.2), circle(0.5, 0.5, 0.05, 0.05)]],
  ];
  for (const surface of surfaces) {
    for (const [name, shapes] of groups) {
      const spots = badges(shapes, surface.w, surface.h, surface);
      spots.forEach((at, index) => {
        const label = `${surface.name}, ${name}, #${String(index + 1)}: ${JSON.stringify(at)}`;
        assert.ok(inside(at, surface), label);
        for (const shape of shapes) {
          if (shape.type === 'circle') assert.ok(gap(shape, surface.w, surface.h, at) >= surface.radius + surface.halo - 0.01, label);
        }
        spots.forEach((other, j) => { if (j !== index) assert.ok(Math.hypot(other.x - at.x, other.y - at.y) >= surface.radius * 2, label); });
      });
    }
  }
});

void test('an arrow drawn from a note’s pin moves its number back off the pin, and numbers stay off the edges', () => {
  for (const surface of surfaces) {
    const shapes = [note(0.15, 0.25, 'Pin from here'), arrow(0.15, 0.25, 0.4, 0.45)];
    const [pin, tail] = badges(shapes, surface.w, surface.h, surface);
    assert.ok(pin && tail);
    assert.deepEqual(pin, { x: 0.15 * surface.w, y: 0.25 * surface.h });
    assert.ok(Math.hypot(tail.x - pin.x, tail.y - pin.y) >= surface.radius * 2, `${surface.name}: ${JSON.stringify(tail)}`);
    assert.ok(Math.hypot(tail.x - pin.x, tail.y - pin.y) <= surface.radius * 3.5, `${surface.name}: ${JSON.stringify(tail)}`);
    assert.ok(tail.x < pin.x, `${surface.name}: the number sits behind the tail, ${JSON.stringify(tail)}`);
    const edge = badges([note(0, 0.5), arrow(1, 0, 0.5, 0.5)], surface.w, surface.h, surface);
    for (const at of edge) assert.ok(inside(at, surface), `${surface.name}: ${JSON.stringify(at)}`);
  }
  const lone = badges([arrow(0.1, 0.2, 0.5, 0.5)], 1000, 500, { radius: 13, clear: 19 });
  assert.deepEqual(lone, [{ x: 100, y: 100 }]);
});

void test('a shape being drawn places only its own number, avoiding the numbers already laid out', () => {
  const size = { radius: 13, clear: 18 };
  const committed = [circle(0.5, 0.5, 0.1, 0.1), circle(0.345, 0.43, 0.015, 0.01)];
  const fixed = badges(committed, 1000, 1000, size);
  const draft = circle(0.33, 0.39, 0.012, 0.012);
  const spots = badges([...committed, draft], 1000, 1000, size, fixed);
  assert.deepEqual(spots.slice(0, 2), fixed);
  const own = spots[2] ?? assert.fail('No draft badge');
  for (const at of fixed) assert.ok(Math.hypot(own.x - at.x, own.y - at.y) >= size.radius * 2, JSON.stringify(own));
  assert.ok(gap(draft, 1000, 1000, own) >= 13 + 3 - 0.01);
});
