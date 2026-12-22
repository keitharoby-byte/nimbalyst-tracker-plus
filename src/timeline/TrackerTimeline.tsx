import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { navigateToTrackerReference, useCollaborativeEditor, useEditorLifecycle, useResolvedTrackerReference } from '@nimbalyst/extension-sdk';
import type { EditorHostProps } from '@nimbalyst/extension-sdk';

import { observeSharedTimeline, readSharedTimeline, timelineCollabAdapter } from './collab';
import { arrowHead, containedRows, containmentParentIds, dependencyRoute, graphRoute, roundedPath, visibleContainedRows } from './layout';
import type { ContainedRow, RowAnchor } from './layout';
import {
  RELATIONSHIP_LABELS,
  activeUnscheduledItems,
  calculateCriticalPath,
  contextualDependencies,
  dayNumber,
  dayToIso,
  deriveTimelineRange,
  emptyTimelineDocument,
  itemMatchesFilters,
  timelineScopeSelection,
  releaseFilterOptions,
  itemReference,
  milestoneSummaries,
  parseTimelineDocument,
  pullRequestReference,
  deliveryReferences,
  relationshipLabel,
} from './model';
import type {
  CompletionState,
  CriticalPathSummary,
  MilestoneSummary,
  RelationshipType,
  TimelineDocument,
  TimelineItem,
  TimelineMode,
  TimelineRelationship,
  TimelineZoom,
  ValidationFinding,
  ScheduleHealth,
} from './types';

const PIXELS_PER_DAY: Record<TimelineZoom, number> = { day: 30, week: 12, month: 5 };
const MIN_TICK_WIDTH = 58;
const LABEL_WIDTH = 320;
const TIMELINE_HEADER_HEIGHT = 44;
const TREE_INDENT = 24;
const GRAPH_GRID = { columnWidth: 250, nodeHeight: 76, rowGap: 69 };
const RELATIONSHIP_TYPES = Object.keys(RELATIONSHIP_LABELS) as RelationshipType[];

export function TrackerTimeline({ host }: EditorHostProps) {
  const documentRef = useRef<TimelineDocument>(emptyTimelineDocument());
  const [document, setDocument] = useState<TimelineDocument>(documentRef.current);
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [highlightCriticalPath, setHighlightCriticalPath] = useState(false);
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => new Set());

  const toggleRollup = useCallback((id: string) => {
    setCollapsedIds((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);

  const sharedDoc = host.collaboration?.yDoc;
  const viewChangedRef = useRef(false);
  const [sharedError, setSharedError] = useState<string | null>(null);

  const applyDocument = useCallback((value: TimelineDocument) => {
    documentRef.current = value;
    setDocument(value);
    setSelectedId((current) => current && value.snapshot.items.some((item) => item.id === current) ? current : null);
  }, []);

  const { isLoading, error, theme, markDirty } = useEditorLifecycle(host, {
    // A shared page is drawn from its Y.Doc, never from the host's file content.
    applyContent: (value: TimelineDocument) => { if (!sharedDoc) applyDocument(value); },
    getCurrentContent: () => documentRef.current,
    parse: parseTimelineDocument,
    serialize: (value) => JSON.stringify(value, null, 2),
  });

  // Seeds a newly shared page. Drawing is handled below, because this hook only
  // binds while connected, and offline and revision views must render too.
  const { status } = useCollaborativeEditor(host, {
    codec: timelineCollabAdapter,
    bind: () => ({ destroy: () => {} }),
  });

  useEffect(() => {
    if (!sharedDoc) return undefined;
    viewChangedRef.current = false;
    const draw = () => {
      try {
        const next = parseTimelineDocument(readSharedTimeline(sharedDoc));
        // Keep the reader's own tab and filters when a new snapshot arrives.
        const { view, filters } = documentRef.current;
        applyDocument(viewChangedRef.current ? { ...next, view, filters } : next);
        setSharedError(null);
      } catch (cause) {
        setSharedError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    draw();
    return observeSharedTimeline(sharedDoc, draw);
  }, [applyDocument, sharedDoc]);

  const updateDocument = useCallback((updater: (current: TimelineDocument) => TimelineDocument) => {
    const next = updater(documentRef.current);
    documentRef.current = next;
    setDocument(next);
    // On a shared page, view changes stay local: writing them would change the
    // page for everyone, and view-only readers are not allowed to write.
    if (sharedDoc) viewChangedRef.current = true;
    else markDirty();
  }, [markDirty, sharedDoc]);

  const setMode = useCallback((mode: TimelineMode) => {
    updateDocument((current) => ({ ...current, view: { ...current.view, mode } }));
  }, [updateDocument]);

  const setZoom = useCallback((zoom: TimelineZoom) => {
    updateDocument((current) => ({ ...current, view: { ...current.view, zoom, fitToWidth: false } }));
  }, [updateDocument]);

  const toggleFitToWidth = useCallback(() => {
    updateDocument((current) => ({ ...current, view: { ...current.view, fitToWidth: !current.view.fitToWidth } }));
  }, [updateDocument]);

  const toggleCompactRows = useCallback(() => {
    updateDocument((current) => ({ ...current, view: { ...current.view, compactRows: !current.view.compactRows } }));
  }, [updateDocument]);

  const toggleSummaryRows = useCallback(() => {
    updateDocument((current) => ({ ...current, view: { ...current.view, summaryRows: !current.view.summaryRows } }));
  }, [updateDocument]);

  const toggleCompletionFilter = useCallback((state: CompletionState) => {
    updateDocument((current) => {
      const selected = current.filters.completionStates.includes(state);
      const completionStates = selected
        ? current.filters.completionStates.filter((value) => value !== state)
        : [...current.filters.completionStates, state];
      return { ...current, filters: { ...current.filters, completionStates } };
    });
  }, [updateDocument]);

  const toggleScheduleFilter = useCallback((state: ScheduleHealth) => {
    updateDocument((current) => {
      const selected = current.filters.scheduleHealth.includes(state);
      const scheduleHealth = selected
        ? current.filters.scheduleHealth.filter((value) => value !== state)
        : [...current.filters.scheduleHealth, state];
      return { ...current, filters: { ...current.filters, scheduleHealth } };
    });
  }, [updateDocument]);

  const resetStateFilters = useCallback(() => {
    updateDocument((current) => ({
      ...current,
      filters: {
        ...current.filters,
        completionStates: ['active', 'complete'],
        scheduleHealth: ['on-track', 'at-risk', 'late'],
      },
    }));
  }, [updateDocument]);

  const setReleaseFilter = useCallback((releases: string[]) => {
    updateDocument((current) => ({
      ...current,
      filters: { ...current.filters, releases, release: undefined, launch: undefined },
    }));
  }, [updateDocument]);

  useEffect(() => {
    if (!document.view.compactRows) setHighlightCriticalPath(false);
  }, [document.view.compactRows]);

  const scope = useMemo(() => timelineScopeSelection(document.snapshot, document.filters), [document.snapshot, document.filters]);
  const containmentParents = useMemo(() => {
    const items = scope.roots[0]?.primaryType === 'release'
      ? document.snapshot.items.filter((item) => scope.itemIds.has(item.id) && !scope.boundaryIds.has(item.id))
      : document.snapshot.items;
    return containmentParentIds(items, document.snapshot.relationships);
  }, [document.snapshot, scope]);
  const filteredItems = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const stateFiltered = document.snapshot.items
      .filter((item) => scope.itemIds.has(item.id) && itemMatchesFilters(item, document.filters))
      .map((item) => scope.roots.length ? { ...item, boundary: scope.boundaryIds.has(item.id) } : item);
    if (!needle) return stateFiltered;
    return stateFiltered.filter((item) => [
      item.title,
      item.issueKey,
      item.primaryType,
      item.workflow,
      item.scheduleHealth,
      item.executionConstraint,
      item.riskLevel,
      item.ownerLabel,
      ...item.typeTags,
    ].some((value) => String(value ?? '').toLowerCase().includes(needle)));
  }, [document.filters, document.snapshot, scope, search]);
  const contextDependencies = useMemo(() => contextualDependencies(document.snapshot, scope), [document.snapshot, scope]);
  const scopedPath = useMemo(() => {
    if (!scope.roots.length) return null;
    const summaryIds = new Set([...containmentParents.values(), ...scope.roots.map((item) => item.id)]);
    return calculateCriticalPath(filteredItems, document.snapshot.relationships, summaryIds);
  }, [scope, containmentParents, filteredItems, document.snapshot.relationships]);
  const criticalPath = scopedPath?.summary ?? document.snapshot.criticalPath;

  const selected = useMemo(
    () => document.snapshot.items.find((item) => item.id === selectedId) ?? null,
    [document.snapshot.items, selectedId],
  );

  useEffect(() => {
    if (document.view.mode !== 'report' && selectedId && !filteredItems.some((item) => item.id === selectedId)) {
      setSelectedId(null);
    }
  }, [document.view.mode, filteredItems, selectedId]);

  const loadError = sharedDoc ? sharedError : error?.message;
  if (loadError) return <div className="nt-error">{loadError}</div>;
  const awaitingShared = sharedDoc && status !== 'connected' && !readSharedTimeline(sharedDoc);
  if (sharedDoc ? awaitingShared : isLoading) return <div className="nt-loading">Loading tracker timeline…</div>;

  const { snapshot } = document;
  const attention = snapshot.items.filter((item) => item.scheduleHealth !== 'on-track').length;
  const blocked = snapshot.items.filter((item) => item.executionConstraint === 'blocked').length;
  const errors = snapshot.validation.filter((finding) => finding.severity === 'error').length;
  const truncated = snapshot.page.queryTruncated || snapshot.page.responseTruncated;
  const releaseOptions = releaseFilterOptions(snapshot.items, document.filters.completionStates);
  const legacyLaunch = scope.roots.find((item) => item.primaryType === 'launch');
  const validationState = errors > 0 ? 'fail' : snapshot.validation.length > 0 ? 'warn' : 'pass';
  const missingSchema = snapshot.source.schemaDiscovery?.state === 'missing-with-live-rows'
    ? snapshot.source.schemaDiscovery
    : null;

  return (
    <div className="nt-shell" data-theme={theme}>
      <header className="nt-toolbar">
        <div className="nt-title-group">
          <span className="nt-product-mark">TD</span>
          <div>
            <div className="nt-title">{document.title}</div>
            <div className="nt-subtitle">Topology, forecast health, constraints, and durable risk</div>
          </div>
        </div>
        <nav className="nt-tabs" aria-label="Timeline views">
          {(['timeline', 'graph', 'report'] as TimelineMode[]).map((mode) => (
            <button key={mode} className={document.view.mode === mode ? 'active' : ''} onClick={() => setMode(mode)}>
              {mode === 'report' ? 'Reports' : titleCase(mode)}
            </button>
          ))}
        </nav>
        <div className="nt-toolbar-actions">
          {document.view.mode === 'timeline' && (
            <div className="nt-segmented" aria-label="Timeline zoom">
              {(['day', 'week', 'month'] as TimelineZoom[]).map((zoom) => (
                <button key={zoom} className={!document.view.fitToWidth && document.view.zoom === zoom ? 'active' : ''} onClick={() => setZoom(zoom)}>
                  {titleCase(zoom)}
                </button>
              ))}
              <button className={`nt-fit-button ${document.view.fitToWidth ? 'active' : ''}`} onClick={toggleFitToWidth} aria-pressed={document.view.fitToWidth} title="Resize the date scale to the available width">
                Fit
              </button>
              <button className={`nt-compact-button ${document.view.compactRows ? 'active' : ''}`} onClick={toggleCompactRows} aria-pressed={document.view.compactRows} title="Collapse timeline rows">
                Compact
              </button>
              <button className={`nt-summary-button ${document.view.summaryRows ? 'active' : ''}`} onClick={toggleSummaryRows} aria-pressed={document.view.summaryRows} title="Nest items inside the milestone, release, or launch that contains them">
                Summaries
              </button>
              {document.view.compactRows && (scopedPath || criticalPath.itemIds.length > 0) && (
                <button className={`nt-critical-toggle ${highlightCriticalPath && criticalPath.itemIds.length ? 'active' : ''}`} onClick={() => setHighlightCriticalPath((current) => !current)} aria-pressed={highlightCriticalPath && criticalPath.itemIds.length > 0} disabled={!criticalPath.itemIds.length} title={criticalPath.cycleItemIds.length ? 'Dependency cycle prevents calculation' : !criticalPath.itemIds.length ? 'No active hard-serial dependencies between individual work items in this view' : scopedPath ? 'Critical path within the filtered release work' : 'Highlight calculated critical-path rows with a red outline'}>
                  Critical path ({criticalPath.itemIds.length})
                </button>
              )}
            </div>
          )}
          {document.view.mode !== 'report' && (
            <>
              <ReleaseFilter options={releaseOptions} selected={scope.roots.filter((item) => item.primaryType === 'release').map((item) => item.id)} legacyLaunch={legacyLaunch} onChange={setReleaseFilter} />
              <ViewFilters
                completionStates={document.filters.completionStates}
                scheduleHealth={document.filters.scheduleHealth}
                visibleCount={filteredItems.length}
                totalCount={snapshot.items.length}
                onToggleCompletion={toggleCompletionFilter}
                onToggleSchedule={toggleScheduleFilter}
                onReset={resetStateFilters}
              />
              <input className="nt-search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Filter trackers…" aria-label="Search tracker items" />
            </>
          )}
        </div>
      </header>

      <div className="nt-metrics">
        <Metric label="Items" value={snapshot.items.length} />
        <Metric label="Milestones" value={snapshot.milestones.length} tone="purple" />
        <Metric label="Typed edges" value={snapshot.relationships.length} tone="blue" />
        <Metric label="At risk / late" value={attention} tone={attention > 0 ? 'amber' : undefined} />
        <Metric label="Execution blocked" value={blocked} tone={blocked > 0 ? 'red' : undefined} />
        <Metric label="Validation errors" value={errors} tone={errors > 0 ? 'red' : undefined} />
        {document.view.mode !== 'report' && scope.roots.length > 0 && (
          <>
            <span className="nt-disclosure">Members <strong>{scope.memberIds.size}</strong></span>
            <span className="nt-disclosure" title="Items outside the selection shown for relationship context">Context <strong>{scope.boundaryIds.size}</strong></span>
          </>
        )}
        <span className={`nt-disclosure state-${validationState}`}>Validation <strong>{validationState}</strong></span>
        {missingSchema && (
          <span className="nt-warning">
            timeline-item schema missing; {missingSchema.projectedRowCount ?? missingSchema.liveRowCount}/{missingSchema.liveRowCount} legacy {missingSchema.liveRowCount === 1 ? 'row' : 'rows'} projected.
            Review and manually register the bundled template.
          </span>
        )}
        {truncated && <span className="nt-warning">Snapshot is bounded; refine filters to see all items.</span>}
      </div>

      <Watermark document={document} />

      <main className={`nt-main ${selected ? 'has-details' : ''}`}>
        <section className="nt-workspace">
          {snapshot.items.length === 0 ? (
            <EmptyState shared={Boolean(sharedDoc)} />
          ) : document.view.mode === 'timeline' ? (
            <TimelineView items={filteredItems} allItems={snapshot.items} relationships={snapshot.relationships} containmentParents={containmentParents} contextDependencies={contextDependencies} criticalPathIds={criticalPath.itemIds} criticalEdgeIds={scopedPath?.edgeIds} highlightCriticalPath={highlightCriticalPath && criticalPath.itemIds.length > 0} summaryRows={document.view.summaryRows} zoom={document.view.zoom} fitToWidth={document.view.fitToWidth} compactRows={document.view.compactRows} collapsedIds={collapsedIds} onToggleRollup={toggleRollup} onSelect={setSelectedId} selectedId={selectedId} />
          ) : document.view.mode === 'graph' ? (
            <GraphView items={filteredItems} relationships={snapshot.relationships} onSelect={setSelectedId} selectedId={selectedId} />
          ) : (
            <ReportView document={document} criticalPath={criticalPath} scopedSlack={scopedPath?.slackById} onSelect={setSelectedId} />
          )}
        </section>
        {selected && <ItemDetails item={selected} relationships={snapshot.relationships} items={snapshot.items} contextDependencies={contextDependencies.get(selected.id)} criticalSlack={scopedPath ? scopedPath.slackById.get(selected.id) : selected.criticalPathSlackDays} onSelect={setSelectedId} onClose={() => setSelectedId(null)} />}
      </main>
    </div>
  );
}

function Metric({ label, value, tone = 'neutral' }: { label: string; value: number; tone?: string }) {
  return <div className={`nt-metric tone-${tone}`}><strong>{value}</strong><span>{label}</span></div>;
}

function ReleaseFilter({ options, selected, legacyLaunch, onChange }: {
  options: TimelineItem[];
  selected: string[];
  legacyLaunch?: TimelineItem;
  onChange: (selected: string[]) => void;
}) {
  const isFiltered = selected.length > 0 || Boolean(legacyLaunch);
  return (
    <details className="nt-filter-menu nt-release-filter">
      <summary className={isFiltered ? 'active' : ''}>Releases <span>{legacyLaunch ? 'Legacy launch' : selected.length || 'All'}</span></summary>
      <div className="nt-filter-popover">
        {legacyLaunch && <small>Legacy launch · {legacyLaunch.title}</small>}
        {options.length ? (
          <fieldset>
            <legend>Select releases</legend>
            {options.map((item) => (
              <label key={item.id}>
                <input type="checkbox" checked={selected.includes(item.id)} onChange={() => onChange(selected.includes(item.id)
                  ? selected.filter((id) => id !== item.id)
                  : [...selected, item.id])} />
                <span>{item.title}</span>
              </label>
            ))}
          </fieldset>
        ) : <small>No releases match the Completion filter</small>}
        <button type="button" onClick={() => onChange([])} disabled={!isFiltered}>Show all releases</button>
      </div>
    </details>
  );
}

function ViewFilters({ completionStates, scheduleHealth, visibleCount, totalCount, onToggleCompletion, onToggleSchedule, onReset }: {
  completionStates: CompletionState[];
  scheduleHealth: ScheduleHealth[];
  visibleCount: number;
  totalCount: number;
  onToggleCompletion: (state: CompletionState) => void;
  onToggleSchedule: (state: ScheduleHealth) => void;
  onReset: () => void;
}) {
  const isFiltered = completionStates.length !== 2 || scheduleHealth.length !== 3;
  return (
    <details className="nt-filter-menu">
      <summary className={isFiltered ? 'active' : ''}>Filters <span>{visibleCount}/{totalCount}</span></summary>
      <div className="nt-filter-popover">
        <fieldset>
          <legend>Completion</legend>
          {(['active', 'complete'] as CompletionState[]).map((state) => (
            <label key={state}>
              <input type="checkbox" checked={completionStates.includes(state)} onChange={() => onToggleCompletion(state)} />
              <span>{state === 'active' ? 'Active' : 'Complete'}</span>
            </label>
          ))}
        </fieldset>
        <fieldset>
          <legend>Schedule health</legend>
          {(['on-track', 'at-risk', 'late'] as ScheduleHealth[]).map((state) => (
            <label key={state}>
              <input type="checkbox" checked={scheduleHealth.includes(state)} onChange={() => onToggleSchedule(state)} />
              <span>{titleCase(state.replace('-', ' '))}</span>
            </label>
          ))}
        </fieldset>
        <button type="button" onClick={onReset} disabled={!isFiltered}>Show all states</button>
      </div>
    </details>
  );
}

function Watermark({ document }: { document: TimelineDocument }) {
  const source = document.snapshot.source;
  const fingerprint = typeof source.schemaFingerprint === 'string' ? source.schemaFingerprint.slice(0, 12) : 'unavailable';
  const revision = typeof source.sourceRevision === 'string' ? source.sourceRevision : 'unavailable';
  const schemaState = source.schemaDiscovery?.state ?? 'unavailable';
  return (
    <div className="nt-watermark" aria-label="Projection provenance">
      <span>Snapshot <strong>{document.snapshot.generatedAt ? formatDateTime(document.snapshot.generatedAt) : 'not synced'}</strong></span>
      <span>Schema <code>{fingerprint}</code></span>
      <span>timeline-item <code>{schemaState}</code></span>
      <span>Source revision <code>{revision}</code></span>
      <span>Projection v{document.version}</span>
    </div>
  );
}

function EmptyState({ shared }: { shared: boolean }) {
  if (shared) {
    return (
      <div className="nt-empty">
        <div className="nt-empty-icon">◇</div>
        <h2>No timeline data on this page</h2>
        <p>Sync a local <code>.ntimeline</code> file, then upload it to this page again.</p>
      </div>
    );
  }
  return (
    <div className="nt-empty">
      <div className="nt-empty-icon">◇</div>
      <h2>Sync native tracker data</h2>
      <p>Run <code>native_tracker_sync_timeline</code>. Tracker+ will project normalized edge records, critical path, schedule health, execution constraints, risk, and validation findings here.</p>
    </div>
  );
}

function TimelineView({ items, allItems, relationships, containmentParents, contextDependencies, criticalPathIds, criticalEdgeIds, highlightCriticalPath, summaryRows, zoom, fitToWidth, compactRows, collapsedIds, onToggleRollup, selectedId, onSelect }: {
  items: TimelineItem[];
  allItems: TimelineItem[];
  relationships: TimelineRelationship[];
  containmentParents: Map<string, string>;
  contextDependencies: Map<string, string[]>;
  criticalPathIds: string[];
  criticalEdgeIds?: Set<string>;
  highlightCriticalPath: boolean;
  summaryRows: boolean;
  zoom: TimelineZoom;
  fitToWidth: boolean;
  compactRows: boolean;
  collapsedIds: ReadonlySet<string>;
  onToggleRollup: (id: string) => void;
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [viewportWidth, setViewportWidth] = useState(0);
  const isDated = (item: TimelineItem) => Boolean(item.startDate || item.dueDate || item.forecastDate);
  const rows = useMemo<ContainedRow[]>(() => {
    const dated = items.filter(isDated);
    if (!summaryRows) {
      return dated.map((item, index) => ({ item, depth: 0, childCount: 0, lastIndex: index, nestedLevels: 0, rails: [] }));
    }
    // An undated container still gets a row when it holds dated work.
    const shown = new Set(dated.map((item) => item.id));
    for (const item of dated) {
      for (let parent = containmentParents.get(item.id); parent !== undefined; parent = containmentParents.get(parent)) shown.add(parent);
    }
    return containedRows(items.filter((item) => shown.has(item.id)), containmentParents);
  }, [items, containmentParents, summaryRows]);
  const visibleRows = useMemo(() => visibleContainedRows(rows, collapsedIds), [rows, collapsedIds]);
  const scheduled = useMemo(() => rows.map((row) => row.item), [rows]);
  const undated = items.filter((item) => !item.startDate && !item.dueDate && !item.forecastDate);
  const unscheduled = activeUnscheduledItems(items);
  const excludedUndated = undated.length - unscheduled.length;
  const allItemsById = useMemo(() => new Map(allItems.map((item) => [item.id, item])), [allItems]);
  const criticalIds = useMemo(() => new Set(criticalPathIds), [criticalPathIds]);
  const range = useMemo(() => deriveTimelineRange(scheduled), [scheduled]);
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return undefined;
    const updateWidth = () => setViewportWidth(element.clientWidth);
    updateWidth();
    const observer = new ResizeObserver(updateWidth);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const rangeDays = Math.max(1, range.end - range.start + 1);
  const availableGridWidth = Math.max(360, viewportWidth - 320);
  const pxPerDay = fitToWidth && viewportWidth > 0
    ? Math.max(2, availableGridWidth / rangeDays)
    : PIXELS_PER_DAY[zoom];
  const gridWidth = fitToWidth && viewportWidth > 0
    ? availableGridWidth
    : Math.max(720, rangeDays * pxPerDay);
  const effectiveZoom: TimelineZoom = fitToWidth
    ? pxPerDay >= 20 ? 'day' : pxPerDay >= 7 ? 'week' : 'month'
    : zoom;
  let tickStep = effectiveZoom === 'day' ? 1 : effectiveZoom === 'week' ? 7 : 30;
  while (tickStep * pxPerDay < MIN_TICK_WIDTH) tickStep *= 2;
  const ticks: number[] = [];
  for (let day = range.start; day <= range.end; day += tickStep) ticks.push(day);

  const rowHeight = compactRows ? 34 : 58;
  const markerSize = compactRows ? 13 : 17;
  const fullGeometry = useMemo(() => timelineGeometry(rows, range.start, pxPerDay, markerSize), [rows, range.start, pxPerDay, markerSize]);
  const geometry = visibleRows.map(({ sourceIndex }, index) => {
    const entry = fullGeometry[sourceIndex]!;
    return { ...entry, anchor: { ...entry.anchor, y: (index + 0.5) * rowHeight } };
  });
  const rowIndexById = new Map(visibleRows.map(({ row }, index) => [row.item.id, index]));
  const connectors = relationships.flatMap((edge) => {
    if (edge.relationshipType !== 'depends-on' || edge.state === 'retired' || edge.state === 'superseded') return [];
    // The source of a depends-on edge is the dependent; its target comes first.
    const from = rowIndexById.get(edge.targetId);
    const to = rowIndexById.get(edge.sourceId);
    if (from === undefined || to === undefined || from === to) return [];
    const between = geometry.slice(Math.min(from, to) + 1, Math.max(from, to)).map((entry) => entry.anchor);
    const points = dependencyRoute(geometry[from]!.anchor, geometry[to]!.anchor, edge.dependencyMode, rowHeight, between);
    const isCriticalEdge = compactRows && highlightCriticalPath && (criticalEdgeIds
      ? criticalEdgeIds.has(edge.id)
      : edge.state === 'active' && edge.hardness === 'hard-serial' && criticalIds.has(edge.sourceId) && criticalIds.has(edge.targetId));
    const isSelected = selectedId === edge.sourceId || selectedId === edge.targetId;
    return [{ edge, points, className: `nt-dependency state-${edge.state} ${edge.hardness === 'soft-coordination' ? 'soft' : ''} ${isCriticalEdge ? 'critical' : ''} ${isSelected ? 'selected' : ''}` }];
  });
  const overlay = { left: LABEL_WIDTH, top: TIMELINE_HEADER_HEIGHT, width: gridWidth, height: visibleRows.length * rowHeight };

  return (
    <div ref={scrollRef} className={`nt-timeline-scroll ${compactRows ? 'compact' : ''} ${fitToWidth ? 'fit-width' : ''} ${compactRows && highlightCriticalPath ? 'show-critical-path' : ''} ${summaryRows ? 'show-summary-rows' : ''}`}>
      <div className="nt-state-legend">
        {visibleRows.some(({ row }) => row.item.boundary) && <span><i className="nt-boundary-key" />Related item outside the selection</span>}
        <span><i className="health-on-track" />On track</span>
        <span><i className="health-at-risk" />At risk</span>
        <span><i className="health-late" />Late</span>
        {connectors.length > 0 && <span><svg width="20" height="10" aria-hidden="true" className="nt-dependency"><path d="M 1 2 L 7 2 L 7 7 L 14 7" /><path className="head" d="M 19 7 L 13 4 L 13 10 Z" /></svg>Dependency</span>}
        <span><b />Bar color = schedule health; text = workflow / constraint</span>
        {compactRows && highlightCriticalPath && <span><i className="nt-critical-path-key" />Red outline = highlighted critical path</span>}
      </div>
      <div className="nt-timeline-table" style={{ width: gridWidth + 320 }}>
        <div className="nt-timeline-header nt-sticky-label">Tracker item</div>
        <div className="nt-timeline-header nt-time-header" style={{ width: gridWidth }}>
          {ticks.map((day) => <div key={day} className="nt-time-tick" style={{ left: (day - range.start) * pxPerDay }}>{formatTick(dayToIso(day), effectiveZoom)}</div>)}
        </div>
        <div className="nt-containers" style={overlay} aria-hidden="true">
          {visibleRows.map(({ row, collapsed, lastVisibleIndex }, index) => {
            if (!row.childCount) return null;
            const { groupLeft, groupRight } = geometry[index]!;
            const pad = 6 + (collapsed ? 0 : row.nestedLevels) * 4;
            return <div key={row.item.id} className="nt-container" style={{
              left: groupLeft - pad,
              width: groupRight - groupLeft + pad * 2,
              top: index * rowHeight + 2,
              height: (lastVisibleIndex - index + 1) * rowHeight - 5 - row.depth * 2,
            }} />;
          })}
        </div>
        {visibleRows.map(({ row, collapsed }, index) => {
          const { item } = row;
          const context = contextDependencies.get(item.id);
          const { markerLeft, rollupLeft, rollupRight } = geometry[index]!;
          const isCriticalPath = criticalIds.has(item.id);
          const isSummary = row.childCount > 0;
          const isSummaryChild = row.depth > 0;
          const start = dayNumber(item.startDate) ?? dayNumber(item.dueDate) ?? dayNumber(item.forecastDate) ?? range.start;
          const targetEnd = dayNumber(item.dueDate) ?? start;
          const forecastEnd = dayNumber(item.forecastDate);
          const end = Math.max(targetEnd, forecastEnd ?? targetEnd);
          const left = Math.max(0, (start - range.start) * pxPerDay);
          const width = Math.max(pxPerDay, (end - start + 1) * pxPerDay);
          const forecastLeft = forecastEnd === null ? null : Math.max(0, (forecastEnd - range.start) * pxPerDay);
          return (
            <React.Fragment key={item.id}>
              <div className={`nt-row-label nt-sticky-label ${selectedId === item.id ? 'selected' : ''} ${isCriticalPath ? 'nt-critical-path-item' : ''} ${isSummary ? 'nt-summary-row' : ''} ${isSummaryChild ? 'nt-summary-child' : ''} ${item.boundary ? 'nt-boundary' : ''}`} style={isSummaryChild ? { '--nt-row-indent': `${row.depth * TREE_INDENT}px` } as React.CSSProperties : undefined}>
                {row.rails.map((continues, level) => {
                  const isOwn = level === row.depth - 1;
                  return (continues || isOwn) && <i key={level} aria-hidden="true" className={`nt-tree-rail ${isOwn ? 'own' : ''} ${continues ? '' : 'last'}`} style={{ left: `calc(var(--nt-label-inset) + ${12 + level * TREE_INDENT}px)` }} />;
                })}
                {isSummary && (
                  <button type="button" className="nt-rollup-toggle" aria-expanded={!collapsed} aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${item.title}`} title={collapsed ? 'Expand roll-up' : 'Collapse roll-up'} onClick={() => onToggleRollup(item.id)}>
                    <i aria-hidden="true" />
                  </button>
                )}
                <button type="button" className="nt-row-select" title={context?.join('\n')} onClick={() => onSelect(item.id)}>
                  <span className={`nt-type-dot workflow-${slug(item.workflow)}`} />
                  <span className="nt-row-copy"><strong>{item.title}</strong>{context
                    ? <small className="nt-context-label">{context[0]}{context.length > 1 && ` (+${context.length - 1})`}</small>
                    : <small>{itemReference(item)} · {item.workflow || 'unset'} / {item.executionConstraint}{isSummary ? ` · contains ${row.childCount}` : ''}</small>}</span>
                  {isCriticalPath && <span className="nt-critical-badge">critical path</span>}
                </button>
              </div>
              <div className={`nt-grid-row ${isCriticalPath ? 'nt-critical-path-item' : ''} ${isSummary ? 'nt-summary-row' : ''} ${isSummaryChild ? 'nt-summary-child' : ''}`} style={{ width: gridWidth, '--nt-day-width': `${pxPerDay}px` } as React.CSSProperties} onClick={() => onSelect(item.id)}>
                {isSummary && (
                  <div className={`nt-rollup health-${item.scheduleHealth} ${isCriticalPath ? 'nt-critical-path-item' : ''}`} style={{ left: rollupLeft, width: rollupRight - rollupLeft }} title={`${item.title}: contains ${row.childCount} item${row.childCount === 1 ? '' : 's'}${item.progress == null ? '' : `, ${Math.round(item.progress)}% complete`}`}>
                    <span><i style={{ width: `${item.progress ?? 0}%` }} /></span>
                  </div>
                )}
                {item.primaryType === 'milestone' ? isDated(item) && (
                  <div className={`nt-milestone-marker health-${item.scheduleHealth} ${isCriticalPath ? 'nt-critical-path-item' : ''}`} style={{ left: markerLeft }} title={`${item.title} · ${item.dueDate ?? item.forecastDate ?? item.startDate}`} />
                ) : !isSummary && (
                  <div className={`nt-gantt-bar health-${item.scheduleHealth} ${isCriticalPath ? 'nt-critical-path-item' : ''}`} style={{ left, width }} title={`${item.title}: ${item.startDate ?? '…'} → ${item.dueDate ?? '…'}; forecast ${item.forecastDate ?? 'unset'}`}>
                    <span className="nt-gantt-progress" style={{ width: `${item.progress ?? 0}%` }} />
                    <span className="nt-gantt-label">{item.progress == null ? '' : `${Math.round(item.progress)}%`}</span>
                  </div>
                )}
                {forecastLeft !== null && forecastEnd !== targetEnd && <span className="nt-forecast-marker" style={{ left: forecastLeft }} title={`Forecast ${item.forecastDate}`} />}
              </div>
            </React.Fragment>
          );
        })}
        <svg className="nt-dependencies" style={overlay} width={overlay.width} height={overlay.height} aria-hidden="true">
          {connectors.map(({ edge, points, className }) => (
            <g key={edge.id} className={className}>
              <path d={roundedPath(points)} />
              <path className="head" d={arrowHead(points)} />
            </g>
          ))}
        </svg>
      </div>
      {unscheduled.length > 0 && (
        <div className="nt-unscheduled">
          <h3>Active work without explicit dates <span>{unscheduled.length}</span></h3>
          <p className="nt-unscheduled-note">{excludedUndated} completed or reference records are excluded from this count. Milestone dates are shown as context only; item dates are never inferred.</p>
          <div className="nt-chip-list">{unscheduled.map((item) => <button key={item.id} onClick={() => onSelect(item.id)} className={selectedId === item.id ? 'selected' : ''}><span>{item.title}</span><small>{itemReference(item)} · {item.workflow || 'unset'} · {verifiedMilestoneWindow(item, allItemsById, relationships)}</small></button>)}</div>
        </div>
      )}
    </div>
  );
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

function timelineGeometry(rows: ContainedRow[], rangeStart: number, pxPerDay: number, markerSize: number): RowGeometry[] {
  const result: RowGeometry[] = new Array(rows.length);
  // Contained rows follow their container, so a reverse pass sees them first.
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const { item, childCount, lastIndex } = rows[index]!;
    const days = [item.startDate, item.dueDate, item.forecastDate].map(dayNumber).filter((day): day is number => day !== null);
    const isMilestone = item.primaryType === 'milestone';
    const markerDay = dayNumber(item.dueDate) ?? dayNumber(item.forecastDate) ?? dayNumber(item.startDate) ?? rangeStart;
    const center = (markerDay - rangeStart + 0.5) * pxPerDay;
    const markerLeft = center - markerSize / 2;
    const reach = markerSize * 0.75 + 2;
    const barLeft = days.length ? (Math.min(...days) - rangeStart) * pxPerDay : Infinity;
    const barRight = days.length ? (Math.max(...days) - rangeStart + 1) * pxPerDay : -Infinity;
    if (!childCount) {
      const left = isMilestone ? center - reach : barLeft;
      const right = isMilestone ? center + reach : barRight;
      result[index] = { anchor: { left, right }, markerLeft, rollupLeft: left, rollupRight: right, groupLeft: left, groupRight: right };
      continue;
    }
    const contained = result.slice(index + 1, lastIndex + 1);
    const rollupLeft = Math.min(barLeft, ...contained.map((entry) => entry.rollupLeft));
    const rollupRight = Math.max(barRight, rollupLeft + 14, ...contained.map((entry) => entry.rollupRight));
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

function verifiedMilestoneWindow(
  item: TimelineItem,
  itemsById: Map<string, TimelineItem>,
  relationships: TimelineRelationship[],
): string {
  const primary = item.primaryMilestoneId ? itemsById.get(item.primaryMilestoneId) : undefined;
  const directMilestoneId = relationships.find((edge) =>
    edge.state === 'active'
    && edge.sourceId === item.id
    && itemsById.get(edge.targetId)?.primaryType === 'milestone')?.targetId;
  const milestone = primary ?? (directMilestoneId ? itemsById.get(directMilestoneId) : undefined);
  if (!milestone) return 'no verified milestone window';
  const start = milestone.startDate;
  const target = milestone.dueDate;
  const forecast = milestone.forecastDate;
  if (start && target) return `${itemReference(milestone)} ${start} → ${target}`;
  if (target) return `${itemReference(milestone)} target ${target}`;
  if (forecast) return `${itemReference(milestone)} forecast ${forecast}`;
  return `${itemReference(milestone)} window not dated`;
}

function GraphView({ items, relationships, selectedId, onSelect }: {
  items: TimelineItem[];
  relationships: TimelineRelationship[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const visible = items.slice(0, 120);
  const positions = useMemo(() => {
    const result = new Map<string, { x: number; y: number }>();
    const milestones = visible.filter((item) => item.primaryType === 'milestone');
    const others = visible.filter((item) => item.primaryType !== 'milestone');
    milestones.forEach((item, index) => result.set(item.id, { x: 140 + index * 250, y: 80 }));
    others.forEach((item, index) => result.set(item.id, { x: 140 + (index % 5) * 250, y: 230 + Math.floor(index / 5) * 145 }));
    return result;
  }, [visible]);
  const width = Math.max(1_250, 270 + Math.max(0, ...[...positions.values()].map((position) => position.x)));
  const height = Math.max(520, 170 + Math.max(0, ...[...positions.values()].map((position) => position.y)));
  const edges = relationships.filter((edge) => positions.has(edge.sourceId) && positions.has(edge.targetId));

  return (
    <div className="nt-graph-wrap">
      <div className="nt-legend">
        {RELATIONSHIP_TYPES.map((type) => <span key={type} className={`edge-${type}`}><i />{RELATIONSHIP_LABELS[type].forward}</span>)}
      </div>
      <div className="nt-graph-note">Node border = schedule health · node dot = workflow · edge color = relationship type</div>
      <svg className="nt-graph" width={width} height={height} role="img" aria-label="Tracker relationship graph">
        <defs>{RELATIONSHIP_TYPES.map((type) => <marker key={type} id={`arrow-${type}`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" className={`fill-${type}`} /></marker>)}</defs>
        {edges.map((edge, index) => {
          const points = graphRoute(positions.get(edge.sourceId)!, positions.get(edge.targetId)!, GRAPH_GRID, (index % 7 - 3) * 4);
          return <path key={edge.id} d={roundedPath(points, 6)} className={`nt-edge edge-${edge.relationshipType} state-${edge.state}`} markerEnd={edge.directed ? `url(#arrow-${edge.relationshipType})` : undefined} />;
        })}
        {visible.map((item) => {
          const position = positions.get(item.id)!;
          const isMilestone = item.primaryType === 'milestone';
          return (
            <g key={item.id} className={`nt-node health-${item.scheduleHealth} ${selectedId === item.id ? 'selected' : ''} ${item.boundary ? 'nt-boundary' : ''}`} transform={`translate(${position.x - 105} ${position.y - 38})`} onClick={() => onSelect(item.id)} role="button">
              <rect width="210" height="76" rx={isMilestone ? 18 : 9} className={isMilestone ? 'milestone' : ''} />
              <circle cx="16" cy="20" r="5" className={`workflow-${slug(item.workflow)}`} />
              <text x="28" y="24" className="nt-node-title">{truncate(item.title, 25)}</text>
              <text x="14" y="49" className="nt-node-meta">{itemReference(item)} · {item.workflow || 'unset'}</text>
              <text x="14" y="65" className="nt-node-risk">{item.scheduleHealth} · risk {item.riskLevel}</text>
            </g>
          );
        })}
      </svg>
      {items.length > visible.length && <div className="nt-graph-limit">Showing the first {visible.length} filtered items.</div>}
    </div>
  );
}

function ReportView({ document, criticalPath, scopedSlack, onSelect }: { document: TimelineDocument; criticalPath: CriticalPathSummary; scopedSlack?: Map<string, number>; onSelect: (id: string) => void }) {
  const summaries = useMemo(() => milestoneSummaries(document.snapshot), [document.snapshot]);
  const { validation } = document.snapshot;
  return (
    <div className="nt-reports">
      <div className="nt-report-intro">
        <div><h2>Milestone forecast and controls</h2><p>Schedule health is separate from workflow and execution blockage; risk is matrix-derived with deterministic escalation floors.</p></div>
        <span>{validation.filter((finding) => finding.severity === 'error').length} validation errors</span>
      </div>
      {summaries.length ? <div className="nt-report-grid">{summaries.map((summary) => <MilestoneCard key={summary.milestone.id} summary={summary} onSelect={onSelect} />)}</div> : <div className="nt-empty compact"><h2>No milestones yet</h2><p>Create a native <code>milestone</code> tracker item, then sync.</p></div>}
      <section className="nt-analysis-grid">
        <article className="nt-analysis-card">
          <h3>{scopedSlack ? 'Critical path for filtered releases' : 'Critical path'}</h3>
          <p><strong>{criticalPath.durationDays}</strong> calculated days across active hard-serial edges.</p>
          {criticalPath.cycleItemIds.length > 0 ? <p className="nt-danger">A dependency cycle prevents calculation.</p> : <div className="nt-chip-list">{criticalPath.itemIds.map((id) => { const item = document.snapshot.items.find((entry) => entry.id === id); return item ? <button key={id} onClick={() => onSelect(id)}>{item.title}<small>{scopedSlack?.get(id) ?? item.criticalPathSlackDays}d slack</small></button> : null; })}</div>}
        </article>
        <ValidationPanel findings={validation} onSelect={onSelect} />
      </section>
    </div>
  );
}

function MilestoneCard({ summary, onSelect }: { summary: MilestoneSummary; onSelect: (id: string) => void }) {
  const { milestone } = summary;
  return (
    <article className={`nt-report-card health-${summary.scheduleHealth}`}>
      <header><button onClick={() => onSelect(milestone.id)}>{milestone.title}</button><span>{summary.scheduleHealth}</span></header>
      <div className="nt-dimension-row"><span>Workflow <strong>{milestone.workflow || 'unset'}</strong></span><span>Constraint <strong>{milestone.executionConstraint}</strong></span><span>Risk <strong className={`risk-${summary.riskLevel}`}>{summary.riskLevel}</strong></span></div>
      <div className="nt-report-meta"><strong>{Math.round(summary.progress)}%</strong><span>Target {milestone.dueDate || 'not scheduled'} · Forecast {milestone.forecastDate || 'unset'}</span></div>
      <div className="nt-progress-track"><i style={{ width: `${summary.progress}%` }} /></div>
      <dl>
        <div><dt>Deliverables</dt><dd>{summary.complete}/{summary.deliverables.length}</dd></div>
        <div><dt>Dependencies</dt><dd>{summary.activeDependencies.length}</dd></div>
        <div><dt>Blocked</dt><dd>{summary.blockedItems.length}</dd></div>
        <div><dt>Overdue</dt><dd>{summary.overdue.length}</dd></div>
      </dl>
      {summary.blockedItems.length > 0 && <div className="nt-attention-list"><strong>Execution blocked</strong>{summary.blockedItems.slice(0, 4).map((item) => <button key={item.id} onClick={() => onSelect(item.id)}>{item.title}</button>)}</div>}
    </article>
  );
}

function ValidationPanel({ findings, onSelect }: { findings: ValidationFinding[]; onSelect: (id: string) => void }) {
  return (
    <article className="nt-analysis-card nt-validation-card">
      <h3>Validation</h3>
      {!findings.length ? <p>No governance findings in this snapshot.</p> : findings.map((finding, index) => (
        <div key={`${finding.code}-${index}`} className={`nt-finding severity-${finding.severity}`}>
          <span>{finding.severity}</span><strong>{finding.code}</strong><p>{finding.message}</p>
          {finding.itemIds.map((id) => <button key={id} onClick={() => onSelect(id)}>{id}</button>)}
        </div>
      ))}
    </article>
  );
}

function ItemDetails({ item, relationships, items, contextDependencies, criticalSlack, onSelect, onClose }: {
  item: TimelineItem;
  relationships: TimelineRelationship[];
  items: TimelineItem[];
  contextDependencies?: string[];
  criticalSlack?: number | null;
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  const itemsById = useMemo(() => new Map(items.map((entry) => [entry.id, entry])), [items]);
  const trackerReference = useResolvedTrackerReference(item.id);
  const pullRequest = pullRequestReference(item);
  const delivery = deliveryReferences(item);
  const incidentRelationships = relationships
    .filter((edge) => edge.sourceId === item.id || edge.targetId === item.id)
    .map((edge) => ({ edge, inverse: edge.targetId === item.id }))
    .sort((left, right) => {
      const typeOrder = left.edge.relationshipType.localeCompare(right.edge.relationshipType);
      if (typeOrder !== 0) return typeOrder;
      return left.edge.id.localeCompare(right.edge.id);
    });
  return (
    <aside className="nt-details" aria-label={`Details for ${item.title}`}>
      <div className="nt-details-heading">
        <span className="nt-kicker">{item.primaryType}</span>
        <button className="nt-details-close" onClick={onClose} aria-label="Hide item details" title="Hide item details">×</button>
      </div>
      <h2>{item.title}</h2>
      <div className="nt-tracker-reference">
        <span>Tracker item</span>
        {trackerReference
          ? <button type="button" className="nt-tracker-link" onClick={() => navigateToTrackerReference(trackerReference)} title="Open tracker item">{itemReference(item)} ↗</button>
          : <small className="nt-tracker-unavailable">{itemReference(item)} · Unavailable in this workspace</small>}
      </div>
      <div className="nt-state-stack">
        <StateLine label="Workflow" value={item.workflow || 'Not set'} className={`workflow-${slug(item.workflow)}`} />
        <StateLine label="Schedule" value={item.scheduleHealth} className={`health-${item.scheduleHealth}`} />
        <StateLine label="Constraint" value={item.executionConstraint} className={`constraint-${item.executionConstraint}`} />
        <StateLine label="Risk" value={item.riskLevel} className={`risk-${item.riskLevel}`} />
      </div>
      <dl className="nt-detail-grid">
        <div><dt>Progress</dt><dd>{item.progress == null ? 'Not set' : `${Math.round(item.progress)}%`}</dd></div>
        <div><dt>Owner</dt><dd>{item.ownerLabel || 'Unassigned'}</dd></div>
        <div><dt>Start</dt><dd>{item.startDate || 'Not set'}</dd></div>
        <div><dt>Target</dt><dd>{item.dueDate || 'Not set'}</dd></div>
        <div><dt>Forecast</dt><dd>{item.forecastDate || 'Not set'}</dd></div>
        <div><dt>Schedule slack</dt><dd>{item.scheduleSlackDays == null ? 'Unknown' : `${item.scheduleSlackDays}d`}</dd></div>
        <div><dt>Impact × likelihood</dt><dd>{item.impact ?? '–'} × {item.likelihood ?? '–'} = {item.riskScore ?? '–'}</dd></div>
        <div><dt>Critical-path slack</dt><dd>{criticalSlack == null ? 'N/A' : `${criticalSlack}d`}</dd></div>
      </dl>
      <section className="nt-pull-request" aria-label="Pull request reference">
        <div><span>Delivery</span><strong>{delivery.length ? `${delivery.length} pull request${delivery.length === 1 ? '' : 's'}` : 'Not referenced'}</strong></div>
        {delivery.map((reference, index) => reference.url
          ? <a key={`${reference.repository ?? 'native'}:${reference.number ?? index}`} href={reference.url} target="_blank" rel="noreferrer noopener">
              {reference.repository ? `${reference.repository} ` : ''}{reference.number ? `#${reference.number}` : 'Open pull request'} ↗
            </a>
          : <small key={`${reference.repository ?? 'native'}:${reference.number ?? index}`}>
              {reference.repository ? `${reference.repository} ` : ''}{reference.number ? `#${reference.number}` : 'Reference unavailable'} — no HTTPS URL stored.
            </small>)}
        {!delivery.length && <small>{pullRequest.number ? 'No GitHub URL is stored for this PR.' : 'Set native PR fields or a governed leading cross-repo declaration.'}</small>}
      </section>
      {item.scheduleHealthReasons.length > 0 && <ReasonList title="Schedule rationale" entries={item.scheduleHealthReasons} />}
      {item.riskReasons.length > 0 && <ReasonList title="Risk rationale" entries={item.riskReasons} />}
      {contextDependencies && <ReasonList title="Dependencies to selected work" entries={contextDependencies} />}
      <RelationshipList entries={incidentRelationships} itemsById={itemsById} onSelect={onSelect} />
    </aside>
  );
}

function StateLine({ label, value, className }: { label: string; value: string; className: string }) {
  return <div><span>{label}</span><strong className={className}>{value}</strong></div>;
}

function ReasonList({ title, entries }: { title: string; entries: string[] }) {
  return <div className="nt-reason-list"><h3>{title}</h3><ul>{entries.map((entry) => <li key={entry}>{entry}</li>)}</ul></div>;
}

function RelationshipList({ entries, itemsById, onSelect }: {
  entries: Array<{ edge: TimelineRelationship; inverse: boolean }>;
  itemsById: Map<string, TimelineItem>;
  onSelect: (id: string) => void;
}) {
  if (!entries.length) return null;
  return (
    <div className="nt-relationship-list"><h3>Normalized relationships</h3><p className="nt-relationship-note">Each edge is stored once; the label below is derived for this item's side of that edge.</p>{entries.map(({ edge, inverse }) => {
      const id = inverse ? edge.sourceId : edge.targetId;
      const linked = itemsById.get(id);
      const titleValue = linked?.title || (inverse ? edge.sourceTitle || edge.sourceIssueKey : edge.targetTitle || edge.targetIssueKey) || id;
      const controls = edge.relationshipType === 'depends-on'
        ? [edge.dependencyMode, edge.hardness, edge.leadLagDays ? `${edge.leadLagDays}d` : null].filter(Boolean).join(' · ')
        : edge.state;
      const label = edge.relationshipType === 'depends-on' ? (inverse ? 'Successor' : 'Predecessor') : relationshipLabel(edge, inverse);
      return <button key={edge.id} onClick={() => linked && onSelect(id)} disabled={!linked}><i className={`edge-${edge.relationshipType}`} /><span><strong>{titleValue}</strong><small>{label} · {controls || edge.state}</small></span></button>;
    })}</div>
  );
}

function titleCase(value: string): string { return value.charAt(0).toUpperCase() + value.slice(1); }
function truncate(value: string, length: number): string { return value.length <= length ? value : `${value.slice(0, length - 1)}…`; }
function slug(value: string | null | undefined): string { return String(value || 'unset').toLowerCase().replaceAll(/[^a-z0-9]+/g, '-'); }
function formatDateTime(value: string): string { const date = new Date(value); return Number.isNaN(date.getTime()) ? value : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }); }
function formatTick(value: string, zoom: TimelineZoom): string { const date = new Date(`${value}T00:00:00Z`); if (zoom === 'month') return date.toLocaleDateString(undefined, { month: 'short', year: '2-digit', timeZone: 'UTC' }); if (zoom === 'week') return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' }); return date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', timeZone: 'UTC' }); }
