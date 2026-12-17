# noc-ticket-alarm

Prototype network operations ticket tracker (single static page, `index.html`).

- Board with live SLA countdown, ETA (team on the way) alarm and ETR timer
- Hold / resume, close ticket with MTTR and breach status
- End-of-day report in the tracker sheet layout, CSV copy
- Kigali time (UTC+2), 120 min breach limit, 07:00-18:00 working window

Data is stored in the browser only. Host as a static site: `wrangler.jsonc` serves the `public/` folder (Cloudflare Workers static assets).
