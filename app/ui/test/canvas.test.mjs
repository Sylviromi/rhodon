// Whiteboard geometry: where arrows meet boxes, how drawn lines are stored.
// Run with: npm test
import assert from 'node:assert/strict';
import { sidePoint, sideToward, nearestSide, curve, strokeNode, arrowNode } from '../src/canvas.js';

const a = { x: 0, y: 0, width: 100, height: 50 }, right = { x: 300, y: 0, width: 100, height: 50 }, below = { x: 0, y: 200, width: 100, height: 50 };
assert.deepEqual(sidePoint(a, 'right'), { x: 100, y: 25, dx: 1, dy: 0 }, 'middle of the right side, pointing out');
assert.deepEqual(sidePoint(a, 'top'), { x: 50, y: 0, dx: 0, dy: -1 });
assert.equal(sideToward(a, right), 'right');
assert.equal(sideToward(right, a), 'left');
assert.equal(sideToward(a, below), 'bottom');
assert.equal(sideToward(below, a), 'top');
assert.equal(nearestSide(a, 95, 30), 'right', 'let go near the right edge');
assert.equal(nearestSide(a, 50, 48), 'bottom');
// the curve leaves and enters straight out of each side, so its control points sit beyond them
const c = curve(sidePoint(a, 'right'), sidePoint(right, 'left'));
assert.match(c.d, /^M100 25C\d/);
const [c1x, , c2x] = c.d.split('C')[1].split(' ').map(Number);
assert.ok(c1x > 100 && c2x < 300, `control points push outward: ${c.d}`);
assert.deepEqual(c.mid, { x: 200, y: 25 }, 'a level arrow bends nowhere');

const s = strokeNode([[10, 20], [40, 60], [30, 25]], '#e5484d', 3);
assert.deepEqual([s.x, s.y, s.width, s.height], [10, 20, 30, 40], 'box around the points');
assert.deepEqual(s.points, [[0, 0], [30, 40], [20, 5]], 'points relative to the box, so a move only changes x and y');
assert.equal(s.type, 'stroke');
assert.equal(strokeNode([[5, 5], [5, 5]], '', 3).width, 1, 'a dot still has a size to select');

const ar = arrowNode([100, 50], [20, 10], '');
assert.deepEqual([ar.x, ar.y, ar.head, ar.points], [20, 10, true, [[80, 40], [0, 0]]], 'a free arrow keeps its direction: tail first, head last');

console.log('canvas tests passed');
