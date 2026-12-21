# ScaleReader

Read a scale's seven-segment display with any phone's camera and see the
reading live on a laptop, with a shared log you can label and download as CSV.

It runs **on your laptop, on your home wifi**. Nothing is reachable from the
internet: the phone talks to the laptop directly.

## First time only

1. Install [Node.js](https://nodejs.org) 22 or later (free). Git for Windows
   provides `openssl`, which is used once to make the HTTPS certificate.
2. On your home wifi, in an **admin** PowerShell, run
   `powershell -ExecutionPolicy Bypass -File tools\firewall-setup.ps1`.
   It marks your home wifi as Private, stops Node.js accepting connections
   on public networks, and lets your home network reach ScaleReader's phone
   port (8443). Read its header first: it says exactly what it changes.

## Use it

1. Double-click **`ScaleReader.cmd`** (or run `node local.mjs`). Keep its
   window open; closing it stops ScaleReader. The laptop page opens itself.
2. On the phone (same wifi), open the address the laptop page shows, like
   `https://192.168.0.137:8443`. Chrome warns the connection isn't private,
   because the laptop made its own certificate: tap **Advanced**, then
   **Proceed**. Tap **Start camera** and prop the phone on the scale's box so
   the blue display is in view.
3. Press **TARE** so the scale lights up and shows zero, then tap
   **Set up automatically**.
4. On the laptop page, click **Open phone …** (or type the phone's code).

The laptop shows the live reading, the phone's photo and a high-contrast
version of the digits, so you can check by eye. Each new stable reading goes
into the log, kept with the code for 24 hours after the last weight. Log
settings (log only on Enter, merge readings within a tolerance, how long
counts as steady) apply to that code.

Codes, logs and test recordings are kept in `%LOCALAPPDATA%\ScaleReader`.

## Develop

```
npm test                       # node --test, no dependencies
node local.mjs --no-open       # the home-network version
PORT=8004 node server.mjs      # plain HTTP on localhost only
```

Browser end-to-end check with a fake camera: `tools/e2e-chrome.mjs` (set
`BASE`; an `https://` base skips certificate checks). Re-read recorded test
frames: `tools/replay.py`. How it works and why: `architecture.md`.
