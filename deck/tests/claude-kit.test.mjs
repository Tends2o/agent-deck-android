import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// Reine Logik aus chat-claude.js; ohne Browser, darum mit leerem Dokument.
const src = fs.readFileSync(new URL('../app/src/main/assets/chat/chat-claude.js', import.meta.url), 'utf8');
const box = {
  document: { querySelector: () => null, createElement: () => ({}) },
  localStorage: { getItem: () => null, setItem() {} }
};
box.window = box;
vm.runInNewContext(src, box);
const { score, search, advice, planMessage, kilo, turnChanges } = box.DeckClaude.pure;
void createRequire;

const LIST = [
  { name: 'compact', label: 'Gespräch aufräumen, Zusammenfassung behalten', description: 'Free up context' },
  { name: 'code-review', label: 'Änderungen auf Fehler prüfen', description: 'Review the diff' },
  { name: 'deck:review', description: 'Compare the finished change with its spec' },
  { name: 'clear', label: 'Neue Aufgabe in frischem Gespräch', description: '' },
  { name: 'login', description: 'Sign in', hidden: true },
  { name: 'context', description: 'Show usage' }
];
const names = q => search(LIST, q).map(c => c.name);

test('Befehle findet man über Namen, Wortteile und Beschreibung', () => {
  assert.equal(names('/aufr')[0], 'compact');
  assert.deepEqual(names('/review').slice(0, 2).sort(), ['code-review', 'deck:review']);
  assert.equal(names('/con')[0], 'context');
  assert.equal(names('/cmpct')[0], 'compact');
  assert.deepEqual(names('/xyz'), []);
  assert.deepEqual(names('/logi'), [], 'ausgeblendet');
  assert.deepEqual(names('/login'), ['login'], 'ganz getippt aber erreichbar');
  assert.deepEqual([...search(LIST, '/', { context: 5 })].map(c => c.name).slice(0, 2), ['context', 'compact']);
  const many = Array.from({ length: 100 }, (_, i) => ({ name: 'befehl-' + i, description: 'macht etwas mit Dateien' }));
  const t0 = performance.now();
  search(many, '/dat');
  assert.ok(performance.now() - t0 < 50);
  assert.ok(score('compact', LIST[0]) > score('comp', LIST[0]));
});

test('Rat zur Unterhaltung: höchstens einer, und meistens keiner', () => {
  const link = (tokens, extra = {}) => ({
    status: 'idle',
    usage: { tokens, limit: 367000, cache: { warm: true, expiresAt: 100 * 60000 } },
    ...extra
  });
  assert.equal(advice(link(50000), 0), null);
  assert.equal(advice(link(300000), 0).id, 'soon');
  assert.equal(advice(link(200000), 92 * 60000).id, 'break');
  assert.equal(advice(link(200000), 0), null, 'Speicher noch lange warm');
  assert.equal(advice(link(200000), 200 * 60000).id, 'cold');
  assert.equal(advice(link(200000, { status: 'busy' }), 200 * 60000), null);
  assert.equal(advice(link(300000, { goal: { condition: 'x' } }), 0).id, 'goal');
  assert.equal(advice(null), null);
  assert.equal(kilo(367000), '367 K');
  assert.equal(kilo(1200000), '1.2 M');
});

test('Anmerkungen zum Plan kommen mit Bezug an', () => {
  assert.equal(
    planMessage([{ quote: 'Schritt  2\nmehr', note: ' unten rechts ' }]),
    'Please revise the plan:\n\n> Schritt 2 mehr\nunten rechts'
  );
});

test('Umfang der letzten Runde', () => {
  const items = new Map(),
    order = [];
  const add = it => {
    items.set(it.id, it);
    order.push(it.id);
  };
  add({ id: 'u0', kind: 'user' });
  add({ id: 'x', kind: 'tool', tool: { kind: 'edit', file: '/alt', stat: { added: 500 } } });
  add({ id: 'u1', kind: 'user' });
  add({ id: 'a', kind: 'tool', tool: { kind: 'edit', file: '/a', stat: { added: 3, removed: 2 } } });
  add({ id: 'b', kind: 'tool', tool: { kind: 'write', file: '/b', input: { content: '1\n2\n3' } } });
  assert.deepEqual({ ...turnChanges({ items, order }) }, { files: 2, lines: 8, turn: 'u1' });
});
