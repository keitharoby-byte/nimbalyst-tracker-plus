import type { DependencyMode, ReleaseSort, TimelineItem, TimelineRelationship, TimelineSort } from './types';

export interface Point { x: number; y: number }

export const TIMELINE_LABEL_WIDTH = { min: 220, default: 320, max: 1000 };

export function clampTimelineLabelWidth(width: number): number {
  return Math.min(TIMELINE_LABEL_WIDTH.max, Math.max(TIMELINE_LABEL_WIDTH.min, Math.round(width)));
}

export interface ContainedRow {
  item: TimelineItem;
  /** View identity for repeated feature rows. Tracker identity remains item.id. */
  key?: string;
  /** Feature rows inside a release take their span from displayed descendants. */
  releaseFeature?: boolean;
  /** Zero for a row that nothing contains. */
  depth: number;
  childCount: number;
  /** Index of the last row inside this one; equals its own index for a leaf. */
  lastIndex: number;
  /** Levels of containers nested inside this one; zero for a leaf. */
  nestedLevels: number;
  /** For each ancestor level, whether the tree line continues below this row. */
  rails: boolean[];
}

export function timelineReleaseMembership(items: TimelineItem[], relationships: TimelineRelationship[]) {
  const types = new Map(items.filter((item) => !item.archived).map((item) => [item.id, item.primaryType]));
  const parents = new Map<string, Set<string>>();
  const contributingFeatures = new Map<string, Set<string>>();
  for (const edge of relationships) {
    if (edge.state !== 'active') continue;
    const inverse = edge.relationshipType === 'has-item';
    const [child, parent] = inverse ? [edge.targetId, edge.sourceId] : [edge.sourceId, edge.targetId];
    const parentType = types.get(parent);
    if (!parentType || !types.has(child) || child === parent) continue;
    if (edge.relationshipType === 'contributes-to' && parentType === 'feature' && ['task', 'bug'].includes(types.get(child)!)) {
      const candidates = contributingFeatures.get(child) ?? new Set<string>();
      candidates.add(parent);
      contributingFeatures.set(child, candidates);
    }
    if (!inverse && edge.relationshipType !== 'in-collection' && edge.relationshipType !== 'part-of-launch'
      && !(edge.relationshipType === 'contributes-to' && edge.primaryContribution && ['release', 'milestone'].includes(parentType))) continue;
    const candidates = parents.get(child) ?? new Set<string>();
    candidates.add(parent);
    parents.set(child, candidates);
  }
  const direct = (id: string) => [...(parents.get(id) ?? [])].filter((parent) => types.get(parent) === 'release');
  const releases = (id: string): string[] => {
    const directReleases = direct(id);
    if (directReleases.length) return directReleases;
    const seen = new Set([id]);
    const found = new Set<string>();
    const pending = [...(parents.get(id) ?? [])];
    while (pending.length) {
      const parent = pending.pop()!;
      if (seen.has(parent)) continue;
      seen.add(parent);
      if (types.get(parent) === 'release') found.add(parent);
      else pending.push(...(parents.get(parent) ?? []));
    }
    return [...found];
  };
  const features = featureContributionParentIds(items.filter((item) => !item.archived), relationships);
  const work = new Map<string, string[]>();
  for (const item of items) {
    if (['release', 'milestone', 'launch', 'feature'].includes(item.primaryType) || item.archived) continue;
    const own = releases(item.id);
    const feature = features.get(item.id);
    const inherited = item.inheritedTarget?.releaseId;
    if (own.length) work.set(item.id, own);
    else if (inherited && types.get(inherited) === 'release') work.set(item.id, [inherited]);
    else if (feature) work.set(item.id, releases(feature));
    else work.set(item.id, [...new Set([...(contributingFeatures.get(item.id) ?? [])].flatMap(releases))]);
  }
  return { releases, work, features };
}

export function releaseTimelineTree(
  visible: TimelineItem[], all: TimelineItem[], relationships: TimelineRelationship[],
  containerSummaries: boolean, featureSummaries: boolean,
) {
  const parents = containmentParentIds(all, relationships, { containerSummaries, featureSummaries });
  const aliases = new Map<string, TimelineItem>();
  for (const item of visible) if (item.boundary) parents.delete(item.id);
  if (!containerSummaries) return { items: visible, parents, aliases };
  const originalParents = new Map(parents);
  const placement = timelineReleaseMembership(all, relationships);
  const byId = new Map(visible.map((item) => [item.id, item]));
  const types = new Map(all.map((item) => [item.id, item.primaryType]));
  const usedKeys = new Set(all.map((item) => item.id));
  const branches = new Map<string, Map<string, string>>();
  const parentWithinRelease = (itemId: string, releaseId: string) => {
    const parent = originalParents.get(itemId);
    return parent !== undefined && types.get(parent) !== 'feature' && isWithin(parent, releaseId, originalParents)
      ? parent : releaseId;
  };
  const place = (child: string, parent: string) => {
    if (isWithin(parent, child, parents)) parents.delete(child);
    else parents.set(child, parent);
  };
  const addBranch = (featureId: string, releaseId: string) => {
    const release = byId.get(releaseId);
    if (!featureSummaries || release?.primaryType !== 'release' || release.boundary) return undefined;
    const feature = byId.get(featureId);
    if (!feature || feature.boundary) return undefined;
    const keys = branches.get(featureId) ?? new Map<string, string>();
    branches.set(featureId, keys);
    const existing = keys.get(releaseId);
    if (existing) return existing;
    let key = JSON.stringify([featureId, releaseId]);
    while (usedKeys.has(key)) key += ':';
    usedKeys.add(key);
    keys.set(releaseId, key);
    aliases.set(key, feature);
    place(key, parentWithinRelease(featureId, releaseId));
    return key;
  };
  // A feature can have a view branch for each explicit release and each
  // release represented by its visible work. Only the feature is repeated.
  for (const item of visible) {
    if (item.primaryType !== 'feature') continue;
    for (const release of placement.releases(item.id)) addBranch(item.id, release);
  }
  const usesOriginal = new Set<string>();
  for (const item of visible) {
    if (item.boundary) continue;
    const releases = placement.work.get(item.id);
    if (!releases) continue;
    const originalParent = originalParents.get(item.id);
    const originalFeature = originalParent !== undefined && types.get(originalParent) === 'feature' ? originalParent : undefined;
    const feature = featureSummaries ? placement.features.get(item.id) ?? originalFeature : originalFeature;
    const visibleFeature = feature && byId.get(feature);
    if (releases.length > 1) {
      parents.delete(item.id);
      continue;
    }
    const release = releases[0];
    if (release) {
      const branch = feature && addBranch(feature, release);
      if (branch) place(item.id, branch);
      else if (feature && visibleFeature && !visibleFeature.boundary
        && (!byId.has(release) || (!featureSummaries && isWithin(feature, release, originalParents)))) {
        usesOriginal.add(feature);
        place(item.id, feature);
      } else {
        place(item.id, parentWithinRelease(item.id, release));
      }
    } else if (feature && visibleFeature && !visibleFeature.boundary) {
      usesOriginal.add(feature);
      place(item.id, feature);
    }
  }
  // Move remaining native children with the feature branch when their release
  // is known. Keep the original feature for work without a unique branch.
  for (const item of visible) {
    const parent = parents.get(item.id);
    const keys = parent === undefined ? undefined : branches.get(parent);
    if (!keys || parent === undefined) continue;
    const releases = placement.work.get(item.id) ?? placement.releases(item.id);
    const branch = releases.length === 1 ? keys.get(releases[0]!) : undefined;
    if (branch) place(item.id, branch);
    else usesOriginal.add(parent);
  }
  const items = visible.flatMap((item) => {
    const keys = branches.get(item.id);
    if (!keys) return [item];
    const copies = [...keys.values()].map((id) => ({ ...item, id }));
    if (!usesOriginal.has(item.id)) return copies;
    parents.delete(item.id);
    return [item, ...copies];
  });
  return { items, parents, aliases };
}

/**
 * Containment read from explicit active edges, most specific first. Each entry
 * returns [childId, parentId]. Dependency and reference edges never appear here.
 */
const CONTAINMENT_RULES: Array<(edge: TimelineRelationship) => [string, string] | null> = [
  (edge) => edge.relationshipType === 'contributes-to' && edge.primaryContribution ? [edge.sourceId, edge.targetId] : null,
  (edge) => edge.relationshipType === 'in-collection' ? [edge.sourceId, edge.targetId] : null,
  (edge) => edge.relationshipType === 'has-item' ? [edge.targetId, edge.sourceId] : null,
  (edge) => edge.relationshipType === 'part-of-launch' ? [edge.sourceId, edge.targetId] : null,
];

export function featureContributionParentIds(items: TimelineItem[], relationships: TimelineRelationship[]): Map<string, string> {
  const types = new Map(items.map((item) => [item.id, item.primaryType]));
  const candidates = new Map<string, { all: Set<string>; primary: Set<string> }>();
  for (const edge of relationships) {
    const childType = types.get(edge.sourceId);
    if (edge.state !== 'active' || edge.relationshipType !== 'contributes-to'
      || (childType !== 'task' && childType !== 'bug') || types.get(edge.targetId) !== 'feature') continue;
    const parents = candidates.get(edge.sourceId) ?? { all: new Set<string>(), primary: new Set<string>() };
    parents.all.add(edge.targetId);
    if (edge.primaryContribution) parents.primary.add(edge.targetId);
    candidates.set(edge.sourceId, parents);
  }
  const result = new Map<string, string>();
  for (const [child, { all, primary }] of candidates) {
    const eligible = primary.size ? primary : all;
    if (eligible.size === 1) result.set(child, [...eligible][0]!);
  }
  return result;
}

export function featureContributorCounts(items: TimelineItem[], parents: ReadonlyMap<string, string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const featureId = parents.get(item.id);
    if (featureId !== undefined && !item.boundary) counts.set(featureId, (counts.get(featureId) ?? 0) + 1);
  }
  return counts;
}

/**
 * One container per item. A rule that names several containers is ambiguous and
 * is skipped, so the item falls through to the next, broader rule.
 */
export function containmentParentIds(
  items: TimelineItem[],
  relationships: TimelineRelationship[],
  { containerSummaries = true, featureSummaries = true } = {},
): Map<string, string> {
  const types = new Map(items.map((item) => [item.id, item.primaryType]));
  const result = featureSummaries ? featureContributionParentIds(items, relationships) : new Map<string, string>();
  if (!containerSummaries) return result;
  for (const rule of CONTAINMENT_RULES) {
    const candidates = new Map<string, Set<string>>();
    for (const edge of relationships) {
      if (edge.state !== 'active') continue;
      const pair = rule(edge);
      if (!pair) continue;
      const [child, parent] = pair;
      if (child === parent || !types.has(child) || !types.has(parent) || result.has(child)) continue;
      if (edge.relationshipType === 'contributes-to' && types.get(parent) === 'feature') continue;
      const parents = candidates.get(child) ?? new Set<string>();
      parents.add(parent);
      candidates.set(child, parents);
    }
    for (const [child, parents] of candidates) {
      if (parents.size !== 1) continue;
      const parent = [...parents][0]!;
      if (!isWithin(parent, child, result)) result.set(child, parent);
    }
  }
  return result;
}

/** True when `id` is `ancestorId` or sits anywhere beneath it. */
function isWithin(id: string, ancestorId: string, parents: Map<string, string>): boolean {
  let current: string | undefined = id;
  while (current !== undefined) {
    if (current === ancestorId) return true;
    current = parents.get(current);
  }
  return false;
}

/**
 * Orders the visible items as a containment tree. An item whose container is
 * filtered out moves up to its nearest visible ancestor.
 */
const naturalTitleOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function compareReleases(a: TimelineItem, b: TimelineItem, sort: ReleaseSort): number {
  if (sort !== 'name') {
    const first = sort === 'start' ? a.startDate : a.forecastDate ?? a.dueDate;
    const second = sort === 'start' ? b.startDate : b.forecastDate ?? b.dueDate;
    if (!first && second) return 1;
    if (first && !second) return -1;
    if (first && second && first !== second) {
      return sort === 'start' ? first.localeCompare(second) : second.localeCompare(first);
    }
  }
  return naturalTitleOrder.compare(a.title, b.title) || a.id.localeCompare(b.id);
}

export function containedRows(visible: TimelineItem[], parents: Map<string, string>, sort?: TimelineSort, releaseSort?: ReleaseSort): ContainedRow[] {
  const visibleIds = new Set(visible.map((item) => item.id));
  const children = new Map<string, TimelineItem[]>();
  const roots: TimelineItem[] = [];
  for (const item of visible) {
    let parent = parents.get(item.id);
    while (parent !== undefined && !visibleIds.has(parent)) parent = parents.get(parent);
    if (parent === undefined) roots.push(item);
    else children.set(parent, [...(children.get(parent) ?? []), item]);
  }
  const rows: ContainedRow[] = [];
  const orderReleases = (siblings: TimelineItem[]): TimelineItem[] => {
    if (!releaseSort) return siblings;
    const releases = siblings.filter((item) => item.primaryType === 'release');
    if (releases.length < 2) return siblings;
    releases.sort((a, b) => compareReleases(a, b, releaseSort));
    let nextRelease = 0;
    return siblings.map((item) => item.primaryType === 'release' ? releases[nextRelease++]! : item);
  };
  const append = (item: TimelineItem, depth: number, rails: boolean[], insideRelease: boolean): ContainedRow => {
    const contained = orderReleases(children.get(item.id) ?? []);
    const row: ContainedRow = { item, depth, childCount: contained.length, lastIndex: rows.length, nestedLevels: 0, rails };
    if (insideRelease && item.primaryType === 'feature') row.releaseFeature = true;
    rows.push(row);
    contained.forEach((child, index) => {
      const nested = append(child, depth + 1, [...rails, index < contained.length - 1], insideRelease || item.primaryType === 'release');
      row.nestedLevels = Math.max(row.nestedLevels, nested.nestedLevels + 1);
    });
    row.lastIndex = rows.length - 1;
    return row;
  };
  // Containers first, so loose items do not separate the groups.
  if (sort) roots.sort((a, b) => {
    if (sort === 'date') {
      const first = a.dueDate ?? a.inheritedTarget?.date ?? null;
      const second = b.dueDate ?? b.inheritedTarget?.date ?? null;
      if (first !== second) return first == null ? 1 : second == null ? -1 : first.localeCompare(second);
    }
    return naturalTitleOrder.compare(a.title, b.title) || a.id.localeCompare(b.id);
  });
  const groupedRoots = [...roots.filter((item) => children.has(item.id)), ...roots.filter((item) => !children.has(item.id))];
  for (const item of orderReleases(groupedRoots)) append(item, 0, [], false);
  return rows;
}

export function hasTimelineDates(item: TimelineItem): boolean {
  return Boolean(item.startDate || item.dueDate || item.forecastDate || item.inheritedTarget);
}

/** Keep undated tasks and bugs with their visible roll-up so they can be collapsed with it. */
export function timelineSummaryRows(items: TimelineItem[], parents: Map<string, string>, required: ReadonlySet<string> = new Set(), sort?: TimelineSort, releaseSort?: ReleaseSort): ContainedRow[] {
  const visibleIds = new Set(items.map((item) => item.id));
  const shown = new Set<string>();
  for (const item of items) {
    let parent = parents.get(item.id);
    if (!hasTimelineDates(item) && !required.has(item.id)) {
      if (item.primaryType !== 'task' && item.primaryType !== 'bug') continue;
      while (parent !== undefined && !visibleIds.has(parent)) parent = parents.get(parent);
      if (parent === undefined) continue;
    }
    shown.add(item.id);
    while (parent !== undefined) {
      if (shown.has(parent)) break;
      shown.add(parent);
      parent = parents.get(parent);
    }
  }
  return containedRows(items.filter((item) => shown.has(item.id)), parents, sort, releaseSort);
}

/** Maps rendered rows to the full tree used to calculate roll-up dates. */
export function visibleContainedRows(rows: ContainedRow[], collapsedIds: ReadonlySet<string>) {
  const visible: { row: ContainedRow; sourceIndex: number; collapsed: boolean }[] = [];
  const visibleIndexBySource: number[] = [];
  let hiddenThrough = -1;
  rows.forEach((row, sourceIndex) => {
    if (sourceIndex > hiddenThrough) {
      const collapsed = row.childCount > 0 && collapsedIds.has(row.key ?? row.item.id);
      visible.push({ row, sourceIndex, collapsed });
      if (collapsed) hiddenThrough = row.lastIndex;
    }
    visibleIndexBySource.push(visible.length - 1);
  });
  return visible.map((entry) => ({ ...entry, lastVisibleIndex: visibleIndexBySource[entry.row.lastIndex]! }));
}

/** Use the row identity so repeated feature branches keep their own members. */
export function timelineDescendants(rows: ContainedRow[], index: number): Map<string, TimelineItem> {
  const row = rows[index];
  const descendants = new Map<string, TimelineItem>();
  if (!row) return descendants;
  for (let childIndex = index + 1; childIndex <= row.lastIndex; childIndex += 1) {
    const item = rows[childIndex]!.item;
    if (item.id !== row.item.id) descendants.set(item.id, item);
  }
  return descendants;
}

/** A collapsed branch has no connector endpoint, even when its own bar is visible. */
export function timelineConnectorIndices(
  visible: ReturnType<typeof visibleContainedRows>, geometry: readonly unknown[],
): Map<string, number[]> {
  const indices = new Map<string, number[]>();
  visible.forEach(({ row, collapsed }, index) => {
    if (collapsed || !geometry[index]) return;
    const matches = indices.get(row.item.id) ?? [];
    matches.push(index);
    indices.set(row.item.id, matches);
  });
  return indices;
}

/** Horizontal extent of one drawn row, plus its vertical center. */
export interface RowAnchor { left: number; right: number; y: number }

const STUB = 9;

/**
 * Elbow connector from a predecessor to its dependent. The dependency mode
 * picks which end of each bar the connector leaves and enters. `obstacles` are
 * the bars in the rows between them; the vertical run avoids them if it can.
 */
export function dependencyRoute(
  predecessor: RowAnchor,
  dependent: RowAnchor,
  mode: DependencyMode | null | undefined,
  rowHeight: number,
  obstacles: RowAnchor[] = [],
): Point[] {
  const fromFinish = mode !== 'start-to-start' && mode !== 'start-to-finish';
  const toStart = mode !== 'finish-to-finish' && mode !== 'start-to-finish';
  const start = { x: fromFinish ? predecessor.right : predecessor.left, y: predecessor.y };
  const end = { x: toStart ? dependent.left : dependent.right, y: dependent.y };
  const exit = start.x + (fromFinish ? STUB : -STUB);
  const entry = end.x + (toStart ? -STUB : STUB);

  let candidates: number[];
  if (fromFinish && toStart) candidates = exit <= entry ? [entry, exit, (entry + exit) / 2] : [];
  else if (!fromFinish && !toStart) candidates = exit >= entry ? [entry, exit, (entry + exit) / 2] : [];
  else candidates = [fromFinish ? Math.max(exit, entry) : Math.min(exit, entry)];

  if (candidates.length) {
    const crossings = (x: number) => obstacles.filter((bar) => x > bar.left - 2 && x < bar.right + 2).length;
    const x = candidates.reduce((best, value) => crossings(value) < crossings(best) ? value : best);
    return simplify([start, { x, y: start.y }, { x, y: end.y }, end]);
  }
  // The bars overlap in time: double back along the row boundary.
  const channel = end.y + (start.y < end.y ? -rowHeight / 2 : rowHeight / 2);
  return simplify([
    start, { x: exit, y: start.y }, { x: exit, y: channel }, { x: entry, y: channel }, { x: entry, y: end.y }, end,
  ]);
}

export interface GraphGrid { columnWidth: number; nodeHeight: number; rowGap: number }

/**
 * Elbow connector between two graph nodes, given their centers. Runs stay in
 * the gaps between node rows and columns; `lane` separates parallel edges.
 */
export function graphRoute(source: Point, target: Point, grid: GraphGrid, lane: number): Point[] {
  const half = grid.nodeHeight / 2;
  const gap = half + grid.rowGap / 2 + lane;
  const down = target.y >= source.y;
  const sourceX = source.x + lane * 3;
  const targetX = target.x + lane * 3 + 6;
  if (source.y === target.y) {
    const channel = source.y + gap;
    return simplify([
      { x: sourceX, y: source.y + half }, { x: sourceX, y: channel }, { x: targetX, y: channel }, { x: targetX, y: target.y + half },
    ]);
  }
  const direction = down ? 1 : -1;
  const start = { x: sourceX, y: source.y + direction * half };
  const end = { x: targetX, y: target.y - direction * half };
  const leave = source.y + direction * gap;
  if (Math.abs(end.y - start.y) <= grid.rowGap * 1.5) {
    return simplify([start, { x: sourceX, y: leave }, { x: targetX, y: leave }, end]);
  }
  const arrive = target.y - direction * gap;
  const gutter = target.x + (source.x <= target.x ? -1 : 1) * grid.columnWidth / 2 + lane;
  return simplify([
    start, { x: sourceX, y: leave }, { x: gutter, y: leave }, { x: gutter, y: arrive }, { x: targetX, y: arrive }, end,
  ]);
}

/** Drops repeated points and points in the middle of a straight run. */
function simplify(points: Point[]): Point[] {
  const result: Point[] = [];
  for (const point of points) {
    const last = result[result.length - 1];
    if (last && last.x === point.x && last.y === point.y) continue;
    const before = result[result.length - 2];
    if (last && before && ((before.x === last.x && last.x === point.x) || (before.y === last.y && last.y === point.y))) result.pop();
    result.push(point);
  }
  return result;
}

/** SVG path data with slightly rounded corners. */
export function roundedPath(points: Point[], radius = 4): string {
  if (!points.length) return '';
  const commands = [`M ${points[0]!.x} ${points[0]!.y}`];
  for (let index = 1; index < points.length; index += 1) {
    const corner = points[index]!;
    const next = points[index + 1];
    if (!next) { commands.push(`L ${corner.x} ${corner.y}`); break; }
    const previous = points[index - 1]!;
    const before = towards(corner, previous, radius);
    const after = towards(corner, next, radius);
    commands.push(`L ${before.x} ${before.y}`, `Q ${corner.x} ${corner.y} ${after.x} ${after.y}`);
  }
  return commands.join(' ');
}

function towards(from: Point, to: Point, radius: number): Point {
  const length = Math.abs(to.x - from.x) + Math.abs(to.y - from.y);
  if (!length) return from;
  const step = Math.min(radius, length / 2) / length;
  return { x: from.x + (to.x - from.x) * step, y: from.y + (to.y - from.y) * step };
}

/** Closed arrowhead at the last point, aligned with the final segment. */
export function arrowHead(points: Point[], size = 6): string {
  const tip = points[points.length - 1];
  const previous = points[points.length - 2];
  if (!tip || !previous) return '';
  const dx = Math.sign(tip.x - previous.x);
  const dy = Math.sign(tip.y - previous.y);
  const half = size * 0.6;
  const base = { x: tip.x - dx * size, y: tip.y - dy * size };
  return `M ${tip.x} ${tip.y} L ${base.x - dy * half} ${base.y + dx * half} L ${base.x + dy * half} ${base.y - dx * half} Z`;
}
