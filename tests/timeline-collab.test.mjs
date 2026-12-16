import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import * as Y from 'yjs';

import { observeSharedTimeline, readSharedTimeline, timelineCollabAdapter as adapter } from '../src/timeline/collab.ts';

const file = (title) => JSON.stringify({
  version: 2,
  title,
  view: { mode: 'graph' },
  snapshot: {
    items: [{ id: 'one', issueKey: 'NIM-1', primaryType: 'task', title: 'Ship it', status: 'in-progress', dueDate: '2026-12-31' }],
  },
}, null, 2);

test('the manifest declares the binding the host checks before sharing', async () => {
  const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
  const editor = manifest.contributions.customEditors.find((entry) => entry.filePatterns.includes('*.ntimeline'));
  assert.equal(editor.collaboration.supported, true);
  assert.deepEqual(adapter.fileExtensions, ['.ntimeline']);
});

test('a shared timeline round-trips byte for byte and is readable as text', () => {
  const doc = new Y.Doc();
  assert.equal(adapter.isEmpty(doc), true);
  assert.equal(adapter.toPlainText(doc), '');
  adapter.seedFromFile(doc, new TextEncoder().encode(file('Plan')));
  assert.equal(adapter.isEmpty(doc), false);
  assert.equal(adapter.exportToFile(doc), file('Plan'));
  assert.match(adapter.toPlainText(doc), /^Plan\nNIM-1 · Ship it · in-progress · on-track · target 2026-12-31$/);
});

test('sharing removes local reader paths and keeps other provenance', () => {
  const value = JSON.parse(file('Plan'));
  value.snapshot.source = {
    schemaFingerprint: 'abc',
    readerBundle: { manifestPath: 'C:\\Users\\someone\\bundle-manifest.json' },
  };
  for (const write of [adapter.seedFromFile, adapter.applyFromFile]) {
    const doc = new Y.Doc();
    write(doc, JSON.stringify(value));
    assert.doesNotMatch(adapter.exportToFile(doc), /someone|readerBundle/);
    assert.equal(JSON.parse(adapter.exportToFile(doc)).snapshot.source.schemaFingerprint, 'abc');
  }
});

test('two clients seeding at once converge on one valid file', () => {
  const left = new Y.Doc();
  const right = new Y.Doc();
  adapter.seedFromFile(left, file('Left'));
  adapter.seedFromFile(right, file('Right'));
  Y.applyUpdate(left, Y.encodeStateAsUpdate(right));
  Y.applyUpdate(right, Y.encodeStateAsUpdate(left));
  assert.equal(readSharedTimeline(left), readSharedTimeline(right));
  assert.ok([file('Left'), file('Right')].includes(readSharedTimeline(left)));
});

test('re-uploading notifies readers, and a broken file never replaces a good page', () => {
  const doc = new Y.Doc();
  adapter.seedFromFile(doc, file('Before'));
  let changes = 0;
  const stop = observeSharedTimeline(doc, () => { changes += 1; });
  adapter.applyFromFile(doc, file('After'));
  assert.equal(changes, 1);
  assert.throws(() => adapter.applyFromFile(doc, '{broken'), /not valid JSON/);
  assert.equal(readSharedTimeline(doc), file('After'));
  stop();
  adapter.applyFromFile(doc, file('Later'));
  assert.equal(changes, 1);
});
