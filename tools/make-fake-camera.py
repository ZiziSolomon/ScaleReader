"""Turn the fixture photo into a .y4m video Chrome can use as a fake camera.

Usage: python tools/make-fake-camera.py <workdir>   (writes <workdir>/cam.y4m)
"""
import sys
from pathlib import Path
from PIL import Image

out = Path(sys.argv[1]) / 'cam.y4m'
src = Path(__file__).resolve().parent.parent / 'test' / 'fixtures' / 'display-lit-0.000.png'
im = Image.open(src).convert('RGB').resize((1280, 960))
y, cb, cr = im.convert('YCbCr').split()
frame = b'FRAME\n' + y.tobytes() + cb.resize((640, 480)).tobytes() + cr.resize((640, 480)).tobytes()
with open(out, 'wb') as f:
    f.write(b'YUV4MPEG2 W1280 H960 F10:1 Ip A1:1 C420jpeg\n')
    for _ in range(20):
        f.write(frame)
print(out)
