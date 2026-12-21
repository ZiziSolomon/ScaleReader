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

// --- Auto set-up: find the lit panel, no dragging --------------------------

import { autoCalibrate, findPanel } from '../public/recognise.js';

const sceneMeta = JSON.parse(readFileSync(new URL('./fixtures/scene-lit-0.000.json', import.meta.url)));
const rgb = readFileSync(new URL('./fixtures/scene-lit-0.000.rgb', import.meta.url));
// RGB -> RGBA, optionally rotated 180 degrees (phone held the other way round).
function sceneRGBA(rot180 = false) {
  const n = sceneMeta.width * sceneMeta.height, data = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    const j = rot180 ? n - 1 - i : i;
    data.set([rgb[3 * i], rgb[3 * i + 1], rgb[3 * i + 2], 255], 4 * j);
  }
  return { width: sceneMeta.width, height: sceneMeta.height, data, channels: 4 };
}

test('real photo: finds the lit panel, not the pale blue box beside it', () => {
  const p = findPanel(sceneRGBA());
  assert.ok(p);
  // Panel is at roughly x 49..144, y 51..339 in this half-size crop.
  const xs = p.quad.map(([x]) => x * sceneMeta.width), ys = p.quad.map(([, y]) => y * sceneMeta.height);
  assert.ok(Math.min(...xs) > 40 && Math.max(...xs) < 155, `x ${xs}`);
  assert.ok(Math.min(...ys) > 40 && Math.max(...ys) < 350, `y ${ys}`);
});

test('real photo: auto set-up reads 0.000, either way up', () => {
  for (const rot of [false, true]) {
    const r = autoCalibrate(sceneRGBA(rot), '0.000');
    assert.equal(r.ok, true, `${rot ? 'rotated' : 'upright'}: ${r.reason}`);
    assert.equal(r.result.text, '0.000');
  }
});

test('real photo: auto set-up refuses a reading the display is not showing', () => {
  assert.equal(autoCalibrate(sceneRGBA(), '1.000').ok, false);
});

test('auto set-up explains when there is no lit display in view', () => {
  const grey = { width: 50, height: 50, data: new Uint8ClampedArray(50 * 50 * 4).fill(128), channels: 4 };
  const r = autoCalibrate(grey, '0.000');
  assert.equal(r.ok, false);
  assert.match(r.reason, /blue display/);
});

// --- Recorded on a real phone (2026-12-21) --------------------------------

function fixtureRGBA(name) {
  const meta = JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url)));
  const raw = readFileSync(new URL(`./fixtures/${name}.rgb`, import.meta.url));
  const n = meta.width * meta.height, data = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) data.set([raw[3 * i], raw[3 * i + 1], raw[3 * i + 2], 255], 4 * i);
  return { width: meta.width, height: meta.height, data, channels: 4 };
}

test('phone frame: finds the display although the bluer scale box fills the bottom', () => {
  const r = autoCalibrate(fixtureRGBA('phone-boxinview-0.000'), '0.000');
  assert.equal(r.ok, true, r.reason);
  // The display is in the top third of this frame, the box in the bottom.
  assert.ok(Math.max(...r.cal.quad.map(([, y]) => y)) < 0.35, JSON.stringify(r.cal.quad));
  assert.deepEqual(r.cal.mix, [1, 1, 0], 'clipped blue left out');
});

test('phone frame: a display caught mid-change does not set up as 0.000', () => {
  assert.equal(autoCalibrate(fixtureRGBA('phone-boxinview-changing'), '0.000').ok, false);
});

test('phone recording: set up on zero, then read other weights and the minus sign exactly', () => {
  const meta = JSON.parse(readFileSync(new URL('./fixtures/phone-seq.json', import.meta.url)));
  const load = (name) => {
    const raw = readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
    const n = meta.width * meta.height, data = new Uint8ClampedArray(n * 4);
    for (let i = 0; i < n; i++) data.set([raw[3 * i], raw[3 * i + 1], raw[3 * i + 2], 255], 4 * i);
    return { width: meta.width, height: meta.height, data, channels: 4 };
  };
  const [setupName, ...rest] = Object.keys(meta.frames);
  const a = autoCalibrate(load(setupName), meta.frames[setupName]);
  assert.equal(a.ok, true, a.reason);
  for (const name of rest) {
    const r = recognise(load(name), a.cal);
    // Unreadable would be acceptable in general, but these frames are clear.
    assert.equal(r.text, meta.frames[name], `${name}: ${r.reason}`);
  }
});

test('tracking: the box follows the display when the phone shifts', async () => {
  const { track } = await import('../public/recognise.js');
  const meta = JSON.parse(readFileSync(new URL('./fixtures/phone-seq.json', import.meta.url)));
  const raw = readFileSync(new URL('./fixtures/phone-seq-05.rgb', import.meta.url));
  const W = meta.width, H = meta.height, n = W * H;
  // The same frame, and a copy shifted 12 px right and 8 px down.
  const frame = (dx, dy) => {
    const data = new Uint8ClampedArray(n * 4).fill(40);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const sx = x - dx, sy = y - dy;
      if (sx < 0 || sy < 0 || sx >= W || sy >= H) continue;
      const i = sy * W + sx;
      data.set([raw[3 * i], raw[3 * i + 1], raw[3 * i + 2], 255], 4 * (y * W + x));
    }
    return { width: W, height: H, data, channels: 4 };
  };
  const a = autoCalibrate(frame(0, 0), '0.000');
  assert.equal(a.ok, true, a.reason);
  assert.ok(a.cal.track, 'auto set-up remembers the panel');
  const shifted = frame(12, 8);
  assert.notEqual(recognise(shifted, a.cal).text, '0.000', 'without tracking the old box misses');
  const moved = track(shifted, a.cal);
  const dx = (moved.quad[0][0] - a.cal.quad[0][0]) * W, dy = (moved.quad[0][1] - a.cal.quad[0][1]) * H;
  assert.ok(Math.abs(dx - 12) < 4 && Math.abs(dy - 8) < 4, `moved ${dx.toFixed(1)}, ${dy.toFixed(1)}`);
  assert.equal(recognise(shifted, moved).text, '0.000');
});
