"""Dev helper: turn a phone photo of the display into a small test fixture.

Writes <name>.gray (one byte per pixel: the brightest of R, G, B, which is
what the recogniser uses) and <name>.json with its size, cropped to a box
around the display so the fixture stays small enough to commit.

Usage: python test/fixture-tool.py photo.png left top right bottom
"""
import json, sys
from PIL import Image

src, *box = sys.argv[1:]
im = Image.open(src).convert('RGB').crop(tuple(int(v) for v in box))
rgb = im.tobytes()
px = [max(rgb[i:i + 3]) for i in range(0, len(rgb), 3)]
stem = src.rsplit('.', 1)[0]
open(stem + '.gray', 'wb').write(bytes(px))
json.dump({'width': im.width, 'height': im.height, 'source': src, 'crop': [int(v) for v in box]},
          open(stem + '.json', 'w'), indent=1)
print(stem, im.size)
