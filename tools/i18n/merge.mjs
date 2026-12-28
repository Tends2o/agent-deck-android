// Texte pflegen: node tools/i18n/merge.mjs <datei.json> – trägt { schlüssel: { en, de, … } } in i18n.js ein.
// `null` statt eines Objekts entfernt den Schlüssel. Fehlt eine der 10 Sprachen, bricht der Lauf ab.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LANGS = ['en', 'de', 'es', 'fr', 'it', 'pt', 'tr', 'ja', 'zh', 'ru'];
const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../deck/app/src/main/assets/i18n.js');
let lines = fs.readFileSync(file, 'utf8').split('\n');
const entries = Object.entries(Object.assign({}, ...process.argv.slice(2).map(f => JSON.parse(fs.readFileSync(f, 'utf8')))));
for (const [key, val] of entries)
  if (val) for (const l of LANGS) if (typeof val[l] !== 'string') throw new Error(`${key}: ${l} fehlt`);
const quote = s => "'" + s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n') + "'";

for (const lang of LANGS) {
  const start = lines.findIndex(l => l === `    ${lang}: {`);
  let end = start + 1;
  while (!/^ {4}\},?$/.test(lines[end])) end++;
  const block = lines.slice(start + 1, end);
  for (const [key, val] of entries) {
    const at = block.findIndex(l => l.startsWith(`      ${key}: `));
    if (!val) {
      if (at >= 0) block.splice(at, 1);
      continue;
    }
    const line = `      ${key}: ${quote(val[lang])},`;
    if (at >= 0) block[at] = line;
    else block.push(line);
  }
  // letzte Zeile ohne Komma, alle davor mit
  for (let i = 0; i < block.length; i++)
    if (/^ {6}\w+: '/.test(block[i])) block[i] = block[i].replace(/,?\s*$/, i === block.length - 1 ? '' : ',');
  lines = [...lines.slice(0, start + 1), ...block, ...lines.slice(end)];
}
fs.writeFileSync(file, lines.join('\n'));
console.log(`${entries.length} Schlüssel in ${LANGS.length} Sprachen eingetragen`);
