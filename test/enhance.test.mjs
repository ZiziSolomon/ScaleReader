import { test } from 'node:test';
import assert from 'node:assert/strict';
import { enhance } from '../public/enhance.js';

// A blue "display" with a dark stroke, inside a black bezel.
function scene() {
  const w = 40, h = 20, data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = 4 * (y * w + x);
    const bezel = x < 4 || x >= 36 || y < 3 || y >= 17;
    const stroke = !bezel && x >= 18 && x < 22;
    const [r, g, b] = bezel ? [5, 5, 8] : stroke ? [0, 30, 150] : [0, 50, 230];
    data.set([r, g, b, 255], i);
  }
  return { width: w, height: h, data };
}
const grey = (out, w, x, y) => out[4 * (y * w + x)];

test('blue backlight goes white, dark segment goes black', () => {
  const img = scene();
  const out = enhance(img, { x0: 4, y0: 3, x1: 36, y1: 17 });
  assert.ok(grey(out, 40, 10, 10) > 240, `background ${grey(out, 40, 10, 10)}`);
  assert.ok(grey(out, 40, 20, 10) < 15, `stroke ${grey(out, 40, 20, 10)}`);
});

test('the non-backlit bezel is cut out (white), even inside the digit region', () => {
  const img = scene();
  // Region deliberately includes the bezel, as a real crop does.
  const out = enhance(img, { x0: 0, y0: 0, x1: 40, y1: 20 });
  assert.equal(grey(out, 40, 1, 1), 255, 'bezel');
  assert.ok(grey(out, 40, 20, 10) < 15, `stroke ${grey(out, 40, 20, 10)}`);
  assert.ok(grey(out, 40, 10, 10) > 240, `background ${grey(out, 40, 10, 10)}`);
});

test('backlight off (not blue): nothing is cut, still stretched', () => {
  const w = 20, h = 10, data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = x >= 9 && x < 11 ? 70 : 120;          // grey-green unlit LCD
    data.set([v - 10, v, v - 15, 255], 4 * (y * w + x));
  }
  const out = enhance({ width: w, height: h, data });
  assert.ok(grey(out, w, 10, 5) < 30, 'segment dark');
  assert.ok(grey(out, w, 3, 5) > 220, 'background light');
});

test('a flat image does not blow up noise', () => {
  const data = new Uint8ClampedArray(10 * 10 * 4).fill(120);
  data[0] = 124;
  const out = enhance({ width: 10, height: 10, data });
  assert.ok(Math.abs(out[0] - out[4]) < 140);
});
