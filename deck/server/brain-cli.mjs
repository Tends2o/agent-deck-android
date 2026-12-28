#!/usr/bin/env node
// deck-brain: dasselbe Verzeichnis für Agenten im Terminal. Braucht weder Server noch Schlüssel.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const BEGIN = '<!-- agent-deck:brain -->',
  END = '<!-- /agent-deck:brain -->';
const HINT = `${BEGIN}
## Shared memory (\`deck-brain\`)
Earlier sessions of all agents, notes and project documents on this phone are searchable.
- \`deck-brain search <words>\` finds them, \`deck-brain show <id>\` reads one.
- \`deck-brain note "<title>" < text.md\` saves something worth keeping for every agent.
${END}`;

/** Hinweis in den gemeinsamen Anweisungen setzen oder entfernen. Alles andere bleibt unberührt. */
export function setAgentsHint(home, on) {
  const file = path.join(home, '.config', 'agent-deck', 'AGENTS.md');
  let cur;
  try {
    cur = fs.readFileSync(file, 'utf8');
  } catch {
    if (!on) return false;
    cur = '';
  }
  const a = cur.indexOf(BEGIN),
    b = cur.indexOf(END);
  const without =
    a >= 0 && b > a ? (cur.slice(0, a).trimEnd() + '\n' + cur.slice(b + END.length).trimStart()).trimEnd() + '\n' : cur;
  const next = on ? (without.trim() ? without.trimEnd() + '\n\n' : '') + HINT + '\n' : without;
  if (next === cur) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', next, { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
  return true;
}

const HELP = `deck-brain — everything your agents did on this phone, searchable

  deck-brain search <words…> [--json]     sessions, files, notes and documents
  deck-brain show <id> [--json]           one entry with its prompts, files or text
  deck-brain note "<title>" [--about "<one line>"] [--link <id>] < text
`;

async function main(argv) {
  const json = argv.includes('--json'),
    args = argv.filter(a => a !== '--json'),
    [cmd, ...rest] = args;
  const out = s => process.stdout.write(s + '\n');
  if (!cmd || cmd === 'help' || cmd === '--help') {
    out(HELP);
    return 0;
  }
  const { createBrain } = await import('./brain.mjs');
  const brain = createBrain({ state: process.env.DECK_STATE || path.join(os.homedir(), '.agent-deck') });
  if (!(await brain.open())) {
    process.stderr.write('Nothing indexed yet. Open the brain in Agent Deck once.\n');
    return 1;
  }
  const day = t => new Date(t).toISOString().slice(0, 10);
  if (cmd === 'search') {
    const hits = brain.search(rest.join(' '), 20);
    if (json) {
      out(JSON.stringify(hits));
      return 0;
    }
    if (!hits.length) out('No match.');
    for (const h of hits) {
      const n = brain.node(h.id);
      out(`${h.id}\n  ${n.type}${n.agent ? ' (' + n.agent + ')' : ''}, ${day(n.last)}: ${n.label}\n  ${h.snippet.join('')}`);
    }
    return 0;
  }
  if (cmd === 'show') {
    const n = brain.node(rest[0]);
    if (!n) {
      process.stderr.write('Unknown id.\n');
      return 1;
    }
    if (json) {
      out(JSON.stringify(n));
      return 0;
    }
    out(`${n.label}\n${n.type}${n.agent ? ', ' + n.agent : ''}, last used ${day(n.last)}${n.path ? '\n' + n.path : ''}\n`);
    if (n.text) out(n.text);
    for (const p of n.prompts || []) out(`[${day(p.time)}] user: ${p.text}${p.answer ? '\n  answer: ' + p.answer : ''}\n`);
    if (n.files?.length) out('Files:\n' + n.files.map(f => `  ${f.id} ${f.label}${f.written ? ' (changed)' : ''}`).join('\n'));
    if (n.sessions?.length) out('Sessions:\n' + n.sessions.map(s => `  ${s.id} ${s.label}`).join('\n'));
    return 0;
  }
  if (cmd === 'note') {
    const opt = k => {
      const i = rest.indexOf(k);
      return i < 0 ? '' : rest.splice(i, 2)[1] || '';
    };
    const link = opt('--link'),
      about = opt('--about');
    let text = '';
    for await (const c of process.stdin) text += c;
    const r = await brain.putNote({ title: rest.join(' '), description: about, body: text });
    if (!r.ok) {
      process.stderr.write('A note needs a title and text on standard input.\n');
      return 1;
    }
    if (link) await brain.connect(r.id, link);
    out('Saved: ' + r.id);
    return 0;
  }
  process.stderr.write(HELP);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
