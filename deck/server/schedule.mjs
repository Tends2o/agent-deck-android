// Geplante Nachrichten: Zeitpunkte berechnen und fällige Aufgaben abarbeiten.

/** Nächster Termin zur selben Uhrzeit am Ort des Nutzers – auch über Zeitumstellungen und verpasste Tage hinweg. */
export function nextDaily(hour, minute, after = Date.now()) {
  const d = new Date(after);
  d.setHours(hour, minute, 0, 0);
  while (d.getTime() <= after) {
    d.setDate(d.getDate() + 1);
    d.setHours(hour, minute, 0, 0);
  }
  return d.getTime();
}

export function newTask({ id, session, text, due, daily }) {
  const at = new Date(due);
  return {
    id,
    session,
    text,
    due,
    daily: !!daily,
    ...(daily ? { hour: at.getHours(), minute: at.getMinutes() } : {}),
    state: 'geplant'
  };
}

/**
 * Arbeitet fällige Aufgaben ab. deliver(task) stellt die Nachricht zu oder wirft einen Fehler.
 * Tägliche Aufgaben bleiben nach einem Fehler bestehen und versuchen es zum nächsten Termin wieder.
 */
export async function runDue(tasks, { now = Date.now(), deliver }) {
  let changed = false;
  for (const task of tasks) {
    if (task.state !== 'geplant' || task.due > now) continue;
    changed = true;
    if (task.daily) {
      if (!Number.isInteger(task.hour)) {
        // Aufgaben aus älteren Versionen
        const at = new Date(task.due);
        task.hour = at.getHours();
        task.minute = at.getMinutes();
      }
      task.due = nextDaily(task.hour, task.minute, now);
    }
    try {
      await deliver(task);
      task.error = '';
      task.lastRun = now;
      if (!task.daily) task.state = 'gesendet';
    } catch (err) {
      task.error = String(err?.message || err).slice(0, 200);
      if (!task.daily) task.state = 'fehlgeschlagen';
    }
  }
  return changed;
}
