/** Parallel Chat: Grok-style chat for busy bots. Keep sending messages; every task runs in the background
 * and each result comes back into this same chat when it is ready, images and files included.
 *
 * How: the plugin's backend half (__init__.py) makes the bot hand anything that needs tools to Hermes'
 * own background workers (delegate_task), attaches the chat transcript to each worker, and keeps the main
 * chat from running heavy tools itself. Hermes posts each finished worker back into the chat
 * (delegation.independent_completions). This desktop half is the switch, the "stop" word, and a small
 * "N working" indicator. Desktop plugin SDK only.
 */
import { atom, host, useValue, Switch, STATUSBAR_AREAS, COMPOSER_AREAS } from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'
import { useEffect, useState } from 'react'

const ID = 'parallel-chat'
const VERSION = '0.3.0'
let CTX = null

const enabledAtom = atom({})      // profile -> { on, strict, at, settings }
const STOP_WORDS = /^(stop|stop all|stop everything|halt|cancel all)[.!]*$/i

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
    enabledAtom.set({ ...enabledAtom.get(), [profile]: { on: !!s.on, strict: s.strict !== false, at: Date.now(), settings: s.settings } })
    // On under an older plugin version: apply this version's settings to the bot, so new chats start right.
    if (s.on && s.settings && s.settings['display.busy_input_mode'] !== BUSY_MODE) {
      try { await setProfileOn(profile, true) } catch { /* the next check retries */ }
    }
    return !!s.on
  } catch { return cur?.on || false }
}
async function setProfileOn(profile, on) {
  const s = await api(`/mode?profile=${encodeURIComponent(profile)}&p=${encodeURIComponent(profile)}`, { method: 'POST', body: { on } })
  enabledAtom.set({ ...enabledAtom.get(), [profile]: { on: !!s.on, strict: s.strict !== false, at: Date.now(), settings: s.settings } })
  return s
}
async function setStrict(profile, strict) {
  const s = await api(`/strict?profile=${encodeURIComponent(profile)}&p=${encodeURIComponent(profile)}`, { method: 'POST', body: { strict } })
  enabledAtom.set({ ...enabledAtom.get(), [profile]: { on: !!s.on, strict: s.strict !== false, at: Date.now(), settings: s.settings } })
  return s
}

// ---------------- background workers (for the "N working" indicator) ----------------
// Hermes streams subagent.* events for delegate_task children; the owning chat's id is on the event.
const workersAtom = atom({})       // subagent id -> { sid, goal, at }
const SUB_END = /(complete|completed|done|finished|failed|error|interrupted|stopped|cancelled)$/
function onGatewayEvent(e) {
  const type = String(e?.type || '')
  if (!type.startsWith('subagent.')) return
  const p = e.payload || {}
  const id = p.subagent_id || p.id || p.task_id
  if (!id) return
  const cur = workersAtom.get()
  if (SUB_END.test(type) || p.status === 'completed' || p.status === 'failed' || p.status === 'interrupted') {
    if (cur[id]) { const next = { ...cur }; delete next[id]; workersAtom.set(next) }
    return
  }
  const sid = p.parent_session_id || e.session_id || p.session_id
  workersAtom.set({ ...cur, [id]: { sid: cur[id]?.sid || sid, goal: p.goal || cur[id]?.goal || '', at: Date.now() } })
}
// Drop entries that went quiet (a missed end event must not leave the indicator stuck).
function pruneWorkers() {
  const cur = workersAtom.get(), now = Date.now(), next = {}
  let changed = false
  for (const [k, v] of Object.entries(cur)) { if (now - v.at < 30 * 60 * 1000) next[k] = v; else changed = true }
  if (changed) workersAtom.set(next)
}

// "stop": ends the running turn and every background worker of this chat. session.interrupt alone does not
// reach workers once the main turn has ended, so each one is interrupted by id (subagent.list/interrupt, the
// calls behind Hermes' own subagent bar). Returns false when the workers could not be listed.
async function stopAll(sid) {
  await host.request('session.interrupt', { session_id: sid }).catch(() => null)
  let ok = true, n = 0
  try {
    const r = await host.request('subagent.list', { session_id: sid })
    const ids = (r?.subagents || []).map(a => a.subagent_id).filter(Boolean)
    const res = await Promise.all(ids.map(id => host.request('subagent.interrupt', { session_id: sid, subagent_id: id }).catch(() => null)))
    n = res.filter(x => x?.found).length
    if (n < ids.length) ok = false
  } catch { ok = false }
  workersAtom.set(Object.fromEntries(Object.entries(workersAtom.get()).filter(([, v]) => v.sid !== sid)))
  host.notify?.({ kind: 'info', message: n ? `Stopped this chat and ${n} background task${n === 1 ? '' : 's'}.` : 'Stopped this chat.' })
  return ok
}

// A chat keeps the busy mode it was created with. Chats from before the switch was turned on are moved to
// "steer" here (a message sent while the bot is busy reaches it at once inside the running turn, and never
// hard-interrupts it, which would also stop the background workers); the composer reads the mode when a
// chat opens, so such a chat picks it up after one reopen.
const BUSY_MODE = 'steer'
const modeChecked = new Map()      // sid -> 'ok' | 'fixed' | 'checking' | retry-after timestamp
let reopenLeft = null
// The reopen notice clears once the user has left that chat and come back to it.
function noteFocus() {
  try { const cur = host.state.focusedSessionId.get(), r = reopenAtom.get(); if (r && cur !== r) reopenLeft = r; else if (r && cur === r && reopenLeft === r) { reopenAtom.set(null); reopenLeft = null } } catch { /* noop */ }
}
const reopenAtom = atom(null)      // sid that needs one reopen
async function ensureBusyMode(sid, profile) {
  const seen = modeChecked.get(sid)
  if (typeof seen === 'string' || (typeof seen === 'number' && Date.now() < seen)) return
  modeChecked.set(sid, 'checking')
  try {
    const r = await host.request('config.get', { key: 'busy', session_id: sid, profile })
    if (r?.value === BUSY_MODE) { modeChecked.set(sid, 'ok'); return }
    await host.request('config.set', { key: 'busy', value: BUSY_MODE, session_id: sid, profile })
    modeChecked.set(sid, 'fixed'); reopenAtom.set(sid)
  } catch { modeChecked.set(sid, Date.now() + 60000) }
}

async function tick() {
  noteFocus(); pruneWorkers()
  let sid, profile
  try { sid = host.state.focusedSessionId.get(); profile = focusedProfile() } catch { return }
  if (!profile || !sid || modeChecked.has(sid)) return
  if (await profileOn(profile)) await ensureBusyMode(sid, profile)
}

// ---------------- composer middleware: only the stop word ----------------
async function middleware(draft) {
  let sid, profile
  try { sid = host.state.focusedSessionId.get(); profile = focusedProfile() } catch { return draft }
  const text = String(draft?.text || '').trim()
  if (!sid || !profile || !STOP_WORDS.test(text)) return draft
  if (!(await profileOn(profile))) return draft
  // If a worker could not be stopped here, the word still reaches the bot, which stops it with delegate_task.
  if (!(await stopAll(sid))) return draft
  setTimeout(() => host.composer?.setDraft?.(sid, ''), 50)
  return null
}

// ---------------- UI ----------------
const C = { ok: 'var(--ui-green, #3fb950)', bad: 'var(--dt-destructive, #f85149)', warn: 'var(--ui-yellow, #d29922)', dim: 'var(--ui-text-tertiary)', faint: 'var(--ui-text-quaternary)', line: 'var(--ui-stroke-secondary)', text: 'var(--ui-text-secondary)', accent: 'var(--ui-accent)' }
function Toggle({ value, onChange, disabled }) {
  return typeof Switch === 'function' ? jsx(Switch, { checked: !!value, disabled, onCheckedChange: onChange }) : jsx('input', { type: 'checkbox', checked: !!value, disabled, onChange: e => onChange(e.target.checked) })
}
const linkBtn = (label, onClick, extra) => jsx('button', { type: 'button', onClick, style: { fontSize: 11, color: C.accent, background: 'none', border: 'none', cursor: 'pointer', padding: 0, ...extra }, children: label })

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

// Strip above the input. Renders nothing unless the settings are open or a notice is due.
function TopStrip() {
  const { sid, profile, on } = useFocusedBot()
  const strict = useValue(enabledAtom)[profile]?.strict !== false
  const open = useValue(settingsOpenAtom), reopen = useValue(reopenAtom)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState(null)
  const flip = async v => { if (!profile) return; setBusy(true); setMsg(null); try { await setProfileOn(profile, v); modeChecked.clear(); reopenAtom.set(null); setMsg(v ? 'On. Keep sending messages: each task runs in the background and its result appears here when ready. Start a new chat for the bot to pick up the new rules. Type "stop" to stop everything.' : 'Off. Settings restored.') } catch (e) { setMsg(`Could not change: ${e.message || e}`) } finally { setBusy(false) } }
  const flipStrict = async v => { if (!profile) return; setBusy(true); try { await setStrict(profile, v) } catch (e) { setMsg(`Could not change: ${e.message || e}`) } finally { setBusy(false) } }
  const notice = on && reopen && reopen === sid
  if (!open && !notice) return null
  return jsxs('div', { 'data-pc-panel': 'true', style: { display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12, padding: '6px 2px' }, children: [
    open ? jsxs('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }, children: [
      jsx('strong', { children: 'Parallel Chat' }),
      jsxs('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, color: C.text }, children: [jsx(Toggle, { value: on, disabled: busy || !profile, onChange: flip }), profile ? `for ${profile}` : 'finding this chat\'s bot…'] }),
      on ? jsxs('label', { title: 'The main chat never runs heavy tools itself; it always hands them to a background worker, so it is free for your next message right away', style: { display: 'inline-flex', alignItems: 'center', gap: 6, color: C.dim }, children: [jsx(Toggle, { value: strict, disabled: busy, onChange: flipStrict }), 'always hand off'] }) : null,
      linkBtn('Close', () => settingsOpenAtom.set(false), { marginLeft: 'auto', color: C.dim })] }) : null,
    open && msg ? jsx('div', { style: { color: C.dim }, children: msg }) : null,
    notice ? jsx('div', { style: { color: C.warn }, children: 'This chat was started before Parallel Chat was on. Start a new chat (or open another chat and come back) to apply it here.' }) : null] })
}

// Status bar: background workers of the open chat.
function Chip() {
  const sid = useValue(host.state.focusedSessionId)
  const n = Object.values(useValue(workersAtom)).filter(w => !sid || !w.sid || w.sid === sid).length
  if (!n) return null
  return jsxs('span', { title: 'Parallel Chat: tasks running in the background for this chat. Type "stop" to stop them.', style: { display: 'inline-flex', alignItems: 'center', gap: 4, padding: '0 6px', fontSize: '0.6875rem', color: C.accent }, children: ['∥', ` ${n} working`] })
}

export default {
  id: ID,
  name: 'Parallel Chat',
  register(ctx) {
    CTX = ctx
    // Small public bridge for other plugins (Capability Monitor shows the switch with it).
    globalThis.hermesParallelChat = Object.freeze({
      version: VERSION,
      state: async profile => { await profileOn(profile); return enabledAtom.get()[profile] || { on: false } },
      setOn: async (profile, on) => { const r = await setProfileOn(profile, !!on); modeChecked.clear(); reopenAtom.set(null); return r },
      // v0.1 listed side threads here; v0.2 has none (results land in the chat itself).
      forks: () => [],
      workers: () => Object.entries(workersAtom.get()).map(([id, w]) => ({ id, ...w }))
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
