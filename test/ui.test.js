/* Browser check of login, approval, roles, idle sign-out and the shared alarm. Needs the Worker (:8787) and the mock Supabase (:9999) running.
   Uses Playwright (not a project dependency): NODE_PATH must find it.  node test/ui.test.js */
const { chromium } = require('playwright');
const BASE = 'http://localhost:8787', MOCK = 'http://localhost:9999', OUT = process.env.OUT || '/tmp/';
let bad = 0; const ok = (c, m) => { if (!c) { bad++; console.error('FAIL', m); } else console.log('ok  ', m); };
(async () => {
  await fetch(MOCK + '/__test/reset');
  const browser = await chromium.launch();
  const mk = async () => { const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 } }); const p = await ctx.newPage(); p.errors = []; p.api = []; p.on('pageerror', e => p.errors.push(e.message)); p.on('request', r => { if (r.url().includes('/api/')) p.api.push(new URL(r.url()).pathname); }); return p; };
  const signin = async (p, email) => { await p.goto(BASE); await p.waitForSelector('#lEmail'); await p.fill('#lEmail', email); await p.click('text=Send me a code'); await p.waitForSelector('#lCode'); await p.fill('#lCode', '123456'); await p.click('#cf button[type=submit]'); };
  const gone = (p, sel) => p.waitForFunction(s => !document.querySelector(s) || document.querySelector(s).hidden, sel);

  // 1. a stranger sees only the sign-in form
  const S1 = await mk(); await S1.goto(BASE); await S1.waitForSelector('#lEmail');
  { const t = await S1.innerText('#view'); ok(await S1.locator('#nav').isHidden() && t.includes('Sign in') && !/No open tickets|SLA time left|Board/.test(t), 'before sign-in: no menu, no ticket screen'); }
  ok(!S1.api.some(p => p === '/api/state' || p === '/api/search'), 'before sign-in: the page asks the server for no ticket data');
  await S1.fill('#lEmail', 'stranger@example.com'); await S1.click('text=Send me a code'); await S1.waitForSelector('#lCode');
  await S1.fill('#lCode', '000000'); await S1.click('#cf button[type=submit]'); await S1.waitForSelector('text=wrong or has expired'); ok(true, 'a wrong code is refused with a plain message');
  await S1.fill('#lCode', '123456'); await S1.click('#cf button[type=submit]');
  await S1.waitForSelector('text=Waiting for admin approval'); ok(await S1.locator('#nav').isHidden(), 'a new person sees "waiting for admin approval" and no menu');
  ok(!S1.api.includes('/api/state'), 'a pending person never loads tickets');
  await S1.screenshot({ path: OUT + 'waiting.png' });

  // 2. the admin approves
  const A = await mk(); await signin(A, 'elvaseth12@gmail.com'); await A.waitForSelector('text=No open tickets');
  ok((await A.textContent('#who')).includes('admin'), 'admin is signed in as admin');
  await A.waitForSelector('#navUsers:not([hidden])'); ok((await A.textContent('#navUsers')).includes('(1)'), 'the Users menu shows 1 request waiting');
  await A.click('#navUsers'); await A.waitForSelector('text=stranger@example.com'); await A.screenshot({ path: OUT + 'users.png', fullPage: true });
  await A.click('button:has-text("Approve as agent")');
  await A.waitForSelector('select[data-role]'); ok(true, 'admin approved the request as agent');
  await S1.waitForSelector('text=No open tickets', { timeout: 25000 }); ok(true, 'the waiting person is let in by itself, without reloading');
  ok(await S1.locator('#navUsers').isHidden(), 'an agent has no Users menu');
  await S1.goto(BASE + '/#users'); await S1.waitForTimeout(600); ok(!(await S1.textContent('main')).includes('Audit log'), 'an agent opening #users sees the board, not the admin screen');

  // 3. pre-approve a supervisor from the Users screen
  await A.fill('#uEmail', 'sup1@example.com'); await A.selectOption('#uRole', 'supervisor'); await A.click('#addU button[type=submit]'); await A.waitForSelector('text=sup1@example.com'); ok(true, 'admin added a supervisor');
  const SUP = await mk(); await signin(SUP, 'sup1@example.com'); await SUP.waitForSelector('text=No open tickets'); ok((await SUP.textContent('#who')).includes('supervisor'), 'the pre-approved supervisor goes straight in');

  // 4. sessions: refresh keeps the login, a new tab asks again
  await S1.goto(BASE); await S1.waitForSelector('text=No open tickets'); ok(true, 'a page refresh keeps the login');
  const tab2 = await S1.context().newPage(); await tab2.goto(BASE); await tab2.waitForSelector('#lEmail'); ok(true, 'a new tab (like a new browser window) needs a fresh code');
  ok((await S1.evaluate(() => localStorage.length === 0 || !Object.keys(localStorage).some(k => /session|token/i.test(k)))), 'no login token is kept in localStorage');
  await tab2.close();

  // 5. agent creates a ticket; supervisor and admin see it
  await S1.click('nav a[data-v=new]'); await S1.fill('#f_no', 'LIVE-1'); await S1.fill('#f_area', 'Nyamata'); await S1.fill('#f_start', await S1.inputValue('#f_rec')); await S1.fill('#f_eta', '1');
  await S1.click('#saveGo'); await S1.waitForSelector('text=LIVE-1'); await SUP.waitForSelector('text=LIVE-1', { timeout: 9000 }); await A.click('nav a[data-v=board]'); await A.waitForSelector('text=LIVE-1', { timeout: 9000 }); ok(true, 'a ticket made by an agent shows on the supervisor and admin screens');
  // settings: only admin edits
  await S1.click('nav a[data-v=settings]'); await S1.waitForSelector('#s_limit'); ok(await S1.locator('#s_limit').isDisabled() && !(await S1.locator('#sf button[type=submit]').count()), 'an agent sees settings read-only');
  await A.click('nav a[data-v=settings]'); await A.waitForSelector('#s_idle'); ok(await A.locator('#s_idle').isEnabled() && (await A.inputValue('#s_idle')) === '60', 'the admin can edit the idle time (default 60)');
  // reports: agent is limited to today
  await S1.click('nav a[data-v=reports]'); await S1.waitForSelector('text=Agents see today'); ok(await S1.locator('#rf').isDisabled(), 'an agent cannot pick other report days');
  await SUP.click('nav a[data-v=reports]'); await SUP.waitForSelector('#rf'); ok(await SUP.locator('#rf').isEnabled() && (await SUP.content()).includes('Month-to-date'), 'a supervisor can pick any day and sees month-to-date');
  // samples
  await A.click('nav a[data-v=samples]'); await A.waitForSelector('#load'); await A.click('#load'); await A.waitForSelector('text=SAMPLE-06'); ok(true, 'admin loads the sample rows');
  await S1.click('nav a[data-v=samples]'); await S1.waitForSelector('text=Match'); ok((await S1.locator('#load').count()) === 0 && (await S1.locator('td.ok').count()) === 6, 'agent sees the sample check (6 OK) but cannot load samples');
  // correct: supervisor only
  await SUP.click('nav a[data-v=search]'); await SUP.fill('#sq', 'SAMPLE-04'); await SUP.waitForFunction(() => document.querySelectorAll('#res article').length === 1); ok(await SUP.locator('button:has-text("Correct this ticket")').count() === 1, 'a supervisor can correct a closed ticket');
  await SUP.click('button:has-text("Correct this ticket")'); await SUP.waitForSelector('#closeDlg[open]'); await SUP.selectOption('#cRest', 'Customer equipment fixed'); await SUP.click('#cSave'); await SUP.waitForSelector('#closeDlg:not([open])', { state: 'attached' });
  await SUP.waitForSelector('article:has-text("SAMPLE-04") >> text=Customer equipment fixed'); ok(true, 'the correction is saved and shown');
  await SUP.click('article:has-text("SAMPLE-04") >> summary'); ok((await SUP.textContent('article:has-text("SAMPLE-04")')).includes('corrected'), 'the history says it was corrected');
  await S1.click('nav a[data-v=search]'); await S1.fill('#sq', 'SAMPLE-04'); await S1.waitForFunction(() => document.querySelectorAll('#res article').length === 1); ok(await S1.locator('button:has-text("Correct this ticket")').count() === 0, 'an agent has no correct button');

  // 6. shared alarm, with named acknowledgement
  console.log('waiting for the 1 minute ETA...');
  await S1.click('nav a[data-v=board]'); await SUP.click('nav a[data-v=board]');
  await S1.waitForSelector('#alarm.on', { timeout: 90000 }); await SUP.waitForSelector('#alarm.on', { timeout: 15000 }); await A.waitForSelector('#alarm.on', { timeout: 15000 }); ok(true, 'the alarm rings on the agent, supervisor and admin screens');
  await S1.screenshot({ path: OUT + 'alarm.png' });
  await SUP.click('#alarmAck'); for (const p of [S1, A]) await p.waitForFunction(() => !document.getElementById('alarm').classList.contains('on'), null, { timeout: 15000 }); ok(true, "the supervisor's acknowledge stops it on every screen");

  // 7. idle sign-out (the page's activity clock is moved back, since the real wait is an hour)
  await SUP.evaluate(() => { lastActive = Date.now() - (60 * 60000 - 20000); }); await SUP.waitForSelector('#idleWarn:not([hidden])', { timeout: 5000 }); ok(true, 'one minute before the limit a warning appears');
  await SUP.screenshot({ path: OUT + 'idle.png' });
  await SUP.click('#idleStay'); await SUP.waitForTimeout(1500); ok(await SUP.locator('#idleWarn').isHidden() && !(await SUP.locator('#lEmail').count()), 'a click keeps the user signed in');
  await SUP.evaluate(() => { lastActive = Date.now() - 61 * 60000; }); await SUP.waitForSelector('#lEmail', { timeout: 5000 }); ok(true, 'after the idle time the user is signed out'); ok((await SUP.textContent('.login')).includes('without activity'), 'and is told why');
  ok(await SUP.evaluate(() => !sessionStorage.getItem('noc_session_v1')), 'the stored login is erased');
  await SUP.evaluate(() => Object.defineProperty(document, 'hidden', { value: true, configurable: true })); await A.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
  await A.waitForTimeout(1500); ok(await A.locator('#lEmail').count() === 0, 'a tab that is merely in the background is not signed out');

  // 8. the admin disables someone; a signed-in agent loses access within a poll
  await A.click('#navUsers'); await A.waitForSelector('text=stranger@example.com'); await A.click('tr:has-text("stranger@example.com") >> button:has-text("Disable")', { noWaitAfter: true }).catch(() => {}); A.once('dialog', d => d.accept());
  await A.click('tr:has-text("stranger@example.com") >> button:has-text("Disable")').catch(() => {});
  await S1.waitForSelector('text=No access', { timeout: 15000 }); ok(true, 'a disabled agent is cut off while signed in');

  for (const [n, p] of [['stranger/agent', S1], ['admin', A], ['supervisor', SUP]]) ok(p.errors.length === 0, `no page errors on ${n} ${p.errors.join(' | ')}`);
  await browser.close(); process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
