# NOC ticket alarm

Network operations ticket tracker for the NOC. A static page plus a Cloudflare Worker, with the data in Supabase (Postgres) and login by one-time email code.

- Board with live SLA countdown, ETA (team on the way) and ETR timers, hold / resume, close with MTTR and breach status
- End-of-day report in the tracker sheet layout, CSV copy
- Kigali time (UTC+2), 120 min breach limit, 07:00-18:00 working window (night rule), wastage, holds
- The SLA rules live in **one** file, `public/sla.js`, used by the page and the Worker. The **Sample check** page and `npm test` rebuild the six rows of the tracker sheet. The Postgres function `calc_sla` gives the same six answers.

## Who can do what

| | Agent | Supervisor | Admin (one only) |
|---|---|---|---|
| Create tickets, set ETA/ETR, hold/resume, close, acknowledge alarms, edit an open ticket | yes | yes | yes |
| Correct a closed ticket | no | yes | yes |
| Reports | today only | any day, month-to-date | any day, month-to-date |
| Edit settings (limits, hours, idle sign-out) | no | no | yes |
| Approve / reject / disable / remove people, set roles, load sample rows, read the audit log | no | no | yes |

- Anyone can request access with their email. They get a code by email, sign in, and then see **"Waiting for admin approval"** and no data at all until the admin approves them.
- The server (the Worker) checks the login and the approved role on **every** request. The page cannot grant itself anything. Unapproved people get no ticket data.
- The one admin is the row with role `admin` in `public.users` (a database rule allows only one). Optionally set `ADMIN_EMAIL` in Cloudflare so only that email can ever act as admin.
- Every ticket action is written to the ticket history with the person's name. Logins, approvals and settings changes go to the audit log (admin sees it on the Users screen).
- **Sessions:** the login lives in the browser tab only. Closing the tab or browser signs you out, a refresh keeps you in. After the idle time (default 60 minutes, the admin can change it) with no click, key, touch or scroll, the page warns for one minute and then signs out. A tab in the background is **not** signed out. **Note:** a screen left untouched for the idle time signs out and stops ringing. Phase 4 (email alerts) covers this.

## Connect Supabase (one time, about 15 minutes)

The database tables and access rules already exist in the Supabase project. Do these steps.

### A. In Supabase (Authentication)
1. **Authentication → Providers → Email**: make sure Email is **enabled**. Leave sign-ups allowed (that is how people ask for access; they still see nothing until approved).
2. **Authentication → Emails → Templates**: open **Magic Link** and **Confirm signup**. In both, the email body must show the code. Add a line like `Your code: {{ .Token }}` (you can keep or remove the link). Without this the email has only a link and nobody can sign in.
3. **Authentication → Emails → SMTP Settings** (or **Project Settings → Authentication → SMTP**): turn on **custom SMTP** with a real sending service. Supabase's built-in sender only mails a few project members per hour, so real users would not get their codes. Which service to use is still to be decided (a free tier is enough for this volume).
4. **Authentication → URL Configuration**: set **Site URL** to the address of this site.
5. Session length: **Project Settings → JWT Keys** (or **API → JWT settings**): set **JWT expiry** to `3600` (1 hour). Under **Authentication → Sessions**, on a Pro plan, you can also turn on **Time-box user sessions** and **Inactivity timeout**; on the free plan these are not offered, and the 1 hour JWT plus the page's idle sign-out do the job.
6. Open **Project Settings → API** (or **API Keys**). Keep this page open for the next part. You need three values: the **Project URL**, the **anon / publishable key**, and the **service_role / secret key**.

### B. In Cloudflare
**Workers & Pages → `noc-ticket-alarm1` → Settings → Variables and Secrets → Add** (add each one, then **Deploy**):

| Name | Type | Value |
|---|---|---|
| `SUPABASE_URL` | Text | the Project URL, like `https://xxxx.supabase.co` |
| `SUPABASE_ANON_KEY` | Text | the anon / publishable key (public by design) |
| `SUPABASE_SERVICE_ROLE_KEY` | **Secret** | the service_role / secret key |
| `ADMIN_EMAIL` | Text | the admin's email address |

> The **service_role key is a master key** that skips all database protection. Paste it only here, as type **Secret**. Never put it in GitHub, in the page, or in a chat. It is used only inside the Worker. `wrangler.jsonc` has `keep_vars` on, so these values survive every deploy.

### C. Check it works
1. Open the site. You should see **Sign in**.
2. Enter the admin email, get the code, sign in. You should see the Board and **Users** in the menu.
3. Go to **Sample check**: six rows OK. Then **Load the six rows** and open **Reports**: six closed tickets and the open SAMPLE-07.
4. In a private window, request access with another email: it should say **Waiting for admin approval**, and the admin sees it under **Users**.
5. If this browser has tickets from the old single-file version, the Board offers **Import them** (supervisor or admin only, once, from one computer). They are copied; the browser copy stays as a backup.

## Roadmap

| Phase | What | State |
|---|---|---|
| 1 | Shared tickets in Supabase through the Worker, SLA rules shared, one-time import | **done in code** |
| 3 | Login by email code, admin approval, roles, audit log, idle sign-out | **done in code** (built with phase 1 because the data must never be public) |
| 2 | Live updates (Supabase Realtime or a Durable Object) instead of polling every 5 s | next |
| 4 | Alarm emails when no page is open; **daily 18:00 Kigali end-of-day report email** (Worker Cron `0 16 * * *` UTC, recipients editable, short report even with no tickets) | planned, needs the email-service decision |
| 5 | Stored reports, Excel export | planned |

## How it is built

```
public/index.html      the page (no build step): sign-in, board, search, reports, users, settings
public/sla.js          SLA rules, shared by the page and the Worker
src/index.js           Worker: all /api/* routes, role checks
src/supabase.js        the only place that talks to Supabase (service key stays here)
src/http.js            errors and input checks
supabase/*.sql         the extra database change this project needed (already applied)
wrangler.jsonc         deploy config (no secrets, no database ids)
wrangler.dev.jsonc     local testing only, uses fake test keys
test/                  sla.test.js, api.test.mjs, ui.test.js, mock-supabase.mjs
```

How the server stays correct: ticket IDs are unique; a closed ticket cannot be edited, held or closed again; a breach needs a reason; MTTR, wastage and breach are always worked out by the server from the stored times and the current settings; if two people press the same button at once only one wins and the other gets a clear message. The live page asks for open tickets and today's closed ones only; reports and search are separate server queries, so the 5-second refresh does not grow over the months.

Known limits: Supabase's REST interface cannot do several writes in one transaction, so a ticket change is a guarded update followed by its history row; if the second step fails the server reports an error and the screen refreshes. Closed-ticket history older than today is loaded on demand (search, reports).

## Local testing

```
npm install
npm test                                   # SLA rules against the six sheet rows
npm run mock &                             # stand-in for Supabase on :9999 (Auth + the REST subset the Worker uses)
npm run dev &                              # the Worker on :8787, pointed at the mock with fake keys
npm run test:api                           # roles, approvals, tickets, alarms (about 1 minute)
node test/ui.test.js                       # real browser run; needs Playwright (NODE_PATH) (about 3 minutes)
```
The mock is **not** the real Supabase. It was written to follow the same rules (unique keys, foreign keys, filters), but only a run against the real project proves the real thing: use "Check it works" above.
