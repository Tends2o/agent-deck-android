// Nachbau von MicHub.java für Tests: gleiches Protokoll, aber der Ton kommt aus einer Datei.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const BYTES_PER_MS = 32; // 16 kHz, 16 Bit, mono
const CHUNK_MS = 20;
const LEAD_IN = Buffer.alloc(250 * BYTES_PER_MS);

export class FakeMic {
  constructor(socketPath, { permission = true, lead = true } = {}) {
    this.path = socketPath;
    this.permission = permission;
    this.lead = lead;
    this.audio = Buffer.alloc(0);
    this.controllers = new Set();
    this.streams = new Set();
    this.log = [];
    this.reset();
  }

  reset() {
    this.id = null;
    this.capturing = false;
    this.head = 0; // aufgenommene Bytes seit arm
    this.cursor = 0; // nächstes Byte für den nächsten Abruf
    this.lastStart = 0;
    this.fresh = true;
    this.capturedFrom = 0;
    this.marks = [];
  }

  /** Tondatei „vor das Mikrofon halten“: beginnt mit dem nächsten arm. */
  setAudio(buffer) {
    this.audio = buffer;
  }

  note(what) {
    this.log.push([Date.now(), what]);
  }

  async listen() {
    fs.mkdirSync(path.dirname(this.path), { recursive: true, mode: 0o700 });
    try {
      fs.unlinkSync(this.path);
    } catch {}
    this.server = net.createServer(socket => this.#accept(socket));
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.path, resolve);
    });
    fs.chmodSync(this.path, 0o600);
  }

  #accept(socket) {
    socket.on('error', () => {});
    let head = Buffer.alloc(0);
    const onData = chunk => {
      head = Buffer.concat([head, chunk]);
      const nl = head.indexOf(10);
      if (nl < 0) return;
      socket.off('data', onData);
      const line = head.subarray(0, nl).toString();
      const rest = head.subarray(nl + 1);
      if (line === 'AGMIC1-CTL') this.#controller(socket, rest);
      else this.#recorder(socket, line);
    };
    socket.on('data', onData);
  }

  broadcast(msg) {
    for (const c of this.controllers) c.write(JSON.stringify(msg) + '\n');
  }

  #controller(socket, rest) {
    this.controllers.add(socket);
    socket.on('close', () => this.controllers.delete(socket));
    socket.write(
      JSON.stringify({ ev: 'hello', v: 1, permission: this.permission, armed: !!this.id, stream: this.streams.size > 0 }) + '\n'
    );
    let buffer = rest.toString();
    const take = () => {
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        this.command(JSON.parse(line));
      }
    };
    take();
    socket.on('data', d => {
      buffer += d;
      take();
    });
  }

  command(msg) {
    this.note(msg.cmd + (msg.to ? ':' + msg.to : ''));
    // Wie in der App zählt die Kennung: Ein verspätetes „disarm“ des alten Diktats darf das neue nicht treffen.
    const mine = !msg.id || msg.id === this.id;
    if (msg.cmd === 'arm') this.arm(msg.id);
    else if (msg.cmd === 'disarm') {
      if (mine) this.disarm();
    } else if (msg.cmd === 'freeze' && !mine) return;
    else if (msg.cmd === 'freeze') {
      this.capture();
      this.capturing = false;
    } else if (msg.cmd === 'rewind') {
      this.cursor = msg.to === 'start' ? 0 : this.lastStart;
      this.fresh = this.cursor === 0;
      this.dropReaders();
    } else if (msg.cmd === 'mark') {
      this.capture();
      this.marks.push({ id: msg.id, at: this.head });
      this.pump();
    }
  }

  /** Wie in der App: Nur der jüngste Rekorder bekommt Ton. */
  dropReaders() {
    for (const s of [...this.streams])
      if (!s.probe) {
        this.streams.delete(s);
        s.socket.destroy();
      }
  }

  freeze() {
    this.command({ cmd: 'freeze' });
  }

  arm(id) {
    if (this.id === id) return;
    this.reset();
    this.id = id;
    this.capturing = true;
    this.capturedFrom = Date.now();
    clearInterval(this.timer);
    this.timer = setInterval(() => {
      this.capture();
      this.pump();
    }, CHUNK_MS);
    this.broadcast({ ev: 'armed', on: true, id });
  }

  disarm() {
    clearInterval(this.timer);
    this.timer = null;
    for (const s of this.streams) s.socket.destroy();
    this.reset();
    this.broadcast({ ev: 'armed', on: false });
  }

  capture() {
    if (!this.capturing) return;
    this.head = Math.max(this.head, Math.floor((Date.now() - this.capturedFrom) / CHUNK_MS) * CHUNK_MS * BYTES_PER_MS);
  }

  slice(from, to) {
    const out = Buffer.alloc(to - from);
    if (from < this.audio.length) this.audio.copy(out, 0, from, Math.min(to, this.audio.length));
    return out;
  }

  pump() {
    for (const s of this.streams) {
      if (s.probe) {
        s.socket.write(Buffer.alloc(CHUNK_MS * BYTES_PER_MS));
        continue;
      }
      if (s.socket.writableNeedDrain) continue;
      if (this.cursor < this.head) {
        s.socket.write(this.slice(this.cursor, this.head));
        s.sent += this.head - this.cursor;
        this.cursor = this.head;
      } else if (!this.capturing) {
        s.socket.write(Buffer.alloc(CHUNK_MS * BYTES_PER_MS));
      }
    }
    const streaming = [...this.streams].some(s => !s.probe && !s.socket.writableNeedDrain);
    if (streaming) {
      this.marks = this.marks.filter(m => {
        if (this.cursor < m.at) return true;
        this.broadcast({ ev: 'mark', id: m.id });
        return false;
      });
    }
  }

  #recorder(socket, line) {
    const [magic, rate, channels, purpose, kind] = line.split(' ');
    this.note('recorder ' + kind);
    if (magic !== 'AGMIC1' || rate !== '16000' || channels !== '1') {
      socket.end('ERR format\n');
      return;
    }
    if (!this.permission) {
      socket.end('ERR permission\n');
      return;
    }
    socket.write('OK\n');
    const s = { socket, probe: kind === 'probe', sent: 0 };
    if (!s.probe) this.dropReaders();
    this.streams.add(s);
    if (!s.probe) {
      this.lastStart = this.cursor;
      if (this.fresh && this.lead) socket.write(LEAD_IN);
      this.fresh = false;
      this.broadcast({ ev: 'stream', on: true, purpose, lagMs: Math.round((this.head - this.cursor) / BYTES_PER_MS) });
    }
    socket.resume();
    socket.on('close', () => {
      this.streams.delete(s);
      this.note('recorder gone ' + kind + ' ' + Math.round(s.sent / BYTES_PER_MS) + 'ms');
      if (!s.probe && ![...this.streams].some(x => !x.probe)) this.broadcast({ ev: 'stream', on: false, purpose });
    });
  }

  async close() {
    clearInterval(this.timer);
    for (const s of this.streams) s.socket.destroy();
    for (const c of this.controllers) c.destroy();
    await new Promise(r => this.server.close(r));
    try {
      fs.unlinkSync(this.path);
    } catch {}
  }
}
