import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recognise, StabilityTracker, DEFAULT_CAL } from '../public/recognise.js';
import { render } from './render.mjs';

const QUAD = [[0.1, 0.25], [0.9, 0.25], [0.9, 0.75], [0.1, 0.75]];
// The renderer draws 5 positions at digit width 0.7; calibrate to match.
const cal = (extra = {}) => ({ ...DEFAULT_CAL, quad: QUAD, digits: 5, digitWidth: 0.7, ...extra });
const read = (img, c = cal()) => recognise(img, c);

test('every digit in every position', () => {
  for (let d = 0; d <= 9; d++) {
    const text = `${d}${d}.${d}${d}${d}`;
    const r = read(render(text));
    assert.equal(r.ok, true, `${text}: ${r.reason}`);
    assert.equal(r.text, text);
  }
});

test('leading blanks are skipped, value is numeric', () => {
  const r = read(render('0.000'));
  assert.equal(r.text, '0.000');
  assert.equal(r.value, 0);
  assert.equal(read(render('12.345')).value, 12.345);
});

test('decimal point found in each gap', () => {
  for (const text of ['1.2345', '12.345', '123.45', '1234.5', '12345']) {
    assert.equal(read(render(text)).text, text);
  }
});

test('minus sign', () => {
  assert.equal(read(render('-0.012')).text, '-0.012');
});

test('backlit and unlit both read', () => {
  const lit = render('7.391', { bg: () => 210, ink: () => 35 });
  const unlit = render('7.391', { bg: () => 95, ink: () => 50 });
  assert.equal(read(lit).text, '7.391');
  assert.equal(read(unlit).text, '7.391');
  assert.ok(read(lit).brightness > read(unlit).brightness * 1.5);
});

test('uneven light across the display', () => {
  // Bright on the left fading to dim on the right; ink fades with it.
  const img = render('48.162', {
    bg: (x) => 220 - x * 0.35, ink: (x) => 40 - x * 0.05,
  });
  assert.equal(read(img).text, '48.162');
});

test('sensor noise and ghosted unlit segments', () => {
  for (let seed = 1; seed <= 10; seed++) {
    const img = render('5.208', { noise: 25, ghost: 0.2, seed });
    const r = read(img);
    assert.equal(r.text, '5.208', `seed ${seed}: ${r.reason}`);
  }
});

test('italic digits with matching skew', () => {
  const img = render('29.064', { skew: 0.15 });
  assert.equal(read(img, cal({ skew: 0.15 })).text, '29.064');
});

test('box a little off still reads', () => {
  const img = render('3.857');
  const nudged = QUAD.map(([x, y]) => [x + 0.006, y - 0.01]);
  assert.equal(read(img, cal({ quad: nudged })).text, '3.857');
});

test('camera at an angle (perspective)', () => {
  const quad = [[0.12, 0.2], [0.88, 0.3], [0.85, 0.7], [0.1, 0.82]];
  const img = render('61.709', { quad });
  assert.equal(read(img, cal({ quad })).text, '61.709');
});

test('phone held sideways: display rotated 90 degrees', () => {
  // Display's top-left is at the image's bottom-left, reading upwards.
  const quad = [[0.3, 0.9], [0.3, 0.1], [0.7, 0.1], [0.7, 0.9]];
  const img = render('0.000', { width: 300, height: 500, quad });
  assert.equal(read(img, cal({ quad })).text, '0.000');
});

test('blank or washed-out frame is unreadable', () => {
  const blank = render('', { bg: () => 150 });
  assert.equal(read(blank).ok, false);
  const washed = render('1.234', { bg: () => 200, ink: () => 192 });
  const r = read(washed);
  assert.equal(r.ok, false);
  assert.match(r.reason, /contrast/);
});

test('wrong digit count misreads as unreadable, not as a wrong number', () => {
  const img = render('12.345');
  const r = read(img, cal({ digits: 4 }));
  assert.equal(r.ok, false);
});

test('box off the edge of the picture is unreadable', () => {
  const r = read(render('1.0'), cal({ quad: [[-0.2, 0.25], [0.9, 0.25], [0.9, 0.75], [-0.2, 0.75]] }));
  assert.equal(r.ok, false);
});

test('scan lines are returned for the overlay', () => {
  const r = read(render('1.0'));
  assert.equal(r.lines.filter((l) => l.kind === 'seg').length, 5 * 7);
  assert.equal(r.lines.filter((l) => l.kind === 'dp').length, 4);
  assert.ok(r.lines.filter((l) => l.on).length > 0);
});

// --- Stability -------------------------------------------------------------

const ok = (text, brightness = 200) => ({ ok: true, text, value: Number(text), brightness });
const bad = { ok: false, text: null, value: null, brightness: 200, reason: 'x' };

test('stable after the hold time and enough frames', () => {
  const s = new StabilityTracker({ holdMs: 800, minFrames: 3 });
  assert.equal(s.update(ok('1.000'), 0).state, 'changing');
  assert.equal(s.update(ok('1.000'), 400).state, 'changing');
  assert.equal(s.update(ok('1.000'), 800).state, 'stable');
});

test('a new number restarts the clock', () => {
  const s = new StabilityTracker();
  s.update(ok('1.000'), 0); s.update(ok('1.000'), 500); s.update(ok('1.000'), 900);
  assert.equal(s.update(ok('1.002'), 1000).state, 'changing');
  assert.equal(s.update(ok('1.002'), 1900).state, 'changing'); // only 2 frames
  assert.equal(s.update(ok('1.002'), 2000).state, 'stable');
});

test('backlight relighting restarts the clock even if the digits match', () => {
  const s = new StabilityTracker();
  s.update(ok('1.000', 100), 0); s.update(ok('1.000', 100), 500);
  assert.equal(s.update(ok('1.000', 100), 900).state, 'stable');
  assert.equal(s.update(ok('1.000', 200), 1000).state, 'changing');
});

test('backlight timing out does not break stability', () => {
  const s = new StabilityTracker();
  s.update(ok('1.000', 200), 0); s.update(ok('1.000', 200), 500); s.update(ok('1.000', 200), 900);
  assert.equal(s.update(ok('1.000', 100), 1000).state, 'stable');
});

test('a couple of unreadable frames are tolerated, more are not', () => {
  const s = new StabilityTracker({ maxDropouts: 2 });
  s.update(ok('2.5'), 0); s.update(ok('2.5'), 500); s.update(ok('2.5'), 900);
  assert.equal(s.update(bad, 1000).state, 'stable');
  assert.equal(s.update(bad, 1100).state, 'stable');
  const third = s.update(bad, 1200);
  assert.equal(third.state, 'unreadable');
  assert.equal(third.text, null);
  assert.equal(s.update(ok('2.5'), 1300).state, 'changing');
});

test('backlight dimming after a stable reading holds the reading', () => {
  const s = new StabilityTracker();
  s.update(ok('4.210', 200), 0); s.update(ok('4.210', 200), 500);
  assert.equal(s.update(ok('4.210', 200), 900).state, 'stable');
  const dimBad = { ...bad, brightness: 90 };
  for (let t = 1000; t < 3000; t += 100) {
    const r = s.update(dimBad, t);
    assert.equal(r.state, 'stable');
    assert.equal(r.text, '4.210');
    assert.equal(r.held, true);
  }
  // Light comes back with a new weight: changing, then the new value.
  assert.equal(s.update(ok('5.000', 210), 3100).state, 'changing');
});

test('unreadable without dimming is not held', () => {
  const s = new StabilityTracker({ maxDropouts: 2 });
  s.update(ok('4.210', 200), 0); s.update(ok('4.210', 200), 500); s.update(ok('4.210', 200), 900);
  s.update(bad, 1000); s.update(bad, 1100);
  assert.equal(s.update(bad, 1200).state, 'unreadable');
});

test('a hidden tens position left of the box is read', () => {
  // Five positions drawn; the box covers only the right four.
  const QUAD5 = [[0.1, 0.25], [0.9, 0.25], [0.9, 0.75], [0.1, 0.75]];
  const dw = 0.7, pitch = 0.8 / (5 - 1 + dw);           // in frame fractions
  const boxed = [[0.1 + pitch, 0.25], [0.9, 0.25], [0.9, 0.75], [0.1 + pitch, 0.75]];
  const c = cal({ quad: boxed, digits: 4, hidden: 1 });
  assert.equal(read(render('12.345', { quad: QUAD5 }), c).text, '12.345');
  assert.equal(read(render('0.000', { quad: QUAD5 }), c).text, '0.000');
});
