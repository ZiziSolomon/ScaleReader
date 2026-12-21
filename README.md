# ScaleReader

Read a scale's seven-segment display with any phone's camera and see the
reading live on a laptop, with a log you can download as CSV.

Live at **https://scale.z.tarbwf.com**.

## Use it

1. On the phone, open https://scale.z.tarbwf.com and tap **Start camera**.
   Prop the phone so it looks straight at the display, close up.
2. Press **TARE** on the scale so it shows zero.
3. Drag the four numbered corners onto the digits (1 = top-left of the first
   digit position, as the display reads) and tap **Calibrate**.
4. On the laptop, open https://scale.z.tarbwf.com/view and type the code the
   phone shows.

Each new stable reading is logged on the laptop; **Download CSV** saves the
log. If the phone moves, tap Calibrate again (with the scale at zero).

## Develop

```
npm test                 # node --test, no dependencies
PORT=8004 node server.mjs
```

Browser end-to-end check with a fake camera: see the header of
`tools/e2e-chrome.mjs`. How it works and why: `architecture.md`.
