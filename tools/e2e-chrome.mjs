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
  '--headless=new', '--remote-debugging-port=9333', ...(BASE.startsWith('https://') ? ['--ignore-certificate-errors'] : []), `--user-data-dir=${S}/chrome-profile`,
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
  await ev(phone, `localStorage.clear(); location.reload(); 1`);
  await sleep(1500);
  await ev(phone, `document.getElementById('start').click(); 1`);
  await sleep(2500);
  console.log('before set-up:', await ev(phone, `[value.textContent, state.textContent, reason.textContent].join(' | ')`));
  // No dragging: auto set-up finds the blue panel.
  await ev(phone, `document.getElementById('auto').click(); 1`);
  await sleep(4000);
  console.log('set-up status:', await ev(phone, `calStatus.textContent`));
  await sleep(1500);
  console.log('after set-up:', await ev(phone, `[value.textContent, state.textContent, reason.textContent].join(' | ')`));
  console.log('contrast view shown:', await ev(phone, `!previewBox.hidden && preview.width > 0`));
  const code = await ev(phone, `code.textContent.replace(' ', '')`);
  console.log('code:', code, '| viewers pill:', await ev(phone, `viewers.textContent`));
  await shot(phone, `${S}/phone.png`);

  const laptop = await open(`${BASE}/v/${code}`);
  await sleep(4000);
  console.log('laptop:', await ev(laptop, `[conn.textContent, value.textContent, state.textContent, seen.textContent, crop.hidden ? 'no crop' : 'crop shown', cropEnhanced.hidden ? 'no contrast view' : 'contrast view shown'].join(' | ')`));
  console.log('phone now says:', await ev(phone, `viewers.textContent`));
  console.log('log rows (zeros hidden):', await ev(laptop, `logBody.children.length`));
  await ev(laptop, `skipZero.click(); 1`);
  await sleep(300);
  console.log('log rows (zeros shown):', await ev(laptop, `logBody.children.length`));
  await ev(laptop, `document.getElementById('logNow').click(); 1`);
  await sleep(800);
  console.log('after Log now:', await ev(laptop, `logBody.children.length + ' rows; newest: ' + [...logBody.querySelectorAll('tr')[0].querySelectorAll('td')].slice(1,3).map(t=>t.textContent).join(' | ')`));
  await ev(laptop, `(() => { const i = logBody.querySelector('input.label'); i.focus(); i.value = 'test ring'; i.blur(); return 1; })()`);
  await sleep(800);
  await ev(laptop, `location.reload(); 1`);
  await sleep(2500);
  console.log('after laptop reload:', await ev(laptop, `logBody.children.length + ' rows; labels: ' + [...logBody.querySelectorAll('input.label')].map(i=>i.value).filter(Boolean).join(',')`));
  await ev(laptop, `manualOnly.click(); 1`);
  await sleep(600);
  const before = await ev(laptop, `logBody.children.length`);
  await ev(laptop, `document.activeElement?.blur(); document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); 1`);
  await sleep(800);
  console.log('manual-only:', await ev(laptop, `manualOnly.checked`), '| Enter logged:', (await ev(laptop, `logBody.children.length`)) - before, 'row | button says:', await ev(laptop, `logNow.textContent`));
  await ev(laptop, `steadySec.value = '1.5'; steadySec.dispatchEvent(new Event('change')); 1`);
  await sleep(1500);
  await ev(laptop, `location.reload(); 1`);
  await sleep(2500);
  console.log('steady after (s), after reload:', await ev(laptop, `steadySec.value`));

  // Recording (only if the server has RECORD_DIR).
  if (await ev(phone, `!recBox.hidden`)) {
    await ev(phone, `recBox.open = true; recLabel.value = '0.000'; document.getElementById('record').click(); 1`);
    await sleep(5000);
    console.log('recording:', await ev(phone, `recStatus.textContent`));
    await ev(phone, `document.getElementById('record').click(); 1`);
  } else console.log('recording: off on this server');
  // The code survives a phone reload.
  await ev(phone, `location.reload(); 1`);
  await sleep(2500);
  console.log('code after reload:', await ev(phone, `code.textContent.replace(' ', '')`), 'was', code);
  // The code box works on a /v/ page whose code failed.
  await ev(laptop, `location.href = '/v/ZZZZZZ'; 1`);
  await sleep(1500);
  await ev(laptop, `codeInput.value = '${code.slice(0, 3)} ${code.slice(3)}'; joinForm.requestSubmit(); 1`);
  await sleep(2000);
  console.log('laptop after typing code:', await ev(laptop, `location.pathname + ' | ' + conn.textContent`));
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1100, height: 800, deviceScaleFactor: 1, mobile: false }, laptop);
  await sleep(500);
  await shot(laptop, `${S}/laptop.png`);
} finally {
  console.log('--- console/exceptions ---\n' + (logs.join('\n') || '(none)'));
  browser.close(); chrome.kill();
}
