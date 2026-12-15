#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const STATE_DIR = process.env.DECK_STATE || path.join(os.homedir(), '.agent-deck');
const SOCK = process.env.DECK_BROWSER_SOCK || path.join(STATE_DIR, 'browser.sock');

function fail(message, code = 1) {
  process.stderr.write(String(message || 'Fehler') + '\n');
  process.exit(code);
}

function printHelp() {
  process.stdout.write(`deck-browser — Live-Browser-Steuerung für Agent Deck

Verwendung:
  deck-browser status
  deck-browser start [--mobile|--desktop]
  deck-browser goto <url> [--wait load|dom|idle]
  deck-browser snapshot [--max N] [--text N] [--all] [--json]
  deck-browser click <ref|selector> [--double]
  deck-browser click --x <N> --y <N> [--double]
  deck-browser type <ref|selector> <text> [--clear] [--submit]
  deck-browser select <ref|selector> <value-or-label>
  deck-browser key <KeyName>
  deck-browser scroll <down|up|top|bottom|px>
  deck-browser wait <ms>
  deck-browser wait-for <selector-or-text> [--timeout ms]
  deck-browser back | forward | reload
  deck-browser tabs | newtab [url] | switchtab <id|index> | closetab [id|index]
  deck-browser mode <mobile|desktop>
  deck-browser screenshot [pfad] [--full]
  deck-browser eval <js>
  deck-browser handoff <grund> [--no-wait] [--timeout sek]
  deck-browser stop | close | help

Exit-Codes:
  0   Erfolg
  42  ABORTED_BY_USER (Nutzer hat STOPP ausgelöst oder übernommen)
  43  CHECKOUT_BLOCKED (Finaler Kaufbutton blockiert -> handoff nutzen)
  1   Sonstiger Fehler
`);
}

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq >= 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const boolFlags = new Set(['mobile', 'desktop', 'all', 'json', 'double', 'clear', 'submit', 'full', 'no-wait']);
        if (!boolFlags.has(key) && i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
          flags[key] = argv[++i];
        } else {
          flags[key] = true;
        }
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function requestSocket(method, reqPath, bodyObj = null, timeoutMs = 920000) {
  if (!fs.existsSync(SOCK)) {
    fail('Browser-Socket nicht gefunden (' + SOCK + '). Ist der Agent-Deck-Server aktiv?', 1);
  }
  const payload = bodyObj !== null ? JSON.stringify(bodyObj) : null;
  return new Promise((resolve, reject) => {
    const req = http.request({
      socketPath: SOCK,
      path: reqPath,
      method,
      headers: payload !== null ? {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      } : {}
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let data;
        try { data = JSON.parse(raw); } catch {
          return reject(new Error(`Ungültige Server-Antwort (HTTP ${res.statusCode}): ${raw.slice(0, 200)}`));
        }
        if (res.statusCode >= 400 || data?.ok === false) {
          const err = new Error(data?.error || `HTTP ${res.statusCode}`);
          err.code = data?.code || 'ERROR';
          err.status = res.statusCode;
          return reject(err);
        }
        resolve(data);
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('Zeitüberschreitung bei Browser-Anfrage.'));
    });
    req.on('error', err => {
      if (err.code === 'ECONNREFUSED' || err.code === 'ENOENT') {
        reject(new Error('Agent-Deck-Browser-Dienst nicht erreichbar (' + SOCK + '). Bitte Agent Deck starten.'));
      } else {
        reject(err);
      }
    });
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function formatSnapshot(snap) {
  const lines = [];
  lines.push(`URL: ${snap.url}`);
  if (snap.title) lines.push(`Titel: ${snap.title}`);
  lines.push(`Modus: ${snap.mode} (${snap.viewport?.width}x${snap.viewport?.height}) | Scroll: ${snap.scroll?.y || 0}/${snap.scroll?.height || 0}px`);
  if (snap.captchaHint) {
    lines.push('WARNUNG: Mögliche Bot-/CAPTCHA-/Prüfungsseite erkannt -> bitte deck-browser handoff nutzen!');
  }
  lines.push('');
  lines.push(`Interaktive Elemente (${snap.elements?.length || 0} von ${snap.totalFound || 0}):`);
  for (const el of snap.elements || []) {
    const label = el.label || el.text || el.placeholder || el.href || '';
    const bits = [el.tag];
    if (el.type) bits.push(el.type);
    if (el.role && el.role !== el.tag) bits.push(`role=${el.role}`);
    if (el.value) bits.push(`val="${el.value}"`);
    if (el.checked !== undefined) bits.push(el.checked ? 'checked' : 'unchecked');
    if (el.disabled) bits.push('disabled');
    if (!el.inView) bits.push('offscreen');
    lines.push(`  [${el.ref}] (${bits.join(', ')}) ${label ? JSON.stringify(label) : ''}${el.href && label !== el.href ? ' -> ' + el.href : ''}`);
  }
  if (snap.text) {
    lines.push('');
    lines.push('Seitentext:');
    lines.push(snap.text);
  }
  return lines.join('\n');
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  const { pos, flags } = parseArgs(rest);

  if (cmd === 'status') {
    const st = await requestSocket('GET', '/status');
    process.stdout.write(JSON.stringify(st, null, 2) + '\n');
    return;
  }
  if (cmd === 'start') {
    const mode = flags.desktop ? 'desktop' : flags.mobile ? 'mobile' : undefined;
    const st = await requestSocket('POST', '/start', { mode });
    process.stdout.write(JSON.stringify(st, null, 2) + '\n');
    return;
  }
  if (cmd === 'goto') {
    if (!pos[0]) fail('Verwendung: deck-browser goto <url> [--wait load|dom|idle]');
    const res = await requestSocket('POST', '/goto', { url: pos[0], wait: flags.wait || 'load' });
    process.stdout.write(`${res.url} (${res.title || 'ohne Titel'})\n`);
    return;
  }
  if (cmd === 'snapshot') {
    const res = await requestSocket('POST', '/snapshot', {
      maxElements: flags.max ? Number(flags.max) : undefined,
      maxText: flags.text ? Number(flags.text) : undefined,
      all: !!flags.all
    });
    process.stdout.write((flags.json ? JSON.stringify(res, null, 2) : formatSnapshot(res)) + '\n');
    return;
  }
  if (cmd === 'click') {
    const hasCoords = flags.x !== undefined && flags.y !== undefined;
    if (!pos[0] && !hasCoords) fail('Verwendung: deck-browser click <ref|selector> | --x N --y N [--double]');
    const res = await requestSocket('POST', '/click', {
      target: pos[0] || '',
      x: flags.x !== undefined ? Number(flags.x) : null,
      y: flags.y !== undefined ? Number(flags.y) : null,
      double: !!flags.double
    });
    process.stdout.write(`Geklickt: ${res.clicked} (${res.x},${res.y}) -> ${res.url}\n`);
    return;
  }
  if (cmd === 'type') {
    if (pos.length < 2) fail('Verwendung: deck-browser type <ref|selector> <text> [--clear] [--submit]');
    const target = pos[0];
    const text = pos.slice(1).join(' ');
    const res = await requestSocket('POST', '/type', {
      target,
      text,
      clear: !!flags.clear,
      submit: !!flags.submit
    });
    process.stdout.write(`Eingabe in ${target} -> ${res.url}\n`);
    return;
  }
  if (cmd === 'select') {
    if (pos.length < 2) fail('Verwendung: deck-browser select <ref|selector> <value-or-label>');
    const res = await requestSocket('POST', '/select', { target: pos[0], value: pos.slice(1).join(' ') });
    process.stdout.write(`Gewählt: ${res.label} (${res.value})\n`);
    return;
  }
  if (cmd === 'key') {
    if (!pos[0]) fail('Verwendung: deck-browser key <KeyName>');
    const res = await requestSocket('POST', '/key', { key: pos[0] });
    process.stdout.write(`Taste gesendet: ${res.key}\n`);
    return;
  }
  if (cmd === 'scroll') {
    const dir = pos[0] || 'down';
    const res = await requestSocket('POST', '/scroll', { direction: dir });
    process.stdout.write(`Gescrollt (${dir}) -> ${res.url}\n`);
    return;
  }
  if (cmd === 'wait') {
    const ms = Number(pos[0] ?? 500);
    await requestSocket('POST', '/wait', { ms });
    process.stdout.write(`Gewartet: ${ms}ms\n`);
    return;
  }
  if (cmd === 'wait-for') {
    if (!pos[0]) fail('Verwendung: deck-browser wait-for <selector-or-text> [--timeout ms]');
    const res = await requestSocket('POST', '/wait-for', {
      query: pos.join(' '),
      timeoutMs: flags.timeout ? Number(flags.timeout) : undefined
    });
    process.stdout.write(`Gefunden (${res.matched}): ${res.query}\n`);
    return;
  }
  if (cmd === 'back' || cmd === 'forward' || cmd === 'reload') {
    const res = await requestSocket('POST', '/nav', { action: cmd });
    process.stdout.write(res.ok ? `${cmd}: ${res.url}\n` : `${res.reason}\n`);
    return;
  }
  if (cmd === 'mode') {
    if (!pos[0]) fail('Verwendung: deck-browser mode <mobile|desktop>');
    const res = await requestSocket('POST', '/mode', { mode: pos[0] });
    process.stdout.write(`Modus: ${res.mode} (${res.viewport.width}x${res.viewport.height})\n`);
    return;
  }
  if (cmd === 'tabs') {
    const res = await requestSocket('GET', '/tabs');
    for (const t of res.tabs || []) {
      process.stdout.write(`${t.active ? '*' : ' '} [${t.index}] ${t.id} | ${t.title || '(ohne Titel)'} | ${t.url}\n`);
    }
    return;
  }
  if (cmd === 'newtab') {
    const res = await requestSocket('POST', '/tabs/new', { url: pos[0] || 'about:blank' });
    process.stdout.write(`Neuer Tab [${res.tabId}]: ${res.url}\n`);
    return;
  }
  if (cmd === 'switchtab') {
    if (!pos[0]) fail('Verwendung: deck-browser switchtab <id|index>');
    const res = await requestSocket('POST', '/tabs/switch', { target: pos[0] });
    process.stdout.write(`Aktiver Tab [${res.tabId}]: ${res.url}\n`);
    return;
  }
  if (cmd === 'closetab') {
    const res = await requestSocket('POST', '/tabs/close', { target: pos[0] || '' });
    process.stdout.write(`Tab geschlossen, aktiv: [${res.tabId}]\n`);
    return;
  }
  if (cmd === 'screenshot') {
    const defaultDir = process.env.TMPDIR || os.tmpdir();
    const outPath = pos[0] || path.join(defaultDir, 'deck-browser-shot.jpg');
    const format = outPath.toLowerCase().endsWith('.png') ? 'png' : 'jpeg';
    const res = await requestSocket('POST', '/screenshot', { format, fullPage: !!flags.full });
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(outPath, Buffer.from(res.data, 'base64'));
    process.stdout.write(path.resolve(outPath) + '\n');
    return;
  }
  if (cmd === 'eval') {
    if (!pos.length) fail('Verwendung: deck-browser eval <js>');
    const res = await requestSocket('POST', '/eval', { expression: pos.join(' ') });
    process.stdout.write(JSON.stringify(res.value, null, 2) + '\n');
    return;
  }
  if (cmd === 'handoff') {
    if (!pos.length) fail('Verwendung: deck-browser handoff <grund> [--no-wait] [--timeout sek]');
    const timeoutSec = flags.timeout ? Number(flags.timeout) : 300;
    const res = await requestSocket('POST', '/handoff', {
      reason: pos.join(' '),
      wait: !flags['no-wait'],
      timeoutMs: timeoutSec * 1000
    });
    process.stdout.write(res.resumed ? 'Freigabe durch Nutzer erhalten.\n' : `Übergabe gesendet: ${res.handoffReason}\n`);
    return;
  }
  if (cmd === 'stop') {
    await requestSocket('POST', '/stop', {});
    process.stdout.write('Browser-Steuerung gestoppt.\n');
    return;
  }
  if (cmd === 'close') {
    await requestSocket('POST', '/close', {});
    process.stdout.write('Browser beendet.\n');
    return;
  }

  fail(`Unbekannter Befehl "${cmd}". Siehe: deck-browser help`, 1);
}

main().catch(err => {
  if (err?.code === 'ABORTED_BY_USER') fail(err.message, 42);
  if (err?.code === 'CHECKOUT_BLOCKED') fail(err.message, 43);
  fail(err?.message || String(err), 1);
});
