// Laptop page: live reading from a paired phone, plus a log with CSV export.
import { csvFor, shouldAutoLog } from './log.js';
import { enhance } from './enhance.js';

const $ = (id) => document.getElementById(id);
const code = (location.pathname.match(/^\/v\/([A-Za-z0-9]{6})$/) || [])[1]?.toUpperCase();

// ---------- joining ----------

// The code box is shown on /view, and again on /v/CODE when that code fails:
// it must work in both places (it used to do nothing on /v/CODE).
$('phoneUrl').textContent = location.host;
$('joinForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const c = $('codeInput').value.replace(/[\s-]/g, '').toUpperCase();
  if (/^[A-Z0-9]{6}$/.test(c)) location.href = `/v/${c}`;
  else showJoinError('The code is six letters and numbers, like ABC 234.');
});
if (!code) {
  $('join').hidden = false;
  $('codeInput').focus();
} else {
  connect();
}

function showJoinError(text) {
  $('join').hidden = false;
  $('joinError').hidden = false;
  $('joinError').textContent = text;
}

// ---------- live stream ----------

let es = null;
let lastSeen = 0;         // local time the phone last sent anything
let current = null;       // latest reading

async function connect() {
  setConn('Connecting…');
  let res;
  try { res = await fetch(`/api/room/${code}`); } catch {
    setConn('Offline: retrying…', 'bad');
    return setTimeout(connect, 5000);
  }
  if (res.status === 404) {
    setConn('Code not found', 'bad');
    showJoinError(`No phone is using the code ${code.slice(0, 3)} ${code.slice(3)}. Check the code on the phone (the phone keeps one code all day, unless New code was tapped).`);
    $('live').hidden = true;
    return;
  }
  $('live').hidden = false;
  $('logSection').hidden = false;
  document.title = `ScaleReader · ${code.slice(0, 3)} ${code.slice(3)}`;

  es = new EventSource(`/api/room/${code}/events`);
  es.addEventListener('open', () => setConn('Connected', 'good'));
  es.addEventListener('reading', (e) => {
    const r = JSON.parse(e.data);
    lastSeen = Date.now() - r.age;
    onReading(r);
  });
  es.addEventListener('crop', (e) => {
    const { crop } = JSON.parse(e.data);
    // The server only relays JPEG data URLs; check again before using it.
    if (/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(crop)) {
      $('crop').src = crop;
      $('crop').hidden = false;
    }
  });
  es.addEventListener('closed', () => {
    es.close();
    setConn('Phone code expired', 'bad');
    showJoinError('This code has expired. Get the new code from the phone.');
  });
  es.addEventListener('error', () => {
    // EventSource retries by itself; if the server refused outright (e.g. the
    // room vanished on a restart), check again from scratch.
    if (es.readyState === EventSource.CLOSED) { setConn('Reconnecting…', 'bad'); setTimeout(connect, 3000); }
    else setConn('Reconnecting…', 'bad');
  });
}

// Each new photo also gets a high-contrast version. The phone frames the
// digits with a fixed margin (25% along, 40% across), so the digits are the
// middle of the picture: measure the contrast there, not on the bezel.
$('crop').addEventListener('load', () => {
  const img = $('crop'), cv = $('cropEnhanced');
  const w = img.naturalWidth, h = img.naturalHeight;
  if (!w || !h) return;
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  const region = { x0: w * (0.5 - 1 / 3), x1: w * (0.5 + 1 / 3), y0: h * (0.5 - 0.5 / 1.8), y1: h * (0.5 + 0.5 / 1.8) };
  ctx.putImageData(new ImageData(enhance(ctx.getImageData(0, 0, w, h), region), w, h), 0, 0);
  cv.hidden = false;
});

function setConn(text, kind = '') {
  const el = $('conn');
  el.textContent = text;
  el.className = `pill ${kind}`;
}

// "Phone last seen" ticks every second, so a frozen phone is obvious.
setInterval(() => {
  if (!lastSeen) return;
  const s = Math.round((Date.now() - lastSeen) / 1000);
  const el = $('seen');
  el.textContent = s <= 2 ? 'live' : `phone last heard ${s}s ago`;
  el.classList.toggle('stale', s > 5);
}, 1000);

// ---------- reading + auto-log ----------

const unitInput = $('unit');
unitInput.value = localStorage.getItem('sr.unit') ?? 'g';
const unit = () => unitInput.value.trim();
unitInput.addEventListener('input', () => { localStorage.setItem('sr.unit', unit()); $('unitShow').textContent = unit(); });
$('unitShow').textContent = unit();

for (const id of ['autoLog', 'skipZero']) {
  const saved = localStorage.getItem(`sr.${id}`);
  if (saved !== null) $(id).checked = saved === '1';
  $(id).addEventListener('change', () => localStorage.setItem(`sr.${id}`, $(id).checked ? '1' : '0'));
}

let lastAuto = null;  // text of the last stable reading auto-log considered

function onReading(r) {
  current = r;
  $('value').textContent = r.text ?? '—';
  const badge = $('state');
  badge.textContent = { stable: 'Stable', changing: 'Settling…', unreadable: "Can't read" }[r.state];
  badge.className = `badge ${r.state}`;
  $('logNow').disabled = r.text === null;

  const decision = shouldAutoLog(r, lastAuto, { auto: $('autoLog').checked, skipZero: $('skipZero').checked });
  lastAuto = decision.lastAuto;
  // Readings replayed on (re)connect are old news: don't log them again.
  if (decision.log && r.age < 3000) addEntry(r.text);
}

$('logNow').addEventListener('click', () => { if (current?.text != null) addEntry(current.text); });

// ---------- log (kept in this browser) ----------

let log = [];
try { log = JSON.parse(localStorage.getItem('sr.log')) || []; } catch { log = []; }
const saveLog = () => localStorage.setItem('sr.log', JSON.stringify(log));

function addEntry(text) {
  log.push({ t: Date.now(), text, unit: unit() });
  saveLog();
  renderLog();
}

const timeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', second: '2-digit', day: 'numeric', month: 'short' });

function renderLog() {
  const body = $('logBody');
  body.replaceChildren();
  log.slice().reverse().forEach((entry, k) => {
    const idx = log.length - 1 - k;
    const tr = document.createElement('tr');
    const cells = [String(idx + 1), timeFmt.format(entry.t), entry.text, entry.unit];
    cells.forEach((v, i) => {
      const td = document.createElement('td');
      td.textContent = v;            // textContent, never innerHTML: unit is user text
      if (i === 2) td.className = 'num';
      tr.append(td);
    });
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'icon';
    del.title = 'Delete this entry';
    del.setAttribute('aria-label', `Delete entry ${idx + 1}`);
    del.textContent = '×';
    del.addEventListener('click', () => { log.splice(idx, 1); saveLog(); renderLog(); });
    const td = document.createElement('td');
    td.append(del);
    tr.append(td);
    body.append(tr);
  });
  $('logEmpty').hidden = log.length > 0;
  $('download').disabled = $('clear').disabled = log.length === 0;
}
renderLog();

$('download').addEventListener('click', () => {
  const blob = new Blob([csvFor(log)], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  const stamp = new Date().toISOString().slice(0, 10);
  a.download = `scale-readings-${stamp}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

// Two-step clear instead of confirm(): a native dialog would block the page.
let clearArmed = null;
$('clear').addEventListener('click', () => {
  if (!clearArmed) {
    $('clear').textContent = 'Really clear?';
    clearArmed = setTimeout(() => { clearArmed = null; $('clear').textContent = 'Clear'; }, 3000);
    return;
  }
  clearTimeout(clearArmed);
  clearArmed = null;
  $('clear').textContent = 'Clear';
  log = [];
  saveLog();
  renderLog();
});
