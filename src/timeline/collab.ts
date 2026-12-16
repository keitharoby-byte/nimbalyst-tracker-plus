import type { CollabContentAdapter } from '@nimbalyst/extension-sdk';
import type { Doc } from 'yjs';

import { itemReference, parseTimelineDocument } from './model.ts';

const FIELD = 'timeline';
const DOCUMENT_KEY = 'document';

/**
 * A shared timeline is a published snapshot, so the file is stored whole under
 * one map key. Two clients seeding the same page at once then converge
 * on one whole file; a Y.Text would merge both and leave invalid JSON.
 */
function store(yDoc: Doc, source: string | Uint8Array): void {
  const text = typeof source === 'string' ? source : new TextDecoder('utf-8').decode(source);
  parseTimelineDocument(text); // Reject a broken file before it replaces a good page.
  const shared = withoutLocalPaths(text);
  yDoc.transact(() => {
    yDoc.getMap<string>(FIELD).set(DOCUMENT_KEY, shared);
  });
}

/** Sync records where the reader ran, which includes the local user's name. */
function withoutLocalPaths(text: string): string {
  if (!text.trim()) return text;
  const value = JSON.parse(text);
  if (!value.snapshot?.source?.readerBundle) return text;
  delete value.snapshot.source.readerBundle;
  return JSON.stringify(value, null, 2);
}

export function readSharedTimeline(yDoc: Doc): string {
  const text = yDoc.getMap<string>(FIELD).get(DOCUMENT_KEY);
  return typeof text === 'string' ? text : '';
}

export function observeSharedTimeline(yDoc: Doc, onChange: () => void): () => void {
  const map = yDoc.getMap<string>(FIELD);
  map.observe(onChange);
  return () => map.unobserve(onChange);
}

export const timelineCollabAdapter: CollabContentAdapter = {
  documentType: 'ntimeline',
  fileExtensions: ['.ntimeline'],
  mimeType: 'application/json',
  layoutVersion: 1,
  isEmpty: (yDoc) => readSharedTimeline(yDoc) === '',
  seedFromFile: store,
  applyFromFile: store,
  exportToFile: readSharedTimeline,
  toPlainText(yDoc) {
    const text = readSharedTimeline(yDoc);
    if (!text) return '';
    const { title, snapshot } = parseTimelineDocument(text);
    return [
      title,
      ...snapshot.items.map((item) => [
        itemReference(item),
        item.title,
        item.workflow || 'unset',
        item.scheduleHealth,
        item.dueDate ? `target ${item.dueDate}` : '',
      ].filter(Boolean).join(' · ')),
    ].join('\n');
  },
};
