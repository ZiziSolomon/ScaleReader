// Laptop page: live reading from a paired phone, plus a log with CSV export.
import { csvFor } from './log.js';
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
  showLocal();
} else {
  connect();
}

// On the home-network version: the address for the phone, and any phone that's
// sending now, as a button (so no code to type).
async function showLocal() {
  let info;
  try {
    const res = await fetch('/api/local');
    if (!res.ok) return;
    info = await res.json();
  } catch { return; }
  if (info.phoneUrls?.length) $('phoneUrl').textContent = info.phoneUrls.join(' or ');
  $('phoneNote').hidden = false;
  const box = $('phones');
  box.replaceChildren();
  for (const c of info.phones) {
    const a = document.createElement('a');
    a.className = 'button primary';
    a.href = `/v/${c}`;
    a.textContent = `Open phone ${c.slice(0, 3)} ${c.slice(3)}`;
    box.append(a);
  }
  box.hidden = info.phones.length === 0;
  if (!code) setTimeout(showLocal, 3000);   // a phone may start up after this page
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
    showJoinError(`Nothing is using the code ${code.slice(0, 3)} ${code.slice(3)}. Check the code on the phone. A code and its log are kept for 24 hours after its last weight.`);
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
  es.addEventListener('log', (e) => {
    log = JSON.parse(e.data).entries;
    renderLog();
  });
  es.addEventListener('settings', (e) => showSettings(JSON.parse(e.data)));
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

const skip = localStorage.getItem('sr.skipZero');
if (skip !== null) $('skipZero').checked = skip === '1';
$('skipZero').addEventListener('change', () => { localStorage.setItem('sr.skipZero', $('skipZero').checked ? '1' : '0'); renderLog(); });

function onReading(r) {
  current = r;
  $('value').textContent = r.text ?? '—';
  const badge = $('state');
  badge.textContent = { stable: 'Stable', changing: 'Settling…', unreadable: "Can't read" }[r.state];
  badge.className = `badge ${r.state}`;
  $('logNow').disabled = r.text === null;
}

// ---------- the log (kept on the server, shared by everyone with the code) ----------

let log = [];   // [{ id, t, text, manual? }], from the server

async function logRequest(path, body) {
  try {
    const res = await fetch(`/api/room/${code}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!res.ok) setConn(`Log: ${(await res.json().catch(() => ({}))).error || res.status}`, 'bad');
  } catch {
    setConn('Offline: log change not saved', 'bad');
  }
}
const logCurrent = () => { if (current?.text != null) logRequest('log', { text: current.text }); };
$('logNow').addEventListener('click', logCurrent);
// Enter logs the reading showing, unless you're typing in a box or on a button.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.repeat || !code) return;
  if (e.target.closest?.('input, textarea, button, select, a')) return;
  e.preventDefault();
  logCurrent();
});

// ---------- log settings (stored with the code, shared) ----------

function showSettings(st) {
  $('manualOnly').checked = st.manualOnly;
  $('mergeOn').checked = st.mergeWithin != null;
  if (st.mergeWithin != null && document.activeElement !== $('mergeWithin')) $('mergeWithin').value = st.mergeWithin;
  if (document.activeElement !== $('steadySec')) $('steadySec').value = st.steadyMs / 1000;
  $('logNow').textContent = st.manualOnly ? 'Log this reading (Enter)' : 'Log this reading';
}
$('manualOnly').addEventListener('change', () => logRequest('settings', { manualOnly: $('manualOnly').checked }));
const sendMerge = () => {
  const v = Number($('mergeWithin').value);
  if ($('mergeOn').checked && !(v > 0)) return;
  logRequest('settings', { mergeWithin: $('mergeOn').checked ? v : null });
};
$('mergeOn').addEventListener('change', sendMerge);
$('steadySec').addEventListener('change', () => {
  const ms = Math.round(Number($('steadySec').value) * 1000);
  if (ms >= 200 && ms <= 10000) logRequest('settings', { steadyMs: ms });
});
$('mergeWithin').addEventListener('change', sendMerge);

// What's shown (and downloaded): optionally without zeros, which are mostly
// the empty scale between weighings.
const shown = () => log.filter((e) => !($('skipZero').checked && Number(e.text) === 0));

const timeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', second: '2-digit', day: 'numeric', month: 'short' });

// Don't redraw the table under someone typing a label (a new reading would
// wipe what they're typing); redraw when they leave the box.
let renderWaiting = false;
function renderLog() {
  if (document.activeElement?.classList.contains('label')) { renderWaiting = true; return; }
  const body = $('logBody');
  body.replaceChildren();
  const list = shown();
  list.slice().reverse().forEach((entry, k) => {
    const idx = list.length - 1 - k;
    const tr = document.createElement('tr');
    const cells = [String(idx + 1), timeFmt.format(entry.t), entry.text, unit()];
    cells.forEach((v, i) => {
      const td = document.createElement('td');
      td.textContent = v;            // textContent, never innerHTML: unit is user text
      if (i === 2) td.className = 'num';
      tr.append(td);
    });
    // Label: typed here, saved for everyone when you press Enter or leave the box.
    const lab = document.createElement('input');
    lab.className = 'label';
    lab.maxLength = 80;
    lab.value = entry.label ?? '';
    lab.placeholder = 'add a label';
    lab.setAttribute('aria-label', `Label for entry ${idx + 1}`);
    const commit = () => { if (lab.value.trim() !== (entry.label ?? '')) logRequest('log/label', { id: entry.id, label: lab.value }); };
    lab.addEventListener('keydown', (e) => { if (e.key === 'Enter') lab.blur(); });
    lab.addEventListener('blur', () => { commit(); if (renderWaiting) { renderWaiting = false; renderLog(); } });
    const ltd = document.createElement('td');
    ltd.append(lab);
    tr.append(ltd);
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'icon';
    del.title = 'Delete this entry';
    del.setAttribute('aria-label', `Delete entry ${idx + 1}`);
    del.textContent = '×';
    del.addEventListener('click', () => logRequest('log/delete', { id: entry.id }));
    const td = document.createElement('td');
    td.append(del);
    tr.append(td);
    body.append(tr);
  });
  $('logEmpty').hidden = list.length > 0;
  $('download').disabled = list.length === 0;
  $('clear').disabled = log.length === 0;
}
renderLog();
unitInput.addEventListener('input', () => { renderLog(); for (const el of document.querySelectorAll('.unitShow2')) el.textContent = unit(); });
for (const el of document.querySelectorAll('.unitShow2')) el.textContent = unit();

$('download').addEventListener('click', () => {
  const blob = new Blob([csvFor(shown().map((e) => ({ ...e, unit: unit() })))], { type: 'text/csv;charset=utf-8' });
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
    $('clear').textContent = 'Clear for everyone?';
    clearArmed = setTimeout(() => { clearArmed = null; $('clear').textContent = 'Clear'; }, 3000);
    return;
  }
  clearTimeout(clearArmed);
  clearArmed = null;
  $('clear').textContent = 'Clear';
  logRequest('log/clear', {});
});
