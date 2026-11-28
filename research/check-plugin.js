// TEMPORARY step-1 check plugin for Parallel Chat. Exposes a test door on window for headless checks. Deleted after the checks.
import { host, COMPOSER_AREAS } from '@hermes/plugin-sdk'

const S = { log: [], events: [], watch: new Set(), mw: [], cancelPrefix: 'PCTEST' }
const t0 = Date.now()
const log = (...a) => S.log.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ')}`.slice(0, 600))
const call = async (method, params) => {
  try { const r = await host.request(method, params); log('OK', method, Object.keys(r || {}).slice(0, 12)); return { ok: true, r } }
  catch (e) { const err = { message: e?.message, code: e?.code, data: e?.data }; log('ERR', method, err); return { ok: false, err } }
}

export default {
  id: 'pc-spike',
  name: 'Parallel Chat check (temporary)',
  register(ctx) {
    ctx.register({ id: 'mw', area: COMPOSER_AREAS.middleware, data: { handler: draft => {
      const sid = host.state.focusedSessionId?.get?.()
      const busy = !!(host.state.busyBySession?.get?.() || {})[sid]
      S.mw.push({ text: draft?.text, keys: Object.keys(draft || {}), sid, busy, profile: host.state.focusedSessionProfile?.get?.() })
      if (String(draft?.text || '').startsWith(S.cancelPrefix)) { log('middleware cancelled', draft.text); return null }
      return draft
    } } })
    ctx.onEvent('*', e => {
      const sid = e?.session_id || e?.payload?.session_id || e?.params?.session_id
      if (sid && S.watch.has(sid)) S.events.push({ at: Date.now() - t0, type: e.type, sid, keys: Object.keys(e?.payload || e || {}).slice(0, 8), text: String(e?.payload?.text ?? e?.payload?.delta ?? e?.payload?.name ?? '').slice(0, 80) })
    })
    globalThis.__pcSpike = {
      S, call,
      focused: () => ({ sid: host.state.focusedSessionId?.get?.(), profile: host.state.focusedSessionProfile?.get?.(), busy: host.state.busyBySession?.get?.() }),
      watch: sid => S.watch.add(sid),
      setDraft: (sid, text) => host.composer?.setDraft?.(sid, text),
      getDraft: sid => host.composer?.getDraft?.(sid),
      hostKeys: () => ({ host: Object.keys(host || {}), state: Object.keys(host.state || {}), composer: Object.keys(host.composer || {}) })
    }
    log('registered')
  }
}
