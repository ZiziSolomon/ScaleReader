// End-to-end check in a real browser, no dependencies.
// Headless Chrome gets a fake camera that shows the fixture photo; we drive the
// phone page and a laptop page over the DevTools protocol (Node's built-in
// WebSocket) and print what each page shows, plus any console errors.
//
//   1. python tools/make-fake-camera.py <workdir>
//   2. PORT=8004 node server.mjs        (in another terminal)
//   3. node tools/e2e-chrome.mjs <workdir>
// Screenshots land in <workdir>/phone.png and laptop.png.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const S = process.argv[2];
if (!S) { console.error('usage: node tools/e2e-chrome.mjs <workdir>'); process.exit(2); }
const BASE = process.env.BASE || 'http://127.0.0.1:8004';
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const chrome = spawn(CHROME, [
  '--headless=new', '--remote-debugging-port=9333', `--user-data-dir=${S}/chrome-profile`,
  '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
  `--use-file-for-fake-video-capture=${S}/cam.y4m`, '--window-size=480,1400', '--no-first-run', 'about:blank',
], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ver;
for (let i = 0; i < 40; i++) { try { ver = await (await fetch('http://127.0.0.1:9333/json/version')).json(); break; } catch { await sleep(250); } }
const browser = new WebSocket(ver.webSocketDebuggerUrl);
await new Promise((r) => browser.addEventListener('open', r));
let id = 0; const waiting = new Map(); const logs = [];
browser.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
  if (m.method === 'Runtime.consoleAPICalled') logs.push(`[${m.sessionId?.slice(0, 4)}] ${m.params.type}: ${m.params.args.map(a => a.value ?? a.description).join(' ')}`);
  if (m.method === 'Runtime.exceptionThrown') logs.push(`[${m.sessionId?.slice(0, 4)}] EXCEPTION: ${m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text}`);
});
const cmd = (method, params = {}, sessionId) => new Promise((r) => { const i = ++id; waiting.set(i, r); browser.send(JSON.stringify({ id: i, method, params, sessionId })); });
async function open(url) {
  const { result: { targetId } } = await cmd('Target.createTarget', { url: 'about:blank' });
  const { result: { sessionId } } = await cmd('Target.attachToTarget', { targetId, flatten: true });
  await cmd('Runtime.enable', {}, sessionId);
  await cmd('Page.enable', {}, sessionId);
  await cmd('Browser.grantPermissions', { origin: BASE, permissions: ['videoCapture'] });
  await cmd('Page.navigate', { url }, sessionId);
  await sleep(1500);
  return sessionId;
}
const ev = async (s, expr) => (await cmd('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, s)).result.result.value;
const shot = async (s, file) => { const r = await cmd('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }, s); writeFileSync(file, Buffer.from(r.result.data, 'base64')); };

try {
  const phone = await open(BASE + '/');
  // Rough box placed by eye on the photo (display orientation: digit 1 at the bottom).
  const rough = [[530, 765], [530, 418], [662, 418], [662, 765]].map(([x, y]) => [x / 1600, y / 1200]);
  await ev(phone, `localStorage.setItem('sr.cal', JSON.stringify({ quad: ${JSON.stringify(rough)}, digits: 4, hidden: 1 })); location.reload(); 1`);
  await sleep(1500);
  await ev(phone, `document.getElementById('start').click(); 1`);
  await sleep(2500);
  console.log('before calibrate:', await ev(phone, `[value.textContent, state.textContent, reason.textContent].join(' | ')`));
  await ev(phone, `document.getElementById('calibrate').click(); 1`);
  await sleep(4000);
  console.log('cal status:', await ev(phone, `calStatus.textContent`));
  await sleep(1500);
  console.log('after calibrate:', await ev(phone, `[value.textContent, state.textContent, reason.textContent].join(' | ')`));
  const code = await ev(phone, `code.textContent.replace(' ', '')`);
  console.log('code:', code, '| viewers pill:', await ev(phone, `viewers.textContent`));
  await shot(phone, `${S}/phone.png`);

  const laptop = await open(`${BASE}/v/${code}`);
  await sleep(4000);
  console.log('laptop:', await ev(laptop, `[conn.textContent, value.textContent, state.textContent, seen.textContent, crop.hidden ? 'no crop' : 'crop shown'].join(' | ')`));
  console.log('phone now says:', await ev(phone, `viewers.textContent`));
  console.log('log rows:', await ev(laptop, `logBody.children.length`), '(zero is skipped)');
  await ev(laptop, `document.getElementById('logNow').click(); 1`);
  console.log('after Log now:', await ev(laptop, `[...logBody.querySelectorAll('td')].slice(0,4).map(t=>t.textContent).join(' | ')`));
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1100, height: 800, deviceScaleFactor: 1, mobile: false }, laptop);
  await sleep(500);
  await shot(laptop, `${S}/laptop.png`);
} finally {
  console.log('--- console/exceptions ---\n' + (logs.join('\n') || '(none)'));
  browser.close(); chrome.kill();
}
