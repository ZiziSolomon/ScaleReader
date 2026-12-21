// Seven-segment display reader. Pure module: no DOM, so the phone page and the
// Node tests run exactly the same code.
//
// We don't do general OCR. The user marks the digit area once (four corners),
// so we know roughly where every segment of every digit should be. For each
// segment we draw a short *scan line* that crosses the stroke and runs on into
// clear background on both sides. If there's a dark dip along the line, the
// segment is on. Because the line only has to cross the stroke somewhere, the
// box can be noticeably off and it still reads (single-spot sampling needed
// near pixel-perfect alignment on a real photo). Each line also carries its own
// background (its brightest point), which copes with the backlight being on or
// off and with uneven light across the display.

// Segment bits, standard naming:
//    aaa
//   f   b
//    ggg
//   e   c
//    ddd
export const SEG = { a: 1, b: 2, c: 4, d: 8, e: 16, f: 32, g: 64 };

// Scan lines in glyph-local coordinates (x: 0 = left edge of the digit, 1 =
// right edge; y: 0 = top, 1 = bottom). Horizontal strokes get vertical lines and
// vice versa, each crossing exactly one stroke: e.g. the line for f runs from
// the gap left of the digit into the upper hole of the 8, and nothing else.
// The third number is where along the line the stroke's centre should be
// (0 = start, 1 = end); calibration uses it to centre the grid precisely.
const SCANS = {
  a: [[0.5, -0.08], [0.5, 0.24], 0.44],
  g: [[0.5, 0.32], [0.5, 0.68], 0.5],
  d: [[0.5, 0.76], [0.5, 1.08], 0.56],
  f: [[-0.15, 0.27], [0.38, 0.27], 0.47],
  b: [[0.62, 0.27], [1.15, 0.27], 0.53],
  e: [[-0.15, 0.73], [0.38, 0.73], 0.47],
  c: [[0.62, 0.73], [1.15, 0.73], 0.53],
};

const PATTERNS = new Map([
  [0, ' '],
  [SEG.a | SEG.b | SEG.c | SEG.d | SEG.e | SEG.f, '0'],
  [SEG.b | SEG.c, '1'],
  [SEG.a | SEG.b | SEG.d | SEG.e | SEG.g, '2'],
  [SEG.a | SEG.b | SEG.c | SEG.d | SEG.g, '3'],
  [SEG.b | SEG.c | SEG.f | SEG.g, '4'],
  [SEG.a | SEG.c | SEG.d | SEG.f | SEG.g, '5'],
  [SEG.a | SEG.c | SEG.d | SEG.e | SEG.f | SEG.g, '6'],
  [SEG.c | SEG.d | SEG.e | SEG.f | SEG.g, '6'],          // 6 without its top bar
  [SEG.a | SEG.b | SEG.c, '7'],
  [SEG.a | SEG.b | SEG.c | SEG.f, '7'],                  // 7 with a hook
  [127, '8'],
  [SEG.a | SEG.b | SEG.c | SEG.d | SEG.f | SEG.g, '9'],
  [SEG.a | SEG.b | SEG.c | SEG.f | SEG.g, '9'],          // 9 without its tail
  [SEG.g, '-'],
]);

export const DEFAULT_CAL = Object.freeze({
  // Corners of the digit area as fractions of the frame, in the *display's*
  // own orientation: [top-left of first digit, top-right of last digit,
  // bottom-right, bottom-left]. The phone can be at any angle to the display.
  quad: [[0.3, 0.4], [0.7, 0.4], [0.7, 0.6], [0.3, 0.6]],
  digits: 4,          // digit positions inside the box (the ones you can see at zero)
  hidden: 0,          // extra positions left of the box, blank at zero (e.g. the tens
                      // digit): you can't drag a corner onto a digit you can't see
  digitWidth: 0.6,    // glyph width as a fraction of the digit pitch (rest is gap)
  skew: 0,            // italic lean: top shifted right by this many glyph widths
  threshold: 0.45,    // share of the strongest segment's dip a segment must reach
  minContrast: 20,    // the strongest dip must be at least this (0-255), or unreadable
  margin: 0.1,        // a segment this close to the threshold is "unclear"
});

/** Every digit position read: the boxed ones plus the hidden ones to their left. */
export const positions = (c) => c.digits + (c.hidden ?? 0);

const lerp = (p, q, t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];

/**
 * Every scan line for a calibration, in pixels of a w x h frame.
 * Exported so the phone overlay draws exactly what the recogniser reads.
 */
export function geometry(cal, w, h) {
  const c = { ...DEFAULT_CAL, ...cal };
  const n = c.digits, dw = c.digitWidth;
  const [tl, tr, br, bl] = c.quad.map(([x, y]) => [x * w, y * h]);
  // Bilinear map of the unit square through the quad: handles rotation and
  // mild perspective.
  const map = (u, v) => lerp(lerp(tl, tr, u), lerp(bl, br, u), v);
  // The box runs from the left edge of the first glyph to the right edge of the
  // last, so it spans (n - 1) digit pitches plus one glyph width.
  const pitch = 1 / (n - 1 + dw);
  const at = (i, gx, gy) => map(i * pitch + (gx + c.skew * (0.5 - gy)) * dw * pitch, gy);

  // Position k counts from the leftmost hidden position; i is its place
  // relative to the box (negative = left of it: the bilinear map extrapolates).
  const hidden = c.hidden ?? 0, total = n + hidden;
  const lines = [];
  for (let k = 0; k < total; k++) {
    const i = k - hidden;
    for (const [seg, [[x0, y0], [x1, y1], centre]] of Object.entries(SCANS)) {
      lines.push({ kind: 'seg', digit: k, seg, p0: at(i, x0, y0), p1: at(i, x1, y1), centre });
    }
    if (k < total - 1) {
      // Decimal point: a small band across the gap after this digit, around the
      // baseline (three parallel lines, read as one), because where the dot
      // sits vertically varies between displays.
      const gapEnd = 1 / dw;   // where the next glyph starts, in glyph widths
      lines.push({
        kind: 'dp', digit: k,
        bands: [0.86, 0.95, 1.04].map((gy) => [at(i, 1.04, gy), at(i, gapEnd - 0.04, gy)]),
      });
    }
  }
  // Patch size for each sample along a line: small relative to a stroke.
  const height = (Math.hypot(bl[0] - tl[0], bl[1] - tl[1]) + Math.hypot(br[0] - tr[0], br[1] - tr[1])) / 2;
  const r = Math.max(1, Math.round(height * 0.03));
  return { lines, r, cal: c };
}

/**
 * Precompute a summed-area table of the frame's brightest channel. After this,
 * the average over any rectangle costs four lookups instead of visiting every
 * pixel, which is what makes calibration (thousands of trial boxes on one
 * frame) fast. recognise() and calibrate() call it themselves if needed.
 */
export function prepare(img) {
  if (img.sat) return img;
  const { width: w, height: h, data } = img;
  const ch = img.channels ?? 4;
  const sat = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      const k = (y * w + x) * ch;
      // Brightest channel, not perceived luminance: a deep blue backlight has
      // almost no "luminance" (blue counts 11%), but dark segments are dark in
      // every channel, so max(R,G,B) keeps the contrast for any backlight colour.
      row += ch === 1 ? data[k] : Math.max(data[k], data[k + 1], data[k + 2]);
      sat[(y + 1) * (w + 1) + x + 1] = sat[y * (w + 1) + x + 1] + row;
    }
  }
  return { width: w, height: h, sat };
}

/** Mean of a (2r+1)^2 patch, clipped to the frame. NaN if the centre is off the frame. */
function patch(img, x, y, r) {
  const cx = Math.round(x), cy = Math.round(y);
  if (cx < 0 || cy < 0 || cx >= img.width || cy >= img.height) return NaN;
  const W = img.width + 1;
  const x0 = Math.max(0, cx - r), x1 = Math.min(img.width, cx + r + 1);
  const y0 = Math.max(0, cy - r), y1 = Math.min(img.height, cy + r + 1);
  const s = img.sat;
  return (s[y1 * W + x1] - s[y0 * W + x1] - s[y1 * W + x0] + s[y0 * W + x0]) / ((x1 - x0) * (y1 - y0));
}

/** Walk a line (or each line of a band); return the brightest and darkest patch values. */
function scan(img, line, r) {
  if (line.bands) {
    const parts = line.bands.map(([p0, p1]) => scan(img, { p0, p1 }, r));
    return { hi: Math.max(...parts.map((q) => q.hi)), lo: Math.min(...parts.map((q) => q.lo)) };
  }
  const [x0, y0] = line.p0, [x1, y1] = line.p1;
  const steps = Math.max(8, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / Math.max(1, r)));
  let hi = -Infinity, lo = Infinity, at = 0;
  for (let s = 0; s <= steps; s++) {
    const v = patch(img, x0 + (x1 - x0) * s / steps, y0 + (y1 - y0) * s / steps, r);
    if (Number.isNaN(v)) return { hi: NaN, lo: NaN };
    if (v > hi) hi = v;
    if (v < lo) { lo = v; at = s / steps; }
  }
  return { hi, lo, at };  // at: where along the line the darkest point was
}

const median = (xs) => {
  const s = [...xs].sort((p, q) => p - q);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/**
 * Scan every line and score it. score 1 = as dark a dip as the darkest segment
 * in the frame, 0 = no dip. Relative depth (dip / local background) is what
 * makes lit and unlit frames, and bright and dim corners of one frame,
 * comparable. A line is on above the threshold; a line within `margin` of the
 * threshold is too close to call.
 */
function measure(img, cal) {
  img = prepare(img);
  const { lines, r, cal: c } = geometry(cal, img.width, img.height);
  for (const l of lines) {
    Object.assign(l, scan(img, l, r));
    l.dip = l.hi - l.lo;                       // absolute depth of the darkest point
    l.rel = l.dip / Math.max(1, l.hi);         // relative to local background
  }
  if (lines.some((l) => Number.isNaN(l.hi))) return { inside: false, lines, cal: c };
  const strongest = lines.reduce((best, l) => (l.rel > best.rel ? l : best));
  for (const l of lines) {
    l.score = l.rel / Math.max(strongest.rel, 1e-9);
    l.on = l.score > c.threshold;
    l.margin = Math.abs(l.score - c.threshold);
  }
  return {
    inside: true, lines, cal: c,
    brightness: median(lines.map((l) => l.hi)),
    contrast: strongest.dip,
  };
}

/**
 * Read the display in one frame.
 * img: { width, height, data, channels } (channels 4 = RGBA as from a canvas, 1 = grey).
 * Returns { ok, text, value, reason, brightness, contrast, lines, digits }.
 * Never guesses: any digit pattern we don't recognise makes the frame unreadable.
 */
export function recognise(img, cal) {
  const m = measure(img, cal);
  const { lines, cal: c } = m;
  if (!m.inside) return fail('Reading area is partly outside the picture (hidden digit positions count too)', lines);
  const { brightness, contrast } = m;
  if (contrast < c.minContrast) return fail('Not enough contrast', lines, brightness, contrast);

  const unclear = lines.find((l) => l.margin < c.margin);
  if (unclear) {
    const what = unclear.kind === 'dp' ? 'decimal point' : `segment ${unclear.seg}`;
    return fail(`Digit ${unclear.digit + 1} ${what} is unclear`, lines, brightness, contrast);
  }

  const n = positions(c);
  const digits = [];
  for (let i = 0; i < n; i++) {
    let mask = 0;
    for (const l of lines) if (l.digit === i && l.kind === 'seg' && l.on) mask |= SEG[l.seg];
    const dp = lines.some((l) => l.digit === i && l.kind === 'dp' && l.on);
    digits.push({ mask, char: PATTERNS.get(mask), dp });
  }

  const bad = digits.findIndex((d) => d.char === undefined);
  if (bad >= 0) return fail(`Digit ${bad + 1} isn't a pattern I know`, lines, brightness, contrast, digits);

  // Assemble: blanks are only allowed before the number starts, a minus only
  // as its first character, and at most one decimal point.
  let text = '';
  for (const [i, d] of digits.entries()) {
    if (d.char === ' ') {
      if (text !== '') return fail('Gap inside the number', lines, brightness, contrast, digits);
      if (d.dp) return fail('Decimal point after a blank', lines, brightness, contrast, digits);
      continue;
    }
    if (d.char === '-' && text !== '') return fail('Minus inside the number', lines, brightness, contrast, digits);
    text += d.char;
    if (d.dp && i < n - 1) text += '.';
  }
  if (text === '' || text === '-') return fail('No digits lit', lines, brightness, contrast, digits);
  if ((text.match(/\./g) || []).length > 1) return fail('More than one decimal point', lines, brightness, contrast, digits);
  if (text.endsWith('.')) return fail('Decimal point at the end', lines, brightness, contrast, digits);

  return { ok: true, text, value: Number(text), reason: null, brightness, contrast, lines, digits };
}

function fail(reason, lines, brightness = null, contrast = null, digits = null) {
  return { ok: false, text: null, value: null, reason, brightness, contrast, lines, digits };
}

/**
 * Decides when a reading has settled.
 * A reading is "stable" once the same text has been seen for holdMs and at
 * least minFrames frames. The scale's backlight relights when the weight
 * changes, so a sudden *rise* in brightness also restarts the clock.
 * A couple of unreadable frames (a reflection, a hand) don't break stability.
 *
 * Backlight timing out: the scale relights whenever the number changes, so if
 * a stable reading turns unreadable *because the display went dim*, the number
 * can't have changed. We keep reporting it (held: true) until the light comes
 * back or the frame is readable again.
 */
export class StabilityTracker {
  constructor({ holdMs = 800, minFrames = 3, brightJump = 0.15, maxDropouts = 2, dimDrop = 0.2 } = {}) {
    Object.assign(this, { holdMs, minFrames, brightJump, maxDropouts, dimDrop });
    this.reset();
  }

  reset() {
    this.cand = null;
    this.prevBright = null;
    this.dropouts = 0;
  }

  update(res, t) {
    const jumped = res.brightness != null && this.prevBright != null &&
      res.brightness > this.prevBright * (1 + this.brightJump);
    if (res.brightness != null) this.prevBright = res.brightness;

    if (!res.ok) {
      const c = this.cand;
      const dimmed = c && c.bright != null && res.brightness != null && res.brightness < c.bright * (1 - this.dimDrop);
      if (dimmed && this.report(t).state === 'stable') return { ...this.report(t), held: true };
      if (c && ++this.dropouts <= this.maxDropouts) return this.report(t);
      this.cand = null;
      return { state: 'unreadable', text: null, value: null, reason: res.reason };
    }
    this.dropouts = 0;
    if (!this.cand || this.cand.text !== res.text || jumped) {
      this.cand = { text: res.text, value: res.value, since: t, frames: 0, bright: null };
    }
    this.cand.frames++;
    // Brightest frame of this reading: the "backlight on" level to compare with.
    if (res.brightness != null) this.cand.bright = Math.max(this.cand.bright ?? 0, res.brightness);
    return this.report(t);
  }

  report(t) {
    const c = this.cand;
    const stable = t - c.since >= this.holdMs && c.frames >= this.minFrames;
    return { state: stable ? 'stable' : 'changing', text: c.text, value: c.value, reason: null };
  }
}

// One canonical segment pattern per character (the first listed in PATTERNS).
const CANON = new Map();
for (const [mask, ch] of PATTERNS) if (!CANON.has(ch)) CANON.set(ch, mask);

/** "0.000" in n positions -> per position { mask, dp }, right-aligned. Null if impossible. */
export function expectedMasks(text, n) {
  const cells = [];
  for (const ch of text) {
    if (ch === '.') {
      if (!cells.length || cells[cells.length - 1].dp) return null;
      cells[cells.length - 1].dp = true;
    } else if (CANON.has(ch)) cells.push({ mask: CANON.get(ch), dp: false });
    else return null;
  }
  if (cells.length > n) return null;
  while (cells.length < n) cells.unshift({ mask: 0, dp: false });
  return cells;
}

/**
 * Calibrate against a reading the user tells us is on the display (normally
 * "0.000" after pressing TARE). Starting from their rough box, adjust the box
 * (move, stretch, nudge each corner), the digit width and the lean to make
 * every scan line agree with what it *should* show, by as wide a margin as
 * possible. Knowing the answer is what makes this safe: an unsupervised fit
 * happily lines the grid up to read some other plausible number.
 * Returns { ok, cal, margin, result }; ok only if the fitted box reads the
 * expected text with every segment clear of the threshold. margin is the
 * worst segment's distance from the threshold (bigger = more slack).
 */
const GOOD_ENOUGH = 0.3;  // calibration objective at which every line is comfortably clear

export function calibrate(img, cal, expected) {
  img = prepare(img);
  const start = { ...DEFAULT_CAL, ...cal, quad: cal.quad.map((p) => [...p]) };
  const want = expectedMasks(expected, positions(start));
  if (!want) return { ok: false, cal: start, margin: -Infinity, result: null, reason: 'That reading has more digits than the box' };

  // Worst line's margin (signed: negative = on the wrong side), plus a little of
  // the average so the search has a slope to follow before the worst improves.
  const objective = (c) => {
    const m = measure(img, c);
    if (!m.inside) return -Infinity;
    const margins = m.lines.map((l) => {
      const on = l.kind === 'dp' ? want[l.digit].dp : !!(want[l.digit].mask & SEG[l.seg]);
      return on ? l.score - c.threshold : c.threshold - l.score;
    });
    // Tie-breaker: on lines that should be on, the darkest point should sit at
    // the stroke's expected centre. Without this the fit is under-determined:
    // long scan lines read zero fine from a box that has slid, and then other
    // digits (which light segments zero never does) come out unclear.
    const offs = m.lines
      .filter((l) => l.kind === 'seg' && (want[l.digit].mask & SEG[l.seg]))
      .map((l) => Math.abs(l.at - l.centre));
    const offCentre = offs.length ? offs.reduce((s, v) => s + v, 0) / offs.length : 0;
    const base = Math.min(...margins) + 0.2 * margins.reduce((s, v) => s + v, 0) / margins.length;
    // Two stages in one number: until every line is comfortably clear, only the
    // margins count; after that, only centring does (so it can't buy precision
    // by giving up clarity). The -10 keeps every stage-1 score below stage 2.
    return base < GOOD_ENOUGH ? base - 10 : -offCentre;
  };

  const clone = (c) => ({ ...c, quad: c.quad.map((p) => [...p]) });
  // Moves expressed in the box's own directions (along the digits = u, across = v).
  const moves = (c, k) => {
    const [tl, tr, br, bl] = c.quad;
    const u = [((tr[0] - tl[0]) + (br[0] - bl[0])) / 2, ((tr[1] - tl[1]) + (br[1] - bl[1])) / 2];
    const v = [((bl[0] - tl[0]) + (br[0] - tr[0])) / 2, ((bl[1] - tl[1]) + (br[1] - tr[1])) / 2];
    const shift = (idx, d, f) => (q) => idx.forEach((i) => { q.quad[i][0] += d[0] * f; q.quad[i][1] += d[1] * f; });
    const s = 0.03 * k;
    return [
      shift([0, 1, 2, 3], u, s), shift([0, 1, 2, 3], u, -s),        // slide along
      shift([0, 1, 2, 3], v, s), shift([0, 1, 2, 3], v, -s),        // slide across
      shift([1, 2], u, s), shift([1, 2], u, -s),                    // longer / shorter (right end)
      shift([0, 3], u, -s), shift([0, 3], u, s),                    // longer / shorter (left end)
      shift([3, 2], v, s), shift([3, 2], v, -s),                    // taller / shorter (bottom)
      shift([0, 1], v, -s), shift([0, 1], v, s),                    // taller / shorter (top)
      ...[0, 1, 2, 3].flatMap((i) => [shift([i], u, s), shift([i], u, -s), shift([i], v, s), shift([i], v, -s)]),
      (q) => { q.digitWidth = Math.min(0.9, q.digitWidth + 0.04 * k); },
      (q) => { q.digitWidth = Math.max(0.35, q.digitWidth - 0.04 * k); },
      (q) => { q.skew = Math.min(0.4, q.skew + 0.06 * k); },
      (q) => { q.skew = Math.max(-0.4, q.skew - 0.06 * k); },
    ];
  };

  // A few starting guesses for the two settings people can't judge by eye.
  let best = null, bestScore = -Infinity;
  for (const digitWidth of [0.5, 0.6, 0.7]) {
    for (const skew of [-0.1, 0, 0.1, 0.2]) {
      let c = clone({ ...start, digitWidth, skew });
      let sc = objective(c);
      for (const k of [2, 1, 0.5, 0.25]) {
        for (let pass = 0, improved = true; improved && pass < 25; pass++) {
          improved = false;
          for (const mv of moves(c, k)) {
            const cand = clone(c);
            mv(cand);
            const s = objective(cand);
            if (s > sc + 1e-6) { c = cand; sc = s; improved = true; }
          }
        }
      }
      if (sc > bestScore) { best = c; bestScore = sc; }
    }
  }
  const result = recognise(img, best);
  const ok = result.ok && result.text === expected;
  // Report the worst line's distance from the threshold: how much slack the
  // calibration has before glare or a nudge makes something unclear.
  const margin = Math.min(...result.lines.map((l) => l.margin ?? 0));
  return { ok, cal: best, margin, result };
}
