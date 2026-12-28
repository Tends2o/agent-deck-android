// Zerlegt entstehenden Text in Häppchen zum Vorlesen. Das erste ist kurz, damit die Stimme früh beginnt;
// danach ist genug Ton im Vorrat und die Häppchen dürfen ganze Sätze sein, was natürlicher klingt.
const END = /[.!?…。！？]["'“”»)]*(?=\s|$)|[。！？]/g,
  SOFT = /[,;:–—、，：；](?=\s|$)|[、，：；]/g;

/** Was man nicht vorliest: Auszeichnungen, Adressen, Quelltext, Bildzeichen. */
export function speakable(s) {
  return String(s)
    .replace(/```[\s\S]*?(```|$)/g, ' … ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/^\s*(?:[-*+•]|#{1,6}|>)\s+/gm, '')
    .replace(/[*_~#|]+/g, '')
    .replace(/\p{Extended_Pictographic}|\u200d|\ufe0f/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const lastEnd = (rx, s, min, max) => {
  const at = 0;
  for (const m of s.matchAll(rx)) {
    const e = m.index + m[0].length;
    if (e < min) continue;
    if (e > max) break;
    return e;
  }
  return at;
};

export function createPhrases({ first = 14, onPhrase }) {
  let buf = '',
    count = 0,
    code = false;
  const out = s => {
    const t = speakable(s);
    if (/[\p{L}\p{N}]/u.test(t)) {
      count++;
      onPhrase(t);
    }
  };
  function next(final) {
    // „z. B.“, „3.“ und Ähnliches sind kein Satzende
    const safe = buf.replace(/\b(?:\p{L}|\d{1,3}|bzw|ca|etc|usw|vgl|Nr|Dr|Mr|Mrs|Ms|St|vs)\./gu, m => m.slice(0, -1) + '\u0001');
    const early = count === 0,
      min = early ? first : 24;
    let cut = lastEnd(END, safe, min, 320);
    if (!cut || (early && cut > 40)) cut = lastEnd(SOFT, safe, early ? first : 90, early ? 44 : 320) || cut;
    if (!cut && buf.length > (early ? 40 : 200)) cut = buf.lastIndexOf(' ', early ? 38 : 190) + 1;
    if (cut && !final && cut === buf.length) return false; // „3.“ könnte noch „3.5“ werden
    if (!cut) return false;
    out(buf.slice(0, cut));
    buf = buf.slice(cut).trimStart();
    return buf.length > 0;
  }
  return {
    push(t) {
      buf += t;
      const fences = (buf.match(/```/g) || []).length;
      code = fences % 2 === 1;
      if (!code) while (next(false));
    },
    end() {
      while (next(true));
      if (buf.trim()) out(buf);
      buf = '';
    },
    get count() {
      return count;
    }
  };
}
