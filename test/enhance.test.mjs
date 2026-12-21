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

test('measuring only the digit region keeps the bezel from washing out the digits', () => {
  const img = scene();
  const whole = enhance(img);
  const inner = enhance(img, { x0: 4, y0: 3, x1: 36, y1: 17 });
  const gapWhole = grey(whole, 40, 10, 10) - grey(whole, 40, 20, 10);
  const gapInner = grey(inner, 40, 10, 10) - grey(inner, 40, 20, 10);
  assert.ok(gapInner > gapWhole, `inner ${gapInner} vs whole ${gapWhole}`);
});

test('a flat image does not blow up noise', () => {
  const data = new Uint8ClampedArray(10 * 10 * 4).fill(120);
  data[0] = 124;
  const out = enhance({ width: 10, height: 10, data });
  assert.ok(Math.abs(out[0] - out[4]) < 140);
});
