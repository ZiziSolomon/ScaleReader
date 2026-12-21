// ScaleReader relay: passes readings from a phone to a laptop.
//
// The phone POSTs small JSON readings; laptops listen with Server-Sent Events
// (SSE), a one-way server->browser stream built into every browser. No npm
// dependencies. Each code (room) keeps a shared log of stable readings, which
// any page with the code can see and edit. Rooms last 24 h after the phone's
// last message, and are saved to disk (stateDir) so a restart loses nothing.
// A phone that still holds its code and token gets the same code back.

import http from 'node:http';
import https from 'node:https';
import { readFileSync, readdirSync, statSync, rmSync, mkdirSync } from 'node:fs';
import { writeFile, rename, unlink } from 'node:fs/promises';
import { shouldAutoLog } from './public/log.js';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// No 0/O, 1/I/L: codes get read off a phone and typed on a laptop.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_RE = /^[A-HJKMNP-Z2-9]{6}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;   // 24 random bytes, base64url
const STATES = new Set(['stable', 'changing', 'unreadable']);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

const DEFAULTS = {
  maxRooms: 1000,
  roomTtlMs: 24 * 60 * 60 * 1000,   // kept 24 h after the phone's last message
  stateDir: null,                   // where rooms are saved; null = memory only
  tls: null,                        // { key, cert }: serve HTTPS (phones need it for the camera)
  localInfo: null,                  // () => ({ phoneUrls }): running on a home network (local.mjs)
  maxLogEntries: 5000,              // per code; the oldest go first
  logEditsPerSec: 5,                // per code, for add/delete/clear from pages
  maxBody: 64 * 1024,               // a reading plus a small JPEG crop
  ratePerSec: 20,                   // phone messages per room
  maxViewers: 5,
  roomsPerIpPerHour: 30,
  heartbeatMs: 20000,               // SSE comment so proxies don't close idle streams
  // Test recordings: full camera frames the phone uploads on request, so
  // recognition can be tuned on real frames. Off unless recordDir is set.
  // Only readable on the server's disk (no download route).
  recordDir: null,
  maxFrameBody: 3 * 1024 * 1024,    // one JPEG frame as a data URL, plus notes
  frameGapMs: 1500,
  recordCapBytes: 2 * 1024 * 1024 * 1024,   // only to stop a stranger filling the shared disk (29 GB free)
  recordKeepMs: 7 * 24 * 60 * 60 * 1000,
  now: () => Date.now(),
};

export function createApp(options = {}) {
  const o = { ...DEFAULTS, ...options };
  const rooms = new Map();          // code -> room
  const ipLog = new Map();          // ip -> [creation times]

  // Static files are read once at start-up, from a fixed list: request paths
  // are never joined onto the filesystem, so "../" tricks have nothing to reach.
  const files = new Map();
  const pub = path.join(HERE, 'public');
  for (const name of readdirSync(pub)) {
    const ext = path.extname(name);
    if (TYPES[ext]) files.set('/' + name, { body: readFileSync(path.join(pub, name)), type: TYPES[ext] });
  }
  // Cache busting: every page and script refers to the others with ?v=<a
  // hash of all the files>, so after a deploy a phone can't keep running a
  // cached old script (it did: plain no-cache wasn't enough on Android).
  const hash = createHash('sha256');
  for (const [name, f] of [...files].sort()) hash.update(name).update(f.body);
  const version = hash.digest('hex').slice(0, 8);
  for (const [name, f] of files) {
    if (!/\.(html|js)$/.test(name)) continue;
    const text = f.body.toString('utf8')
      .replace(/(src|href)="\/([\w.-]+\.(?:js|css))"/g, `$1="/$2?v=${version}"`)
      .replace(/from '\.\/([\w.-]+\.js)'/g, `from './$1?v=${version}'`)
      .replaceAll('__VERSION__', version);
    f.body = Buffer.from(text, 'utf8');
  }
  files.set('/', files.get('/index.html'));
  files.set('/view', files.get('/view.html'));

  function newCode() {
    for (;;) {
      let c = '';
      for (let i = 0; i < 6; i++) c += ALPHABET[randomInt(ALPHABET.length)];
      if (!rooms.has(c)) return c;
    }
  }

  function tokenMatches(room, header) {
    const m = /^Bearer (.+)$/.exec(header || '');
    if (!m) return false;
    const a = Buffer.from(m[1]), b = Buffer.from(room.token);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  function send(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  function clientIp(req) {
    // Behind Caddy every request comes from 127.0.0.1; trust X-Forwarded-For
    // only then, so a direct caller can't pick their own address.
    const direct = req.socket.remoteAddress || '';
    if ((direct === '127.0.0.1' || direct === '::1' || direct === '::ffff:127.0.0.1') && req.headers['x-forwarded-for']) {
      return req.headers['x-forwarded-for'].split(',')[0].trim();
    }
    return direct;
  }

  function readJson(req, res, limit = o.maxBody) {
    return new Promise((resolve) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) {
          send(res, 413, { error: 'Too large' });
          req.destroy();
          resolve(undefined);
        } else chunks.push(c);
      });
      req.on('end', () => {
        if (size > limit) return;
        try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch {
          send(res, 400, { error: 'Bad JSON' });
          resolve(undefined);
        }
      });
    });
  }

  function sse(res, event, data) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function broadcast(room, event, data) {
    for (const v of room.viewers) sse(v, event, data);
  }

  function closeRoom(code) {
    const room = rooms.get(code);
    if (!room) return;
    for (const v of room.viewers) { sse(v, 'closed', {}); v.end(); }
    rooms.delete(code);
    if (o.stateDir) unlink(path.join(o.stateDir, `${code}.json`)).catch(() => {});
  }

  // --- rooms: state, saving, the shared log ---

  // Per-code log settings (anyone with the code can change them):
  //   manualOnly: no automatic logging, only "Log this reading" / Enter;
  //   mergeWithin: grams, or null; a new stable reading within this of the
  //     previous automatic entry replaces it (drift settles into one row);
  //   steadyMs: how long a reading must hold to count as stable. The phone
  //     decides stability, so it gets this in every reading's reply.
  const DEFAULT_SETTINGS = { manualOnly: false, mergeWithin: null, steadyMs: 800 };
  function newRoomState({ token, lastPhone, log = [], lastAuto = null, nextId = 1, settings = DEFAULT_SETTINGS }) {
    return {
      token, lastPhone, log, lastAuto, nextId, settings: { ...DEFAULT_SETTINGS, ...settings },
      viewers: new Set(), last: null, crop: null,
      bucket: o.ratePerSec, bucketAt: lastPhone, editBucket: o.logEditsPerSec, editAt: lastPhone,
    };
  }

  // Each room is one small JSON file (it holds the phone's token: 0600).
  // Written via a temporary file and a rename, so a crash can't leave half a file.
  const saving = new Map();
  function save(code) {
    if (!o.stateDir) return;
    const room = rooms.get(code);
    if (!room) return;
    room.savedAt = o.now();
    if (saving.has(code)) { saving.get(code).again = true; return; }
    const job = { again: false };
    saving.set(code, job);
    (async () => {
      do {
        job.again = false;
        const r = rooms.get(code);
        if (!r) break;
        const file = path.join(o.stateDir, `${code}.json`);
        const data = JSON.stringify({ token: r.token, lastPhone: r.lastPhone, log: r.log, lastAuto: r.lastAuto, nextId: r.nextId, settings: r.settings });
        await writeFile(file + '.tmp', data, { mode: 0o600 });
        await rename(file + '.tmp', file);
        // Expired while we were writing: don't leave it behind.
        if (!rooms.has(code)) await unlink(file).catch(() => {});
      } while (job.again);
    })().catch((e) => console.error('save', code, e.message)).finally(() => saving.delete(code));
  }
  function loadRooms() {
    if (!o.stateDir) return;
    mkdirSync(o.stateDir, { recursive: true });
    const now = o.now();
    for (const f of readdirSync(o.stateDir)) {
      const code = f.replace(/\.json$/, '');
      if (!CODE_RE.test(code) || !f.endsWith('.json')) continue;
      try {
        const d = JSON.parse(readFileSync(path.join(o.stateDir, f), 'utf8'));
        if (now - d.lastPhone > o.roomTtlMs || !TOKEN_RE.test(d.token)) { rmSync(path.join(o.stateDir, f), { force: true }); continue; }
        rooms.set(code, newRoomState(d));
      } catch (e) { console.error('load', f, e.message); }
    }
  }

  function addEntry(code, room, text, t, manual) {
    const entry = { id: room.nextId++, t, text, ...(manual ? { manual: true } : {}) };
    room.log.push(entry);
    if (room.log.length > o.maxLogEntries) room.log.splice(0, room.log.length - o.maxLogEntries);
    broadcast(room, 'log', { entries: room.log });
    save(code);
  }

  // Any page with the code may add, delete or clear (the code is the key,
  // as it is for watching).
  async function editLog(req, res, code, what) {
    const room = rooms.get(code);
    if (!room) return send(res, 404, { error: 'No such code' });
    const now = o.now();
    room.editBucket = Math.min(o.logEditsPerSec, room.editBucket + ((now - room.editAt) / 1000) * o.logEditsPerSec);
    room.editAt = now;
    if (room.editBucket < 1) return send(res, 429, { error: 'Slow down' });
    room.editBucket -= 1;
    const body = await readJson(req, res);
    if (body === undefined) return;
    if (what === 'log') {
      if (!(typeof body.text === 'string' && /^-?[0-9.]{1,12}$/.test(body.text))) return send(res, 400, { error: 'Bad text' });
      addEntry(code, room, body.text, now, true);
    } else if (what === 'settings') {
      const next = { ...room.settings };
      if ('manualOnly' in body) {
        if (typeof body.manualOnly !== 'boolean') return send(res, 400, { error: 'Bad setting' });
        next.manualOnly = body.manualOnly;
      }
      if ('mergeWithin' in body) {
        const v = body.mergeWithin;
        if (!(v === null || (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1000))) return send(res, 400, { error: 'Bad setting' });
        next.mergeWithin = v;
      }
      if ('steadyMs' in body) {
        const v = body.steadyMs;
        if (!(Number.isInteger(v) && v >= 200 && v <= 10000)) return send(res, 400, { error: 'Bad setting' });
        next.steadyMs = v;
      }
      room.settings = next;
      broadcast(room, 'settings', room.settings);
      save(code);
    } else if (what === 'log/label') {
      // Free text from people: kept short, stored and sent as plain data
      // (pages show it with textContent; the CSV defuses formulas).
      const e = room.log.find((x) => x.id === body.id);
      if (!e) return send(res, 404, { error: 'No such entry' });
      if (typeof body.label !== 'string' || body.label.length > 80 || /[\u0000-\u001f]/.test(body.label)) return send(res, 400, { error: 'Bad label' });
      const label = body.label.trim();
      if (label) e.label = label; else delete e.label;
      broadcast(room, 'log', { entries: room.log });
      save(code);
    } else if (what === 'log/delete') {
      const i = room.log.findIndex((e) => e.id === body.id);
      if (i < 0) return send(res, 404, { error: 'No such entry' });
      room.log.splice(i, 1);
      broadcast(room, 'log', { entries: room.log });
      save(code);
    } else {
      room.log = [];
      broadcast(room, 'log', { entries: room.log });
      save(code);
    }
    send(res, 200, { entries: room.log.length });
  }

  // --- handlers ---

  async function createRoom(req, res) {
    const body = await readJson(req, res);
    if (body === undefined) return;
    const now = o.now();
    // Resume: a phone that reloads keeps its code if it still holds the token.
    const offered = typeof body.code === 'string' && CODE_RE.test(body.code) && typeof body.token === 'string' && TOKEN_RE.test(body.token);
    if (offered && rooms.has(body.code) && tokenMatches(rooms.get(body.code), `Bearer ${body.token}`)) {
      const room = rooms.get(body.code);
      room.lastPhone = now;
      save(body.code);
      return send(res, 200, { code: body.code, token: room.token, viewers: room.viewers.size, record: !!o.recordDir });
    }
    const ip = clientIp(req);
    const recent = (ipLog.get(ip) || []).filter((t) => now - t < 3600_000);
    if (recent.length >= o.roomsPerIpPerHour) return send(res, 429, { error: 'Too many new codes from here; try again later' });
    if (rooms.size >= o.maxRooms) return send(res, 503, { error: 'Server is full; try again later' });
    recent.push(now);
    ipLog.set(ip, recent);
    // Restore: the server forgot the room (restart, or expired) but the phone
    // still has it, and no one else has taken the code since. Same code, same
    // token. It counts as a new room for the limits above.
    const restore = offered && !rooms.has(body.code);
    const code = restore ? body.code : newCode();
    const token = restore ? body.token : randomBytes(24).toString('base64url');
    rooms.set(code, newRoomState({ token, lastPhone: now }));
    save(code);
    send(res, 201, { code, token, viewers: 0, record: !!o.recordDir });
  }

  async function postReading(req, res, code) {
    const room = rooms.get(code);
    if (!room) return send(res, 404, { error: 'No such code' });
    if (!tokenMatches(room, req.headers.authorization)) return send(res, 403, { error: 'Not your room' });
    // Token bucket: refills ratePerSec per second, holds at most ratePerSec.
    const now = o.now();
    room.bucket = Math.min(o.ratePerSec, room.bucket + ((now - room.bucketAt) / 1000) * o.ratePerSec);
    room.bucketAt = now;
    if (room.bucket < 1) return send(res, 429, { error: 'Slow down' });
    room.bucket -= 1;

    const body = await readJson(req, res);
    if (body === undefined) return;
    const { state, text, crop } = body;
    if (!STATES.has(state)) return send(res, 400, { error: 'Bad state' });
    if (!(text === null || (typeof text === 'string' && /^-?[0-9.]{1,12}$/.test(text)))) return send(res, 400, { error: 'Bad text' });
    if (crop !== undefined && !(typeof crop === 'string' && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(crop))) {
      return send(res, 400, { error: 'Bad crop' });
    }
    room.lastPhone = now;
    const reading = { state, text, value: text === null ? null : Number(text), at: now };
    room.last = reading;
    broadcast(room, 'reading', { ...reading, age: 0 });
    // The shared log: each new stable reading once (zeros too: pages can hide them).
    const d = shouldAutoLog(reading, room.lastAuto, { auto: true, skipZero: false });
    room.lastAuto = d.lastAuto;
    if (d.log && !room.settings.manualOnly) {
      const prev = room.log[room.log.length - 1];
      const tol = room.settings.mergeWithin;
      if (tol != null && prev && !prev.manual && Math.abs(Number(prev.text) - Number(text)) <= tol + 1e-9) {
        // Same item still settling: keep one row, with the latest reading.
        prev.text = text;
        prev.t = now;
        broadcast(room, 'log', { entries: room.log });
        save(code);
      } else addEntry(code, room, text, now, false);
    }
    else if (now - (room.savedAt ?? 0) > 600_000) save(code);   // keep lastPhone fresh on disk
    if (crop) {
      room.crop = { crop, at: now };
      broadcast(room, 'crop', { crop, age: 0 });
    }
    send(res, 200, { viewers: room.viewers.size, steadyMs: room.settings.steadyMs });
  }

  // --- test recordings ---
  let recordBytes = 0;
  function recordUsage() {
    recordBytes = 0;
    if (!o.recordDir) return;
    mkdirSync(o.recordDir, { recursive: true });
    const now = o.now();
    for (const d of readdirSync(o.recordDir)) {
      const dir = path.join(o.recordDir, d);
      if (now - statSync(dir).mtimeMs > o.recordKeepMs) { rmSync(dir, { recursive: true, force: true }); continue; }
      for (const f of readdirSync(dir)) recordBytes += statSync(path.join(dir, f)).size;
    }
  }
  recordUsage();
  loadRooms();

  async function postFrame(req, res, code) {
    if (!o.recordDir) return send(res, 404, { error: 'Recording is off on this server' });
    const room = rooms.get(code);
    if (!room) return send(res, 404, { error: 'No such code' });
    if (!tokenMatches(room, req.headers.authorization)) return send(res, 403, { error: 'Not your room' });
    const now = o.now();
    room.frames ??= 0;
    if (now - (room.lastFrame ?? 0) < o.frameGapMs) return send(res, 429, { error: 'Slow down' });
    if (recordBytes >= o.recordCapBytes) return send(res, 507, { error: 'Recording space is full' });
    room.lastFrame = now;

    const body = await readJson(req, res, o.maxFrameBody);
    if (body === undefined) return;
    const m = typeof body.jpeg === 'string' && /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(body.jpeg);
    const jpeg = m && Buffer.from(m[1], 'base64');
    if (!jpeg || jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff) return send(res, 400, { error: 'Bad frame' });
    // Notes are kept as plain data; only short, known-shape values.
    const read = body.read ?? {};
    const notes = {
      at: new Date(now).toISOString(),
      label: typeof body.label === 'string' && /^[-0-9. ]{0,20}$/.test(body.label) ? body.label.trim() : '',
      read: {
        state: STATES.has(read.state) ? read.state : null,
        text: typeof read.text === 'string' && /^-?[0-9.]{1,12}$/.test(read.text) ? read.text : null,
        reason: typeof read.reason === 'string' ? read.reason.slice(0, 200) : null,
      },
      cal: body.cal && typeof body.cal === 'object' ? body.cal : null,
      workWidth: Number.isFinite(body.workWidth) ? body.workWidth : null,
      version: typeof body.version === 'string' && /^[0-9a-f]{8}$/.test(body.version) ? body.version : null,
    };
    const notesJson = JSON.stringify(notes, null, 1);
    if (notesJson.length > 20000) return send(res, 400, { error: 'Notes too long' });
    const day = new Date(now).toISOString().slice(0, 10);
    const dir = path.join(o.recordDir, `${day}_${code}`);
    mkdirSync(dir, { recursive: true });
    room.frames += 1;
    const n = String(room.frames).padStart(3, '0') + '-' + now;
    await writeFile(path.join(dir, `${n}.jpg`), jpeg, { mode: 0o640 });
    await writeFile(path.join(dir, `${n}.json`), notesJson, { mode: 0o640 });
    recordBytes += jpeg.length + notesJson.length;
    send(res, 200, { saved: room.frames });
  }

  function events(req, res, code) {
    const room = rooms.get(code);
    if (!room) return send(res, 404, { error: 'No such code' });
    if (room.viewers.size >= o.maxViewers) return send(res, 503, { error: 'Too many viewers' });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    const now = o.now();
    // Catch the new viewer up; "age" lets it show how stale this is.
    if (room.last) sse(res, 'reading', { ...room.last, age: now - room.last.at });
    if (room.crop) sse(res, 'crop', { crop: room.crop.crop, age: now - room.crop.at });
    sse(res, 'log', { entries: room.log });
    sse(res, 'settings', room.settings);
    room.viewers.add(res);
    const beat = setInterval(() => res.write(': ping\n\n'), o.heartbeatMs);
    beat.unref?.();
    req.on('close', () => { clearInterval(beat); room.viewers.delete(res); });
  }

  async function handle(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=()');
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob: mediastream:; connect-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");

    const url = new URL(req.url, 'http://local');
    const p = url.pathname;

    if (req.method === 'GET' || req.method === 'HEAD') {
      const file = files.get(p) ?? (/^\/v\/[A-Za-z0-9]{6}$/.test(p) ? files.get('/view.html') : undefined);
      if (file) {
        // Pages are never cached; a script or style requested with the current
        // version can be kept as long as the browser likes.
        const cache = file.type.startsWith('text/html') ? 'no-store'
          : url.searchParams.get('v') === version ? 'public, max-age=31536000, immutable' : 'no-cache';
        res.writeHead(200, { 'Content-Type': file.type, 'Cache-Control': cache });
        return res.end(req.method === 'HEAD' ? undefined : file.body);
      }
    }
    if (p === '/api/room' && req.method === 'POST') return createRoom(req, res);
    // Home-network mode only: the address to open on the phone, and the phones
    // sending now, so the laptop can offer them without typing a code.
    if (p === '/api/local' && req.method === 'GET' && o.localInfo) {
      const now = o.now();
      const phones = [...rooms].filter(([, r]) => now - r.lastPhone < 120_000)
        .sort((a, b) => b[1].lastPhone - a[1].lastPhone).map(([c]) => c);
      return send(res, 200, { ...o.localInfo(), phones });
    }

    const m = /^\/api\/room\/([^/]+)(?:\/(reading|events|frame|log|log\/delete|log\/clear|log\/label|settings))?$/.exec(p);
    if (m) {
      const code = m[1].toUpperCase();
      if (!CODE_RE.test(code)) return send(res, 404, { error: 'No such code' });
      if (!m[2] && req.method === 'GET') {
        const room = rooms.get(code);
        return room ? send(res, 200, { exists: true, viewers: room.viewers.size }) : send(res, 404, { error: 'No such code' });
      }
      if (m[2] === 'reading' && req.method === 'POST') return postReading(req, res, code);
      if (m[2] === 'events' && req.method === 'GET') return events(req, res, code);
      if (m[2] === 'frame' && req.method === 'POST') return postFrame(req, res, code);
      if ((m[2]?.startsWith('log') || m[2] === 'settings') && req.method === 'POST') return editLog(req, res, code, m[2]);
    }
    send(res, 404, { error: 'Not found' });
  }

  let lastRecordSweep = 0;
  function sweep() {
    const now = o.now();
    if (now - lastRecordSweep > 3600_000) { lastRecordSweep = now; recordUsage(); }
    for (const [code, room] of rooms) if (now - room.lastPhone > o.roomTtlMs) closeRoom(code);
    for (const [ip, times] of ipLog) {
      const recent = times.filter((t) => now - t < 3600_000);
      if (recent.length) ipLog.set(ip, recent); else ipLog.delete(ip);
    }
  }

  const handler = (req, res) => {
    handle(req, res).catch((err) => {
      console.error(err);
      if (!res.headersSent) send(res, 500, { error: 'Server error' });
      else res.end();
    });
  };
  const server = o.tls ? https.createServer(o.tls, handler) : http.createServer(handler);
  const sweeper = setInterval(sweep, 60_000);
  sweeper.unref();
  server.on('close', () => clearInterval(sweeper));

  return { server, handler, rooms, sweep, closeRoom, version };
}

// Run directly: node server.mjs  (PORT and HOST from the environment)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 8004);
  const host = process.env.HOST || '127.0.0.1';
  const { server } = createApp({ recordDir: process.env.RECORD_DIR || null, stateDir: process.env.STATE_DIR || null });
  server.listen(port, host, () => console.log(`ScaleReader on http://${host}:${port}`));
  const stop = () => {
    server.close();
    server.closeAllConnections?.();   // SSE streams would otherwise hold it open
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
