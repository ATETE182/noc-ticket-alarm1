# NOC ticket alarm

Network operations ticket tracker for the NOC. Runs on Cloudflare Workers. Tickets are shared by everyone through a D1 database.

- Board with live SLA countdown, ETA (team on the way) and ETR timers, hold / resume, close with MTTR and breach status
- End-of-day report in the tracker sheet layout, CSV copy
- Kigali time (UTC+2), 120 min breach limit, 07:00-18:00 working window (night rule), wastage, holds
- The SLA rules live in **one** file, `public/sla.js`, used by both the page and the server. The **Sample check** page and `npm test` rebuild the six rows of the tracker sheet and compare every MTTR and breach value.

## Roadmap

| Phase | What | State |
|---|---|---|
| 1 | Shared tickets: Worker API + D1, SLA logic on the server, one-time import of browser tickets | **done in code, needs the D1 database (below)** |
| 2 | Durable Object runs the timers, live updates over WebSocket, alarm rings on every screen | next |
| 3 | Email login (Cloudflare Access), 3 supervisors + 3 agents, who-did-what log | planned |
| 4 | Alarm emails when no page is open | planned |
| 5 | Stored end-of-day reports, Excel export, month-to-date | planned |

## Phase 1 setup (about 5 minutes, in the Cloudflare dashboard)

Until this is done the live site loads but says **"The shared database is not connected yet"**. Nothing is lost: tickets saved in a browser by the old version stay in that browser.

1. Open the Cloudflare dashboard, then **Storage & databases** → **D1 SQL database** → **Create database**.
2. Name it `noc-tickets`. Leave the location on automatic (or pick the region closest to Kigali). Click **Create**.
3. On the new database's page, copy the **Database ID** (a long code like `1a2b3c4d-...`). It is an identifier, not a secret.
4. In GitHub, open `wrangler.jsonc` in this repository and click the pencil (Edit). Near the bottom, find the line that starts with `// "d1_databases"`.
   Delete the two slashes at its start and replace `PUT-YOUR-DATABASE-ID-HERE` with the ID. The line then reads:
   ```jsonc
   "d1_databases": [{ "binding": "DB", "database_name": "noc-tickets", "database_id": "your-id-here" }]
   ```
   Commit to `main`. (Or send the ID to Claude, who commits it for you.)
5. Cloudflare redeploys by itself (**Workers & Pages** → `noc-ticket-alarm1` → **Deployments** shows it). The tables are created automatically the first time the site is opened. There is no SQL to paste.
6. Open the site. If this browser has tickets from the old version, the Board offers **Import them**. Do it **once, from one computer only**. Importing again is safe (existing tickets are skipped) and the old copy stays in the browser as a backup.

> **No login yet.** Until phase 3, anyone who has the site address can read and change tickets. Do not share the address widely. If you want protection now, in the dashboard go to **Zero Trust** → **Access** → **Applications** → **Add an application** → **Self-hosted**, set the application domain to your `*.workers.dev` address, add a policy that allows only your email addresses with **One-time PIN** login. That is also the first step of phase 3.

## How it is built

```
public/index.html   the page (no build step)
public/sla.js       SLA rules, shared by the page and the server
src/index.js        Worker: /api/* (tickets, holds, ETA/ETR, alarms, close, settings, import, samples)
src/schema.js       database tables; applied automatically, add new steps at the end of the list
wrangler.jsonc      deploy config (D1 binding goes here, see above)
wrangler.dev.jsonc  local testing only
test/               sla.test.js (the six sheet rows), api.test.mjs (end-to-end API check)
```

Rules the server enforces: ticket IDs are unique; a closed ticket cannot be edited, held or closed again; a breach needs a reason; MTTR, wastage and breach are always worked out by the server from the stored times and the current settings; two people pressing the same button at the same moment cannot both win (the second gets a clear message and the screen refreshes). Every change is written to the ticket history with who did it (`anonymous` until phase 3).

Timers: for now each screen polls the server every 5 seconds, and the server marks an ETA/ETR as ringing the moment it is read after it ran out. Every open screen then rings until someone acknowledges. Phase 2 replaces polling with a live connection so this no longer depends on a screen being open.

## Local testing

```
npm install
npm test                  # SLA rules against the six sheet rows
npm run dev               # local Worker + throw-away local D1 on http://localhost:8787
BASE=http://localhost:8787 node test/api.test.mjs   # against an empty local database (takes about 1 minute)
```
