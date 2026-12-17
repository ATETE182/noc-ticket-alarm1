/* Checks the SLA rules against the six rows of the tracker sheet. Run: npm test */
const SLA = require('../public/sla.js');
let bad = 0;
const ok = (c, m) => { if (!c) { bad++; console.error('FAIL', m); } else console.log('ok  ', m); };
const s = SLA.DEFAULT_SETTINGS;
for (const row of SLA.SAMPLES) {
  const r = SLA.closeCalc(SLA.sampleTicket(row), SLA.dmy(row[4]), s);
  ok(r.mttr === row[6] && r.breach === row[7], `${row[0]}: MTTR ${r.mttr} (sheet ${row[6]}), ${r.breach ? 'BREACH' : 'NON BREACH'}`);
}
// night rule edges (Kigali time)
const at = x => SLA.dmy(x);
ok(SLA.nightRule(at('01/08/2026 06:59'), s) === at('01/08/2026 07:00'), 'before opening -> same morning 07:00');
ok(SLA.nightRule(at('01/08/2026 18:00'), s) === at('02/08/2026 07:00'), 'at closing -> next morning 07:00');
ok(SLA.nightRule(at('01/08/2026 12:00'), s) === at('01/08/2026 12:00'), 'inside hours -> unchanged');
// open hold counts to the close time
const t = { start: at('01/08/2026 08:00'), received: at('01/08/2026 08:00'), holds: [{ s: at('01/08/2026 09:00'), e: null, override: null }] };
const r = SLA.closeCalc(t, at('01/08/2026 10:00'), s);
ok(r.held === 60 && r.mttr === 60 && !r.breach, 'open hold is closed at the restored time');
ok(SLA.closeCalc({ ...t, holds: [] }, at('01/08/2026 10:01'), s).breach === true, '121 minutes is a breach (limit 120)');
ok(SLA.closeCalc({ ...t, holds: [] }, at('01/08/2026 10:00'), s).breach === false, '120 minutes is not a breach');
process.exit(bad ? 1 : 0);
