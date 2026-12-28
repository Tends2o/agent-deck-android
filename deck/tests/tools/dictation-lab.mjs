// Prüfstand für das Diktat mit echtem Claude Code: Sprache kommt aus einer Datei statt vom Mikrofon.
//   node dictation-lab.mjs --bin <Ordner mit arecord> --work <Arbeitsordner> [--lang de] [--runs 3] [--cold] datei.raw …
// Kein normaler Test (braucht Anmeldung und Netz), deshalb nicht Teil von `npm test`.
import fs from 'node:fs';
import path from 'node:path';
import { FakeMic } from './fake-mic.mjs';
import { DictationCore } from '../../server/dictation-core.mjs';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf('--' + name);
  return i < 0 ? def : args.splice(i, 2)[1];
};
const flag = name => {
  const i = args.indexOf('--' + name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
};
const bin = path.resolve(opt('bin', '.'));
const work = path.resolve(opt('work', '.'));
const lang = opt('lang', 'de');
const runs = Number(opt('runs', '1'));
const stopAfter = Number(opt('stop-after', '0'));
const cold = flag('cold');
const noLead = flag('no-lead');
const frames = flag('frames');
const verbose = flag('verbose');
const PREFIX = process.env.PREFIX;

const mic = new FakeMic(path.join(work, 'run', 'mic.sock'), { lead: !noLead });
await mic.listen();

let onEvent = () => {};
const env = {
  ...process.env,
  PATH: bin + ':' + process.env.PATH,
  AGDECK_NO_UPDATE: '1',
  AGDECK_MIC_SOCK: mic.path,
  AGDECK_MIC_DEBUG: '1',
  TERM: 'xterm-256color',
  COLORTERM: 'truecolor',
  LANG: 'en_US.UTF-8'
};
for (const k of [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'TMUX',
  'TMUX_PANE',
  'ANTHROPIC_API_KEY'
])
  delete env[k];
const core = new DictationCore(
  {
    tmuxBin: PREFIX + '/bin/tmux',
    claudeBin: PREFIX + '/bin/claude',
    scribeSocket: 'decklab-voice',
    scribeConf: new URL('../../server/scribe.tmux.conf', import.meta.url).pathname,
    scribeDir: path.join(work, 'scribe'),
    scribeEnv: env,
    env,
    micSocket: mic.path
  },
  ev => {
    if (ev.ev === 'log' || verbose) console.log('   ·', JSON.stringify(ev));
    onEvent(ev);
  }
);

const sleep = ms => new Promise(r => setTimeout(r, ms));
if (!cold) {
  const t = Date.now();
  await core.handle({ op: 'warm', language: lang });
  console.log(`Helfer bereit nach ${Date.now() - t} ms`);
}
const results = [];
for (const file of args) {
  const audio = fs.readFileSync(file);
  for (let i = 0; i < runs; i++) {
    mic.setAudio(audio);
    mic.log = [];
    const id = `lab-${Date.now()}`;
    const t0 = Date.now();
    const times = {};
    let partials = 0;
    let first = 0;
    const done = new Promise(resolve => {
      onEvent = ev => {
        if (ev.ev !== 'dict' || ev.id !== id) return;
        times[ev.phase] ??= Date.now() - t0;
        if (ev.phase === 'listening' && ev.text) {
          partials++;
          first ||= Date.now() - t0;
        }
        if (frames) console.log(`   ${String(Date.now() - t0).padStart(6)} ${ev.phase.padEnd(10)} ${ev.text.slice(-90)}`);
        if (['done', 'error', 'cancelled'].includes(ev.phase)) resolve(ev);
      };
    });
    // Finger auf dem Knopf: Mikrofon sofort an, Diktat gleichzeitig angefordert.
    mic.arm(id);
    core.handle({ op: 'start', id, language: lang });
    const length = stopAfter || audio.length / 32 + 150;
    await sleep(length);
    const stopAt = Date.now();
    core.handle({ op: 'stop', id });
    const ev = await done;
    const words = ev.text.split(/\s+/).filter(Boolean).length;
    console.log(
      `${path.basename(file)} #${i + 1}: ${ev.phase}${ev.code ? ' ' + ev.code : ''} | zuhören ab ${times.listening} ms, erste Worte ${first} ms, fertig ${Date.now() - stopAt} ms nach dem Loslassen, ${partials} Zwischenstände, ${words} Wörter`
    );
    console.log('   ' + ev.text);
    if (verbose || ev.phase !== 'done')
      console.log('   Mikrofon: ' + mic.log.map(([at, what]) => `${at - t0} ${what}`).join(' | '));
    results.push(ev.text);
    await sleep(400);
  }
}
await core.handle({ op: 'shutdown' });
await mic.close();
const unique = new Set(results);
if (results.length > 1) console.log(unique.size === 1 ? 'Alle Ergebnisse gleich.' : `${unique.size} verschiedene Ergebnisse.`);
process.exit(0);
