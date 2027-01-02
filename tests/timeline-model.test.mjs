import assert from 'node:assert/strict';
import test from 'node:test';
import { createRollupAuditRunner, editorAuditWorkspace } from '../src/timeline/rollupAuditCall.ts';

import {
  activeUnscheduledItems,
  calculateCriticalPath,
  contextualDependencies,
  defaultTimelineStateFilters,
  deriveTimelineRange,
  deriveTimelineRowRange,
  derivedMilestoneProgress,
  effectiveDeliverableProgress,
  itemMatchesFilters,
  timelineRowRelationships,
  timelineScopeSelection,
  timelineItemInScope,
  timelineReleaseRows,
  timelineDisplayRows,
  timelineRollupLabels,
  timelineStatusCounts,
  openTimelinePredecessors,
  releaseFilterOptions,
  timelineGeometry,
  milestoneSummaries,
  parseTimelineDocument,
  pullRequestReference,
  deliveryReferences,
} from '../src/timeline/model.ts';

test('the live audit routes through the editor workspace and preserves the cursor', async () => {
  const calls = [];
  const run = createRollupAuditRunner(async (...args) => { calls.push(args); }, 'example.validate');
  const workspace = editorAuditWorkspace('C:\\Workspace\\Example');
  await run(workspace, { cursor: 'next' });
  assert.deepEqual(calls, [['example.validate', { cursor: 'next' }, 'C:\\Workspace\\Example']]);
  assert.equal(editorAuditWorkspace('shared-document-id'), undefined);
  assert.equal(editorAuditWorkspace('/workspace/example'), '/workspace/example');
});

test('milestones stored separately are included and deduplicated by ID', () => {
  const row = (id, extra = {}) => ({ id, primaryType: 'milestone', title: id, ...extra });
  const { snapshot, view, filters } = parseTimelineDocument(JSON.stringify({ version: 2,
    view: { sort: 'date', dependencyLines: false }, snapshot: {
      items: [row('both'), row('archived', { archived: true })],
      milestones: [row('both'), row('separate'), row('archived'), row('index', { milestoneKind: 'index' }), row('boundary', { boundary: true })],
    } }));
  assert.deepEqual(snapshot.milestones.map((item) => item.id), ['both', 'separate']);
  assert.equal(snapshot.items.filter((item) => item.id === 'both').length, 1);
  assert.ok(snapshot.items.some((item) => item.id === 'separate'));
  assert.ok(filters.trackerTypes.includes('feature'));
  assert.equal(view.sort, 'date');
  assert.equal(view.dependencyLines, false);
  const saved = parseTimelineDocument(JSON.stringify({ version: 2, filters: { trackerTypes: ['task'] } }));
  assert.deepEqual(saved.filters.trackerTypes, ['task']);
});

test('a release filter keeps a shared feature without pulling in another release’s work', () => {
  const toItem = ([id, primaryType]) => ({ id, primaryType, title: id });
  const toEdge = ([sourceId, targetId, relationshipType]) => ({ sourceId, targetId, relationshipType, state: 'active' });
  const { snapshot } = parseTimelineDocument(JSON.stringify({ version: 2, snapshot: {
    items: [['a', 'release'], ['b', 'release'], ['feature', 'feature'], ['a-task', 'task'], ['b-task', 'task']].map(toItem),
    relationships: [
      ['feature', 'a', 'in-collection'], ['feature', 'b', 'in-collection'],
      ['a-task', 'a', 'in-collection'], ['b-task', 'b', 'in-collection'],
      ['a-task', 'feature', 'contributes-to'], ['b-task', 'feature', 'contributes-to'],
    ].map(toEdge),
  } }));
  assert.deepEqual([...timelineScopeSelection(snapshot, { releases: ['a'] }).memberIds].sort(), ['a-task', 'feature']);
});

test('timeline release rows exclude cross-release dependencies in both directions', () => {
  const { snapshot, view } = parseTimelineDocument(JSON.stringify({ version: 2, snapshot: {
    items: [['a', 'release'], ['b', 'release'], ['feature', 'feature'], ['a-first', 'task'], ['a-second', 'task'],
      ['b-predecessor', 'task'], ['b-successor', 'task']]
      .map(([id, primaryType]) => ({ id, primaryType, title: id, durationDays: id.startsWith('b-') ? 15 : 2 })),
    relationships: [
      ['feature', 'b', 'in-collection'], ['a-first', 'a', 'in-collection'], ['a-second', 'a', 'in-collection'],
      ['b-predecessor', 'b', 'in-collection'], ['b-successor', 'b', 'in-collection'],
      ['a-first', 'feature', 'contributes-to'], ['b-predecessor', 'feature', 'contributes-to'],
      ['a-first', 'b-predecessor', 'depends-on'], ['b-successor', 'a-first', 'depends-on'],
      ['a-second', 'a-first', 'depends-on'],
    ].map(([sourceId, targetId, relationshipType]) => ({ sourceId, targetId, relationshipType, state: 'active', hardness: 'hard-serial' })),
  } }));
  const scope = timelineScopeSelection(snapshot, { releases: ['a'] });
  assert.deepEqual([...scope.boundaryIds].sort(), ['b-predecessor', 'b-successor']);
  const members = snapshot.items.filter((item) => timelineItemInScope(item, scope));
  const displayed = timelineReleaseRows(members, snapshot.items, snapshot.relationships, true);
  assert.deepEqual(displayed.map((item) => item.id), ['a', 'a-first', 'a-second', 'feature']);
  const rows = timelineDisplayRows(displayed, snapshot, { ...view, summaryRows: true, featureSummaryRows: true });
  assert.deepEqual(rows.map(({ item, depth }) => [item.id, depth]), [['a', 0], ['a-second', 1], ['feature', 1], ['a-first', 2]]);
  const path = calculateCriticalPath(displayed, snapshot.relationships, new Set(['a', 'feature']));
  assert.deepEqual(path.summary.itemIds.sort(), ['a-first', 'a-second']);
  assert.equal(path.summary.durationDays, 4);
  const missing = timelineScopeSelection(snapshot, { releases: ['missing'] });
  assert.ok(snapshot.items.every((item) => !timelineItemInScope(item, missing)));
});

test('hidden-link counts exclude active parent-child links', () => {
  const { snapshot } = parseTimelineDocument(JSON.stringify({ version: 2, snapshot: {
    items: [['parent', 'feature'], ['child', 'task'], ['other', 'task']]
      .map(([id, primaryType]) => ({ id, title: id, primaryType })),
    relationships: [
      { id: 'collection', sourceId: 'child', targetId: 'parent', relationshipType: 'in-collection', state: 'active' },
      { id: 'contribution', sourceId: 'child', targetId: 'parent', relationshipType: 'contributes-to', state: 'active' },
      { id: 'dependency', sourceId: 'other', targetId: 'parent', relationshipType: 'depends-on', state: 'active' },
    ],
  } }));
  const { links } = timelineRowRelationships(snapshot.items, snapshot.relationships, new Set(['parent']));
  assert.deepEqual(links.get('parent').map(({ edge }) => edge.id), ['dependency']);
});

test('release feature counts use native status categories and deduplicate descendant rows', () => {
  const { snapshot, view } = parseTimelineDocument(JSON.stringify({ version: 2, snapshot: {
    items: [
      { id: 'a', primaryType: 'release' }, { id: 'b', primaryType: 'release' }, { id: 'feature', primaryType: 'feature' },
      { id: 'a-open', primaryType: 'task', status: 'ready', statusCategory: 'unstarted' },
      { id: 'a-closed', primaryType: 'task', status: 'verified', statusCategory: 'done' },
      { id: 'b-started', primaryType: 'task', status: 'checking', statusCategory: 'started' },
    ].map((item) => ({ title: item.id, ...item })),
    relationships: [
      ['a-open', 'a', 'in-collection'], ['a-open', 'feature', 'contributes-to'], ['feature', 'a', 'in-collection'],
      ['a-closed', 'a', 'in-collection'], ['a-closed', 'feature', 'contributes-to'], ['feature', 'b', 'in-collection'],
      ['b-started', 'b', 'in-collection'], ['b-started', 'feature', 'contributes-to'],
    ].map(([sourceId, targetId, relationshipType]) => ({ sourceId, targetId, relationshipType, state: 'active' })),
  } }));
  const build = (items) => timelineDisplayRows(items, snapshot, { ...view, summaryRows: true, featureSummaryRows: true });
  const all = build(snapshot.items);
  const visible = build(snapshot.items.filter((item) => item.id !== 'a-closed'));
  const labels = timelineRollupLabels(visible, all);
  const [leftFeature, rightFeature] = visible.filter((row) => row.item.id === 'feature');
  assert.equal(labels.get(leftFeature.key), '2 items · 1 done, 1 open · 1 hidden by filters');
  assert.equal(labels.get(rightFeature.key), '1 item · 1 in progress');
  assert.equal(labels.get('a'), '3 items · 1 done, 2 open · 1 hidden by filters');
});

test('timeline counts keep configured review work separate and honor terminal categories', () => {
  const { snapshot } = parseTimelineDocument(JSON.stringify({ version: 2, snapshot: {
    items: [
      { id: 'building', statusCategory: 'started', status: 'building' },
      { id: 'checking', statusCategory: 'started', status: 'ready-for-check', awaitingReview: true },
      { id: 'unmapped', statusCategory: 'started', status: 'ready-for-check' },
      { id: 'finished', statusCategory: 'done', awaitingReview: true },
      { id: 'stopped', statusCategory: 'cancelled', awaitingReview: true },
    ].map((item) => ({ title: item.id, primaryType: 'task', ...item })),
  } }));
  assert.equal(timelineStatusCounts(snapshot.items), '1 done, 2 in progress, 1 awaiting review, 1 cancelled');
  const rows = [{ item: { id: 'group' }, childCount: 5, lastIndex: 5 },
    ...snapshot.items.map((item, index) => ({ item, childCount: 0, lastIndex: index + 1 }))];
  const visible = [{ ...rows[0], childCount: 4, lastIndex: 4 },
    ...rows.filter(({ item }) => item.id !== 'checking').slice(1).map((row, index) => ({ ...row, lastIndex: index + 1 }))];
  assert.equal(timelineRollupLabels(visible, rows).get('group'),
    '5 items · 1 done, 2 in progress, 1 awaiting review, 1 cancelled · 1 hidden by filters');
});

test('open predecessors for collapsed rows are deduplicated and exclude internal or cleared dependencies', () => {
  const records = ['parent', 'child-a', 'child-b', 'external', 'complete', 'cleared', 'no-blockers'];
  const items = new Map(records.map((id) => [id, { id, title: id, isComplete: id === 'complete' }]));
  const edge = (sourceId, targetId, state = 'active') => ({ sourceId, targetId, relationshipType: 'depends-on', state });
  const relationships = [
    edge('child-a', 'child-b'), edge('child-a', 'external'), edge('child-b', 'external', 'blocked'),
    edge('child-a', 'complete'), edge('child-b', 'cleared', 'cleared'), edge('external', 'child-b'),
  ];
  const descendants = new Map(['child-a', 'child-b'].map((id) => [id, items.get(id)]));
  const blockers = openTimelinePredecessors('parent', relationships, items, descendants);
  assert.deepEqual(blockers.map(({ item, blocks }) => [item.id, ...blocks.map((row) => row.id)]),
    [['external', 'child-a', 'child-b']]);
  assert.deepEqual(openTimelinePredecessors('no-blockers', relationships, items), []);
  assert.deepEqual(openTimelinePredecessors('child-b', relationships, items).map(({ item }) => item.id), ['external']);
});

test('work linked to multiple features in one undated release still belongs to that release', () => {
  const { snapshot } = parseTimelineDocument(JSON.stringify({ version: 2, snapshot: {
    items: [['release', 'release'], ['first', 'feature'], ['second', 'feature'], ['work', 'task']]
      .map(([id, primaryType]) => ({ id, primaryType, title: id })),
    relationships: [['first', 'release', 'in-collection'], ['second', 'release', 'in-collection'],
      ['work', 'first', 'contributes-to'], ['work', 'second', 'contributes-to']]
      .map(([sourceId, targetId, relationshipType]) => ({ sourceId, targetId, relationshipType, state: 'active' })),
  } }));
  assert.deepEqual([...timelineScopeSelection(snapshot, { releases: ['release'] }).memberIds].sort(), ['first', 'second', 'work']);
});

test('release sorting persists and places missing dates after dated releases', () => {
  const { snapshot, view } = parseTimelineDocument(JSON.stringify({
    version: 2,
    view: { releaseSort: 'finish' },
    snapshot: { items: [
      { id: 'alpha', title: 'Alpha', primaryType: 'release' },
      { id: 'bravo', title: 'Bravo', primaryType: 'release', startDate: '2030-02-01', dueDate: '2030-03-01' },
      { id: 'charlie', title: 'Charlie', primaryType: 'release', startDate: '2030-01-01', dueDate: '2030-02-01', forecastDate: '2030-04-01' },
    ] },
  }));
  assert.equal(view.releaseSort, 'finish');
  const sorted = (sort) => releaseFilterOptions(snapshot.items, ['active'], sort).map(({ id }) => id);
  assert.deepEqual(sorted('name'), ['alpha', 'bravo', 'charlie']);
  assert.deepEqual(sorted('start'), ['charlie', 'bravo', 'alpha']);
  assert.deepEqual(sorted(view.releaseSort), ['charlie', 'bravo', 'alpha']);
});

test('release branches use local work dates for their bars and the time axis', () => {
  const record = (id, primaryType, startDate, dueDate) => ({ id, title: id, primaryType, startDate, dueDate });
  const { snapshot, view } = parseTimelineDocument(JSON.stringify({ version: 2, snapshot: {
    items: [
      record('a', 'release', null, '2030-03-10'),
      record('b', 'release', null, '2030-06-30'),
      record('c', 'release', null, null),
      record('shared', 'feature', '2030-02-01', '2030-08-25'),
      record('a-work', 'task', '2030-03-03', '2030-03-08'),
      record('b-work', 'task', '2030-06-14', '2030-06-20'),
      record('undated-work', 'task', null, null),
    ],
    relationships: [
      ['shared', 'a', 'in-collection'], ['shared', 'b', 'in-collection'], ['shared', 'c', 'in-collection'],
      ['a-work', 'a', 'in-collection'], ['b-work', 'b', 'in-collection'], ['undated-work', 'c', 'in-collection'],
      ['a-work', 'shared', 'contributes-to'], ['b-work', 'shared', 'contributes-to'],
      ['undated-work', 'shared', 'contributes-to'],
    ].map(([sourceId, targetId, relationshipType]) => ({ sourceId, targetId, relationshipType, state: 'active' })),
  } }));
  const day = (date) => Date.parse(date) / 86_400_000;
  const draw = (releases, featureSummaryRows = true) => {
    const scope = timelineScopeSelection(snapshot, { releases });
    const members = snapshot.items.filter((item) => timelineItemInScope(item, scope));
    const items = timelineReleaseRows(members, snapshot.items, snapshot.relationships, featureSummaryRows);
    const rows = timelineDisplayRows(items, snapshot, { ...view, summaryRows: true, featureSummaryRows });
    const range = deriveTimelineRowRange(rows);
    const geometry = timelineGeometry(rows, range.start, 5, 8);
    const groups = rows.flatMap((row, index) => {
      if (!['release', 'feature'].includes(row.item.primaryType)) return [];
      const entry = geometry[index];
      return [[row.item.id, entry && [range.start + entry.rollupLeft / 5, range.start + entry.rollupRight / 5 - 1]]];
    });
    return { groups, rows, range };
  };

  const a = draw(['a']);
  assert.deepEqual(a.groups, [['a', [day('2030-03-03'), day('2030-03-10')]], ['shared', [day('2030-03-03'), day('2030-03-08')]]]);
  assert.equal(a.rows.find((row) => row.item.id === 'shared').item.dueDate, '2030-08-25');
  assert.deepEqual(a.range, { start: day('2030-03-03') - 7, end: day('2030-03-10') + 14 });
  const b = draw(['b']);
  assert.deepEqual(b.groups, [['b', [day('2030-06-14'), day('2030-06-30')]], ['shared', [day('2030-06-14'), day('2030-06-20')]]]);
  assert.deepEqual(draw(['a', 'b']).groups, [...a.groups, ...b.groups]);
  assert.deepEqual(draw(['c']).groups, [['c', null], ['shared', null]]);
  assert.deepEqual(draw([]).groups, [...a.groups, ...b.groups, ...draw(['c']).groups]);
  assert.deepEqual(draw(['a'], false).groups.find(([id]) => id === 'a'), a.groups[0]);

  snapshot.items.find((item) => item.id === 'a-work').forecastDate = '2030-03-12';
  assert.deepEqual(draw(['a']).groups, [
    ['a', [day('2030-03-03'), day('2030-03-12')]], ['shared', [day('2030-03-03'), day('2030-03-12')]],
  ]);
});

test('an undated summary gets a span only when it has dated descendants', () => {
  const rangeStart = Date.parse('2030-01-01') / 86_400_000;
  const row = (item, index, childCount = 0) => ({ item, childCount, lastIndex: index + childCount });
  const child = { primaryType: 'task', startDate: '2030-01-04', dueDate: '2030-01-07' };
  const geometry = timelineGeometry([
    row({ primaryType: 'release' }, 0, 1), row(child, 1),
    row({ primaryType: 'release' }, 2, 1), row({ primaryType: 'task' }, 3),
  ], rangeStart, 10, 8);
  assert.deepEqual([geometry[0].rollupLeft, geometry[0].rollupRight], [30, 70]);
  assert.equal(geometry[2], null);
  for (const primaryType of ['feature', 'milestone', 'launch']) {
    const [summary] = timelineGeometry([row({ primaryType }, 0, 1), row(child, 1)], rangeStart, 10, 8);
    assert.deepEqual([summary.rollupLeft, summary.rollupRight], [30, 70]);
  }
});

test('blocked-only filters execution independently of schedule health', () => {
  const document = parseTimelineDocument(JSON.stringify({
    version: 2,
    snapshot: {
      items: [
        { id: 'blocked-on-track', title: 'Blocked on track', primaryType: 'task', scheduleHealth: 'on-track', executionConstraint: 'blocked' },
        { id: 'blocked-late', title: 'Blocked late', primaryType: 'task', scheduleHealth: 'late', executionConstraint: 'blocked' },
        { id: 'waiting', title: 'Waiting', primaryType: 'task', scheduleHealth: 'late', executionConstraint: 'waiting' },
        { id: 'clear', title: 'Clear', primaryType: 'task', scheduleHealth: 'at-risk', executionConstraint: 'clear' },
      ],
    },
  }));
  const visible = (filters) => document.snapshot.items.filter((item) => itemMatchesFilters(item, filters)).map(({ id }) => id);

  assert.equal(document.filters.blockedOnly, false);
  assert.equal(visible(document.filters).length, 4);
  document.filters.blockedOnly = true;
  const saved = parseTimelineDocument(JSON.stringify(document));
  assert.deepEqual(visible(saved.filters), ['blocked-on-track', 'blocked-late']);
  assert.deepEqual(visible({ ...saved.filters, scheduleHealth: ['late'] }), ['blocked-late']);
  assert.equal(defaultTimelineStateFilters().blockedOnly, false);
});

test('completion and schedule filters compose and pull request references stay safe', () => {
  const document = parseTimelineDocument(JSON.stringify({
    version: 2,
    title: 'Filter fixture',
    filters: {
      completionStates: ['active'],
      scheduleHealth: ['on-track', 'at-risk'],
    },
    snapshot: {
      items: [
        { id: 'active-track', primaryType: 'task', title: 'Active on track', status: 'in-progress', scheduleHealth: 'on-track' },
        { id: 'active-late', primaryType: 'task', title: 'Active late', status: 'in-progress', scheduleHealth: 'late' },
        { id: 'done-track', primaryType: 'task', title: 'Done on track', status: 'done', scheduleHealth: 'on-track' },
        { id: 'pr-item', primaryType: 'task', title: 'PR-backed work', status: 'in-review', scheduleHealth: 'at-risk', pullRequestUrl: 'https://github.com/example/repo/pull/42' },
      ],
    },
  }));

  assert.deepEqual(
    document.snapshot.items.filter((item) => itemMatchesFilters(item, document.filters)).map((item) => item.id),
    ['active-track', 'pr-item'],
  );
  assert.deepEqual(pullRequestReference(document.snapshot.items[3]), {
    number: 42,
    url: 'https://github.com/example/repo/pull/42',
  });
  assert.deepEqual(deliveryReferences({
    ...document.snapshot.items[3],
    deliveryAttribution: {
      authority: 'cross-repo-body',
      state: 'attributed',
      references: [
        { repository: 'example/library', number: 6, url: 'https://github.com/example/library/pull/6' },
        { repository: 'example/library', number: 8, url: 'https://github.com/example/library/pull/8' },
      ],
      validation: [],
      evidenceSource: 'collaborative-content',
      receiptId: 'a'.repeat(64),
    },
  }), [
    { repository: 'example/library', number: 6, url: 'https://github.com/example/library/pull/6' },
    { repository: 'example/library', number: 8, url: 'https://github.com/example/library/pull/8' },
  ]);
  assert.deepEqual(pullRequestReference({ ...document.snapshot.items[3], pullRequestNumber: 7, pullRequestUrl: 'javascript:alert(1)' }), {
    number: 7,
    url: null,
  });
  const legacy = parseTimelineDocument(JSON.stringify({ version: 2, snapshot: { items: [] } }));
  assert.deepEqual(legacy.filters.completionStates, ['active']);
  assert.deepEqual(legacy.filters.scheduleHealth, ['on-track', 'at-risk', 'late']);
});

test('tracker types default to core rows and hidden links retain their direction and open blockers', () => {
  const document = parseTimelineDocument(JSON.stringify({ version: 2, snapshot: {
    items: [
      ['work', 'task', 'open'], ['done', 'bug', 'done'], ['plan', 'plan', 'open'],
      ['founder', 'founder-item', 'waiting-founder'], ['approved', 'founder-item', 'approved'],
      ['decided', 'founder-item', 'decided'], ['gap', 'surface-gap', 'open'], ['cancelled', 'task', 'cancelled'],
    ].map(([id, primaryType, status]) => ({ id, primaryType, status, title: id, ...(['approved', 'decided'].includes(id) ? { isComplete: false } : {}) })),
    relationships: [
      ['done', 'related', 'work'], ['work', 'depends-on', 'founder'], ['work', 'depends-on', 'approved'],
      ['work', 'depends-on', 'gap'], ['work', 'related', 'plan'], ['work', 'depends-on', 'decided'],
    ].map(([sourceId, relationshipType, targetId], index) => ({ id: String(index), sourceId, relationshipType, targetId, state: 'active' })),
  } }));
  const { items, relationships } = document.snapshot;
  const visible = (filters) => items.filter((item) => itemMatchesFilters(item, filters)).map((item) => item.id);
  assert.deepEqual(visible(document.filters), ['work']);
  assert.deepEqual(visible({ ...document.filters, trackerTypes: ['task', 'plan', 'founder-item', 'surface-gap'], completionStates: ['active', 'complete'] }), ['work', 'plan', 'cancelled']);
  assert.deepEqual(visible({ ...document.filters, ...defaultTimelineStateFilters() }), ['work']);
  const { links, markers } = timelineRowRelationships(items, relationships, new Set(['work']));
  assert.equal(links.get('work').length, 6);
  assert.equal(links.get('work')[0].inverse, true);
  assert.deepEqual(markers.get('work').map((item) => item.id), ['founder', 'gap']);
});

test('saved title widths round-trip and stay within the resize bounds', () => {
  const parseWidth = (labelWidth) => parseTimelineDocument(JSON.stringify({
    version: 2, view: { labelWidth }, snapshot: { items: [] },
  })).view.labelWidth;
  assert.equal(parseWidth(468), 468);
  assert.equal(parseWidth(30), 220);
  assert.equal(parseWidth(5000), 1000);
  assert.equal(parseWidth('468'), undefined);
  assert.equal(parseWidth(), undefined);
});

test('inherited targets extend the drawn range while preserving the stored dates', () => {
  const inheritedTarget = { date: '2099-03-15', releaseId: 'release', releaseTitle: 'Example release' };
  const document = parseTimelineDocument(JSON.stringify({ version: 2, snapshot: { items: [
    { id: 'inherited', primaryType: 'task', title: 'Inherited date', inheritedTarget },
    { id: 'explicit', primaryType: 'task', title: 'Own date', inheritedTarget, startDate: '2099-03-14' },
    { id: 'closed', primaryType: 'task', title: 'Closed', statusCategory: 'done', inheritedTarget },
    { id: 'canceled', primaryType: 'milestone', title: 'Canceled', status: 'canceled' },
  ] } }));
  const [inherited, explicit, closed] = document.snapshot.items;
  assert.deepEqual(inherited.inheritedTarget, inheritedTarget);
  assert.equal(inherited.dueDate, null);
  assert.equal(explicit.inheritedTarget, undefined);
  assert.equal(closed.inheritedTarget, undefined);
  assert.equal(deriveTimelineRange([inherited]).end, Date.parse('2099-03-29') / 86_400_000);
  assert.notEqual(milestoneSummaries(document.snapshot)[0].scheduleHealth, 'achieved');
});

test('launch filter keeps explicit members and marks one-hop context as boundary', () => {
  const document = parseTimelineDocument(JSON.stringify({
    version: 2,
    filters: { launch: 'RELEASE-A' },
    snapshot: {
      items: [
        { id: 'launch', issueKey: 'LAUNCH-1', launchKey: 'RELEASE-A', primaryType: 'launch', title: 'Launch' },
        { id: 'member', primaryType: 'task', title: 'Member' },
        { id: 'boundary', primaryType: 'milestone', title: 'Prior' },
        { id: 'unrelated', primaryType: 'task', title: 'Other' },
      ],
      relationships: [
        { id: 'membership', sourceId: 'member', targetId: 'launch', relationshipType: 'part-of-launch', state: 'active', scopeRole: 'core' },
        { id: 'dependency', sourceId: 'member', targetId: 'boundary', relationshipType: 'depends-on', state: 'active' },
      ],
    },
  }));
  const selection = timelineScopeSelection(document.snapshot, document.filters);
  assert.deepEqual([...selection.itemIds].sort(), ['boundary', 'launch', 'member']);
  assert.deepEqual([...selection.memberIds], ['member']);
  assert.deepEqual([...selection.boundaryIds], ['boundary']);
});

test('a rooted launch uses the stored member list even without membership edges', () => {
  const document = parseTimelineDocument(JSON.stringify({ version: 2, filters: { launch: 'LAUNCH-1' }, snapshot: {
    source: { rootLaunch: 'LAUNCH-1' }, items: [
      { id: 'launch', issueKey: 'LAUNCH-1', title: 'Launch', primaryType: 'launch' },
      { id: 'member', title: 'Member', primaryType: 'task', launchMember: true },
      { id: 'outside', title: 'Outside', primaryType: 'task', boundary: true },
    ],
  } }));
  assert.deepEqual([...timelineScopeSelection(document.snapshot, document.filters).memberIds], ['member']);
});

test('release filter follows native collection membership through nested milestones', () => {
  const item = (id, primaryType, extra = {}) => ({ id, title: id, primaryType, ...extra });
  const edge = (sourceId, targetId, relationshipType, extra = {}) => ({ sourceId, targetId, relationshipType, state: 'active', ...extra });
  const document = parseTimelineDocument(JSON.stringify({
    version: 2,
    filters: { release: 'REL-12', launch: 'OLD' },
    snapshot: {
      items: [
        item('release', 'release', { issueKey: 'REL-12' }),
        item('other-release', 'release'),
        item('old', 'launch', { launchKey: 'OLD' }),
        item('milestone', 'milestone'),
        item('task', 'task'),
        item('bug', 'bug'),
        item('dependency', 'task'),
        item('distant', 'task'),
        item('retired', 'task'),
      ],
      relationships: [
        edge('milestone', 'release', 'in-collection'),
        edge('task', 'milestone', 'contributes-to', { primaryContribution: true }),
        edge('release', 'bug', 'has-item'),
        edge('bug', 'other-release', 'in-collection'),
        edge('release', 'milestone', 'in-collection'),
        edge('task', 'dependency', 'depends-on'),
        edge('dependency', 'distant', 'depends-on'),
        edge('retired', 'release', 'in-collection', { state: 'retired' }),
      ],
    },
  }));
  const scope = timelineScopeSelection(document.snapshot, document.filters);
  assert.deepEqual(scope.roots.map((item) => item.id), ['release']);
  assert.deepEqual([...scope.memberIds].sort(), ['bug', 'milestone', 'task']);
  assert.deepEqual([...scope.boundaryIds], ['dependency']);
  assert.deepEqual(contextualDependencies(document.snapshot, scope).get('dependency'), ['Predecessor to task · finish-to-start']);
  assert.deepEqual([...scope.itemIds].sort(), ['bug', 'dependency', 'milestone', 'release', 'task']);
  assert.deepEqual(timelineScopeSelection(document.snapshot, { launch: 'REL-12' }).roots.map((item) => item.id), ['release']);
  assert.equal(timelineScopeSelection(document.snapshot, { release: 'missing' }).itemIds.size, 9);

  document.snapshot.relationships.push({
    sourceId: 'dependency', targetId: 'other-release', relationshipType: 'in-collection', state: 'active',
  });
  const multi = timelineScopeSelection(document.snapshot, { releases: ['REL-12', 'release', 'other-release'] });
  assert.deepEqual(multi.roots.map((item) => item.id), ['other-release', 'release']);
  assert.deepEqual([...multi.memberIds].sort(), ['bug', 'dependency', 'milestone', 'task']);
  assert.deepEqual([...multi.boundaryIds], ['distant']);
  assert.equal(contextualDependencies(document.snapshot, multi).has('dependency'), false);
  assert.equal(timelineScopeSelection(document.snapshot, { releases: [] }).itemIds.size, 9);
});

test('the Release checklist and its selection follow the Completion filter', () => {
  const snapshot = parseTimelineDocument(JSON.stringify({
    version: 2,
    snapshot: { items: [
      { id: 'done', primaryType: 'release', title: 'Beta', workflow: 'released' },
      { id: 'open', primaryType: 'release', title: 'Alpha', workflow: 'in-progress' },
      { id: 'task', primaryType: 'task', title: 'Work', workflow: 'to-do' },
    ] },
  })).snapshot;
  const selected = { releases: ['done', 'open'] };
  assert.deepEqual(releaseFilterOptions(snapshot.items, ['active', 'complete']).map((item) => item.id), ['open', 'done']);
  assert.deepEqual(releaseFilterOptions(snapshot.items, ['active']).map((item) => item.id), ['open']);
  assert.deepEqual(timelineScopeSelection(snapshot, { ...selected, completionStates: ['active'] }).roots.map((item) => item.id), ['open']);
  assert.deepEqual(timelineScopeSelection(snapshot, { ...selected, completionStates: ['complete'] }).roots.map((item) => item.id), ['done']);
  assert.equal(timelineScopeSelection(snapshot, { releases: ['done'], completionStates: ['active'] }).itemIds.size, 3);
});

test('release scope includes tasks and bugs that contribute to a member feature', () => {
  const snapshot = parseTimelineDocument(JSON.stringify({
    version: 2,
    snapshot: {
      items: [
        { id: 'release', primaryType: 'release', title: 'Release' },
        { id: 'feature', primaryType: 'feature', title: 'Feature' },
        { id: 'bug', primaryType: 'bug', title: 'Bug' },
        { id: 'task', primaryType: 'task', title: 'Task' },
      ],
      relationships: [
        { sourceId: 'feature', targetId: 'release', relationshipType: 'in-collection', state: 'active' },
        { sourceId: 'bug', targetId: 'feature', relationshipType: 'contributes-to', state: 'active' },
        { sourceId: 'task', targetId: 'feature', relationshipType: 'contributes-to', state: 'retired' },
      ],
    },
  })).snapshot;
  assert.deepEqual([...timelineScopeSelection(snapshot, { releases: ['release'] }).memberIds].sort(), ['bug', 'feature']);
});

test('release context describes predecessors and successors with timing and lag', () => {
  const items = ['member', 'outside'].map((id) => ({ id, title: id, issueKey: id.toUpperCase() }));
  const relationships = [
    { sourceId: 'member', targetId: 'outside', relationshipType: 'depends-on', state: 'active', dependencyMode: 'finish-to-finish', leadLagDays: 2 },
    { sourceId: 'outside', targetId: 'member', relationshipType: 'depends-on', state: 'active', dependencyMode: 'start-to-finish', leadLagDays: -1 },
  ];
  const scope = { itemIds: new Set(['member', 'outside']), boundaryIds: new Set(['outside']) };
  assert.deepEqual(contextualDependencies({ items, relationships }, scope).get('outside'), [
    'Predecessor to MEMBER · finish-to-finish · +2d',
    'Successor to MEMBER · start-to-finish · -1d',
  ]);
});

test('critical path recomputes on the selected work and excludes external, soft and non-driving links', () => {
  const items = [
    { id: 'a', durationDays: 3 }, { id: 'b', durationDays: 5 }, { id: 'c', durationDays: 4 },
    { id: 'context', durationDays: 30, boundary: true }, { id: 'outside', durationDays: 20 },
  ];
  const edge = (id, sourceId, targetId, dependencyMode, leadLagDays = 0, hardness = 'hard-serial') => ({
    id, sourceId, targetId, dependencyMode, leadLagDays, hardness, relationshipType: 'depends-on', state: 'active',
  });
  const edges = [
    edge('start', 'b', 'a', 'start-to-start', 2),
    edge('finish', 'c', 'b', 'finish-to-finish', 1),
    edge('non-driving', 'c', 'a', 'start-to-finish', 1),
    edge('context', 'a', 'context', 'finish-to-start'),
    edge('outside', 'a', 'outside', 'finish-to-start'),
    edge('soft', 'c', 'a', 'finish-to-start', 50, 'soft-coordination'),
  ];
  const result = calculateCriticalPath(items.filter((item) => item.id !== 'outside'), edges, new Set());
  assert.deepEqual(result.summary, { durationDays: 8, itemIds: ['a', 'b', 'c'], cycleItemIds: [] });
  assert.deepEqual([...result.edgeIds].sort(), ['finish', 'start']);
  assert.equal(result.slackById.has('context'), false);
  const cycle = calculateCriticalPath(items, [...edges, edge('cycle', 'a', 'c', 'finish-to-start')], new Set());
  assert.deepEqual(cycle.summary.cycleItemIds, ['a', 'b', 'c']);
  assert.equal(cycle.summary.itemIds.length, 0);
});

test('a release and its summary bars cannot displace the individual critical tasks', () => {
  const items = [
    { id: 'release', primaryType: 'release', durationDays: 45 },
    { id: 'summary', primaryType: 'task', durationDays: 30 },
    { id: 'build', primaryType: 'task', durationDays: 3 },
    { id: 'verify', primaryType: 'task', durationDays: 2 },
  ];
  const dependency = (id, sourceId, targetId, dependencyMode) => ({
    id, sourceId, targetId, dependencyMode, leadLagDays: 0, hardness: 'hard-serial', relationshipType: 'depends-on', state: 'active',
  });
  const result = calculateCriticalPath(items, [
    dependency('release-finish', 'release', 'verify', 'finish-to-finish'),
    dependency('summary-finish', 'summary', 'verify', 'finish-to-finish'),
    dependency('work-sequence', 'verify', 'build', 'finish-to-start'),
  ], new Set(['summary']));
  assert.deepEqual(result.summary, { durationDays: 5, itemIds: ['build', 'verify'], cycleItemIds: [] });
  assert.deepEqual([...result.edgeIds], ['work-sequence']);
});

test('milestone progress is derived from primary deliverables and ignores the stored milestone value', () => {
  const deliverables = [
    { id: 'd1', primaryType: 'task', typeTags: ['task'], title: 'One', workflow: 'in-review', progress: 80 },
    { id: 'd2', primaryType: 'task', typeTags: ['task'], title: 'Two', workflow: 'in-review', progress: 90 },
    { id: 'd3', primaryType: 'task', typeTags: ['task'], title: 'Three', workflow: 'in-review', progress: 98 },
    { id: 'd4', primaryType: 'task', typeTags: ['task'], title: 'Four', workflow: 'in-progress', progress: 85 },
  ];
  const document = parseTimelineDocument(JSON.stringify({
    version: 2,
    title: 'Derived progress fixture',
    snapshot: {
      items: [
        { id: 'milestone', primaryType: 'milestone', title: 'MR-R', workflow: 'in-progress', progress: 30 },
        ...deliverables,
      ],
      relationships: deliverables.map((item, index) => ({
        id: `link-${index}`,
        sourceId: item.id,
        targetId: 'milestone',
        relationshipType: 'contributes-to',
        state: 'active',
        primaryContribution: true,
      })),
    },
  }));

  const summary = milestoneSummaries(document.snapshot)[0];
  assert.equal(summary.progress, 88);
  assert.equal(summary.complete, 0);
  assert.equal(summary.deliverables.length, 4);
  assert.equal(document.snapshot.milestones[0].progress, 88);
  assert.equal(effectiveDeliverableProgress({ ...deliverables[0], workflow: 'done', progress: null }), 100);
  assert.equal(effectiveDeliverableProgress({ ...deliverables[0], progress: null }), 0);
  assert.equal(derivedMilestoneProgress([]), 0);
});

test('milestones with releases count explicit work and work inherited from one release', () => {
  const record = (id, primaryType, workflow = 'open', extra = {}) => ({ id, title: id, primaryType, workflow, ...extra });
  const link = (sourceId, targetId, relationshipType = 'in-collection') => ({ sourceId, targetId, relationshipType, state: 'active' });
  const { snapshot } = parseTimelineDocument(JSON.stringify({
    version: 2,
    snapshot: {
      items: [
        record('milestone', 'milestone'), record('early', 'release'),
        record('late', 'release', 'open', { boundary: true }),
        record('feature', 'feature'), record('late-feature', 'feature'),
        record('explicit', 'task', 'done'), record('inherited', 'bug', 'done'),
        record('elsewhere', 'task'), record('ambiguous', 'task'), record('milestone-only', 'task'),
      ],
      relationships: [
        link('early', 'milestone'), link('feature', 'early'), link('late-feature', 'late'),
        link('explicit', 'early'), link('elsewhere', 'late'), link('milestone-only', 'milestone'),
        ...['explicit', 'inherited', 'elsewhere', 'ambiguous'].map((id) => link(id, 'feature', 'contributes-to')),
        link('ambiguous', 'late-feature', 'contributes-to'),
      ],
    },
  }));
  const summary = milestoneSummaries(snapshot)[0];
  assert.deepEqual(summary.deliverables.map(({ id }) => id).sort(), ['explicit', 'inherited']);
  assert.equal(summary.progress, 100);
  assert.equal(snapshot.milestones[0].progress, 100);
});

test('completed milestones show 100% and active milestones count native collection members', () => {
  const record = (id, primaryType, workflow, extra = {}) => ({ id, title: id, primaryType, workflow, ...extra });
  const link = (sourceId, targetId, relationshipType, state = 'active') => ({ sourceId, targetId, relationshipType, state });
  const document = parseTimelineDocument(JSON.stringify({
    version: 2,
    snapshot: {
      items: [
        record('finished', 'milestone', 'done'),
        record('active', 'milestone', 'active'),
        record('cancelled', 'milestone', 'cancelled'),
        record('done-work', 'bug', 'done'),
        record('open-work', 'task', 'active', { progress: 20 }),
        record('boundary', 'task', 'done', { boundary: true }),
        record('retired-link', 'task', 'done'),
      ],
      relationships: [
        link('done-work', 'active', 'in-collection'),
        link('active', 'done-work', 'has-item'),
        link('open-work', 'active', 'in-collection'),
        link('boundary', 'active', 'in-collection'),
        link('retired-link', 'active', 'in-collection', 'retired'),
      ],
    },
  }));
  const summaries = new Map(milestoneSummaries(document.snapshot).map((summary) => [summary.milestone.id, summary]));
  assert.equal(summaries.get('finished').progress, 100);
  assert.equal(summaries.get('finished').deliverables.length, 0);
  assert.equal(summaries.get('cancelled').progress, 0);
  assert.equal(summaries.get('active').progress, 60);
  assert.equal(summaries.get('active').complete, 1);
  assert.equal(summaries.get('active').deliverables.length, 2);
  assert.equal(document.snapshot.milestones.find((item) => item.id === 'active').progress, 60);
});

test('native projection relationships survive parsing and hydrate milestone dimensions', () => {
  const document = parseTimelineDocument(JSON.stringify({
    version: 2,
    title: 'Native relationship fixture',
    snapshot: {
      items: [
        {
          id: 'milestone-one',
          issueKey: 'NIM-10',
          primaryType: 'milestone',
          title: 'Alpha milestone',
          status: 'in-progress',
          forecastDate: '2026-08-01',
        },
        {
          id: 'task-active',
          issueKey: 'NIM-11',
          primaryType: 'task',
          title: 'Active executable work',
          status: 'in-review',
        },
        {
          id: 'task-done',
          issueKey: 'NIM-12',
          primaryType: 'task',
          title: 'Completed evidence',
          status: 'done',
        },
        {
          id: 'plan-reference',
          issueKey: 'NIM-13',
          primaryType: 'plan',
          title: 'Reference plan',
          status: 'in-review',
        },
      ],
      relationships: [
        {
          id: 'link-primary',
          sourceId: 'task-active',
          targetId: 'milestone-one',
          kind: 'contributes-to',
          status: 'active',
          directedness: 'directed',
          contributionRole: 'primary',
          entryEvidence: [{ itemId: 'task-done' }],
          legacy: false,
        },
        {
          id: 'link-secondary',
          sourceId: 'plan-reference',
          targetId: 'milestone-one',
          kind: 'contributes-to',
          status: 'active',
          contributionRole: 'secondary',
          legacy: false,
        },
        {
          id: 'link-evidence',
          sourceId: 'task-done',
          targetId: 'task-active',
          kind: 'evidences',
          status: 'active',
          legacy: false,
        },
      ],
    },
  }));

  assert.equal(document.snapshot.relationships.length, 3);
  const primaryEdge = document.snapshot.relationships[0];
  assert.equal(primaryEdge.relationshipType, 'contributes-to');
  assert.equal(primaryEdge.state, 'active');
  assert.equal(primaryEdge.primaryContribution, true);
  assert.deepEqual(primaryEdge.entryEvidenceIds, ['task-done']);

  const activeTask = document.snapshot.items.find((item) => item.id === 'task-active');
  assert.equal(activeTask.primaryMilestoneId, 'milestone-one');
  assert.equal(activeTask.launchScoped, true);
  assert.equal(document.snapshot.items.filter((item) => item.launchScoped).length, 4);

  assert.deepEqual(
    activeUnscheduledItems(document.snapshot.items).map((item) => item.id),
    ['task-active'],
  );
  const milestone = milestoneSummaries(document.snapshot, new Date('2026-07-15T00:00:00Z'))[0];
  assert.deepEqual(milestone.deliverables.map((item) => item.id), ['task-active']);
});
