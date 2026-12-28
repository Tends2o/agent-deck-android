// Runs inside Claude Code. Talks only to Agent Deck's Unix socket; without it, every hook passes through.
let sock = '', deck = '', running = false

const call = ($, path, body, timeoutMs = 10000) => $.http.fetch('http://deck' + path, {
  method: 'POST', socketPath: sock, timeoutMs,
  headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
})
async function post($, type, data) {
  if (!sock) return
  try { await call($, '/ev', { deck, sid: await $.session.id(), type, data }) } catch {}
}
// Claude Code insists on `$.noun.verb(...)` spelled out, so this is a switch and not a table.
async function run($, m) {
  switch (m.op) {
    case 'info': return $.session.info()
    case 'usage': return $.session.usage({ breakdown: 'summary' })
    case 'commands': return $.command.list()
    case 'agents': return $.agent.list()
    case 'read': return $.prompt.read()
    case 'fill': return $.prompt.fill({ text: String(m.text), mode: 'replace' })
    case 'command': return $.command.run({ command: String(m.command), args: String(m.args || '') })
    case 'compact': return $.session.compact(m.instructions ? { instructions: String(m.instructions) } : {})
    case 'abort': return $.turn.abort({ turnId: String(m.turnId) })
    default: throw new Error('unknown op')
  }
}
async function answer($, m) {
  try { await post($, 'reply', { id: m.id, ok: true, value: (await run($, m)) ?? null }) }
  catch (e) { await post($, 'reply', { id: m.id, ok: false, error: String(e?.message ?? e) }) }
}
async function link($) {
  for (let wait = 1000; ; wait = Math.min(wait * 2, 15000)) {
    try {
      const feed = $.http.stream('http://deck/link?deck=' + encodeURIComponent(deck), { socketPath: sock, timeoutMs: 600000 })
      let buf = ''
      for await (const { text } of feed) {
        wait = 1000
        buf += text ?? ''
        for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
          const line = buf.slice(0, i).trim()
          if (line) answer($, JSON.parse(line))
        }
      }
    } catch {}
    await $.clock.sleep(wait)
  }
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    sock = (await $.env.get('DECK_LINK_SOCK')) || ''
    deck = (await $.env.get('DECK_LINK_ID')) || ''
    if (sock && deck && !running) { running = true; await post($, 'hello', { info: await $.session.info() }); link($) }
    return next(e)
  })
  // The terminal shows its own dialog at the same time; whoever answers first wins.
  on('classic.PermissionRequest', async ($, e, next) => {
    while (sock) {
      try {
        const r = JSON.parse((await call($, '/ask', { deck, sid: await $.session.id(), ask: e }, 600000)).text)
        if (r?.again) continue
        if (r?.decision) return { decision: r.decision }
      } catch {}
      break
    }
    return next(e)
  }).catch(($, e, next) => next(e))
  on('session.state', ($, e, next) => { post($, 'state', e); return next(e) })
  on('turn.start', ($, e, next) => { post($, 'turn.start', { turnId: e.turnId, agentId: e.agentId, text: String(e.text ?? '').slice(0, 300) }); return next(e) })
  on('turn.complete', ($, e, next) => { post($, 'turn.complete', { turnId: e.turnId, agentId: e.agentId, isAborted: e.isAborted, durationMs: e.durationMs }); return next(e) })
  on('session.load', async ($, e, next) => { const r = await next(e); post($, 'load', { id: r?.id }); return r })
    .catch(($, e, next) => next(e))
  on('session.end', async ($, e, next) => { await post($, 'end', { reason: e.reason }); return next(e) })
}
