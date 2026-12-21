// High-contrast view of the display, for people to check readings by eye.
// Pure (no DOM): works on RGBA pixel arrays, so it's testable in Node.

/**
 * 1. Cut out what isn't backlit. The lit panel is strongly blue, and so are
 *    its dark segments (dark *blue*), while the bezel, chrome and table are
 *    not. "Blueness" is blue minus the larger of red and green; pixels well
 *    below the panel's typical blueness are painted white, out of the way.
 *    If too little of the digit region looks backlit (backlight off, or a
 *    display that isn't blue), nothing is cut and the whole region is used.
 * 2. Average of the channels (a camera often clips blue on a blue backlight,
 *    so the brightest channel can't be trusted), then a contrast stretch measured on the backlit pixels only: the
 *    darkest few percent go black, the background white.
 * img: { width, height, data: RGBA }. region: { x0, y0, x1, y1 } in pixels,
 * roughly the digits (used to judge what "backlit" looks like here).
 * Returns a new RGBA Uint8ClampedArray of the same size.
 */
export function enhance(img, region = { x0: 0, y0: 0, x1: img.width, y1: img.height }) {
  const { width: w, height: h, data } = img;
  const n = w * h;
  const val = new Float32Array(n);
  const blue = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const r = data[4 * i], g = data[4 * i + 1], b = data[4 * i + 2];
    val[i] = (r + g + b) / 3;   // a sum, not the brightest channel: a clipped channel can't hide the digits
    blue[i] = b - Math.max(r, g);
  }

  const x0 = Math.max(0, Math.floor(region.x0)), x1 = Math.min(w, Math.ceil(region.x1));
  const y0 = Math.max(0, Math.floor(region.y0)), y1 = Math.min(h, Math.ceil(region.y1));
  const inRegion = [];
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) inRegion.push(y * w + x);

  // What blueness does the backlight have here? The 75th percentile of the
  // digit region: mostly panel background, unaffected by a strip of bezel.
  const blues = inRegion.map((i) => blue[i]).sort((p, q) => p - q);
  const typical = blues[Math.floor(blues.length * 0.75)] ?? 0;
  let lit = null;
  if (typical >= 40) {
    const cut = typical * 0.35;
    lit = new Uint8Array(n);
    let litInRegion = 0;
    for (let i = 0; i < n; i++) lit[i] = blue[i] >= cut ? 1 : 0;
    for (const i of inRegion) litInRegion += lit[i];
    if (litInRegion < inRegion.length * 0.4) lit = null;   // not convincingly backlit: don't cut
  }

  const hist = new Uint32Array(256);
  let count = 0;
  for (const i of inRegion) if (!lit || lit[i]) { hist[Math.round(val[i])]++; count++; }
  const pct = (p) => {
    let acc = 0;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= p * count) return v; }
    return 255;
  };
  const lo = pct(0.03), hi = pct(0.9);   // most of the panel is background: take white well inside it
  const span = Math.max(8, hi - lo);

  const out = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    const g = lit && !lit[i] ? 255 : ((val[i] - lo) / span) * 255;
    out[4 * i] = out[4 * i + 1] = out[4 * i + 2] = g;
    out[4 * i + 3] = 255;
  }
  return out;
}
