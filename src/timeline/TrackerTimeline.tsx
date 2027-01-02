import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { printTimelineView } from './print';
import { useRollupValidation, type RollupAudit } from './rollupValidation';
import { editorAuditWorkspace, type RollupAuditRunner } from './rollupAuditCall';
import { navigateToTrackerReference, useCollaborativeEditor, useEditorLifecycle, useResolvedTrackerReference } from '@nimbalyst/extension-sdk';
import type { EditorHostProps } from '@nimbalyst/extension-sdk';

import { observeSharedTimeline, readSharedTimeline, timelineCollabAdapter } from './collab';
import { TIMELINE_LABEL_WIDTH, arrowHead, clampTimelineLabelWidth, containmentParentIds, dependencyRoute, featureContributionParentIds, graphRoute, hasTimelineDates, roundedPath, timelineConnectorIndices, timelineDescendants, timelineReleaseMembership, visibleContainedRows } from './layout';
import type { ContainedRow } from './layout';
import {
  RELATIONSHIP_LABELS,
  activeUnscheduledItems,
  blockerMarkerKind,
  defaultTimelineStateFilters,
  timelineRowRelationships,
  type RowRelationship,
  calculateCriticalPath,
  contextualDependencies,
  dayNumber,
  dayToIso,
  deriveTimelineRowRange,
  emptyTimelineDocument,
  itemMatchesFilters,
  isComplete,
  timelineGeometry,
  timelineDisplayRows,
  timelineItemInScope,
  timelineReleaseRows,
  timelineRollupLabels,
  openTimelinePredecessors,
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
  ReleaseSort,
  RelationshipType,
  TimelineDocument,
  TimelineItem,
  TimelineMode,
  TimelineSort,
  TimelineRelationship,
  TimelineZoom,
  ValidationFinding,
  ScheduleHealth,
} from './types';

const PIXELS_PER_DAY: Record<TimelineZoom, number> = { day: 30, week: 12, month: 5 };
const MIN_TICK_WIDTH = 58;
const TIMELINE_HEADER_HEIGHT = 44;
const TREE_INDENT = 24;
const GRAPH_GRID = { columnWidth: 250, nodeHeight: 76, rowGap: 69 };
const RELATIONSHIP_TYPES = Object.keys(RELATIONSHIP_LABELS) as RelationshipType[];

export function TrackerTimeline({ host, initialDocument, runRollupAudit, printRange, printReleaseTotal }: EditorHostProps & {
  initialDocument?: TimelineDocument;
  runRollupAudit?: RollupAuditRunner;
  printRange?: { start: number; end: number };
  printReleaseTotal?: { id: string; label: string };
}) {
  const editorRef = useRef<HTMLDivElement>(null);
  const [showValidation, setShowValidation] = useState(false);
  const auditWorkspace = editorAuditWorkspace(host.workspaceId);
  const liveValidation = useRollupValidation(runRollupAudit, host.isActive && host.visible !== false, auditWorkspace);
  const [printError, setPrintError] = useState(false);
  const documentRef = useRef<TimelineDocument>(initialDocument ?? emptyTimelineDocument());
  const [document, setDocument] = useState<TimelineDocument>(documentRef.current);
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedRowKey, setSelectedRowKey] = useState<string>();
  const [selectedLinks, setSelectedLinks] = useState<{ id: string; entries: RowRelationship[] } | null>(null);
  const selectItem = useCallback((id: string | null, rowKey?: string) => {
    setSelectedLinks(null);
    setSelectedRowKey(rowKey);
    setSelectedId(id);
  }, []);
  const [highlightCriticalPath, setHighlightCriticalPath] = useState(false);
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => new Set());

  const toggleRollup = useCallback((id: string) => {
    setSelectedLinks(null);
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
    setSelectedLinks(null);
    setSelectedRowKey(undefined);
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

  const setViewOptions = useCallback((options: Partial<TimelineDocument['view']>) => {
    updateDocument((current) => ({ ...current, view: { ...current.view, ...options } }));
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
        ...defaultTimelineStateFilters(),
      },
    }));
  }, [updateDocument]);

  const setBlockedOnly = useCallback((blockedOnly: boolean) => {
    updateDocument((current) => ({ ...current, filters: { ...current.filters, blockedOnly } }));
  }, [updateDocument]);

  const toggleTrackerType = useCallback((type: string) => {
    updateDocument((current) => {
      const types = current.filters.trackerTypes;
      return { ...current, filters: { ...current.filters, trackerTypes: types.includes(type)
        ? types.filter((value) => value !== type) : [...types, type] } };
    });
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
  const isTimeline = document.view.mode === 'timeline';
  const releaseTimeline = isTimeline && scope.releaseFiltered;
  const featureParents = useMemo(() => featureContributionParentIds(document.snapshot.items, document.snapshot.relationships), [document.snapshot]);
  const graphSupportingFeatures = useMemo(() => new Set(
    [...featureParents].filter(([child]) => scope.memberIds.has(child)).map(([, feature]) => feature),
  ), [featureParents, scope]);
  const stateFiltered = useMemo(() => document.snapshot.items
    .filter((item) => (releaseTimeline ? timelineItemInScope(item, scope)
      : scope.itemIds.has(item.id) || (document.view.featureSummaryRows && scope.releaseFiltered && graphSupportingFeatures.has(item.id)))
      && itemMatchesFilters(item, document.filters))
    .map((item) => scope.roots.length ? { ...item, boundary: !releaseTimeline && scope.boundaryIds.has(item.id) } : item),
  [document.filters, document.snapshot, document.view.featureSummaryRows, graphSupportingFeatures, releaseTimeline, scope]);
  const filteredItems = useMemo(() => {
    const needle = search.trim().toLowerCase();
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
  }, [search, stateFiltered]);
  const timelineItems = useMemo(() => releaseTimeline
    ? timelineReleaseRows(filteredItems, document.snapshot.items, document.snapshot.relationships,
      document.view.summaryRows && document.view.featureSummaryRows && document.filters.trackerTypes.includes('feature'))
    : filteredItems, [document.filters.trackerTypes, document.snapshot, document.view, filteredItems, releaseTimeline]);
  const rows = useMemo(() => isTimeline ? timelineDisplayRows(timelineItems, document.snapshot, document.view) : [],
    [document.snapshot, document.view, isTimeline, timelineItems]);
  const visibleRows = useMemo(() => visibleContainedRows(rows, collapsedIds), [rows, collapsedIds]);
  const unscheduled = useMemo(() => {
    const rowIds = new Set(rows.map((row) => row.item.id));
    return timelineItems.filter((item) => !rowIds.has(item.id) && !hasTimelineDates(item));
  }, [rows, timelineItems]);
  const visibleTimelineItems = useMemo(() => [...new Map(
    [...visibleRows.map(({ row }) => row.item), ...activeUnscheduledItems(unscheduled)].map((item) => [item.id, item]),
  ).values()], [unscheduled, visibleRows]);
  const unfilteredRows = useMemo(() => {
    if (!isTimeline) return [];
    const items = document.snapshot.items.filter((item) => !item.archived && !blockerMarkerKind(item)
      && timelineItemInScope(item, scope));
    const scoped = scope.roots.length
      ? items.map((item) => ({ ...item, boundary: !releaseTimeline && scope.boundaryIds.has(item.id) }))
      : items;
    const candidates = releaseTimeline ? timelineReleaseRows(scoped, document.snapshot.items,
      document.snapshot.relationships, document.view.summaryRows && document.view.featureSummaryRows) : scoped;
    return timelineDisplayRows(candidates, document.snapshot, document.view);
  }, [document.snapshot, document.view, isTimeline, releaseTimeline, scope]);
  const rollupLabels = useMemo(() => {
    const labels = timelineRollupLabels(rows, unfilteredRows);
    if (printReleaseTotal) labels.set(printReleaseTotal.id, printReleaseTotal.label);
    return labels;
  }, [rows, unfilteredRows, printReleaseTotal]);
  const selectedBranch = visibleRows.find(({ row, collapsed }) => collapsed
    && (selectedRowKey ? (row.key ?? row.item.id) === selectedRowKey : row.item.id === selectedId));
  const selectedBranchKey = selectedBranch && (selectedBranch.row.key ?? selectedBranch.row.item.id);
  const fullBranchIndex = selectedBranchKey === undefined ? -1
    : unfilteredRows.findIndex((row) => (row.key ?? row.item.id) === selectedBranchKey);
  const selectedDescendants = fullBranchIndex >= 0 ? timelineDescendants(unfilteredRows, fullBranchIndex)
    : selectedBranch ? timelineDescendants(rows, selectedBranch.sourceIndex) : undefined;
  const selectedRowIndex = selectedRowKey ? rows.findIndex((row) => (row.key ?? row.item.id) === selectedRowKey) : -1;
  let selectedReleaseId: string | undefined;
  if (selectedRowIndex >= 0) {
    for (let index = selectedRowIndex; index >= 0; index -= 1) {
      const entry = rows[index]!;
      if (entry.lastIndex >= selectedRowIndex && entry.item.primaryType === 'release') {
        selectedReleaseId = entry.item.id;
        break;
      }
    }
  }
  const contextDependencies = useMemo(() => contextualDependencies(document.snapshot, scope), [document.snapshot, scope]);
  const scopedPath = useMemo(() => {
    if (!scope.roots.length && !releaseTimeline) return null;
    const allParents = containmentParentIds(document.snapshot.items, document.snapshot.relationships);
    const summaryIds = new Set([...allParents.values(), ...scope.roots.map((item) => item.id),
      ...rows.filter((row) => row.childCount).map((row) => row.item.id)]);
    return calculateCriticalPath(isTimeline ? visibleTimelineItems : filteredItems, document.snapshot.relationships, summaryIds);
  }, [scope, releaseTimeline, document.snapshot, filteredItems, isTimeline, rows, visibleTimelineItems]);
  const criticalPath = scopedPath?.summary ?? document.snapshot.criticalPath;

  const selected = useMemo(
    () => document.snapshot.items.find((item) => item.id === selectedId) ?? null,
    [document.snapshot.items, selectedId],
  );

  const trackerTypeOptions = useMemo(() => [...new Set(document.snapshot.items
    .filter((item) => !item.archived && !blockerMarkerKind(item))
    .map((item) => item.primaryType))].sort((a, b) => a.localeCompare(b)), [document.snapshot]);

  const loadError = sharedDoc ? sharedError : error?.message;
  if (loadError) return <div className="nt-error">{loadError}</div>;
  const awaitingShared = sharedDoc && status !== 'connected' && !readSharedTimeline(sharedDoc);
  if (sharedDoc ? awaitingShared : isLoading) return <div className="nt-loading">Loading tracker timeline…</div>;

  const { snapshot } = document;
  const attention = snapshot.items.filter((item) => item.scheduleHealth !== 'on-track').length;
  const blocked = snapshot.items.filter((item) => item.executionConstraint === 'blocked').length;
  const errors = snapshot.validation.filter((finding) => finding.severity === 'error').length;
  const truncated = snapshot.page.queryTruncated || snapshot.page.responseTruncated;
  const releaseOptions = releaseFilterOptions(snapshot.items, document.filters.completionStates, document.view.releaseSort);
  const legacyLaunch = scope.roots.find((item) => item.primaryType === 'launch');
  const validationState = errors > 0 ? 'fail' : snapshot.validation.some((finding) => finding.severity === 'warning') ? 'warn' : 'pass';
  const missingSchema = snapshot.source.schemaDiscovery?.state === 'missing-with-live-rows'
    ? snapshot.source.schemaDiscovery
    : null;
  const validationOpen = document.view.mode === 'graph' && showValidation;

  return (
    <div ref={editorRef} className="nt-shell" data-theme={theme}>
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
          {document.view.mode !== 'report' && (
            <>
              <ReleaseFilter options={releaseOptions} selected={scope.roots.filter((item) => item.primaryType === 'release').map((item) => item.id)}
                legacyLaunch={legacyLaunch} sort={document.view.releaseSort} onChange={setReleaseFilter}
                onSort={(releaseSort) => setViewOptions({ releaseSort })} />
              <ViewFilters
                completionStates={document.filters.completionStates}
                scheduleHealth={document.filters.scheduleHealth}
                blockedOnly={document.filters.blockedOnly}
                trackerTypes={document.filters.trackerTypes}
                trackerTypeOptions={trackerTypeOptions}
                onToggleType={toggleTrackerType}
                visibleCount={isTimeline ? visibleTimelineItems.length : filteredItems.length}
                totalCount={snapshot.items.length}
                onToggleCompletion={toggleCompletionFilter}
                onToggleSchedule={toggleScheduleFilter}
                onChangeBlockedOnly={setBlockedOnly}
                onReset={resetStateFilters}
              />
              <input className="nt-search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Filter trackers…" aria-label="Search tracker items" />
            </>
          )}
          <details className="nt-filter-menu nt-view-settings" onKeyDown={(event) => {
            if (event.key !== 'Escape' || !event.currentTarget.open) return;
            event.stopPropagation();
            event.currentTarget.open = false;
            event.currentTarget.querySelector('summary')?.focus();
          }}>
            <summary aria-label="View settings" title="View settings">⋯</summary>
            <div className="nt-filter-popover">
              {document.view.mode === 'timeline' && (
                <fieldset>
                  <legend>Timeline display</legend>
                  <label className="nt-date-scale">
                    Date scale
                    <select value={document.view.fitToWidth ? 'fit' : document.view.zoom} onChange={(event) => {
                      const scale = event.target.value;
                      setViewOptions(scale === 'fit' ? { fitToWidth: true } : { fitToWidth: false, zoom: scale as TimelineZoom });
                    }}>
                      <option value="fit">Fit to width</option>
                      <option value="day">Day</option>
                      <option value="week">Week</option>
                      <option value="month">Month</option>
                    </select>
                  </label>
                  <label className="nt-date-scale">
                    Sort top-level rows
                    <select value={document.view.sort ?? 'file'} onChange={(event) => setViewOptions({ sort: event.target.value === 'file' ? undefined : event.target.value as TimelineSort })}>
                      <option value="file">File order</option>
                      <option value="name">Name</option>
                      <option value="date">Target date</option>
                    </select>
                  </label>
                  <label><input type="checkbox" checked={document.view.dependencyLines !== false}
                    onChange={(event) => setViewOptions({ dependencyLines: event.target.checked })} />Dependency lines</label>
                  <label><input type="checkbox" checked={document.view.compactRows} onChange={(event) => setViewOptions({ compactRows: event.target.checked })} />Compact rows</label>
                  <label><input type="checkbox" checked={document.view.summaryRows} onChange={(event) => setViewOptions({ summaryRows: event.target.checked })} />Release and milestone summaries</label>
                  <label><input type="checkbox" checked={document.view.featureSummaryRows} onChange={(event) => setViewOptions({ featureSummaryRows: event.target.checked })} />Group contributing tasks and bugs under features</label>
                  <label title={criticalPath.cycleItemIds.length ? 'Dependency cycle prevents calculation' : undefined}>
                    <input type="checkbox" checked={highlightCriticalPath && criticalPath.itemIds.length > 0} disabled={!document.view.compactRows || !criticalPath.itemIds.length} onChange={(event) => setHighlightCriticalPath(event.target.checked)} />
                    Critical path ({criticalPath.itemIds.length})
                  </label>
                </fieldset>
              )}
              {document.view.mode === 'graph' && (
                <button type="button" onClick={(event) => {
                  event.currentTarget.closest('details')?.removeAttribute('open');
                  setSelectedId(null);
                  setShowValidation(true);
                  liveValidation.refresh();
                }}>Run validation</button>
              )}
              <button type="button" onClick={(event) => {
                if (!editorRef.current) return;
                event.currentTarget.closest('details')?.removeAttribute('open');
                setPrintError(false);
                const mode = document.view.mode === 'report' ? 'Reports' : titleCase(document.view.mode);
                try {
                  printTimelineView(editorRef.current, document.title, [mode, ...scope.roots.map((item) => item.title)].join(' · '));
                } catch {
                  setPrintError(true);
                }
              }}>Print / PDF</button>
            </div>
          </details>
        </div>
      </header>
      {printError && <div className="nt-print-error" role="alert">Couldn’t open the print dialog. Try again.</div>}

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
            {!releaseTimeline && <span className="nt-disclosure">Outside selection <strong>{scope.boundaryIds.size}</strong></span>}
          </>
        )}
        <span className={`nt-disclosure state-${validationState}`}>Validation <strong>{validationState}</strong></span>
        {runRollupAudit && (
          <button type="button" className="nt-live-validation" title={liveValidation.error ?? undefined} onClick={() => {
            setMode('graph');
            setSelectedId(null);
            setShowValidation(true);
          }}>
            Roll-up audit <strong className={`state-${liveValidation.audit?.state ?? 'pending'}`}>{
              liveValidation.error ? 'unavailable' : liveValidation.audit
                ? `${liveValidation.audit.errorCount} errors · ${liveValidation.audit.warningCount} warnings`
                : 'checking'
            }</strong>
          </button>
        )}
        {missingSchema && (
          <span className="nt-warning">
            timeline-item schema missing; {missingSchema.projectedRowCount ?? missingSchema.liveRowCount}/{missingSchema.liveRowCount} legacy {missingSchema.liveRowCount === 1 ? 'row' : 'rows'} projected.
            Review and manually register the bundled template.
          </span>
        )}
        {truncated && <span className="nt-warning">Snapshot incomplete. Re-sync with a higher item limit or a narrower scope.</span>}
      </div>

      <Watermark document={document} />

      <main className={`nt-main ${selected || validationOpen ? 'has-details' : ''}`}>
        <section className="nt-workspace">
          {snapshot.items.length === 0 ? (
            <EmptyState shared={Boolean(sharedDoc)} />
          ) : document.view.mode === 'timeline' ? (
            <TimelineView printRange={printRange} rows={rows} visibleRows={visibleRows} undated={unscheduled} allItems={snapshot.items} relationships={snapshot.relationships} dependencyLines={document.view.dependencyLines !== false} contextDependencies={contextDependencies} rollupLabels={rollupLabels} savedLabelWidth={document.view.labelWidth ?? TIMELINE_LABEL_WIDTH.default} onLabelWidthChange={(labelWidth) => setViewOptions({ labelWidth })} criticalPathIds={criticalPath.itemIds} criticalEdgeIds={scopedPath?.edgeIds} highlightCriticalPath={highlightCriticalPath && criticalPath.itemIds.length > 0} summaryRows={document.view.summaryRows || document.view.featureSummaryRows} zoom={document.view.zoom} fitToWidth={document.view.fitToWidth} compactRows={document.view.compactRows} onToggleRollup={toggleRollup} onSelect={selectItem} onShowLinks={(id, key, entries) => { selectItem(id, key); setSelectedLinks({ id, entries }); }} selectedId={selectedId} selectedRowKey={selectedRowKey} />
          ) : document.view.mode === 'graph' ? (
            <GraphView items={filteredItems} relationships={snapshot.relationships} onSelect={(id) => { setShowValidation(false); selectItem(id); }} selectedId={selectedId} />
          ) : (
            <ReportView document={document} criticalPath={criticalPath} scopedSlack={scopedPath?.slackById} onSelect={selectItem} />
          )}
        </section>
        {validationOpen ? <RollupValidationDrawer {...liveValidation} available={Boolean(runRollupAudit && auditWorkspace)}
          snapshotFindings={snapshot.validation} onClose={() => setShowValidation(false)}
          onSelect={(id) => { setShowValidation(false); selectItem(id); }} />
          : selected && <ItemDetails item={selected} relationships={snapshot.relationships} items={snapshot.items} descendants={selectedDescendants} releaseId={selectedReleaseId} contextDependencies={contextDependencies.get(selected.id)} hiddenLinks={selectedLinks?.id === selected.id ? selectedLinks.entries : undefined} criticalSlack={scopedPath ? scopedPath.slackById.get(selected.id) : selected.criticalPathSlackDays} onSelect={selectItem} onClose={() => selectItem(null)} />}
      </main>
    </div>
  );
}

function Metric({ label, value, tone = 'neutral' }: { label: string; value: number; tone?: string }) {
  return <div className={`nt-metric tone-${tone}`}><strong>{value}</strong><span>{label}</span></div>;
}

function ReleaseFilter({ options, selected, legacyLaunch, sort, onChange, onSort }: {
  options: TimelineItem[];
  selected: string[];
  legacyLaunch?: TimelineItem;
  sort?: ReleaseSort;
  onChange: (selected: string[]) => void;
  onSort: (sort?: ReleaseSort) => void;
}) {
  const isFiltered = selected.length > 0 || Boolean(legacyLaunch);
  return (
    <details className="nt-filter-menu nt-release-filter">
      <summary className={isFiltered ? 'active' : ''}>Releases <span>{legacyLaunch ? 'Legacy launch' : selected.length || 'All'}</span></summary>
      <div className="nt-filter-popover">
        {legacyLaunch && <small>Legacy launch · {legacyLaunch.title}</small>}
        <label>
          Sort releases
          <select value={sort ?? ''} onChange={(event) => onSort((event.target.value || undefined) as ReleaseSort | undefined)}>
            <option value="">Default</option>
            <option value="name">Name (A–Z)</option>
            <option value="start">Earliest start</option>
            <option value="finish">Latest finish</option>
          </select>
        </label>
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

function ViewFilters({ completionStates, scheduleHealth, blockedOnly, trackerTypes, trackerTypeOptions, onToggleType, visibleCount, totalCount, onToggleCompletion, onToggleSchedule, onChangeBlockedOnly, onReset }: {
  completionStates: CompletionState[];
  scheduleHealth: ScheduleHealth[];
  blockedOnly: boolean;
  trackerTypes: string[];
  trackerTypeOptions: string[];
  onToggleType: (type: string) => void;
  visibleCount: number;
  totalCount: number;
  onToggleCompletion: (state: CompletionState) => void;
  onToggleSchedule: (state: ScheduleHealth) => void;
  onChangeBlockedOnly: (blockedOnly: boolean) => void;
  onReset: () => void;
}) {
  const defaults = defaultTimelineStateFilters();
  const canReset = completionStates.length !== 1 || !completionStates.includes('active')
    || scheduleHealth.length !== defaults.scheduleHealth.length || blockedOnly
    || trackerTypes.length !== defaults.trackerTypes.length || defaults.trackerTypes.some((type) => !trackerTypes.includes(type));
  const isFiltered = completionStates.length !== 2 || scheduleHealth.length !== 3 || blockedOnly
    || trackerTypeOptions.some((type) => !trackerTypes.includes(type));
  return (
    <details className="nt-filter-menu">
      <summary className={isFiltered ? 'active' : ''}>Filters <span>{visibleCount}/{totalCount}</span></summary>
      <div className="nt-filter-popover">
        <fieldset>
          <legend>Completion</legend>
          {(['active', 'complete'] as CompletionState[]).map((state) => (
            <label key={state}>
              <input type="checkbox" checked={completionStates.includes(state)} onChange={() => onToggleCompletion(state)} />
              <span>{state === 'active' ? 'Open' : 'Finished or cancelled'}</span>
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
        <fieldset>
          <legend>Execution constraint</legend>
          <label>
            <input type="checkbox" checked={blockedOnly} onChange={(event) => onChangeBlockedOnly(event.target.checked)} />
            <span>Blocked only</span>
          </label>
        </fieldset>
        {trackerTypeOptions.length > 0 && <fieldset className="nt-type-filters">
          <legend>Tracker type</legend>
          {trackerTypeOptions.map((type) => <label key={type}>
            <input type="checkbox" checked={trackerTypes.includes(type)} onChange={() => onToggleType(type)} />
            <span>{titleCase(type.replaceAll('-', ' '))}</span>
          </label>)}
        </fieldset>}
        <button type="button" onClick={onReset} disabled={!canReset}>Reset</button>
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

function TimelineView({ printRange, rows, visibleRows, undated, allItems, relationships, dependencyLines, contextDependencies, rollupLabels, savedLabelWidth, onLabelWidthChange, criticalPathIds, criticalEdgeIds, highlightCriticalPath, summaryRows, zoom, fitToWidth, compactRows, onToggleRollup, selectedId, selectedRowKey, onSelect, onShowLinks }: {
  printRange?: { start: number; end: number };
  rows: ContainedRow[];
  visibleRows: ReturnType<typeof visibleContainedRows>;
  undated: TimelineItem[];
  allItems: TimelineItem[];
  relationships: TimelineRelationship[];
  dependencyLines: boolean;
  contextDependencies: Map<string, string[]>;
  rollupLabels: ReadonlyMap<string, string>;
  savedLabelWidth: number;
  onLabelWidthChange: (width: number) => void;
  criticalPathIds: string[];
  criticalEdgeIds?: Set<string>;
  highlightCriticalPath: boolean;
  summaryRows: boolean;
  zoom: TimelineZoom;
  fitToWidth: boolean;
  compactRows: boolean;
  onToggleRollup: (id: string) => void;
  selectedId: string | null;
  selectedRowKey?: string;
  onSelect: (id: string, rowKey?: string) => void;
  onShowLinks: (id: string, rowKey: string, entries: RowRelationship[]) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [viewportWidth, setViewportWidth] = useState(0);
  const labelDrag = useRef<{ x: number; width: number } | null>(null);
  const [dragLabelWidth, setDragLabelWidth] = useState<number | null>(null);
  const labelMax = viewportWidth > 0 ? clampTimelineLabelWidth(viewportWidth - 100) : TIMELINE_LABEL_WIDTH.max;
  const labelWidth = Math.min(dragLabelWidth ?? savedLabelWidth, labelMax);
  const proposedLabelWidth = (width: number) => Math.min(clampTimelineLabelWidth(width), labelMax);
  const rowRelationships = useMemo(() => timelineRowRelationships(allItems, relationships,
    new Set(visibleRows.map(({ row }) => row.item.id))), [allItems, relationships, visibleRows]);
  const unscheduled = activeUnscheduledItems(undated);
  const excludedUndated = undated.length - unscheduled.length;
  const allItemsById = useMemo(() => new Map(allItems.map((item) => [item.id, item])), [allItems]);
  const criticalIds = useMemo(() => new Set(criticalPathIds), [criticalPathIds]);
  const range = useMemo(() => printRange ?? deriveTimelineRowRange(rows), [printRange, rows]);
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
  const availableGridWidth = Math.max(360, viewportWidth - labelWidth);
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
    const entry = fullGeometry[sourceIndex];
    return entry && { ...entry, anchor: { ...entry.anchor, y: (index + 0.5) * rowHeight } };
  });
  const rowIndices = timelineConnectorIndices(visibleRows, geometry);
  const connectors = dependencyLines ? relationships.flatMap((edge) => {
    if (edge.relationshipType !== 'depends-on' || edge.state === 'retired' || edge.state === 'superseded') return [];
    // The source of a depends-on edge is the dependent; its target comes first.
    const predecessors = rowIndices.get(edge.targetId) ?? [];
    const dependents = rowIndices.get(edge.sourceId) ?? [];
    // Repeated feature rows share a tracker ID. Use the closest visible pair.
    let from: number | undefined;
    let to: number | undefined;
    let distance = Infinity;
    for (const predecessor of predecessors) {
      for (const dependent of dependents) {
        if (Math.abs(predecessor - dependent) >= distance) continue;
        distance = Math.abs(predecessor - dependent);
        from = predecessor;
        to = dependent;
      }
    }
    if (from === undefined || to === undefined || from === to) return [];
    const predecessor = geometry[from];
    const dependent = geometry[to];
    if (!predecessor || !dependent) return [];
    const between = geometry.slice(Math.min(from, to) + 1, Math.max(from, to)).flatMap((entry) => entry ? [entry.anchor] : []);
    const points = dependencyRoute(predecessor.anchor, dependent.anchor, edge.dependencyMode, rowHeight, between);
    const isCriticalEdge = compactRows && highlightCriticalPath && (criticalEdgeIds
      ? criticalEdgeIds.has(edge.id)
      : edge.state === 'active' && edge.hardness === 'hard-serial' && criticalIds.has(edge.sourceId) && criticalIds.has(edge.targetId));
    const isSelected = selectedId === edge.sourceId || selectedId === edge.targetId;
    return [{ edge, points, from, to, className: `nt-dependency state-${edge.state} ${edge.hardness === 'soft-coordination' ? 'soft' : ''} ${isCriticalEdge ? 'critical' : ''} ${isSelected ? 'selected' : ''}` }];
  }) : [];
  const overlay = { left: labelWidth, top: TIMELINE_HEADER_HEIGHT, width: gridWidth, height: visibleRows.length * rowHeight };

  return (
    <div ref={scrollRef} className={`nt-timeline-scroll ${compactRows ? 'compact' : ''} ${fitToWidth ? 'fit-width' : ''} ${compactRows && highlightCriticalPath ? 'show-critical-path' : ''} ${summaryRows ? 'show-summary-rows' : ''}`}>
      <div className="nt-state-legend">
        {visibleRows.some(({ row }) => row.item.boundary) && <span><i className="nt-boundary-key" />Related items outside the selection</span>}
        <span><i className="health-on-track" />On track</span>
        <span><i className="health-at-risk" />At risk</span>
        <span><i className="health-late" />Late</span>
        {connectors.length > 0 && <span><svg width="20" height="10" aria-hidden="true" className="nt-dependency"><path d="M 1 2 L 7 2 L 7 7 L 14 7" /><path className="head" d="M 19 7 L 13 4 L 13 10 Z" /></svg>Dependency</span>}
        <span><b />Bar color = schedule health; text = workflow / constraint</span>
        {compactRows && highlightCriticalPath && <span><i className="nt-critical-path-key" />Red outline = highlighted critical path</span>}
      </div>
      <div className="nt-timeline-table" data-range-start={range.start} data-range-end={range.end} style={{ width: gridWidth + labelWidth, gridTemplateColumns: `${labelWidth}px ${gridWidth}px` }}>
        <div className="nt-timeline-header nt-sticky-label">
          Tracker item
          <div className="nt-label-resize" role="separator" tabIndex={0} aria-label="Tracker item column width" aria-orientation="vertical"
            aria-valuemin={TIMELINE_LABEL_WIDTH.min} aria-valuemax={labelMax} aria-valuenow={labelWidth}
            title="Drag to resize the tracker title column"
            onPointerDown={(event) => {
              if (!event.isPrimary || event.button !== 0) return;
              event.currentTarget.focus({ preventScroll: true });
              event.currentTarget.setPointerCapture(event.pointerId);
              labelDrag.current = { x: event.clientX, width: labelWidth };
            }}
            onPointerMove={(event) => {
              const drag = labelDrag.current;
              if (drag && event.currentTarget.hasPointerCapture(event.pointerId)) setDragLabelWidth(proposedLabelWidth(drag.width + event.clientX - drag.x));
            }}
            onPointerUp={(event) => {
              const drag = labelDrag.current;
              if (!drag || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
              const width = proposedLabelWidth(drag.width + event.clientX - drag.x);
              if (width !== drag.width) onLabelWidthChange(width);
            }}
            onLostPointerCapture={() => {
              labelDrag.current = null;
              setDragLabelWidth(null);
            }}
            onKeyDown={(event) => {
              const step = event.shiftKey ? 40 : 10;
              const widths: Record<string, number> = { ArrowLeft: labelWidth - step, ArrowRight: labelWidth + step, Home: TIMELINE_LABEL_WIDTH.min, End: labelMax };
              if (!Object.hasOwn(widths, event.key)) return;
              event.preventDefault();
              const width = proposedLabelWidth(widths[event.key]!);
              if (width !== labelWidth) onLabelWidthChange(width);
            }}
          />
        </div>
        <div className="nt-timeline-header nt-time-header" style={{ width: gridWidth }}>
          {ticks.map((day) => <div key={day} className="nt-time-tick" style={{ left: (day - range.start) * pxPerDay }}>{formatTick(dayToIso(day), effectiveZoom)}</div>)}
        </div>
        <div className="nt-containers" style={overlay} aria-hidden="true">
          {visibleRows.map(({ row, collapsed, lastVisibleIndex }, index) => {
            const entry = geometry[index];
            if (!row.childCount || !entry) return null;
            const { groupLeft, groupRight } = entry;
            const pad = 6 + (collapsed ? 0 : row.nestedLevels) * 4;
            return <div key={row.key ?? row.item.id} className="nt-container" data-first-row={index} data-last-row={lastVisibleIndex} style={{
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
          const rowKey = row.key ?? item.id;
          const rollup = rollupLabels.get(rowKey);
          const hiddenLinks = rowRelationships.links.get(item.id);
          const blockers = rowRelationships.markers.get(item.id);
          const entry = geometry[index];
          const isCriticalPath = criticalIds.has(item.id);
          const isSummary = row.childCount > 0;
          const isSummaryChild = row.depth > 0;
          const inherited = row.releaseFeature ? undefined : item.inheritedTarget;
          const start = dayNumber(item.startDate) ?? dayNumber(item.dueDate) ?? dayNumber(item.forecastDate) ?? dayNumber(inherited?.date) ?? range.start;
          const targetEnd = dayNumber(item.dueDate) ?? start;
          const forecastEnd = dayNumber(item.forecastDate);
          const end = Math.max(targetEnd, forecastEnd ?? targetEnd);
          const left = Math.max(0, (start - range.start) * pxPerDay);
          const width = Math.max(pxPerDay, (end - start + 1) * pxPerDay);
          const forecastLeft = forecastEnd === null ? null : Math.max(0, (forecastEnd - range.start) * pxPerDay);
          return (
            <React.Fragment key={row.key ?? item.id}>
              <div className={`nt-row-label nt-sticky-label ${(selectedRowKey ? selectedRowKey === rowKey : selectedId === item.id) ? 'selected' : ''} ${isCriticalPath ? 'nt-critical-path-item' : ''} ${isSummary ? 'nt-summary-row' : ''} ${isSummaryChild ? 'nt-summary-child' : ''} ${item.boundary ? 'nt-boundary' : ''}`} style={isSummaryChild ? { '--nt-row-indent': `${row.depth * TREE_INDENT}px` } as React.CSSProperties : undefined}>
                {row.rails.map((continues, level) => {
                  const isOwn = level === row.depth - 1;
                  return (continues || isOwn) && <i key={level} aria-hidden="true" className={`nt-tree-rail ${isOwn ? 'own' : ''} ${continues ? '' : 'last'}`} style={{ left: `calc(var(--nt-label-inset) + ${12 + level * TREE_INDENT}px)` }} />;
                })}
                {isSummary && (
                  <button type="button" className="nt-rollup-toggle" aria-expanded={!collapsed} aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${item.title}`} title={collapsed ? 'Expand roll-up' : 'Collapse roll-up'} onClick={() => onToggleRollup(row.key ?? item.id)}>
                    <i aria-hidden="true" />
                  </button>
                )}
                <button type="button" className="nt-row-select" title={[item.title, ...(context ?? [])].join('\n')} onClick={() => onSelect(item.id, rowKey)}>
                  <span className={`nt-type-dot workflow-${slug(item.workflow)}`} />
                  <span className="nt-row-copy"><strong>{item.title}</strong>{context
                    ? <small className="nt-context-label">{context[0]}{context.length > 1 && ` (+${context.length - 1})`}</small>
                    : <small>{itemReference(item)} · {item.workflow || 'unset'} / {item.executionConstraint}</small>}{rollup && <small className="nt-rollup-count" title={rollup}>{rollup}</small>}</span>
                  {isCriticalPath && <span className="nt-critical-badge">critical path</span>}
                </button>
                {!collapsed && hiddenLinks && <button type="button" className="nt-hidden-links" title="Show links to hidden tracker items"
                  onClick={() => onShowLinks(item.id, rowKey, hiddenLinks)}>{hiddenLinks.length} {hiddenLinks.length === 1 ? 'link' : 'links'}</button>}
              </div>
              <div className={`nt-grid-row ${isCriticalPath ? 'nt-critical-path-item' : ''} ${isSummary ? 'nt-summary-row' : ''} ${isSummaryChild ? 'nt-summary-child' : ''}`} style={{ width: gridWidth, '--nt-day-width': `${pxPerDay}px` } as React.CSSProperties} onClick={() => onSelect(item.id, rowKey)}>
                {!entry && !blockers && <span className="nt-undated-label">No dates</span>}
                {blockers && <div className="nt-blocker-markers">
                  {blockers.map((blocker) => <button key={blocker.id} type="button" className="nt-blocker-marker"
                    title={blocker.title} onClick={(event) => { event.stopPropagation(); onSelect(blocker.id); }}>
                    {blockerMarkerKind(blocker)} <span>{itemReference(blocker)}</span>
                  </button>)}
                </div>}
                {isSummary && entry && (
                  <div className={`nt-rollup health-${item.scheduleHealth} ${isCriticalPath ? 'nt-critical-path-item' : ''}`} style={{ left: entry.rollupLeft, width: entry.rollupRight - entry.rollupLeft }} title={rollup ? `${item.title} · ${rollup}` : item.title}>
                    <span><i style={{ width: `${item.progress ?? 0}%` }} /></span>
                  </div>
                )}
                {inherited && entry && <span className="nt-inherited-target" style={{ left: left + pxPerDay / 2 }}
                  title={`${inherited.date} inherited from ${inherited.releaseTitle}`}><i aria-hidden="true" />Inherited</span>}
                {entry && !inherited && (item.primaryType === 'milestone' ? hasTimelineDates(item) && (
                  <div className={`nt-milestone-marker health-${item.scheduleHealth} ${isCriticalPath ? 'nt-critical-path-item' : ''}`} style={{ left: entry.markerLeft }} title={`${item.title} · ${item.dueDate ?? item.forecastDate ?? item.startDate}`} />
                ) : !isSummary && (
                  <div className={`nt-gantt-bar health-${item.scheduleHealth} ${isCriticalPath ? 'nt-critical-path-item' : ''}`} style={{ left, width }} title={`${item.title}: ${item.startDate ?? '…'} → ${item.dueDate ?? '…'}; forecast ${item.forecastDate ?? 'unset'}`}>
                    <span className="nt-gantt-progress" style={{ width: `${item.progress ?? 0}%` }} />
                    <span className="nt-gantt-label">{item.progress == null ? '' : `${Math.round(item.progress)}%`}</span>
                  </div>
                ))}
                {!row.releaseFeature && !isSummary && forecastLeft !== null && forecastEnd !== targetEnd && <span className="nt-forecast-marker" style={{ left: forecastLeft }} title={`Forecast ${item.forecastDate}`} />}
              </div>
            </React.Fragment>
          );
        })}
        {dependencyLines && <svg className="nt-dependencies" style={overlay} width={overlay.width} height={overlay.height} aria-hidden="true">
          {connectors.map(({ edge, points, from, to, className }) => (
            <g key={edge.id} className={className} data-first-row={Math.min(from, to)} data-last-row={Math.max(from, to)}>
              <path d={roundedPath(points)} />
              <path className="head" d={arrowHead(points)} />
            </g>
          ))}
        </svg>}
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
              {item.boundary && <text x="198" y="65" textAnchor="end" className="nt-node-context">Context</text>}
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
  const validation = document.snapshot.validation.filter((finding) => finding.code !== 'rollup-no-release-exception');
  const exceptions = document.snapshot.validation.filter((finding) => finding.code === 'rollup-no-release-exception');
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
        {exceptions.length > 0 && <ValidationPanel heading="Recorded no-release exceptions" findings={exceptions} onSelect={onSelect} />}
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
      {summary.validation.length > 0 && <details><summary>Validation findings ({summary.validation.length})</summary><ValidationPanel findings={summary.validation} onSelect={onSelect} /></details>}
      {summary.blockedItems.length > 0 && <div className="nt-attention-list"><strong>Execution blocked</strong>{summary.blockedItems.slice(0, 4).map((item) => <button key={item.id} onClick={() => onSelect(item.id)}>{item.title}</button>)}</div>}
    </article>
  );
}

function RollupValidationDrawer({ audit, busy, error, available, refresh, loadMore, snapshotFindings, onSelect, onClose }: {
  audit: RollupAudit | null;
  busy: boolean;
  error: string | null;
  available: boolean;
  refresh: () => void;
  loadMore: () => void;
  snapshotFindings: ValidationFinding[];
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  return (
    <aside className="nt-details nt-audit-drawer" aria-label="Tracker validation">
      <div className="nt-details-heading">
        <h2>Tracker validation</h2>
        <button type="button" className="nt-details-close" onClick={onClose} aria-label="Hide validation">×</button>
      </div>
      <p>Checks live open tasks, bugs and gaps for dated release placement, product match, feature links, overdue work, and closed releases with open work.</p>
      <button type="button" className="nt-audit-action" disabled={!available || busy} onClick={refresh}>{busy ? 'Checking…' : 'Run again'}</button>
      {!available && <p>Live validation is available in the desktop tracker workspace.</p>}
      {error && <p className="nt-danger" role="status">{error}</p>}
      {audit && (
        <>
          <p role="status">{audit.checkedWorkItems} open work items checked · {audit.asOf} UTC. {audit.errorCount} errors, {audit.warningCount} warnings, {audit.exceptionCount ?? 0} recorded exceptions.</p>
          {!audit.findings.length && <p>No roll-up findings.</p>}
          {audit.findings.filter((finding) => finding.code !== 'rollup-no-release-exception').map((finding, index) => (
            <div key={`${finding.code}-${index}`} className={`nt-finding severity-${finding.severity}`}>
              <span>{finding.severity}</span><strong>{finding.code}</strong><p>{finding.message}</p>
              {finding.references.map((reference) => <AuditTrackerReference key={reference.id} reference={reference} />)}
            </div>
          ))}
          {audit.findings.some((finding) => finding.code === 'rollup-no-release-exception') && <section aria-label="Recorded exceptions">
            <h3>Recorded exceptions</h3>
            {audit.findings.filter((finding) => finding.code === 'rollup-no-release-exception').map((finding) => <div key={finding.itemIds[0]} className="nt-finding severity-info">
              <p>{finding.message}</p>
              {finding.references.map((reference) => <AuditTrackerReference key={reference.id} reference={reference} />)}
            </div>)}
          </section>}
          {audit.nextCursor && <button type="button" className="nt-audit-action" disabled={busy} onClick={loadMore}>Load more findings</button>}
        </>
      )}
      <details className="nt-audit-snapshot">
        <summary>Saved timeline validation ({snapshotFindings.length})</summary>
        <ValidationPanel findings={snapshotFindings} onSelect={onSelect} />
      </details>
    </aside>
  );
}

function AuditTrackerReference({ reference }: { reference: { id: string; issueKey?: string | null; title: string } }) {
  const live = useResolvedTrackerReference(reference.id);
  return <button type="button" title={reference.title} disabled={!live} onClick={() => live && navigateToTrackerReference(live)}>
    {reference.issueKey || reference.id}
  </button>;
}

function ValidationPanel({ findings, onSelect, heading = 'Validation' }: { findings: ValidationFinding[]; onSelect: (id: string) => void; heading?: string }) {
  return (
    <article className="nt-analysis-card nt-validation-card">
      <h3>{heading}</h3>
      {!findings.length ? <p>No governance findings in this snapshot.</p> : findings.map((finding, index) => (
        <div key={`${finding.code}-${index}`} className={`nt-finding severity-${finding.severity}`}>
          <span>{finding.severity}</span><strong>{finding.code}</strong><p>{finding.message}</p>
          {finding.itemIds.map((id) => <button key={id} onClick={() => onSelect(id)}>{id}</button>)}
        </div>
      ))}
    </article>
  );
}

function ItemDetails({ item, relationships, items, descendants, releaseId, contextDependencies, hiddenLinks, criticalSlack, onSelect, onClose }: {
  item: TimelineItem;
  relationships: TimelineRelationship[];
  items: TimelineItem[];
  descendants?: ReadonlyMap<string, TimelineItem>;
  releaseId?: string;
  contextDependencies?: string[];
  hiddenLinks?: RowRelationship[];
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
  const predecessors = incidentRelationships.filter(({ edge, inverse }) => edge.relationshipType === 'depends-on' && !inverse);
  const successors = incidentRelationships.filter(({ edge, inverse }) => edge.relationshipType === 'depends-on' && inverse);
  const otherRelationships = incidentRelationships.filter(({ edge }) => edge.relationshipType !== 'depends-on');
  const blockers = openTimelinePredecessors(item.id, relationships, itemsById, descendants);
  const placement = useMemo(() => timelineReleaseMembership(items, relationships), [items, relationships]);
  const releasesOf = (id: string) => itemsById.get(id)?.primaryType === 'release' ? [id] : placement.work.get(id) ?? placement.releases(id);
  const selectedReleases = new Set(releaseId ? [releaseId] : releasesOf(item.id));
  return (
    <aside className="nt-details" aria-label={`Details for ${item.title}`}>
      <div className="nt-details-heading">
        <span className="nt-kicker">{item.primaryType}</span>
        <button className="nt-details-close" onClick={onClose} aria-label="Hide item details" title="Hide item details">×</button>
      </div>
      <h2>{item.title}</h2>
      <section className="nt-relationship-list nt-open-predecessors">
        <h3>What is holding it up?</h3>
        {blockers.length === 0 ? <p>No open predecessors</p> : blockers.map(({ item: blocker, blocks }) => {
          const otherReleases = releasesOf(blocker.id).filter((id) => !selectedReleases.has(id)).map((id) => itemsById.get(id)?.title);
          const date = blocker.forecastDate ?? blocker.dueDate ?? blocker.inheritedTarget?.date ?? blocker.startDate;
          return <button key={blocker.id} type="button" onClick={() => onSelect(blocker.id)}>
            <i className="edge-depends-on" />
            <span><strong>{blocker.title}</strong>
              <small>{[blocker.status || blocker.workflow || 'Open', date || 'No date', ...otherReleases].join(' · ')}</small>
              {blocks.length > 0 && <small>Blocks {blocks.map((child) => child.title).join(', ')}</small>}
            </span>
          </button>;
        })}
      </section>
      <RelationshipList heading="Predecessors" entries={predecessors} itemsById={itemsById} onSelect={onSelect} showEmpty />
      <RelationshipList heading="Successors" entries={successors} itemsById={itemsById} onSelect={onSelect} showEmpty />
      {hiddenLinks && <RelationshipList heading={`Links to hidden items (${hiddenLinks.length})`}
        entries={hiddenLinks} itemsById={itemsById} onSelect={onSelect} />}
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
        <div><dt>Target</dt><dd>{item.dueDate || (item.inheritedTarget ? `${item.inheritedTarget.date} · inherited from ${item.inheritedTarget.releaseTitle}` : 'Not set')}</dd></div>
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
      {otherRelationships.length > 0 && <details key={item.id} className="nt-other-relationships">
        <summary>Other relationships ({otherRelationships.length})</summary>
        <RelationshipList entries={otherRelationships} itemsById={itemsById} onSelect={onSelect} />
      </details>}
    </aside>
  );
}

function StateLine({ label, value, className }: { label: string; value: string; className: string }) {
  return <div><span>{label}</span><strong className={className}>{value}</strong></div>;
}

function ReasonList({ title, entries }: { title: string; entries: string[] }) {
  return <div className="nt-reason-list"><h3>{title}</h3><ul>{entries.map((entry) => <li key={entry}>{entry}</li>)}</ul></div>;
}

function RelationshipList({ entries, itemsById, onSelect, heading, showEmpty = false }: {
  entries: RowRelationship[];
  heading?: string;
  showEmpty?: boolean;
  itemsById: Map<string, TimelineItem>;
  onSelect: (id: string) => void;
}) {
  if (!entries.length && !showEmpty) return null;
  return (
    <div className="nt-relationship-list">{heading && <h3>{heading}</h3>}{entries.length === 0 ? <p>None</p> : entries.map(({ edge, inverse }) => {
      const id = inverse ? edge.sourceId : edge.targetId;
      const linked = itemsById.get(id);
      const titleValue = linked?.title || (inverse ? edge.sourceTitle || edge.sourceIssueKey : edge.targetTitle || edge.targetIssueKey) || id;
      const lag = edge.leadLagDays ?? 0;
      const controls = edge.relationshipType === 'depends-on'
        ? [(edge.dependencyMode ?? 'finish-to-start').replaceAll('-', ' '), lag ? `${Math.abs(lag)} ${Math.abs(lag) === 1 ? 'day' : 'days'} ${lag < 0 ? 'lead' : 'lag'}` : null, edge.hardness].filter(Boolean).join(' · ')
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
