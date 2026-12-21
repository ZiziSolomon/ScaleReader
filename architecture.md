# ScaleReader architecture

**Purpose:** read a jewellery scale's 7-segment LCD with a phone camera and
show the reading live on a laptop. The scale's USB-C port is charge-only (no
USB device or COM port appears), so the camera is the only way in.

```
phone browser ──HTTPS :8443, POST /api/room/CODE/reading──▶ local.mjs + server.mjs ──SSE /events──▶ laptop browser
 camera → recognise.js                                     on the laptop: rooms + logs     live number, shared log, CSV
                                                           on disk (%LOCALAPPDATA%)       (http://localhost:8744)
```

Runs on the laptop, reachable only on the home network (since 21.xii; it was
a public site, scale.z.tarbwf.com, for its first day). The phone needs HTTPS
for the camera, so `local.mjs` makes a self-signed certificate once with
openssl and serves the phone port over HTTPS; the laptop uses plain HTTP on
localhost, which browsers treat as secure. Windows Firewall admits the phone
port on Private networks only (`tools/firewall-setup.ps1`).

## Where things live

| File | Role |
|---|---|
| `public/recognise.js` | The reader: panel finding, calibration, tracking, decoding, stability. Pure, no DOM: the phone and the tests run the same code. |
| `public/phone.js`, `index.html` | Camera, auto set-up, overlay, tracking, publishing, test recording. |
| `public/laptop.js`, `view.html` | Pairing, live display, shared log (labels, settings), CSV. |
| `public/log.js` | Pure log helpers (new-stable-reading rule, CSV, London timestamps). |
| `public/enhance.js` | High-contrast view of the digits, pure. |
| `server.mjs` | Rooms, auth, validation, limits, SSE, shared log and settings, test-frame recording, static files. No npm dependencies. |
| `local.mjs`, `ScaleReader.cmd` | Home-network launcher: certificate, data folder, both ports, opens the laptop page. |
| `test/` | `node --test`. Synthetic renderer (`render.mjs`) plus real-photo fixtures, including a recorded phone sequence. |
| `tools/` | Browser end-to-end check with a fake camera, frame replay, firewall set-up. |

## How reading works (recognise.js)

1. **Find the display.** `findPanels()` thresholds *blueness* (blue minus the
   larger of red and green) at three levels and keeps every filled,
   display-shaped region (aspect 2–5), ranked by closeness to the real
   panel's 2.9 aspect. All candidates are tried, because the scale's own pale
   blue box is often the biggest blue thing in view.
2. **Place the box from the panel.** `SCALE_LAYOUT` says where the digits sit
   inside the panel (4 visible positions, a hidden tens digit, lean, digit
   width, the minus mark 0.95 pitches left of the leftmost digit, decimal
   point after the units). It was measured by hand on a -10.910 frame,
   because a fit on 0.000 can't pin down lean or width: it produced 10.903
   and 1.0910 on later frames. Auto set-up may only nudge it (3% leash),
   and of the panel's orientations the one that reads the expected text wins.
3. **Scan lines, not spots.** Each segment gets a short line across its
   stroke into clear background. On = a dark dip inside the line (never at
   its ends, where the bezel lives). A lit segment whose dip sits near an end
   or far off-centre is "unclear".
4. **Brightness from unclipped channels.** Phone cameras saturate the blue
   backlight (blue ≈ 245 everywhere), so `chooseMix` drops channels clipped
   over the display and averages the rest.
5. **Relative contrast, per digit.** A dip is measured against its line's
   brightest point and scaled by the strongest stroke in that digit (if it
   has clear strokes) or in the frame: digits fade left to right.
6. **Whole-digit decisions, never guesses.** Each digit takes the pattern
   that best fits all its segments, and only if it fits well and clearly
   beats the next-best character. Otherwise the frame is *unreadable*.
   Zero wrong readings is the bar; unreadable frames are fine.
7. **Tracking.** The phone re-finds the panel every 500 ms and moves the box
   with it (only for a match near the last position and size), so a nudged
   phone keeps reading.
8. **Stability:** same text for the code's *steady* time (default 0.8 s, set
   on the laptop) and ≥3 frames. The backlight relights when the weight
   changes, so a brightness rise restarts the clock, and a stable reading
   that turns unreadable as the display dims is held: unlit reading isn't
   needed on this scale.
9. **Speed:** `prepare()` builds a summed-area table once per frame.

## Server (server.mjs)

- `POST /api/room` gives `{code, token}`. Sending a saved `{code, token}`
  gets the same code back. The phone keeps one code per day unless *New
  code* is tapped. Codes: 6 chars, no 0/O/1/I/L. Only the token holder
  publishes readings; anyone with the code watches and edits the log.
- **Shared log per code:** each new stable reading is logged once (zeros too;
  laptops can hide them). Settings per code: log only on Enter, merge a
  reading within *n* g of the previous automatic entry, steady time (sent to
  the phone in each reply). Rooms last 24 h after the phone's last message.
  Each room is saved as one JSON file (0600), written atomically.
- **Test recording** (phone: *Record test frames*): 60 full frames per Start,
  ≥1.5 s apart, JPEG-checked, with notes (version, set-up, reason), under
  `recordings/`; 2 GB cap, kept 7 days.
- Readings validated (state enum, text digits/point/minus only, crop must be a
  JPEG data URL); body limits; 20 readings/s and 5 log edits/s per room;
  1000 rooms, 5 viewers per room, 30 new codes per address per hour.
- Pages carry a version (hash of the files): script URLs are versioned and
  HTML is never cached, because Android Chrome kept running old scripts.
- Strict CSP; static files read from a fixed list at start-up.

## Decisions and why

- **Local, not hosted** (Zizi, 21.xii): readings shouldn't be viewable from
  the internet. Costs a certificate warning on the phone and the laptop must
  be running; gains privacy, and test frames land straight on the laptop.
- **Recognition on the phone:** only numbers and a 2-second thumbnail cross
  the network.
- **SSE + POST, not WebSockets:** both built in, no library.
- **Log on the server, editable by anyone with the code** (Zizi's choice), so
  any laptop that opens the code sees the same log.
- **Tune on real recorded frames, not screenshots.** Screenshots misled the
  tuning; the recorded phone sequence is now a test fixture.

## Known limits

- The display must be lit to be read (it lights on every change).
- The phone shows a certificate warning, sometimes again later.
- If the laptop's address on the wifi changes, open the new one on the phone
  (the laptop page shows it).
