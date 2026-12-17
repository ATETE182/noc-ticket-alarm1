/* NOC ticket tracker API (Cloudflare Worker + Supabase).
   Static files in /public are served by Cloudflare. Only /api/* reaches this Worker (see wrangler.jsonc).
   Every route except /api/config and /api/health needs a valid Supabase login, and almost all need an APPROVED user.
   The SLA rules come from public/sla.js, the same file the page uses. */
import SLA from '../public/sla.js';
import { HttpError, json, text, whole, when, durLong, chunk, isEmail, MIN_TS, DAY } from './http.js';
import { client, findUser, getSettings, settingKey, loadTickets, withDetails, loadOne, rowOf, event, audit, iso, ms, q } from './supabase.js';

const { MIN } = SLA;
const SUP = ['supervisor', 'admin'];
const need = (who, roles) => { if (!roles.includes(who.role)) throw new HttpError(403, 'Your role is not allowed to do this.', 'forbidden'); };

const routes = [];
const route = (method, path, opts, fn) => routes.push({ method, path, open: opts.open, anon: opts.anon, re: new RegExp('^' + path.replace(':id', '(\\d+)') + '$'), fn });

/* ---------- public ---------- */
route('GET', '/api/health', { anon: true }, async ({ env }) => json({ ok: true, configured: !!(env.SUPABASE_URL && env.SUPABASE_ANON_KEY && env.SUPABASE_SERVICE_ROLE_KEY) }));
/* The Supabase URL and the public (anon) key are meant to be public; the page needs them to ask for the email code. */
route('GET', '/api/config', { anon: true }, async ({ env }) => {
  if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) throw new HttpError(503, 'The server is not connected to Supabase yet.', 'not_configured');
  return json({ supabaseUrl: env.SUPABASE_URL, anonKey: env.SUPABASE_ANON_KEY });
});

/* ---------- who am I (works for pending users too, so they can see "waiting for approval") ---------- */
route('GET', '/api/me', { open: true }, async ({ who }) => json({ me: { email: who.email, name: who.name, role: who.role, status: who.status } }));
route('POST', '/api/session', { open: true }, async ({ db, who }) => { await audit(db, who, 'login', who.status); return json({ ok: true }); });

/* ---------- state: open tickets + today's closed ones, refreshed by every screen ---------- */
async function fireDue(db) {
  const now = Date.now();
  const fired = await db.patch(`timers?state=eq.running&kind=in.(eta,etr)&ends_at=lte.${encodeURIComponent(iso(now))}`, { state: 'fired' });
  if (fired.length) await db.insert('events', fired.map(t => event(t.ticket_id, null, t.kind === 'eta' ? 'alarm fired' : 'ETR passed', '', ms(t.ends_at))));
}
route('GET', '/api/state', {}, async ({ db, who }) => {
  await fireDue(db);
  const now = Date.now(), today = SLA.dayKey(now);
  const [settings, tickets, pending] = await Promise.all([getSettings(db), loadTickets(db, `or=(status.neq.restored,report_date.gte.${today})&order=id.asc`), who.role === 'admin' ? db.get('users?select=id&status=eq.pending') : Promise.resolve([])]);
  return json({ now, settings, me: { email: who.email, name: who.name, role: who.role, status: who.status }, pending: pending.length, tickets });
});

/* ---------- reports and search (read from the database on demand, so the live state stays small) ---------- */
const dayOk = s => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s);
route('GET', '/api/report', {}, async ({ db, who, url }) => {
  const today = SLA.dayKey(Date.now());
  let from = url.searchParams.get('from') || today, to = url.searchParams.get('to') || from;
  if (!dayOk(from) || !dayOk(to)) throw new HttpError(400, 'Dates must look like 2026-08-01.');
  if (!SUP.includes(who.role)) { from = today; to = today; }          // agents see today only; supervisors see all days
  if (to < from) to = from;
  const month = to.slice(0, 8) + '01', cutoff = SLA.dayStart(to) + DAY;
  const [rows, mtdRows, stillOpen, closedAfter] = await Promise.all([
    loadTickets(db, `status=eq.restored&report_date=gte.${from}&report_date=lte.${to}&order=restored_time.asc`),
    SUP.includes(who.role) ? db.all(`tickets?select=mttr_minutes&status=eq.restored&report_date=gte.${month}&report_date=lte.${to}`) : Promise.resolve(null),
    db.all(`tickets?select=id,ticket_no,area,received_time&status=neq.restored&received_time=lt.${encodeURIComponent(iso(cutoff))}&order=received_time.asc`),
    db.all(`tickets?select=id,ticket_no,area,received_time&status=eq.restored&received_time=lt.${encodeURIComponent(iso(cutoff))}&restored_time=gte.${encodeURIComponent(iso(cutoff))}&order=received_time.asc`)]);
  const settings = await getSettings(db);
  const open = [...stillOpen, ...closedAfter].sort((a, b) => ms(a.received_time) - ms(b.received_time)).map(r => { const rc = ms(r.received_time), clock = SLA.nightRule(rc, settings); return { no: r.ticket_no, area: r.area || '', received: rc, clock, leftMin: Math.floor((clock + settings.limit * MIN - cutoff) / MIN) }; });
  const mtd = mtdRows && mtdRows.length ? mtdRows.reduce((s, r) => s + (r.mttr_minutes || 0), 0) / mtdRows.length : (mtdRows ? 0 : null);
  return json({ from, to, tickets: rows, open, mtdAvg: mtd });
});
const wordOr = w => { const x = w.replace(/[^\p{L}\p{N}@.\-/+ ]/gu, '').trim(); return x ? `or(ticket_no.ilike.*${x}*,area.ilike.*${x}*,impact.ilike.*${x}*,contact_number.ilike.*${x}*,affected_domain.ilike.*${x}*,breach_reason.ilike.*${x}*,restoration_reason.ilike.*${x}*,assignment_group.ilike.*${x}*)` : null; };
route('GET', '/api/search', {}, async ({ db, url }) => {
  const words = (url.searchParams.get('q') || '').split(/\s+/).filter(Boolean).slice(0, 6).map(wordOr).filter(Boolean);
  const status = url.searchParams.get('status') || 'all';
  const parts = [`select=*`, `order=id.desc`, `limit=200`];
  if (words.length) parts.push(`and=(${words.join(',')})`);
  if (['open', 'on_hold', 'restored'].includes(status)) parts.push(`status=eq.${status}`);
  const rows = await db.get(`tickets?${parts.join('&')}`);
  return json({ tickets: await withDetails(db, rows), capped: rows.length >= 200 });
});

/* ---------- creating and editing tickets ---------- */
function ticketFields(b, now) {
  return {
    no: text(b.no, 'Ticket ID', { max: 64, required: true }),
    start: when(b.start, 'Time created by Veriboard', now), received: when(b.received, 'Time received', now),
    area: text(b.area, 'Affected area'), impact: text(b.impact, 'Impact'), contact: text(b.contact, 'Contact number', { max: 100 }),
    domain: text(b.domain, 'Customer login ID'), group: text(b.group, 'Assignment group', { max: 100 })
  };
}
const rowFrom = (f, who) => ({ ticket_no: f.no, status: 'open', start_time: iso(f.start), received_time: iso(f.received), area: f.area, impact: f.impact, contact_number: f.contact, affected_domain: f.domain, assignment_group: f.group, created_by: who.id });
const isDupe = e => e && (e.status === 409 || (e.pg && e.pg.code === '23505'));
const timerRow = (ticketId, kind, minutes, reason, now) => ({ ticket_id: ticketId, kind, ends_at: iso(now + minutes * MIN), minutes, state: 'running', snoozed_until: null, reason: reason || null });
const qList = nos => nos.map(q).join(',');

route('POST', '/api/tickets', { }, async ({ db, body, who }) => {
  const now = Date.now(), f = ticketFields(body, now), etaMin = body.etaMinutes ? whole(body.etaMinutes, 'ETA minutes', 1, 600) : 0;
  let row;
  try { [row] = await db.insert('tickets', [rowFrom(f, who)]); } catch (e) { if (isDupe(e)) throw new HttpError(409, 'A ticket with this ID already exists.'); throw e; }
  const ev = [event(row.id, who.id, 'created', '', f.received)];
  if (etaMin) { await db.upsert('timers', [timerRow(row.id, 'eta', etaMin, null, now)], 'ticket_id,kind'); ev.push(event(row.id, who.id, 'team on the way', `${etaMin} min countdown`, now)); }
  await db.insert('events', ev);
  return json({ ticket: await loadOne(db, row.id) }, 201);
});

route('POST', '/api/tickets/bulk', {}, async ({ db, body, who }) => {
  const now = Date.now(), list = Array.isArray(body.tickets) ? body.tickets : [];
  if (!list.length) throw new HttpError(400, 'Type at least one ticket ID.');
  if (list.length > 200) throw new HttpError(400, 'At most 200 tickets at a time.');
  const start = when(body.start, 'Time created by Veriboard', now), received = when(body.received, 'Time received', now);
  const etaMin = body.etaMinutes ? whole(body.etaMinutes, 'ETA minutes', 1, 600) : 0;
  const fields = list.map(l => ticketFields({ no: l.no, area: l.area, impact: l.impact, start, received }, now));
  const nos = fields.map(f => f.no), seen = new Set(), repeated = nos.filter(n => { const d = seen.has(n); seen.add(n); return d; });
  const clash = [];
  for (const part of chunk([...seen], 60)) clash.push(...(await db.get(`tickets?select=ticket_no&ticket_no=in.(${qList(part)})`)).map(r => r.ticket_no));
  const bad = [...new Set([...repeated, ...clash])];
  if (bad.length) throw new HttpError(409, `These IDs already exist or are repeated: ${bad.join(', ')}. Fix them and try again.`);
  let rows;
  try { rows = await db.insert('tickets', fields.map(f => rowFrom(f, who))); } catch (e) { if (isDupe(e)) throw new HttpError(409, 'One of these ticket IDs already exists.'); throw e; }
  const ev = rows.map(r => event(r.id, who.id, 'created', '', received));
  if (etaMin) { await db.upsert('timers', rows.map(r => timerRow(r.id, 'eta', etaMin, null, now)), 'ticket_id,kind'); ev.push(...rows.map(r => event(r.id, who.id, 'team on the way', `${etaMin} min countdown`, now))); }
  await db.insert('events', ev);
  return json({ tickets: await withDetails(db, rows) }, 201);
});

const EDIT_COLS = { area: 'area', impact: 'impact', contact: 'contact_number', domain: 'affected_domain', group: 'assignment_group', start: 'start_time', received: 'received_time' };
const asNum = (k, v) => (k === 'start' || k === 'received' ? ms(v) : v || '');
route('PATCH', '/api/tickets/:id', {}, async ({ db, id, body, who }) => {
  const r = await rowOf(db, id);
  if (r.status === 'restored') throw new HttpError(409, 'This ticket is already closed.');
  const now = Date.now(), f = ticketFields({ ...body, no: r.ticket_no }, now);
  const changed = Object.keys(EDIT_COLS).filter(k => asNum(k, r[EDIT_COLS[k]]) !== f[k]);
  if (changed.length) {
    const upd = await db.patch(`tickets?id=eq.${id}&status=neq.restored`, Object.fromEntries(changed.map(k => [EDIT_COLS[k], k === 'start' || k === 'received' ? iso(f[k]) : f[k]])));
    if (!upd.length) throw new HttpError(409, 'Someone else just changed this ticket. The screen has been refreshed.');
    await db.insert('events', [event(id, who.id, 'edited', changed.join(', '), now)]);
  }
  return json({ ticket: await loadOne(db, id) });
});

/* ---------- ETA / ETR / alarms ---------- */
async function openRow(db, id) { const r = await rowOf(db, id); if (r.status === 'restored') throw new HttpError(409, 'This ticket is already closed.'); return r; }
route('POST', '/api/tickets/:id/eta', {}, async ({ db, id, body, who }) => {
  await openRow(db, id); const minutes = whole(body.minutes, 'ETA minutes', 1, 600), now = Date.now();
  const had = (await db.get(`timers?select=id&ticket_id=eq.${id}&kind=eq.eta`)).length > 0;
  await db.upsert('timers', [timerRow(id, 'eta', minutes, null, now)], 'ticket_id,kind');
  await db.insert('events', [event(id, who.id, had ? 'ETA edited' : 'team on the way', `${minutes} min countdown`, now)]);
  return json({ ticket: await loadOne(db, id) });
});
route('POST', '/api/tickets/eta-bulk', {}, async ({ db, body, who }) => {
  const minutes = whole(body.minutes, 'ETA minutes', 1, 600), ids = [...new Set(Array.isArray(body.ids) ? body.ids.map(Number) : [])];
  if (!ids.length || ids.length > 200 || ids.some(i => !Number.isInteger(i))) throw new HttpError(400, 'Tick between 1 and 200 tickets.');
  const now = Date.now(), open = [], withEta = new Set();
  for (const part of chunk(ids, 80)) {
    open.push(...(await db.get(`tickets?select=id&id=in.(${part.join(',')})&status=neq.restored`)).map(r => r.id));
    (await db.get(`timers?select=ticket_id&kind=eq.eta&ticket_id=in.(${part.join(',')})`)).forEach(r => withEta.add(r.ticket_id));
  }
  const todo = open.filter(i => !withEta.has(i));
  if (todo.length) {
    await db.upsert('timers', todo.map(i => timerRow(i, 'eta', minutes, null, now)), 'ticket_id,kind');
    await db.insert('events', todo.map(i => event(i, who.id, 'team on the way', `${minutes} min countdown`, now)));
  }
  return json({ tickets: await withDetails(db, todo.length ? await db.get(`tickets?select=*&id=in.(${todo.join(',')})`) : []), updated: todo.length, skipped: ids.length - todo.length });
});
route('POST', '/api/tickets/:id/etr', {}, async ({ db, id, body, who }) => {
  await openRow(db, id);
  const minutes = whole(body.minutes, 'ETR minutes', 1, 1440), reason = text(body.reason, 'Reason for the restoration plan', { required: true }), now = Date.now();
  await db.upsert('timers', [timerRow(id, 'etr', minutes, reason, now)], 'ticket_id,kind');
  await db.insert('events', [event(id, who.id, 'ETR set', `${minutes} min · ${reason}`, now)]);
  return json({ ticket: await loadOne(db, id) });
});
/* Acknowledge or snooze a ringing alarm. If someone else already did it, nothing changes and the current ticket comes back. */
route('POST', '/api/tickets/:id/alarm', {}, async ({ db, id, body, who }) => {
  const kind = body.kind === 'etr' ? 'etr' : body.kind === 'eta' ? 'eta' : null, act = body.action;
  if (!kind || !['ack', 'snooze'].includes(act)) throw new HttpError(400, 'Unknown alarm action.');
  await openRow(db, id);
  const now = Date.now();
  const upd = await db.patch(`timers?ticket_id=eq.${id}&kind=eq.${kind}&state=eq.fired`, act === 'ack' ? { state: 'acknowledged' } : { state: 'running', ends_at: iso(now + 2 * MIN), snoozed_until: iso(now + 2 * MIN) });
  if (upd.length) await db.insert('events', [event(id, who.id, kind.toUpperCase() + ' alarm ' + (act === 'ack' ? 'acknowledged' : 'snoozed'), act === 'snooze' ? '2 min' : '', now)]);
  return json({ ticket: await loadOne(db, id) });
});

/* ---------- hold / resume ---------- */
route('POST', '/api/tickets/:id/hold', {}, async ({ db, id, body, who }) => {
  const r = await openRow(db, id);
  if (r.status === 'on_hold') throw new HttpError(409, 'This ticket is already on hold.');
  const reason = text(body.reason, 'Hold reason', { max: 200 }) || 'Customer unreachable', now = Date.now();
  const upd = await db.patch(`tickets?id=eq.${id}&status=eq.open`, { status: 'on_hold' });
  if (!upd.length) throw new HttpError(409, 'Someone else just changed this ticket. The screen has been refreshed.');
  await db.insert('holds', [{ ticket_id: id, hold_start: iso(now), reason }]);
  await db.insert('events', [event(id, who.id, 'hold', reason, now)]);
  return json({ ticket: await loadOne(db, id) });
});
route('POST', '/api/tickets/:id/resume', {}, async ({ db, id, who }) => {
  const r = await openRow(db, id);
  if (r.status !== 'on_hold') throw new HttpError(409, 'This ticket is not on hold.');
  const now = Date.now();
  const upd = await db.patch(`tickets?id=eq.${id}&status=eq.on_hold`, { status: 'open' });
  if (!upd.length) throw new HttpError(409, 'Someone else just changed this ticket. The screen has been refreshed.');
  await db.patch(`holds?ticket_id=eq.${id}&hold_end=is.null`, { hold_end: iso(now) });
  await db.insert('events', [event(id, who.id, 'resume', '', now)]);
  return json({ ticket: await loadOne(db, id) });
});

/* ---------- closing and correcting ---------- */
const holdsOf = async (db, id) => (await db.get(`holds?select=*&ticket_id=eq.${id}&order=id.asc`)).map(h => ({ s: ms(h.hold_start), e: ms(h.hold_end), override: h.minutes_override }));
const closeNote = (c, restReason) => `MTTR ${durLong(Math.max(c.mttr, 0))}, ${c.breach ? 'BREACH' : 'NON BREACH'} · restored by: ${restReason}`;
/* The server works out MTTR, wastage and breach itself, from the stored times and the current settings. */
route('POST', '/api/tickets/:id/close', {}, async ({ db, id, body, who }) => {
  const r = await openRow(db, id), now = Date.now();
  const restored = whole(body.restored, 'Time service restored', MIN_TS, now + DAY);
  const received = ms(r.received_time);
  if (restored < received) throw new HttpError(400, 'Restored time cannot be before the time received.');
  const restReason = text(body.restReason, 'Reason for restoration', { required: true }), reason = text(body.reason, 'Breach reason');
  const c = SLA.closeCalc({ start: ms(r.start_time), received, holds: await holdsOf(db, id) }, restored, await getSettings(db));
  if (c.breach && !reason) throw new HttpError(400, 'This ticket is a breach. Choose or type a reason.');
  const upd = await db.patch(`tickets?id=eq.${id}&status=neq.restored`, {
    status: 'restored', restored_time: iso(restored), clock_start: iso(c.clock), wastage_minutes: c.wastage, hold_total_minutes: c.held, mttr_minutes: c.mttr, breach: c.breach,
    breach_reason: c.breach ? reason : '', restoration_reason: restReason, report_date: SLA.dayKey(restored), closed_at: iso(now), closed_by: who.id });
  if (!upd.length) throw new HttpError(409, 'Someone else just changed this ticket. The screen has been refreshed.');
  await db.patch(`timers?ticket_id=eq.${id}&state=eq.running`, { state: 'cancelled' });
  await db.patch(`holds?ticket_id=eq.${id}&hold_end=is.null`, { hold_end: iso(restored) });
  await db.insert('events', [event(id, who.id, 'restored', closeNote(c, restReason), restored)]);
  return json({ ticket: await loadOne(db, id) });
});
/* Supervisors and the admin can correct a closed ticket. The history records what changed and who did it. */
route('POST', '/api/tickets/:id/correct', {}, async ({ db, id, body, who }) => {
  need(who, SUP);
  const r = await rowOf(db, id), now = Date.now();
  if (r.status !== 'restored') throw new HttpError(409, 'Only a closed ticket can be corrected.');
  const f = ticketFields({ ...body, no: r.ticket_no, start: body.start ?? ms(r.start_time), received: body.received ?? ms(r.received_time) }, now);
  const restored = whole(body.restored ?? ms(r.restored_time), 'Time service restored', MIN_TS, now + DAY);
  if (restored < f.received) throw new HttpError(400, 'Restored time cannot be before the time received.');
  const restReason = text(body.restReason ?? r.restoration_reason, 'Reason for restoration', { required: true }), reason = text(body.reason ?? r.breach_reason, 'Breach reason');
  const c = SLA.closeCalc({ start: f.start, received: f.received, holds: await holdsOf(db, id) }, restored, await getSettings(db));
  if (c.breach && !reason) throw new HttpError(400, 'This ticket is a breach. Choose or type a reason.');
  const changed = [...Object.keys(EDIT_COLS).filter(k => asNum(k, r[EDIT_COLS[k]]) !== f[k]), ...(restored !== ms(r.restored_time) ? ['restored'] : []), ...(restReason !== (r.restoration_reason || '') ? ['restoration reason'] : []), ...((c.breach ? reason : '') !== (r.breach_reason || '') ? ['breach reason'] : [])];
  if (!changed.length) return json({ ticket: await loadOne(db, id) });
  const upd = await db.patch(`tickets?id=eq.${id}&status=eq.restored`, {
    area: f.area, impact: f.impact, contact_number: f.contact, affected_domain: f.domain, assignment_group: f.group, start_time: iso(f.start), received_time: iso(f.received),
    restored_time: iso(restored), clock_start: iso(c.clock), wastage_minutes: c.wastage, hold_total_minutes: c.held, mttr_minutes: c.mttr, breach: c.breach,
    breach_reason: c.breach ? reason : '', restoration_reason: restReason, report_date: SLA.dayKey(restored) });
  if (!upd.length) throw new HttpError(409, 'Someone else just changed this ticket. The screen has been refreshed.');
  await db.insert('events', [event(id, who.id, 'corrected', `${changed.join(', ')} · ${closeNote(c, restReason)}`, now)]);
  return json({ ticket: await loadOne(db, id) });
});

/* ---------- settings (admin only) ---------- */
route('PUT', '/api/settings', {}, async ({ db, body, who }) => {
  need(who, ['admin']);
  const hhmm = (v, n) => { if (typeof v !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw new HttpError(400, `${n} must be a time like 07:00.`); return v; };
  const s = { limit: whole(body.limit, 'Breach limit', 1, 10080), eta: whole(body.eta, 'Team on the way countdown', 1, 600), ws: hhmm(body.ws, 'Working hours start'), we: hhmm(body.we, 'Working hours end'), idle: whole(body.idle ?? 60, 'Idle sign-out minutes', 5, 720) };
  if (SLA.hm(s.ws) >= SLA.hm(s.we)) throw new HttpError(400, 'Working hours must start before they end.');
  await db.upsert('settings', Object.entries(s).map(([k, v]) => ({ key: settingKey(k), value: String(v) })), 'key');
  await audit(db, who, 'settings changed', JSON.stringify(s));
  return json({ settings: await getSettings(db) });
});

/* ---------- user management (the one admin only) ---------- */
route('GET', '/api/users', {}, async ({ db, who }) => {
  need(who, ['admin']);
  const [users, log] = await Promise.all([db.get('users?select=id,name,email,role,status&order=id.asc'), db.get('audit_log?select=*&order=id.desc&limit=60')]);
  return json({ users, audit: log.map(a => ({ at: ms(a.at), by: a.actor_email || 'system', action: a.action, detail: a.detail || '' })) });
});
const targetUser = async (db, id) => { const u = (await db.get(`users?select=id,name,email,role,status&id=eq.${id}`))[0]; if (!u) throw new HttpError(404, 'User not found.'); if (u.role === 'admin') throw new HttpError(403, 'The admin account cannot be changed here.'); return u; };
route('POST', '/api/users/add', {}, async ({ db, body, who }) => {
  need(who, ['admin']);
  const email = text(body.email, 'Email', { max: 254, required: true }).toLowerCase(), role = body.role;
  if (!isEmail(email)) throw new HttpError(400, 'Enter a valid email address.');
  if (!['agent', 'supervisor'].includes(role)) throw new HttpError(400, 'Role must be agent or supervisor.');
  const name = text(body.name, 'Name', { max: 100 }) || email.split('@')[0];
  if (await findUser(db, email)) throw new HttpError(409, 'This email is already in the list.');
  await db.insert('users', [{ name, email, role, status: 'approved' }]);
  await audit(db, who, 'user added', `${email} as ${role}`);
  return json({ ok: true }, 201);
});
route('POST', '/api/users/:id', {}, async ({ db, id, body, who }) => {
  need(who, ['admin']);
  const u = await targetUser(db, id), upd = {};
  if (body.role !== undefined) { if (!['agent', 'supervisor'].includes(body.role)) throw new HttpError(400, 'Role must be agent or supervisor.'); upd.role = body.role; }
  if (body.status !== undefined) { if (!['approved', 'disabled', 'pending'].includes(body.status)) throw new HttpError(400, 'Unknown status.'); upd.status = body.status; }
  if (!Object.keys(upd).length) throw new HttpError(400, 'Nothing to change.');
  await db.patch(`users?id=eq.${id}`, upd);
  await audit(db, who, 'user changed', `${u.email}: ${Object.entries(upd).map(([k, v]) => `${k} ${u[k]} -> ${v}`).join(', ')}`);
  return json({ ok: true });
});
route('POST', '/api/users/:id/remove', {}, async ({ db, id, who }) => {
  need(who, ['admin']);
  const u = await targetUser(db, id);
  try { await db.del(`users?id=eq.${id}`); } catch (e) { if (e.status === 409 || (e.pg && e.pg.code === '23503')) throw new HttpError(409, 'This user has tickets or history. Disable the account instead of removing it.'); throw e; }
  await db.deleteAuthUser(String(u.email).toLowerCase()).catch(() => {});
  await audit(db, who, 'user removed', u.email);
  return json({ ok: true });
});

/* ---------- one-time import of tickets saved in a browser's localStorage by the old version (supervisor or admin) ---------- */
route('POST', '/api/import', {}, async ({ db, body, who }) => {
  need(who, SUP);
  const list = Array.isArray(body.tickets) ? body.tickets : [];
  if (!list.length) throw new HttpError(400, 'Nothing to import.');
  if (list.length > 100) throw new HttpError(400, 'Send at most 100 tickets per request.');
  const now = Date.now(), int = v => (Number.isFinite(v) ? Math.round(v) : null);
  const nos = list.map(t => text(t && t.no, 'Ticket ID', { max: 64, required: true }));
  const have = new Set((await db.get(`tickets?select=ticket_no&ticket_no=in.(${qList(nos)})`)).map(r => r.ticket_no));
  const seen = new Set(), todo = [];
  for (const t of list) { if (have.has(t.no) || seen.has(t.no)) continue; seen.add(t.no); todo.push(t); }
  const settings = await getSettings(db), rows = [];
  for (const t of todo) {
    const no = String(t.no).trim(), status = ['open', 'on_hold', 'restored'].includes(t.status) ? t.status : 'open', start = int(t.start), received = int(t.received), restored = int(t.restored);
    if (start == null || received == null || start < MIN_TS || received < MIN_TS) throw new HttpError(400, `${no}: the times are missing.`);
    const row = { ticket_no: no, status, start_time: iso(start), received_time: iso(received), area: text(t.area, 'Area'), impact: text(t.impact, 'Impact'), contact_number: text(t.contact, 'Contact', { max: 100 }), affected_domain: text(t.domain, 'Domain'), assignment_group: text(t.group, 'Group', { max: 100 }), created_by: who.id };
    if (status === 'restored') {
      if (restored == null || restored < MIN_TS) throw new HttpError(400, `${no}: a closed ticket needs its restored time.`);
      // Closed tickets keep the numbers they were closed with. Only a missing value is filled in with the current rules.
      const c = SLA.closeCalc({ start, received, holds: (Array.isArray(t.holds) ? t.holds : []).map(h => ({ s: int(h.s), e: int(h.e) ?? restored, override: int(h.override) })).filter(h => h.s != null) }, restored, settings);
      Object.assign(row, { restored_time: iso(restored), clock_start: iso(int(t.clock) ?? c.clock), wastage_minutes: int(t.wastage) ?? c.wastage, hold_total_minutes: int(t.held) ?? c.held, mttr_minutes: int(t.mttr) ?? c.mttr, breach: typeof t.breach === 'boolean' ? t.breach : c.breach, breach_reason: text(t.reason, 'Breach reason'), restoration_reason: text(t.restReason, 'Restoration reason'), report_date: /^\d{4}-\d\d-\d\d$/.test(t.reportDate || '') ? t.reportDate : SLA.dayKey(restored), closed_at: iso(restored), closed_by: who.id });
    }
    rows.push(row);
  }
  if (!rows.length) return json({ imported: 0, skipped: list.length });
  let created;
  try { created = await db.insert('tickets', rows); } catch (e) { if (isDupe(e)) throw new HttpError(409, 'One of these tickets was added at the same moment. Run the import again.'); throw e; }
  const holds = [], timers = [], events = [];
  created.forEach((row, i) => {
    const t = todo[i], closed = row.status === 'restored';
    for (const h of (Array.isArray(t.holds) ? t.holds : []).slice(0, 200)) if (int(h.s) != null) holds.push({ ticket_id: row.id, hold_start: iso(int(h.s)), hold_end: int(h.e) == null ? null : iso(int(h.e)), reason: text(h.reason, 'Hold reason'), minutes_override: int(h.override) });
    // A timer still running or ringing in the old browser is imported as acknowledged, so an import never starts an alarm.
    for (const [kind, o] of [['eta', t.eta], ['etr', t.etr]]) if (o && o.state && int(o.endsAt) != null) {
      const state = closed ? (o.state === 'running' ? 'cancelled' : o.state) : (['running', 'fired'].includes(o.state) ? (o.state === 'running' && o.endsAt > now ? 'running' : 'acknowledged') : o.state);
      timers.push({ ticket_id: row.id, kind, ends_at: iso(int(o.endsAt)), minutes: int(o.minutes), state: ['running', 'fired', 'acknowledged', 'cancelled'].includes(state) ? state : 'acknowledged', reason: kind === 'etr' ? text(o.reason, 'ETR reason') : null });
    }
    for (const e of (Array.isArray(t.events) ? t.events : []).slice(0, 300)) if (int(e.t) != null) events.push(event(row.id, who.id, text(e.a, 'Event', { max: 100 }) || 'event', text(e.n, 'Event note', { max: 500 }), int(e.t)));
    events.push(event(row.id, who.id, 'imported', "from this browser's old local storage", now));
  });
  if (holds.length) await db.insert('holds', holds);
  if (timers.length) await db.upsert('timers', timers, 'ticket_id,kind');
  for (const part of chunk(events, 500)) await db.insert('events', part);
  await audit(db, who, 'tickets imported', `${created.length} from a browser`);
  return json({ imported: created.length, skipped: list.length - created.length });
});

/* ---------- the one-off sample rows from the tracker sheet (admin only; replaces older SAMPLE-* tickets) ---------- */
route('POST', '/api/samples/load', {}, async ({ db, who }) => {
  need(who, ['admin']);
  const now = Date.now(), settings = await getSettings(db);
  const old = await db.get(`tickets?select=id&ticket_no=like.SAMPLE-*`), oldIds = old.map(r => r.id);
  if (oldIds.length) for (const t of ['events', 'holds', 'timers']) await db.del(`${t}?ticket_id=in.(${oldIds.join(',')})`);
  if (oldIds.length) await db.del(`tickets?id=in.(${oldIds.join(',')})`);
  const ev = [];
  for (const row of SLA.SAMPLES) {
    const t = SLA.sampleTicket(row), restored = SLA.dmy(row[4]), c = SLA.closeCalc(t, restored, settings), restReason = row[7] ? 'Fiber repaired or spliced' : 'Customer power restored';
    const [tk] = await db.insert('tickets', [{ ticket_no: row[0], status: 'restored', start_time: iso(t.start), received_time: iso(t.received), area: 'Sample', impact: 'No Internet', restored_time: iso(restored), clock_start: iso(c.clock), wastage_minutes: c.wastage, hold_total_minutes: c.held, mttr_minutes: c.mttr, breach: c.breach, breach_reason: c.breach ? (row[5] || 'Other') : '', restoration_reason: restReason, report_date: SLA.dayKey(restored), closed_at: iso(now), closed_by: who.id, created_by: who.id }]);
    ev.push(event(tk.id, who.id, 'created', '', t.received));
    for (const h of t.holds) { await db.insert('holds', [{ ticket_id: tk.id, hold_start: iso(h.s), hold_end: iso(h.e), reason: 'Customer unreachable', minutes_override: h.override }]); ev.push(event(tk.id, who.id, 'hold', 'Customer unreachable', h.s), event(tk.id, who.id, 'resume', '', h.e)); }
    ev.push(event(tk.id, who.id, 'restored', closeNote(c, restReason), restored));
  }
  const rc = SLA.dmy('01/08/2026 15:15');
  const [t7] = await db.insert('tickets', [{ ticket_no: 'SAMPLE-07', status: 'open', start_time: iso(SLA.dmy('01/08/2026 15:10')), received_time: iso(rc), area: 'Sample', impact: 'No Internet', created_by: who.id }]);
  ev.push(event(t7.id, who.id, 'created', '', rc));
  await db.insert('events', ev);
  await audit(db, who, 'samples loaded', '');
  return json({ ok: true });
});

/* ---------- entry point ---------- */
async function principal(env, db, request) {
  const m = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') || '');
  if (!m) throw new HttpError(401, 'Sign in to continue.', 'unauthenticated');
  const auth = await db.authUser(m[1]);
  if (!auth) throw new HttpError(401, 'Your sign-in has expired. Sign in again.', 'unauthenticated');
  const row = await findUser(db, auth.email);
  if (!row) return { id: null, email: auth.email, name: auth.email.split('@')[0], role: 'agent', status: 'pending' };   // the sign-up trigger has not created the row yet
  const who = { id: row.id, email: auth.email, name: row.name, role: row.role, status: row.status };
  // Belt and braces: if ADMIN_EMAIL is set in Cloudflare, only that email may act as the admin.
  if (who.role === 'admin' && env.ADMIN_EMAIL && String(env.ADMIN_EMAIL).trim().toLowerCase() !== auth.email) who.status = 'disabled';
  return who;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
    try {
      const method = request.method, hit = routes.map(r => ({ r, m: r.re.exec(url.pathname) })).find(x => x.m && x.r.method === method);
      if (!hit) { if (routes.some(r => r.re.test(url.pathname))) throw new HttpError(405, 'Method not allowed.'); throw new HttpError(404, 'Not found.'); }
      let body = {};
      if (method !== 'GET') {
        if (!/^application\/json\b/i.test(request.headers.get('content-type') || '')) throw new HttpError(415, 'Send JSON.');
        if (Number(request.headers.get('content-length') || 0) > 2e6) throw new HttpError(413, 'Request too large.');
        try { body = await request.json(); } catch (e) { throw new HttpError(400, 'The request is not valid JSON.'); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'The request must be a JSON object.');
      }
      const ctx = { env, body, url, request, id: hit.m[1] ? Number(hit.m[1]) : null };
      if (!hit.r.anon) {
        ctx.db = client(env);
        ctx.who = await principal(env, ctx.db, request);
        if (!hit.r.open && ctx.who.status !== 'approved') throw new HttpError(403, ctx.who.status === 'pending' ? 'Waiting for admin approval.' : 'This account does not have access.', 'not_approved');
      }
      return await hit.r.fn(ctx);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message, code: e.code }, e.status);
      console.error('API error', e && (e.stack || e.message) || e);
      return json({ error: 'Something went wrong on the server. Try again.' }, 500);
    }
  }
};
