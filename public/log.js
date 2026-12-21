// Pure helpers for the laptop's log, kept separate so they can be tested.

/**
 * Should this reading be auto-logged?
 * Logs each *new* stable reading once. lastAuto remembers the last stable text
 * seen, including zeros we skipped: so weighing the same item twice, with the
 * empty scale in between, logs it twice (two weighings), while a reading that
 * merely stays stable logs once.
 */
export function shouldAutoLog(r, lastAuto, { auto, skipZero }) {
  if (r.state !== 'stable' || r.text == null) return { log: false, lastAuto };
  if (r.text === lastAuto) return { log: false, lastAuto };
  const isZero = Number(r.text) === 0;
  return { log: auto && !(skipZero && isZero), lastAuto: r.text };
}

/** London wall-clock time as "YYYY-MM-DD HH:MM:SS" (what spreadsheets parse). */
export function londonStamp(t) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(t).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

function csvField(v) {
  let s = String(v);
  // A cell starting with = + - @ can be run as a formula by spreadsheet apps.
  // Readings are validated numbers (a leading minus is fine); the unit and
  // label are free text, so neutralise them there.
  if (/^[=+\-@\t\r]/.test(s) && !/^-?[0-9.]+$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvFor(log) {
  const rows = [['time', 'reading', 'unit', 'label']];
  for (const e of log) rows.push([londonStamp(e.t), e.text, e.unit, e.label ?? '']);
  return rows.map((r) => r.map(csvField).join(',')).join('\r\n') + '\r\n';
}
