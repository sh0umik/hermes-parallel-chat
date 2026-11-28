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
const last = async s => { const x = await ev(id => __pcSpike.call('session.history', { session_id: id }), s); const m = x.r?.messages || []; return { n: m.length, text: (m.filter(y => y.role === 'assistant' && (y.text || '').trim()).slice(-1)[0]?.text || '').slice(0, 600) } }
const created = (await ev(() => __pcSpike.call('session.create', { profile: process.env.TEST_PROFILE || 'pc-test', title: 'pc main 9 (check)' }))).r
const main = created.session_id; R.mainStored = created.stored_session_id
await ev(s => __pcSpike.watch(s), main)
await ev(s => __pcSpike.call('prompt.submit', { session_id: s, text: 'Remember this code word for later in this chat: PELICAN. Then use web_search once for "Dhaka weather" and reply in one line.' }), main)
await waitIdle([main], 120)
// shadow fork while idle
const t = Date.now()
let br = await ev(s => __pcSpike.call('session.branch_whole', { session_id: s, idempotency_key: 'pcs-' + Date.now() }), main)
R.firstTry = br.ok ? 'ok' : br.err?.message
R.tries = []
for (let i = 0; i < 20 && !br.ok && ['stale_generation', 'stale_revision', 'session_busy', 'revision_conflict'].includes(br.err?.message); i++) { await sleep(2000); br = await ev(s => __pcSpike.call('session.branch_whole', { session_id: s, idempotency_key: 'pcs-' + Date.now() }), main); R.tries.push(`${Math.round((Date.now() - t) / 1000)}s:${br.ok ? 'ok' : br.err?.message}`) }
let fork = br.r?.branched_session_id || br.r?.session_id
R.forkIds = { branched: br.r?.branched_session_id, session_id: br.r?.session_id, stored: br.r?.stored_session_id }
R.shadowFork = { ok: br.ok, err: br.err, ms: Date.now() - t, keys: Object.keys(br.r || {}).slice(0, 14), messages: br.r?.messages?.length ?? br.r?.message_count, stored: br.r?.stored_session_id }
if (!fork) { console.log(JSON.stringify(R, null, 1)); await browser.close(); process.exit(1) }
let probe = await ev(s => __pcSpike.call('session.usage', { session_id: s }), fork)
if (!probe.ok) { const rs = await ev(([st, p]) => __pcSpike.call('session.resume', { session_id: st, profile: p }), [br.r?.stored_session_id, process.env.TEST_PROFILE || 'pc-test']); R.resume = { ok: rs.ok, err: rs.err, id: rs.r?.session_id }; if (rs.ok) fork = rs.r.session_id }
await ev(s => __pcSpike.watch(s), fork)
// main starts a long task
await ev(s => __pcSpike.call('prompt.submit', { session_id: s, text: 'Do 4 separate web_search calls, one at a time: "TrueNAS SCALE latest version", "Hermes Agent Nous Research latest release", "Gemini 3.8 Flash", "OmniRoute AI gateway". Then give one line per search.' }), main)
await sleep(7000)
R.mainBusyBeforeFork = (await busy())[main]
// user's parallel message goes into the shadow fork
const ts = Date.now()
const s1 = await ev(s => __pcSpike.call('prompt.submit', { session_id: s, text: '[Side thread. The main thread is busy with: "4 web searches about TrueNAS, Hermes, Gemini, OmniRoute". Do not redo that.]\n1) What code word did I ask you to remember? 2) What did the Dhaka weather search say? 3) Use web_search once for "udbhabon.com" and give the first result title.' }), fork)
R.forkSubmit = { ok: s1.ok, err: s1.err, ms: Date.now() - ts, r: s1.r }
await sleep(15000)
R.forkEvents15s = await ev(f => __pcSpike.S.events.filter(e => e.sid === f).map(e => e.type).join(','), fork)
R.busyMap = await busy()
R.bothBusy = await busy().then(b => ({ main: b[main], fork: b[fork] }))
await waitIdle([fork], 150)
R.forkDoneSec = Math.round((Date.now() - ts) / 1000)
R.mainStillBusyWhenForkDone = (await busy())[main]
R.forkAnswer = await last(fork)
// check 5: steer summary into the running main turn
const st = await ev(s => __pcSpike.call('session.steer', { session_id: s, text: '[Side thread finished: answered the code word, Dhaka weather and udbhabon.com.] When you give your final answer, end it with the words "side thread noted".' }), main)
R.steer = { ok: st.ok, status: st.r?.status, err: st.err }
await waitIdle([main], 200)
R.mainAnswer = await last(main)
R.ids = { main, fork }
console.log(JSON.stringify(R, null, 1))
await browser.close()
