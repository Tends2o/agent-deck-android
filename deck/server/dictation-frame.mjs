// Liest den Bildschirm von Claude Code: Eingabefeld, Diktat-Zustand, Hinweise.
// Reine Funktionen ohne Seiteneffekte, damit sie mit aufgezeichneten Bildern prüfbar sind.

const RULE_RE = /^─{10,}/;
const LEVEL_RE = /[▁▂▃▄▅▆▇█]$/;
const PROMPT_RE = /^[❯›>!#]([\s\u00a0]|$)/;

const FOOTER_PHASES = [
  ['warmup', /\bkeep holding(?:…|\.\.\.)/i],
  ['listening', /\blistening(?:…|\.\.\.)/i],
  ['transcribing', /\btranscribing(?:…|\.\.\.)/i]
];

// Meldungen von Claude Code zum Diktat → eigene, stabile Fehlerkennungen.
const NOTICE_CODES = [
  ['paused', /failing repeatedly|has been paused/i],
  [
    'login',
    /needs? a Claude\.ai account|needs? a Claude subscription|couldn'?t read your Claude\.ai sign-?in|isn'?t available with|please (?:run )?\/login|not logged in/i
  ],
  ['recorder', /needs SoX|no audio (?:recording )?tool|SoX (?:is )?not found|install sox/i],
  [
    'mic',
    /couldn'?t start recording|microphone access is denied|microphone (?:is )?(?:not available|unavailable)|could not (?:open|access) (?:the )?microphone/i
  ],
  ['silence', /no speech (?:was )?detected|no audio detected/i],
  [
    'network',
    /voice stream error|voice connection failed|lost the (?:voice )?connection|couldn'?t connect to (?:the )?(?:voice|speech)|connection failed/i
  ]
];

export function noticeCode(text) {
  const s = String(text || '');
  for (const [code, re] of NOTICE_CODES) if (re.test(s)) return code;
  return null;
}

/** Fügt umgebrochene Eingabezeilen wieder zu einem Text zusammen. */
function joinPromptLines(lines, width) {
  let out = '';
  lines.forEach((line, i) => {
    let part = i === 0 ? line.replace(PROMPT_RE, '') : line.replace(/^ {2}/, '');
    part = part.replace(/\u00a0/g, ' ');
    if (!i) {
      out = part;
      return;
    }
    const prev = lines[i - 1];
    // Zeile war (fast) voll → weicher Umbruch. Sonst hat jemand bewusst eine neue Zeile begonnen.
    const soft = !width || prev.length >= Math.max(20, width - 40);
    out = out.replace(/\s+$/, '') + (soft ? ' ' : '\n') + part;
  });
  return out;
}

/**
 * Zerlegt eine Bildschirmaufnahme (Zeilen aus `capture-pane -p`).
 * `ok` ist nur wahr, wenn das Eingabefeld vollständig zu sehen ist; halb gezeichnete Bilder
 * und Dialoge liefern `ok: false`.
 */
export function parseClaudeFrame(rawLines, { width = 0 } = {}) {
  const lines = (Array.isArray(rawLines) ? rawLines : String(rawLines || '').split('\n')).map(l => String(l).replace(/\s+$/, ''));
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  const rules = [];
  for (let i = 0; i < lines.length; i++) if (RULE_RE.test(lines[i])) rules.push(i);
  const none = { ok: false, phase: 'none', text: '', level: 0, notice: null, footer: '', placeholder: false };
  if (rules.length < 2) return { ...none, notice: noticeCode(lines.slice(-8).join('\n')) };
  const bottom = rules[rules.length - 1];
  const top = rules[rules.length - 2];
  const box = lines.slice(top + 1, bottom);
  const footerLines = lines.slice(bottom + 1);
  const footer = footerLines.join('\n');
  // Dialoge zeichnen ebenfalls Linien, aber ohne Eingabezeichen am Anfang der ersten Zeile.
  if (!box.length || !PROMPT_RE.test(box[0])) return { ...none, footer, notice: noticeCode(footer) };
  if (!footerLines.some(l => l.trim())) return { ...none, footer };

  let phase = 'idle';
  for (const [name, re] of FOOTER_PHASES) if (re.test(footer)) phase = name;

  let text = joinPromptLines(box, width);
  let level = 0;
  if (phase === 'listening' || phase === 'transcribing') {
    const m = text.match(LEVEL_RE);
    if (m) {
      level = '▁▂▃▄▅▆▇█'.indexOf(m[0]) + 1;
      text = text.slice(0, -1);
    }
  }
  const placeholder = phase !== 'listening' && /^Try "/.test(text.trim());
  if (placeholder) text = '';
  const above = lines.slice(Math.max(0, top - 4), top).join('\n');
  return {
    ok: true,
    phase,
    text: text.replace(/\s+$/, ''),
    rawText: text,
    level,
    notice: noticeCode(footer) || noticeCode(above),
    footer,
    placeholder
  };
}

/** Vertrauensfrage beim allerersten Start in einem neuen Ordner. */
export function parseTrustDialog(rawLines) {
  const lines = (Array.isArray(rawLines) ? rawLines : String(rawLines || '').split('\n')).map(l => String(l).trim());
  const yes = lines.findIndex(l => /yes,?\s+I trust this folder/i.test(l));
  if (yes < 0) return null;
  return { selected: /^[❯›>]/.test(lines[yes]) };
}

/** Anmeldung fehlt: der Helfer zeigt statt der Eingabe die Einrichtung. */
export function looksLikeLogin(rawLines) {
  const s = Array.isArray(rawLines) ? rawLines.join('\n') : String(rawLines || '');
  return /select login method|claude account with subscription|paste code here|please run \/login|Invalid API key|OAuth (?:token|account)/i.test(
    s
  );
}

/** Der Teil von `now`, der gegenüber `base` neu hinzugekommen ist (Diktat fügt an der Schreibmarke ein). */
export function insertedText(base, now) {
  const a = String(base || '');
  const b = String(now || '');
  if (!a) return b.trim();
  let start = 0;
  const maxStart = Math.min(a.length, b.length);
  while (start < maxStart && a[start] === b[start]) start++;
  let end = 0;
  const maxEnd = Math.min(a.length - start, b.length - start);
  while (end < maxEnd && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return b.slice(start, b.length - end).trim();
}

/** Hängt Diktat-Abschnitte sauber aneinander. */
export function joinSegments(parts) {
  let out = '';
  for (const raw of parts) {
    const part = String(raw || '').trim();
    if (!part) continue;
    if (!out) out = part;
    else out += (/^[.,!?;:)\]}…]/.test(part) ? '' : ' ') + part;
  }
  return out;
}
