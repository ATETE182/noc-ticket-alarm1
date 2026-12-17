/* Shared SLA rules. The same file runs in the browser (as window.NOCSLA) and in the Worker (as a CommonJS module),
   so the page preview and the server always give the same answer.
   All rules run in Kigali time (UTC+2, no daylight saving). Timestamps are UTC milliseconds. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api; else root.NOCSLA = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const OFF = 2 * 3600e3, MIN = 60e3;
  const DEFAULT_SETTINGS = { limit: 120, ws: '07:00', we: '18:00', eta: 50 };
  const p2 = n => String(n).padStart(2, '0');
  const kig = ms => new Date(ms + OFF);
  const toInput = ms => { const k = kig(ms); return `${k.getUTCFullYear()}-${p2(k.getUTCMonth() + 1)}-${p2(k.getUTCDate())}T${p2(k.getUTCHours())}:${p2(k.getUTCMinutes())}`; };
  const fromInput = s => { const m = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)/.exec(s || ''); return m ? Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5]) - OFF : null; };
  const dayKey = ms => toInput(ms).slice(0, 10);
  const dayStart = key => { const [y, m, d] = key.split('-').map(Number); return Date.UTC(y, m - 1, d) - OFF; };
  const hm = s => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };

  /* Night rule: a ticket received outside working hours starts its SLA clock at the next opening time. */
  function nightRule(ms, s) {
    const ws = hm(s.ws), we = hm(s.we);
    const k = kig(ms), mins = k.getUTCHours() * 60 + k.getUTCMinutes();
    const base = dayStart(dayKey(ms));
    if (mins >= we) return base + 86400e3 + ws * MIN;   // after closing: next morning
    if (mins < ws) return base + ws * MIN;              // before opening: same morning
    return ms;
  }

  /* Minutes on hold. A hold with `override` uses that number. An open hold counts up to `until`. */
  function holdMinutes(t, until) {
    let sum = 0;
    for (const h of t.holds) {
      if (h.override != null) { sum += h.override; continue; }
      const end = h.e ?? until;
      if (end != null) sum += Math.max(0, Math.floor((end - h.s) / MIN));
    }
    return sum;
  }

  /* Result of closing a ticket at `restored`. Holds still open are closed at `restored`. */
  function closeCalc(t, restored, s) {
    const holds = t.holds.map(h => ({ ...h, e: h.e ?? restored }));
    const held = holdMinutes({ holds }, restored);
    const clock = nightRule(t.received, s);
    const wastage = Math.max(0, Math.floor((clock - nightRule(t.start, s)) / MIN));
    const mttr = Math.floor((restored - clock) / MIN) - held;
    return { clock, wastage, held, mttr, breach: mttr > s.limit };
  }

  /* Minutes of SLA left right now (can go negative). */
  function slaLeftMin(t, now, s) {
    const clock = nightRule(t.received, s);
    const elapsed = Math.floor((now - clock) / MIN) - holdMinutes(t, now);
    return s.limit - Math.max(0, elapsed);
  }

  /* The six rows of the tracker sheet (31/07/2026 and 01/08/2026). Used by the Sample check page, the sample loader and the tests.
     Fields: id, created, received, hold [from, to, minutes held], restored, breach reason, MTTR in sheet, breach in sheet.
     Sample 05 uses 13:22 as the creation time because the sheet's 21/07 is a typing error (6 min wastage means 31/07 13:22).
     Sample 01 uses the sheet's 43 minutes held instead of end minus start. */
  const SAMPLES = [
    ['SAMPLE-01', '31/07/2026 19:38', '31/07/2026 19:43', ['01/08/2026 07:00', '01/08/2026 07:45', 43], '01/08/2026 10:31', 'Client does not pick up phone', 168, true],
    ['SAMPLE-02', '31/07/2026 19:03', '31/07/2026 19:06', null, '01/08/2026 09:32', 'Fiber cut', 152, true],
    ['SAMPLE-03', '31/07/2026 18:42', '31/07/2026 20:18', null, '01/08/2026 12:16', 'Assistance from the BO', 316, true],
    ['SAMPLE-04', '31/07/2026 18:03', '31/07/2026 18:08', null, '01/08/2026 08:33', '', 93, false],
    ['SAMPLE-05', '31/07/2026 13:22', '31/07/2026 13:28', null, '31/07/2026 15:59', 'Client does not pick up phone', 151, true],
    ['SAMPLE-06', '31/07/2026 12:40', '31/07/2026 12:43', null, '31/07/2026 13:35', '', 52, false]];
  const dmy = s => { const m = /(\d+)\/(\d+)\/(\d+) (\d+):(\d+)/.exec(s); return Date.UTC(+m[3], m[2] - 1, +m[1], +m[4], +m[5]) - OFF; };
  /* One sample row as a ticket-like object the SLA functions accept. */
  const sampleTicket = s => ({
    start: dmy(s[1]), received: dmy(s[2]),
    holds: s[3] ? [{ s: dmy(s[3][0]), e: dmy(s[3][1]), override: s[3][2] }] : []
  });

  return { OFF, MIN, DEFAULT_SETTINGS, kig, toInput, fromInput, dayKey, dayStart, hm, nightRule, holdMinutes, closeCalc, slaLeftMin, SAMPLES, dmy, sampleTicket };
});
