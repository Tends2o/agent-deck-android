// Verbindung zum Mikrofon-Dienst der App (MicHub.java) über einen privaten Unix-Socket.
//
// Der Dienst nimmt ab dem ersten Fingertipp in einen Ringpuffer auf. Claudes Rekorder holt sich den Ton
// später über das Hilfsprogramm `arecord` ab. Diese Steuerverbindung meldet, wann das passiert
// (verlässlicher als jeder Bildschirmtext) und ob alles bis zu einem Zeitpunkt abgeholt wurde.
import net from 'node:net';
import { EventEmitter } from 'node:events';

export class MicClient extends EventEmitter {
  constructor(socketPath) {
    super();
    this.path = socketPath;
    this.socket = null;
    this.connected = false;
    this.streaming = false;
    this.armed = false;
    this.info = null;
    this.marks = new Map();
    this.markSeq = 0;
  }

  connect(timeoutMs = 400) {
    if (this.connected) return Promise.resolve(true);
    if (!this.path) return Promise.resolve(false);
    return new Promise(resolve => {
      let settled = false;
      let buffer = '';
      const socket = net.createConnection(this.path);
      const finish = ok => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!ok) {
          try {
            socket.destroy();
          } catch {}
        }
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      socket.setEncoding('utf8');
      socket.on('connect', () => socket.write('AGMIC1-CTL\n'));
      socket.on('data', chunk => {
        buffer += chunk;
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          let msg = null;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg.ev === 'hello') {
            this.socket = socket;
            this.connected = true;
            this.info = msg;
            this.armed = !!msg.armed;
            this.streaming = !!msg.stream;
            finish(true);
          }
          this.#event(msg);
        }
      });
      const gone = () => {
        finish(false);
        if (this.socket !== socket) return;
        this.socket = null;
        this.connected = false;
        this.streaming = false;
        this.armed = false;
        for (const done of this.marks.values()) done(false);
        this.marks.clear();
        this.emit('gone');
      };
      socket.on('error', gone);
      socket.on('close', gone);
    });
  }

  #event(msg) {
    if (msg.ev === 'stream') {
      if (msg.purpose && msg.purpose !== 'dictation') return;
      this.streaming = !!msg.on;
      if (msg.on) {
        this.streamAt = Date.now();
        this.lagMs = Number(msg.lagMs) || 0;
      }
      this.emit('stream', this.streaming, msg);
    } else if (msg.ev === 'armed') {
      this.armed = !!msg.on;
      this.emit('armed', this.armed, msg);
    } else if (msg.ev === 'mark') {
      const done = this.marks.get(msg.id);
      if (done) {
        this.marks.delete(msg.id);
        done(true);
      }
    } else if (msg.ev === 'error') {
      this.emit('micError', msg.code || 'mic');
    }
  }

  #send(obj) {
    if (!this.connected) return false;
    this.socket.write(JSON.stringify(obj) + '\n');
    return true;
  }

  arm(id) {
    return this.#send({ cmd: 'arm', id });
  }
  disarm(id) {
    return this.#send({ cmd: 'disarm', id });
  }
  /** Mikrofon aus, aber den aufgenommenen Ton behalten, bis er abgeholt oder verworfen ist. */
  freeze(id) {
    return this.#send({ cmd: 'freeze', id });
  }
  /** Nächster Abruf beginnt noch einmal beim Anfang des letzten Abrufs (`last`) oder der ganzen Aufnahme (`start`). */
  rewind(id, to = 'last') {
    return this.#send({ cmd: 'rewind', id, to });
  }

  /** Wird wahr, sobald der gesamte bis jetzt aufgenommene Ton beim Rekorder angekommen ist. */
  drained(timeoutMs = 3000) {
    if (!this.connected) return Promise.resolve(false);
    const id = ++this.markSeq;
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.marks.delete(id);
        resolve(false);
      }, timeoutMs);
      this.marks.set(id, ok => {
        clearTimeout(timer);
        resolve(ok);
      });
      this.#send({ cmd: 'mark', id });
    });
  }

  close() {
    const socket = this.socket;
    this.socket = null;
    this.connected = false;
    this.streaming = false;
    for (const done of this.marks.values()) done(false);
    this.marks.clear();
    try {
      socket?.destroy();
    } catch {}
  }
}
