import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { recognise, calibrate, expectedMasks } from '../public/recognise.js';
import { render } from './render.mjs';

// A display whose digit width and lean the user doesn't know (the defaults are
// 0.6 and 0), seen at a slight angle.
const TRUE_QUAD = [[0.12, 0.22], [0.86, 0.27], [0.88, 0.74], [0.1, 0.78]];
const LOOK = { digits: 4, digitWidth: 0.55, skew: 0.15, quad: TRUE_QUAD, width: 480, height: 240 };
// The user's rough drag: every corner a few percent off.
const ROUGH = [[0.09, 0.2], [0.89, 0.24], [0.85, 0.77], [0.13, 0.8]];

test('calibrating on zero from a rough box reads zero', () => {
  const r = calibrate(render('0.000', LOOK), { quad: ROUGH, digits: 4 }, '0.000');
  assert.equal(r.ok, true, r.result?.reason);
  assert.equal(r.result.text, '0.000');
});

test('a box calibrated on zero then reads other numbers correctly', () => {
  // Zero never lights segment g, so this checks the fit got the whole
  // geometry right, not just the segments it was shown.
  const { cal } = calibrate(render('0.000', LOOK), { quad: ROUGH, digits: 4 }, '0.000');
  for (const text of ['12.34', '8.888', '5.067', '-3.21', '0.429', '976.1']) {
    const r = recognise(render(text, LOOK), cal);
    assert.equal(r.text, text, `${text}: ${r.reason}`);
  }
});

test('calibrating with a hidden tens position, then reading tens of grams', () => {
  // Display has 5 positions; at zero only the right four are lit, so the box
  // goes round those and the fifth is hidden on the left.
  const look5 = { ...LOOK, digits: 5, quad: [[0.04, 0.22], [0.86, 0.27], [0.88, 0.74], [0.02, 0.78]] };
  const pitch = 0.82 / (5 - 1 + 0.55);
  const rough = [[0.06 + pitch, 0.2], [0.89, 0.24], [0.85, 0.77], [0.04 + pitch, 0.8]];
  const r = calibrate(render('0.000', look5), { quad: rough, digits: 4, hidden: 1 }, '0.000');
  assert.equal(r.ok, true, r.result?.reason);
  for (const text of ['12.345', '30.008', '9.876']) {
    assert.equal(recognise(render(text, look5), r.cal).text, text);
  }
});

test('calibrating against the wrong expected reading fails', () => {
  const r = calibrate(render('0.000', LOOK), { quad: ROUGH, digits: 4 }, '1.000');
  assert.equal(r.ok, false);
});

test('expected readings are laid out right-aligned', () => {
  const m = expectedMasks('0.000', 5);
  assert.equal(m.length, 5);
  assert.equal(m[0].mask, 0);
  assert.equal(m[1].dp, true);
  assert.equal(expectedMasks('123456', 5), null);
  assert.equal(expectedMasks('1..2', 5), null);
  assert.equal(expectedMasks('1g', 5), null);
});

// --- Real photo: Zizi's scale at zero, backlight on, phone held sideways ------

const meta = JSON.parse(readFileSync(new URL('./fixtures/display-lit-0.000.json', import.meta.url)));
const photo = {
  width: meta.width, height: meta.height, channels: 1,
  data: readFileSync(new URL('./fixtures/display-lit-0.000.gray', import.meta.url)),
};
// Pixel corners in the crop -> fractions. Corner order is the display's own:
// the first digit is at the bottom of the photo, digit tops face left.
const px = (q) => q.map(([x, y]) => [x / meta.width, y / meta.height]);

test('real photo: calibrates from a box placed by eye', () => {
  const rough = px([[90, 405], [90, 58], [222, 58], [222, 405]]);
  const r = calibrate(photo, { quad: rough, digits: 4 }, '0.000');
  assert.equal(r.ok, true, r.result?.reason);
  assert.equal(recognise(photo, r.cal).text, '0.000');
});

test('real photo: the uncalibrated by-eye box does not produce a wrong number', () => {
  const rough = px([[90, 405], [90, 58], [222, 58], [222, 405]]);
  const r = recognise(photo, { quad: rough, digits: 4 });
  assert.ok(!r.ok || r.text === '0.000', `misread as ${r.text}`);
});
