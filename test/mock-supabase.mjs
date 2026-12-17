/* A small stand-in for Supabase (Auth + the REST subset the Worker uses), for local tests only.
   It mimics: unique keys, foreign keys, upsert, filters (eq neq gt gte lt lte like ilike in is, or/and), order, limit/offset.
   Run: node test/mock-supabase.mjs   (listens on :9999). It is NOT the real Supabase; real-project checks are in the README. */
import http from 'node:http';
const ADMIN = 'elvaseth12@gmail.com';
const T = { users: [], tickets: [], holds: [], timers: [], events: [], settings: [], audit_log: [], daily_reports: [] };
const seq = {}; const nextId = t => (seq[t] = (seq[t] || 0) + 1);
const tokens = new Map(); const authUsers = [];
const reset = () => {
  for (const k of Object.keys(T)) T[k] = []; for (const k of Object.keys(seq)) delete seq[k]; tokens.clear(); authUsers.length = 0;
  for (const [key, value] of [['breach_limit_minutes', '120'], ['work_start', '07:00'], ['work_end', '18:00'], ['eta_default_minutes', '50'], ['idle_minutes', '60']]) T.settings.push({ key, value, note: null });
  T.users.push({ id: nextId('users'), name: 'elvaseth12', email: ADMIN, role: 'admin', status: 'approved' });
};
reset();
const DEFAULTS = {
  users: () => ({ role: 'agent', status: 'pending' }),
  tickets: () => ({ status: 'open', hold_total_minutes: 0 }),
  timers: () => ({ state: 'running' }),
  events: () => ({ timestamp: new Date().toISOString() }),
  audit_log: () => ({ at: new Date().toISOString() })
};
const UNIQUE = { tickets: [['ticket_no']], timers: [['ticket_id', 'kind']], settings: [['key']] };
const FK = [['events', 'user_id', 'users'], ['tickets', 'created_by', 'users'], ['tickets', 'closed_by', 'users'], ['holds', 'ticket_id', 'tickets'], ['timers', 'ticket_id', 'tickets'], ['events', 'ticket_id', 'tickets']];
const err = (res, status, code, message) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ code, message })); };

const isIso = v => typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v);
const cmp = (a, b) => { if (a == null || b == null) return NaN; if (isIso(a) && isIso(b)) return Date.parse(a) - Date.parse(b); if (typeof a === 'number') return a - Number(b); return a < b ? -1 : a > b ? 1 : 0; };
const likeRe = (p, ci) => new RegExp('^' + p.replace(/[.+?^${}()|[\]]/g, '\\$&').replace(/\\(.)/g, '$1').replace(/\*/g, '.*').replace(/%/g, '.*').replace(/_/g, '.') + '$', ci ? 'i' : '');
function op(col, o, val) {
  return row => {
    const v = row[col];
    switch (o) {
      case 'eq': return v != null && (typeof v === 'boolean' ? String(v) === val : cmp(v, val) === 0);
      case 'neq': return v == null ? true : cmp(v, val) !== 0;
      case 'gt': return cmp(v, val) > 0; case 'gte': return cmp(v, val) >= 0; case 'lt': return cmp(v, val) < 0; case 'lte': return cmp(v, val) <= 0;
      case 'like': return v != null && likeRe(val, false).test(String(v));
      case 'ilike': return v != null && likeRe(val, true).test(String(v));
      case 'in': { const items = splitTop(val.slice(1, -1)).map(s => (s.startsWith('"') ? s.slice(1, -1).replace(/\\(.)/g, '$1') : s)); return v != null && items.some(i => cmp(v, i) === 0); }
      case 'is': return val === 'null' ? v == null : String(v) === val;
    }
    throw new Error('mock: unsupported operator ' + o);
  };
}
function splitTop(s) { const out = []; let d = 0, cur = '', inq = false; for (let i = 0; i < s.length; i++) { const c = s[i]; if (inq) { cur += c; if (c === '\\') cur += s[++i]; else if (c === '"') inq = false; continue; } if (c === '"') { inq = true; cur += c; continue; } if (c === '(') d++; if (c === ')') d--; if (c === ',' && d === 0) { out.push(cur); cur = ''; } else cur += c; } if (cur) out.push(cur); return out; }
function cond(s) {
  const m = /^(or|and)\((.*)\)$/.exec(s);
  if (m) { const parts = splitTop(m[2]).map(cond); return m[1] === 'or' ? r => parts.some(f => f(r)) : r => parts.every(f => f(r)); }
  const [, col, o, val] = /^([a-z_]+)\.([a-z]+)\.(.*)$/.exec(s); return op(col, o, val);
}
function filters(params) {
  const fs = [];
  for (const [k, v] of params) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict'].includes(k)) continue;
    if (k === 'or' || k === 'and') { fs.push(cond(`${k}${v}`)); continue; }
    const m = /^([a-z]+)\.(.*)$/.exec(v); if (!m) throw new Error('mock: bad filter ' + k + '=' + v);
    fs.push(op(k, m[1], m[2]));
  }
  return r => fs.every(f => f(r));
}
const clone = o => JSON.parse(JSON.stringify(o));
const dupe = (t, row, skip) => (UNIQUE[t] || []).concat(t === 'users' ? [['__email']] : []).some(cols => T[t].some(r => r !== skip && cols.every(c => (c === '__email' ? String(r.email).toLowerCase() === String(row.email).toLowerCase() : r[c] === row[c]))));

async function readBody(req) { const ch = []; for await (const c of req) ch.push(c); const s = Buffer.concat(ch).toString(); return s ? JSON.parse(s) : null; }
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'apikey, authorization, content-type, x-client-info', 'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS' };
const authJson = (res, status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  for (const [k, v] of Object.entries(CORS)) res.setHeader(k, v);
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  try {
    // --- GoTrue stand-ins used by the page: the email code is always 123456 ---
    if (url.pathname === '/auth/v1/otp') {
      const b = await readBody(req), email = String(b.email || '').toLowerCase();
      if (!email.includes('@')) return authJson(res, 400, { msg: 'Unable to validate email address: invalid format' });
      if (!authUsers.find(u => u.email === email)) { authUsers.push({ id: 'auth-' + authUsers.length, email }); if (!T.users.some(u => u.email.toLowerCase() === email)) T.users.push({ id: nextId('users'), name: email.split('@')[0], email, role: 'agent', status: 'pending' }); }
      return authJson(res, 200, {});
    }
    if (url.pathname === '/auth/v1/verify') {
      const b = await readBody(req), email = String(b.email || '').toLowerCase();
      if (b.token !== '123456' || !authUsers.find(u => u.email === email)) return authJson(res, 403, { msg: 'Token has expired or is invalid' });
      const tok = 'tok-' + Math.random().toString(36).slice(2); tokens.set(tok, email);
      return authJson(res, 200, { access_token: tok, refresh_token: 'ref-' + tok, expires_in: Number(process.env.MOCK_TTL || 3600), token_type: 'bearer', user: { email } });
    }
    if (url.pathname === '/auth/v1/token') {
      const b = await readBody(req), old = String(b.refresh_token || '').replace(/^ref-/, ''), email = tokens.get(old);
      if (!email) return authJson(res, 400, { msg: 'Invalid Refresh Token' });
      tokens.delete(old); const tok = 'tok-' + Math.random().toString(36).slice(2); tokens.set(tok, email);
      return authJson(res, 200, { access_token: tok, refresh_token: 'ref-' + tok, expires_in: 3600, user: { email } });
    }
    if (url.pathname === '/auth/v1/logout') { tokens.delete((req.headers.authorization || '').replace(/^Bearer /, '')); res.writeHead(204); res.end(); return; }
    if (url.pathname === '/__test/reset') { reset(); res.end('ok'); return; }
    if (url.pathname === '/__test/login') {   // simulates "email code verified": creates the auth user, the sign-up trigger row, and a session token
      const email = url.searchParams.get('email').toLowerCase();
      if (!authUsers.find(u => u.email === email)) { authUsers.push({ id: 'auth-' + authUsers.length, email }); if (!T.users.some(u => u.email.toLowerCase() === email)) T.users.push({ id: nextId('users'), name: email.split('@')[0], email, role: 'agent', status: 'pending' }); }
      const tok = 'tok-' + Math.random().toString(36).slice(2); tokens.set(tok, email); res.end(tok); return;
    }
    if (url.pathname === '/__test/expire') { tokens.delete(url.searchParams.get('token')); res.end('ok'); return; }
    if (url.pathname === '/auth/v1/user') {
      const email = tokens.get((req.headers.authorization || '').replace(/^Bearer /, ''));
      if (!email || req.headers.apikey !== 'anon-test-key') return err(res, 401, 'bad_jwt', 'invalid');
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: authUsers.find(u => u.email === email).id, email, email_confirmed_at: '2026-01-01T00:00:00Z' })); return;
    }
    if (url.pathname.startsWith('/auth/v1/admin/users')) {
      if (req.headers.apikey !== 'service-test-key') return err(res, 401, 'x', 'no');
      if (req.method === 'DELETE') { const id = url.pathname.split('/').pop(), i = authUsers.findIndex(u => u.id === id); if (i >= 0) authUsers.splice(i, 1); res.writeHead(200); res.end('{}'); return; }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ users: authUsers })); return;
    }
    const m = /^\/rest\/v1\/([a-z_]+)$/.exec(url.pathname);
    if (!m || !T[m[1]]) return err(res, 404, 'PGRST205', 'no table');
    if (req.headers.apikey !== 'service-test-key') return err(res, 401, 'PGRST301', 'bad key');
    const t = m[1], prefer = req.headers.prefer || '', rep = prefer.includes('return=representation');
    const reply = (status, rows) => { if (rep) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(rows)); } else { res.writeHead(204); res.end(); } };
    if (req.method === 'GET') {
      let rows = T[t].filter(filters(url.searchParams));
      const ord = url.searchParams.get('order');
      if (ord) for (const o of ord.split(',').reverse()) { const [c, d] = o.split('.'); rows = rows.slice().sort((a, b) => (cmp(a[c], b[c]) || 0) * (d === 'desc' ? -1 : 1)); }
      const off = Number(url.searchParams.get('offset') || 0), lim = Number(url.searchParams.get('limit') || 1000);
      rows = rows.slice(off, off + Math.min(lim, 1000));
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(clone(rows))); return;
    }
    if (req.method === 'POST') {
      const body = await readBody(req), list = Array.isArray(body) ? body : [body], out = [];
      const conflict = url.searchParams.get('on_conflict'), merge = prefer.includes('merge-duplicates');
      const staged = [];
      for (const raw of list) {
        const row = { ...(DEFAULTS[t] ? DEFAULTS[t]() : {}), ...raw };
        if (conflict && merge) { const cols = conflict.split(','), ex = T[t].find(r => cols.every(c => r[c] === row[c])); if (ex) { staged.push({ merge: ex, row }); continue; } }
        if (dupe(t, row) || staged.some(s => !s.merge && dupe(t, row, null) === false && (UNIQUE[t] || []).some(cols => cols.every(c => s.row[c] === row[c])))) return err(res, 409, '23505', `duplicate key value violates unique constraint on ${t}`);
        staged.push({ row });
      }
      for (const s of staged) { if (s.merge) { Object.assign(s.merge, s.row, { id: s.merge.id }); out.push(s.merge); } else { s.row.id = t === 'settings' ? undefined : nextId(t); if (t === 'settings') delete s.row.id; T[t].push(s.row); out.push(s.row); } }
      return reply(201, clone(out));
    }
    if (req.method === 'PATCH') {
      const body = await readBody(req), rows = T[t].filter(filters(url.searchParams));
      for (const r of rows) Object.assign(r, body);
      return reply(200, clone(rows));
    }
    if (req.method === 'DELETE') {
      const rows = T[t].filter(filters(url.searchParams));
      for (const [ft, col, target] of FK) if (target === t && rows.some(r => T[ft].some(x => x[col] === r.id))) return err(res, 409, '23503', 'violates foreign key constraint');
      T[t] = T[t].filter(r => !rows.includes(r)); return reply(200, clone(rows));
    }
    err(res, 405, 'x', 'method');
  } catch (e) { console.error('mock error', e); err(res, 500, 'mock', String(e.message)); }
});
server.listen(9999, () => console.log('mock supabase on :9999'));
