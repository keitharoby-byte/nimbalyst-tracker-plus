import { clampTimelineLabelWidth, compareReleases, containedRows, featureContributionParentIds, hasTimelineDates, releaseTimelineTree, timelineDescendants, timelineReleaseMembership, timelineSummaryRows } from './layout.ts';
import type { ContainedRow, RowAnchor } from './layout.ts';
import type {
  CompletionState,
  CriticalPathSummary,
  DependencyMode,
  ExecutionConstraint,
  MilestoneSummary,
  ReleaseSort,
  RelationshipHardness,
  RelationshipState,
  RelationshipType,
  RiskLevel,
  ScheduleHealth,
  TimelineDocument,
  TimelineItem,
  TimelineRelationship,
  TimelineSnapshot,
  ValidationFinding,
} from './types';

const DAY_MS = 86_400_000;
const CANCELLED_WORKFLOWS = new Set(['canceled', 'cancelled', 'retired']);
// Keep in step with terminalStatuses in reader/registry.json.
const COMPLETE_WORKFLOWS = new Set([
  'done', 'completed', 'achieved', 'closed', 'shipped', 'implemented', 'released', ...CANCELLED_WORKFLOWS,
]);
const COMPLETION_STATES = new Set<CompletionState>(['active', 'complete']);
const EXECUTABLE_TYPES = new Set([
  'task',
  'timeline-item',
  'devops-item',
  'automation',
  'mr',
  'merge-request',
  'pull-request',
  'change-request',
]);
const RELATIONSHIP_TYPES = new Set<RelationshipType>([
  'part-of-launch',
  'in-collection',
  'has-item',
  'governs',
  'depends-on',
  'contributes-to',
  'reviews',
  'evidences',
  'precedes',
  'enables',
  'coordinates-with',
  'implements',
  'related',
]);
const SCHEDULE_HEALTH = new Set<ScheduleHealth>(['on-track', 'at-risk', 'late']);
const EXECUTION_CONSTRAINTS = new Set<ExecutionConstraint>(['clear', 'waiting', 'blocked', 'paused']);
const RISK_LEVELS = new Set<RiskLevel>(['low', 'medium', 'high', 'critical']);
const RELATIONSHIP_STATES = new Set<RelationshipState>([
  'active',
  'cleared',
  'blocked',
  'retired',
  'superseded',
  'unknown',
]);
const DEPENDENCY_MODES = new Set<DependencyMode>(['finish-to-start', 'start-to-start', 'finish-to-finish', 'start-to-finish']);
const HARDNESS_LEVELS = new Set<RelationshipHardness>(['hard-serial', 'shared-resource', 'soft-coordination']);

export function defaultTimelineStateFilters(): Pick<TimelineDocument['filters'], 'completionStates' | 'scheduleHealth' | 'blockedOnly' | 'trackerTypes'> {
  return { completionStates: ['active'], scheduleHealth: ['on-track', 'at-risk', 'late'], blockedOnly: false, trackerTypes: ['release', 'milestone', 'feature', 'task', 'bug'] };
}

export function blockerMarkerKind(item: TimelineItem): 'Founder item' | 'Screen gap' | undefined {
  if (item.primaryType === 'founder-item') return 'Founder item';
  if (item.primaryType === 'surface-gap' || item.primaryType === 'screen-gap') return 'Screen gap';
  return undefined;
}

export const RELATIONSHIP_LABELS: Record<RelationshipType, { forward: string; inverse: string }> = {
  'part-of-launch': { forward: 'Part of launch', inverse: 'Contains launch member' },
  'in-collection': { forward: 'In collection', inverse: 'Has item' },
  'has-item': { forward: 'Has item', inverse: 'In collection' },
  governs: { forward: 'Governs', inverse: 'Is governed by' },
  'depends-on': { forward: 'Depends on', inverse: 'Is predecessor of' },
  'contributes-to': { forward: 'Contributes to', inverse: 'Receives contribution from' },
  reviews: { forward: 'Reviews', inverse: 'Is reviewed by' },
  evidences: { forward: 'Evidences', inverse: 'Is evidenced by' },
  precedes: { forward: 'Precedes', inverse: 'Follows' },
  enables: { forward: 'Enables', inverse: 'Is enabled by' },
  'coordinates-with': { forward: 'Coordinates with', inverse: 'Coordinates with' },
  implements: { forward: 'Implements', inverse: 'Is implemented by' },
  related: { forward: 'Related to', inverse: 'Related to' },
};

export function emptyTimelineDocument(): TimelineDocument {
  return {
    version: 2,
    title: 'Tracker Timeline',
    view: { mode: 'timeline', zoom: 'week', showUnscheduled: true, compactRows: true, fitToWidth: true, summaryRows: true, featureSummaryRows: true },
    filters: {
      includeUnscheduled: true,
      ...defaultTimelineStateFilters(),
    },
    snapshot: {
      generatedAt: null,
      items: [],
      milestones: [],
      relationships: [],
      validation: [],
      criticalPath: { durationDays: 0, itemIds: [], cycleItemIds: [] },
      page: { returned: 0 },
      source: {},
    },
  };
}

export function parseTimelineDocument(raw: string): TimelineDocument {
  if (!raw.trim()) return emptyTimelineDocument();
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('The timeline file is not valid JSON.');
  }
  if (!isRecord(value)) throw new Error('The timeline document must be a JSON object.');
  const fallback = emptyTimelineDocument();
  const view = isRecord(value.view) ? value.view : {};
  const filters = isRecord(value.filters) ? value.filters : {};
  const rawSnapshot = isRecord(value.snapshot) ? value.snapshot : {};
  const storedItems = Array.isArray(rawSnapshot.items) ? rawSnapshot.items : [];
  const storedMilestones = Array.isArray(rawSnapshot.milestones) ? rawSnapshot.milestones : [];
  const itemsById = new Map<string, TimelineItem>();
  for (const raw of storedItems) {
    const item = parseItem(raw);
    if (item) itemsById.set(item.id, item);
  }
  for (const raw of storedMilestones) {
    const item = parseItem(raw);
    if (item?.primaryType === 'milestone' && !itemsById.has(item.id)) itemsById.set(item.id, item);
  }
  const items = [...itemsById.values()];
  const itemIds = new Set(items.map((item) => item.id));
  const relationships = Array.isArray(rawSnapshot.relationships)
    ? rawSnapshot.relationships
        .map(parseRelationship)
        .filter((edge): edge is TimelineRelationship => edge !== null)
    : [];
  for (const edge of relationships) edge.targetInSnapshot = itemIds.has(edge.targetId);
  hydrateRelationshipDimensions(items, relationships);
  applyDerivedMilestoneProgress(items, relationships);
  const validation = Array.isArray(rawSnapshot.validation)
    ? rawSnapshot.validation.map(parseFinding).filter((finding): finding is ValidationFinding => finding !== null)
    : [];
  const rawCriticalPath = isRecord(rawSnapshot.criticalPath) ? rawSnapshot.criticalPath : {};
  const snapshot: TimelineSnapshot = {
    ...(typeof rawSnapshot.generationId === 'string' ? { generationId: rawSnapshot.generationId } : {}),
    generatedAt: typeof rawSnapshot.generatedAt === 'string' ? rawSnapshot.generatedAt : null,
    items,
    milestones: items.filter(isReportableMilestone),
    relationships,
    validation,
    criticalPath: {
      durationDays: finiteNumber(rawCriticalPath.durationDays) ?? 0,
      itemIds: stringArray(rawCriticalPath.itemIds),
      cycleItemIds: stringArray(rawCriticalPath.cycleItemIds),
    },
    page: {
      returned: items.length,
      ...(isRecord(rawSnapshot.page) && typeof rawSnapshot.page.maxItems === 'number'
        ? { maxItems: rawSnapshot.page.maxItems }
        : {}),
      ...(isRecord(rawSnapshot.page) && typeof rawSnapshot.page.queryTruncated === 'boolean'
        ? { queryTruncated: rawSnapshot.page.queryTruncated }
        : {}),
      ...(isRecord(rawSnapshot.page) && typeof rawSnapshot.page.responseTruncated === 'boolean'
        ? { responseTruncated: rawSnapshot.page.responseTruncated }
        : {}),
    },
    source: isRecord(rawSnapshot.source) ? rawSnapshot.source : {},
  };
  return {
    version: 2,
    title: typeof value.title === 'string' && value.title.trim() ? value.title.trim() : fallback.title,
    view: {
      mode: view.mode === 'graph' || view.mode === 'report' ? view.mode : 'timeline',
      zoom: view.zoom === 'day' || view.zoom === 'month' ? view.zoom : 'week',
      showUnscheduled: view.showUnscheduled !== false,
      compactRows: view.compactRows !== false,
      fitToWidth: view.fitToWidth !== false,
      summaryRows: view.summaryRows !== false,
      featureSummaryRows: view.featureSummaryRows !== false,
      ...(view.sort === 'name' || view.sort === 'date' ? { sort: view.sort } : {}),
      ...(view.releaseSort === 'name' || view.releaseSort === 'start' || view.releaseSort === 'finish' ? { releaseSort: view.releaseSort } : {}),
      ...(typeof view.dependencyLines === 'boolean' ? { dependencyLines: view.dependencyLines } : {}),
      ...(typeof view.labelWidth === 'number' && Number.isFinite(view.labelWidth)
        ? { labelWidth: clampTimelineLabelWidth(view.labelWidth) } : {}),
    },
    filters: {
      includeUnscheduled: filters.includeUnscheduled !== false,
      completionStates: enumArray(filters.completionStates, COMPLETION_STATES, ['active']),
      scheduleHealth: enumArray(filters.scheduleHealth, SCHEDULE_HEALTH, ['on-track', 'at-risk', 'late']),
      blockedOnly: filters.blockedOnly === true,
      trackerTypes: Array.isArray(filters.trackerTypes) ? [...new Set(stringArray(filters.trackerTypes))] : defaultTimelineStateFilters().trackerTypes,
      ...(typeof filters.from === 'string' ? { from: filters.from } : {}),
      ...(typeof filters.to === 'string' ? { to: filters.to } : {}),
      ...(Array.isArray(filters.releases) ? { releases: stringArray(filters.releases) } : {}),
      ...(typeof filters.release === 'string' ? { release: filters.release } : {}),
      ...(typeof filters.launch === 'string' ? { launch: filters.launch } : {}),
    },
    snapshot,
  };
}

export function dayNumber(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(`${value.slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(parsed) ? Math.floor(parsed / DAY_MS) : null;
}

function timelineItemDays(item: TimelineItem): number[] {
  return [item.startDate, item.dueDate, item.forecastDate, item.inheritedTarget?.date]
    .map(dayNumber).filter((day): day is number => day !== null);
}

function timelineRowDays(row: ContainedRow): number[] {
  return row.releaseFeature ? [] : timelineItemDays(row.item);
}

interface RowGeometry {
  anchor: Omit<RowAnchor, 'y'>;
  markerLeft: number;
  /** Own dates plus everything contained, in pixels. */
  rollupLeft: number;
  rollupRight: number;
  /** The roll-up plus any marker that overhangs it. */
  groupLeft: number;
  groupRight: number;
}

export function timelineGeometry(rows: ContainedRow[], rangeStart: number, pxPerDay: number, markerSize: number): (RowGeometry | null)[] {
  const result: (RowGeometry | null)[] = new Array(rows.length).fill(null);
  // Contained rows follow their container, so a reverse pass sees them first.
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    const { item, childCount, lastIndex } = row;
    const days = timelineRowDays(row);
    const isMilestone = item.primaryType === 'milestone';
    const markerDay = dayNumber(item.dueDate) ?? dayNumber(item.forecastDate) ?? dayNumber(item.startDate) ?? rangeStart;
    const center = (markerDay - rangeStart + 0.5) * pxPerDay;
    const markerLeft = center - markerSize / 2;
    const reach = markerSize * 0.75 + 2;
    const barLeft = days.length ? (Math.min(...days) - rangeStart) * pxPerDay : Infinity;
    const barRight = days.length ? (Math.max(...days) - rangeStart + 1) * pxPerDay : -Infinity;
    if (!childCount) {
      if (!days.length) continue;
      const left = isMilestone ? center - reach : barLeft;
      const right = isMilestone ? center + reach : barRight;
      result[index] = { anchor: { left, right }, markerLeft, rollupLeft: barLeft, rollupRight: barRight, groupLeft: left, groupRight: right };
      continue;
    }
    const contained = result.slice(index + 1, lastIndex + 1).filter((entry) => entry !== null);
    if (!days.length && !contained.length) continue;
    const rollupLeft = Math.min(barLeft, ...contained.map((entry) => entry.rollupLeft));
    const rollupRight = Math.max(barRight, ...contained.map((entry) => entry.rollupRight));
    const hasMarker = isMilestone && days.length > 0;
    result[index] = {
      anchor: { left: rollupLeft, right: hasMarker ? center + reach : rollupRight },
      markerLeft,
      rollupLeft,
      rollupRight,
      groupLeft: Math.min(rollupLeft, hasMarker ? center - reach : rollupLeft, ...contained.map((entry) => entry.groupLeft)),
      groupRight: Math.max(rollupRight, hasMarker ? center + reach : rollupRight, ...contained.map((entry) => entry.groupRight)),
    };
  }
  return result;
}

export function dayToIso(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

export function deriveTimelineRange(items: TimelineItem[]): { start: number; end: number } {
  return timelineDateRange(items.flatMap(timelineItemDays));
}

export function deriveTimelineRowRange(rows: ContainedRow[]): { start: number; end: number } {
  return timelineDateRange(rows.flatMap(timelineRowDays));
}

function timelineDateRange(dates: number[]): { start: number; end: number } {
  const today = Math.floor(Date.now() / DAY_MS);
  if (!dates.length) return { start: today - 14, end: today + 84 };
  return { start: Math.min(...dates) - 7, end: Math.max(...dates) + 14 };
}

export function isComplete(item: TimelineItem): boolean {
  const status = String(item.status ?? item.workflow ?? '').trim().toLowerCase();
  if (item.primaryType === 'founder-item' && ['approved', 'decided', 'answered', 'withdrawn', 'superseded'].includes(status)) return true;
  if (!item.statusCategory && status === 'canceled') return true;
  return item.isComplete ?? (item.statusCategory
    ? ['done', 'cancelled'].includes(item.statusCategory)
    : COMPLETE_WORKFLOWS.has(status));
}

function matchesCompletion(item: TimelineItem, states: readonly CompletionState[]): boolean {
  return states.includes(isComplete(item) ? 'complete' : 'active');
}

export function itemMatchesFilters(item: TimelineItem, filters: TimelineDocument['filters']): boolean {
  return !item.archived && !blockerMarkerKind(item) && filters.trackerTypes.includes(item.primaryType)
    && matchesCompletion(item, filters.completionStates)
    && filters.scheduleHealth.includes(item.scheduleHealth)
    && (!filters.blockedOnly || item.executionConstraint === 'blocked');
}

export type RowRelationship = { edge: TimelineRelationship; inverse: boolean };

export function timelineRowRelationships(items: TimelineItem[], relationships: TimelineRelationship[], visibleIds: ReadonlySet<string>) {
  const itemsById = new Map(items.map((item) => [item.id, item]));
  const links = new Map<string, RowRelationship[]>();
  const markers = new Map<string, TimelineItem[]>();
  const featureParents = featureContributionParentIds(items, relationships);
  for (const edge of relationships) {
    const containment = ['in-collection', 'has-item', 'part-of-launch'].includes(edge.relationshipType)
      || (edge.relationshipType === 'contributes-to'
        && (edge.primaryContribution || featureParents.get(edge.sourceId) === edge.targetId));
    if (containment && edge.state === 'active') continue;
    for (const inverse of [false, true]) {
      const rowId = inverse ? edge.targetId : edge.sourceId;
      const hiddenId = inverse ? edge.sourceId : edge.targetId;
      if (!visibleIds.has(rowId) || visibleIds.has(hiddenId)) continue;
      const row = itemsById.get(rowId);
      if (!row || isComplete(row)) continue;
      const entries = links.get(rowId) ?? [];
      entries.push({ edge, inverse });
      links.set(rowId, entries);
      if (inverse || edge.relationshipType !== 'depends-on' || !['active', 'blocked'].includes(edge.state)) continue;
      const blocker = itemsById.get(hiddenId);
      if (!blocker || blocker.archived || !blockerMarkerKind(blocker) || isComplete(blocker)) continue;
      const blockers = markers.get(rowId) ?? [];
      if (!blockers.some((item) => item.id === blocker.id)) blockers.push(blocker);
      markers.set(rowId, blockers);
    }
  }
  return { links, markers };
}

export function releaseFilterOptions(items: TimelineItem[], completionStates: readonly CompletionState[], sort: ReleaseSort = 'name'): TimelineItem[] {
  return items.filter((item) => item.primaryType === 'release' && matchesCompletion(item, completionStates))
    .sort((a, b) => compareReleases(a, b, sort));
}

export function timelineScopeSelection(
  snapshot: TimelineSnapshot,
  { releases, release, launch, completionStates = ['active', 'complete'] }: Partial<Pick<TimelineDocument['filters'], 'releases' | 'release' | 'launch' | 'completionStates'>>,
): { itemIds: Set<string>; memberIds: Set<string>; boundaryIds: Set<string>; roots: TimelineItem[]; releaseFiltered: boolean } {
  const ids = new Set(snapshot.items.map((item) => item.id));
  const memberIds = new Set<string>();
  const boundaryIds = new Set<string>();
  const releaseRefs = new Set(releases ?? [release || launch]);
  const roots = releaseFilterOptions(snapshot.items, completionStates).filter((item) =>
    releaseRefs.has(item.id) || (item.issueKey != null && releaseRefs.has(item.issueKey)));
  if (!roots.length && !releases && !release && launch) {
    const legacy = snapshot.items.find((item) => item.primaryType === 'launch' && [item.id, item.issueKey, item.launchKey].includes(launch));
    if (legacy) roots.push(legacy);
  }
  const releaseFiltered = Boolean(releases?.length || release || roots[0]?.primaryType === 'release');
  if (!roots.length) return { itemIds: ids, memberIds, boundaryIds, roots, releaseFiltered };

  const legacyLaunch = roots.find((item) => item.primaryType === 'launch');
  const releaseIds = new Set(roots.map((root) => root.id));
  const placement = legacyLaunch ? undefined : timelineReleaseMembership(snapshot.items, snapshot.relationships);
  const featureParents = featureContributionParentIds(snapshot.items, snapshot.relationships);
  const itemTypes = new Map(snapshot.items.map((item) => [item.id, item.primaryType]));
  const children = new Map<string, string[]>();
  const active = snapshot.relationships.filter((edge) =>
    edge.state === 'active' && ids.has(edge.sourceId) && ids.has(edge.targetId));
  for (const edge of active) {
    const inverse = edge.relationshipType === 'has-item';
    const belongs = legacyLaunch
      ? edge.relationshipType === 'part-of-launch' && edge.targetId === legacyLaunch.id
      : inverse || edge.relationshipType === 'in-collection' || (edge.relationshipType === 'contributes-to' && (
        itemTypes.get(edge.targetId) === 'feature' ? featureParents.get(edge.sourceId) === edge.targetId : edge.primaryContribution
      ));
    if (!belongs) continue;
    const parent = inverse ? edge.sourceId : edge.targetId;
    const child = inverse ? edge.targetId : edge.sourceId;
    const members = children.get(parent) ?? [];
    members.push(child);
    children.set(parent, members);
  }
  const pending = roots.map((root) => root.id);
  const scopeIds = new Set(pending);
  const projectedRoot = snapshot.source.rootLaunch;
  if (legacyLaunch && typeof projectedRoot === 'string' && [legacyLaunch.id, legacyLaunch.issueKey, legacyLaunch.launchKey].includes(projectedRoot)) {
    for (const item of snapshot.items) {
      if (item.launchMember && !item.boundary && !scopeIds.has(item.id)) {
        scopeIds.add(item.id);
        memberIds.add(item.id);
        pending.push(item.id);
      }
    }
  }
  while (pending.length) {
    for (const child of children.get(pending.pop()!) ?? []) {
      if (scopeIds.has(child) || (!legacyLaunch && itemTypes.get(child) === 'release')) continue;
      const releases = placement?.work.get(child);
      if (releases?.length && !releases.some((id) => releaseIds.has(id))) continue;
      scopeIds.add(child);
      memberIds.add(child);
      pending.push(child);
    }
  }
  for (const [work, releases] of placement?.work ?? []) {
    if (releases.length === 1 && releaseIds.has(releases[0]!) && !scopeIds.has(work)) {
      memberIds.add(work);
      scopeIds.add(work);
    }
  }
  for (const edge of active) {
    if (legacyLaunch ? edge.relationshipType === 'part-of-launch' : edge.relationshipType !== 'depends-on') continue;
    if (scopeIds.has(edge.sourceId) && !scopeIds.has(edge.targetId)) boundaryIds.add(edge.targetId);
    if (scopeIds.has(edge.targetId) && !scopeIds.has(edge.sourceId)) boundaryIds.add(edge.sourceId);
  }
  return { itemIds: new Set([...scopeIds, ...boundaryIds]), memberIds, boundaryIds, roots, releaseFiltered };
}

/** Release dependencies remain available to the graph and details, outside the timeline rows. */
export function timelineItemInScope(item: TimelineItem, scope: ReturnType<typeof timelineScopeSelection>) {
  return scope.releaseFiltered
    ? (item.primaryType === 'release' ? scope.roots.some((root) => root.id === item.id) : scope.memberIds.has(item.id))
    : scope.itemIds.has(item.id);
}

export function timelineReleaseRows(
  items: TimelineItem[], allItems: TimelineItem[], relationships: TimelineRelationship[], showFeatureParents: boolean,
): TimelineItem[] {
  if (!showFeatureParents) return items;
  const placement = timelineReleaseMembership(allItems, relationships);
  const visible = new Set(items.map((item) => item.id));
  const supportingFeatures = new Set<string>();
  for (const item of items) {
    const feature = placement.features.get(item.id);
    const releases = placement.work.get(item.id);
    if (feature && releases?.length === 1 && visible.has(releases[0]!) && !visible.has(feature)) {
      supportingFeatures.add(feature);
    }
  }
  return [...items, ...allItems.filter((item) => !item.archived && supportingFeatures.has(item.id))];
}

export function timelineDisplayRows(
  items: TimelineItem[], snapshot: TimelineSnapshot,
  { summaryRows, featureSummaryRows, sort, releaseSort }: TimelineDocument['view'],
): ContainedRow[] {
  const { items: allItems, relationships } = snapshot;
  const linkedIds = new Set(relationships.flatMap((edge) => [edge.sourceId, edge.targetId]));
  const required = new Set(items.filter((item) => linkedIds.has(item.id) || item.primaryType !== 'task' || isComplete(item)).map((item) => item.id));
  if (!summaryRows && !featureSummaryRows) {
    return containedRows(items.filter((item) => hasTimelineDates(item) || required.has(item.id)), new Map(), sort, releaseSort);
  }
  const tree = releaseTimelineTree(items, allItems, relationships, summaryRows, featureSummaryRows);
  for (const key of tree.aliases.keys()) required.add(key);
  return timelineSummaryRows(tree.items, tree.parents, required, sort, releaseSort).map((row) => {
    const source = tree.aliases.get(row.item.id);
    return source ? { ...row, item: source, key: row.item.id } : row;
  });
}

const ROLLUP_STATES = {
  done: 'done',
  started: 'in progress',
  review: 'awaiting review',
  unstarted: 'open',
  backlog: 'in backlog',
  cancelled: 'cancelled',
} as const;

export function timelineRollupState(item: TimelineItem): keyof typeof ROLLUP_STATES {
  const category = item.statusCategory;
  if (item.awaitingReview && !isComplete(item) && category !== 'done' && category !== 'cancelled') return 'review';
  if (category && Object.hasOwn(ROLLUP_STATES, category)) return category as keyof typeof ROLLUP_STATES;
  const status = (item.status ?? item.workflow ?? '').trim().toLowerCase();
  if (CANCELLED_WORKFLOWS.has(status)) return 'cancelled';
  if (isComplete(item)) return 'done';
  if (status === 'backlog') return 'backlog';
  if (status === 'in-progress') return 'started';
  return 'unstarted';
}

export function timelineStatusCounts(items: Iterable<TimelineItem>): string {
  const counts = new Map<keyof typeof ROLLUP_STATES, number>();
  for (const item of items) {
    const state = timelineRollupState(item);
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  return (Object.keys(ROLLUP_STATES) as (keyof typeof ROLLUP_STATES)[]).flatMap((state) => {
    const count = counts.get(state);
    return count ? [`${count} ${ROLLUP_STATES[state]}`] : [];
  }).join(', ');
}

export function timelineRollupLabels(rows: ContainedRow[], unfilteredRows: ContainedRow[]): Map<string, string> {
  const labels = new Map<string, string>();
  const unfilteredIndices = new Map(unfilteredRows.map((row, index) => [row.key ?? row.item.id, index]));
  rows.forEach((row, index) => {
    const key = row.key ?? row.item.id;
    const unfilteredIndex = unfilteredIndices.get(key);
    const shown = timelineDescendants(rows, index);
    const all = unfilteredIndex === undefined ? new Map(shown) : timelineDescendants(unfilteredRows, unfilteredIndex);
    for (const [id, item] of shown) all.set(id, item);
    if (!all.size) return;
    const hidden = all.size - shown.size;
    labels.set(key, `${all.size} ${all.size === 1 ? 'item' : 'items'} · ${timelineStatusCounts(all.values())}${hidden ? ` · ${hidden} hidden by filters` : ''}`);
  });
  return labels;
}

export function openTimelinePredecessors(
  id: string, relationships: TimelineRelationship[], items: ReadonlyMap<string, TimelineItem>,
  descendants: ReadonlyMap<string, TimelineItem> = new Map(),
): { item: TimelineItem; blocks: TimelineItem[] }[] {
  const blockers = new Map<string, { item: TimelineItem; blocks: Map<string, TimelineItem> }>();
  for (const edge of relationships) {
    if (edge.relationshipType !== 'depends-on' || (edge.state !== 'active' && edge.state !== 'blocked')) continue;
    if (edge.sourceId !== id && !descendants.has(edge.sourceId)) continue;
    if (edge.targetId === id || descendants.has(edge.targetId)) continue;
    const item = items.get(edge.targetId);
    if (!item || item.archived || isComplete(item)) continue;
    const entry = blockers.get(item.id) ?? { item, blocks: new Map<string, TimelineItem>() };
    const child = descendants.get(edge.sourceId);
    if (child) entry.blocks.set(child.id, child);
    blockers.set(item.id, entry);
  }
  return [...blockers.values()].sort((a, b) => a.item.title.localeCompare(b.item.title) || a.item.id.localeCompare(b.item.id))
    .map(({ item, blocks }) => ({ item, blocks: [...blocks.values()] }));
}

export function contextualDependencies(
  snapshot: TimelineSnapshot,
  scope: Pick<ReturnType<typeof timelineScopeSelection>, 'itemIds' | 'boundaryIds'>,
): Map<string, string[]> {
  const items = new Map(snapshot.items.map((item) => [item.id, item]));
  const descriptions = new Map<string, string[]>();
  for (const edge of snapshot.relationships) {
    if (edge.state !== 'active' || edge.relationshipType !== 'depends-on') continue;
    const predecessor = scope.boundaryIds.has(edge.targetId);
    const contextId = predecessor ? edge.targetId : edge.sourceId;
    const memberId = predecessor ? edge.sourceId : edge.targetId;
    const member = items.get(memberId);
    if (!scope.boundaryIds.has(contextId) || scope.boundaryIds.has(memberId) || !scope.itemIds.has(memberId) || !member) continue;
    const mode = edge.dependencyMode ?? 'finish-to-start';
    const lag = edge.leadLagDays ? ` · ${edge.leadLagDays > 0 ? '+' : ''}${edge.leadLagDays}d` : '';
    const description = `${predecessor ? 'Predecessor to' : 'Successor to'} ${member.issueKey || member.title} · ${mode}${lag}`;
    const entries = descriptions.get(contextId) ?? [];
    if (!entries.includes(description)) entries.push(description);
    descriptions.set(contextId, entries);
  }
  for (const entries of descriptions.values()) entries.sort();
  return descriptions;
}

/** Recompute the reader's hard-serial schedule on the selected subgraph. */
export function calculateCriticalPath(items: TimelineItem[], relationships: TimelineRelationship[], summaryIds: ReadonlySet<string>) {
  const durations = new Map(items
    .filter((item) => !item.boundary && !item.archived && item.milestoneKind !== 'index'
      && !summaryIds.has(item.id) && item.primaryType !== 'release' && item.primaryType !== 'launch')
    .map((item) => [item.id, item.durationDays]));
  const successors = new Map<string, { id: string; target: string; offset: number }[]>();
  const indegree = new Map<string, number>();
  for (const edge of relationships) {
    if (edge.relationshipType !== 'depends-on' || edge.state !== 'active' || edge.hardness !== 'hard-serial') continue;
    const predecessor = durations.get(edge.targetId);
    const successor = durations.get(edge.sourceId);
    if (predecessor === undefined || successor === undefined) continue;
    const lag = edge.leadLagDays;
    const offsets = {
      'finish-to-start': predecessor + lag,
      'start-to-start': lag,
      'finish-to-finish': predecessor - successor + lag,
      'start-to-finish': -successor + lag,
    };
    const outgoing = successors.get(edge.targetId) ?? [];
    outgoing.push({ id: edge.id, target: edge.sourceId, offset: offsets[edge.dependencyMode ?? 'finish-to-start'] });
    successors.set(edge.targetId, outgoing);
    indegree.set(edge.targetId, indegree.get(edge.targetId) ?? 0);
    indegree.set(edge.sourceId, (indegree.get(edge.sourceId) ?? 0) + 1);
  }

  const order = [...indegree].filter(([, degree]) => degree === 0).map(([id]) => id);
  const earliest = new Map([...indegree.keys()].map((id) => [id, 0]));
  for (const id of order) {
    for (const edge of successors.get(id) ?? []) {
      earliest.set(edge.target, Math.max(earliest.get(edge.target)!, earliest.get(id)! + edge.offset));
      const degree = indegree.get(edge.target)! - 1;
      indegree.set(edge.target, degree);
      if (degree === 0) order.push(edge.target);
    }
  }

  const summary: CriticalPathSummary = { durationDays: 0, itemIds: [], cycleItemIds: [...indegree].filter(([, degree]) => degree > 0).map(([id]) => id).sort() };
  const slackById = new Map<string, number>();
  const edgeIds = new Set<string>();
  if (!order.length || summary.cycleItemIds.length) return { summary, slackById, edgeIds };

  const duration = order.reduce((longest, id) => Math.max(longest, earliest.get(id)! + durations.get(id)!), 0);
  const latest = new Map<string, number>();
  for (const id of order.reverse()) {
    const start = (successors.get(id) ?? []).reduce((limit, edge) => Math.min(limit, latest.get(edge.target)! - edge.offset), duration - durations.get(id)!);
    latest.set(id, start);
    slackById.set(id, Math.max(0, Math.round((start - earliest.get(id)!) * 100) / 100));
  }
  summary.durationDays = Math.round(duration * 100) / 100;
  summary.itemIds = [...slackById].filter(([, slack]) => slack === 0).map(([id]) => id).sort();
  for (const id of summary.itemIds) {
    for (const edge of successors.get(id) ?? []) {
      if (slackById.get(edge.target) === 0 && Math.abs(earliest.get(edge.target)! - earliest.get(id)! - edge.offset) < 0.005) edgeIds.add(edge.id);
    }
  }
  return { summary, slackById, edgeIds };
}

export function pullRequestReference(item: TimelineItem): { number: number | null; url: string | null } {
  const safeUrl = safeHttpsUrl(item.pullRequestUrl);
  const number = positiveInteger(item.pullRequestNumber) ?? pullRequestNumberFromUrl(safeUrl);
  return { number, url: safeUrl };
}

export function deliveryReferences(item: TimelineItem): Array<{ repository: string | null; number: number | null; url: string | null }> {
  const derived = item.deliveryAttribution?.references ?? [];
  if (derived.length) {
    return derived.map((reference) => ({
      repository: reference.repository,
      number: reference.number,
      url: safeHttpsUrl(reference.url),
    }));
  }
  const legacy = pullRequestReference(item);
  return legacy.number != null || legacy.url != null
    ? [{ repository: null, ...legacy }]
    : [];
}

export function effectiveDeliverableProgress(item: TimelineItem): number {
  if (isComplete(item)) return 100;
  if (typeof item.progress !== 'number' || !Number.isFinite(item.progress)) return 0;
  return Math.max(0, Math.min(100, item.progress));
}

export function derivedMilestoneProgress(deliverables: TimelineItem[]): number {
  if (!deliverables.length) return 0;
  const total = deliverables.reduce((sum, item) => sum + effectiveDeliverableProgress(item), 0);
  return Math.round(total / deliverables.length);
}

function isReportableMilestone(item: TimelineItem): boolean {
  return item.primaryType === 'milestone' && !item.archived && !item.boundary && item.milestoneKind !== 'index';
}

function milestoneDeliverables(
  items: TimelineItem[],
  relationships: TimelineRelationship[],
  milestoneId: string,
): { deliverables: TimelineItem[]; releaseIds: Set<string> } {
  const itemsById = new Map(items.filter((item) => !item.archived).map((item) => [item.id, item]));
  const primary = new Set<string>();
  const releaseIds = new Set<string>();
  const members = new Map<string, Set<string>>();
  const collections = new Map<string, Set<string>>();
  const contributingFeatures = new Map<string, Set<string>>();
  const containers = new Set(['milestone', 'release', 'launch']);
  const addMember = (index: Map<string, Set<string>>, parent: string, child: string) => {
    const children = index.get(parent) ?? new Set<string>();
    children.add(child);
    index.set(parent, children);
  };
  for (const edge of relationships) {
    if (edge.state !== 'active') continue;
    const inverse = edge.relationshipType === 'has-item';
    const child = itemsById.get(inverse ? edge.targetId : edge.sourceId);
    const parent = itemsById.get(inverse ? edge.sourceId : edge.targetId);
    if (!child || !parent || child.id === parent.id) continue;
    const isMember = inverse || edge.relationshipType === 'in-collection';
    const isPrimary = edge.relationshipType === 'contributes-to' && edge.primaryContribution;
    if (isPrimary && parent.id === milestoneId && !child.boundary) primary.add(child.id);
    if (isMember || edge.relationshipType === 'part-of-launch') addMember(collections, child.id, parent.id);
    if (isMember) {
      addMember(members, parent.id, child.id);
      if (parent.id === milestoneId && child.primaryType === 'release') releaseIds.add(child.id);
    }
    if ((isMember || isPrimary) && child.id === milestoneId && parent.primaryType === 'release') releaseIds.add(parent.id);
    if (edge.relationshipType === 'contributes-to' && parent.primaryType === 'feature'
      && ['task', 'bug', 'gap', 'surface-gap'].includes(child.primaryType)) addMember(contributingFeatures, child.id, parent.id);
  }
  const ids = primary.size ? primary : new Set([...(members.get(milestoneId) ?? [])]
    .filter((id) => !containers.has(itemsById.get(id)!.primaryType)));
  if (releaseIds.size) {
    const releasesAbove = (starts: Iterable<string> = []) => {
      const seen = new Set<string>();
      const releases = new Set<string>();
      const pending = [...starts];
      while (pending.length) {
        const parent = pending.pop()!;
        if (seen.has(parent)) continue;
        seen.add(parent);
        if (itemsById.get(parent)!.primaryType === 'release') releases.add(parent);
        else pending.push(...(collections.get(parent) ?? []));
      }
      return releases;
    };
    ids.clear();
    for (const item of itemsById.values()) {
      if (item.boundary || containers.has(item.primaryType) || item.primaryType === 'feature') continue;
      const ownReleases = releasesAbove(collections.get(item.id));
      if (ownReleases.size) {
        if ([...ownReleases].some((id) => releaseIds.has(id))) ids.add(item.id);
      } else {
        const inherited = releasesAbove(contributingFeatures.get(item.id));
        if (inherited.size === 1 && [...inherited].some((id) => releaseIds.has(id))) ids.add(item.id);
      }
    }
  }
  return { deliverables: [...ids].map((id) => itemsById.get(id)!).filter((item) => !item.boundary), releaseIds };
}

function milestoneAchieved(milestone: TimelineItem): boolean {
  return isComplete(milestone) && milestone.statusCategory !== 'cancelled' && !CANCELLED_WORKFLOWS.has(String(milestone.workflow ?? '').toLowerCase());
}

function applyDerivedMilestoneProgress(
  items: TimelineItem[],
  relationships: TimelineRelationship[],
): void {
  for (const milestone of items.filter(isReportableMilestone)) {
    milestone.progress = milestoneAchieved(milestone)
      ? 100
      : derivedMilestoneProgress(milestoneDeliverables(items, relationships, milestone.id).deliverables);
  }
}

export function isActiveExecutableItem(item: TimelineItem): boolean {
  if (isComplete(item) || item.primaryType === 'milestone') return false;
  const types = new Set([item.primaryType, ...item.typeTags].map((value) => value.toLowerCase()));
  return [...types].some((value) => EXECUTABLE_TYPES.has(value));
}

export function activeUnscheduledItems(items: TimelineItem[]): TimelineItem[] {
  return items.filter((item) =>
    isActiveExecutableItem(item)
    && !item.startDate
    && !item.dueDate
    && !item.forecastDate);
}

export function itemReference(item: TimelineItem): string {
  return item.issueKey || item.id;
}

export function relationshipLabel(edge: TimelineRelationship, inverse = false): string {
  return inverse ? RELATIONSHIP_LABELS[edge.relationshipType].inverse : RELATIONSHIP_LABELS[edge.relationshipType].forward;
}

export function milestoneSummaries(snapshot: TimelineSnapshot, now = new Date()): MilestoneSummary[] {
  const today = Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) / DAY_MS);
  return snapshot.milestones.map((milestone) => {
    const { deliverables, releaseIds } = milestoneDeliverables(snapshot.items, snapshot.relationships, milestone.id);
    const complete = deliverables.filter(isComplete).length;
    const overdue = deliverables.filter((item) => {
      const due = dayNumber(item.forecastDate ?? item.dueDate);
      return due !== null && due < today && !isComplete(item);
    });
    const relevant = new Set([milestone.id, ...deliverables.map((item) => item.id)]);
    const validationIds = new Set([...relevant, ...releaseIds]);
    const activeDependencies = snapshot.relationships.filter((edge) =>
      edge.relationshipType === 'depends-on'
      && edge.state === 'active'
      && relevant.has(edge.sourceId));
    const relevantItems = [milestone, ...deliverables];
    const blockedItems = relevantItems.filter((item) => item.executionConstraint === 'blocked');
    const waitingItems = relevantItems.filter((item) => item.executionConstraint === 'waiting');
    const achieved = milestoneAchieved(milestone);
    const progress = achieved ? 100 : derivedMilestoneProgress(deliverables);
    const scheduleHealth: MilestoneSummary['scheduleHealth'] = achieved
      ? 'achieved'
      : worstScheduleHealth(relevantItems.map((item) => item.scheduleHealth));
    const riskLevel = worstRisk(relevantItems.map((item) => item.riskLevel));
    return {
      milestone,
      deliverables,
      complete,
      overdue,
      activeDependencies,
      blockedItems,
      waitingItems,
      scheduleHealth,
      progress,
      riskLevel,
      validation: snapshot.validation.filter((finding) => finding.code !== 'rollup-no-release-exception'
        && finding.itemIds.some((id) => validationIds.has(id))),
    };
  });
}

function parseItem(raw: unknown): TimelineItem | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.title !== 'string' || typeof raw.primaryType !== 'string') return null;
  const workflow = stringValue(raw.workflow) ?? stringValue(raw.status);
  const legacyStatus = String(raw.status ?? '').toLowerCase();
  const legacyBlocked = legacyStatus === 'blocked';
  const legacyAtRisk = legacyStatus === 'at-risk';
  const item: TimelineItem = {
    id: raw.id,
    issueKey: stringValue(raw.issueKey),
    primaryType: raw.primaryType,
    typeTags: stringArray(raw.typeTags).length ? stringArray(raw.typeTags) : [raw.primaryType],
    title: raw.title,
    workflow: legacyBlocked || legacyAtRisk ? 'in-progress' : workflow,
    status: stringValue(raw.status),
    statusCategory: stringValue(raw.statusCategory),
    ...(raw.awaitingReview === true ? { awaitingReview: true } : {}),
    isComplete: typeof raw.isComplete === 'boolean' ? raw.isComplete : undefined,
    archived: raw.archived === true,
    milestoneKind: raw.milestoneKind === 'index' ? 'index' : undefined,
    priority: stringValue(raw.priority),
    ownerLabel: stringValue(raw.ownerLabel),
    startDate: stringValue(raw.startDate),
    dueDate: stringValue(raw.dueDate),
    forecastDate: stringValue(raw.forecastDate),
    progress: clampPercent(finiteNumber(raw.progress)),
    scheduleHealth: enumValue(raw.scheduleHealth, SCHEDULE_HEALTH) ?? (legacyAtRisk ? 'at-risk' : 'on-track'),
    scheduleHealthReasons: stringArray(raw.scheduleHealthReasons),
    executionConstraint: enumValue(raw.executionConstraint, EXECUTION_CONSTRAINTS) ?? (legacyBlocked ? 'blocked' : 'clear'),
    impact: boundedInteger(raw.impact, 1, 5),
    likelihood: boundedInteger(raw.likelihood, 1, 5),
    riskScore: finiteNumber(raw.riskScore),
    riskLevel: enumValue(raw.riskLevel, RISK_LEVELS) ?? 'low',
    riskReasons: stringArray(raw.riskReasons),
    riskDurability: stringValue(raw.riskDurability),
    recoverability: stringValue(raw.recoverability),
    evidenceConfidence: stringValue(raw.evidenceConfidence),
    technicalUncertainty: stringValue(raw.technicalUncertainty),
    capacityPressure: stringValue(raw.capacityPressure),
    gate: stringValue(raw.gate),
    launchScoped: raw.launchScoped === true || raw.launchScope === 'launch',
    launchKey: stringValue(raw.launchKey),
    launchMember: raw.launchMember === true,
    boundary: raw.boundary === true,
    primaryMilestoneId: stringValue(raw.primaryMilestoneId),
    scheduleSlackDays: finiteNumber(raw.scheduleSlackDays),
    criticalPathSlackDays: finiteNumber(raw.criticalPathSlackDays),
    durationDays: Math.max(1, Math.round(finiteNumber(raw.durationDays) ?? 1)),
    isCritical: raw.isCritical === true,
    pullRequestNumber: positiveInteger(raw.pullRequestNumber) ?? pullRequestNumberFromUrl(stringValue(raw.pullRequestUrl)),
    pullRequestUrl: stringValue(raw.pullRequestUrl),
    deliveryAttribution: parseDeliveryAttribution(raw.deliveryAttribution),
    updated: stringValue(raw.updated),
  };
  const inherited = isRecord(raw.inheritedTarget) ? raw.inheritedTarget : null;
  if (!item.startDate && !item.dueDate && !item.forecastDate && !item.archived && !isComplete(item)
    && inherited && typeof inherited.date === 'string' && dayNumber(inherited.date) !== null
    && typeof inherited.releaseId === 'string' && typeof inherited.releaseTitle === 'string') {
    item.inheritedTarget = { date: inherited.date, releaseId: inherited.releaseId, releaseTitle: inherited.releaseTitle };
  }
  return item;
}

function parseDeliveryAttribution(raw: unknown): TimelineItem['deliveryAttribution'] | undefined {
  if (!isRecord(raw)) return undefined;
  const authority = enumValue(raw.authority, new Set(['native-fields', 'cross-repo-body', 'none'] as const));
  const state = enumValue(raw.state, new Set(['attributed', 'invalid', 'unattributed'] as const));
  const receiptId = stringValue(raw.receiptId);
  if (!authority || !state || !receiptId || !Array.isArray(raw.references) || !Array.isArray(raw.validation)) return undefined;
  const references = raw.references.flatMap((value) => {
    if (!isRecord(value)) return [];
    const number = positiveInteger(value.number);
    const url = safeHttpsUrl(stringValue(value.url));
    const repository = stringValue(value.repository);
    if (number == null && url == null) return [];
    return [{ repository, number, url }];
  });
  const validation = raw.validation.flatMap((value) => {
    if (!isRecord(value)) return [];
    const code = stringValue(value.code);
    const message = stringValue(value.message);
    if (!code || !message || value.severity !== 'warning') return [];
    return [{ code, severity: 'warning' as const, message }];
  });
  const evidenceSource = enumValue(
    raw.evidenceSource,
    new Set(['collaborative-content', 'local-snapshot', 'empty'] as const),
  ) ?? null;
  return { authority, state, references, validation, evidenceSource, receiptId };
}

function parseRelationship(raw: unknown): TimelineRelationship | null {
  if (!isRecord(raw) || typeof raw.sourceId !== 'string' || typeof raw.targetId !== 'string') return null;
  const legacyKind = stringValue(raw.kind);
  const legacyMap: Record<string, RelationshipType> = {
    blocker: 'depends-on',
    'waiting-on': 'depends-on',
    related: 'related',
    source: 'evidences',
    milestone: 'contributes-to',
  };
  const relationshipType = enumValue(raw.relationshipType, RELATIONSHIP_TYPES)
    ?? enumValue(raw.kind, RELATIONSHIP_TYPES)
    ?? (legacyKind ? legacyMap[legacyKind] : undefined);
  if (!relationshipType) return null;
  const directedness = stringValue(raw.directedness);
  const state = enumValue(raw.state, RELATIONSHIP_STATES)
    ?? enumValue(raw.status, RELATIONSHIP_STATES)
    ?? 'active';
  return {
    id: stringValue(raw.id) ?? `legacy:${raw.sourceId}:${relationshipType}:${raw.targetId}`,
    issueKey: stringValue(raw.issueKey),
    sourceId: raw.sourceId,
    sourceIssueKey: stringValue(raw.sourceIssueKey),
    sourceTitle: stringValue(raw.sourceTitle),
    targetId: raw.targetId,
    targetIssueKey: stringValue(raw.targetIssueKey),
    targetTitle: stringValue(raw.targetTitle),
    targetType: stringValue(raw.targetType),
    relationshipType,
    directed: raw.directed !== false && directedness !== 'symmetric' && relationshipType !== 'related',
    state,
    dependencyMode: enumValue(raw.dependencyMode, DEPENDENCY_MODES) ?? (relationshipType === 'depends-on' ? 'finish-to-start' : null),
    hardness: enumValue(raw.hardness, HARDNESS_LEVELS),
    leadLagDays: finiteNumber(raw.leadLagDays) ?? 0,
    clearingCondition: stringValue(raw.clearingCondition),
    ownerLabel: stringValue(raw.ownerLabel),
    primaryContribution: raw.primaryContribution === true || raw.contributionRole === 'primary' || legacyKind === 'milestone',
    contributionRole: stringValue(raw.contributionRole),
    scopeRole: stringValue(raw.scopeRole),
    entryEvidenceIds: relationshipItemIds(raw.entryEvidenceIds ?? raw.entryEvidence),
    exitEvidenceIds: relationshipItemIds(raw.exitEvidenceIds ?? raw.exitEvidence),
    evidenceSourceIds: relationshipItemIds(raw.evidenceSourceIds ?? raw.evidenceSources),
    effectiveRevision: stringValue(raw.effectiveRevision),
    created: stringValue(raw.created),
    updated: stringValue(raw.updated),
    targetInSnapshot: raw.targetInSnapshot === true,
    legacy: raw.legacy !== false,
  };
}

function hydrateRelationshipDimensions(items: TimelineItem[], relationships: TimelineRelationship[]): void {
  if (!relationships.length) return;
  const itemsById = new Map(items.map((item) => [item.id, item]));
  const milestoneIds = new Set(items.filter((item) => item.primaryType === 'milestone').map((item) => item.id));
  const primaryBySource = new Map<string, Set<string>>();
  const adjacency = new Map(items.map((item) => [item.id, new Set<string>()]));

  for (const edge of relationships) {
    if (edge.state !== 'active') continue;
    if (edge.relationshipType === 'contributes-to' && edge.primaryContribution && milestoneIds.has(edge.targetId)) {
      const targets = primaryBySource.get(edge.sourceId) ?? new Set<string>();
      targets.add(edge.targetId);
      primaryBySource.set(edge.sourceId, targets);
    }
    if (itemsById.has(edge.sourceId) && itemsById.has(edge.targetId)) {
      adjacency.get(edge.sourceId)?.add(edge.targetId);
      adjacency.get(edge.targetId)?.add(edge.sourceId);
    }
  }

  const launchConnected = new Set(milestoneIds);
  const queue = [...milestoneIds].sort();
  while (queue.length) {
    const itemId = queue.shift();
    if (!itemId) continue;
    for (const relatedId of [...(adjacency.get(itemId) ?? [])].sort()) {
      if (!launchConnected.has(relatedId)) {
        launchConnected.add(relatedId);
        queue.push(relatedId);
      }
    }
  }

  for (const item of items) {
    const primaryIds = [...(primaryBySource.get(item.id) ?? [])].sort();
    item.primaryMilestoneId = primaryIds.length === 1 ? primaryIds[0] : null;
    item.launchScoped = item.launchScoped || launchConnected.has(item.id);
  }
}

function parseFinding(raw: unknown): ValidationFinding | null {
  if (!isRecord(raw) || typeof raw.code !== 'string' || typeof raw.message !== 'string') return null;
  const severity = raw.severity === 'error' || raw.severity === 'info' ? raw.severity : 'warning';
  return {
    code: raw.code,
    severity,
    message: raw.message,
    itemIds: stringArray(raw.itemIds),
    relationshipIds: stringArray(raw.relationshipIds),
  };
}

function worstScheduleHealth(values: ScheduleHealth[]): ScheduleHealth {
  if (values.includes('late')) return 'late';
  if (values.includes('at-risk')) return 'at-risk';
  return 'on-track';
}

function worstRisk(values: RiskLevel[]): RiskLevel {
  const order: RiskLevel[] = ['low', 'medium', 'high', 'critical'];
  return values.reduce((worst, value) => order.indexOf(value) > order.indexOf(worst) ? value : worst, 'low');
}

function enumValue<T extends string>(raw: unknown, allowed: Set<T>): T | undefined {
  return typeof raw === 'string' && allowed.has(raw as T) ? raw as T : undefined;
}

function enumArray<T extends string>(raw: unknown, allowed: Set<T>, fallback: T[]): T[] {
  if (!Array.isArray(raw)) return [...fallback];
  return [...new Set(raw.filter((value): value is T => typeof value === 'string' && allowed.has(value as T)))];
}

function stringValue(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim() ? raw : null;
}

function stringArray(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((value): value is string => typeof value === 'string') : [];
}

function relationshipItemIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ids = raw.flatMap((value) => {
    if (typeof value === 'string') return [value];
    if (!isRecord(value)) return [];
    const itemId = stringValue(value.itemId) ?? stringValue(value.id);
    return itemId ? [itemId] : [];
  });
  return [...new Set(ids)];
}

function finiteNumber(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

function positiveInteger(raw: unknown): number | null {
  if (typeof raw === 'string' && /^#?\d+$/.test(raw.trim())) raw = Number(raw.trim().replace(/^#/, ''));
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : null;
}

function safeHttpsUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function pullRequestNumberFromUrl(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const match = raw.match(/\/pull\/(\d+)(?:[/?#]|$)/i);
  return match ? positiveInteger(match[1]) : null;
}

function boundedInteger(raw: unknown, min: number, max: number): number | null {
  const value = finiteNumber(raw);
  if (value === null) return null;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function clampPercent(value: number | null): number | null {
  return value === null ? null : Math.max(0, Math.min(100, value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
