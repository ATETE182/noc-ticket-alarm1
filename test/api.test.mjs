/* End-to-end API check against the Worker with the mock Supabase. Start both (see README "Local testing"), then:
   node test/api.test.mjs      (takes about 1 minute: one alarm timer must really run out) */
const BASE = process.env.BASE || 'http://localhost:8787', MOCK = process.env.MOCK || 'http://localhost:9999';
let bad = 0;
const ok = (c, m) => { if (!c) { bad++; console.error('FAIL', m); } else console.log('ok  ', m); };
const login = async email => (await (await fetch(`${MOCK}/__test/login?email=${encodeURIComponent(email)}`)).text());
const as = tok => async (method, path, body) => {
  const r = await fetch(BASE + '/api' + path, { method, headers: { ...(tok ? { authorization: 'Bearer ' + tok } : {}), ...(method === 'GET' ? {} : { 'content-type': 'application/json' }) }, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
  return { status: r.status, j: await r.json().catch(() => ({})) };
};
await fetch(`${MOCK}/__test/reset`);
const ADMIN = 'elvaseth12@gmail.com';
const anon = as(null), admin = as(await login(ADMIN)), stranger = as(await login('stranger@example.com')), agentTok = await login('agent1@example.com'), agent = as(agentTok), sup = as(await login('sup1@example.com'));
const now = Date.now();

// ---- keeping strangers out
let r = await anon('GET', '/state'); ok(r.status === 401, 'no login: state is refused');
r = await anon('GET', '/config'); ok(r.status === 200 && r.j.anonKey && !JSON.stringify(r.j).includes('service'), 'config is public and holds no secret');
r = await as('garbage')('GET', '/state'); ok(r.status === 401, 'a made-up token is refused');
r = await stranger('GET', '/me'); ok(r.status === 200 && r.j.me.status === 'pending', 'a new sign-up is pending and can see its own status');
for (const [m, p] of [['GET', '/state'], ['GET', '/search?q=a'], ['GET', '/report'], ['GET', '/users']]) { r = await stranger(m, p); ok(r.status === 403, `pending user is refused on ${m} ${p}`); }
r = await stranger('POST', '/tickets', { no: 'X-1', start: now, received: now }); ok(r.status === 403, 'pending user cannot create tickets');
r = await agent('GET', '/users'); ok(r.status === 403, 'pending agent cannot list users');
const ex = await login('ghost@example.com'); await fetch(`${MOCK}/__test/expire?token=${ex}`); r = await as(ex)('GET', '/state'); ok(r.status === 401, 'an ended session is refused');

// ---- only the admin manages users
r = await admin('GET', '/users'); ok(r.status === 200 && r.j.users.length === 5, 'admin sees all users, including the pending ones');
const uid = e => r.j.users.find(u => u.email === e).id;
const idOf = async e => (await admin('GET', '/users')).j.users.find(u => u.email === e).id;
r = await admin('POST', `/users/${await idOf('agent1@example.com')}`, { status: 'approved', role: 'agent' }); ok(r.status === 200, 'admin approves an agent');
r = await admin('POST', `/users/${await idOf('sup1@example.com')}`, { status: 'approved', role: 'supervisor' }); ok(r.status === 200, 'admin approves a supervisor');
r = await admin('POST', `/users/${await idOf('stranger@example.com')}`, { status: 'disabled' }); ok(r.status === 200, 'admin rejects a request');
r = await stranger('GET', '/state'); ok(r.status === 403 && r.j.error, 'rejected user stays out');
r = await agent('POST', `/users/${await idOf('stranger@example.com')}`, { status: 'approved' }); ok(r.status === 403, 'an agent cannot approve anyone');
r = await sup('POST', `/users/${await idOf('stranger@example.com')}`, { status: 'approved' }); ok(r.status === 403, 'a supervisor cannot approve anyone');
r = await admin('POST', `/users/${await idOf(ADMIN)}`, { role: 'agent' }); ok(r.status === 403, 'the admin account cannot be demoted');
r = await admin('POST', `/users/${await idOf('agent1@example.com')}`, { role: 'admin' }); ok(r.status === 400, 'nobody can be made a second admin');
r = await admin('POST', '/users/add', { email: 'new@example.com', name: 'New', role: 'agent' }); ok(r.status === 201, 'admin pre-approves an email');
r = await admin('POST', '/users/add', { email: 'bad%@example.com', role: 'agent' }); ok(r.status === 400, 'odd email characters are refused');
r = await admin('POST', '/users/add', { email: 'NEW@example.com', role: 'agent' }); ok(r.status === 409, 'adding the same email twice is refused (any letter case)');
r = await admin('GET', '/users'); ok(r.j.audit.some(a => a.action === 'user changed'), 'approvals are in the audit log');
const wild = as(await login('%@example.com')); r = await wild('GET', '/state'); ok(r.status === 403, 'an email made of wildcards does not match other users');
const under = as(await login('agent_@example.com')); r = await under('GET', '/state'); ok(r.status === 403, 'an underscore does not match another address');

// ---- tickets as an agent
r = await agent('GET', '/state'); ok(r.status === 200 && r.j.settings.limit === 120 && r.j.settings.idle === 60 && r.j.me.role === 'agent', 'agent loads the state with settings and own role');
r = await agent('POST', '/tickets', { no: 'T-1', start: now - 600e3, received: now - 300e3, area: 'Nyamata', impact: 'No Internet', etaMinutes: 50 });
ok(r.status === 201 && r.j.ticket.eta.state === 'running' && r.j.ticket.events.length === 2 && r.j.ticket.events[0].by === 'agent1', 'create ticket with ETA, history names the agent');
const id = r.j.ticket.id;
r = await agent('POST', '/tickets', { no: 'T-1', start: now, received: now }); ok(r.status === 409, 'duplicate ticket ID is refused');
r = await agent('POST', '/tickets', { no: '', start: now, received: now }); ok(r.status === 400, 'empty ticket ID is refused');
r = await fetch(BASE + '/api/tickets', { method: 'POST', headers: { authorization: 'Bearer ' + agentTok }, body: '{}' }); ok(r.status === 415, 'writes without a JSON content type are refused');
r = await agent('POST', '/tickets/bulk', { tickets: [{ no: 'B-1', area: 'A' }, { no: 'B-2' }], start: now, received: now, etaMinutes: 30 }); ok(r.status === 201 && r.j.tickets.length === 2 && r.j.tickets[0].eta, 'bulk create with ETA');
const b1 = r.j.tickets[0].id;
r = await agent('POST', '/tickets/bulk', { tickets: [{ no: 'B-3' }, { no: 'B-1' }], start: now, received: now }); ok(r.status === 409 && /B-1/.test(r.j.error), 'bulk with a duplicate is refused');
r = await agent('GET', '/state'); ok(!r.j.tickets.some(t => t.no === 'B-3'), 'refused bulk created nothing');
r = await agent('POST', '/tickets/eta-bulk', { ids: [id, b1], minutes: 20 }); ok(r.j.updated === 0 && r.j.skipped === 2, 'bulk ETA skips tickets that already have an ETA');
r = await agent('POST', `/tickets/${id}/etr`, { minutes: 60, reason: 'Fiber repair or splicing' }); ok(r.j.ticket.etr.state === 'running' && r.j.ticket.etr.reason.startsWith('Fiber'), 'set ETR');
r = await agent('POST', `/tickets/${id}/hold`, { reason: 'Waiting for customer' }); ok(r.j.ticket.status === 'on_hold' && r.j.ticket.holds.length === 1 && r.j.ticket.holds[0].e == null, 'hold');
r = await agent('POST', `/tickets/${id}/hold`, { reason: 'again' }); ok(r.status === 409, 'second hold is refused');
r = await agent('POST', `/tickets/${id}/resume`); ok(r.j.ticket.status === 'open' && r.j.ticket.holds[0].e != null, 'resume closes the hold');
r = await agent('POST', `/tickets/${id}/resume`); ok(r.status === 409, 'resume when not on hold is refused');
r = await agent('PATCH', `/tickets/${id}`, { area: 'Kicukiro', impact: 'No Internet', contact: '', domain: '', group: 'DARCOM', start: now - 600e3, received: now - 300e3 });
ok(r.j.ticket.area === 'Kicukiro' && r.j.ticket.events.at(-1).a === 'edited' && r.j.ticket.events.at(-1).n === 'area, group', 'edit logs the changed fields');
r = await agent('POST', `/tickets/${id}/alarm`, { kind: 'eta', action: 'ack' }); ok(r.j.ticket.eta.state === 'running', 'ack on a timer that is not ringing does nothing');
r = await agent('POST', `/tickets/${id}/close`, { restored: now - 400e3, restReason: 'x' }); ok(r.status === 400 && /before/.test(r.j.error), 'restored before received is refused');
r = await agent('POST', `/tickets/${id}/close`, { restored: now, restReason: '' }); ok(r.status === 400, 'restoration reason is required');
const par = await Promise.all([1, 2, 3, 4].map(i => agent('POST', `/tickets/${id}/close`, { restored: now - i * 1000, restReason: 'r' + i })));
ok(par.filter(x => x.status === 200).length === 1, `of 4 simultaneous closes exactly one wins (${par.map(x => x.status).join(',')})`);
r = await agent('GET', '/state'); const closed = r.j.tickets.find(t => t.id === id);
ok(closed.status === 'restored' && closed.eta.state === 'cancelled' && closed.etr.state === 'cancelled' && typeof closed.mttr === 'number' && closed.events.filter(e => e.a === 'restored').length === 1 && closed.events.find(e => e.a === 'restored').by === 'agent1', 'closed: timers cancelled, one restored event, names who closed it');
r = await agent('POST', `/tickets/${id}/close`, { restored: now, restReason: 'again' }); ok(r.status === 409, 'closing twice is refused');
r = await agent('PATCH', `/tickets/${id}`, { area: 'x', start: now, received: now }); ok(r.status === 409, 'a closed ticket cannot be edited as a normal edit');

// ---- corrections: supervisor only
r = await agent('POST', `/tickets/${id}/correct`, { restored: now - 1e5, restReason: 'Fixed' }); ok(r.status === 403, 'an agent cannot correct a closed ticket');
r = await sup('POST', `/tickets/${id}/correct`, { restored: now - 120e3, restReason: 'Customer power restored' });
ok(r.status === 200 && r.j.ticket.restReason === 'Customer power restored' && r.j.ticket.events.at(-1).a === 'corrected' && r.j.ticket.events.at(-1).by === 'sup1', 'a supervisor corrects it and the history says who');
r = await sup('POST', `/tickets/${b1}/correct`, { restReason: 'x' }); ok(r.status === 409, 'only closed tickets can be corrected');

// ---- settings: admin only
r = await sup('PUT', '/settings', { limit: 100, eta: 40, ws: '08:00', we: '17:00', idle: 30 }); ok(r.status === 403, 'a supervisor cannot change settings');
r = await agent('PUT', '/settings', { limit: 100, eta: 40, ws: '08:00', we: '17:00' }); ok(r.status === 403, 'an agent cannot change settings');
r = await admin('PUT', '/settings', { limit: 100, eta: 40, ws: '08:00', we: '17:00', idle: 30 }); ok(r.j.settings.limit === 100 && r.j.settings.ws === '08:00' && r.j.settings.idle === 30, 'admin saves settings including idle minutes');
r = await admin('PUT', '/settings', { limit: 100, eta: 40, ws: '18:00', we: '07:00' }); ok(r.status === 400, 'working hours must start before they end');
r = await admin('PUT', '/settings', { limit: 100, eta: 40, ws: '08:00', we: '17:00', idle: 1 }); ok(r.status === 400, 'idle time below 5 minutes is refused');
await admin('PUT', '/settings', { limit: 120, eta: 50, ws: '07:00', we: '18:00', idle: 60 });

// ---- samples reproduce the sheet (admin only)
r = await agent('POST', '/samples/load', {}); ok(r.status === 403, 'an agent cannot load samples');
r = await admin('POST', '/samples/load', {}); ok(r.status === 200, 'admin loads samples');
await admin('POST', '/samples/load', {});
const day1 = '2026-07-31', rep = await sup('GET', `/report?from=${day1}&to=2026-08-01`);
const want = { 'SAMPLE-01': [168, true], 'SAMPLE-02': [152, true], 'SAMPLE-03': [316, true], 'SAMPLE-04': [93, false], 'SAMPLE-05': [151, true], 'SAMPLE-06': [52, false] };
ok(rep.status === 200 && rep.j.tickets.length === 6, 'report lists the six closed sample rows');
for (const [no, [mttr, br]] of Object.entries(want)) { const t = rep.j.tickets.find(x => x.no === no); ok(t && t.mttr === mttr && t.breach === br, `${no} MTTR ${t && t.mttr} breach ${t && t.breach}`); }
ok(rep.j.tickets.find(t => t.no === 'SAMPLE-01').holds[0].override === 43, 'SAMPLE-01 keeps the 43 minute hold');
ok(rep.j.open.some(o => o.no === 'SAMPLE-07') && rep.j.mtdAvg > 0, 'report has the still-open list and the month-to-date average');
r = await admin('GET', '/search?q=SAMPLE'); ok(r.j.tickets.filter(t => t.no.startsWith('SAMPLE-')).length === 7, 'loading samples twice does not duplicate them');
r = await agent('GET', `/report?from=${day1}&to=2026-08-01`); ok(r.status === 200 && !r.j.tickets.some(t => t.no.startsWith('SAMPLE-')) && r.j.tickets.every(t => t.reportDate === r.j.to) && r.j.from === r.j.to && r.j.mtdAvg === null, 'an agent only gets today and no month-to-date figure');
r = await agent('GET', '/search?q=nyamata%20no&status=all'); ok(r.status === 200, 'search works for an agent');
r = await agent('GET', '/search?q=' + encodeURIComponent('x),or(id.gt.0')); ok(r.status === 200 && r.j.tickets.length === 0, 'search input cannot inject filters');
r = await agent('GET', '/state'); ok(!r.j.tickets.some(t => t.no.startsWith('SAMPLE-0') && t.status === 'restored'), 'old closed tickets are not part of the live state');

// ---- remove a user
r = await admin('POST', `/users/${await idOf('new@example.com')}/remove`); ok(r.status === 200, 'admin removes a user with no history');
r = await admin('POST', `/users/${await idOf('agent1@example.com')}/remove`); ok(r.status === 409, 'a user with history cannot be removed, only disabled');

// ---- shared alarm
r = await agent('POST', '/tickets', { no: 'ALARM-1', start: now, received: now, etaMinutes: 1 }); const aid = r.j.ticket.id;
console.log('waiting 62 s for a 1 minute ETA to run out...');
await new Promise(res => setTimeout(res, 62000));
r = await sup('GET', '/state'); ok(r.j.tickets.find(t => t.id === aid).eta.state === 'fired', 'ETA that ran out is fired and visible to another user');
await agent('GET', '/state'); r = await agent('GET', '/state');
ok(r.j.tickets.find(t => t.id === aid).events.filter(e => e.a === 'alarm fired').length === 1, 'alarm fired is logged once');
r = await sup('POST', `/tickets/${aid}/alarm`, { kind: 'eta', action: 'ack' }); ok(r.j.ticket.eta.state === 'acknowledged' && r.j.ticket.events.at(-1).by === 'sup1', 'acknowledging by one user is seen by all, with a name');
r = await agent('POST', `/tickets/${aid}/alarm`, { kind: 'eta', action: 'ack' }); ok(r.status === 200 && r.j.ticket.events.filter(e => /acknowledged/.test(e.a)).length === 1, 'a second acknowledge does nothing');
process.exit(bad ? 1 : 0);
