/** Parallel Chat: send a message to a busy bot and it runs at once in a side thread with the full chat
 * context and tools. "stop" stops the main turn and every side thread.
 *
 * How: after each turn the plugin prepares a "shadow fork" of the chat (session.branch_whole, which Hermes
 * refuses mid-turn). When you send while the chat is busy, the composer middleware cancels the normal send
 * and submits your message to that fork. Without a ready fork it starts a fresh chat with a text copy of
 * the recent history. Desktop plugin SDK only.
 *
 * Needs the profile's busy_input_mode to be "queue" (the switch sets it): in "steer" and "interrupt" mode a
 * busy send goes straight to the running turn and never reaches composer middleware.
 */
import { atom, host, useValue, Switch, STATUSBAR_AREAS, COMPOSER_AREAS } from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'
import { useEffect, useState } from 'react'

const ID = 'parallel-chat'
const VERSION = '0.1.2'
let CTX = null

// ---------------- settings ----------------
const CAP_KEY = 'maxForks', SUMMARY_KEY = 'summaryBack'
const capAtom = atom(3), summaryAtom = atom(true)
const readStored = (k, d) => { try { const v = CTX.storage.get(k); return v == null ? d : v } catch { return d } }
const writeStored = (k, v) => { try { CTX.storage.set(k, v) } catch { /* noop */ } }

// ---------------- state ----------------
const forksAtom = atom([])        // [{ id, mainSid, profile, question, status, tool, text, answer, started, ended, error, viaShadow }]
const enabledAtom = atom({})      // profile -> { on, at }
const shadows = new Map()         // mainSid -> { forkSid, profile, at }
const preparing = new Set()       // mainSid
const staleShadow = new Set()     // mainSid whose shadow no longer matches the chat
const lastAsk = new Map()         // mainSid -> last text sent normally (what the main thread is working on)
const mainInTool = new Map()      // mainSid -> true while the main chat is inside a tool call
const RETRY = new Set(['stale_generation', 'stale_revision', 'session_busy', 'revision_conflict'])
const STOP_WORDS = /^(stop|stop all|stop everything|halt|cancel all)[.!]*$/i

const patchFork = (id, fn) => forksAtom.set(forksAtom.get().map(f => (f.id === id ? { ...f, ...fn(f) } : f)))
const busyMap = () => { try { return host.state.busyBySession.get() || {} } catch { return {} } }
const isBusy = sid => !!busyMap()[sid]
const errReason = e => e?.data?.reason || e?.message || String(e)
const sleep = ms => new Promise(r => setTimeout(r, ms))

// The focused chat's bot. focusedSessionProfile falls back to the active (often "default") profile while a
// chat loads, so it is never used to switch or fork. focusedSessionOwner is used when it resolves; otherwise
// the plugin's backend looks the chat up in each profile's session store (GET /owner).
const OWNER = host.state.focusedSessionOwner || null
const STORED = host.state.focusedStoredSessionId || null
const ownersAtom = atom({})        // stored sid -> { profile|null, at }
async function lookupOwner(stored) {
  const cur = ownersAtom.get()[stored]
  if (cur && (cur.profile || cur.pending || Date.now() - cur.at < 5000)) return
  ownersAtom.set({ ...ownersAtom.get(), [stored]: { ...cur, pending: true, at: Date.now() } })
  let profile = null
  try { profile = (await api(`/owner?sid=${encodeURIComponent(stored)}`))?.profile || null } catch { /* retry later */ }
  ownersAtom.set({ ...ownersAtom.get(), [stored]: { profile, at: Date.now() } })
}
function resolveProfile(ownerValue, stored, owners, lookup = true) {
  if (!OWNER) return ownerValue || 'default'          // older hosts: profile string only
  if (ownerValue) return ownerValue.profile || 'default'
  if (!stored) return null
  const hit = owners[stored]
  if (hit?.profile) return hit.profile
  if (lookup) lookupOwner(stored)
  return null
}
const focusedProfile = () => {
  try { return resolveProfile((OWNER || host.state.focusedSessionProfile).get(), STORED?.get(), ownersAtom.get()) } catch { return null }
}

async function api(path, opts) {
  const r = await CTX.rest(path, opts)
  if (r && typeof r.json === 'function') { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json() }
  return r
}
async function profileOn(profile) {
  const cur = enabledAtom.get()[profile]
  if (cur && Date.now() - cur.at < 30000) return cur.on
  try {
    const s = await api(`/state?profile=${encodeURIComponent(profile)}&p=${encodeURIComponent(profile)}`)
    enabledAtom.set({ ...enabledAtom.get(), [profile]: { on: !!s.on, at: Date.now(), settings: s.settings } })
    return !!s.on
  } catch { return cur?.on || false }
}
async function setProfileOn(profile, on) {
  const s = await api(`/mode?profile=${encodeURIComponent(profile)}&p=${encodeURIComponent(profile)}`, { method: 'POST', body: { on } })
  enabledAtom.set({ ...enabledAtom.get(), [profile]: { on: !!s.on, at: Date.now(), settings: s.settings } })
  return s
}

// ---------------- shadow forks ----------------
// Side threads stay out of the sidebar (still resumable). A brand-new session has no stored row until its
// first turn, so a failed hide is retried when the side thread finishes.
async function hideSession(sessionId, profile) {
  if (!sessionId || !profile || !host.setPersistedSessionHidden) return false
  try { await host.setPersistedSessionHidden(null, { sessionId, profile, hidden: true }); return true } catch { return false }
}

async function prepareShadow(mainSid, profile) {
  if (preparing.has(mainSid)) return
  preparing.add(mainSid)
  try {
    for (let i = 0; i < 40; i++) {
      if (isBusy(mainSid)) return // a new turn started; try again after it ends
      let r
      try { r = await host.request('session.branch_whole', { session_id: mainSid, idempotency_key: `pc-${mainSid.slice(-8)}-${Date.now()}`, name: '∥ side thread' }) }
      catch (e) { if (RETRY.has(errReason(e))) { await sleep(i < 2 ? 400 : 3000); continue } return }
      const stored = r?.branched_session_id || r?.stored_session_id || r?.session_id
      if (!stored) return
      await hideSession(stored, profile)
      let runtime = stored
      try { const rs = await host.request('session.resume', { session_id: stored, profile }); runtime = rs?.session_id || stored } catch { /* use stored id */ }
      const old = shadows.get(mainSid)
      if (old && old.forkSid !== runtime) host.request('session.close', { session_id: old.forkSid }).catch(() => null) // unused, outdated fork
      shadows.set(mainSid, { forkSid: runtime, stored, profile, at: Date.now() })
      staleShadow.delete(mainSid)
      return
    }
  } finally { preparing.delete(mainSid) }
}

async function contextPack(mainSid) {
  try {
    const h = await host.request('session.history', { session_id: mainSid })
    const rows = (h?.messages || []).filter(m => (m.role === 'user' || m.role === 'assistant') && (m.text || '').trim())
    let out = ''
    for (const m of rows.slice(-14).reverse()) {
      const line = `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text.trim().slice(0, 1500)}\n`
      if (out.length + line.length > 9000) break
      out = line + out
    }
    return out
  } catch { return '' }
}

// ---------------- running side threads ----------------
async function startFork(mainSid, profile, question) {
  const id = `f${Date.now().toString(36)}`
  const working = lastAsk.get(mainSid)
  const note = `[Side thread — the main thread of this chat is still working${working ? ` on: "${working.slice(0, 200)}"` : ''}. Answer only the message below; do not redo or continue the main task; ask before any external action.]`
  forksAtom.set([{ id, mainSid, profile, question, status: 'starting', tool: null, text: '', answer: '', started: Date.now() }, ...forksAtom.get()].slice(0, 30))
  try {
    let forkSid, forkStored, hidden = false, viaShadow = false, text
    const sh = shadows.get(mainSid)
    if (sh && !staleShadow.has(mainSid)) {
      shadows.delete(mainSid); forkSid = sh.forkSid; forkStored = sh.stored; hidden = true; viaShadow = true
      text = `${note}\n\n${question}`
    } else {
      const created = await host.request('session.create', { profile, title: '∥ side thread' })
      forkSid = created?.session_id
      forkStored = created?.stored_session_id || forkSid
      hidden = await hideSession(forkStored, profile)
      const pack = await contextPack(mainSid)
      text = `${note}\n\n${pack ? `[Recent conversation, for context]\n${pack}\n[End of context]\n\n` : ''}${question}`
    }
    patchFork(id, () => ({ forkSid, forkStored, hidden, viaShadow, status: 'running' }))
    await host.request('prompt.submit', { session_id: forkSid, text })
  } catch (e) {
    patchFork(id, () => ({ status: 'error', error: errReason(e), ended: Date.now() }))
  }
}

async function finishFork(f) {
  let answer = f.text
  try {
    const h = await host.request('session.history', { session_id: f.forkSid })
    const last = (h?.messages || []).filter(m => m.role === 'assistant' && (m.text || '').trim()).slice(-1)[0]
    if (last) answer = last.text
  } catch { /* keep streamed text */ }
  patchFork(f.id, () => ({ status: f.status === 'stopping' ? 'stopped' : 'done', answer, ended: Date.now(), tool: null }))
  if (!f.hidden) hideSession(f.forkStored || f.forkSid, f.profile).then(ok => ok && patchFork(f.id, () => ({ hidden: true })))
  if (summaryAtom.get() && answer) sendSummary(f, answer)
}

// A steer reaches the model inside a tool result. One that arrives while the main chat writes its final
// text is held and becomes an extra turn, so the summary goes only while the main chat is in a tool call;
// if the main chat finishes first, the answer stays in the side-thread card.
async function sendSummary(f, answer) {
  const until = Date.now() + 180000
  while (Date.now() < until && isBusy(f.mainSid) && !mainInTool.get(f.mainSid)) await sleep(500)
  if (!isBusy(f.mainSid) || !mainInTool.get(f.mainSid)) { patchFork(f.id, () => ({ merged: false, keptHere: true })); return }
  try {
    await host.request('session.steer', { session_id: f.mainSid, text: `[Side thread answered the user's question "${f.question.slice(0, 160)}": ${answer.replace(/\s+/g, ' ').slice(0, 500)}] Keep this in mind; no reply needed about it.` })
    patchFork(f.id, () => ({ merged: true }))
  } catch { patchFork(f.id, () => ({ keptHere: true })) }
}

async function stopAll(mainSid) {
  const tasks = [host.request('session.interrupt', { session_id: mainSid }).catch(() => null)]
  for (const f of forksAtom.get()) {
    if (f.mainSid === mainSid && f.forkSid && ['running', 'starting'].includes(f.status)) {
      patchFork(f.id, () => ({ status: 'stopping' }))
      tasks.push(host.request('session.interrupt', { session_id: f.forkSid }).catch(() => null))
    }
  }
  await Promise.all(tasks)
  host.notify?.({ kind: 'info', message: 'Stopped the main turn and its side threads.' })
}
const stopFork = f => { patchFork(f.id, () => ({ status: 'stopping' })); host.request('session.interrupt', { session_id: f.forkSid }).catch(() => null) }

function onGatewayEvent(e) {
  const sid = e?.session_id || e?.payload?.session_id
  if (!sid) return
  const p = e.payload || {}
  const f = forksAtom.get().find(x => x.forkSid === sid && ['running', 'starting', 'stopping'].includes(x.status))
  if (f) {
    if (e.type === 'tool.start' || e.type === 'tool.generating') patchFork(f.id, () => ({ tool: p.name || p.tool_name || p.tool || 'tool' }))
    else if (e.type === 'tool.complete') patchFork(f.id, () => ({ tool: null }))
    else if (e.type === 'message.delta') { const d = typeof p.text === 'string' ? p.text : typeof p.delta === 'string' ? p.delta : typeof p.content === 'string' ? p.content : ''; if (d) patchFork(f.id, x => ({ text: (x.text + d).slice(-4000) })) }
    else if (e.type === 'message.complete') finishFork(forksAtom.get().find(x => x.id === f.id))
    else if (e.type === 'error') patchFork(f.id, () => ({ status: 'error', error: p.message || 'error', ended: Date.now() }))
    return
  }
  if (e.type === 'tool.start' || e.type === 'tool.generating') mainInTool.set(sid, true)
  else if (e.type === 'tool.complete' || e.type === 'message.delta') mainInTool.set(sid, false)
  if (e.type === 'message.complete') { mainInTool.delete(sid); staleShadow.add(sid) }
}

// A chat keeps the busy mode it was created with. Chats from before the switch was turned on are moved to
// "queue" here; the composer reads the mode when a chat opens, so such a chat works after one reopen.
const modeChecked = new Map()      // sid -> 'ok' | 'fixed' | 'checking' | retry-after timestamp
let reopenLeft = null
// The reopen notice clears once the user has left that chat and come back to it.
function noteFocus() {
  try { const cur = host.state.focusedSessionId.get(), r = reopenAtom.get(); if (r && cur !== r) reopenLeft = r; else if (r && cur === r && reopenLeft === r) { reopenAtom.set(null); reopenLeft = null } } catch { /* noop */ }
}
const reopenAtom = atom(null)      // sid that needs one reopen
async function ensureQueueMode(sid, profile) {
  const seen = modeChecked.get(sid)
  if (typeof seen === 'string' || (typeof seen === 'number' && Date.now() < seen)) return
  modeChecked.set(sid, 'checking')
  try {
    const r = await host.request('config.get', { key: 'busy', session_id: sid, profile })
    if (r?.value === 'queue') { modeChecked.set(sid, 'ok'); return }
    await host.request('config.set', { key: 'busy', value: 'queue', session_id: sid, profile })
    modeChecked.set(sid, 'fixed'); reopenAtom.set(sid)
  } catch { modeChecked.set(sid, Date.now() + 60000) }
}

// keep a fresh shadow fork for the chat you have open
async function tick() {
  noteFocus()
  let sid, profile
  try { sid = host.state.focusedSessionId.get(); profile = focusedProfile() } catch { return }
  if (!profile) return
  if (sid && !modeChecked.has(sid) && (await profileOn(profile))) await ensureQueueMode(sid, profile)
  if (!sid || isBusy(sid) || preparing.has(sid)) return
  if (shadows.has(sid) && !staleShadow.has(sid)) return
  if (!(await profileOn(profile))) return
  prepareShadow(sid, profile)
}

// ---------------- composer middleware ----------------
async function middleware(draft) {
  let sid, profile
  try { sid = host.state.focusedSessionId.get(); profile = focusedProfile() } catch { return draft }
  if (!profile) return draft
  const text = String(draft?.text || '').trim()
  if (!sid || !text) return draft
  const busy = isBusy(sid)
  if (!busy) { if (!text.startsWith('/')) lastAsk.set(sid, text); return draft }
  if (!(await profileOn(profile))) return draft
  if (STOP_WORDS.test(text)) { await stopAll(sid); setTimeout(() => host.composer?.setDraft?.(sid, ''), 50); return null }
  if (text.startsWith('/')) return draft // slash commands keep Hermes' own behaviour (/stop, /btw, /queue …)
  if (draft.attachments?.length) return draft
  const running = forksAtom.get().filter(f => f.mainSid === sid && ['running', 'starting'].includes(f.status)).length
  if (running >= capAtom.get()) { host.notify?.({ kind: 'info', message: `${running} side threads are already running for this chat; this message goes to the normal queue.` }); return draft }
  startFork(sid, profile, text)
  setTimeout(() => host.composer?.setDraft?.(sid, ''), 50)
  return null
}

// ---------------- UI ----------------
const C = { ok: 'var(--ui-green, #3fb950)', bad: 'var(--dt-destructive, #f85149)', warn: 'var(--ui-yellow, #d29922)', dim: 'var(--ui-text-tertiary)', faint: 'var(--ui-text-quaternary)', line: 'var(--ui-stroke-secondary)', text: 'var(--ui-text-secondary)', accent: 'var(--ui-accent)' }
const secs = (a, b) => `${Math.max(0, Math.round(((b || Date.now()) - a) / 1000))}s`
const statusColor = s => (s === 'done' ? C.ok : s === 'error' ? C.bad : s === 'stopped' || s === 'stopping' ? C.warn : C.accent)
function Toggle({ value, onChange, disabled }) {
  return typeof Switch === 'function' ? jsx(Switch, { checked: !!value, disabled, onCheckedChange: onChange }) : jsx('input', { type: 'checkbox', checked: !!value, disabled, onChange: e => onChange(e.target.checked) })
}
const linkBtn = (label, onClick, extra) => jsx('button', { type: 'button', onClick, style: { fontSize: 11, color: C.accent, background: 'none', border: 'none', cursor: 'pointer', padding: 0, ...extra }, children: label })

// **bold** and `code` from the model's markdown; everything else stays plain text (never HTML).
const richText = text => String(text).split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((part, i) =>
  part.startsWith('**') && part.endsWith('**') && part.length > 4 ? jsx('strong', { children: part.slice(2, -2) }, i)
    : part.startsWith('`') && part.endsWith('`') && part.length > 2 ? jsx('code', { children: part.slice(1, -1) }, i)
      : part)

function ForkCard({ f }) {
  const [, setT] = useState(0)
  useEffect(() => { if (!['running', 'starting', 'stopping'].includes(f.status)) return; const t = setInterval(() => setT(x => x + 1), 1000); return () => clearInterval(t) }, [f.status])
  const live = ['running', 'starting', 'stopping'].includes(f.status)
  const body = f.answer || f.text || (f.error ? `Error: ${f.error}` : '')
  return jsxs('div', { 'data-pc-fork': f.status, style: { border: `1px solid ${C.line}`, borderRadius: 8, padding: 10, display: 'flex', flexDirection: 'column', gap: 6 }, children: [
    jsxs('div', { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }, children: [
      jsx('span', { style: { width: 8, height: 8, borderRadius: 8, background: statusColor(f.status), flex: '0 0 auto' } }),
      jsx('strong', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: f.question, children: f.question }),
      jsx('span', { style: { marginLeft: 'auto', color: C.dim, whiteSpace: 'nowrap' }, children: live ? `${f.tool ? `using ${f.tool} · ` : ''}${f.status} · ${secs(f.started)}` : `${f.status} · ${secs(f.started, f.ended)}${f.merged ? ' · sent to main chat' : f.keptHere ? ' · main chat had finished, kept here' : ''}` }),
      live ? linkBtn('Stop', () => stopFork(f), { color: C.bad }) : linkBtn('Dismiss', () => forksAtom.set(forksAtom.get().filter(x => x.id !== f.id)))] }),
    body ? jsx('div', { style: { fontSize: 12, color: C.text, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 160, overflowY: 'auto' }, children: richText(body) }) : jsx('div', { style: { fontSize: 12, color: C.dim }, children: 'Working…' }),
    jsx('div', { style: { fontSize: 10, color: C.faint }, children: f.viaShadow ? 'side thread with the full chat history' : 'side thread with a text copy of the recent conversation' })] })
}

// The chat's bot, resolved the same way everywhere in the UI.
function useFocusedBot() {
  const sid = useValue(host.state.focusedSessionId)
  const ownerValue = useValue(OWNER || host.state.focusedSessionProfile), stored = useValue(STORED || ownersAtom), owners = useValue(ownersAtom)
  const profile = resolveProfile(ownerValue, STORED ? stored : null, owners, false)
  useEffect(() => { if (!profile && STORED && stored) lookupOwner(stored) }, [profile, stored])
  useEffect(() => { if (profile) profileOn(profile) }, [profile])
  const on = !!useValue(enabledAtom)[profile]?.on
  return { sid, profile, on }
}

const settingsOpenAtom = atom(false)

// Composer bar button: shows on/off for this bot and opens the settings strip. Takes no chat space.
function ParallelButton() {
  const { profile, on } = useFocusedBot()
  const open = useValue(settingsOpenAtom)
  if (!profile) return null
  return jsxs('button', { type: 'button', 'data-pc-button': on ? 'on' : 'off', title: `Parallel Chat is ${on ? 'on' : 'off'} for ${profile}. Click for settings.`, onClick: () => settingsOpenAtom.set(!open),
    style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, padding: '2px 6px', borderRadius: 6, cursor: 'pointer', border: `1px solid ${open ? C.accent : 'transparent'}`, background: 'transparent', color: on ? C.accent : C.dim },
    children: ['∥', on ? 'Parallel' : 'Parallel off'] })
}

// Strip above the input. Renders nothing unless settings are open, a notice is due, or this chat has side threads.
function TopStrip() {
  const { sid, profile, on } = useFocusedBot()
  const open = useValue(settingsOpenAtom)
  const forks = useValue(forksAtom).filter(f => f.mainSid === sid)
  const cap = useValue(capAtom), summary = useValue(summaryAtom), reopen = useValue(reopenAtom)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState(null)
  const flip = async v => { if (!profile) return; setBusy(true); setMsg(null); try { await setProfileOn(profile, v); modeChecked.clear(); reopenAtom.set(null); setMsg(v ? 'On. Messages you send while this bot is busy now run in side threads. Type "stop" to stop everything.' : 'Off. Settings restored.') } catch (e) { setMsg(`Could not change: ${e.message || e}`) } finally { setBusy(false) } }
  const notice = on && reopen && reopen === sid
  if (!open && !notice && !forks.length) return null
  const running = forks.some(f => ['running', 'starting'].includes(f.status))
  return jsxs('div', { 'data-pc-panel': 'true', style: { display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12, padding: '6px 2px', maxHeight: 260, overflowY: 'auto' }, children: [
    open ? jsxs('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }, children: [
      jsx('strong', { children: 'Parallel Chat' }),
      jsxs('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, color: C.text }, children: [jsx(Toggle, { value: on, disabled: busy || !profile, onChange: flip }), profile ? `for ${profile}` : 'finding this chat\'s bot…'] }),
      jsxs('label', { title: 'While the main chat is still working, send a short summary of each side answer into it', style: { display: 'inline-flex', alignItems: 'center', gap: 6, color: C.dim }, children: [jsx(Toggle, { value: summary, onChange: v => { summaryAtom.set(!!v); writeStored(SUMMARY_KEY, !!v) } }), 'summary to main chat'] }),
      jsxs('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 4, color: C.dim }, children: ['max', jsx('input', { type: 'number', min: 1, max: 6, value: cap, onChange: e => { const v = Math.max(1, Math.min(6, Number(e.target.value) || 3)); capAtom.set(v); writeStored(CAP_KEY, v) }, style: { width: 40, fontSize: 11, background: 'transparent', color: 'inherit', border: `1px solid ${C.line}`, borderRadius: 4 } }), 'at once'] }),
      linkBtn('Close', () => settingsOpenAtom.set(false), { marginLeft: 'auto', color: C.dim })] }) : null,
    open && msg ? jsx('div', { style: { color: C.dim }, children: msg }) : null,
    notice ? jsx('div', { style: { color: C.warn }, children: 'This chat was started before Parallel Chat was on. Open another chat and come back once to apply it here.' }) : null,
    forks.length ? jsxs('div', { style: { display: 'flex', alignItems: 'center', gap: 8, color: C.dim, fontSize: 11 }, children: [`Side threads (${forks.length})`,
      running ? linkBtn('Stop all', () => stopAll(sid), { color: C.bad }) : null,
      linkBtn('Clear', () => forksAtom.set(forksAtom.get().filter(f => f.mainSid !== sid || ['running', 'starting', 'stopping'].includes(f.status))), { color: C.dim })] }) : null,
    ...forks.map(f => jsx(ForkCard, { f }, f.id))] })
}

function Chip() {
  const forks = useValue(forksAtom)
  const n = forks.filter(f => ['running', 'starting'].includes(f.status)).length
  if (!n) return null
  return jsxs('span', { title: 'Parallel Chat side threads running', style: { display: 'inline-flex', alignItems: 'center', gap: 4, padding: '0 6px', fontSize: '0.6875rem', color: C.accent }, children: ['∥', ` ${n} running`] })
}

export default {
  id: ID,
  name: 'Parallel Chat',
  register(ctx) {
    CTX = ctx
    capAtom.set(Number(readStored(CAP_KEY, 3)) || 3)
    summaryAtom.set(readStored(SUMMARY_KEY, true) !== false)
    // Small public bridge for other plugins (Capability Monitor shows the switch and side threads with it).
    globalThis.hermesParallelChat = Object.freeze({
      version: VERSION,
      state: async profile => { await profileOn(profile); return enabledAtom.get()[profile] || { on: false } },
      setOn: async (profile, on) => { const r = await setProfileOn(profile, !!on); modeChecked.clear(); reopenAtom.set(null); return r },
      forks: profile => forksAtom.get().filter(f => !profile || f.profile === profile)
        .map(({ id, mainSid, question, status, started, ended, merged, keptHere }) => ({ id, mainSid, question, status, started, ended, merged: !!merged, keptHere: !!keptHere }))
    })
    ctx.onEvent('*', onGatewayEvent)
    try { const un = host.state.focusedSessionId.listen?.(() => noteFocus()); if (typeof un === 'function' && ctx.onDispose) ctx.onDispose(un) } catch { /* tick() covers it */ }
    ctx.setInterval(() => { tick() }, 4000)
    ctx.registerMany([
      { id: 'middleware', area: COMPOSER_AREAS.middleware, data: { handler: middleware } },
      { id: 'strip', area: COMPOSER_AREAS.top, order: 40, title: 'Parallel Chat', render: () => jsx(TopStrip, {}) },
      { id: 'button', area: COMPOSER_AREAS.actions, order: 40, title: 'Parallel Chat', render: () => jsx(ParallelButton, {}) },
      { id: 'chip', area: STATUSBAR_AREAS.right, order: 65, title: 'Parallel Chat', render: () => jsx(Chip, {}) }
    ])
  }
}
