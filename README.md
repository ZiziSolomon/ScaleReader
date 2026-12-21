# ScaleReader

Read a scale's seven-segment display with any phone's camera and see the
reading live on a laptop, with a log you can download as CSV.

Live at **https://scale.z.tarbwf.com**.

## Use it

1. On the phone, open https://scale.z.tarbwf.com and tap **Start camera**.
   Prop the phone so the whole blue display is in view, as big as fits.
2. Press **TARE** on the scale so it lights up and shows zero.
3. Tap **Set up automatically**. (Or set the box up by hand: see the
   phone page.)
4. On the laptop, open https://scale.z.tarbwf.com/view and type the code the
   phone shows.

Both pages show a high-contrast picture of the digits next to the reading,
so you can check it by eye.

Each new stable reading is logged on the laptop; **Download CSV** saves the
log. If the phone moves, tap Calibrate again (with the scale at zero).

## Develop

```
npm test                 # node --test, no dependencies
PORT=8004 node server.mjs
```

Browser end-to-end check with a fake camera: see the header of
`tools/e2e-chrome.mjs`. How it works and why: `architecture.md`.
