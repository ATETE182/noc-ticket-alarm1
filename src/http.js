/* Small helpers: errors, JSON replies, input checks. */
export class HttpError extends Error { constructor(status, message, code) { super(message); this.status = status; this.code = code; } }
export const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });

export const MIN_TS = Date.UTC(2000, 0, 1), DAY = 86400e3;
export function text(v, name, { max = 200, required = false } = {}) {
  const s = v == null ? '' : String(v).trim();
  if (required && !s) throw new HttpError(400, `${name} is required.`);
  if (s.length > max) throw new HttpError(400, `${name} is too long (most ${max} characters).`);
  return s;
}
export function whole(v, name, min, max) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${name} must be a whole number from ${min} to ${max}.`);
  return n;
}
export const when = (v, name, now) => whole(v, name, MIN_TS, now + 7 * DAY);
export const p2 = n => String(n).padStart(2, '0');
export const durLong = min => `${Math.floor(min / 60)} hr ${p2(min % 60)} min`;
export const chunk = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };
export const isEmail = s => /^[^\s@,;()<>"'*%\\]+@[^\s@,;()<>"'*%\\]+\.[^\s@,;()<>"'*%\\]+$/.test(s) && s.length <= 254;
