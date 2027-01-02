import React from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { EditorHostProps } from '@nimbalyst/extension-sdk';
import { TrackerTimeline } from './TrackerTimeline';
import {
  itemMatchesFilters, parseTimelineDocument, releaseFilterOptions, timelineRollupState,
  timelineScopeSelection, timelineStatusCounts,
} from './model';
import { prepareTimelinePrint } from './print';
import type { TimelineDocument, TimelineItem, TimelineMode } from './types';

const releaseContainerTypes = new Set(['release', 'launch', 'milestone', 'feature']);

function workSection(item: TimelineItem) {
  const state = timelineRollupState(item);
  if (state === 'review') return 'Awaiting review';
  if (state === 'done' || state === 'cancelled') return 'Closed work';
  return 'Open work';
}

const mount = document.getElementById('print-root')!;
const input = JSON.parse(document.getElementById('print-input')!.textContent!) as {
  timeline: string;
  mode?: TimelineMode;
  scale: number;
  labelWidth?: number;
  pagePer?: 'release';
};
const timeline = parseTimelineDocument(input.timeline);
if (input.mode) timeline.view.mode = input.mode;
const host = {} as EditorHostProps['host'];
const root = createRoot(mount);
let renderKey = 0;
function render(
  document: TimelineDocument, printRange?: { start: number; end: number }, printReleaseTotal?: { id: string; label: string },
) {
  flushSync(() => root.render(<TrackerTimeline key={++renderKey} host={host} initialDocument={document}
    printRange={printRange} printReleaseTotal={printReleaseTotal} />));
  return mount.querySelector<HTMLElement>('.nt-shell')!;
}

const mode = { timeline: 'Timeline', graph: 'Graph', report: 'Reports' }[timeline.view.mode];
const scope = timelineScopeSelection(timeline.snapshot, timeline.filters);
if (input.pagePer !== 'release') {
  prepareTimelinePrint(render(timeline), timeline.title, [mode, ...scope.roots.map((item) => item.title)].join(' · '),
    input.scale, { labelWidth: input.labelWidth });
} else {
  const { snapshot, filters } = timeline;
  const releases = scope.releaseFiltered
    ? scope.roots
    : releaseFilterOptions(snapshot.items, filters.completionStates, timeline.view.releaseSort).filter((item) => !item.archived);
  if (!releases.length) throw new Error('No releases match the current timeline filters.');
  releases.forEach((release, index) => {
    const releaseFilters = { ...filters, releases: [release.id], release: undefined, launch: undefined };
    const { memberIds } = timelineScopeSelection(snapshot, releaseFilters);
    const members = snapshot.items.filter((item) => memberIds.has(item.id) && !releaseContainerTypes.has(item.primaryType));
    const shown = members.filter((item) => itemMatchesFilters(item, filters));
    const sections = (['Open work', 'Awaiting review', 'Closed work'] as const)
      .filter((section) => shown.some((item) => workSection(item) === section));
    const sectionNames: (typeof sections[number] | 'No work matches the filters')[] =
      sections.length ? sections : ['No work matches the filters'];
    const count = `${shown.length} work ${shown.length === 1 ? 'item' : 'items'}`;
    const releaseTotal = { id: release.id, label: ['Release total', count, timelineStatusCounts(shown)].filter(Boolean).join(' · ') };
    const summary = [release.dueDate ? 'Target ' + release.dueDate : 'No target date', releaseTotal.label].join(' · ');
    const fullTimeline = sectionNames.length > 1
      ? render({ ...timeline, filters: releaseFilters }).querySelector<HTMLElement>('.nt-timeline-table')
      : null;
    const range = fullTimeline
      ? { start: Number(fullTimeline.dataset.rangeStart), end: Number(fullTimeline.dataset.rangeEnd) }
      : undefined;
    sectionNames.forEach((section, sectionIndex) => {
      const omitted = new Set(members.filter((item) => workSection(item) !== section).map((item) => item.id));
      const items = snapshot.items.filter((item) => !omitted.has(item.id));
      const releaseView = { ...timeline, filters: releaseFilters, snapshot: { ...snapshot, items } };
      prepareTimelinePrint(render(releaseView, range, releaseTotal), timeline.title, summary, input.scale, {
        labelWidth: input.labelWidth,
        section,
        releaseTitle: sectionIndex === 0 ? release.title : undefined,
        breakBefore: index > 0 && sectionIndex === 0,
      });
    });
  });
}
