import assert from 'node:assert/strict';
import { test } from 'node:test';
import { badgeAt } from '../annotate.js';
import type { Shape } from '../annotations.ts';

type Circle = Extract<Shape, { type: 'circle' }>;
const circle = (x: number, y: number, rx: number, ry: number): Circle => ({ type: 'circle', x, y, rx, ry });

// Distance from the badge's centre to the circle's stroke, sampled densely enough for these sizes.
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
  { name: 'png landscape', w: 1600, h: 900, radius: 5 * 5 + 1.25, halo: 5, clear: 5 * 5 + 5 * 2.5 },
  { name: 'png portrait', w: 900, h: 1200, radius: 4 * 5 + 1, halo: 4, clear: 4 * 5 + 4 * 2.5 },
];

const cases: [string, Circle][] = [
  ['small 2.4% circle', circle(0.43, 0.38, 0.012, 0.021)],
  ['tiny circle', circle(0.5, 0.5, 0.002, 0.002)],
  ['top-left corner', circle(0.01, 0.01, 0.02, 0.03)],
  ['top-right corner', circle(0.99, 0.02, 0.03, 0.03)],
  ['bottom-left corner', circle(0.02, 0.98, 0.012, 0.02)],
  ['left edge', circle(0.0, 0.5, 0.05, 0.08)],
  ['bottom edge', circle(0.5, 1, 0.1, 0.05)],
  ['default tap circle', circle(0.4, 0.3, 0.06, 0.1)],
];

void test('a circle’s number sits clear of its stroke and inside the image on every surface', () => {
  for (const surface of surfaces) {
    for (const [name, shape] of cases) {
      const at = badgeAt(shape, surface.w, surface.h, surface.clear);
      const label = `${surface.name}, ${name}: ${JSON.stringify(at)}`;
      assert.ok(gap(shape, surface.w, surface.h, at) >= surface.radius + surface.halo - 0.01, label);
      assert.ok(at.x >= surface.radius * 0.85 && at.x <= surface.w - surface.radius * 0.85, label);
      assert.ok(at.y >= surface.radius * 0.85 && at.y <= surface.h - surface.radius * 0.85, label);
    }
  }
});

void test('a circle’s number prefers its upper-left and faces into the image near edges', () => {
  const { w, h, clear } = surfaces[2] ?? assert.fail('No surface');
  const middle = badgeAt(circle(0.5, 0.5, 0.05, 0.05), w, h, clear);
  assert.ok(middle.x < 0.5 * w && middle.y < 0.5 * h);
  const corner = badgeAt(circle(0.01, 0.01, 0.02, 0.03), w, h, clear);
  assert.ok(corner.x > 0.01 * w && corner.y > 0.01 * h);
  const right = badgeAt(circle(0.99, 0.5, 0.03, 0.03), w, h, clear);
  assert.ok(right.x < 0.99 * w);
});

void test('a circle covering the image keeps its number inside the image', () => {
  for (const surface of surfaces) {
    const at = badgeAt(circle(0.5, 0.5, 0.6, 0.6), surface.w, surface.h, surface.clear);
    assert.ok(at.x > 0 && at.x < surface.w && at.y > 0 && at.y < surface.h, surface.name);
  }
});

void test('notes and arrows keep their numbers at the pin and the tail', () => {
  assert.deepEqual(badgeAt({ type: 'note', x: 0.25, y: 0.5, text: 'x' }, 1000, 500, 19), { x: 250, y: 250 });
  assert.deepEqual(badgeAt({ type: 'arrow', x1: 0.1, y1: 0.2, x2: 0.5, y2: 0.5 }, 1000, 500, 19), { x: 100, y: 100 });
});
