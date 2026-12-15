#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const argv = process.argv.slice(2);
function getArg(flag, fallback = '') {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
}

let sessionId = getArg('--session-id', crypto.randomUUID());
const cwd = process.cwd();
const claudeHome = process.env.DECK_CLAUDE_HOME || path.join(os.homedir(), '.claude');
const slug = cwd.replace(/[^a-zA-Z0-9_-]/g, '-') || '-root';
const projectDir = path.join(claudeHome, 'projects', slug);
fs.mkdirSync(projectDir, { recursive: true });
let jsonlPath = path.join(projectDir, sessionId + '.jsonl');

function appendRecord(rec) {
  const full = {
    sessionId,
    cwd,
    timestamp: new Date().toISOString(),
    uuid: rec.uuid || crypto.randomUUID(),
    ...rec
  };
  fs.appendFileSync(jsonlPath, JSON.stringify(full) + '\n');
  return full;
}

// CRC32 + minimal RGB PNG generator (zero dependencies)
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  crcTable[n] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
function makeSolidPng(width, height, r, g, b) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y++) {
    const off = y * rowLen;
    raw[off] = 0; // filter none
    for (let x = 0; x < width; x++) {
      const p = off + 1 + x * 3;
      raw[p] = (r + x) & 0xff;
      raw[p + 1] = (g + y) & 0xff;
      raw[p + 2] = b & 0xff;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

let state = 'idle'; // 'idle' | 'working' | 'dialog' | 'overlay'
let inputLine = '';
let dialogState = null;
let abortTurn = null;
let shotCounter = 0;

function clearAndDraw(lines) {
  process.stdout.write('\x1b[2J\x1b[H' + lines.join('\r\n'));
}

function drawIdle() {
  state = 'idle';
  clearAndDraw([
    `Claude Fake (${sessionId.slice(0, 8)})`,
    '─'.repeat(60),
    `❯ ${inputLine}`,
    '─'.repeat(60),
    '  ? for shortcuts'
  ]);
}

function drawWorking(sec, detail = 'Working') {
  clearAndDraw([
    `Claude Fake (${sessionId.slice(0, 8)})`,
    `● ${detail}`,
    `✻ Working… (${sec}s · esc to interrupt)`,
    '─'.repeat(60)
  ]);
}

function drawDialog(d) {
  const lines = [
    d.title,
    ...d.options.map((o, idx) => `${idx === d.selected ? ' ❯' : '  '} ${idx + 1}. ${o.label}`),
    d.hint || 'Esc to cancel'
  ];
  clearAndDraw(lines);
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function waitForDialogChoice(d) {
  state = d.overlay ? 'overlay' : 'dialog';
  dialogState = d;
  drawDialog(d);
  return new Promise(resolve => {
    dialogState.resolve = resolve;
  });
}

async function runPrompt(prompt) {
  const text = prompt.trim();
  if (!text) { drawIdle(); return; }
  const low = text.toLowerCase();

  if (text === '/clear') {
    sessionId = crypto.randomUUID();
    jsonlPath = path.join(projectDir, sessionId + '.jsonl');
    appendRecord({ type: 'user', message: { role: 'user', content: 'Neu gestartet' } });
    appendRecord({ type: 'assistant', message: { id: 'msg_' + crypto.randomUUID().slice(0, 8), role: 'assistant', model: 'claude-fake-1', content: [{ type: 'text', text: 'Neue Unterhaltung gestartet.' }] } });
    drawIdle();
    return;
  }

  if (low.includes('menue') || text === '/model') {
    const choice = await waitForDialogChoice({
      overlay: true,
      title: 'Select model',
      selected: 0,
      options: [
        { key: '1', label: 'claude-sonnet-4-6' },
        { key: '2', label: 'claude-opus-4-6' },
        { key: '3', label: 'claude-haiku-4-5' }
      ],
      hint: '↑/↓ navigate · Enter select · Esc close'
    });
    if (choice.cancelled) {
      drawIdle();
      return;
    }
    drawIdle();
    return;
  }

  const startedAt = Date.now();
  state = 'working';
  appendRecord({ type: 'user', message: { role: 'user', content: text } });
  const msgId = 'msg_' + crypto.randomUUID().slice(0, 12);
  appendRecord({
    type: 'assistant',
    thinkingDurationMs: 420,
    message: { id: msgId, role: 'assistant', model: 'claude-fake-1', content: [{ type: 'thinking', thinking: 'Analysiere Anfrage: ' + text.slice(0, 60) }] }
  });

  if (low.includes('freigabe')) {
    const callId = 'toolu_' + crypto.randomUUID().slice(0, 12);
    appendRecord({
      type: 'assistant',
      message: { id: msgId, role: 'assistant', model: 'claude-fake-1', content: [{ type: 'tool_use', id: callId, name: 'Bash', input: { command: 'echo "approved-ok"', description: 'Testbefehl ausführen' } }] }
    });
    const choice = await waitForDialogChoice({
      title: 'Do you want to proceed?',
      selected: 0,
      options: [
        { key: '1', label: 'Yes' },
        { key: '2', label: "Yes, and don't ask again for bash commands" },
        { key: '3', label: 'No, and tell Claude what to do differently (esc)' }
      ],
      hint: 'Esc to cancel'
    });
    if (choice.cancelled || choice.key === '3') {
      appendRecord({
        type: 'user',
        toolUseResult: { stdout: '', stderr: 'Abgelehnt', interrupted: true, isImage: false, noOutputExpected: false },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: 'Abgelehnt', is_error: true }] }
      });
      appendRecord({ type: 'assistant', message: { id: msgId + '_2', role: 'assistant', model: 'claude-fake-1', content: [{ type: 'text', text: 'Befehl wurde abgebrochen.' }] } });
    } else {
      appendRecord({
        type: 'user',
        toolUseResult: { stdout: 'approved-ok\n', stderr: '', interrupted: false, isImage: false, noOutputExpected: false },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: 'approved-ok', is_error: false }] }
      });
      appendRecord({ type: 'assistant', message: { id: msgId + '_2', role: 'assistant', model: 'claude-fake-1', content: [{ type: 'text', text: 'Befehl nach Freigabe ausgeführt.' }] } });
    }
    appendRecord({ type: 'system', subtype: 'turn_duration', durationMs: Date.now() - startedAt, messageCount: 3 });
    drawIdle();
    return;
  }

  if (low.includes('frage')) {
    const callId = 'toolu_' + crypto.randomUUID().slice(0, 12);
    appendRecord({
      type: 'assistant',
      message: {
        id: msgId,
        role: 'assistant',
        model: 'claude-fake-1',
        content: [{
          type: 'tool_use',
          id: callId,
          name: 'AskUserQuestion',
          input: {
            questions: [{
              question: 'Welches Farbschema?',
              header: 'Theme',
              options: [
                { label: 'Dunkel', description: 'Klassisch dunkel' },
                { label: 'AMOLED', description: 'Tiefes Schwarz' },
                { label: 'Hell', description: 'Tageslicht' }
              ]
            }]
          }
        }]
      }
    });
    const choice = await waitForDialogChoice({
      title: 'Welches Farbschema?',
      selected: 0,
      options: [
        { key: '1', label: 'Dunkel' },
        { key: '2', label: 'AMOLED' },
        { key: '3', label: 'Hell' }
      ],
      hint: 'Esc to cancel'
    });
    const picked = choice.cancelled ? 'Abgebrochen' : choice.label;
    appendRecord({
      type: 'user',
      toolUseResult: { answers: { Theme: picked } },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: 'Antwort: ' + picked, is_error: !!choice.cancelled }] }
    });
    appendRecord({ type: 'assistant', message: { id: msgId + '_2', role: 'assistant', model: 'claude-fake-1', content: [{ type: 'text', text: `Auswahl übernommen: ${picked}.` }] } });
    appendRecord({ type: 'system', subtype: 'turn_duration', durationMs: Date.now() - startedAt, messageCount: 3 });
    drawIdle();
    return;
  }

  if (low.includes('plan')) {
    const callId = 'toolu_' + crypto.randomUUID().slice(0, 12);
    appendRecord({
      type: 'assistant',
      message: {
        id: msgId,
        role: 'assistant',
        model: 'claude-fake-1',
        content: [{
          type: 'tool_use',
          id: callId,
          name: 'ExitPlanMode',
          input: { plan: '# Implementierungsplan\n\n1. Komponente anlegen\n2. Tests ausführen\n' }
        }]
      }
    });
    const choice = await waitForDialogChoice({
      title: 'Ready to code?',
      selected: 0,
      options: [
        { key: '1', label: 'Yes, bypass permissions' },
        { key: '2', label: 'Yes, manually approve edits' },
        { key: '3', label: 'No, keep planning' }
      ],
      hint: 'Esc to cancel'
    });
    appendRecord({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: choice.cancelled ? 'Abgelehnt' : 'Plan freigegeben', is_error: !!choice.cancelled }] }
    });
    appendRecord({ type: 'assistant', message: { id: msgId + '_2', role: 'assistant', model: 'claude-fake-1', content: [{ type: 'text', text: choice.cancelled ? 'Plan abgelehnt.' : 'Plan gestartet.' }] } });
    appendRecord({ type: 'system', subtype: 'turn_duration', durationMs: Date.now() - startedAt, messageCount: 3 });
    drawIdle();
    return;
  }

  if (low.includes('lang')) {
    const callId = 'toolu_' + crypto.randomUUID().slice(0, 12);
    appendRecord({
      type: 'assistant',
      message: { id: msgId, role: 'assistant', model: 'claude-fake-1', content: [{ type: 'tool_use', id: callId, name: 'Bash', input: { command: 'sleep 20', description: 'Langer Lauf' } }] }
    });
    let interrupted = false;
    await new Promise(resolve => {
      let sec = 0;
      drawWorking(0, 'Running sleep 20');
      const iv = setInterval(() => {
        sec += 1;
        drawWorking(sec, 'Running sleep 20');
        if (sec >= 20) {
          clearInterval(iv);
          abortTurn = null;
          resolve();
        }
      }, 1000);
      abortTurn = () => {
        interrupted = true;
        clearInterval(iv);
        abortTurn = null;
        resolve();
      };
    });
    appendRecord({
      type: 'user',
      toolUseResult: { stdout: interrupted ? '' : 'Fertig nach 20s\n', stderr: interrupted ? 'Interrupted' : '', interrupted, isImage: false, noOutputExpected: false },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: interrupted ? 'Interrupted' : 'Fertig nach 20s', is_error: interrupted }] }
    });
    appendRecord({ type: 'assistant', message: { id: msgId + '_2', role: 'assistant', model: 'claude-fake-1', content: [{ type: 'text', text: interrupted ? 'Lauf unterbrochen.' : '20s Lauf abgeschlossen.' }] } });
    appendRecord({ type: 'system', subtype: 'turn_duration', durationMs: Date.now() - startedAt, messageCount: 3 });
    drawIdle();
    return;
  }

  if (low.includes('bash')) {
    drawWorking(1, 'Running seq 1 300');
    const callId = 'toolu_' + crypto.randomUUID().slice(0, 12);
    appendRecord({
      type: 'assistant',
      message: { id: msgId, role: 'assistant', model: 'claude-fake-1', content: [{ type: 'tool_use', id: callId, name: 'Bash', input: { command: 'seq 1 300', description: '300 Zahlen ausgeben' } }] }
    });
    await sleep(120);
    const out300 = Array.from({ length: 300 }, (_, i) => String(i + 1)).join('\n');
    appendRecord({
      type: 'user',
      toolUseResult: { stdout: out300, stderr: '', interrupted: false, isImage: false, noOutputExpected: false },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: out300, is_error: false }] }
    });
    appendRecord({ type: 'assistant', message: { id: msgId + '_2', role: 'assistant', model: 'claude-fake-1', content: [{ type: 'text', text: '300 Zeilen ausgegeben.' }] } });
  } else if (low.includes('edit')) {
    drawWorking(1, 'Editing app.js');
    const callId = 'toolu_' + crypto.randomUUID().slice(0, 12);
    const filePath = path.join(cwd, 'demo.txt');
    appendRecord({
      type: 'assistant',
      message: { id: msgId, role: 'assistant', model: 'claude-fake-1', content: [{ type: 'tool_use', id: callId, name: 'Edit', input: { file_path: filePath, old_string: 'old line', new_string: 'new line' } }] }
    });
    await sleep(100);
    appendRecord({
      type: 'user',
      toolUseResult: {
        filePath,
        oldString: 'old line',
        newString: 'new line',
        originalFile: 'header\nold line\nfooter\n',
        replaceAll: false,
        userModified: false,
        structuredPatch: [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: [' header', '-old line', '+new line', ' footer'] }]
      },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: 'Updated', is_error: false }] }
    });
    appendRecord({ type: 'assistant', message: { id: msgId + '_2', role: 'assistant', model: 'claude-fake-1', content: [{ type: 'text', text: 'demo.txt wurde angepasst.' }] } });
  } else if (low.includes('bild')) {
    drawWorking(1, 'Creating screenshot');
    shotCounter += 1;
    const tmpRoot = process.env.TMPDIR || os.tmpdir();
    const shotPath = path.join(tmpRoot, 'deck-fake-shot.png');
    const palette = [
      [220, 40, 40],
      [40, 180, 90],
      [50, 120, 230]
    ];
    const [r, g, b] = palette[(shotCounter - 1) % palette.length];
    fs.writeFileSync(shotPath, makeSolidPng(32, 24, r, g, b));
    const callId = 'toolu_' + crypto.randomUUID().slice(0, 12);
    appendRecord({
      type: 'assistant',
      message: { id: msgId, role: 'assistant', model: 'claude-fake-1', content: [{ type: 'tool_use', id: callId, name: 'Bash', input: { command: 'deck-browser screenshot', description: 'Screenshot aufnehmen' } }] }
    });
    await sleep(100);
    appendRecord({
      type: 'user',
      toolUseResult: { stdout: shotPath + '\n', stderr: '', interrupted: false, isImage: false, noOutputExpected: false },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: shotPath, is_error: false }] }
    });
    appendRecord({ type: 'assistant', message: { id: msgId + '_2', role: 'assistant', model: 'claude-fake-1', content: [{ type: 'text', text: `Screenshot #${shotCounter}: ${shotPath}` }] } });
  } else if (low.includes('fehler')) {
    drawWorking(1, 'Running failing command');
    const callId = 'toolu_' + crypto.randomUUID().slice(0, 12);
    appendRecord({
      type: 'assistant',
      message: { id: msgId, role: 'assistant', model: 'claude-fake-1', content: [{ type: 'tool_use', id: callId, name: 'Bash', input: { command: 'exit 2', description: 'Fehler provozieren' } }] }
    });
    await sleep(100);
    appendRecord({
      type: 'user',
      toolUseResult: 'Exit code 2: command failed',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: 'Exit code 2: command failed', is_error: true }] }
    });
    appendRecord({ type: 'assistant', message: { id: msgId + '_2', role: 'assistant', model: 'claude-fake-1', content: [{ type: 'text', text: 'Der Befehl ist mit Fehlercode 2 fehlgeschlagen.' }] } });
  } else {
    drawWorking(1, 'Responding');
    await sleep(80);
    appendRecord({ type: 'assistant', message: { id: msgId, role: 'assistant', model: 'claude-fake-1', content: [{ type: 'text', text: `Echo: ${text}` }] } });
  }

  appendRecord({ type: 'system', subtype: 'turn_duration', durationMs: Date.now() - startedAt, messageCount: 3 });
  drawIdle();
}

let inPaste = false;
let pasteBuf = '';
let escTimer = null;
let queue = Promise.resolve();

function handleDialogKey(seq) {
  if (!dialogState) return;
  const resolve = dialogState.resolve;
  if (seq === '\x1b[A') {
    dialogState.selected = (dialogState.selected - 1 + dialogState.options.length) % dialogState.options.length;
    drawDialog(dialogState);
    return;
  }
  if (seq === '\x1b[B') {
    dialogState.selected = (dialogState.selected + 1) % dialogState.options.length;
    drawDialog(dialogState);
    return;
  }
  if (seq === '\x1b' || seq === '\x03') {
    const d = dialogState;
    dialogState = null;
    resolve({ cancelled: true, ...d.options[d.selected] });
    return;
  }
  if (seq === '\r' || seq === '\n') {
    const d = dialogState;
    dialogState = null;
    resolve({ cancelled: false, ...d.options[d.selected] });
    return;
  }
  if (/^[1-9]$/.test(seq)) {
    const idx = Number(seq) - 1;
    if (idx < dialogState.options.length) {
      const d = dialogState;
      dialogState = null;
      resolve({ cancelled: false, ...d.options[idx] });
    }
  }
}

function feedInput(chunkStr) {
  let s = chunkStr;
  while (s.length) {
    if (inPaste) {
      const endIdx = s.indexOf('\x1b[201~');
      if (endIdx < 0) {
        pasteBuf += s;
        return;
      }
      pasteBuf += s.slice(0, endIdx);
      inputLine += pasteBuf;
      pasteBuf = '';
      inPaste = false;
      s = s.slice(endIdx + 6);
      if (state === 'idle') drawIdle();
      continue;
    }

    if (s.startsWith('\x1b[200~')) {
      inPaste = true;
      pasteBuf = '';
      s = s.slice(6);
      continue;
    }

    if (s.startsWith('\x1b[A') || s.startsWith('\x1b[B') || s.startsWith('\x1b[C') || s.startsWith('\x1b[D')) {
      const seq = s.slice(0, 3);
      s = s.slice(3);
      if (state === 'dialog' || state === 'overlay') handleDialogKey(seq);
      continue;
    }

    const ch = s[0];
    s = s.slice(1);

    if (ch === '\x1b') {
      if (s.length > 0) continue; // ignore unknown escape tail
      if (escTimer) clearTimeout(escTimer);
      escTimer = setTimeout(() => {
        escTimer = null;
        if (state === 'working' && abortTurn) abortTurn();
        else if (state === 'dialog' || state === 'overlay') handleDialogKey('\x1b');
      }, 30);
      continue;
    }

    if (ch === '\x03') {
      if (state === 'working' && abortTurn) abortTurn();
      else if (state === 'dialog' || state === 'overlay') handleDialogKey('\x03');
      else { inputLine = ''; drawIdle(); }
      continue;
    }

    if (state === 'dialog' || state === 'overlay') {
      handleDialogKey(ch);
      continue;
    }

    if (state !== 'idle') continue;

    if (ch === '\r' || ch === '\n') {
      const submitted = inputLine;
      inputLine = '';
      queue = queue.then(() => runPrompt(submitted));
    } else if (ch === '\x7f' || ch === '\x08') {
      inputLine = inputLine.slice(0, -1);
      drawIdle();
    } else if (ch >= ' ') {
      inputLine += ch;
      drawIdle();
    }
  }
}

if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  if (escTimer && !chunk.startsWith('\x1b')) {
    clearTimeout(escTimer);
    escTimer = null;
  }
  feedInput(chunk);
});

process.stdout.write('\x1b[?2004h');
process.on('exit', () => { try { process.stdout.write('\x1b[?2004l'); } catch {} });
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

drawIdle();
setInterval(() => {}, 60000);
