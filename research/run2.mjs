import { chromium } from 'playwright-core'
import fs from 'fs'
// Usage: HERMES_URL=https://your-hermes HERMES_USER=admin HERMES_PASSWORD=... node research/<file>.mjs
const pw = process.env.HERMES_PASSWORD || ''
const B = process.env.HERMES_URL, R = {}
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const page = await (await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: 'dark' })).newPage()
await page.goto(B + '/login', { timeout: 90000 }); await page.fill('input[name=username]', process.env.HERMES_USER || 'admin'); await page.fill('input[name=password]', pw)
await Promise.all([page.waitForURL(u => !u.pathname.startsWith('/login')), page.click('button[type=submit]')])
await page.goto(B + '/#/'); await page.waitForFunction(() => !!globalThis.__pcSpike, null, { timeout: 60000 })
const ev = (fn, arg) => page.evaluate(fn, arg), sleep = ms => page.waitForTimeout(ms)
const busy = () => ev(() => __pcSpike.focused().busy || {})
const waitIdle = async (ids, max = 150) => { for (let i = 0; i < max / 2; i++) { const b = await busy(); if (ids.every(s => !b[s])) return true; await sleep(2000) } return false }
// main chat: turn 1 sets context (code word), turn 2 is a long task
const created = (await ev(() => __pcSpike.call('session.create', { profile: process.env.TEST_PROFILE || 'pc-test', title: 'pc main 3 (check)' }))).r
const main = created.session_id, mainStored = created.stored_session_id
R.mainStored = mainStored
await ev(s => __pcSpike.watch(s), main)
await ev(s => __pcSpike.call('prompt.submit', { session_id: s, text: 'Remember this code word for later in this chat: PELICAN. Reply with just "noted".' }), main)
await waitIdle([main], 90)
await ev(s => __pcSpike.call('prompt.submit', { session_id: s, text: 'Do 4 separate web_search calls, one at a time: "Dhaka weather today", "TrueNAS SCALE latest version", "Hermes Agent Nous Research latest release", "Gemini 3.8 Flash". Then give one line per search.' }), main)
await sleep(8000)
R.mainBusy = (await busy())[main]
// check 2b: read history while busy, create a pre-filled fork
const t = Date.now()
const h = await ev(s => __pcSpike.call('session.history', { session_id: s }), main)
const msgs = []
R.msgShape = (h.r?.messages || []).slice(0, 2).map(m => JSON.stringify(m).slice(0, 400))
R.historyWhileBusy = { ok: h.ok, err: h.err, total: (h.r?.messages || []).length, kept: msgs.length, roles: (h.r?.messages || []).map(m => m.role).join(','), ms: Date.now() - t }
const f = await ev(p => __pcSpike.call('session.branch_stored', { profile: process.env.TEST_PROFILE || 'pc-test', parent_session_id: p, cols: 96, source: 'desktop', idempotency_key: 'pcb-' + Date.now() }), mainStored)
R.forkKeys = Object.keys(f.r || {}); R.forkMsgs = f.r?.messages?.length
const fork = f.r?.session_id
R.forkCreate = { ok: f.ok, err: f.err, message_count: f.r?.message_count, ms: Date.now() - t, stored: f.r?.stored_session_id }
if (fork) {
  await ev(s => __pcSpike.watch(s), fork)
  const s1 = await ev(s => __pcSpike.call('prompt.submit', { session_id: s, text: 'You are a side thread running while the main task continues; do not redo the main task. 1) What code word did I ask you to remember? 2) Use web_search once for "udbhabon.com" and give the first result title.' }), fork)
  R.forkSubmit = { ok: s1.ok, err: s1.err }
  R.bothBusy = await busy().then(b => ({ main: b[main], fork: b[fork] }))
  // check 5: steer the running main turn
  const st = await ev(s => __pcSpike.call('session.steer', { session_id: s, text: '[Side thread finished] A parallel thread answered a question about udbhabon.com. End your answer with the words "side thread noted".' }), main)
  R.steer = { ok: st.ok, r: st.r, err: st.err }
}
await waitIdle(fork ? [main, fork] : [main], 180)
const last = async s => { const x = await ev(id => __pcSpike.call('session.history', { session_id: id }), s); const m = x.r?.messages || []; return (m.filter(y => y.role === 'assistant' && typeof y.content === 'string' && y.content.trim()).slice(-1)[0]?.content || '').slice(0, 700) }
R.mainAnswer = await last(main); if (fork) R.forkAnswer = await last(fork)
R.events = await ev(() => { const by = {}; for (const e of __pcSpike.S.events) { by[e.sid.slice(-6)] ??= {}; by[e.sid.slice(-6)][e.type] = (by[e.sid.slice(-6)][e.type] || 0) + 1 } return by })
R.ids = { main, fork }
console.log(JSON.stringify(R, null, 1))
await browser.close()
