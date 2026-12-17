/* Database schema. The Worker applies any step it has not applied yet the first time it runs, so there is no SQL for you to paste.
   Add new steps at the END of the list. Never edit a step that has already been applied. */
export const MIGRATIONS = [
  {
    id: '0001_init',
    sql: [
      `CREATE TABLE IF NOT EXISTS settings (
         key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS tickets (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         no TEXT NOT NULL UNIQUE,
         status TEXT NOT NULL DEFAULT 'open',           -- open | on_hold | restored
         start_at INTEGER NOT NULL,                     -- time created by Veriboard (UTC ms)
         received_at INTEGER NOT NULL,                  -- time received (UTC ms)
         area TEXT NOT NULL DEFAULT '', impact TEXT NOT NULL DEFAULT '', contact TEXT NOT NULL DEFAULT '',
         domain TEXT NOT NULL DEFAULT '', grp TEXT NOT NULL DEFAULT '',
         eta_ends_at INTEGER, eta_minutes INTEGER, eta_state TEXT,              -- running | fired | acknowledged | cancelled
         etr_ends_at INTEGER, etr_minutes INTEGER, etr_reason TEXT, etr_state TEXT,
         restored_at INTEGER, clock_at INTEGER, wastage INTEGER, held INTEGER, mttr INTEGER, breach INTEGER,
         breach_reason TEXT, rest_reason TEXT, report_date TEXT,
         created_at INTEGER NOT NULL, created_by TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS tickets_status ON tickets(status)`,
      `CREATE INDEX IF NOT EXISTS tickets_report_date ON tickets(report_date)`,
      `CREATE TABLE IF NOT EXISTS holds (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
         start_at INTEGER NOT NULL, end_at INTEGER, reason TEXT NOT NULL DEFAULT '', override_min INTEGER)`,
      `CREATE INDEX IF NOT EXISTS holds_ticket ON holds(ticket_id)`,
      `CREATE TABLE IF NOT EXISTS events (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
         at INTEGER NOT NULL, action TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', actor TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS events_ticket ON events(ticket_id)`
    ]
  }
];

let ready = null; // one check per Worker instance
export function ensureSchema(db) {
  if (!ready) ready = migrate(db).catch(e => { ready = null; throw e; });
  return ready;
}

async function migrate(db) {
  await db.prepare('CREATE TABLE IF NOT EXISTS _migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)').run();
  const done = new Set((await db.prepare('SELECT id FROM _migrations').all()).results.map(r => r.id));
  for (const m of MIGRATIONS) {
    if (done.has(m.id)) continue;
    await db.batch([...m.sql.map(s => db.prepare(s)), db.prepare('INSERT OR IGNORE INTO _migrations (id, applied_at) VALUES (?, ?)').bind(m.id, Date.now())]);
  }
}
