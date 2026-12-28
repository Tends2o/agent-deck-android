// Deterministic session activity & notification state machine.
// Keeps UI live indicators, lock-screen status, home widget, and pop-up alerts accurate
// without false positives from idle noise, countdown timers (/usage), dialogs, or redraws.

export const BUSY_SETTLE_MS = 2000;
export const STREAM_QUIET_MS = 3500;
export const MIN_BUSY_SPAN_MS = 1000;
export const MIN_BUSY_TOTAL_MS = 2000;
export const MIN_STREAM_WORK_MS = 1500;
export const MIN_STREAM_NOTIFY_MS = 3500;
export const MIN_STREAM_CHANGES_WORK = 2;
export const MIN_STREAM_CHANGES_NOTIFY = 3;
export const REAL_SUBMIT_WINDOW_MS = 20000;
export const STARTUP_GRACE_MS = 15000;
export const NOTIFY_COOLDOWN_MS = 20000;
export const UI_CMD_SUPPRESS_MS = 30000;

export const UI_SLASH_COMMAND_RE = /^\/(?:usage|help|model|models|effort|permissions|context|cost|credits|status|config|settings|diff|mcp|mcps|skills|agents|plugin|plugins|resume|rewind|fork|new|clear|reset|rename|themes|sessions|connect|memory|tools|cron|doctor|setup|export|tasks|always-approve|provider|undo|redo|share|login|logout|version|exit|quit|plan)\s*$/i;

export const SHELL_IDLE_CMDS = /^(?:bash|sh|zsh|fish|dash|ash|login|vi|vim|nvim|nano|less|more|man|top|htop|btop|tmux|screen|ssh|agy|claude|codex|grok|opencode|hermes|ld-linux-aarch64\.so\.1|proot)$/i;

const INPUT_ANSI_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

export function isUiSlashCommand(text) {
  return UI_SLASH_COMMAND_RE.test(String(text || '').trim());
}

export function isShellCommandBusy(agent, paneCommand) {
  if (agent !== 'shell') return false;
  const cmd = String(paneCommand || '').trim();
  return Boolean(cmd) && !SHELL_IDLE_CMDS.test(cmd);
}

export function recordSubmit(s, submittedText, now = Date.now()) {
  if (!s) return;
  const trimmed = String(submittedText || '').trim();
  s.lastInputAt = now;
  if (trimmed && isUiSlashCommand(trimmed)) {
    s.lastUiCommandAt = now;
  } else {
    s.lastRealSubmitAt = now;
  }
}

export function trackTerminalInput(s, cleanData, now = Date.now()) {
  if (!s || typeof cleanData !== 'string' || !cleanData) return;
  let buf = typeof s.inputBuf === 'string' ? s.inputBuf : '';
  const stripped = cleanData.replace(INPUT_ANSI_RE, '');
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    const code = stripped.charCodeAt(i);
    if (ch === '\r' || ch === '\n') {
      recordSubmit(s, buf, now);
      buf = '';
    } else if (code === 0x03 || code === 0x15 || code === 0x1b) {
      buf = '';
    } else if (code === 0x7f || code === 0x08) {
      buf = buf.slice(0, -1);
    } else if (code >= 0x20) {
      buf = (buf + ch).slice(-200);
    }
  }
  s.inputBuf = buf;
}

export function recordScreenSample(old, s, { hash, parsed, paneCommand = '', now = Date.now() }) {
  const hashChanged = !!old && old.hash !== hash;
  const changed = !old ? 0 : hashChanged ? now : (old.changed || 0);
  const shellBusy = isShellCommandBusy(s?.agent, paneCommand);
  const explicitBusy = Boolean(parsed?.busy || shellBusy);
  const uiOverlay = Boolean(parsed?.uiOverlay);

  let hadBusy = false;
  let firstBusyAt = 0;
  let lastBusyAt = 0;
  let busyEndedAt = 0;

  if (explicitBusy) {
    hadBusy = true;
    firstBusyAt = (old?.hadBusy && old.firstBusyAt) ? old.firstBusyAt : now;
    lastBusyAt = now;
    busyEndedAt = 0;
  } else if (old?.busy || old?.shellBusy) {
    hadBusy = true;
    firstBusyAt = old.firstBusyAt || old.workingSince || old.sampled || now;
    lastBusyAt = old.lastBusyAt || old.sampled || firstBusyAt;
    busyEndedAt = now;
  } else if (old?.hadBusy && old.busyEndedAt && (now - old.busyEndedAt) < BUSY_SETTLE_MS) {
    hadBusy = true;
    firstBusyAt = old.firstBusyAt || old.workingSince || old.busyEndedAt;
    lastBusyAt = old.lastBusyAt || firstBusyAt;
    busyEndedAt = old.busyEndedAt;
  }

  let changeCount = 0;
  let firstChangeAt = 0;
  let lastChangeAt = 0;

  if (!uiOverlay && !explicitBusy) {
    const streakAlive = Boolean(old?.changeCount > 0 && old.lastChangeAt && (now - old.lastChangeAt) <= STREAM_QUIET_MS);
    if (hashChanged) {
      if (streakAlive) {
        changeCount = old.changeCount + 1;
        firstChangeAt = old.firstChangeAt;
        lastChangeAt = now;
      } else {
        changeCount = 1;
        firstChangeAt = now;
        lastChangeAt = now;
      }
    } else if (streakAlive) {
      changeCount = old.changeCount;
      firstChangeAt = old.firstChangeAt;
      lastChangeAt = old.lastChangeAt;
    }
  }

  return {
    hash,
    changed,
    sampled: now,
    since: old?.since || now,
    workingSince: old?.workingSince || 0,
    shellBusy,
    hadBusy,
    firstBusyAt,
    lastBusyAt,
    busyEndedAt,
    changeCount,
    firstChangeAt,
    lastChangeAt,
    ...parsed
  };
}

/** Mit Leitung zu Claude Code (link.mjs) steht der Zustand fest; der Bildschirm liefert dann nur noch den Statustext. */
export function linkedView(s, v, now = Date.now()) {
  const l = s?.rt?.link;
  if (!l) return v;
  const busy = l.status === 'busy';
  return {
    ...(v || {}),
    busy, shellBusy: false, input: l.status === 'waiting', uiOverlay: l.waitingFor === 'dialog open',
    hadBusy: !!l.busyAt, firstBusyAt: l.busyAt, lastBusyAt: busy ? now : l.idleAt || l.at, busyEndedAt: busy ? 0 : l.idleAt || l.at,
    changeCount: 0, firstChangeAt: 0, lastChangeAt: 0,
    workingSince: busy ? l.busyAt : 0, changed: l.at, since: l.at
  };
}

export function computeSessionState(s, v, now = Date.now()) {
  let state = 'ended';
  const l = s.rt?.link;
  if (s.state === 'running' && l) {
    state = l.status === 'busy' ? 'working' : l.status === 'waiting' ? 'input' : 'idle';
    v = linkedView(s, v, now);
  } else if (s.state === 'running') {
    if (v?.input) {
      state = 'input';
    } else {
      const explicitBusy = Boolean(v?.busy || v?.shellBusy);
      const busySettling = Boolean(
        v?.hadBusy &&
        !explicitBusy &&
        v?.busyEndedAt &&
        (now - v.busyEndedAt) < BUSY_SETTLE_MS
      );
      const streamRecentSubmit = Boolean(
        s.lastRealSubmitAt &&
        (!s.lastUiCommandAt || s.lastRealSubmitAt > s.lastUiCommandAt) &&
        v?.firstChangeAt &&
        v.firstChangeAt >= s.lastRealSubmitAt - 1500 &&
        (v.firstChangeAt - s.lastRealSubmitAt) <= REAL_SUBMIT_WINDOW_MS
      );
      const sustainedStream = Boolean(
        !v?.uiOverlay &&
        streamRecentSubmit &&
        (v?.changeCount || 0) >= MIN_STREAM_CHANGES_WORK &&
        v?.firstChangeAt &&
        v?.lastChangeAt &&
        (v.lastChangeAt - v.firstChangeAt) >= MIN_STREAM_WORK_MS &&
        (now - v.lastChangeAt) < STREAM_QUIET_MS
      );
      state = (explicitBusy || busySettling || sustainedStream) ? 'working' : 'idle';
    }
  }

  if (v) {
    if (state === 'working' && !v.workingSince) {
      v.workingSince = v.firstBusyAt || v.firstChangeAt || now;
    }
    if (state !== 'working') {
      v.workingSince = 0;
    }
  }

  const status = state === 'ended' ? '' : (v?.status || '');
  const detail = state === 'ended' ? '' : (v?.detail || '');
  const since = state === 'working'
    ? (v?.workingSince || now)
    : state === 'ended'
      ? (s.updated || s.created)
      : (v?.changed || v?.since || now);

  s.liveState = state;
  s.liveStatus = status;
  s.liveDetail = detail;
  s.liveSince = since;
  return { state, status, detail, since };
}

export function shouldNotifyWorkDone(prev, s, v, now = Date.now(), { isEnding = false } = {}) {
  if (!prev || !s) return false;

  const inStartupGrace = !s.imported && !s.lastRealSubmitAt && (now - (s.created || 0) < STARTUP_GRACE_MS);
  if (inStartupGrace) return false;

  const uiCmdActive = Boolean(
    s.lastUiCommandAt &&
    (!s.lastRealSubmitAt || s.lastUiCommandAt >= s.lastRealSubmitAt) &&
    (now - s.lastUiCommandAt) < UI_CMD_SUPPRESS_MS
  );
  if (uiCmdActive && (v?.uiOverlay || !prev.hadBusy)) return false;

  let qualified = false;
  let workEndedAt = 0;

  if (prev.hadBusy && prev.firstBusyAt) {
    const busyEnd = prev.busyEndedAt || (isEnding ? now : (prev.lastBusyAt || now));
    const busySpanMs = Math.max(0, (prev.lastBusyAt || prev.firstBusyAt) - prev.firstBusyAt);
    const busyTotalMs = Math.max(0, busyEnd - prev.firstBusyAt);
    if (busySpanMs >= MIN_BUSY_SPAN_MS && busyTotalMs >= MIN_BUSY_TOTAL_MS) {
      qualified = true;
      workEndedAt = busyEnd;
    }
  }

  if (!qualified && !v?.uiOverlay && (prev.streamChanges || 0) >= MIN_STREAM_CHANGES_NOTIFY && prev.streamFirstAt && prev.streamLastAt) {
    const streamSpanMs = prev.streamLastAt - prev.streamFirstAt;
    if (streamSpanMs >= MIN_STREAM_NOTIFY_MS) {
      qualified = true;
      workEndedAt = prev.streamLastAt;
    }
  }

  if (!qualified) return false;

  if (!isEnding && s.lastViewedAt && workEndedAt > 0 && workEndedAt <= s.lastViewedAt) {
    return false;
  }

  return true;
}

export function isNotifyCooldownOk(prev, s, kind, now = Date.now()) {
  if (!prev) return true;
  if (prev.lastKind !== kind) return true;
  if (now - (prev.lastNotifyAt || 0) >= NOTIFY_COOLDOWN_MS) return true;
  if (s?.lastRealSubmitAt && prev.lastNotifyAt && s.lastRealSubmitAt > prev.lastNotifyAt) return true;
  return false;
}

function resetWorkTrack(track) {
  track.workingSince = 0;
  track.hadBusy = false;
  track.firstBusyAt = 0;
  track.lastBusyAt = 0;
  track.busyEndedAt = 0;
  track.streamChanges = 0;
  track.streamFirstAt = 0;
  track.streamLastAt = 0;
}

function absorbWorkMetrics(track, v) {
  if (!v) return;
  if (v.busy || v.shellBusy || v.hadBusy) {
    track.hadBusy = true;
    if (v.firstBusyAt && (!track.firstBusyAt || v.firstBusyAt < track.firstBusyAt)) {
      track.firstBusyAt = v.firstBusyAt;
    }
    if (v.lastBusyAt && v.lastBusyAt > (track.lastBusyAt || 0)) {
      track.lastBusyAt = v.lastBusyAt;
    }
    if (v.busy || v.shellBusy) {
      track.busyEndedAt = 0;
    } else if (v.busyEndedAt) {
      track.busyEndedAt = v.busyEndedAt;
    }
  }
  if (!v.uiOverlay && (v.changeCount || 0) > (track.streamChanges || 0)) {
    track.streamChanges = v.changeCount;
    track.streamFirstAt = v.firstChangeAt || track.streamFirstAt;
    track.streamLastAt = v.lastChangeAt || track.streamLastAt;
  }
}

/**
 * Evaluates a single session transition and returns an event kind ('input' | 'done' | 'ended') or null.
 * Mutates `track` in place and updates `s.lastViewedAt` when `beingViewed` is true.
 */
export function stepSessionTransition(track, s, v, { now = Date.now(), beingViewed = false } = {}) {
  const live = computeSessionState(s, v, now);
  v = linkedView(s, v, now);
  if (beingViewed) {
    s.lastViewedAt = now;
  }

  if (!track) {
    const init = {
      state: live.state,
      workingSince: live.state === 'working' ? now : 0,
      hadBusy: false,
      firstBusyAt: 0,
      lastBusyAt: 0,
      busyEndedAt: 0,
      streamChanges: 0,
      streamFirstAt: 0,
      streamLastAt: 0,
      lastNotifyAt: 0,
      lastKind: ''
    };
    if (live.state === 'working') absorbWorkMetrics(init, v);
    return { live, track: init, notifyKind: null };
  }

  if (live.state === 'working') {
    if (!track.workingSince) track.workingSince = now;
    absorbWorkMetrics(track, v);
  } else if (track.state === 'working' && v) {
    // Capture final busyEndedAt/stream timestamps right as working concludes
    if (track.hadBusy && !track.busyEndedAt && v.busyEndedAt) {
      track.busyEndedAt = v.busyEndedAt;
    }
    if (v.lastBusyAt && v.lastBusyAt > (track.lastBusyAt || 0)) {
      track.lastBusyAt = v.lastBusyAt;
    }
  }

  let notifyKind = null;

  if (track.state !== 'input' && live.state === 'input' && isNotifyCooldownOk(track, s, 'input', now)) {
    if (!beingViewed) {
      track.lastNotifyAt = now;
      track.lastKind = 'input';
      notifyKind = 'input';
    }
    resetWorkTrack(track);
  } else if (track.state === 'working' && live.state === 'idle') {
    if (shouldNotifyWorkDone(track, s, v, now, { isEnding: false }) && isNotifyCooldownOk(track, s, 'done', now)) {
      if (!beingViewed) {
        track.lastNotifyAt = now;
        track.lastKind = 'done';
        notifyKind = 'done';
      }
    }
    resetWorkTrack(track);
  } else if (track.state === 'working' && live.state === 'ended') {
    if (shouldNotifyWorkDone(track, s, v, now, { isEnding: true })) {
      if (!beingViewed) {
        track.lastNotifyAt = now;
        track.lastKind = 'ended';
        notifyKind = 'ended';
      }
    }
    resetWorkTrack(track);
  } else if (live.state !== 'working') {
    resetWorkTrack(track);
  }

  track.state = live.state;
  return { live, track, notifyKind };
}
