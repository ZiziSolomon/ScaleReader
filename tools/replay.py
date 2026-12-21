"""Replay recorded test frames through the reader.

usage: python tools/replay.py <folder of NNN-*.jpg + .json> [expected-for-setup]

Each frame is shrunk to the phone's working width (as the phone does) and
read with the set-up it was recorded with; with expected-for-setup, the first
frame is also used to run auto set-up and later frames are read with that.
"""
import json, subprocess, sys, tempfile
from pathlib import Path
from PIL import Image

folder = Path(sys.argv[1]); expected = sys.argv[2] if len(sys.argv) > 2 else None
here = Path(__file__).resolve().parent.parent
frames = []
tmp = Path(tempfile.mkdtemp())
for jpg in sorted(folder.glob('*.jpg')):
    notes = json.loads(jpg.with_suffix('.json').read_text())
    im = Image.open(jpg).convert('RGBA')
    w = notes.get('workWidth') or 960
    if im.width > w: im = im.resize((w, round(im.height * w / im.width)), Image.BILINEAR)
    raw = tmp / (jpg.stem + '.rgba'); raw.write_bytes(im.tobytes())
    frames.append({'name': jpg.name, 'raw': str(raw), 'w': im.width, 'h': im.height, 'notes': notes})
js = r"""
import { readFileSync } from 'node:fs';
import { recognise, autoCalibrate } from '%s';
const { frames, expected } = JSON.parse(readFileSync(0, 'utf8'));
let setup = null;
for (const f of frames) {
  const img = { width: f.w, height: f.h, data: readFileSync(f.raw), channels: 4 };
  if (expected && !setup) {
    const a = autoCalibrate(img, expected);
    console.log('auto set-up on', f.name + ':', a.ok ? `ok, slack ${(a.margin * 100).toFixed(0)}%%` : a.reason);
    if (a.ok) setup = a.cal;
  }
  const cal = setup ?? f.notes.cal;
  const r = cal ? recognise(img, cal) : { reason: 'no set-up recorded' };
  const label = f.notes.label || '?';
  const phone = f.notes.read?.text ?? f.notes.read?.reason ?? '';
  const mark = r.ok ? (label === '?' ? ' ' : r.text === label ? '✓' : '✗') : '·';
  console.log(mark, f.name, 'shows', label.padEnd(8), 'now reads', (r.ok ? r.text : r.reason).padEnd(40), 'phone read', phone);
}
""" % (here / 'public' / 'recognise.js').as_uri()
(tmp / 'run.mjs').write_text(js, encoding='utf-8')
subprocess.run(['node', str(tmp / 'run.mjs')], input=json.dumps({'frames': frames, 'expected': expected}), text=True, check=True)
