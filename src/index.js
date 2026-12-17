/* NOC ticket tracker API (Cloudflare Worker + D1).
   Static files in /public are served by Cloudflare. Only /api/* reaches this Worker (see wrangler.jsonc).
   The SLA rules come from public/sla.js, the same file the page uses. */
import SLA from '../public/sla.js';
import { ensureSchema } from './schema.js';

const { MIN } = SLA;
class HttpError extends Error { constructor(status, message, code) { super(message); this.status = status; this.code = code; } }
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

/* Who is making the change. Phase 3 replaces this with the verified Cloudflare Access email. */
const whoAmI = () => 'anonymous';

/* ---------- input checks ---------- */
const MIN_TS = Date.UTC(2000, 0, 1), DAY = 86400e3;
function text(v, name, { max = 200, required = false } = {}) {
  const s = v == null ? '' : String(v).trim();
  if (required && !s) throw new HttpError(400, `${name} is required.`);
  if (s.length > max) throw new HttpError(400, `${name} is too long (most ${max} characters).`);
  return s;
}
function whole(v, name, min, max) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${name} must be a whole number from ${min} to ${max}.`);
  return n;
}
function when(v, name, now) {
  const n = whole(v, name, MIN_TS, now + 7 * DAY);
  return n;
}
const p2 = n => String(n).padStart(2, '0');
const durLong = min => `${Math.floor(min / 60)} hr ${p2(min % 60)} min`;
const chunk = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };

/* ---------- settings ---------- */
async function getSettings(db) {
  const s = { ...SLA.DEFAULT_SETTINGS };
  for (const r of (await db.prepare('SELECT key, value FROM settings').all()).results) { try { s[r.key] = JSON.parse(r.value); } catch (e) { /* keep default */ } }
  return s;
}
function checkSettings(b) {
  const hhmm = (v, n) => { if (typeof v !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw new HttpError(400, `${n} must be a time like 07:00.`); return v; };
  const s = { limit: whole(b.limit, 'Breach limit', 1, 10080), eta: whole(b.eta, 'Team on the way countdown', 1, 600), ws: hhmm(b.ws, 'Working hours start'), we: hhmm(b.we, 'Working hours end') };
  if (SLA.hm(s.ws) >= SLA.hm(s.we)) throw new HttpError(400, 'Working hours must start before they end.');
  return s;
}

/* ---------- reading tickets ---------- */
function ticketOut(r, holds, events) {
  const t = {
    id: r.id, no: r.no, status: r.status, start: r.start_at, received: r.received_at,
    area: r.area, impact: r.impact, contact: r.contact, domain: r.domain, group: r.grp,
    eta: r.eta_state ? { endsAt: r.eta_ends_at, minutes: r.eta_minutes, state: r.eta_state } : null,
    etr: r.etr_state ? { endsAt: r.etr_ends_at, minutes: r.etr_minutes, reason: r.etr_reason || '', state: r.etr_state } : null,
    holds: holds.map(h => ({ s: h.start_at, e: h.end_at, reason: h.reason, override: h.override_min })),
    events: events.map(e => ({ t: e.at, a: e.action, n: e.note, by: e.actor })),
    restored: r.restored_at
  };
  if (r.status === 'restored') Object.assign(t, { clock: r.clock_at, wastage: r.wastage, held: r.held, mttr: r.mttr, breach: !!r.breach, reason: r.breach_reason || '', restReason: r.rest_reason || '', reportDate: r.report_date });
  return t;
}
const group = (rows, key) => { const m = new Map(); for (const r of rows) { const k = r[key]; if (!m.has(k)) m.set(k, []); m.get(k).push(r); } return m; };
function build(tickets, holds, events) {
  const h = group(holds, 'ticket_id'), e = group(events, 'ticket_id');
  return tickets.map(r => ticketOut(r, h.get(r.id) || [], e.get(r.id) || []));
}
async function loadAll(db) {
  const [t, h, e] = await db.batch([
    db.prepare('SELECT * FROM tickets ORDER BY id'),
    db.prepare('SELECT * FROM holds ORDER BY start_at, id'),
    db.prepare('SELECT * FROM events ORDER BY id')]);
  return build(t.results, h.results, e.results);
}
async function loadMany(db, ids) {
  const out = [];
  for (const part of chunk([...new Set(ids)], 50)) {
    const q = part.map(() => '?').join(',');
    const [t, h, e] = await db.batch([
      db.prepare(`SELECT * FROM tickets WHERE id IN (${q})`).bind(...part),
      db.prepare(`SELECT * FROM holds WHERE ticket_id IN (${q}) ORDER BY start_at, id`).bind(...part),
      db.prepare(`SELECT * FROM events WHERE ticket_id IN (${q}) ORDER BY id`).bind(...part)]);
    out.push(...build(t.results, h.results, e.results));
  }
  return out;
}
async function loadOne(db, id) { const [t] = await loadMany(db, [id]); if (!t) throw new HttpError(404, 'Ticket not found.'); return t; }
async function rowOf(db, id) {
  const r = await db.prepare('SELECT * FROM tickets WHERE id = ?').bind(id).first();
  if (!r) throw new HttpError(404, 'Ticket not found.');
  return r;
}
const openRow = async (db, id) => { const r = await rowOf(db, id); if (r.status === 'restored') throw new HttpError(409, 'This ticket is already closed.'); return r; };

/* An event row that is written only if the statement right before it changed something. */
const evIf = (db, id, at, action, note, actor) =>
  db.prepare('INSERT INTO events (ticket_id, at, action, note, actor) SELECT ?, ?, ?, ?, ? WHERE changes() > 0').bind(id, at, action, note || '', actor);
/* Runs a batch whose first statement is a guarded update. If that update changed nothing, the ticket changed under us. */
async function guarded(db, stmts) {
  const res = await db.batch(stmts);
  if (!res[0].meta.changes) throw new HttpError(409, 'Someone else just changed this ticket. The screen has been refreshed.');
  return res;
}

/* Timers that ran out since the last look become "fired" so every screen sees them and rings. */
async function fireDue(db) {
  const now = Date.now(), ev = [];
  const eta = await db.prepare("UPDATE tickets SET eta_state = 'fired', updated_at = ? WHERE status != 'restored' AND eta_state = 'running' AND eta_ends_at <= ? RETURNING id, eta_ends_at").bind(now, now).all();
  const etr = await db.prepare("UPDATE tickets SET etr_state = 'fired', updated_at = ? WHERE status != 'restored' AND etr_state = 'running' AND etr_ends_at <= ? RETURNING id, etr_ends_at").bind(now, now).all();
  for (const r of eta.results) ev.push(db.prepare('INSERT INTO events (ticket_id, at, action, note, actor) VALUES (?, ?, ?, ?, ?)').bind(r.id, r.eta_ends_at, 'alarm fired', '', 'system'));
  for (const r of etr.results) ev.push(db.prepare('INSERT INTO events (ticket_id, at, action, note, actor) VALUES (?, ?, ?, ?, ?)').bind(r.id, r.etr_ends_at, 'ETR passed', '', 'system'));
  if (ev.length) await db.batch(ev);
}

/* ---------- handlers ---------- */
const routes = [];
const route = (method, path, fn) => routes.push({ method, path, re: new RegExp('^' + path.replace(':id', '(\\d+)') + '$'), fn });

route('GET', '/api/health', async ({ env }) => json({ ok: true, db: !!env.DB }));

route('GET', '/api/state', async ({ db }) => {
  await fireDue(db);
  const [settings, tickets] = await Promise.all([getSettings(db), loadAll(db)]);
  return json({ now: Date.now(), settings, tickets });
});

route('PUT', '/api/settings', async ({ db, body, actor }) => {
  const s = checkSettings(body), now = Date.now();
  await db.batch(Object.entries(s).map(([k, v]) => db.prepare('INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by').bind(k, JSON.stringify(v), now, actor)));
  return json({ settings: await getSettings(db) });
});

function ticketFields(b, now) {
  return {
    no: text(b.no, 'Ticket ID', { max: 64, required: true }),
    start: when(b.start, 'Time created by Veriboard', now), received: when(b.received, 'Time received', now),
    area: text(b.area, 'Affected area'), impact: text(b.impact, 'Impact'), contact: text(b.contact, 'Contact number', { max: 100 }),
    domain: text(b.domain, 'Customer login ID'), group: text(b.group, 'Assignment group', { max: 100 })
  };
}
function createStmts(db, f, etaMin, now, actor) {
  const eta = etaMin ? { ends: now + etaMin * MIN, min: etaMin, state: 'running' } : { ends: null, min: null, state: null };
  const s = [
    db.prepare("INSERT INTO tickets (no, status, start_at, received_at, area, impact, contact, domain, grp, eta_ends_at, eta_minutes, eta_state, created_at, created_by, updated_at) VALUES (?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(f.no, f.start, f.received, f.area, f.impact, f.contact, f.domain, f.group, eta.ends, eta.min, eta.state, now, actor, now),
    db.prepare('INSERT INTO events (ticket_id, at, action, note, actor) SELECT id, ?, ?, ?, ? FROM tickets WHERE no = ?').bind(f.received, 'created', '', actor, f.no)];
  if (etaMin) s.push(db.prepare('INSERT INTO events (ticket_id, at, action, note, actor) SELECT id, ?, ?, ?, ? FROM tickets WHERE no = ?').bind(now, 'team on the way', `${etaMin} min countdown`, actor, f.no));
  return s;
}
const dupe = e => { if (/UNIQUE/i.test(String(e && e.message))) throw new HttpError(409, 'A ticket with this ID already exists.'); throw e; };

route('POST', '/api/tickets', async ({ db, body, actor }) => {
  const now = Date.now(), f = ticketFields(body, now), etaMin = body.etaMinutes ? whole(body.etaMinutes, 'ETA minutes', 1, 600) : 0;
  try { await db.batch(createStmts(db, f, etaMin, now, actor)); } catch (e) { dupe(e); }
  const r = await db.prepare('SELECT id FROM tickets WHERE no = ?').bind(f.no).first();
  return json({ ticket: await loadOne(db, r.id) }, 201);
});

route('POST', '/api/tickets/bulk', async ({ db, body, actor }) => {
  const now = Date.now(), list = Array.isArray(body.tickets) ? body.tickets : [];
  if (!list.length) throw new HttpError(400, 'Type at least one ticket ID.');
  if (list.length > 200) throw new HttpError(400, 'At most 200 tickets at a time.');
  const start = when(body.start, 'Time created by Veriboard', now), received = when(body.received, 'Time received', now);
  const etaMin = body.etaMinutes ? whole(body.etaMinutes, 'ETA minutes', 1, 600) : 0;
  const fields = list.map(l => ticketFields({ no: l.no, area: l.area, impact: l.impact, start, received }, now));
  const nos = fields.map(f => f.no), seen = new Set(), repeated = nos.filter(n => { const d = seen.has(n); seen.add(n); return d; });
  const clash = [];
  for (const part of chunk([...seen], 80)) clash.push(...(await db.prepare(`SELECT no FROM tickets WHERE no IN (${part.map(() => '?').join(',')})`).bind(...part).all()).results.map(r => r.no));
  const bad = [...new Set([...repeated, ...clash])];
  if (bad.length) throw new HttpError(409, `These IDs already exist or are repeated: ${bad.join(', ')}. Fix them and try again.`);
  try { await db.batch(fields.flatMap(f => createStmts(db, f, etaMin, now, actor))); } catch (e) { dupe(e); }
  const ids = [];
  for (const part of chunk(nos, 80)) ids.push(...(await db.prepare(`SELECT id FROM tickets WHERE no IN (${part.map(() => '?').join(',')})`).bind(...part).all()).results.map(r => r.id));
  return json({ tickets: await loadMany(db, ids) }, 201);
});

route('PATCH', '/api/tickets/:id', async ({ db, id, body, actor }) => {
  const r = await openRow(db, id), now = Date.now(), f = ticketFields({ ...body, no: r.no }, now);
  const cols = { area: 'area', impact: 'impact', contact: 'contact', domain: 'domain', group: 'grp', start: 'start_at', received: 'received_at' };
  const before = { area: r.area, impact: r.impact, contact: r.contact, domain: r.domain, group: r.grp, start: r.start_at, received: r.received_at };
  const changed = Object.keys(cols).filter(k => before[k] !== f[k]);
  if (changed.length) {
    await guarded(db, [
      db.prepare(`UPDATE tickets SET ${changed.map(k => cols[k] + ' = ?').join(', ')}, updated_at = ? WHERE id = ? AND status != 'restored'`).bind(...changed.map(k => f[k]), now, id),
      evIf(db, id, now, 'edited', changed.join(', '), actor)]);
  }
  return json({ ticket: await loadOne(db, id) });
});

async function setEta(db, r, minutes, now, actor) {
  await guarded(db, [
    db.prepare("UPDATE tickets SET eta_ends_at = ?, eta_minutes = ?, eta_state = 'running', updated_at = ? WHERE id = ? AND status != 'restored'").bind(now + minutes * MIN, minutes, now, r.id),
    evIf(db, r.id, now, r.eta_state ? 'ETA edited' : 'team on the way', `${minutes} min countdown`, actor)]);
}
route('POST', '/api/tickets/:id/eta', async ({ db, id, body, actor }) => {
  const r = await openRow(db, id); await setEta(db, r, whole(body.minutes, 'ETA minutes', 1, 600), Date.now(), actor);
  return json({ ticket: await loadOne(db, id) });
});
route('POST', '/api/tickets/eta-bulk', async ({ db, body, actor }) => {
  const minutes = whole(body.minutes, 'ETA minutes', 1, 600), ids = [...new Set(Array.isArray(body.ids) ? body.ids.map(Number) : [])];
  if (!ids.length || ids.length > 200 || ids.some(i => !Number.isInteger(i))) throw new HttpError(400, 'Tick between 1 and 200 tickets.');
  const now = Date.now(), done = [];
  for (const part of chunk(ids, 80)) {
    const rows = (await db.prepare(`SELECT id FROM tickets WHERE id IN (${part.map(() => '?').join(',')}) AND status != 'restored' AND eta_state IS NULL`).bind(...part).all()).results;
    if (rows.length) await db.batch(rows.flatMap(r => [
      db.prepare("UPDATE tickets SET eta_ends_at = ?, eta_minutes = ?, eta_state = 'running', updated_at = ? WHERE id = ? AND status != 'restored' AND eta_state IS NULL").bind(now + minutes * MIN, minutes, now, r.id),
      evIf(db, r.id, now, 'team on the way', `${minutes} min countdown`, actor)]));
    done.push(...rows.map(r => r.id));
  }
  return json({ tickets: done.length ? await loadMany(db, done) : [], updated: done.length, skipped: ids.length - done.length });
});

route('POST', '/api/tickets/:id/etr', async ({ db, id, body, actor }) => {
  await openRow(db, id);
  const minutes = whole(body.minutes, 'ETR minutes', 1, 1440), reason = text(body.reason, 'Reason for the restoration plan', { required: true }), now = Date.now();
  await guarded(db, [
    db.prepare("UPDATE tickets SET etr_ends_at = ?, etr_minutes = ?, etr_reason = ?, etr_state = 'running', updated_at = ? WHERE id = ? AND status != 'restored'").bind(now + minutes * MIN, minutes, reason, now, id),
    evIf(db, id, now, 'ETR set', `${minutes} min · ${reason}`, actor)]);
  return json({ ticket: await loadOne(db, id) });
});

/* Acknowledge or snooze a ringing alarm. If someone else already did it, this does nothing and returns the current ticket. */
route('POST', '/api/tickets/:id/alarm', async ({ db, id, body, actor }) => {
  const kind = body.kind === 'etr' ? 'etr' : body.kind === 'eta' ? 'eta' : null, act = body.action;
  if (!kind || !['ack', 'snooze'].includes(act)) throw new HttpError(400, 'Unknown alarm action.');
  await openRow(db, id);
  const now = Date.now(), label = kind.toUpperCase() + ' alarm ' + (act === 'ack' ? 'acknowledged' : 'snoozed');
  const set = act === 'ack' ? `${kind}_state = 'acknowledged'` : `${kind}_state = 'running', ${kind}_ends_at = ${now + 2 * MIN}`;
  await db.batch([
    db.prepare(`UPDATE tickets SET ${set}, updated_at = ? WHERE id = ? AND status != 'restored' AND ${kind}_state = 'fired'`).bind(now, id),
    evIf(db, id, now, label, act === 'snooze' ? '2 min' : '', actor)]);
  return json({ ticket: await loadOne(db, id) });
});

route('POST', '/api/tickets/:id/hold', async ({ db, id, body, actor }) => {
  const r = await openRow(db, id);
  if (r.status === 'on_hold') throw new HttpError(409, 'This ticket is already on hold.');
  const reason = text(body.reason, 'Hold reason', { max: 200 }) || 'Customer unreachable', now = Date.now();
  await guarded(db, [
    db.prepare("UPDATE tickets SET status = 'on_hold', updated_at = ? WHERE id = ? AND status = 'open'").bind(now, id),
    db.prepare('INSERT INTO holds (ticket_id, start_at, reason) SELECT ?, ?, ? WHERE changes() > 0').bind(id, now, reason),
    evIf(db, id, now, 'hold', reason, actor)]);
  return json({ ticket: await loadOne(db, id) });
});

route('POST', '/api/tickets/:id/resume', async ({ db, id, actor }) => {
  const r = await openRow(db, id);
  if (r.status !== 'on_hold') throw new HttpError(409, 'This ticket is not on hold.');
  const now = Date.now();
  await guarded(db, [
    db.prepare("UPDATE tickets SET status = 'open', updated_at = ? WHERE id = ? AND status = 'on_hold'").bind(now, id),
    db.prepare('UPDATE holds SET end_at = ? WHERE ticket_id = ? AND end_at IS NULL AND changes() > 0').bind(now, id),
    evIf(db, id, now, 'resume', '', actor)]);
  return json({ ticket: await loadOne(db, id) });
});

/* The server works out MTTR, wastage and breach itself, from the stored times and the current settings. */
route('POST', '/api/tickets/:id/close', async ({ db, id, body, actor }) => {
  const r = await openRow(db, id), now = Date.now();
  const restored = whole(body.restored, 'Time service restored', MIN_TS, now + DAY);
  if (restored < r.received_at) throw new HttpError(400, 'Restored time cannot be before the time received.');
  const restReason = text(body.restReason, 'Reason for restoration', { required: true });
  const holds = (await db.prepare('SELECT * FROM holds WHERE ticket_id = ? ORDER BY start_at, id').bind(id).all()).results.map(h => ({ s: h.start_at, e: h.end_at, override: h.override_min }));
  const c = SLA.closeCalc({ start: r.start_at, received: r.received_at, holds }, restored, await getSettings(db));
  const reason = text(body.reason, 'Reason for breach');
  if (c.breach && !reason) throw new HttpError(400, 'This ticket is a breach. Choose or type a reason.');
  await guarded(db, [
    db.prepare(`UPDATE tickets SET status = 'restored', eta_state = CASE WHEN eta_state = 'running' THEN 'cancelled' ELSE eta_state END,
        etr_state = CASE WHEN etr_state = 'running' THEN 'cancelled' ELSE etr_state END,
        restored_at = ?, clock_at = ?, wastage = ?, held = ?, mttr = ?, breach = ?, breach_reason = ?, rest_reason = ?, report_date = ?, updated_at = ?
        WHERE id = ? AND status != 'restored'`)
      .bind(restored, c.clock, c.wastage, c.held, c.mttr, c.breach ? 1 : 0, c.breach ? reason : '', restReason, SLA.dayKey(restored), now, id),
    evIf(db, id, restored, 'restored', `MTTR ${durLong(Math.max(c.mttr, 0))}, ${c.breach ? 'BREACH' : 'NON BREACH'} · restored by: ${restReason}`, actor),
    db.prepare('UPDATE holds SET end_at = ? WHERE ticket_id = ? AND end_at IS NULL AND changes() > 0').bind(restored, id)]);
  return json({ ticket: await loadOne(db, id) });
});

/* ---------- one-time import of the tickets saved in a browser's localStorage ---------- */
function importStmts(db, t, now) {
  const no = text(t.no, 'Ticket ID', { max: 64, required: true });
  const status = ['open', 'on_hold', 'restored'].includes(t.status) ? t.status : 'open';
  const int = (v, d = null) => Number.isFinite(v) ? Math.round(v) : d;
  const start = int(t.start), received = int(t.received);
  if (start == null || received == null || start < MIN_TS || received < MIN_TS) throw new HttpError(400, `${no}: the times are missing.`);
  const restored = int(t.restored);
  if (status === 'restored' && (restored == null || !Number.isFinite(t.mttr))) throw new HttpError(400, `${no}: a closed ticket needs its restored time and MTTR.`);
  // A timer that was still running or ringing in the old browser is imported as acknowledged, so the import never starts an alarm.
  const timer = o => !o || !o.state ? null : { ends: int(o.endsAt), min: int(o.minutes), state: ['running', 'fired'].includes(o.state) && status !== 'restored' ? (o.state === 'running' && o.endsAt > now ? 'running' : 'acknowledged') : o.state };
  const eta = timer(t.eta), etr = timer(t.etr);
  const events = (Array.isArray(t.events) ? t.events : []).slice(0, 500);
  const firstAt = events.length ? int(events[0].t, received) : received;
  const s = [db.prepare(`INSERT INTO tickets (no, status, start_at, received_at, area, impact, contact, domain, grp,
      eta_ends_at, eta_minutes, eta_state, etr_ends_at, etr_minutes, etr_reason, etr_state,
      restored_at, clock_at, wastage, held, mttr, breach, breach_reason, rest_reason, report_date, created_at, created_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
    no, status, start, received, text(t.area, 'Area'), text(t.impact, 'Impact'), text(t.contact, 'Contact', { max: 100 }), text(t.domain, 'Domain'), text(t.group, 'Group', { max: 100 }),
    eta ? eta.ends : null, eta ? eta.min : null, eta ? eta.state : null, etr ? etr.ends : null, etr ? etr.min : null, etr ? text(t.etr.reason, 'ETR reason') : null, etr ? etr.state : null,
    status === 'restored' ? restored : null, status === 'restored' ? int(t.clock, SLA.nightRule(received, SLA.DEFAULT_SETTINGS)) : null,
    status === 'restored' ? int(t.wastage, 0) : null, status === 'restored' ? int(t.held, 0) : null, status === 'restored' ? int(t.mttr) : null, status === 'restored' ? (t.breach ? 1 : 0) : null,
    status === 'restored' ? text(t.reason, 'Breach reason') : null, status === 'restored' ? text(t.restReason, 'Restoration reason') : null,
    status === 'restored' ? (typeof t.reportDate === 'string' && /^\d{4}-\d\d-\d\d$/.test(t.reportDate) ? t.reportDate : SLA.dayKey(restored)) : null,
    firstAt, 'import', now)];
  for (const h of (Array.isArray(t.holds) ? t.holds : []).slice(0, 200)) {
    const hs = int(h.s); if (hs == null) continue;
    s.push(db.prepare('INSERT INTO holds (ticket_id, start_at, end_at, reason, override_min) SELECT id, ?, ?, ?, ? FROM tickets WHERE no = ?').bind(hs, int(h.e), text(h.reason, 'Hold reason'), int(h.override), no));
  }
  for (const e of events) {
    const at = int(e.t); if (at == null) continue;
    s.push(db.prepare('INSERT INTO events (ticket_id, at, action, note, actor) SELECT id, ?, ?, ?, ? FROM tickets WHERE no = ?').bind(at, text(e.a, 'Event', { max: 100 }), text(e.n, 'Event note', { max: 500 }), 'import', no));
  }
  s.push(db.prepare('INSERT INTO events (ticket_id, at, action, note, actor) SELECT id, ?, ?, ?, ? FROM tickets WHERE no = ?').bind(now, 'imported', 'from this browser\'s old local storage', 'import', no));
  return s;
}
route('POST', '/api/import', async ({ db, body }) => {
  const list = Array.isArray(body.tickets) ? body.tickets : [];
  if (!list.length) throw new HttpError(400, 'Nothing to import.');
  if (list.length > 100) throw new HttpError(400, 'Send at most 100 tickets per request.');
  const nos = list.map(t => text(t && t.no, 'Ticket ID', { max: 64, required: true }));
  const have = new Set((await db.prepare(`SELECT no FROM tickets WHERE no IN (${nos.map(() => '?').join(',')})`).bind(...nos).all()).results.map(r => r.no));
  const now = Date.now(), seen = new Set(), todo = [];
  for (const t of list) { if (have.has(t.no) || seen.has(t.no)) continue; seen.add(t.no); todo.push(t); }
  let batch = [];
  const flush = async () => { if (batch.length) { await db.batch(batch); batch = []; } };
  for (const t of todo) { const st = importStmts(db, t, now); if (batch.length + st.length > 300) await flush(); batch.push(...st); }
  await flush();
  return json({ imported: todo.length, skipped: list.length - todo.length });
});

/* ---------- the six sample rows from the tracker sheet (removes older SAMPLE-* tickets first) ---------- */
route('POST', '/api/samples/load', async ({ db, actor }) => {
  const now = Date.now(), settings = await getSettings(db);
  const stmts = [
    db.prepare("DELETE FROM events WHERE ticket_id IN (SELECT id FROM tickets WHERE no LIKE 'SAMPLE-%')"),
    db.prepare("DELETE FROM holds WHERE ticket_id IN (SELECT id FROM tickets WHERE no LIKE 'SAMPLE-%')"),
    db.prepare("DELETE FROM tickets WHERE no LIKE 'SAMPLE-%'")];
  const ev = (no, at, a, n) => db.prepare('INSERT INTO events (ticket_id, at, action, note, actor) SELECT id, ?, ?, ?, ? FROM tickets WHERE no = ?').bind(at, a, n || '', actor, no);
  for (const row of SLA.SAMPLES) {
    const no = row[0], t = SLA.sampleTicket(row), restored = SLA.dmy(row[4]), c = SLA.closeCalc(t, restored, settings), isBreach = row[7];
    const reason = c.breach ? (row[5] || 'Other') : '';
    stmts.push(db.prepare(`INSERT INTO tickets (no, status, start_at, received_at, area, impact, restored_at, clock_at, wastage, held, mttr, breach, breach_reason, rest_reason, report_date, created_at, created_by, updated_at)
        VALUES (?, 'restored', ?, ?, 'Sample', 'No Internet', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(no, t.start, t.received, restored, c.clock, c.wastage, c.held, c.mttr, c.breach ? 1 : 0, reason, isBreach ? 'Fiber repaired or spliced' : 'Customer power restored', SLA.dayKey(restored), now, actor, now));
    stmts.push(ev(no, t.received, 'created', ''));
    for (const h of t.holds) {
      stmts.push(db.prepare('INSERT INTO holds (ticket_id, start_at, end_at, reason, override_min) SELECT id, ?, ?, ?, ? FROM tickets WHERE no = ?').bind(h.s, h.e, 'Customer unreachable', h.override, no));
      stmts.push(ev(no, h.s, 'hold', 'Customer unreachable'), ev(no, h.e, 'resume', ''));
    }
    stmts.push(ev(no, restored, 'restored', `MTTR ${durLong(Math.max(c.mttr, 0))}, ${c.breach ? 'BREACH' : 'NON BREACH'} · restored by: ${isBreach ? 'Fiber repaired or spliced' : 'Customer power restored'}`));
  }
  const open = SLA.dmy('01/08/2026 15:15');
  stmts.push(db.prepare("INSERT INTO tickets (no, status, start_at, received_at, area, impact, created_at, created_by, updated_at) VALUES ('SAMPLE-07', 'open', ?, ?, 'Sample', 'No Internet', ?, ?, ?)").bind(SLA.dmy('01/08/2026 15:10'), open, now, actor, now));
  stmts.push(ev('SAMPLE-07', open, 'created', ''));
  await db.batch(stmts);
  return json({ ok: true });
});

/* ---------- entry point ---------- */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
    try {
      const method = request.method, hit = routes.map(r => ({ r, m: r.re.exec(url.pathname) })).find(x => x.m && x.r.method === method);
      if (!hit) {
        if (routes.some(r => r.re.test(url.pathname))) throw new HttpError(405, 'Method not allowed.');
        throw new HttpError(404, 'Not found.');
      }
      if (hit.r.path !== '/api/health' && !env.DB) throw new HttpError(503, 'The shared database is not connected yet.', 'db_not_configured');
      let body = {};
      if (method !== 'GET') {
        if (!/^application\/json\b/i.test(request.headers.get('content-type') || '')) throw new HttpError(415, 'Send JSON.');
        if (Number(request.headers.get('content-length') || 0) > 2e6) throw new HttpError(413, 'Request too large.');
        try { body = await request.json(); } catch (e) { throw new HttpError(400, 'The request is not valid JSON.'); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'The request must be a JSON object.');
      }
      if (env.DB) await ensureSchema(env.DB);
      return await hit.r.fn({ env, db: env.DB, body, id: hit.m[1] ? Number(hit.m[1]) : null, actor: whoAmI(request, env), request });
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message, code: e.code }, e.status);
      console.error('API error', e && e.stack || e);
      return json({ error: 'Something went wrong on the server. Try again.' }, 500);
    }
  }
};
