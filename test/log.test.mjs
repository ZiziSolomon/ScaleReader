import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldAutoLog, csvFor, londonStamp } from '../public/log.js';

const opts = { auto: true, skipZero: true };
const r = (state, text) => ({ state, text });

test('auto-log: one entry per new stable reading', () => {
  let last = null;
  const logged = [];
  for (const x of [r('changing', '1.2'), r('stable', '1.234'), r('stable', '1.234'), r('stable', '1.234'),
    r('changing', '2.0'), r('stable', '2.005')]) {
    const d = shouldAutoLog(x, last, opts);
    last = d.lastAuto;
    if (d.log) logged.push(x.text);
  }
  assert.deepEqual(logged, ['1.234', '2.005']);
});

test('auto-log: zero is skipped but separates two weighings of the same item', () => {
  let last = null;
  const logged = [];
  for (const x of [r('stable', '0.000'), r('stable', '3.100'), r('stable', '0.000'), r('stable', '3.100')]) {
    const d = shouldAutoLog(x, last, opts);
    last = d.lastAuto;
    if (d.log) logged.push(x.text);
  }
  assert.deepEqual(logged, ['3.100', '3.100']);
});

test('auto-log: an unreadable spell does not cause a duplicate', () => {
  let last = null;
  const logged = [];
  for (const x of [r('stable', '3.1'), r('unreadable', null), r('stable', '3.1')]) {
    const d = shouldAutoLog(x, last, opts);
    last = d.lastAuto;
    if (d.log) logged.push(x.text);
  }
  assert.deepEqual(logged, ['3.1']);
});

test('auto-log off, or zero kept when asked', () => {
  assert.equal(shouldAutoLog(r('stable', '1'), null, { auto: false, skipZero: true }).log, false);
  assert.equal(shouldAutoLog(r('stable', '0.000'), null, { auto: true, skipZero: false }).log, true);
});

test('timestamps are London wall-clock time, summer and winter', () => {
  assert.equal(londonStamp(Date.UTC(2026, 11, 21, 11, 5, 9)), '2026-12-21 11:05:09');   // GMT
  assert.equal(londonStamp(Date.UTC(2026, 6, 1, 11, 5, 9)), '2026-07-01 12:05:09');     // BST
});

test('CSV: header, readings kept as shown, unit and label quoted and defused', () => {
  const csv = csvFor([
    { t: Date.UTC(2026, 11, 21, 9, 0, 0), text: '0.120', unit: 'g' },
    { t: Date.UTC(2026, 11, 21, 9, 0, 5), text: '-1.5', unit: '=HYPERLINK("x")', label: '@SUM(A1)' },
    { t: Date.UTC(2026, 11, 21, 9, 0, 9), text: '2', unit: 'g, net', label: 'gold ring' },
  ]);
  assert.equal(csv,
    'time,reading,unit,label\r\n' +
    '2026-12-21 09:00:00,0.120,g,\r\n' +
    '2026-12-21 09:00:05,-1.5,"\'=HYPERLINK(""x"")",\'@SUM(A1)\r\n' +
    '2026-12-21 09:00:09,2,"g, net",gold ring\r\n');
});
