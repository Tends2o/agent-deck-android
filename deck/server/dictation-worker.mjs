// Eigener Thread für das Diktat: hier darf nichts anderes laufen, sonst „lässt“ die Taste los.
import { parentPort, workerData } from 'node:worker_threads';
import { DictationCore } from './dictation-core.mjs';

const core = new DictationCore(workerData, msg => parentPort.postMessage(msg));

parentPort.on('message', async msg => {
  try {
    await core.handle(msg);
  } catch (err) {
    parentPort.postMessage({ ev: 'log', message: String(err?.message || err) });
  }
  if (msg?.op === 'shutdown') process.exit(0);
});
