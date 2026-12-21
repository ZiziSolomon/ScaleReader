// Draws synthetic seven-segment displays into greyscale images for tests.
// Deliberately written independently of recognise.js: segments are drawn as
// solid strokes, not as the sample spots the recogniser looks at.

const STROKES = {
  ' ': '', '0': 'abcdef', '1': 'bc', '2': 'abdeg', '3': 'abcdg', '4': 'bcfg',
  '5': 'acdfg', '6': 'acdefg', '7': 'abc', '8': 'abcdefg', '9': 'abcdfg', '-': 'g',
};

/** "0.000" in 5 positions -> [{ch:' '}, {ch:'0', dp:true}, {ch:'0'}, ...] (right-aligned). */
export function layout(text, positions) {
  const cells = [];
  for (const ch of text) {
    if (ch === '.') cells[cells.length - 1].dp = true;
    else cells.push({ ch, dp: false });
  }
  while (cells.length < positions) cells.unshift({ ch: ' ', dp: false });
  return cells;
}

// Small deterministic PRNG so noisy tests are repeatable.
export function rng(seed = 1) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

/**
 * opts: width, height, quad (fractions, display orientation), digits, digitWidth,
 * skew, thick (stroke thickness in glyph heights), bg(x,y) and ink(x,y) as 0-255,
 * ghost (0-1: how visible unlit segments are), noise (+/- amplitude), seed.
 */
export function render(text, opts = {}) {
  const o = {
    width: 400, height: 200, quad: [[0.1, 0.25], [0.9, 0.25], [0.9, 0.75], [0.1, 0.75]],
    digits: 5, digitWidth: 0.7, skew: 0, thick: 0.12,
    bg: () => 200, ink: () => 30, ghost: 0, noise: 0, seed: 1, ...opts,
  };
  const cells = layout(text, o.digits);
  const { width: w, height: h } = o;
  const data = new Uint8Array(w * h);
  const lit = new Uint8Array(w * h);     // 0 = background, 1 = unlit segment, 2 = lit
  const [tl, tr, br, bl] = o.quad.map(([x, y]) => [x * w, y * h]);
  const lerp = (p, q, t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
  const map = (u, v) => lerp(lerp(tl, tr, u), lerp(bl, br, u), v);

  const dw = o.digitWidth, pitch = 1 / (o.digits - 1 + dw), t = o.thick, tx = 0.2;
  const inSeg = (s, gx, gy) => ({
    a: gx > 0.08 && gx < 0.92 && gy < t,
    d: gx > 0.08 && gx < 0.92 && gy > 1 - t,
    g: gx > 0.08 && gx < 0.92 && Math.abs(gy - 0.5) < t / 2,
    f: gx < tx && gy > 0.04 && gy < 0.48, b: gx > 1 - tx && gy > 0.04 && gy < 0.48,
    e: gx < tx && gy > 0.52 && gy < 0.96, c: gx > 1 - tx && gy > 0.52 && gy < 0.96,
  })[s];

  // Forward-map a fine grid of display coordinates onto pixels.
  const qw = Math.hypot(tr[0] - tl[0], tr[1] - tl[1]), qh = Math.hypot(bl[0] - tl[0], bl[1] - tl[1]);
  const nu = Math.ceil(qw * 3), nv = Math.ceil(qh * 3);
  for (let j = 0; j <= nv; j++) {
    const v = j / nv;
    for (let k = 0; k <= nu; k++) {
      const u = k / nu;
      const i = Math.min(o.digits - 1, Math.floor(u / pitch));
      const gx = (u - i * pitch) / (dw * pitch) - o.skew * (0.5 - v);
      let state = 0;
      if (gx >= 0 && gx <= 1) {
        for (const s of 'abcdefg') {
          if (inSeg(s, gx, v)) state = Math.max(state, STROKES[cells[i].ch].includes(s) ? 2 : 1);
        }
      } else if (gx > 1 && i < o.digits - 1) {
        const dpx = 1 + (1 - dw) / (2 * dw);
        if (Math.abs(gx - dpx) < 0.1 && Math.abs(v - 0.94) < 0.06) state = cells[i].dp ? 2 : 1;
      }
      if (!state) continue;
      const [x, y] = map(u, v);
      const idx = Math.round(y) * w + Math.round(x);
      if (Math.round(x) >= 0 && Math.round(x) < w && Math.round(y) >= 0 && Math.round(y) < h) {
        lit[idx] = Math.max(lit[idx], state);
      }
    }
  }

  const rand = rng(o.seed);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const b = o.bg(x, y), ink = o.ink(x, y);
      const s = lit[y * w + x];
      let val = s === 2 ? ink : s === 1 ? b - o.ghost * (b - ink) : b;
      if (o.noise) val += (rand() * 2 - 1) * o.noise;
      data[y * w + x] = Math.max(0, Math.min(255, Math.round(val)));
    }
  }
  return { width: w, height: h, data, channels: 1 };
}
