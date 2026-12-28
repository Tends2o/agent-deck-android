// Alles, was Agent Deck mit einer laufenden Claude-Sitzung über den Deck Link macht (Leitung selbst: link.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { ApiError } from './core.mjs';
import {
  answerFromQuickAction,
  createLink,
  decisionFromAnswer,
  interactionFromAsk,
  linkSocketPath,
  trackLinkState,
  usageView
} from './link.mjs';

const USAGE_GAP_MS = 5000;
const ANSWER_SETTLE_MS = 2000;

// Diese Regeln gelten in jedem Modus, auch ohne Prüfung. Ein Netz gegen Unumkehrbares, keine Mauer.
export function guardSettings(stateDir, home) {
  const own = p => (p.startsWith(home + '/') ? '~/' + p.slice(home.length + 1) : '/' + p);
  return {
    permissions: {
      deny: [
        'Read(~/.claude/.credentials.json)',
        `Read(${own(path.join(stateDir, 'secrets.json'))})`,
        `Read(${own(path.join(stateDir, 'local-token'))})`,
        'Read(~/.ssh/**)',
        'Bash(git push --force *)',
        'Bash(git push -f *)',
        'Bash(rm -rf ~)',
        'Bash(rm -rf ~/)',
        'Bash(rm -rf /)'
      ]
    }
  };
}

// Auf dem Telefon sinnlos oder hier anders gelöst. Wer den Namen ganz eintippt, erreicht sie trotzdem.
const HIDDEN_COMMANDS = new Set([
  'ide',
  'terminal-setup',
  'scroll-speed',
  'stickers',
  'radio',
  'passes',
  'pro-trial-expired',
  'heapdump',
  'setup-bedrock',
  'setup-vertex',
  'tui',
  'exit',
  'quit',
  'login',
  'logout',
  'voice',
  'chrome',
  'desktop',
  'mobile'
]);
export function commandView(list) {
  return (Array.isArray(list) ? list : [])
    .filter(c => c?.name && !String(c.name).startsWith('__'))
    .map(c => ({
      name: String(c.name),
      description: String(c.description || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 300),
      source: String(c.source || ''),
      ...(c.plugin ? { plugin: String(c.plugin) } : {}),
      ...(HIDDEN_COMMANDS.has(c.name) ? { hidden: true } : {})
    }));
}

export function createClaudeLink({
  stateDir,
  home,
  serverDir,
  sessions,
  hub,
  settings,
  broadcast,
  interactionChanged,
  stateChanged,
  save,
  isWatched,
  log
}) {
  const pluginDir = path.join(serverDir, 'claude-plugin');
  const commandFile = path.join(stateDir, 'claude-commands.json');
  let commandCache = null;
  let listening = false;

  const live = id => {
    const s = sessions.get(id);
    return s?.agent === 'claude' ? s : null;
  };
  const link = createLink({
    socketPath: linkSocketPath(stateDir),
    known: id => !!live(id),
    onEvent: (id, e) => {
      const s = live(id);
      if (s) handle(s, e);
    },
    onAsk: id => {
      const s = live(id);
      if (s) syncAsk(s);
    },
    onAskGone: id => {
      const s = live(id);
      if (s) syncAsk(s);
    },
    log
  });

  const rt = s => (s.rt ||= {});

  function setState(s, data) {
    const r = rt(s);
    const prev = r.link;
    r.link = { ...(prev || {}), ...trackLinkState(prev, data) };
    if (r.link.status !== 'waiting') {
      // Im Terminal beantwortet: Die Rückfrage der Karte ist damit erledigt.
      clearTimeout(r.askRelease);
      if (link.asks(s.id).length) {
        r.askRelease = setTimeout(() => {
          if (r.link?.status !== 'waiting' && link.release(s.id)) syncAsk(s);
        }, 250);
      } else if (r.interaction && r.interaction.kind !== 'overlay' && r.interaction.kind !== 'trust') {
        interactionChanged(s, null);
      }
    }
    if (prev?.status !== r.link.status) stateChanged(s, r.link.status);
  }

  function syncAsk(s) {
    const asks = link.asks(s.id);
    const next = asks.length ? interactionFromAsk(asks[0], asks.length - 1) : null;
    if (next) {
      rt(s).link = {
        ...(rt(s).link || {}),
        ...trackLinkState(rt(s).link, { status: 'waiting', waitingFor: 'permission prompt' })
      };
    }
    if (next || s.rt?.interaction?.via === 'link') interactionChanged(s, next);
    if (next) stateChanged(s, 'waiting');
  }

  function useConversation(s, sid) {
    if (!/^[a-zA-Z0-9_-]{6,150}$/.test(sid || '') || sid === s.nativeId) return;
    hub.switchTo(s, sid);
    rt(s).usage = null;
    save();
  }

  async function handle(s, e) {
    const r = rt(s);
    if (e.type === 'linked') {
      // Nach einem Neustart des Servers fehlt der Stand; Claude kennt ihn.
      const info = await link.rpc(s.id, 'info').catch(() => null);
      if (info?.state) setState(s, info.state);
      publish(s);
    } else if (e.type === 'hello') {
      if (e.data?.info?.state) setState(s, e.data.info.state);
      useConversation(s, e.sid);
      refreshCommands(s).catch(() => {});
    } else if (e.type === 'state') {
      setState(s, e.data);
    } else if (e.type === 'load') {
      useConversation(s, String(e.data?.id || ''));
      for (const done of r.loadWaiters || []) done();
      r.loadWaiters = [];
      publish(s);
    } else if (e.type === 'turn.start') {
      if (e.data.agentId) (r.agents ||= new Set()).add(e.data.agentId);
      else {
        r.turnId = e.data.turnId;
        r.agents = new Set();
      }
      if (e.data.agentId) publish(s);
    } else if (e.type === 'turn.complete') {
      if (e.data.agentId) {
        r.agents?.delete(e.data.agentId);
        publish(s);
      } else {
        r.turnId = '';
        scheduleUsage(s);
      }
    } else if (e.type === 'end' && !['clear', 'resume'].includes(e.data?.reason)) {
      link.forget(s.id);
      r.link = null;
      publish(s);
    }
  }

  // --- Verbrauch ---
  function scheduleUsage(s) {
    const r = rt(s);
    r.usageStale = true;
    if (r.usageTimer || !isWatched(s)) return;
    r.usageTimer = setTimeout(
      () => {
        r.usageTimer = null;
        usage(s)
          .then(() => publish(s))
          .catch(() => {});
      },
      Math.max(300, (r.usageAt || 0) + USAGE_GAP_MS - Date.now())
    );
    r.usageTimer.unref?.();
  }
  async function usage(s) {
    const r = rt(s);
    if (r.usage && !r.usageStale && Date.now() - r.usageAt < 30000) return r.usage;
    r.usageAt = Date.now();
    r.usageStale = false;
    r.usage = usageView(await link.rpc(s.id, 'usage', {}, 8000));
    return r.usage;
  }

  function view(s) {
    const r = rt(s);
    const meta = hub.meta(s.id) || {};
    return {
      linked: link.has(s.id),
      status: r.link?.status || '',
      agents: r.agents?.size || 0,
      ...(r.usage ? { usage: r.usage } : {}),
      model: meta.model || '',
      effort: meta.effort || '',
      goal: meta.goal || null,
      spec: meta.spec || null,
      tidying: !!r.tidying
    };
  }
  const publishTimers = new Map();
  function publish(s) {
    if (publishTimers.has(s.id)) return;
    publishTimers.set(
      s.id,
      setTimeout(() => {
        publishTimers.delete(s.id);
        if (sessions.has(s.id)) broadcast(s, { type: 'chat:link', id: s.id, link: view(s) });
      }, 60)
    );
  }

  // --- Befehle ---
  async function refreshCommands(s) {
    const list = commandView(await link.rpc(s.id, 'commands', {}, 8000));
    if (!list.length) return null;
    rt(s).commands = list;
    commandCache = list;
    fs.writeFile(commandFile, JSON.stringify(list), { mode: 0o600 }, () => {});
    return list;
  }
  async function commands(s) {
    const known = rt(s).commands;
    if (known) return known;
    if (link.has(s.id)) {
      const list = await refreshCommands(s).catch(() => null);
      if (list) return list;
    }
    if (!commandCache) {
      try {
        commandCache = JSON.parse(fs.readFileSync(commandFile, 'utf8'));
      } catch {
        commandCache = [];
      }
    }
    return commandCache;
  }

  // --- Handeln ---
  function requireIdle(s) {
    if (!link.has(s.id)) throw new ApiError(409, 'Keine Verbindung zu Claude. Bitte die Sitzung neu starten.');
    if (rt(s).link?.status !== 'idle') throw new ApiError(409, 'Claude arbeitet gerade.');
  }

  async function newConversation(s) {
    requireIdle(s);
    const r = rt(s);
    const loaded = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new ApiError(504, 'Claude hat keine neue Unterhaltung begonnen.')), 10000);
      (r.loadWaiters ||= []).push(() => {
        clearTimeout(t);
        resolve();
      });
    });
    link.rpc(s.id, 'command', { command: 'clear' }, 10000).catch(() => {});
    await loaded;
    // Der Dialog ist geleert, das Eingabefeld aber erst im nächsten Bild bereit.
    await new Promise(done => setTimeout(done, 400));
  }

  async function compact(s, instructions) {
    requireIdle(s);
    const r = rt(s);
    if (r.tidying) throw new ApiError(409, 'Claude räumt schon auf.');
    r.tidying = true;
    publish(s);
    const text = String(instructions || '')
      .trim()
      .slice(0, 4000);
    link
      .rpc(s.id, 'compact', text ? { instructions: text } : {}, 6 * 60 * 1000)
      .catch(err => log?.('Aufräumen: ' + err.message))
      .finally(() => {
        r.tidying = false;
        r.usageStale = true;
        usage(s)
          .catch(() => {})
          .finally(() => publish(s));
      });
  }

  async function goal(s, condition, rounds) {
    if (!link.has(s.id)) throw new ApiError(409, 'Keine Verbindung zu Claude. Bitte die Sitzung neu starten.');
    if (condition === null) {
      await link.rpc(s.id, 'command', { command: 'goal', args: 'clear' }, 8000);
      return;
    }
    requireIdle(s);
    const text = String(condition || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) throw new ApiError(400, 'Woran erkennen wir, dass es fertig ist?');
    if (text.length > 3800) throw new ApiError(400, 'Das Ziel ist zu lang.');
    const max = [10, 20, 40].includes(Number(rounds)) ? Number(rounds) : 20;
    await link.rpc(
      s.id,
      'command',
      {
        command: 'goal',
        args: `${text.replace(/[.!]$/, '')}, shown by its output in the conversation. Or stop after ${max} turns.`
      },
      8000
    );
  }

  // --- Antworten ---
  function answer(s, body) {
    const askId = String(body?.sig || '').replace(/^ask:/, '');
    const open = link.asks(s.id).find(a => a.askId === askId);
    if (!open) return { conflict: true, interaction: s.rt?.interaction || null };
    const payload = body.action ? answerFromQuickAction(interactionFromAsk(open), String(body.action)) : body;
    if (!payload) return { error: 'Bitte in der App antworten.' };
    const { decision, label, error } = decisionFromAnswer(open.ask, payload);
    if (error) return { error };
    if (!link.answer(s.id, askId, decision)) return { conflict: true, interaction: s.rt?.interaction || null };
    // Das Fenster im Terminal steht noch einen Moment; es darf nicht als neue Frage erscheinen.
    rt(s).answeredAt = Date.now();
    s.lastInputAt = Date.now();
    syncAsk(s);
    return { ok: true, kind: open.ask.tool_name, label: label || '' };
  }

  return {
    listen: async () => {
      listening = await link.listen();
      return listening;
    },
    has: id => link.has(id),
    rpc: (s, op, args, ms) => link.rpc(s.id, op, args, ms),
    /** Zusätze für den Start einer Sitzung. */
    startOptions(id) {
      const opts = {};
      const env = [];
      if (listening && settings.claude().link && fs.existsSync(path.join(pluginDir, 'hooks', 'register.js'))) {
        opts.pluginDir = pluginDir;
        env.push(`DECK_LINK_SOCK=${link.socketPath}`, `DECK_LINK_ID=${id}`);
      }
      if (settings.claude().guard) {
        const file = path.join(stateDir, 'claude-guard.json');
        fs.writeFileSync(file, JSON.stringify(guardSettings(stateDir, home), null, 2), { mode: 0o600 });
        opts.settingsFile = file;
      }
      return { opts, env };
    },
    /** Was der Bildschirm zeigt, zählt nur, wo die Leitung nichts Genaueres weiß. Liefert undefined = Bildschirm gilt. */
    interactionOverride(s, fromScreen) {
      const r = rt(s);
      if (r.link && !link.has(s.id)) r.link = null;
      if (r.interaction?.via === 'link' && link.asks(s.id).length) return r.interaction;
      if (!r.link || !fromScreen) return undefined;
      if (fromScreen.kind === 'overlay' || fromScreen.kind === 'trust') return undefined;
      if (r.link.status !== 'waiting' && r.link.waitingFor !== 'dialog open') return null;
      return Date.now() - (r.answeredAt || 0) < ANSWER_SETTLE_MS ? null : undefined;
    },
    openAsks: () =>
      [...sessions.values()]
        .map(s => s.rt?.interaction)
        .filter(i => i?.via === 'link')
        .map(i => i.sig),
    agents: s => link.rpc(s.id, 'agents', {}, 5000),
    answer,
    commands,
    compact,
    forget: id => link.forget(id),
    goal,
    newConversation,
    publish,
    usage,
    view,
    close: () => link.close()
  };
}
