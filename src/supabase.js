/* Everything that talks to Supabase. The service-role key is used only here, on the server, and is never sent to a browser. */
import SLA from '../public/sla.js';
import { HttpError, chunk } from './http.js';

export const ms = s => (s ? Date.parse(s) : null);
export const iso = n => (n == null ? null : new Date(n).toISOString());
const enc = encodeURIComponent;
/* A value inside a PostgREST in.(...) list. */
export const q = v => `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

export function client(env) {
  const base = String(env.SUPABASE_URL || '').replace(/\/+$/, ''), key = env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!base || !key || !env.SUPABASE_ANON_KEY) throw new HttpError(503, 'The server is not connected to Supabase yet. The administrator must set the Supabase values in Cloudflare.', 'not_configured');
  const headers = extra => ({ apikey: key, ...(key.startsWith('eyJ') ? { Authorization: 'Bearer ' + key } : {}), ...extra });

  async function rest(method, path, { body, prefer } = {}) {
    const res = await fetch(`${base}/rest/v1/${path}`, { method, headers: headers({ 'Content-Type': 'application/json', ...(prefer ? { Prefer: prefer } : {}) }), body: body === undefined ? undefined : JSON.stringify(body) });
    const txt = await res.text(); let data = null; try { data = txt ? JSON.parse(txt) : null; } catch (e) { /* not JSON */ }
    if (!res.ok) { const e = new Error((data && (data.message || data.error)) || `Database error ${res.status}`); e.status = res.status; e.pg = data; throw e; }
    return data;
  }
  const get = path => rest('GET', path);
  /* Reads every row, 1000 at a time (the database caps one answer at 1000 rows). */
  async function all(path) {
    const out = [];
    for (let off = 0; ; off += 1000) { const page = await get(`${path}${path.includes('?') ? '&' : '?'}limit=1000&offset=${off}`); out.push(...page); if (page.length < 1000) break; }
    return out;
  }
  const insert = (table, rows, extra) => rest('POST', table, { body: rows, prefer: 'return=representation,missing=default' + (extra ? ',' + extra : '') });
  const patch = (path, body) => rest('PATCH', path, { body, prefer: 'return=representation' });
  const upsert = (table, rows, conflict) => rest('POST', `${table}?on_conflict=${conflict}`, { body: rows, prefer: 'resolution=merge-duplicates,return=representation,missing=default' });
  const del = path => rest('DELETE', path, { prefer: 'return=representation' });

  /* Asks Supabase Auth who a session token belongs to. Cached for a few seconds so polling does not hammer it. */
  async function authUser(token) {
    const hit = authCache.get(token); if (hit && hit.until > Date.now()) return hit.user;
    const res = await fetch(`${base}/auth/v1/user`, { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: 'Bearer ' + token } });
    if (!res.ok) { authCache.delete(token); return null; }
    const u = await res.json();
    const user = u && u.email && u.email_confirmed_at ? { authId: u.id, email: String(u.email).toLowerCase() } : null;
    if (authCache.size > 500) authCache.clear();
    if (user) authCache.set(token, { user, until: Date.now() + 15000 });
    return user;
  }
  async function deleteAuthUser(email) {
    for (let page = 1; page <= 20; page++) {
      const res = await fetch(`${base}/auth/v1/admin/users?page=${page}&per_page=200`, { headers: headers() });
      if (!res.ok) return false;
      const j = await res.json(), list = Array.isArray(j) ? j : j.users || [];
      const u = list.find(x => String(x.email || '').toLowerCase() === email);
      if (u) return (await fetch(`${base}/auth/v1/admin/users/${u.id}`, { method: 'DELETE', headers: headers() })).ok;
      if (list.length < 200) return false;
    }
    return false;
  }
  return { rest, get, all, insert, patch, upsert, del, authUser, deleteAuthUser };
}
const authCache = new Map();

/* ---------- users ---------- */
export async function findUser(db, email) {
  const pat = email.replace(/[\\%_]/g, c => '\\' + c);
  const rows = await db.get(`users?select=id,name,email,role,status&email=ilike.${enc(pat)}&limit=5`);
  return rows.find(r => String(r.email || '').toLowerCase() === email) || null;   // exact match only, whatever the pattern matched
}

/* ---------- settings ---------- */
const SETTING_KEYS = { limit: 'breach_limit_minutes', eta: 'eta_default_minutes', ws: 'work_start', we: 'work_end', idle: 'idle_minutes' };
export const settingKey = k => SETTING_KEYS[k];
export async function getSettings(db) {
  const s = { ...SLA.DEFAULT_SETTINGS, idle: 60 }, rows = await db.get('settings?select=key,value');
  const by = Object.fromEntries(rows.map(r => [r.key, r.value]));
  const num = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : d; };
  const hhmm = (v, d) => (typeof v === 'string' && /^\d{1,2}:\d\d/.test(v) ? v.slice(0, 5).padStart(5, '0') : d);
  s.limit = num(by.breach_limit_minutes, s.limit); s.eta = num(by.eta_default_minutes, s.eta); s.idle = num(by.idle_minutes, s.idle);
  s.ws = hhmm(by.work_start, s.ws); s.we = hhmm(by.work_end, s.we);
  return s;
}

/* ---------- tickets: database rows <-> the shape the page uses ---------- */
export function ticketOut(r, holds, timers, events, names) {
  const last = kind => timers.filter(t => t.kind === kind).sort((a, b) => a.id - b.id).pop();
  const eta = last('eta'), etr = last('etr');
  const t = {
    id: r.id, no: r.ticket_no, status: r.status === 'on_the_way' ? 'open' : r.status, start: ms(r.start_time), received: ms(r.received_time),
    area: r.area || '', impact: r.impact || '', contact: r.contact_number || '', domain: r.affected_domain || '', group: r.assignment_group || '',
    eta: eta ? { endsAt: ms(eta.ends_at), minutes: eta.minutes, state: eta.state } : null,
    etr: etr ? { endsAt: ms(etr.ends_at), minutes: etr.minutes, reason: etr.reason || '', state: etr.state } : null,
    holds: holds.slice().sort((a, b) => ms(a.hold_start) - ms(b.hold_start) || a.id - b.id).map(h => ({ s: ms(h.hold_start), e: ms(h.hold_end), reason: h.reason || '', override: h.minutes_override })),
    events: events.slice().sort((a, b) => a.id - b.id).map(e => ({ t: ms(e.timestamp), a: e.action, n: e.note || '', by: e.user_id == null ? 'system' : (names.get(e.user_id) || 'unknown') })),
    restored: ms(r.restored_time)
  };
  if (r.status === 'restored') Object.assign(t, { clock: ms(r.clock_start), wastage: r.wastage_minutes, held: r.hold_total_minutes, mttr: r.mttr_minutes, breach: !!r.breach, reason: r.breach_reason || '', restReason: r.restoration_reason || '', reportDate: r.report_date });
  return t;
}
const group = (rows, key) => { const m = new Map(); for (const r of rows) { if (!m.has(r[key])) m.set(r[key], []); m.get(r[key]).push(r); } return m; };

export async function usersByName(db) { return new Map((await db.all('users?select=id,name&order=id.asc')).map(u => [u.id, u.name])); }

/* Loads the tickets matching `filter` (a PostgREST query string) together with their holds, timers and history. */
export async function loadTickets(db, filter) {
  const rows = await db.all(`tickets?select=*&${filter}`);
  return withDetails(db, rows);
}
export async function withDetails(db, rows) {
  if (!rows.length) return [];
  const ids = rows.map(r => r.id), parts = chunk(ids, 100), names = await usersByName(db);
  const [h, t, e] = await Promise.all(['holds', 'timers', 'events'].map(async tb => (await Promise.all(parts.map(p => db.all(`${tb}?select=*&ticket_id=in.(${p.join(',')})&order=id.asc`)))).flat()));
  const hm = group(h, 'ticket_id'), tm = group(t, 'ticket_id'), em = group(e, 'ticket_id');
  return rows.map(r => ticketOut(r, hm.get(r.id) || [], tm.get(r.id) || [], em.get(r.id) || [], names));
}
export async function loadOne(db, id) { const [t] = await loadTickets(db, `id=eq.${Number(id)}`); if (!t) throw new HttpError(404, 'Ticket not found.'); return t; }
export async function rowOf(db, id) { const r = (await db.get(`tickets?select=*&id=eq.${Number(id)}`))[0]; if (!r) throw new HttpError(404, 'Ticket not found.'); return r; }

export const event = (ticketId, userId, action, note, at) => ({ ticket_id: ticketId, user_id: userId, action, note: note || '', timestamp: iso(at ?? Date.now()) });
export const audit = (db, who, action, detail) => db.insert('audit_log', [{ actor_email: who && who.email || null, actor_id: who && who.id || null, action, detail: detail || '' }]).catch(e => console.error('audit failed', e.message));
