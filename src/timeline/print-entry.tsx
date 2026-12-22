import React from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { EditorHostProps } from '@nimbalyst/extension-sdk';
import { TrackerTimeline } from './TrackerTimeline';
import { parseTimelineDocument, timelineScopeSelection } from './model';
import { prepareTimelinePrint } from './print';
import type { TimelineMode } from './types';

const mount = document.getElementById('print-root')!;
const input = JSON.parse(document.getElementById('print-input')!.textContent!) as {
  timeline: string;
  mode?: TimelineMode;
  scale: number;
};
const timeline = parseTimelineDocument(input.timeline);
if (input.mode) timeline.view.mode = input.mode;
const host = {} as EditorHostProps['host'];
const root = createRoot(mount);
flushSync(() => root.render(<TrackerTimeline host={host} initialDocument={timeline} />));
const mode = { timeline: 'Timeline', graph: 'Graph', report: 'Reports' }[timeline.view.mode];
const releases = timelineScopeSelection(timeline.snapshot, timeline.filters).roots;
prepareTimelinePrint(mount.querySelector<HTMLElement>('.nt-shell')!, timeline.title,
  [mode, ...releases.map((release) => release.title)].join(' · '), input.scale);
