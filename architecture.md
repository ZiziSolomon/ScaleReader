# ScaleReader architecture

**Purpose:** read a jewellery scale's 7-segment LCD with a phone camera and
show the reading live on a laptop. The scale's USB-C port is charge-only (no
USB device or COM port appears), so the camera is the only way in.

```
phone browser ──POST /api/room/CODE/reading──▶ server.mjs ──SSE /events──▶ laptop browser
 camera → recognise.js                          rooms in memory              live number, log, CSV
```

## Where things live

| File | Role |
|---|---|
| `public/recognise.js` | The reader. Pure functions, no DOM: the phone and the tests run the same code. |
| `public/phone.js`, `index.html` | Camera, draggable box, overlay, calibration, publishing. |
| `public/laptop.js`, `view.html` | Pairing by code, live display, auto-log, CSV. |
| `public/log.js` | Pure log helpers (auto-log rule, CSV, London timestamps). |
| `public/enhance.js` | High-contrast view of the digits (phone and laptop), pure. |
| `server.mjs` | Relay: rooms, auth, validation, limits, SSE, static files. No npm dependencies. |
| `test/` | `node --test`. Synthetic renderer (`render.mjs`) plus a real photo fixture. |
| `tools/` | Browser end-to-end check with a fake camera (dev only). |

## How reading works (recognise.js)

0. **Auto set-up (the normal path).** `findPanel()` finds the lit display:
   the largest region of strong *blueness* (blue minus the larger of red and
   green), which picks the backlit panel over the pale blue box beside it.
   `SCALE_LAYOUT` says where the digits sit inside the panel, measured once
   from a photo by brightness profiles (a fit on 0.000 gave an implausible
   shape). Of the panel's four orientations, those with the digits along the
   long side are each calibrated; the one that reads the expected text wins,
   which also settles which way up the phone is.

1. **The box.** The user drags four corners onto the digits, numbered in the
   *display's* own orientation (1 = top-left of the first digit position). A
   bilinear map of the unit square through the box handles a sideways phone
   and mild perspective. Digit positions are evenly spaced; `digitWidth` is
   the glyph's share of the pitch and `skew` is the italic lean.
2. **Scan lines, not spots.** Each segment gets a short line that crosses its
   stroke and runs on into clear background both sides. Segment on = a dark
   dip somewhere on the line. Spot sampling was tried first and needed
   near-pixel-perfect boxes on the real photo; lines tolerate a box that's off.
3. **Brightness = max(R, G, B).** The scale's backlight is deep blue, which
   standard luminance weights at 11%; dark segments are dark in every channel.
4. **Local, relative contrast.** A line's dip is measured against its own
   brightest point and compared with the strongest dip in the frame, so
   backlight on/off and uneven light don't matter.
5. **Dips come from inside a line.** A line's ends count as background but
   never as its dark point, and a lit segment whose darkest point is near an
   end is "unclear". Both came from the real photo: the display's black bezel
   sits ~10 px below the digits, and a box slid sideways can make the edge of
   a 0 look like a 1. Decimal points are judged against the strongest point
   in the frame (a dot dips far less than a segment), and the segment
   threshold is 0.35 because this LCD's bottom strokes are faint (~0.5).
6. **Never guess.** A segment within `margin` of the threshold, an unknown
   pattern, a gap inside the number, two decimal points: all make the frame
   *unreadable*, not a best guess.
7. **Calibration is supervised and leashed.** With the scale showing a known reading
   (0.000 after TARE), `calibrate()` searches box position/size/corners,
   digit width and lean to make every line agree with what it should show.
   Stage 1 maximises the worst margin; once every line is comfortably clear,
   stage 2 centres the strokes on the lines (otherwise the fit is
   under-determined and digits other than 0 come out unclear). An
   *unsupervised* fit was tried and removed: it confidently read "1" for 0.000.
   Even supervised, a free search could contort the box until a 0 read as an
   expected 1, so no corner may move more than 20% of the box size.
8. **Speed:** `prepare()` builds a summed-area table once per frame, so any
   patch mean is four lookups. Calibration is ~0.4 s on a laptop.
9. **Stability:** same text for ≥0.8 s and ≥3 frames. The backlight relights
   when the weight changes, so a brightness *rise* restarts the clock; a
   couple of unreadable frames are tolerated. The same fact means a stable
   reading that turns unreadable as the display *dims* can't have changed, so
   it is held (`held: true`) rather than dropped. Unlit reading is therefore
   not needed on this scale.
10. **Hidden positions:** the tens digit is blank at zero, and you can't drag
   a corner onto a digit you can't see. The box goes round the digits visible
   at zero; `hidden` extra positions are extrapolated to its left.

## Server (server.mjs)

- `POST /api/room` → `{code, token}`; sending a saved `{code, token}` resumes.
  Codes: 6 chars, no 0/O/1/I/L. Only the token holder can publish; anyone
  with the code can watch (acceptable for weights).
- Readings validated (`state` enum, `text` digits/point/minus only, crop must
  be a JPEG data URL), ≤64 KB, ≤20/s per room. ≤200 rooms, ≤5 viewers per
  room, ≤30 new codes per address per hour (X-Forwarded-For trusted only from
  localhost, i.e. Caddy). Rooms expire 2 h after the phone's last message.
- Nothing on disk. Restart = phones silently get a new code.
- Strict CSP; static files read from a fixed list at start-up (no path joins).

## Decisions and why

- **Recognition on the phone**, not the server: only numbers and a 2-second
  thumbnail cross the network, and the shared 1 GB server does almost nothing.
- **SSE + POST, not WebSockets:** both built in, no library, no upgrade through
  Caddy. The laptop only needs server→browser.
- **The log lives in the laptop's localStorage.** No server state to back up.

## Known limits

- Calibration from a rough box works for about 60 of 81 trial boxes on the real
  photo (edges up to 25 px off). Boxes that run into the black bezel are the
  usual failure.
- Only one real photo so far (zero, backlit). Non-zero readings (especially
  ones lighting segment g: 2–6, 8, 9) are tested only on synthetic images
  until the real-phone test.
- If the phone moves after calibration, readings become unreadable (not
  wrong, as far as tested); recalibrate.
