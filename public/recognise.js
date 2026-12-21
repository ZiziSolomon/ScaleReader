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
  a: [[0.5, -0.05], [0.5, 0.24], 0.38],
  g: [[0.5, 0.32], [0.5, 0.68], 0.5],
  d: [[0.5, 0.76], [0.5, 1.05], 0.62],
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
  threshold: 0.35,    // share of the strongest dip a segment must reach (real LCDs: faint strokes ~0.5, unlit <0.2)
  mix: [1, 1, 1],
  sign: null,
  dpAfter: null,      // a decimal point that never moves: after this position (k); null = look for it         // where a separate minus sign is (see geometry), or null     // colour channel weights for brightness (chooseMix drops clipped ones)
  minContrast: 12,    // the strongest dip must be at least this (0-255), or unreadable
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
    if (k < total - 1 && c.dpAfter == null) {
      // Decimal point: a small band across the gap after this digit, around the
      // baseline (three parallel lines, read as one), because where the dot
      // sits vertically varies between displays.
      // Only the middle half of the gap: the digits lean, so near the baseline
      // the edges of the gap touch the neighbouring digits' strokes.
      const gap = 1 / dw - 1;  // gap width, in glyph widths
      lines.push({
        kind: 'dp', digit: k,
        bands: [0.86, 0.93, 1.0].map((gy) => [at(i, 1 + gap * 0.25, gy), at(i, 1 + gap * 0.75, gy)]),
      });
    }
  }
  // A separate minus sign (some displays put it in a fixed place, left of all
  // digit positions): one line across it, like segment g's. c.sign is its
  // centre in digit pitches from the leftmost position's centre (null: none).
  if (c.sign != null) {
    const i = -hidden + c.sign;
    lines.push({ kind: 'sign', digit: -1, p0: at(i, 0.5, 0.36), p1: at(i, 0.5, 0.64), centre: 0.5 });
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
export function prepare(img, mix) {
  mix = mix ?? img.mix ?? [1, 1, 1];
  if (img.sat && img.mix && img.mix.every((m, k) => m === mix[k])) return img;
  const { width: w, height: h, data } = img;
  const ch = img.channels ?? 4;
  const wsum = mix[0] + mix[1] + mix[2] || 1;
  const sat = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      const k = (y * w + x) * ch;
      // A weighted average of the channels, not perceived luminance (which
      // counts blue at 11%, so a deep blue backlight has almost none) and not
      // the brightest channel. On a real phone blue was clipped at ~250 for
      // backlight and digits alike, and only green showed the digits; mix
      // (from chooseMix) leaves clipped channels out.
      row += ch === 1 ? data[k] : (mix[0] * data[k] + mix[1] * data[k + 1] + mix[2] * data[k + 2]) / wsum;
      sat[(y + 1) * (w + 1) + x + 1] = sat[y * (w + 1) + x + 1] + row;
    }
  }
  // Keep the raw pixels too: findPanel() needs colour.
  return { width: w, height: h, sat, data, channels: ch, mix };
}

/**
 * Which colour channels carry information over the display? A channel that
 * is near 255 over most of the area (the camera clipped it) can't tell a
 * segment from the backlight, and averaging it in only dilutes the contrast.
 * quad: frame fractions. Returns weights [r, g, b] (1 = use, 0 = leave out).
 */
export function chooseMix(img, quad) {
  const ch = img.channels ?? 4;
  if (ch === 1) return [1, 1, 1];
  const xs = quad.map(([x]) => x * img.width), ys = quad.map(([, y]) => y * img.height);
  const x0 = Math.max(0, Math.floor(Math.min(...xs))), x1 = Math.min(img.width, Math.ceil(Math.max(...xs)));
  const y0 = Math.max(0, Math.floor(Math.min(...ys))), y1 = Math.min(img.height, Math.ceil(Math.max(...ys)));
  const vals = [[], [], []];
  const step = Math.max(1, Math.floor(Math.sqrt(((x1 - x0) * (y1 - y0)) / 4000)));
  for (let y = y0; y < y1; y += step) for (let x = x0; x < x1; x += step) {
    const k = (y * img.width + x) * ch;
    for (let c = 0; c < 3; c++) vals[c].push(img.data[k + c]);
  }
  if (!vals[0].length) return [1, 1, 1];
  const mix = vals.map((v) => { v.sort((a, b) => a - b); return v[Math.floor(v.length * 0.5)] >= 245 ? 0 : 1; });
  return mix.some((m) => m) ? mix : [1, 1, 1];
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

/**
 * Walk a line (or each line of a band). hi = its brightest patch (the local
 * background); lo = its darkest patch *away from the ends*, and at = where
 * that was (0..1). The ends still count as background but can never supply
 * the dip: whatever is beyond a digit (the display's dark bezel, the next
 * digit's stroke) mustn't make a segment look lit.
 */
const END = 0.08;
function scan(img, line, r) {
  if (line.bands) {
    // Decimal-point bands sit in the middle of a gap already: use all of them.
    const parts = line.bands.map(([p0, p1]) => scan(img, { p0, p1, whole: true }, r));
    return { hi: Math.max(...parts.map((q) => q.hi)), lo: Math.min(...parts.map((q) => q.lo)) };
  }
  const [x0, y0] = line.p0, [x1, y1] = line.p1;
  const steps = Math.max(8, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / Math.max(1, r)));
  let hi = -Infinity, lo = Infinity, at = 0;
  for (let s = 0; s <= steps; s++) {
    const v = patch(img, x0 + (x1 - x0) * s / steps, y0 + (y1 - y0) * s / steps, r);
    if (Number.isNaN(v)) return { hi: NaN, lo: NaN };
    if (v > hi) hi = v;
    const t = s / steps;
    if (v < lo && (line.whole || (t >= END && t <= 1 - END))) { lo = v; at = t; }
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
  img = prepare(img, cal.mix ?? DEFAULT_CAL.mix);
  const { lines, r, cal: c } = geometry(cal, img.width, img.height);
  for (const l of lines) {
    Object.assign(l, scan(img, l, r));
    l.dip = l.hi - l.lo;                       // absolute depth of the darkest point
    l.rel = l.dip / Math.max(1, l.hi);         // relative to local background
  }
  if (lines.some((l) => Number.isNaN(l.hi))) return { inside: false, lines, cal: c };
  // The reference dip: the deepest one whose darkest point is *inside* its
  // line. A minimum at the very end of a line comes from something beyond the
  // digit (the display's dark bezel, say) and mustn't set the scale for the
  // real segments: it squashes every score towards the threshold.
  const inner = lines.filter((l) => l.at == null || (l.at > 0.15 && l.at < 0.85));
  const strongest = (inner.length ? inner : lines).reduce((best, l) => (l.rel > best.rel ? l : best));
  // Each digit's segments are scored against that digit's own darkest
  // stroke: viewed at an angle, an LCD's digits fade from one end to the
  // other (half as dark, on a real phone). Only a digit that clearly has
  // strokes (0.4 of the frame's strongest) is judged on its own; a fainter
  // one (a blank position) is judged against the frame, so smudges stay off.
  const ref = new Map();
  for (const l of inner) if (l.kind === 'seg') ref.set(l.digit, Math.max(ref.get(l.digit) ?? 0, l.rel));
  for (const l of lines) {
    const mine = ref.get(l.digit) ?? 0;
    const own = l.kind === 'seg' && mine >= strongest.rel * 0.4 ? mine : strongest.rel;
    l.score = l.rel / Math.max(own, 1e-9);
  }
  // A decimal point is a much smaller mark than a segment, so it dips less.
  // Judge points against the strongest point in the frame instead (displays
  // like this light at most one), with a floor so a frame with no point at
  // all doesn't promote a faint smudge.
  const dpRef = Math.max(0, ...lines.filter((l) => l.kind === 'dp').map((l) => l.score));
  const dpThr = Math.min(c.threshold, Math.max(0.25, dpRef / 2));
  for (const l of lines) {
    l.thr = l.kind === 'dp' ? dpThr : c.threshold;
    l.on = l.score > l.thr;
    l.margin = Math.abs(l.score - l.thr);
    // A lit segment's darkest point should be inside its line, where the
    // stroke is. A dip at the very end may be a *neighbouring* stroke (a box
    // slid sideways makes a 0's edge look like a 1), so it can't count.
    // Likewise a dark point far from where this segment's stroke should
    // cross the line: on a real phone a 0's middle-bar line caught the edge
    // of the stroke above it, and the 0 read as an 8.
    l.edge = l.kind === 'seg' && l.on && (l.at < 0.15 || l.at > 0.85 || Math.abs(l.at - l.centre) > 0.3);
    if (l.edge) l.margin = 0;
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

  // Decide each digit as a whole, not segment by segment. Each known pattern
  // gets a cost: how far each segment's score is on the wrong side of the
  // threshold for that pattern. The best pattern must fit (small cost) and
  // beat every *other* character clearly. So a borderline segment only
  // matters when it decides between characters (0 vs 8 hangs on g alone);
  // a faint bar on a digit nothing else could be is no reason to give up.
  // A lit segment whose dark point is at the end of its line (edge) counts
  // as undecided: it may be the neighbour's stroke.
  const n = positions(c);
  const digits = [];
  for (let k = 0; k < n; k++) {
    const segs = lines.filter((l) => l.digit === k && l.kind === 'seg');
    const score = (l) => (l.edge ? l.thr : l.score);
    const costs = new Map();
    for (const [mask, ch] of PATTERNS) {
      let cost = 0;
      for (const l of segs) {
        const want = (mask & SEG[l.seg]) !== 0;
        cost += want ? Math.max(0, l.thr - score(l)) : Math.max(0, score(l) - l.thr);
      }
      if (!costs.has(ch) || cost < costs.get(ch).cost) costs.set(ch, { cost, mask });
    }
    const ranked = [...costs.entries()].sort((p, q) => p[1].cost - q[1].cost);
    const [[ch, best], [, next]] = ranked;
    const margin = next.cost - best.cost;
    const ok = best.cost <= c.threshold * 0.6 && margin >= c.margin;
    digits.push({ mask: best.mask, char: ok ? ch : undefined, cost: best.cost, margin, dp: false });
  }
  const bad = digits.findIndex((d) => d.char === undefined);
  if (bad >= 0) {
    const d = digits[bad];
    const why = d.cost > c.threshold * 0.6 ? "isn't a pattern I know" : 'is unclear';
    return fail(`Digit ${bad + 1} ${why}`, lines, brightness, contrast, digits);
  }

  // Decimal point: on a display that always shows the same number of
  // decimals, its place is part of the layout and not looked for (a dot is
  // a small mark, and a nearby stroke can outscore it). Otherwise the
  // darkest dot position wins, if it is clearly darker than the next one,
  // and dark enough to be a dot at all.
  if (c.dpAfter != null) digits[c.dpAfter].dp = true;
  const dps = lines.filter((l) => l.kind === 'dp').sort((p, q) => q.score - p.score);
  if (dps.length) {
    const [first, second] = dps;
    const floor = 0.25;
    const runnerUp = second ? second.score : 0;
    if (first.score > floor + c.margin && first.score - runnerUp >= c.margin) digits[first.digit].dp = true;
    else if (first.score > floor - c.margin) return fail(`Digit ${first.digit + 1} decimal point is unclear`, lines, brightness, contrast, digits);
  }

  const signLine = lines.find((l) => l.kind === 'sign');
  if (signLine && signLine.margin < c.margin) return fail('Minus sign is unclear', lines, brightness, contrast, digits);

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
  if (signLine?.on) {
    if (text.startsWith('-')) return fail('Two minus signs', lines, brightness, contrast, digits);
    text = '-' + text;
  }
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

/**
 * Fit the box to frames whose readings are known. img and expected may be
 * arrays (several frames from the same phone position, all of which must
 * read correctly): more, and more varied, readings pin the layout down far
 * better than zero alone, which never lights the middle bar.
 */
export function calibrate(img, cal, expected, { starts, keepShape = false, leashFrac = 0.2 } = {}) {
  const start = { ...DEFAULT_CAL, ...cal, quad: cal.quad.map((p) => [...p]) };
  const imgs = (Array.isArray(img) ? img : [img]).map((im) => prepare(im, start.mix));
  const texts = Array.isArray(expected) ? expected : [expected];
  // With a separate sign line, a leading minus is the sign, not a digit.
  const split = (t) => (start.sign != null && t.startsWith('-') ? [true, t.slice(1)] : [false, t]);
  const wants = texts.map((t) => {
    const [neg, rest] = split(t);
    const masks = expectedMasks(rest, positions(start));
    return masks && { neg, masks };
  });
  if (wants.some((w) => !w)) return { ok: false, cal: start, margin: -Infinity, result: null, reason: 'That reading has more digits than the box' };
  img = imgs[0];

  // Worst line's margin (signed: negative = on the wrong side), plus a little of
  // the average so the search has a slope to follow before the worst improves.
  // The box may only move so far from where it started. Without a leash the
  // search can contort the box until a 0 reads as the expected 1: knowing the
  // answer doesn't help if the fit is free to manufacture it.
  const px = (q) => q.map(([x, y]) => [x * img.width, y * img.height]);
  const startPx = px(start.quad);
  const side = Math.max(...startPx.map((p, i) => Math.hypot(p[0] - startPx[(i + 1) % 4][0], p[1] - startPx[(i + 1) % 4][1])));
  const leash = leashFrac * side;
  const scoreOne = (c, im, want) => {
    const m = measure(im, c);
    if (!m.inside) return null;
    const margins = m.lines.map((l) => {
      const on = l.kind === 'sign' ? want.neg : l.kind === 'dp' ? want.masks[l.digit].dp : !!(want.masks[l.digit].mask & SEG[l.seg]);
      if (on && l.edge) return -0.1;           // lit only at its end: not convincing
      return on ? l.score - l.thr : l.thr - l.score;
    });
    // Tie-breaker: on lines that should be on, the darkest point should sit at
    // the stroke's expected centre. Without this the fit is under-determined:
    // long scan lines read zero fine from a box that has slid, and then other
    // digits (which light segments zero never does) come out unclear.
    const offs = m.lines
      .filter((l) => l.kind === 'seg' && (want.masks[l.digit].mask & SEG[l.seg]))
      .map((l) => Math.abs(l.at - l.centre));
    return {
      base: Math.min(...margins) + 0.2 * margins.reduce((s, v) => s + v, 0) / margins.length,
      off: offs.length ? offs.reduce((s, v) => s + v, 0) / offs.length : 0,
    };
  };
  const objective = (c) => {
    if (px(c.quad).some((p, i) => Math.hypot(p[0] - startPx[i][0], p[1] - startPx[i][1]) > leash)) return -Infinity;
    let base = Infinity, off = 0;
    for (let f = 0; f < imgs.length; f++) {
      const r = scoreOne(c, imgs[f], wants[f]);
      if (!r) return -Infinity;
      base = Math.min(base, r.base);
      off += r.off / imgs.length;
    }
    // Two stages in one number: until every line is comfortably clear, only the
    // margins count; after that, only centring does (so it can't buy precision
    // by giving up clarity). The -10 keeps every stage-1 score below stage 2.
    return base < GOOD_ENOUGH ? base - 10 : -off;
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
      // Digit width and lean: left alone when a measured layout supplies them
      // (zero can't pin them down: it never lights the middle bar).
      ...(keepShape ? [] : [
        (q) => { q.digitWidth = Math.min(0.85, q.digitWidth + 0.04 * k); },
        (q) => { q.digitWidth = Math.max(0.45, q.digitWidth - 0.04 * k); },
        (q) => { q.skew = Math.min(0.4, q.skew + 0.06 * k); },
        (q) => { q.skew = Math.max(-0.4, q.skew - 0.06 * k); },
      ]),
    ];
  };

  // A few starting guesses for the two settings people can't judge by eye
  // (or just the known ones, when the caller has them).
  starts ??= [0.5, 0.6, 0.7].flatMap((dw) => [-0.1, 0, 0.1, 0.2].map((sk) => [dw, sk]));
  let best = clone(start), bestScore = -Infinity;
  for (const [digitWidth, skew] of starts) {
    {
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
  const results = imgs.map((im) => recognise(im, best));
  const ok = results.every((r, f) => r.ok && r.text === texts[f]);
  // Report the worst line's distance from the threshold: how much slack the
  // calibration has before glare or a nudge makes something unclear.
  // Digits are decided as wholes, so the closest call is the smallest gap
  // between a digit's best pattern and its runner-up (and the minus sign's
  // distance from its threshold).
  const margin = Math.min(...results.flatMap((r) => [
    ...(r.digits ?? []).map((d) => d.margin ?? 0),
    ...r.lines.filter((l) => l.kind === 'sign').map((l) => l.margin),
  ]));
  const result = results.find((r, f) => !(r.ok && r.text === texts[f])) ?? results[0];
  return { ok, cal: best, margin, result, results };
}

/**
 * Find the lit display panel: the largest strongly-blue region in the frame.
 * "Blueness" is blue minus the larger of red and green, so a bright blue
 * backlight scores high while white, grey and chrome score near zero, and a
 * paler blue object (the scale's box) scores much lower than the panel.
 * Works on a downscaled grid for speed. Returns the region's four corners as
 * frame fractions (in no particular display order) and its pixel area, or
 * null if nothing plausible is found.
 * img: RGBA { width, height, data } (a camera frame, not prepare()d).
 */
export function findPanel(img, opts) {
  return findPanels(img, opts)[0] ?? null;
}

/**
 * Every blue region that could be the lit display, most display-like first.
 * The scale's own box can be in view and is bluer than the display, so no
 * single cut-off works: regions are collected at three (relative to the
 * bluest pixels in view), and kept if they fill their outline and are
 * display-shaped (2-5 times as long as tall). Ranked by how close their
 * proportions are to the display's, then size. Returns [{ quad, fill, aspect }].
 */
export function findPanels(img, { gridWidth = 320, aspect: want = 2.9 } = {}) {
  const step = Math.max(1, Math.floor(img.width / gridWidth));
  const gw = Math.floor(img.width / step), gh = Math.floor(img.height / step);
  const blue = new Float32Array(gw * gh);
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      const k = ((y * step) * img.width + x * step) * (img.channels ?? 4);
      const d = img.data;
      blue[y * gw + x] = d[k + 2] - Math.max(d[k], d[k + 1]);
    }
  }
  const sorted = Float32Array.from(blue).sort();
  const top = sorted[Math.floor(sorted.length * 0.995)];
  if (top < 60) return [];                        // nothing vividly blue in view

  const area = (q) => Math.abs(q.reduce((acc, p, i) => {
    const r = q[(i + 1) % q.length];
    return acc + p[0] * r[1] - r[0] * p[1];
  }, 0)) / 2;
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const found = [];
  for (const frac of [0.65, 0.45, 0.3]) {
    const thr = Math.max(40, top * frac);
    const label = new Int32Array(gw * gh);
    let next = 0;
    const stack = [];
    for (let s0 = 0; s0 < gw * gh; s0++) {
      if (label[s0] || blue[s0] < thr) continue;
      next++;
      const pts = [];
      label[s0] = next;
      stack.push(s0);
      while (stack.length) {
        const p = stack.pop();
        const x = p % gw, y = (p - x) / gw;
        pts.push(x, y);
        for (const q of [x > 0 ? p - 1 : -1, x < gw - 1 ? p + 1 : -1, y > 0 ? p - gw : -1, y < gh - 1 ? p + gw : -1]) {
          if (q >= 0 && !label[q] && blue[q] >= thr) { label[q] = next; stack.push(q); }
        }
      }
      const n = pts.length / 2;
      if (n < gw * gh * 0.003) continue;          // too small to read
      // Corners: extreme points along the diagonals (suits a panel roughly
      // square-on) or the axes (one turned ~45 degrees); keep the larger.
      const extremes = (f) => {
        let lo = Infinity, hi = -Infinity, pl, ph;
        for (let i = 0; i < pts.length; i += 2) {
          const v = f(pts[i], pts[i + 1]);
          if (v < lo) { lo = v; pl = [pts[i], pts[i + 1]]; }
          if (v > hi) { hi = v; ph = [pts[i], pts[i + 1]]; }
        }
        return [pl, ph];
      };
      const [a0, a1] = extremes((x, y) => x + y), [d0, d1] = extremes((x, y) => x - y);
      const diag = [a0, d1, a1, d0];
      const [x0, x1] = extremes((x) => x), [y0, y1] = extremes((x, y) => y);
      const axis = [y0, x1, y1, x0];
      const quad = area(diag) >= area(axis) ? diag : axis;
      const fill = n / Math.max(1, area(quad));   // a panel fills its outline (digits are small holes)
      const sideA = (dist(quad[0], quad[1]) + dist(quad[2], quad[3])) / 2;
      const sideB = (dist(quad[1], quad[2]) + dist(quad[3], quad[0])) / 2;
      const aspect = Math.max(sideA, sideB) / Math.max(1, Math.min(sideA, sideB));
      if (fill < 0.6 || aspect < 2 || aspect > 5) continue;
      const frameQuad = quad.map(([x, y]) => [((x + 0.5) * step) / img.width, ((y + 0.5) * step) / img.height]);
      // The same region found at another cut-off: keep one.
      const c = frameQuad.reduce((m, [x, y]) => [m[0] + x / 4, m[1] + y / 4], [0, 0]);
      const twin = found.find((f) => dist(f.centre, c) < 0.03 && Math.abs(Math.log(f.n / n)) < 0.3);
      if (twin) continue;
      found.push({ quad: frameQuad, fill, aspect, n, centre: c });
    }
  }
  const score = (f) => Math.abs(Math.log(f.aspect / want)) - 0.1 * Math.log(f.n);
  return found.sort((p, q) => score(p) - score(q)).map(({ quad, fill, aspect }) => ({ quad, fill, aspect }));
}

/**
 * Where the digits sit inside the lit panel, for the scale this was built for
 * (a BOLIDA jewellery scale: blue backlight, 0.000 at zero, a tens digit from
 * 10 g). Measured on 21.xii from a photo by brightness profiles, not by a fit.
 * panelUV: the digit box's corners as (along, across) fractions of the panel,
 * in display order (top-left of the first visible digit, clockwise).
 */
export const SCALE_LAYOUT = Object.freeze({
  // Measured by hand (21.xii) on a real phone's frame of -10.910, where every
  // position and the minus are lit, then checked on 36 recorded frames.
  panelUV: [[0.374, 0.289], [0.938, 0.280], [0.937, 0.965], [0.364, 0.988]],
  digits: 4, hidden: 1, digitWidth: 0.62, skew: 0.1,
  sign: -0.95,     // the minus: 0.95 pitches left of the tens position
  dpAfter: 1,      // always three decimals: the point follows the units digit
})

/**
 * Set up with no dragging: find the lit panel, place the digit box from the
 * layout, and fine-tune against the reading the scale shows (normally 0.000
 * after TARE). The panel's corners don't say which way up the display is, so
 * each orientation with the digits along the long side is tried; the reading
 * decides (upside down, 0.000 has its decimal point in the wrong place).
 * img: an RGBA camera frame (colour is needed to find the panel).
 */
export function autoCalibrate(img, expected, layout = SCALE_LAYOUT) {
  img = prepare(img);
  const panels = findPanels(img).slice(0, 6);
  if (!panels.length) return { ok: false, reason: "Can't see the lit blue display. Press TARE so it lights up, and get all of it in view." };
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  let best = null;
  // Every candidate region is tried; the display is the one that reads.
  for (const panel of panels) {
  const P = panel.quad.map(([x, y]) => [x * img.width, y * img.height]);
  for (let k = 0; k < 4; k++) {
    const disp = [0, 1, 2, 3].map((j) => panel.quad[(k + j) % 4]);
    const dpx = [0, 1, 2, 3].map((j) => P[(k + j) % 4]);
    if (dist(dpx[0], dpx[1]) < dist(dpx[1], dpx[2])) continue;   // digits run along the long side
    const quad = layout.panelUV.map(([u, v]) => lerp(lerp(disp[0], disp[1], u), lerp(disp[3], disp[2], u), v));
    const start = {
      quad, mix: chooseMix(img, panel.quad), digits: layout.digits, hidden: layout.hidden,
      digitWidth: layout.digitWidth, skew: layout.skew, sign: layout.sign ?? null, dpAfter: layout.dpAfter ?? null,
    };
    const r = calibrate(img, start, expected, { starts: [[layout.digitWidth, layout.skew]], keepShape: true, leashFrac: 0.03 });
    const cand = { ...r, panel: disp };
    if (!best || (cand.ok && !best.ok) || (cand.ok === best.ok && cand.margin > best.margin)) best = cand;
  }
  }
  if (!best) return { ok: false, reason: 'The blue area found is not display-shaped. Get the whole display in view.' };
  if (best.ok) best.cal = { ...best.cal, track: trackingFor(best.cal, best.panel) };
  if (!best.ok) {
    best.reason = `Found the display but couldn't read ${expected} on it (${best.result?.reason ?? best.result?.text ?? 'no reading'}). Check it shows ${expected}, hold the phone steadier or closer.`;
  }
  return best;
}

// ---------- tracking: keep the box on the display when the phone shifts ----------

/** Where pt sits in quad P's own (u, v) coordinates: the inverse of lerp-of-lerps. */
function inverseBilinear(P, pt) {
  const map = (u, v) => lerp(lerp(P[0], P[1], u), lerp(P[3], P[2], u), v);
  let u = 0.5, v = 0.5;
  for (let it = 0; it < 30; it++) {
    const m = map(u, v), e = 1e-4;
    const du = map(u + e, v), dv = map(u, v + e);
    const a = (du[0] - m[0]) / e, b = (dv[0] - m[0]) / e, c = (du[1] - m[1]) / e, d = (dv[1] - m[1]) / e;
    const det = a * d - b * c;
    if (!det) break;
    const rx = pt[0] - m[0], ry = pt[1] - m[1];
    u += (d * rx - b * ry) / det;
    v += (-c * rx + a * ry) / det;
  }
  return [u, v];
}

/** Remember the box relative to the lit panel it was set up on. */
export function trackingFor(cal, panel) {
  return { panel, uv: cal.quad.map((p) => inverseBilinear(panel, p)) };
}

/**
 * Move the box with the display. Finds the lit panel again (it is large and
 * easy to find, unlike the digits) and re-places the box at the same spot
 * within it. Only a panel near the last one and of a similar size counts,
 * so a blue box elsewhere in view can't drag it away. Unlit display or no
 * match: the box stays where it was. Coordinates are frame fractions, so a
 * frame of any size works. Returns a new cal, or the same one.
 */
export function track(img, cal, { maxMove = 0.15 } = {}) {
  const t = cal.track;
  if (!t) return cal;
  const prev = t.panel;
  const centre = (q) => q.reduce((m, [x, y]) => [m[0] + x / 4, m[1] + y / 4], [0, 0]);
  const size = (q) => Math.hypot(q[0][0] - q[2][0], q[0][1] - q[2][1]);
  const pc = centre(prev), ps = size(prev);
  let best = null;
  for (const cand of findPanels(img)) {
    // Corner order: the rotation of this quad closest to the last panel.
    let q = null, err = Infinity;
    for (let k = 0; k < 4; k++) {
      const r = [0, 1, 2, 3].map((j) => cand.quad[(k + j) % 4]);
      const e = r.reduce((s, p, j) => s + Math.hypot(p[0] - prev[j][0], p[1] - prev[j][1]), 0);
      if (e < err) { err = e; q = r; }
    }
    const moved = Math.hypot(centre(q)[0] - pc[0], centre(q)[1] - pc[1]);
    const ratio = size(q) / ps;
    if (moved > maxMove || ratio < 0.8 || ratio > 1.25) continue;
    if (!best || err < best.err) best = { q, err };
  }
  if (!best) return cal;
  const quad = t.uv.map(([u, v]) => lerp(lerp(best.q[0], best.q[1], u), lerp(best.q[3], best.q[2], u), v));
  return { ...cal, quad, track: { ...t, panel: best.q } };
}
