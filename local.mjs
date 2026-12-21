// Run ScaleReader on this laptop, for a phone on the same wifi. Nothing is
// reachable from the internet: the phone talks to the laptop directly.
//
//   node local.mjs            (or double-click ScaleReader.cmd)
//
// - The phone opens https://<laptop's address>:8443. Phones only allow the
//   camera on HTTPS pages, so the laptop makes itself a certificate the first
//   time (with openssl, which comes with Git for Windows). It isn't signed by
//   anyone the phone trusts, hence Chrome's "not private" warning, once.
// - This laptop opens http://localhost:8744 (plain HTTP is fine on localhost,
//   and that port only answers this laptop).
// - Codes, logs and test recordings are kept in %LOCALAPPDATA%\ScaleReader.
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createApp } from './server.mjs';

const DATA = process.env.SCALEREADER_DATA || path.join(process.env.LOCALAPPDATA || os.homedir(), 'ScaleReader');
const PHONE_PORT = Number(process.env.PHONE_PORT || 8443);
const LAPTOP_PORT = Number(process.env.LAPTOP_PORT || 8744);

// Home-network IPv4 addresses (10.x, 172.16-31.x, 192.168.x): what the phone can reach.
function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const [x, y] = a.address.split('.').map(Number);
      if (x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168)) out.push(a.address);
    }
  }
  return out;
}

function findOpenssl() {
  const candidates = ['openssl', 'C:/Program Files/Git/usr/bin/openssl.exe', 'C:/Program Files/Git/mingw64/bin/openssl.exe'];
  return candidates.find((c) => spawnSync(c, ['version']).status === 0);
}

function certificate() {
  const dir = path.join(DATA, 'tls');
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  if (!existsSync(key) || !existsSync(cert)) {
    mkdirSync(dir, { recursive: true });
    const openssl = findOpenssl();
    if (!openssl) {
      console.error('Need openssl to make the HTTPS certificate (it comes with Git for Windows).');
      process.exit(1);
    }
    const r = spawnSync(openssl, ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-days', '3650', '-subj', '/CN=ScaleReader (home)', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
      '-keyout', key, '-out', cert], { stdio: 'inherit' });
    if (r.status !== 0) process.exit(1);
    console.log(`Made a certificate in ${dir}`);
  }
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

const phoneUrls = () => lanAddresses().map((ip) => `https://${ip}:${PHONE_PORT}`);
const { server, handler } = createApp({
  stateDir: path.join(DATA, 'rooms'),
  recordDir: path.join(DATA, 'recordings'),
  tls: certificate(),
  localInfo: () => ({ phoneUrls: phoneUrls() }),
});
// The phone's port listens on every network the laptop is on; Windows Firewall
// decides who gets in (allowed on Private networks only: see README).
server.listen(PHONE_PORT, '0.0.0.0');
const laptop = http.createServer(handler).listen(LAPTOP_PORT, '127.0.0.1', () => {
  const here = `http://localhost:${LAPTOP_PORT}/view`;
  console.log(`ScaleReader is running. Keep this window open; close it to stop.\n`);
  console.log(`  On this laptop: ${here}`);
  console.log(`  On the phone:   ${phoneUrls().join('  or  ') || '(no wifi address found: is the laptop on wifi?)'}\n`);
  if (!process.argv.includes('--no-open')) spawn('cmd', ['/c', 'start', '', here], { detached: true, stdio: 'ignore' }).unref();
});
for (const s of [server, laptop]) s.on('error', (e) => { console.error(e.message); process.exit(1); });
