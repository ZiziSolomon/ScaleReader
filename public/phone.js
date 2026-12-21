// Phone page: camera -> recogniser -> relay. See architecture.md.
import { DEFAULT_CAL, recognise, calibrate, autoCalibrate, chooseMix, prepare, track as followDisplay, StabilityTracker } from './recognise.js';
import { enhance } from './enhance.js';

const $ = (id) => document.getElementById(id);
const video = $('video'), overlay = $('overlay'), octx = overlay.getContext('2d');
// Off-screen canvas the frames are read from. Capped width keeps it quick.
const work = document.createElement('canvas');
const wctx = work.getContext('2d', { willReadFrequently: true });
const MAX_WORK_WIDTH = 960;
const FRAME_MS = 100;          // ~10 readings a second at most
const CROP_EVERY_MS = 2000;    // picture of the display for the laptop
const HEARTBEAT_MS = 1000;     // resend an unchanged reading this often

// ---------- calibration (kept on this phone) ----------

function loadCal() {
  try {
    const c = JSON.parse(localStorage.getItem('sr.cal'));
    // Keep only what set-up decided; thresholds come from the current code,
    // so a fix to them reaches phones that set up before it.
    if (c && Array.isArray(c.quad) && c.quad.length === 4) {
      const keep = ['quad', 'digits', 'hidden', 'digitWidth', 'skew', 'mix', 'sign', 'dpAfter', 'track', 'calibrated'];
      return { ...DEFAULT_CAL, ...Object.fromEntries(keep.filter((k) => k in c).map((k) => [k, c[k]])) };
    }
  } catch { /* fall through */ }
  // hidden: 1 suits the scale this was built for (4 digits at zero, a tens
  // digit appears from 10 g); changeable under More settings.
  return { ...DEFAULT_CAL, hidden: 1, quad: DEFAULT_CAL.quad.map((p) => [...p]), calibrated: false };
}
let cal = loadCal();
const saveCal = () => localStorage.setItem('sr.cal', JSON.stringify(cal));
$('digits').value = cal.digits;
$('hidden').value = cal.hidden ?? 0;
$('expected').value = localStorage.getItem('sr.expected') || '0.000';
showCalStatus(cal.calibrated ? 'Calibrated. Recalibrate if you move the phone.' : 'Not calibrated yet.', cal.calibrated ? 'good' : '');

function showCalStatus(text, kind = '') {
  const el = $('calStatus');
  el.textContent = text;
  el.className = `status ${kind}`;
}

// ---------- pairing ----------

let room = null;

// One code per phone per day (London date), unless "New code" is tapped. If
// the server has forgotten the code (restart, idle), it gives the same one back.
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());

async function ensureRoom() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem('sr.room')); } catch { /* none */ }
  if (saved && saved.day !== today()) saved = null;
  const res = await fetch('/api/room', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(saved || {}),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || `Server said ${res.status}`);
  room = body;
  localStorage.setItem('sr.room', JSON.stringify({ code: room.code, token: room.token, day: today() }));
  $('code').textContent = `${room.code.slice(0, 3)} ${room.code.slice(3)}`;
  $('url').textContent = `${location.host}/view`;
  setViewers(room.viewers);
  $('recBox').hidden = !room.record;
}

function setViewers(n) {
  const el = $('viewers');
  el.textContent = n ? `Laptop connected${n > 1 ? ` (${n})` : ''}` : 'Laptop not connected';
  el.classList.toggle('good', !!n);
}

ensureRoom().catch((e) => { $('code').textContent = 'offline'; $('viewers').textContent = e.message; });

$('newCode').addEventListener('click', () => {
  localStorage.removeItem('sr.room');
  room = null;
  ensureRoom().catch((e) => { $('code').textContent = 'offline'; $('viewers').textContent = e.message; });
});

// ---------- publishing ----------
// One request in flight at a time; if readings arrive faster, only the newest
// waits. Unchanged readings are re-sent once a second as a heartbeat, so the
// laptop can tell the phone is still there.

let inflight = false, pending = null, lastKey = '', lastSentAt = 0, lastCropAt = 0;

function publish(msg) {
  const now = performance.now();
  const key = `${msg.state}|${msg.text}`;
  const wantCrop = now - lastCropAt > CROP_EVERY_MS;
  if (key === lastKey && now - lastSentAt < HEARTBEAT_MS && !wantCrop) return;
  if (wantCrop) {
    const crop = makeCrop();
    if (crop) { msg.crop = crop; lastCropAt = now; }
  }
  lastKey = key;
  lastSentAt = now;
  pending = msg;
  pump();
}

async function pump() {
  if (inflight || !pending || !room) return;
  const body = pending;
  pending = null;
  inflight = true;
  try {
    const res = await fetch(`/api/room/${room.code}/reading`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${room.token}` },
      body: JSON.stringify(body),
    });
    if (res.status === 404) {
      // Server restarted or the room expired: ask for the same code back.
      await ensureRoom();
    } else if (res.status === 403) {
      // Someone else holds this code now: a fresh one.
      localStorage.removeItem('sr.room');
      await ensureRoom();
    } else if (res.ok) {
      const r = await res.json();
      setViewers(r.viewers);
      // How long counts as steady is set from the laptop, for the whole code.
      if (Number.isFinite(r.steadyMs)) tracker.holdMs = r.steadyMs;
    }
  } catch {
    $('viewers').textContent = 'No connection';
    $('viewers').classList.remove('good');
  } finally {
    inflight = false;
    if (pending) pump();
  }
}

// An upright picture of the digits (hidden positions included), drawn into
// cropCanvas. Sent to the laptop every few seconds, and shown on the phone in
// high contrast. Returns the digit region within the canvas, or null.
const cropCanvas = document.createElement('canvas');
function renderCrop(maxWidth = 320) {
  if (!video.videoWidth) return null;
  const W = video.videoWidth, H = video.videoHeight;
  let [tl, tr, br, bl] = cal.quad.map(([x, y]) => [x * W, y * H]);
  const along = [(tr[0] - tl[0] + br[0] - bl[0]) / 2, (tr[1] - tl[1] + br[1] - bl[1]) / 2];
  // Stretch the left edge over the hidden positions (one digit pitch each)
  // and, when the display has one, the minus sign further left.
  const leftPitches = (cal.hidden ?? 0) + (cal.sign != null ? Math.max(0, -cal.sign) + 0.3 : 0);
  const ext = leftPitches / (cal.digits - 1 + cal.digitWidth);
  tl = [tl[0] - along[0] * ext, tl[1] - along[1] * ext];
  bl = [bl[0] - along[0] * ext, bl[1] - along[1] * ext];
  const len = Math.hypot(...along) * (1 + ext);
  const across = [(bl[0] - tl[0] + br[0] - tr[0]) / 2, (bl[1] - tl[1] + br[1] - tr[1]) / 2];
  const hgt = Math.hypot(...across);
  if (len < 4 || hgt < 4) return null;
  const angle = Math.atan2(along[1], along[0]);
  const centre = [(tl[0] + tr[0] + br[0] + bl[0]) / 4, (tl[1] + tr[1] + br[1] + bl[1]) / 4];
  // Margin round the digits: 25% each side along, 40% across.
  const scale = Math.min(1, maxWidth / (len * 1.5));
  cropCanvas.width = Math.round(len * 1.5 * scale);
  cropCanvas.height = Math.round(hgt * 1.8 * scale);
  const c = cropCanvas.getContext('2d', { willReadFrequently: true });
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.translate(cropCanvas.width / 2, cropCanvas.height / 2);
  c.scale(scale, scale);
  c.rotate(-angle);
  c.drawImage(video, -centre[0], -centre[1]);
  const w = cropCanvas.width, h = cropCanvas.height;
  return { x0: w * (0.5 - 1 / 3), x1: w * (0.5 + 1 / 3), y0: h * (0.5 - 0.5 / 1.8), y1: h * (0.5 + 0.5 / 1.8) };
}

function makeCrop() {
  return renderCrop() ? cropCanvas.toDataURL('image/jpeg', 0.6) : null;
}

// High-contrast view of the digits on the phone, a few times a second.
const preview = $('preview'), pctx = preview.getContext('2d');
function drawPreview() {
  const region = renderCrop(480);
  if (!region) return;
  const w = cropCanvas.width, h = cropCanvas.height;
  const id = cropCanvas.getContext('2d').getImageData(0, 0, w, h);
  if (preview.width !== w || preview.height !== h) { preview.width = w; preview.height = h; }
  pctx.putImageData(new ImageData(enhance(id, region), w, h), 0, 0);
  $('previewBox').hidden = false;
}

// ---------- camera ----------

let track = null, wakeLock = null;

$('start').addEventListener('click', async () => {
  $('camError').hidden = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    video.srcObject = stream;
    await video.play();
    track = stream.getVideoTracks()[0];
    const caps = track.getCapabilities?.() || {};
    $('torch').hidden = !caps.torch;
    $('intro').hidden = true;
    for (const id of ['stage', 'readout', 'setup']) $(id).hidden = false;
    keepAwake();
    requestAnimationFrame(sizeOverlay);
    tick();
  } catch (e) {
    $('camError').hidden = false;
    $('camError').textContent = e.name === 'NotAllowedError'
      ? 'Camera permission was refused. Allow it in the browser settings and try again.'
      : `Couldn't start the camera: ${e.message}`;
  }
});

// The phone going to sleep would stop the camera, so ask it to stay awake.
async function keepAwake() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* not supported */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && track) keepAwake();
});

let torchOn = false;
$('torch').addEventListener('click', async () => {
  torchOn = !torchOn;
  try { await track.applyConstraints({ advanced: [{ torch: torchOn }] }); } catch { torchOn = false; }
  $('torch').textContent = torchOn ? 'Torch off' : 'Torch';
});

// ---------- reading loop ----------

const tracker = new StabilityTracker();
let lastResult = null;

function grabFrame() {
  const s = Math.min(1, MAX_WORK_WIDTH / video.videoWidth);
  const w = Math.round(video.videoWidth * s), h = Math.round(video.videoHeight * s);
  if (work.width !== w || work.height !== h) { work.width = w; work.height = h; }
  wctx.drawImage(video, 0, 0, w, h);
  const id = wctx.getImageData(0, 0, w, h);
  return prepare({ width: w, height: h, data: id.data, channels: 4 }, cal.mix);
}

let lastPreview = 0, lastState = null, lastTrack = 0, lastTrackSave = 0;
function tick() {
  if (video.readyState >= 2 && video.videoWidth) {
    const frame = grabFrame();
    // Follow the display if the phone shifts (auto set-up only): twice a
    // second is plenty, and finding the panel costs more than reading.
    if (cal.track && performance.now() - lastTrack > 500) {
      lastTrack = performance.now();
      const moved = followDisplay(frame, cal);
      if (moved !== cal) { cal = moved; if (performance.now() - lastTrackSave > 5000) { lastTrackSave = performance.now(); saveCal(); } }
    }
    lastResult = recognise(frame, cal);
    const st = tracker.update(lastResult, performance.now());
    lastState = st.state;
    showReading(st);
    draw();
    publish({ state: st.state, text: st.text });
    if (performance.now() - lastPreview > 300) { lastPreview = performance.now(); drawPreview(); }
  }
  setTimeout(tick, FRAME_MS);
}

function showReading(st) {
  $('value').textContent = st.text ?? '—';
  const badge = $('state');
  badge.textContent = st.held ? 'Stable (display dimmed)' : { stable: 'Stable', changing: 'Settling…', unreadable: "Can't read" }[st.state];
  badge.className = `badge ${st.state}`;
  $('reason').textContent = st.state === 'unreadable' ? (st.reason || '') : '';
}

// ---------- overlay: what the recogniser sees, and the draggable box ----------

function sizeOverlay() {
  const r = video.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  overlay.width = Math.round(r.width * dpr);
  overlay.height = Math.round(r.height * dpr);
  draw();
}
window.addEventListener('resize', sizeOverlay);
video.addEventListener('loadedmetadata', sizeOverlay);

// Fractions of the frame <-> overlay pixels. The video is shown at its own
// aspect ratio (CSS width 100%, height auto), so this is a plain scale.
const toOverlay = ([fx, fy]) => [fx * overlay.width, fy * overlay.height];

function draw() {
  const W = overlay.width, H = overlay.height;
  octx.clearRect(0, 0, W, H);
  const dpr = window.devicePixelRatio || 1;

  // Scan lines: red = segment seen as on, green = off, from the latest frame.
  if (lastResult?.lines && work.width) {
    const sx = W / work.width, sy = H / work.height;
    octx.lineWidth = 2 * dpr;
    for (const l of lastResult.lines) {
      octx.strokeStyle = l.on ? 'rgba(255,70,70,0.95)' : 'rgba(80,230,120,0.8)';
      const segs = l.bands ?? [[l.p0, l.p1]];
      for (const [p0, p1] of segs) {
        octx.beginPath();
        octx.moveTo(p0[0] * sx, p0[1] * sy);
        octx.lineTo(p1[0] * sx, p1[1] * sy);
        octx.stroke();
      }
    }
  }

  // The box, with its top edge (corner 1 -> 2) marked so orientation is clear.
  const q = cal.quad.map(toOverlay);
  octx.lineWidth = 2 * dpr;
  octx.strokeStyle = 'rgba(255,255,255,0.9)';
  octx.setLineDash([6 * dpr, 4 * dpr]);
  octx.beginPath();
  q.forEach(([x, y], i) => (i ? octx.lineTo(x, y) : octx.moveTo(x, y)));
  octx.closePath();
  octx.stroke();
  octx.setLineDash([]);
  octx.strokeStyle = '#ffd34d';
  octx.lineWidth = 4 * dpr;
  octx.beginPath();
  octx.moveTo(...q[0]);
  octx.lineTo(...q[1]);
  octx.stroke();

  const rad = HANDLE_R * dpr;
  octx.font = `bold ${14 * dpr}px system-ui, sans-serif`;
  octx.textAlign = 'center';
  octx.textBaseline = 'middle';
  q.forEach(([x, y], i) => {
    octx.fillStyle = i < 2 ? 'rgba(255,211,77,0.9)' : 'rgba(255,255,255,0.85)';
    octx.beginPath();
    octx.arc(x, y, rad, 0, Math.PI * 2);
    octx.fill();
    octx.fillStyle = '#14181f';
    octx.fillText(String(i + 1), x, y);
  });
}

const HANDLE_R = 14;
let drag = null;

function pointerFraction(e) {
  const r = overlay.getBoundingClientRect();
  return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
}

overlay.addEventListener('pointerdown', (e) => {
  const [fx, fy] = pointerFraction(e);
  const r = overlay.getBoundingClientRect();
  // Nearest corner within a finger's reach, else drag the whole box if inside it.
  let best = -1, bestD = Infinity;
  cal.quad.forEach(([x, y], i) => {
    const d = Math.hypot((x - fx) * r.width, (y - fy) * r.height);
    if (d < bestD) { best = i; bestD = d; }
  });
  if (bestD < 36) drag = { corner: best };
  else if (insideQuad([fx, fy], cal.quad)) drag = { corner: -1, from: [fx, fy], quad: cal.quad.map((p) => [...p]) };
  else return;
  overlay.setPointerCapture(e.pointerId);
  e.preventDefault();
});

overlay.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const [fx, fy] = pointerFraction(e).map((v) => Math.min(1, Math.max(0, v)));
  if (drag.corner >= 0) cal.quad[drag.corner] = [fx, fy];
  else {
    const dx = fx - drag.from[0], dy = fy - drag.from[1];
    cal.quad = drag.quad.map(([x, y]) => [x + dx, y + dy]);
  }
  draw();
});

const endDrag = () => {
  if (!drag) return;
  drag = null;
  cal.calibrated = false;
  delete cal.track;            // placed by hand: don't let tracking move it
  saveCal();
  tracker.reset();
  showCalStatus('Box moved: tap Calibrate.', '');
};
overlay.addEventListener('pointerup', endDrag);
overlay.addEventListener('pointercancel', endDrag);

function insideQuad([x, y], quad) {
  let inside = false;
  for (let i = 0, j = quad.length - 1; i < quad.length; j = i++) {
    const [xi, yi] = quad[i], [xj, yj] = quad[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// ---------- settings ----------

$('auto').addEventListener('click', () => {
  const expected = $('expected').value.trim();
  localStorage.setItem('sr.expected', expected);
  if (!video.videoWidth) return;
  showCalStatus('Looking for the display…', '');
  $('auto').disabled = true;
  // A single frame can be blurred or caught mid-change: try fresh frames for
  // about 3 seconds before giving up.
  const until = performance.now() + 3000;
  let tries = 0;
  const attempt = () => {
    let r;
    try {
      r = autoCalibrate(grabFrame(), expected);
      tries++;
    } catch (e) {
      r = { ok: false, reason: String(e) };
    }
    if (r.ok) {
      cal = { ...cal, ...r.cal, calibrated: true };
      saveCal();
      tracker.reset();
      showCalStatus(`Set up: reads ${r.result.text}. Slack ${(r.margin * 100).toFixed(0)}% (more is better).`, 'good');
    } else if (performance.now() < until) {
      showCalStatus(`Looking for the display… (try ${tries})`, '');
      return setTimeout(attempt, 50);
    } else if (r.result?.ok && r.result.text !== expected) {
      // It found the display and read something else. Don't accept that
      // unchecked; offer it, so a person confirms it against the scale.
      $('expected').value = r.result.text;
      showCalStatus(`It reads ${r.result.text}, not ${expected}. If the scale shows ${r.result.text}, tap Set up automatically again.`, 'bad');
    } else {
      showCalStatus(r.reason, 'bad');
    }
    $('auto').disabled = false;
    draw();
  };
  setTimeout(attempt, 30);
});

$('calibrate').addEventListener('click', () => {
  const expected = $('expected').value.trim();
  localStorage.setItem('sr.expected', expected);
  if (!video.videoWidth) return;
  showCalStatus('Calibrating…', '');
  $('calibrate').disabled = true;
  // Let the "Calibrating…" text paint before the (blocking) search runs.
  setTimeout(() => {
    try {
      const frame = grabFrame();
      const r = calibrate(frame, { ...cal, mix: chooseMix(frame, cal.quad) }, expected);
      if (r.ok) {
        cal = { ...r.cal, calibrated: true };
        delete cal.track;      // set up by hand: tracking is for auto set-up
        saveCal();
        tracker.reset();
        showCalStatus(`Calibrated: reads ${r.result.text}. Slack ${(r.margin * 100).toFixed(0)}% (more is better).`, 'good');
      } else {
        const why = r.reason || r.result?.reason || (r.result?.text ? `it read ${r.result.text}` : 'no clear reading');
        showCalStatus(`Couldn't calibrate (${why}). Check the scale shows ${expected}, drag the corners closer to the digits, and try again.`, 'bad');
      }
    } finally {
      $('calibrate').disabled = false;
    }
  }, 30);
});

$('digits').addEventListener('change', () => {
  const n = Math.round(Number($('digits').value));
  if (n >= 2 && n <= 8) {
    cal.digits = n;
    cal.calibrated = false;
    saveCal();
    showCalStatus('Digit positions changed: tap Calibrate.', '');
  }
});

$('hidden').addEventListener('change', () => {
  const n = Math.round(Number($('hidden').value));
  if (n >= 0 && n <= 3) {
    cal.hidden = n;
    cal.calibrated = false;
    saveCal();
    showCalStatus('Hidden positions changed: tap Calibrate.', '');
  }
});

// The corners are labelled in the display's orientation; if the phone is
// sideways and the box was drawn the other way round, this turns the labels.
$('rotate').addEventListener('click', () => {
  cal.quad = [cal.quad[3], cal.quad[0], cal.quad[1], cal.quad[2]];
  cal.calibrated = false;
  delete cal.track;
  saveCal();
  showCalStatus('Corners rotated: tap Calibrate.', '');
  draw();
});

$('resetBox').addEventListener('click', () => {
  cal = { ...DEFAULT_CAL, digits: cal.digits, hidden: cal.hidden, quad: DEFAULT_CAL.quad.map((p) => [...p]), calibrated: false };
  saveCal();
  showCalStatus('Box reset: drag the corners onto the digits.', '');
  draw();
});

// ---------- recording test frames ----------
// Full camera frames go to the server (kept 7 days, never shown on the site),
// with what the phone read and an optional note of what the scale really
// showed, so recognition can be tuned on real frames without setting up again.

const RECORD_EVERY_MS = 2000;
const FRAMES_PER_RUN = 60;      // each Start records this many, then stops
const fullCanvas = document.createElement('canvas');
let recording = false, recBusy = false, runSent = 0;

function setRecording(on, note) {
  recording = on;
  $('record').textContent = on ? 'Stop recording' : 'Start recording';
  $('recStatus').classList.toggle('rec-on', on);
  if (note !== undefined) $('recStatus').textContent = note;
}

async function sendFrame() {
  if (!recording || recBusy || !room || !video.videoWidth) return;
  recBusy = true;
  try {
    fullCanvas.width = video.videoWidth;
    fullCanvas.height = video.videoHeight;
    fullCanvas.getContext('2d').drawImage(video, 0, 0);
    const r = lastResult || {};
    const res = await fetch(`/api/room/${room.code}/frame`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${room.token}` },
      body: JSON.stringify({
        jpeg: fullCanvas.toDataURL('image/jpeg', 0.92),
        label: $('recLabel').value.trim(),
        read: { state: lastState, text: r.text ?? null, reason: r.reason ?? '' },
        cal, workWidth: MAX_WORK_WIDTH, version: document.querySelector('meta[name=sr-version]')?.content,
      }),
    });
    const b = await res.json().catch(() => ({}));
    if (res.ok) {
      runSent++;
      const more = runSent < FRAMES_PER_RUN;
      setRecording(more, more ? `● Recording: ${runSent} of ${FRAMES_PER_RUN} frames sent` : `Done: ${FRAMES_PER_RUN} frames sent. Tap Start for another ${FRAMES_PER_RUN}.`);
    } else if (res.status !== 429 || b.error !== 'Slow down') {
      setRecording(false, `Recording stopped: ${b.error || `server said ${res.status}`}`);
    }
  } catch {
    setRecording(false, 'Recording stopped: no connection');
  } finally {
    recBusy = false;
  }
}
setInterval(sendFrame, RECORD_EVERY_MS);
$('record').addEventListener('click', () => {
  runSent = 0;
  setRecording(!recording, recording ? 'Recording stopped.' : '● Recording…');
  if (recording) sendFrame();
});
