import { chromium } from 'playwright-core'
import fs from 'fs'
// Usage: HERMES_URL=https://your-hermes HERMES_USER=admin HERMES_PASSWORD=... node research/<file>.mjs
const pw = process.env.HERMES_PASSWORD || ''
const B = process.env.HERMES_URL, R = {}
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const page = await (await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: 'dark' })).newPage()
const errs = []; page.on('pageerror', e => errs.push(String(e).slice(0, 200)))
await page.goto(B + '/login', { timeout: 90000 }); await page.fill('input[name=username]', process.env.HERMES_USER || 'admin'); await page.fill('input[name=password]', pw)
await Promise.all([page.waitForURL(u => !u.pathname.startsWith('/login')), page.click('button[type=submit]')])
await page.goto(B + '/#/'); await page.waitForFunction(() => !!globalThis.__pcSpike, null, { timeout: 60000 })
const ev = (fn, arg) => page.evaluate(fn, arg)
const sleep = ms => page.waitForTimeout(ms)
R.hostKeys = await ev(() => __pcSpike.hostKeys())
// ---- check 1: middleware cancels a send
await sleep(4000)
const box = page.locator('[data-slot="composer-rich-input"]').first()
await box.click(); await page.keyboard.type('PCTEST hello from the check'); await page.keyboard.press('Enter'); await sleep(2500)
R.check1 = { mw: await ev(() => __pcSpike.S.mw), stillInComposer: await box.innerText(), urlAfter: page.url() }
// ---- check 3: plugin may create + submit
const c = await ev(() => __pcSpike.call('session.create', { profile: process.env.TEST_PROFILE || 'pc-test', title: 'pc main (check)' }))
const main = c.r?.session_id; R.create = { ok: c.ok, main, err: c.err }
if (!main) { console.log(JSON.stringify(R, null, 1)); await browser.close(); process.exit(1) }
await ev(sid => __pcSpike.watch(sid), main)
const sub = await ev(sid => __pcSpike.call('prompt.submit', { session_id: sid, text: 'Do 4 separate web_search calls, one at a time: "Dhaka weather today", "TrueNAS SCALE latest version", "Hermes Agent Nous Research latest release", "Gemini 3.8 Flash". Then give one line per search. Remember this code word for later: PELICAN.' }), main)
R.check3_mainSubmit = { ok: sub.ok, err: sub.err }
await sleep(9000)
R.mainBusyAfter9s = await ev(sid => (globalThis.__pcSpike.focused().busy || {})[sid], main)
// ---- check 2: branch while main is mid-turn
const t1 = Date.now()
const br = await ev(sid => __pcSpike.call('session.branch_whole', { session_id: sid, idempotency_key: 'pc-' + Date.now() }), main)
R.check2_branch = { ok: br.ok, ms: Date.now() - t1, keys: Object.keys(br.r || {}), err: br.err, msgCount: br.r?.messages?.length ?? br.r?.message_count }
let fork = br.r?.session_id
if (!br.ok) { const b2 = await ev(sid => __pcSpike.call('session.branch', { session_id: sid, idempotency_key: 'pc2-' + Date.now() }), main); R.check2_branchFallback = { ok: b2.ok, err: b2.err, keys: Object.keys(b2.r || {}) }; fork = b2.r?.session_id }
R.fork = fork
if (fork) {
  await ev(sid => __pcSpike.watch(sid), fork)
  const fs1 = await ev(sid => __pcSpike.call('prompt.submit', { session_id: sid, text: 'You are a side thread; do not redo the main task. Two things: 1) what code word did I ask you to remember earlier in this chat? 2) Use web_search once for "udbhabon.com" and give the first result title.' }), fork)
  R.check3_forkSubmit = { ok: fs1.ok, err: fs1.err }
  // ---- check 5: steer main
  await sleep(4000)
  const st = await ev(sid => __pcSpike.call('session.steer', { session_id: sid, text: '[Parallel thread finished] The user also asked about udbhabon.com in a side thread; no action needed, just mention "side thread noted" at the end of your answer.' }), main)
  R.check5_steer = { ok: st.ok, r: st.r, err: st.err }
}
// wait for both to finish (up to 150 s)
for (let i = 0; i < 75; i++) { const b = await ev(() => __pcSpike.focused().busy || {}); if (!b[main] && (!fork || !b[fork])) break; await sleep(2000) }
const hist = async sid => { const h = await ev(s => __pcSpike.call('session.history', { session_id: s }), sid); const m = h.r?.messages || h.r?.history || []; return { ok: h.ok, err: h.err, n: m.length, last: (m.filter(x => x.role === 'assistant').slice(-1)[0]?.content || '').toString().slice(0, 500), firstUser: (m.find(x => x.role === 'user')?.content || '').toString().slice(0, 80) } }
R.mainHistory = await hist(main); if (fork) R.forkHistory = await hist(fork)
// ---- check 4: events
R.check4_events = await ev(() => { const S = __pcSpike.S; const by = {}; for (const e of S.events) { by[e.sid] ??= {}; by[e.sid][e.type] = (by[e.sid][e.type] || 0) + 1 } return by })
// ---- check 6: interrupt speed
await ev(sid => __pcSpike.call('prompt.submit', { session_id: sid, text: 'Do 5 separate web_search calls on 5 different random topics, one at a time, then summarize.' }), main)
if (fork) await ev(sid => __pcSpike.call('prompt.submit', { session_id: sid, text: 'Do 5 separate web_search calls on 5 different random topics, one at a time, then summarize.' }), fork)
await sleep(6000)
const busyBefore = await ev(() => __pcSpike.focused().busy || {})
const ti = Date.now()
const i1 = await ev(sid => __pcSpike.call('session.interrupt', { session_id: sid }), main)
const i2 = fork ? await ev(sid => __pcSpike.call('session.interrupt', { session_id: sid }), fork) : null
let stoppedAt = null
for (let i = 0; i < 40; i++) { const b = await ev(() => __pcSpike.focused().busy || {}); if (!b[main] && (!fork || !b[fork])) { stoppedAt = Date.now() - ti; break } await sleep(250) }
R.check6_interrupt = { busyBefore: { main: busyBefore[main], fork: fork ? busyBefore[fork] : null }, main: i1.ok ? 'ok' : i1.err, fork: i2 ? (i2.ok ? 'ok' : i2.err) : null, bothIdleAfterMs: stoppedAt }
R.log = await ev(() => __pcSpike.S.log)
R.pageErrors = errs
console.log(JSON.stringify(R, null, 1))
await browser.close()
