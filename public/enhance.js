// High-contrast view of the display, for people to check readings by eye.
// Pure (no DOM): works on RGBA pixel arrays, so it's testable in Node.

/**
 * Brightest channel (so a coloured backlight turns light grey and dark
 * segments stay dark), then a contrast stretch: the darkest few percent go
 * black and the brightest few percent white. The stretch is measured only in
 * `region` (the digits), so a black bezel or bright background around them
 * doesn't wash the digits out.
 * img: { width, height, data: RGBA }. region: { x0, y0, x1, y1 } in pixels.
 * Returns a new RGBA Uint8ClampedArray of the same size.
 */
export function enhance(img, region = { x0: 0, y0: 0, x1: img.width, y1: img.height }) {
  const { width: w, height: h, data } = img;
  const val = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) val[i] = Math.max(data[4 * i], data[4 * i + 1], data[4 * i + 2]);

  const hist = new Uint32Array(256);
  let n = 0;
  const x0 = Math.max(0, Math.floor(region.x0)), x1 = Math.min(w, Math.ceil(region.x1));
  const y0 = Math.max(0, Math.floor(region.y0)), y1 = Math.min(h, Math.ceil(region.y1));
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { hist[val[y * w + x]]++; n++; }
  const pct = (p) => {
    let acc = 0;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= p * n) return v; }
    return 255;
  };
  const lo = pct(0.03), hi = pct(0.9);   // most of the region is background: take white well inside it
  const span = Math.max(8, hi - lo);

  const out = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const g = ((val[i] - lo) / span) * 255;
    out[4 * i] = out[4 * i + 1] = out[4 * i + 2] = g;
    out[4 * i + 3] = 255;
  }
  return out;
}
