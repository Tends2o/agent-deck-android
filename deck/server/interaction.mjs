import crypto from 'node:crypto';

const FRAME_EDGE_RE = /^[\s]*[│┃╹╻╰╭╮╯▀▄█▌▐░▒▓]+|[│┃╹╻╰╭╮╯─━╌┈┄═▀▄█▌▐░▒▓\s]+$/g;
const DIVIDER_LINE_RE = /^[\s│┃╹╻╰╭╮╯─━╌┈┄═▀▄█▌▐░▒▓\-_=~.·•*]+$/;
const NUMBERED_OPT_RE = /^([❯›>▶●]\s*)?(\d{1,2})[.)]\s+(.+)$/;
const CURSOR_OPT_RE = /^([❯›>▶])\s+(.+)$/;
const HINT_LINE_RE = /(?:Esc\s+(?:to\s+)?(?:cancel|close|exit|go back|discard)|Enter\s+(?:to\s+)?(?:confirm|select|save|submit|insert)|↑\/↓|←\/→|Tab\s+(?:to|\/)|ctrl\+[a-z]\s+to|Space\s+to\s+toggle|\benter\s+select\b|\besc\s+back\b)/i;
const OVERLAY_TITLE_RE = /^(?:Select model|Select Model and Effort|Switch [Mm]odel|Models?\s*&\s*Quota|Settings\s+Status|Usage|Configuration|Config)\b/i;
const IDLE_HINT_RE = /(?:\?\s*for\s*shortcuts|shift\+tab\s+to\s+cycle|tab\s+agents\s+ctrl\+p\s+commands|Run\s+\/connect\s+to\s+add)/i;
const TITLE_RE = /(?:\?\s*$|^(?:Do you want|Would you like|Allow|Approve|Proceed|Ready to code|Do you trust|Quick safety check|Select model|Select Model|Switch [Mm]odel|Choose\b|Pick\b|Which\b|Welches\b|Möchtest\b))/i;
const FREETEXT_RE = /(?:tell .+ what to (?:do differently|change)|type something|something else|\bother\b|andere antwort|freitext|\bcustom\b)/i;
const VOICE_STATUS_RE = /(?:^|\n)\s*(?:[●○•]\s*)?Recording\s+\d{1,2}:\d{2}\b|\benter or f5 to insert\b|\bfinishing up\.\.\.\s+enter or f5\b|(?:^|\n)\s*(?:[●○•✦◉◎⠁-⣿]\s*)?(?:Connecting|Reconnecting)(?:\.\.\.|…)\s*(?:\(\d+\/\d+\)\s*)?esc to cancel\b|(?:^|\n)\s*(?:[●○•🎙🎤]\s*)?Live\s+\d{1,2}:\d{2}\b[^\n]*(?:\bstarting\b|\blistening\b|\bspeaking\b|\btalking\b|\bmuted\b|\bf6\s+(?:mute|unmute)\b|\besc\s+hang\s+up\b)|\b(?:live\s+voice|live\s+chat|voice\s+chat|voice\s+mode)\b[^\n]*(?:\besc\b|\bf[67]\b|\bto\s+(?:mute|unmute|stop|end)\b|\blistening\b|\bspeaking\b|\bmuted\b)|\bf7\s+to\s+(?:stop|end)\b/im;
const VOICE_DICT_LINE_RE = /^(?:[●○•]\s*)?Recording\s+\d{1,2}:\d{2}\b|\benter or f5 to insert\b|\bfinishing up\.\.\.\s+enter or f5\b/i;
const VOICE_CONNECT_LINE_RE = /^(?:[●○•✦◉◎⠁-⣿]\s*)?(?:Connecting|Reconnecting)(?:\.\.\.|…)?(?:\s*\(\d+\/\d+\))?\s+esc to cancel\b/i;
const VOICE_LIVE_LINE_RE = /^(?:[●○•🎙🎤]\s*)?Live\s+\d{1,2}:\d{2}\b[^\n]*(?:\bstarting\b|\blistening\b|\bspeaking\b|\btalking\b|\bthinking\b|\bmuted\b|\bf6\s+(?:mute|unmute)\b|\besc\s+hang\s+up\b)|\bf7\s+to\s+(?:stop|end)\b|\b(?:live\s+voice|live\s+chat|voice\s+chat|voice\s+mode)\b[^\n]*(?:\besc\b|\bf[67]\b|\bto\s+(?:mute|unmute|stop|end)\b|\blistening\b|\bspeaking\b|\bmuted\b)|\b(?:f6|to)\s+(?:mute|unmute)\b[^\n]*(?:\bf7\b|\besc\b|\bhang\s+up\b|\bvoice\b)/i;
const VOICE_ERR_RE = /(?:Stopped voice chat[^\n]*(?:playback failed|failed|error)|Couldn't open the speaker|No audio player found|microphone blocked|pw_context_connect\(\) failed)/i;

export function parseVoiceState(rawScreenText) {
  if (!rawScreenText || typeof rawScreenText !== 'string') return null;
  const cleanLines = cleanScreenLines(rawScreenText);
  if (!cleanLines.length) return null;

  const tailLines = cleanLines.slice(-16);
  const bottom6 = cleanLines.slice(-6);
  const bottom4 = cleanLines.slice(-4);

  const dictLine = bottom6.findLast(l => VOICE_DICT_LINE_RE.test(l));
  if (dictLine) {
    const phase = /finishing up/i.test(dictLine) ? 'finishing' : 'recording';
    const preview = bottom6.filter(l => !IDLE_HINT_RE.test(l) && !/^[>❯›]\s*$/.test(l)).slice(-4);
    return {
      active: true,
      mode: 'dictating',
      phase,
      muted: false,
      status: dictLine,
      lines: preview,
      sig: sha1(`dictating|${phase}|${dictLine}|${preview.join('\n')}`)
    };
  }

  const connectLine = bottom6.findLast(l => VOICE_CONNECT_LINE_RE.test(l));
  const liveStatusLine = bottom6.findLast(l => VOICE_LIVE_LINE_RE.test(l));

  // Also detect Antigravity "Started voice chat" banner when no later "Stopped voice chat" exists
  let startedIdx = -1;
  let stoppedIdx = -1;
  for (let i = 0; i < tailLines.length; i++) {
    if (/\bStarted voice chat\b/i.test(tailLines[i])) startedIdx = i;
    if (/\bStopped voice chat\b/i.test(tailLines[i])) stoppedIdx = i;
  }
  const hasUnclosedStart = startedIdx >= 0 && startedIdx > stoppedIdx;
  const hasIdleBottom = bottom4.some(l => IDLE_HINT_RE.test(l));

  if (!connectLine && !liveStatusLine && !(hasUnclosedStart && !hasIdleBottom)) {
    // Surface recent voice failure (e.g., playback failed / speaker error) if Stopped voice chat failed
    if (stoppedIdx >= 0 && stoppedIdx >= tailLines.length - 8) {
      const stopSlice = tailLines
        .slice(stoppedIdx, Math.min(tailLines.length, stoppedIdx + 4))
        .filter(l => !IDLE_HINT_RE.test(l) && !/^[>❯›]\s*$/.test(l));
      const joined = stopSlice.join(' ');
      if (VOICE_ERR_RE.test(joined)) {
        const cleanErr = joined.replace(/^.*?Stopped voice chat[^:]*:\s*/i, '').trim() || joined;
        return {
          active: false,
          mode: 'live',
          phase: 'error',
          muted: false,
          error: cleanErr.slice(0, 220),
          status: stopSlice[0] || 'Stopped voice chat',
          lines: stopSlice,
          sig: sha1(`error|${cleanErr}`)
        };
      }
    }
    return null;
  }

  const isGenericConnect = !!connectLine && !liveStatusLine && !hasUnclosedStart;
  const mode = isGenericConnect ? 'connecting' : 'live';
  const statusLine = liveStatusLine || connectLine || tailLines[startedIdx] || 'Live voice';
  const statusBlob = (liveStatusLine ? `${liveStatusLine}\n` : '') + bottom6.join('\n');
  const muted = /\bmuted\b|\bf6\s+unmute\b|\bto unmute\b/i.test(statusBlob);
  let phase = 'active';
  if ((connectLine && !liveStatusLine) || /\bstarting\b|\bconnecting\b|\breconnecting\b/i.test(statusLine)) phase = 'connecting';
  else if (muted) phase = 'muted';
  else if (/\bspeaking\b|\btalking\b/i.test(statusBlob)) phase = 'speaking';
  else if (/\blistening\b/i.test(statusBlob)) phase = 'listening';

  const previewStart = startedIdx >= 0 ? startedIdx : Math.max(0, tailLines.length - 8);
  const preview = tailLines
    .slice(previewStart)
    .filter(l => l && !IDLE_HINT_RE.test(l) && !/^[>❯›]\s*$/.test(l))
    .slice(-6);

  return {
    active: true,
    mode,
    phase,
    muted,
    status: statusLine,
    lines: preview,
    sig: sha1(`${mode}|${phase}|${muted ? 1 : 0}|${statusLine}|${preview.join('\n')}`)
  };
}

function sha1(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex');
}

export function cleanScreenEntries(rawText) {
  const rawLines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  const entries = [];
  for (const raw of rawLines) {
    const trimAll = raw.trim();
    if (!trimAll) {
      entries.push({ clean: '', indent: 0, isBlank: true, isDivider: false });
      continue;
    }
    if (DIVIDER_LINE_RE.test(trimAll)) {
      entries.push({ clean: '', indent: 0, isBlank: false, isDivider: true });
      continue;
    }
    // Strip outer box-drawing frame characters while preserving leading spaces for indentation checks
    const stripped = raw
      .replace(/^[│┃╹╻╰╭╮╯]+/, '')
      .replace(/[│┃╹╻╰╭╮╯\s]+$/, '');
    const clean = stripped.replace(/^ +/, '');
    if (!clean || DIVIDER_LINE_RE.test(clean)) {
      entries.push({ clean: '', indent: 0, isBlank: true, isDivider: true });
      continue;
    }
    const indent = stripped.length - clean.length;
    entries.push({ clean, indent, isBlank: false, isDivider: false });
  }
  while (entries.length && (entries[0].isBlank || entries[0].isDivider)) entries.shift();
  while (entries.length && (entries[entries.length - 1].isBlank || entries[entries.length - 1].isDivider)) entries.pop();
  return entries;
}

export function cleanScreenLines(rawText) {
  return cleanScreenEntries(rawText)
    .filter(e => !e.isBlank && !e.isDivider)
    .map(e => e.clean);
}

function isContinuationNoise(clean) {
  return HINT_LINE_RE.test(clean) || /^Submit$/i.test(clean) || /^ctrl\+[a-z]\b/i.test(clean);
}

function parseNumberedBlock(tailEntries) {
  const matches = [];
  for (let i = 0; i < tailEntries.length; i++) {
    const e = tailEntries[i];
    if (e.isBlank || e.isDivider) continue;
    const m = e.clean.match(NUMBERED_OPT_RE);
    if (!m) continue;
    matches.push({
      idx: i,
      indent: e.indent,
      selected: Boolean(m[1]),
      num: Number(m[2]),
      rawLabel: m[3].trim()
    });
  }
  if (matches.length < 2) return null;

  // Walk backwards from bottom-most candidate so numbering inside plan bodies is not mixed with menu options
  const chain = [matches[matches.length - 1]];
  for (let k = matches.length - 2; k >= 0; k--) {
    const prev = chain[0];
    const cur = matches[k];
    if (prev.num === 1) break;
    if (cur.num === prev.num - 1) {
      chain.unshift(cur);
    } else if (cur.num < prev.num && prev.num - cur.num <= 2) {
      // Allow a gap only if minor item was scrolled, otherwise break
      break;
    } else if (cur.num > prev.num) {
      // Separate list higher up
      if (chain.length >= 2 && chain[0].num === 1) break;
      chain.length = 0;
      chain.unshift(cur);
    }
  }

  if (chain.length < 2 || chain[0].num !== 1 || chain.length > 12) return null;

  let isMultiSelect = false;
  let hasSubmitRow = false;
  const options = [];
  for (let c = 0; c < chain.length; c++) {
    const item = chain[c];
    const nextEntryIdx = c + 1 < chain.length ? chain[c + 1].idx : tailEntries.length;
    let label = item.rawLabel;
    let checked = false;
    let isCheckbox = false;

    const cbMatch = label.match(/^\[( |✔|✓|x|X)\]\s*(.+)$/);
    if (cbMatch) {
      isCheckbox = true;
      isMultiSelect = true;
      checked = cbMatch[1] !== ' ';
      label = cbMatch[2].trim();
    }

    const extraParts = [];
    const descParts = [];
    for (let j = item.idx + 1; j < nextEntryIdx; j++) {
      const sub = tailEntries[j];
      if (sub.isBlank) continue;
      if (sub.isDivider) {
        if (c + 1 < chain.length) break; // Ignore separator between e.g. 3 and 4
        break;
      }
      if (/^Submit$/i.test(sub.clean)) {
        hasSubmitRow = true;
        break;
      }
      if (HINT_LINE_RE.test(sub.clean) || /^ctrl\+[a-z]/i.test(sub.clean)) break;
      // Stop if this looks like an overlay footer ("Medium effort...") or idle footer
      if (/^Medium effort|^Low effort|^High effort|^▸\s+More models|←\/→ to adjust/i.test(sub.clean)) break;
      if (sub.indent <= item.indent && !isCheckbox) break;
      // Wrapped clause continuation (e.g. "this session (shift+tab)" or "use.")
      if (extraParts.length === 0 && descParts.length === 0 && (/^[a-z(]/.test(sub.clean) || /\(shift\+tab\)$/i.test(sub.clean))) {
        extraParts.push(sub.clean);
      } else {
        descParts.push(sub.clean);
      }
    }
    if (extraParts.length) label = `${label} ${extraParts.join(' ')}`.trim();

    options.push({
      key: String(item.num),
      label,
      ...(descParts.length ? { description: descParts.join(' ') } : {}),
      ...(item.selected ? { selected: true } : {}),
      ...(isCheckbox ? { checked } : {}),
      ...(FREETEXT_RE.test(label) ? { freeText: true } : {})
    });
  }

  // Check if any trailing "Submit" appeared after the last option
  const lastOptIdx = chain[chain.length - 1].idx;
  for (let j = lastOptIdx + 1; j < tailEntries.length; j++) {
    if (tailEntries[j].clean && /^Submit$/i.test(tailEntries[j].clean)) hasSubmitRow = true;
  }

  let selectedIdx = options.findIndex(o => o.selected);
  if (selectedIdx < 0) {
    selectedIdx = 0;
    options[0].selected = true;
  }

  return {
    firstIdx: chain[0].idx,
    lastIdx: chain[chain.length - 1].idx,
    hasCursor: chain.some(x => x.selected),
    options,
    selected: selectedIdx,
    isMultiSelect,
    hasSubmitRow
  };
}

function parseUnnumberedCursorMenu(tailEntries) {
  const sliceStart = Math.max(0, tailEntries.length - 14);
  let cursorIdx = -1;
  for (let i = tailEntries.length - 1; i >= sliceStart; i--) {
    const e = tailEntries[i];
    if (e.isBlank || e.isDivider) continue;
    if (CURSOR_OPT_RE.test(e.clean) && !NUMBERED_OPT_RE.test(e.clean)) {
      cursorIdx = i;
      break;
    }
  }
  if (cursorIdx < 0) return null;

  // Must NOT be a slash command autocomplete row (`/model  Switch model...`) unless overlay
  const cursorMatch = tailEntries[cursorIdx].clean.match(CURSOR_OPT_RE);
  if (!cursorMatch) return null;
  const cursorLabel = cursorMatch[2].trim();
  if (/^\/\w+/.test(cursorLabel) && /Switch model|Set the model/i.test(cursorLabel)) return null;

  const baseIndent = tailEntries[cursorIdx].indent;
  // Collect contiguous menu rows around cursorIdx (ignoring single-space indent difference due to marker char '❯ ')
  const items = [{ idx: cursorIdx, label: cursorLabel, selected: true }];

  // Look downward
  for (let i = cursorIdx + 1; i < tailEntries.length; i++) {
    const e = tailEntries[i];
    if (e.isBlank || e.isDivider || isContinuationNoise(e.clean)) break;
    if (Math.abs(e.indent - (baseIndent + 2)) <= 2 || Math.abs(e.indent - baseIndent) <= 2) {
      if (e.clean.length <= 80 && !/\?$/.test(e.clean)) {
        items.push({ idx: i, label: e.clean, selected: false });
        continue;
      }
    }
    break;
  }
  // Look upward
  for (let i = cursorIdx - 1; i >= sliceStart; i--) {
    const e = tailEntries[i];
    if (e.isBlank || e.isDivider || isContinuationNoise(e.clean)) break;
    if (Math.abs(e.indent - (baseIndent + 2)) <= 2 || Math.abs(e.indent - baseIndent) <= 2) {
      if (e.clean.length <= 80 && !/\?$/.test(e.clean) && !/Security guide|Search:/i.test(e.clean)) {
        items.unshift({ idx: i, label: e.clean, selected: false });
        continue;
      }
    }
    break;
  }

  if (items.length < 2 || items.length > 9) return null;
  const selected = items.findIndex(x => x.selected);
  return {
    firstIdx: items[0].idx,
    lastIdx: items[items.length - 1].idx,
    options: items.map((it, i) => ({
      key: String(i + 1),
      label: it.label,
      ...(it.selected ? { selected: true } : {}),
      ...(FREETEXT_RE.test(it.label) ? { freeText: true } : {})
    })),
    selected: selected >= 0 ? selected : 0,
    navMode: 'arrows'
  };
}

function findTitleAbove(tailEntries, beforeIdx, fullCleanLines) {
  for (let i = beforeIdx - 1; i >= Math.max(0, beforeIdx - 8); i--) {
    const e = tailEntries[i];
    if (!e || e.isBlank || e.isDivider) continue;
    if (/^(?:Security guide|Search:|☐\s|☒\s|←\s)/.test(e.clean)) continue;
    if (TITLE_RE.test(e.clean)) return e.clean;
  }
  for (let i = beforeIdx - 1; i >= Math.max(0, beforeIdx - 5); i--) {
    const e = tailEntries[i];
    if (e && !e.isBlank && !e.isDivider && !/^Security guide$/i.test(e.clean)) return e.clean;
  }
  return fullCleanLines.findLast(l => TITLE_RE.test(l)) || '';
}

function findHintBelow(tailEntries, afterIdx) {
  for (let i = afterIdx + 1; i < tailEntries.length; i++) {
    const e = tailEntries[i];
    if (e.isBlank || e.isDivider) continue;
    if (HINT_LINE_RE.test(e.clean)) return e.clean;
  }
  const tailNonBlank = tailEntries.filter(e => !e.isBlank && !e.isDivider);
  const last = tailNonBlank[tailNonBlank.length - 1]?.clean || '';
  return HINT_LINE_RE.test(last) ? last : '';
}

function extractPlanFromScreen(rawScreenText) {
  const rawLines = String(rawScreenText || '').replace(/\r\n/g, '\n').split('\n');
  const dashedIdxs = [];
  let proceedIdx = rawLines.length;
  for (let i = rawLines.length - 1; i >= 0; i--) {
    if (/^\s*Would you like to proceed\?/i.test(rawLines[i])) {
      proceedIdx = i;
      break;
    }
  }
  for (let i = 0; i < proceedIdx; i++) {
    if (/^\s*[╌┈┄]{10,}\s*$/.test(rawLines[i])) dashedIdxs.push(i);
  }
  let slice = null;
  if (dashedIdxs.length >= 2) {
    const start = dashedIdxs[dashedIdxs.length - 2] + 1;
    const end = dashedIdxs[dashedIdxs.length - 1];
    if (end > start) slice = rawLines.slice(start, end);
  } else {
    const hdrIdx = rawLines.findIndex((l, i) => i < proceedIdx && /^\s*Here is (?:Claude's )?plan:/i.test(l));
    if (hdrIdx >= 0) {
      slice = rawLines.slice(hdrIdx + 1, proceedIdx).filter(l => !DIVIDER_LINE_RE.test(l.trim()));
    }
  }
  if (!slice || !slice.length) return '';
  const cleaned = slice.map(l => l.replace(/^[│┃]\s?/, '').replace(/\s+$/, ''));
  while (cleaned.length && !cleaned[0].trim()) cleaned.shift();
  while (cleaned.length && !cleaned[cleaned.length - 1].trim()) cleaned.pop();
  const minIndent = cleaned
    .filter(l => l.trim())
    .reduce((m, l) => Math.min(m, l.match(/^ */)[0].length), Infinity);
  if (Number.isFinite(minIndent) && minIndent > 0) {
    return cleaned.map(l => (l.length >= minIndent ? l.slice(minIndent) : l)).join('\n');
  }
  return cleaned.join('\n');
}

export function parseInteraction(rawScreenText, readScreenResult = null, pendingToolItem = null) {
  const entries = cleanScreenEntries(rawScreenText);
  if (!entries.length) return null;

  const cleanLines = entries.filter(e => !e.isBlank && !e.isDivider).map(e => e.clean);
  if (!cleanLines.length) return null;

  // Check if bottom is an idle chat prompt
  const bottomClean = cleanLines.slice(-6);
  let bottomPromptIdx = -1;
  for (let i = bottomClean.length - 1; i >= Math.max(0, bottomClean.length - 4); i--) {
    if (/^[❯›>](?:\s|$)|^Ask anything|^Ask Grok|^Message /i.test(bottomClean[i])) {
      bottomPromptIdx = i;
      break;
    }
  }
  if (bottomPromptIdx >= 0) {
    const pLine = bottomClean[bottomPromptIdx];
    const belowText = bottomClean.slice(bottomPromptIdx + 1).join('\n');
    const isMenuCursorLine = /^[❯›>]\s*(?:\d{1,2}[.)]\s+|yes\b|no\b)/i.test(pLine);
    if (!isMenuCursorLine && (IDLE_HINT_RE.test(belowText) || /Enter to confirm|Esc to cancel/i.test(belowText) === false)) {
      if (IDLE_HINT_RE.test(belowText) || (!readScreenResult?.input && !readScreenResult?.uiOverlay && !pendingToolItem)) {
        return null;
      }
    }
  }

  const tailEntries = entries.slice(-28);
  const tailText = cleanLines.slice(-16).join('\n');
  const last8Lines = cleanLines.slice(-8);

  // 1. Grok directory trust dialog ("Yes, proceed   y" / "No, quit   n")
  if (/Do you trust the contents of this directory\?/i.test(tailText) &&
      /Yes,\s*proceed\s+y\b/i.test(tailText) && /No,\s*quit\s+n\b/i.test(tailText)) {
    const lines = cleanLines.slice(-16);
    return {
      kind: 'trust',
      title: 'Do you trust the contents of this directory?',
      options: [
        { key: 'y', label: 'Yes, proceed', selected: true },
        { key: 'n', label: 'No, quit' }
      ],
      selected: 0,
      navMode: 'yn',
      hint: 'y / n',
      lines,
      toolCallId: null,
      sig: sha1(lines.join('\n'))
    };
  }

  // 2. Numbered option menu in bottom portion of screen
  const numbered = parseNumberedBlock(tailEntries);
  if (numbered) {
    const hint = findHintBelow(tailEntries, numbered.lastIdx);
    const hasMenuSignal = numbered.hasCursor ||
      Boolean(hint) ||
      Boolean(readScreenResult?.input) ||
      Boolean(readScreenResult?.uiOverlay) ||
      Boolean(pendingToolItem);

    if (hasMenuSignal) {
      const title = findTitleAbove(tailEntries, numbered.firstIdx, cleanLines);
      let kind = 'approval';
      let questions;
      let multiSelect = numbered.isMultiSelect || false;
      let plan;
      let toolCallId = null;
      let navMode = 'digits';

      if (pendingToolItem?.tool?.kind === 'question') {
        kind = 'question';
        toolCallId = pendingToolItem.id;
        questions = Array.isArray(pendingToolItem.tool.input?.questions) ? pendingToolItem.tool.input.questions : undefined;
        if (questions && questions[0]?.multiSelect) multiSelect = true;
      } else if (pendingToolItem?.tool?.kind === 'plan') {
        kind = 'plan';
        toolCallId = pendingToolItem.id;
        plan = typeof pendingToolItem.tool.input?.plan === 'string' ? pendingToolItem.tool.input.plan : undefined;
      } else if (/Yes,\s*I trust this folder|Do you trust/i.test(tailText)) {
        kind = 'trust';
      } else if (/Ready to code\?|Here is (?:Claude's )?plan:|Tell Claude what to change/i.test(tailText)) {
        kind = 'plan';
      } else if (multiSelect || /Type something\.?/i.test(numbered.options.map(o => o.label).join('\n')) || /Tab\/Arrow keys/i.test(hint)) {
        kind = 'question';
      } else if (
        OVERLAY_TITLE_RE.test(title) ||
        /\b(?:enter\s+select\s*·\s*esc\s+back|↑\/↓ to navigate.*Esc to (?:cancel|close))\b/i.test(hint) ||
        (readScreenResult?.uiOverlay && !/Do you want|Allow|Approve|Proceed|edit/i.test(title))
      ) {
        kind = 'overlay';
        navMode = 'arrows';
      } else if (pendingToolItem) {
        toolCallId = pendingToolItem.id;
      }

      // Enrich AskUserQuestion descriptions from pendingToolItem if missing
      if (kind === 'question' && questions?.length) {
        const activeQ = questions.find(q => q?.question && tailText.includes(q.question)) || questions[0];
        if (activeQ && Array.isArray(activeQ.options)) {
          for (const opt of numbered.options) {
            if (!opt.description) {
              const matched = activeQ.options.find(qOpt => qOpt?.label && opt.label.toLowerCase() === String(qOpt.label).toLowerCase());
              if (matched?.description) opt.description = String(matched.description);
            }
          }
        }
      }

      if (kind === 'question' && multiSelect) navMode = 'digits';
      if (kind === 'plan' && !plan) {
        plan = extractPlanFromScreen(rawScreenText) || undefined;
      }

      const lines = cleanLines.slice(-16);
      return {
        kind,
        title: title || (kind === 'plan' ? 'Ready to code?' : kind === 'question' ? 'Question' : kind === 'overlay' ? 'Menu' : 'Confirm action'),
        options: numbered.options,
        selected: numbered.selected,
        navMode,
        hint,
        lines,
        toolCallId,
        ...(questions ? { questions } : {}),
        ...(multiSelect ? { multiSelect: true } : {}),
        ...(numbered.hasSubmitRow ? { hasSubmitRow: true } : {}),
        ...(plan ? { plan } : {}),
        sig: sha1(lines.join('\n'))
      };
    }
  }

  // 3. Trust screen (unnumbered or with explicit "Yes, I trust this folder")
  if (/Yes,\s*I trust this folder/i.test(tailText)) {
    const cursorMenu = parseUnnumberedCursorMenu(tailEntries);
    const title = cursorMenu
      ? findTitleAbove(tailEntries, cursorMenu.firstIdx, cleanLines)
      : 'Do you trust the files in this folder?';
    const hint = cursorMenu ? findHintBelow(tailEntries, cursorMenu.lastIdx) : 'Enter to confirm · Esc to cancel';
    const lines = cleanLines.slice(-16);
    const options = cursorMenu ? cursorMenu.options : [
      { key: '1', label: 'Yes, I trust this folder', selected: true },
      { key: '2', label: 'No, exit' }
    ];
    return {
      kind: 'trust',
      title: /Accessing workspace/i.test(title) ? 'Do you trust this workspace folder?' : title,
      options,
      selected: cursorMenu ? cursorMenu.selected : 0,
      navMode: 'arrows',
      hint,
      lines,
      toolCallId: null,
      sig: sha1(lines.join('\n'))
    };
  }

  // 4. Yes/No prompt at end of screen
  const ynLine = last8Lines.findLast(l => /(?:\[y\/n\]|\(y\/n\)|\[Y\/n\]|\[y\/N\])\s*:?\s*$/i.test(l));
  if (ynLine && (readScreenResult?.input || /\?\s*(?:\[y\/n\]|\(y\/n\)|\[Y\/n\]|\[y\/N\])\s*:?\s*$/i.test(ynLine))) {
    const lines = cleanLines.slice(-16);
    const defaultNo = /\[y\/N\]\s*:?\s*$/.test(ynLine);
    return {
      kind: 'yesno',
      title: ynLine.replace(/\s*(?:\[y\/n\]|\(y\/n\)|\[Y\/n\]|\[y\/N\])\s*:?\s*$/i, '').trim() || ynLine,
      options: [
        { key: 'y', label: 'Yes', ...(!defaultNo ? { selected: true } : {}) },
        { key: 'n', label: 'No', ...(defaultNo ? { selected: true } : {}) }
      ],
      selected: defaultNo ? 1 : 0,
      navMode: 'yn',
      hint: '(y/n)',
      lines,
      toolCallId: pendingToolItem?.id || null,
      sig: sha1(lines.join('\n'))
    };
  }

  // 5. Generic Overlay (/model, /usage, /config, OpenCode model modal, Switch Model)
  const overlayTitle = cleanLines.find(l => OVERLAY_TITLE_RE.test(l)) || '';
  const hasOverlayHint = /\b(?:↑\/↓|←\/→|pgup\/pgdown|esc\s+(?:close|go back|to close|to discard|to exit)|ctrl\+a)\b/i.test(tailText) ||
    (/(?:^|\s)Select model\s+esc$/i.test(tailText));
  if (readScreenResult?.uiOverlay || (hasOverlayHint && !/shift\+tab\s+to\s+cycle/i.test(tailText)) || (overlayTitle && /\besc\b/i.test(tailText))) {
    const cursorMenu = parseUnnumberedCursorMenu(tailEntries);
    const voiceNow = parseVoiceState(rawScreenText);
    if (!overlayTitle && !cursorMenu && (VOICE_STATUS_RE.test(tailText) || voiceNow?.active)) {
      return null;
    }
    const lines = cleanLines.slice(-16);
    const hint = findHintBelow(tailEntries, cursorMenu ? cursorMenu.lastIdx : tailEntries.length - 2) ||
      cleanLines.findLast(l => HINT_LINE_RE.test(l)) ||
      'Esc to close';
    return {
      kind: 'overlay',
      title: overlayTitle || (cursorMenu ? findTitleAbove(tailEntries, cursorMenu.firstIdx, cleanLines) : '') || cleanLines[0] || 'Menu',
      options: cursorMenu ? cursorMenu.options : [],
      selected: cursorMenu ? cursorMenu.selected : 0,
      navMode: 'arrows',
      hint,
      lines,
      toolCallId: null,
      sig: sha1(lines.join('\n'))
    };
  }

  // 6. Unnumbered approval / question dialog if readScreenResult.input is explicitly true
  if (readScreenResult?.input) {
    const cursorMenu = parseUnnumberedCursorMenu(tailEntries);
    const title = (cursorMenu ? findTitleAbove(tailEntries, cursorMenu.firstIdx, cleanLines) : '') ||
      cleanLines.findLast(l => TITLE_RE.test(l)) ||
      cleanLines[cleanLines.length - 1] ||
      'Input required';
    const lines = cleanLines.slice(-16);
    return {
      kind: pendingToolItem?.tool?.kind === 'plan' ? 'plan'
        : pendingToolItem?.tool?.kind === 'question' ? 'question'
          : 'approval',
      title,
      options: cursorMenu ? cursorMenu.options : [],
      selected: cursorMenu ? cursorMenu.selected : 0,
      navMode: cursorMenu ? 'arrows' : 'digits',
      hint: cursorMenu ? findHintBelow(tailEntries, cursorMenu.lastIdx) : '',
      lines,
      toolCallId: pendingToolItem?.id || null,
      sig: sha1(lines.join('\n'))
    };
  }

  return null;
}

const ALLOWED_ANSWER_KEYS = new Set([
  'up', 'down', 'left', 'right', 'enter', 'escape', 'tab', 'shift-tab', 'space'
]);

export function buildAnswerPlan(fresh, body = {}) {
  const b = body && typeof body === 'object' ? body : {};
  const sig = typeof b.sig === 'string' ? b.sig.trim() : '';
  if (!fresh || !sig || fresh.sig !== sig) {
    return { conflict: true, interaction: fresh || null };
  }

  const steps = [];
  let chosenLabel = '';
  let chosenOption = null;
  let shouldLog = false;

  if (Array.isArray(b.keys) && b.keys.length > 0) {
    if (b.keys.length > 16) {
      return { error: 400, message: 'Zu viele Tasten in einer Anfrage.' };
    }
    for (let i = 0; i < b.keys.length; i++) {
      const k = String(b.keys[i] || '').trim().toLowerCase();
      if (!ALLOWED_ANSWER_KEYS.has(k)) {
        return { error: 400, message: 'Nicht erlaubte Taste.' };
      }
      if (i > 0) steps.push({ type: 'delay', ms: 40 });
      if (k === 'space') steps.push({ type: 'input', data: ' ' });
      else steps.push({ type: 'key', key: k });
    }
    chosenLabel = b.keys.join('+');
    if (typeof b.text === 'string' && b.text.length > 0) {
      if (b.text.includes('\0') || Buffer.byteLength(b.text) > 512 * 1024) {
        return { error: 400, message: 'Ungültiger Text.' };
      }
      steps.push({ type: 'delay', ms: 100 }, { type: 'paste', text: b.text }, { type: 'delay', ms: 60 }, { type: 'key', key: 'enter' });
      chosenLabel = b.text.slice(0, 60);
      shouldLog = true;
    } else if (b.keys.includes('enter') || (fresh.kind !== 'overlay' && b.keys.includes('escape'))) {
      shouldLog = true;
    }
    return { conflict: false, steps, option: chosenOption, label: chosenLabel, shouldLog };
  }

  if (b.option === undefined || b.option === null || String(b.option).trim() === '') {
    return { error: 400, message: 'Auswahl fehlt.' };
  }

  const optStr = String(b.option).trim();
  chosenOption = optStr;
  shouldLog = true;

  if (fresh.navMode === 'yn' || fresh.kind === 'yesno') {
    if (!/^[yn]$/i.test(optStr)) {
      return { error: 400, message: 'Nur y oder n erlaubt.' };
    }
    const ch = optStr.toLowerCase();
    const matched = fresh.options?.find(o => String(o.key).toLowerCase() === ch);
    chosenLabel = matched?.label || (ch === 'y' ? 'Yes' : 'No');
    steps.push({ type: 'input', data: ch });
    if (fresh.kind === 'yesno') {
      steps.push({ type: 'delay', ms: 40 }, { type: 'key', key: 'enter' });
    }
  } else {
    if (!/^[1-9]$/.test(optStr)) {
      return { error: 400, message: 'Nur Ziffern 1–9 erlaubt.' };
    }
    const idx = Number(optStr) - 1;
    if (Array.isArray(fresh.options) && fresh.options.length > 0 && idx >= fresh.options.length) {
      return { error: 400, message: 'Auswahl außerhalb des gültigen Bereichs.' };
    }
    const matched = fresh.options?.[idx];
    chosenLabel = matched?.label || optStr;
    const useArrows = b.navMode === 'arrows' || fresh.navMode === 'arrows';

    if (useArrows) {
      const cur = Number.isInteger(fresh.selected) ? fresh.selected : 0;
      const diff = idx - cur;
      const dir = diff > 0 ? 'down' : 'up';
      for (let i = 0; i < Math.abs(diff); i++) {
        if (i > 0) steps.push({ type: 'delay', ms: 35 });
        steps.push({ type: 'key', key: dir });
      }
      if (diff !== 0) steps.push({ type: 'delay', ms: 45 });
      steps.push({ type: 'key', key: 'enter' });
    } else {
      steps.push({ type: 'input', data: optStr });
      if (b.submitEnter) {
        steps.push({ type: 'delay', ms: 60 }, { type: 'key', key: 'enter' });
      }
    }
  }

  if (typeof b.text === 'string' && b.text.length > 0) {
    if (b.text.includes('\0') || Buffer.byteLength(b.text) > 512 * 1024) {
      return { error: 400, message: 'Ungültiger Text.' };
    }
    steps.push({ type: 'delay', ms: 140 }, { type: 'paste', text: b.text }, { type: 'delay', ms: 60 }, { type: 'key', key: 'enter' });
    chosenLabel = `${chosenLabel}: ${b.text.trim().slice(0, 60)}`;
  }

  return { conflict: false, steps, option: chosenOption, label: chosenLabel, shouldLog };
}

