/* End-to-end API check against a running Worker with an EMPTY local database.
   Start it with `npm run dev`, then: BASE=http://localhost:8787 node test/api.test.mjs */
const BASE = process.env.BASE || 'http://localhost:8787';
let bad = 0;
const ok = (c, m) => { if (!c) { bad++; console.error('FAIL', m); } else console.log('ok  ', m); };
const call = async (method, path, body) => {
  const r = await fetch(BASE + '/api' + path, { method, headers: method === 'GET' ? {} : { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
  return { status: r.status, j: await r.json().catch(() => ({})) };
};
const kig = (d, h, m) => Date.UTC(2026, 7, d, h, m) - 2 * 3600e3;   // August 2026, Kigali time
const now = Date.now();

let r = await call('GET', '/state');
ok(r.status === 200 && r.j.settings.limit === 120 && Array.isArray(r.j.tickets), 'state loads with default settings');

r = await call('POST', '/tickets', { no: 'T-1', start: now - 600e3, received: now - 300e3, area: 'Nyamata', impact: 'No Internet', etaMinutes: 50 });
ok(r.status === 201 && r.j.ticket.eta.state === 'running' && r.j.ticket.events.length === 2, 'create ticket with ETA');
const id = r.j.ticket.id;
r = await call('POST', '/tickets', { no: 'T-1', start: now, received: now });
ok(r.status === 409, 'duplicate ticket ID is refused');
r = await call('POST', '/tickets', { no: '', start: now, received: now });
ok(r.status === 400, 'empty ticket ID is refused');
r = await fetch(BASE + '/api/tickets', { method: 'POST', body: '{}' });
ok(r.status === 415, 'writes without a JSON content type are refused');

r = await call('POST', '/tickets/bulk', { tickets: [{ no: 'B-1', area: 'A' }, { no: 'B-2' }], start: now, received: now, etaMinutes: 30 });
ok(r.status === 201 && r.j.tickets.length === 2, 'bulk create');
r = await call('POST', '/tickets/bulk', { tickets: [{ no: 'B-3' }, { no: 'B-1' }], start: now, received: now });
ok(r.status === 409 && /B-1/.test(r.j.error), 'bulk with a duplicate is refused');
r = await call('GET', '/state');
ok(!r.j.tickets.some(t => t.no === 'B-3'), 'refused bulk created nothing');

r = await call('POST', '/tickets/eta-bulk', { ids: [id, r.j.tickets.find(t => t.no === 'B-1').id], minutes: 20 });
ok(r.j.updated === 0 && r.j.skipped === 2, 'bulk ETA skips tickets that already have an ETA');

r = await call('POST', `/tickets/${id}/etr`, { minutes: 60, reason: 'Fiber repair or splicing' });
ok(r.j.ticket.etr.state === 'running' && r.j.ticket.etr.reason.startsWith('Fiber'), 'set ETR');
r = await call('POST', `/tickets/${id}/hold`, { reason: 'Waiting for customer' });
ok(r.j.ticket.status === 'on_hold' && r.j.ticket.holds.length === 1 && r.j.ticket.holds[0].e == null, 'hold');
r = await call('POST', `/tickets/${id}/hold`, { reason: 'again' });
ok(r.status === 409, 'second hold is refused');
r = await call('POST', `/tickets/${id}/resume`);
ok(r.j.ticket.status === 'open' && r.j.ticket.holds[0].e != null, 'resume closes the hold');
r = await call('POST', `/tickets/${id}/resume`);
ok(r.status === 409, 'resume when not on hold is refused');
r = await call('PATCH', `/tickets/${id}`, { area: 'Kicukiro', impact: 'No Internet', contact: '', domain: '', group: 'DARCOM', start: now - 600e3, received: now - 300e3 });
ok(r.j.ticket.area === 'Kicukiro' && r.j.ticket.events.at(-1).a === 'edited' && r.j.ticket.events.at(-1).n === 'area, group', 'edit logs the changed fields');

// timers: shorten an ETA to fire, then check shared alarm state
r = await call('POST', `/tickets/${id}/alarm`, { kind: 'eta', action: 'ack' });
ok(r.j.ticket.eta.state === 'running', 'ack on a timer that is not ringing does nothing');
// Close: breach needs a reason, restored time checked, server computes the numbers
r = await call('POST', `/tickets/${id}/close`, { restored: now - 400e3, restReason: 'x' });
ok(r.status === 400 && /before/.test(r.j.error), 'restored before received is refused');
r = await call('POST', `/tickets/${id}/close`, { restored: now, restReason: '' });
ok(r.status === 400, 'restoration reason is required');
r = await call('POST', `/tickets/${id}/close`, { restored: now, restReason: 'Fiber repaired or spliced' });
ok(r.status === 200 && r.j.ticket.status === 'restored' && r.j.ticket.eta.state === 'cancelled' && r.j.ticket.etr.state === 'cancelled' && typeof r.j.ticket.mttr === 'number', 'close ticket, running timers cancelled');
r = await call('POST', `/tickets/${id}/close`, { restored: now, restReason: 'again' });
ok(r.status === 409, 'closing twice is refused');
r = await call('PATCH', `/tickets/${id}`, { area: 'x', start: now, received: now });
ok(r.status === 409, 'a closed ticket cannot be edited');

// Samples: the server must reproduce the sheet
r = await call('POST', '/samples/load', {});
ok(r.status === 200, 'load samples');
r = await call('GET', '/state');
const want = { 'SAMPLE-01': [168, true], 'SAMPLE-02': [152, true], 'SAMPLE-03': [316, true], 'SAMPLE-04': [93, false], 'SAMPLE-05': [151, true], 'SAMPLE-06': [52, false] };
for (const [no, [mttr, br]] of Object.entries(want)) { const t = r.j.tickets.find(x => x.no === no); ok(t && t.mttr === mttr && t.breach === br, `${no} MTTR ${t && t.mttr} breach ${t && t.breach}`); }
ok(r.j.tickets.find(t => t.no === 'SAMPLE-07').status === 'open', 'SAMPLE-07 is open');
ok(r.j.tickets.find(t => t.no === 'SAMPLE-01').holds[0].override === 43, 'SAMPLE-01 keeps the 43 minute hold');
await call('POST', '/samples/load', {});
r = await call('GET', '/state');
ok(r.j.tickets.filter(t => t.no.startsWith('SAMPLE-')).length === 7, 'loading samples twice does not duplicate them');

// Settings
r = await call('PUT', '/settings', { limit: 100, eta: 40, ws: '08:00', we: '17:00' });
ok(r.j.settings.limit === 100 && r.j.settings.ws === '08:00', 'save settings');
r = await call('PUT', '/settings', { limit: 100, eta: 40, ws: '18:00', we: '07:00' });
ok(r.status === 400, 'working hours must start before they end');
await call('PUT', '/settings', { limit: 120, eta: 50, ws: '07:00', we: '18:00' });

// Alarm state: a ticket whose ETA already ran out becomes "fired" for everyone, then can be acknowledged once
r = await call('POST', '/tickets', { no: 'ALARM-1', start: now, received: now, etaMinutes: 1 });
const aid = r.j.ticket.id;
console.log('waiting 62 s for a 1 minute ETA to run out...');
await new Promise(res => setTimeout(res, 62000));
r = await call('GET', '/state');
ok(r.j.tickets.find(t => t.id === aid).eta.state === 'fired', 'ETA that ran out is fired on the server');
ok(r.j.tickets.find(t => t.id === aid).events.filter(e => e.a === 'alarm fired').length === 1, 'alarm fired is logged once');
await call('GET', '/state');
r = await call('GET', '/state');
ok(r.j.tickets.find(t => t.id === aid).events.filter(e => e.a === 'alarm fired').length === 1, 'repeated reads do not log it again');
r = await call('POST', `/tickets/${aid}/alarm`, { kind: 'eta', action: 'snooze' });
ok(r.j.ticket.eta.state === 'running' && r.j.ticket.eta.endsAt > Date.now(), 'snooze restarts the timer');
process.exit(bad ? 1 : 0);
