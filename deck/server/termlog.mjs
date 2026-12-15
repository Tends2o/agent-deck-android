import fs from 'node:fs';
import fsp from 'node:fs/promises';

export async function rotateTermLog(logFile, maxBytes = 8 * 1024 * 1024) {
  let st;
  try {
    st = await fsp.stat(logFile);
  } catch {
    return false;
  }
  if (!st.isFile() || st.size <= maxBytes) return false;
  const backup = logFile + '.1';
  await fsp.copyFile(logFile, backup);
  await fsp.chmod(backup, 0o600).catch(() => {});
  await fsp.truncate(logFile, 0);
  return true;
}

function pipeFileToRes(filePath, res, endRes) {
  return new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on('error', err => {
      if (!res.destroyed) res.destroy(err);
      reject(err);
    });
    if (endRes) {
      stream.on('end', resolve);
      stream.pipe(res);
    } else {
      stream.on('end', resolve);
      stream.pipe(res, { end: false });
    }
  });
}

export async function streamTermLog(logFile, res) {
  const candidates = [logFile + '.1', logFile];
  const existing = [];
  for (const p of candidates) {
    try {
      const st = await fsp.stat(p);
      if (st.isFile() && st.size > 0) existing.push(p);
    } catch {}
  }
  if (!existing.length) {
    try {
      const st = await fsp.stat(logFile);
      if (st.isFile()) existing.push(logFile);
    } catch {}
  }
  if (!existing.length) return false;
  res.setHeader('Content-Type', 'application/octet-stream');
  for (let i = 0; i < existing.length; i++) {
    const isLast = i === existing.length - 1;
    await pipeFileToRes(existing[i], res, isLast);
  }
  return true;
}
