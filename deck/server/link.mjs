// Deck Link: die Leitung zu laufenden Claude-Sitzungen.
//
// Ein kleines Plugin in Claude Code (claude-plugin/) meldet über einen Unix-Socket, was wirklich los ist:
// Zustand, neue Unterhaltung, offene Fragen, Verbrauch. Der Server muss dann nicht mehr aus dem Bildschirm raten
// und beantwortet Fragen direkt, statt Tasten zu simulieren. Fehlt die Leitung, bleibt alles wie ohne sie –
// Claudes eigener Dialog steht ohnehin im Terminal. Genehmigt wird nie von selbst.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const ROTATE_MS = 9 * 60 * 1000; // Das Plugin wartet höchstens zehn Minuten auf eine Antwort
const BEAT_MS = 25000;
const GAP_MS = 6000; // so lange gilt der letzte Stand, wenn die Leitung kurz fehlt
const LONG_TEXT = 20 * 1024;

export function linkSocketPath(stateDir) {
  const p = path.join(stateDir, 'link.sock');
  // Unix-Pfade dürfen höchstens 107 Bytes lang sein.
  if (Buffer.byteLength(p) <= 100) return p;
  const short = crypto.createHash('sha1').update(stateDir).digest('hex').slice(0, 10);
  return path.join(process.env.TMPDIR || os.tmpdir(), `deck-${short}.sock`);
}

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', d => {
      size += d.length;
      if (size > max) {
        reject(Object.assign(new Error('zu groß'), { status: 413 }));
        req.destroy();
        return;
      }
      parts.push(d);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}'));
      } catch {
        reject(Object.assign(new Error('kein JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

export const askIdOf = ask =>
  crypto
    .createHash('sha1')
    .update(`${ask?.prompt_id || ''}\n${ask?.tool_name || ''}\n${JSON.stringify(ask?.tool_input ?? null)}`)
    .digest('hex')
    .slice(0, 16);

export function createLink({ socketPath, known = () => true, onEvent, onAsk, onAskGone, log } = {}) {
  const links = new Map();
  let nextRpc = 1;
  let closed = false;

  const entry = id => {
    let l = links.get(id);
    if (!l) links.set(id, (l = { id, res: null, lostAt: 0, asks: [], replies: new Map(), beat: null, rotate: null }));
    return l;
  };

  function drop(l, res) {
    if (l.res !== res) return;
    l.res = null;
    l.lostAt = Date.now();
    clearInterval(l.beat);
    clearTimeout(l.rotate);
    for (const [, r] of l.replies) r.fail(new Error('Leitung unterbrochen'));
    l.replies.clear();
  }

  function openLink(req, res, id) {
    const l = entry(id);
    const old = l.res;
    if (old) {
      drop(l, old);
      old.end();
    }
    res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
    res.write('\n');
    l.res = res;
    l.lostAt = 0;
    l.beat = setInterval(() => res.write('\n'), BEAT_MS);
    l.rotate = setTimeout(() => {
      drop(l, res);
      res.end();
    }, ROTATE_MS);
    l.beat.unref?.();
    l.rotate.unref?.();
    res.on('close', () => drop(l, res));
    onEvent?.(id, { type: 'linked' });
  }

  function endAsk(l, a, value) {
    clearTimeout(a.timer);
    clearTimeout(a.gap);
    const i = l.asks.indexOf(a);
    if (i >= 0) l.asks.splice(i, 1);
    if (a.res && !a.res.writableEnded) a.res.end(JSON.stringify(value));
    a.res = null;
  }

  function openAsk(res, id, msg) {
    const l = entry(id);
    const askId = askIdOf(msg.ask);
    let a = l.asks.find(x => x.askId === askId && !x.res);
    const again = !!a;
    if (!a) l.asks.push((a = { askId, ask: msg.ask, since: Date.now(), res: null }));
    clearTimeout(a.gap);
    a.res = res;
    res.on('close', () => {
      if (a.res !== res) return;
      a.res = null;
      clearTimeout(a.timer);
      endAsk(l, a, null);
      onAskGone?.(id, askId);
    });
    // Rechtzeitig vor dem Zeitlimit des Plugins neu fragen lassen; dieselbe Frage behält ihre Kennung.
    a.timer = setTimeout(() => {
      const cur = a.res;
      a.res = null;
      cur?.end('{"again":true}');
      a.gap = setTimeout(() => {
        endAsk(l, a, null);
        onAskGone?.(id, askId);
      }, 4000);
      a.gap.unref?.();
    }, ROTATE_MS);
    a.timer.unref?.();
    if (a.decision) {
      endAsk(l, a, { decision: a.decision });
      return;
    }
    if (!again) onAsk?.(id, a);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://deck');
    const end = (code, text = '') => {
      if (!res.headersSent) res.writeHead(code, { 'content-type': 'application/json' });
      res.end(text);
    };
    try {
      if (req.method === 'GET' && url.pathname === '/link') {
        const id = url.searchParams.get('deck') || '';
        if (!known(id)) return end(404);
        return openLink(req, res, id);
      }
      if (req.method !== 'POST') return end(404);
      const msg = await readBody(req, url.pathname === '/ask' ? 1024 * 1024 : 256 * 1024);
      const id = String(msg.deck || '');
      if (!known(id)) return end(404);
      if (url.pathname === '/ask' && msg.ask && typeof msg.ask === 'object') return openAsk(res, id, msg);
      if (url.pathname !== '/ev') return end(404);
      end(204);
      if (msg.type === 'reply') {
        const r = links.get(id)?.replies.get(String(msg.data?.id));
        if (r)
          msg.data.ok ? r.done(msg.data.value ?? null) : r.fail(new Error(String(msg.data.error || 'abgelehnt').slice(0, 300)));
        return;
      }
      onEvent?.(id, { type: String(msg.type || ''), sid: String(msg.sid || ''), data: msg.data ?? {} });
    } catch (err) {
      end(err.status || 500);
    }
  });
  server.requestTimeout = 0;
  server.headersTimeout = 15000;
  server.keepAliveTimeout = 5000;
  server.on('error', err => log?.('Deck Link: ' + err.message));

  return {
    socketPath,
    listen() {
      return new Promise(resolve => {
        try {
          fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
        } catch {}
        try {
          fs.unlinkSync(socketPath);
        } catch {}
        server.once('error', () => resolve(false));
        server.listen(socketPath, () => {
          try {
            fs.chmodSync(socketPath, 0o600);
          } catch {}
          server.unref();
          resolve(true);
        });
      });
    },
    has(id) {
      const l = links.get(id);
      return !!l && (!!l.res || (l.lostAt > 0 && Date.now() - l.lostAt < GAP_MS));
    },
    rpc(id, op, args = {}, ms = 4000) {
      const l = links.get(id);
      if (!l?.res) return Promise.reject(new Error('Keine Verbindung zu Claude.'));
      const rid = String(nextRpc++);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          l.replies.delete(rid);
          reject(new Error('Claude antwortet nicht.'));
        }, ms);
        const settle = fn => v => {
          clearTimeout(timer);
          l.replies.delete(rid);
          fn(v);
        };
        l.replies.set(rid, { done: settle(resolve), fail: settle(reject) });
        l.res.write(JSON.stringify({ ...args, id: rid, op }) + '\n');
      });
    },
    asks: id => links.get(id)?.asks || [],
    answer(id, askId, decision) {
      const l = links.get(id);
      const a = l?.asks.find(x => x.askId === askId);
      if (!a) return false;
      if (!a.res) {
        a.decision = decision;
        return true;
      } // gerade zwischen zwei Anfragen: gilt für die nächste
      endAsk(l, a, { decision });
      return true;
    },
    release(id) {
      const l = links.get(id);
      const n = l?.asks.length || 0;
      for (const a of [...(l?.asks || [])]) endAsk(l, a, null);
      return n > 0;
    },
    forget(id) {
      const l = links.get(id);
      if (!l) return;
      this.release(id);
      const res = l.res;
      if (res) {
        drop(l, res);
        res.end();
      }
      links.delete(id);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const id of [...links.keys()]) this.forget(id);
      server.close();
      server.closeAllConnections?.();
      try {
        fs.unlinkSync(socketPath);
      } catch {}
    }
  };
}

// --- Zustand -----------------------------------------------------------------------------------------

/** Was die Leitung über den Zustand weiß, in der Form, die der Rest des Servers versteht. */
export function trackLinkState(prev, data, now = Date.now()) {
  // Ein Menü, das der Nutzer selbst geöffnet hat (/model, /rewind), ist keine Frage von Claude.
  const menu = data?.status === 'waiting' && data.waitingFor === 'dialog open';
  const status = data?.status === 'busy' ? 'busy' : data?.status === 'waiting' && !menu ? 'waiting' : 'idle';
  const busyAt = status === 'busy' ? (prev && prev.status !== 'idle' && prev.busyAt ? prev.busyAt : now) : prev?.busyAt || 0;
  return {
    status,
    waitingFor: String(data?.waitingFor || ''),
    busyAt,
    idleAt: status === 'idle' ? (prev?.status === 'idle' ? prev.idleAt : now) : 0,
    at: prev?.status === status ? prev.at : now
  };
}

// --- Fragen und Antworten ------------------------------------------------------------------------------

function clip(value, marks) {
  if (typeof value === 'string') {
    if (value.length <= LONG_TEXT) return value;
    marks.cut = true;
    return value.slice(0, LONG_TEXT);
  }
  if (Array.isArray(value)) return value.slice(0, 200).map(v => clip(v, marks));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clip(v, marks)]));
  return value;
}

function suggestionText(s) {
  if (s?.type === 'addRules' && s.behavior !== 'deny') {
    const rules = (s.rules || []).map(r => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)).filter(Boolean);
    return rules.length ? { kind: 'rule', text: rules.join(', '), where: s.destination || 'session' } : null;
  }
  if (s?.type === 'addDirectories')
    return { kind: 'dir', text: (s.directories || []).join(', '), where: s.destination || 'session' };
  if (s?.type === 'setMode' && s.mode === 'acceptEdits') return { kind: 'edits', text: '', where: s.destination || 'session' };
  return null;
}

/** Aus der Rückfrage des Plugins wird die Karte in der App. */
export function interactionFromAsk(a, more = 0) {
  const ask = a.ask;
  const input = ask.tool_input && typeof ask.tool_input === 'object' ? ask.tool_input : {};
  const base = {
    via: 'link',
    sig: 'ask:' + a.askId,
    tool: String(ask.tool_name || ''),
    mode: ask.permission_mode || '',
    since: a.since,
    more
  };
  const marks = {};
  if (ask.tool_name === 'AskUserQuestion' && Array.isArray(input.questions) && input.questions.length) {
    const questions = input.questions.slice(0, 8).map(q => ({
      question: String(q.question || ''),
      header: String(q.header || ''),
      multiSelect: !!q.multiSelect,
      options: (q.options || []).slice(0, 12).map(o => ({
        label: String(o.label || ''),
        description: String(o.description || ''),
        ...(typeof o.preview === 'string' && o.preview ? { preview: o.preview.slice(0, 4000) } : {})
      }))
    }));
    // Claude ordnet Antworten dem Wortlaut der Frage zu; gleiche Fragen wären nicht zu unterscheiden.
    if (new Set(questions.map(q => q.question)).size === questions.length) {
      return { ...base, kind: 'question', title: questions[0].question, questions };
    }
    return null;
  }
  if (ask.tool_name === 'ExitPlanMode') {
    let plan = typeof input.plan === 'string' ? input.plan : '';
    const file = typeof input.planFilePath === 'string' ? input.planFilePath : '';
    if (!plan && file) {
      try {
        plan = fs.readFileSync(file, 'utf8').slice(0, 200000);
      } catch {}
    }
    return { ...base, kind: 'plan', title: '', plan, planFile: file };
  }
  return {
    ...base,
    kind: 'approval',
    title: '',
    input: clip(input, marks),
    ...(marks.cut ? { cut: true } : {}),
    suggestions: (ask.permission_suggestions || []).map((s, i) => ({ i, ...suggestionText(s) })).filter(s => s.kind)
  };
}

const PLAN_MODES = new Set(['default', 'acceptEdits', 'auto', 'bypassPermissions']);
const noteText = b => (typeof b.note === 'string' ? b.note.trim().slice(0, 32 * 1024) : '');

/** Aus der Antwort der App wird die Entscheidung für Claude. Fehlerhafte Antworten ergeben { error }. */
export function decisionFromAnswer(ask, b = {}) {
  const input = ask.tool_input && typeof ask.tool_input === 'object' ? ask.tool_input : {};
  const allow = b.allow === true;
  if (!allow && b.allow !== false) return { error: 'Auswahl fehlt.' };
  if (ask.tool_name === 'AskUserQuestion') {
    if (!allow) {
      const note = noteText(b);
      return {
        decision: {
          behavior: 'deny',
          message: note || 'The person skipped this question. Decide yourself and say what you assumed.'
        }
      };
    }
    const answers = {};
    for (const q of input.questions || []) {
      const v = b.answers?.[q.question];
      const text = Array.isArray(v) ? v.map(String).filter(Boolean).join(', ') : typeof v === 'string' ? v.trim() : '';
      if (!text) return { error: 'Es fehlt noch eine Antwort.' };
      if (text.length > 32 * 1024) return { error: 'Antwort zu lang.' };
      answers[q.question] = text;
    }
    return {
      decision: { behavior: 'allow', updatedInput: { questions: input.questions, answers } },
      label: Object.values(answers).join(' · ')
    };
  }
  if (!allow) {
    const note = noteText(b);
    return {
      decision: {
        behavior: 'deny',
        message:
          note ||
          (ask.tool_name === 'ExitPlanMode'
            ? 'The person wants to keep planning. Ask what should be different.'
            : 'The person said no to this step. Do not work around it; ask or continue differently.')
      }
    };
  }
  const decision = { behavior: 'allow', updatedInput: input };
  if (ask.tool_name === 'ExitPlanMode') {
    const mode = PLAN_MODES.has(b.mode) ? b.mode : 'default';
    decision.updatedPermissions = [{ type: 'setMode', mode, destination: 'session' }];
  } else if (b.suggestion !== undefined && b.suggestion !== null) {
    const s = (ask.permission_suggestions || [])[Number(b.suggestion)];
    if (!s || !suggestionText(s)) return { error: 'Diese Regel gibt es nicht.' };
    decision.updatedPermissions = [s];
  }
  return { decision };
}

/** Was sich vollständig und eindeutig auf einer Benachrichtigung entscheiden lässt – sonst nichts. */
export function quickActions(inter) {
  if (inter?.via !== 'link') return [];
  if (inter.kind === 'question' && inter.questions.length === 1) {
    const q = inter.questions[0];
    if (
      !q.multiSelect &&
      q.question.length <= 160 &&
      q.options.length > 0 &&
      q.options.length <= 3 &&
      q.options.every(o => o.label && o.label.length <= 24)
    ) {
      return q.options.map((o, i) => ({ id: 'o' + i, label: o.label }));
    }
  }
  if (inter.kind === 'approval' && inter.tool === 'Bash' && !inter.cut) {
    const cmd = String(inter.input?.command || '');
    if (cmd && cmd.length <= 120 && !/[\n\r;|&<>`]|\$\(/.test(cmd)) return [{ id: 'allow' }, { id: 'deny' }];
  }
  return [];
}

export function answerFromQuickAction(inter, actionId) {
  if (!quickActions(inter).some(x => x.id === actionId)) return null;
  if (actionId === 'allow') return { sig: inter.sig, allow: true };
  if (actionId === 'deny') return { sig: inter.sig, allow: false };
  const q = inter.questions[0];
  return { sig: inter.sig, allow: true, answers: { [q.question]: q.options[Number(actionId.slice(1))].label } };
}

/** Verbrauch der Unterhaltung, auf das Wesentliche gebracht. Maßstab ist, wann Claude von selbst zusammenfasst. */
export function usageView(u) {
  const c = u?.context;
  if (!c) return null;
  const b = c.breakdown || {};
  // Nie c.percent: Das bezieht sich auf das ganze Fenster und täuscht viel Platz vor.
  const limit = Number(b.autoCompactThreshold || b.rawMaxTokens || c.window) || 0;
  const top = (b.categories || [])
    .filter(x => x.kind === 'used' && !x.isDeferred && x.tokens > 0)
    .sort((x, y) => y.tokens - x.tokens)
    .slice(0, 4)
    .map(x => ({ id: String(x.id || ''), name: String(x.name || ''), tokens: x.tokens }));
  const limits = (u.rateLimits || [])
    .filter(x => x?.kind && Number.isFinite(x.percentUsed))
    .map(x => ({ kind: x.kind, percentUsed: x.percentUsed, resetsAt: Date.parse(x.resetsAt || '') || 0 }));
  return {
    tokens: Number(c.tokens ?? b.totalTokens) || 0,
    limit,
    top,
    limits,
    cache: u.promptCache ? { warm: !!u.promptCache.isWarm, expiresAt: Number(u.promptCache.expiresAt) || 0 } : null
  };
}
