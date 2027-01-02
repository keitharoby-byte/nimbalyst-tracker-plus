import assert from 'node:assert/strict';
import test from 'node:test';

import { arrowHead, containedRows, containmentParentIds, dependencyRoute, featureContributionParentIds, featureContributorCounts, graphRoute, releaseTimelineTree, roundedPath, timelineConnectorIndices, timelineSummaryRows, visibleContainedRows } from '../src/timeline/layout.ts';

const item = (id, primaryType = 'task') => ({ id, primaryType, title: id });
const edge = (sourceId, relationshipType, targetId, extra = {}) => ({
  id: `${sourceId}-${relationshipType}-${targetId}`, sourceId, targetId, relationshipType, state: 'active', primaryContribution: false, ...extra,
});
const primary = (sourceId, targetId, extra) => edge(sourceId, 'contributes-to', targetId, { primaryContribution: true, ...extra });

function assertOrthogonal(points) {
  for (let index = 1; index < points.length; index += 1) {
    const [a, b] = [points[index - 1], points[index]];
    assert.ok((a.x === b.x) !== (a.y === b.y), `segment ${index} is not horizontal or vertical: ${JSON.stringify(points)}`);
  }
}

test('each release gets its share of a repeated feature and hiding features preserves placement', () => {
  const items = [item('a', 'release'), item('b', 'release'), item('shared', 'feature'), item('single', 'feature'),
    item('a-work'), item('b-work', 'bug'), item('inherited'), item('ambiguous'), item('unplaced'), item('fallback')];
  const edges = [
    edge('shared', 'in-collection', 'a'), edge('shared', 'in-collection', 'b'), edge('single', 'in-collection', 'b'),
    edge('a-work', 'in-collection', 'a'), edge('a-work', 'contributes-to', 'shared'),
    edge('b', 'has-item', 'b-work'), edge('b-work', 'contributes-to', 'shared'),
    edge('inherited', 'contributes-to', 'single'),
    edge('ambiguous', 'in-collection', 'a'), edge('ambiguous', 'in-collection', 'b'), edge('ambiguous', 'contributes-to', 'shared'),
    edge('fallback', 'in-collection', 'a'), edge('fallback', 'contributes-to', 'shared'), edge('fallback', 'contributes-to', 'single'),
  ];
  const build = (visible) => {
    const { items: projected, parents, aliases } = releaseTimelineTree(visible, items, edges, true, true);
    return containedRows(projected, parents).map((row) => {
      const parent = parents.get(row.item.id);
      return { id: aliases.get(row.item.id)?.id ?? row.item.id, depth: row.depth,
        parent: aliases.get(parent)?.id ?? parent, release: aliases.has(row.item.id) ? parent : undefined };
    });
  };
  const shown = build(items);
  assert.deepEqual(shown.filter((row) => row.id === 'shared').map((row) => row.release), ['a', 'b']);
  for (const id of ['a-work', 'b-work', 'inherited']) assert.equal(shown.find((row) => row.id === id).depth, 2);
  assert.equal(shown.find((row) => row.id === 'ambiguous').depth, 0);
  assert.equal(shown.find((row) => row.id === 'unplaced').depth, 0);
  assert.equal(shown.find((row) => row.id === 'fallback').parent, 'a');
  assert.equal(shown.filter((row) => row.id === 'a-work').length, 1);
  const hidden = build(items.filter((row) => row.primaryType !== 'feature'));
  assert.deepEqual(hidden.filter((row) => ['a-work', 'b-work', 'inherited'].includes(row.id))
    .map(({ id, parent, depth }) => [id, parent, depth]), [['a-work', 'a', 1], ['b-work', 'b', 1], ['inherited', 'b', 1]]);
});

test('top-level natural and date sorting keep containers before loose rows', () => {
  const items = [{ ...item('Version 0.10'), dueDate: '2030-04-01' },
    { ...item('Version 0.9'), dueDate: '2030-04-03' }, item('child'),
    item('Unscheduled'), { ...item('Early loose work'), dueDate: '2030-01-01' }];
  const parents = new Map([['child', 'Version 0.9']]);
  assert.deepEqual(containedRows(items, parents, 'date').map(({ item }) => item.id),
    ['Version 0.9', 'child', 'Early loose work', 'Version 0.10', 'Unscheduled']);
  assert.deepEqual(containedRows(items.slice(0, 2), new Map(), 'name').map(({ item }) => item.id), ['Version 0.9', 'Version 0.10']);
});

test('release-specific sorting moves roll-ups with their children', () => {
  const items = [
    { ...item('Alpha', 'release'), startDate: '2030-02-01', dueDate: '2030-04-01' }, item('alpha-work'),
    item('loose'), { ...item('Bravo', 'release'), startDate: '2030-01-01', dueDate: '2030-03-01' }, item('bravo-work'),
  ];
  const parents = new Map([['alpha-work', 'Alpha'], ['bravo-work', 'Bravo']]);
  const sorted = (releaseSort) => containedRows(items, parents, undefined, releaseSort).map(({ item }) => item.id);
  assert.deepEqual(sorted('name'), ['Alpha', 'alpha-work', 'Bravo', 'bravo-work', 'loose']);
  assert.deepEqual(sorted('start'), ['Bravo', 'bravo-work', 'Alpha', 'alpha-work', 'loose']);
  assert.deepEqual(sorted('finish'), ['Alpha', 'alpha-work', 'Bravo', 'bravo-work', 'loose']);
});

test('release layout preserves milestones and native feature collections', () => {
  const all = [item('release', 'release'), item('milestone', 'milestone'), item('feature', 'feature'),
    item('milestone-work'), item('feature-work'), item('inverse-work', 'bug')];
  const edges = [edge('milestone', 'in-collection', 'release'), edge('feature', 'in-collection', 'milestone'),
    edge('milestone-work', 'in-collection', 'milestone'), edge('feature-work', 'in-collection', 'feature'),
    edge('feature', 'has-item', 'inverse-work')];
  const rows = (visible, featureSummaries) => {
    const tree = releaseTimelineTree(visible, all, edges, true, featureSummaries);
    return containedRows(tree.items, tree.parents).map((row) => [tree.aliases.get(row.item.id)?.id ?? row.item.id, row.depth]);
  };
  const expected = [['release', 0], ['milestone', 1], ['feature', 2], ['feature-work', 3], ['inverse-work', 3], ['milestone-work', 2]];
  assert.deepEqual(rows(all, true), expected);
  assert.deepEqual(rows(all, false), expected);
  assert.deepEqual(rows(all.slice(1), true), expected.slice(1).map(([id, depth]) => [id, depth - 1]));
});

test('release placement does not introduce a cycle from conflicting containment', () => {
  const items = [item('release', 'release'), item('task')];
  const edges = [edge('release', 'in-collection', 'task'), edge('task', 'in-collection', 'release')];
  const tree = releaseTimelineTree(items, items, edges, true, true);
  assert.equal(containedRows(tree.items, tree.parents).length, 2);
});

test('a feature branch retains nested milestones and leaves boundary work outside the release', () => {
  const items = [item('a', 'release'), item('b', 'release'), item('feature', 'feature'),
    item('milestone', 'milestone'), item('work'), { ...item('boundary'), boundary: true }];
  const edges = [edge('feature', 'in-collection', 'a'), edge('milestone', 'in-collection', 'feature'),
    edge('work', 'in-collection', 'milestone'), edge('boundary', 'in-collection', 'b'),
    edge('boundary', 'contributes-to', 'feature')];
  const tree = releaseTimelineTree(items.filter(({ id }) => id !== 'b'), items, edges, true, true);
  const rows = containedRows(tree.items, tree.parents);
  const displayed = rows.map(({ item, depth }) => [tree.aliases.get(item.id)?.id ?? item.id, depth]);
  assert.deepEqual(displayed, [['a', 0], ['feature', 1], ['milestone', 2], ['work', 3], ['boundary', 0]]);
  const featureOnly = releaseTimelineTree(items.filter(({ id }) => id !== 'b'), items, edges, false, true);
  assert.equal(featureOnly.parents.has('boundary'), false);
});

test('explicit containment nests work in milestones, releases, and launches', () => {
  const items = [item('loose'), item('task'), item('member'), item('owned'), item('release', 'release'), item('milestone', 'milestone'), item('launch', 'launch')];
  const parents = containmentParentIds(items, [
    primary('task', 'milestone'),
    edge('task', 'part-of-launch', 'launch'),
    edge('milestone', 'in-collection', 'release'),
    edge('release', 'has-item', 'owned'),
    edge('release', 'part-of-launch', 'launch'),
    edge('member', 'part-of-launch', 'launch'),
    edge('loose', 'depends-on', 'task'),
    edge('loose', 'related', 'release'),
  ]);
  assert.deepEqual(Object.fromEntries(parents), {
    task: 'milestone', milestone: 'release', owned: 'release', release: 'launch', member: 'launch',
  });
  const rows = containedRows(items, parents);
  assert.deepEqual(rows.map((row) => [row.item.id, row.depth]), [
    ['launch', 0], ['member', 1], ['release', 1], ['owned', 2], ['milestone', 2], ['task', 3], ['loose', 0],
  ]);
  assert.equal(rows[0].lastIndex, 5);
  assert.equal(rows[0].nestedLevels, 3);
  assert.equal(rows[0].childCount, 2);
  assert.deepEqual(rows[5].rails, [false, false, false]);
  assert.deepEqual(rows[1].rails, [true]);
});

test('ambiguous, inactive, secondary, and cyclic containment never misplaces or drops a row', () => {
  const items = [item('two'), item('retired'), item('secondary'), item('m1', 'milestone'), item('m2', 'milestone')];
  const parents = containmentParentIds(items, [
    primary('two', 'm1'), primary('two', 'm2'),
    primary('retired', 'm1', { state: 'retired' }),
    edge('secondary', 'contributes-to', 'm1'),
    primary('m1', 'm2'), primary('m2', 'm1'),
  ]);
  assert.equal(parents.has('two'), false);
  assert.equal(parents.has('retired'), false);
  assert.equal(parents.has('secondary'), false);
  assert.equal(parents.size, 1);
  assert.deepEqual(containedRows(items, parents).map((row) => row.item.id).sort(), items.map((entry) => entry.id).sort());
});

test('children of a filtered container move to the nearest visible ancestor', () => {
  const parents = new Map([['task', 'milestone'], ['milestone', 'release']]);
  const rows = containedRows([item('task'), item('release', 'release')], parents);
  assert.deepEqual(rows.map((row) => [row.item.id, row.depth]), [['release', 0], ['task', 1]]);
});

test('feature contribution summaries nest tasks and bugs independently of release summaries', () => {
  const items = [item('release', 'release'), item('feature', 'feature'), item('other', 'feature'),
    item('task'), item('bug', 'bug'), item('ambiguous'), item('plan', 'plan')];
  const relationships = [
    edge('feature', 'in-collection', 'release'),
    edge('task', 'in-collection', 'release'),
    edge('task', 'contributes-to', 'feature'),
    primary('bug', 'feature'),
    edge('bug', 'contributes-to', 'other'),
    edge('ambiguous', 'contributes-to', 'feature'),
    edge('ambiguous', 'contributes-to', 'other'),
    primary('plan', 'feature'),
    edge('task', 'contributes-to', 'other', { state: 'retired' }),
  ];
  const parents = containmentParentIds(items, relationships);
  assert.deepEqual(Object.fromEntries(parents), { task: 'feature', bug: 'feature', feature: 'release' });
  const featureParents = featureContributionParentIds(items, relationships);
  assert.deepEqual([...featureContributorCounts(items, featureParents)], [['feature', 2]]);
  assert.deepEqual([...featureContributorCounts(items.map((item) => ({ ...item, boundary: item.id === 'bug' })), featureParents)], [['feature', 1]]);
  assert.equal(containedRows(items, parents).find((row) => row.item.id === 'bug').depth, 2);
  assert.deepEqual(Object.fromEntries(containmentParentIds(items, relationships, { featureSummaries: false })),
    { task: 'release', feature: 'release' });
  assert.deepEqual(Object.fromEntries(containmentParentIds(items, relationships, { containerSummaries: false })),
    { task: 'feature', bug: 'feature' });
});

test('release roll-ups keep undated direct work alongside collapsible feature work', () => {
  const release = { ...item('release', 'release'), dueDate: '2026-12-29' };
  const direct = item('direct-task');
  const feature = item('feature', 'feature');
  const bug = item('feature-bug', 'bug');
  const task = item('feature-task');
  const items = [release, direct, feature, bug, task, item('unassigned')];
  const relationships = [
    edge('release', 'has-item', 'direct-task'),
    edge('feature', 'in-collection', 'release'),
    edge('release', 'has-item', 'feature-bug'),
    edge('feature-bug', 'contributes-to', 'feature'),
    edge('feature-task', 'contributes-to', 'feature'),
  ];
  const parents = containmentParentIds(items, relationships);
  const rows = timelineSummaryRows(items, parents);
  assert.deepEqual(rows.map(({ item: { id }, depth }) => [id, depth]), [
    ['release', 0], ['direct-task', 1], ['feature', 1], ['feature-bug', 2], ['feature-task', 2],
  ]);
  assert.deepEqual(visibleContainedRows(rows, new Set(['feature'])).map(({ row }) => row.item.id), ['release', 'direct-task', 'feature']);
  assert.deepEqual(visibleContainedRows(rows, new Set(['release'])).map(({ row }) => row.item.id), ['release']);
  assert.deepEqual(timelineSummaryRows(items, containmentParentIds(items, relationships, { featureSummaries: false }))
    .map(({ item: { id }, depth }) => [id, depth]), [['release', 0], ['direct-task', 1], ['feature-bug', 1]]);
  assert.deepEqual(timelineSummaryRows([release, task], parents).map(({ item: { id }, depth }) => [id, depth]), [['release', 0], ['feature-task', 1]]);
  assert.deepEqual(timelineSummaryRows([task], parents), []);
});

test('collapsed roll-ups hide their descendants and keep the surrounding rows aligned', () => {
  const items = ['launch', 'milestone', 'task', 'sibling', 'release', 'member'].map((id) => item(id));
  const parents = new Map([['milestone', 'launch'], ['task', 'milestone'], ['sibling', 'launch'], ['member', 'release']]);
  const rows = containedRows(items, parents);
  const projection = (...collapsed) => visibleContainedRows(rows, new Set(collapsed))
    .map((entry) => [entry.row.item.id, entry.sourceIndex, entry.lastVisibleIndex, entry.collapsed]);
  assert.deepEqual(projection('milestone'), [
    ['launch', 0, 2, false],
    ['milestone', 1, 1, true],
    ['sibling', 3, 2, false],
    ['release', 4, 4, false],
    ['member', 5, 4, false],
  ]);
  assert.deepEqual(projection('launch', 'milestone').map(([id]) => id), ['launch', 'release', 'member']);
  assert.deepEqual(projection().map(([id]) => id), items.map(({ id }) => id));
});

test('dependency connectors are orthogonal and attach to the ends the mode names', () => {
  const bars = [[0, 50], [40, 90], [50, 100], [200, 260]].map(([left, right]) => ({ left, right }));
  const modes = { 'finish-to-start': ['right', 'left'], 'start-to-start': ['left', 'left'], 'finish-to-finish': ['right', 'right'], 'start-to-finish': ['left', 'right'] };
  for (const [mode, [exitSide, entrySide]] of Object.entries(modes)) {
    for (const first of bars) for (const second of bars) for (const [y1, y2] of [[17, 85], [85, 17]]) {
      const points = dependencyRoute({ ...first, y: y1 }, { ...second, y: y2 }, mode, 34);
      assertOrthogonal(points);
      assert.deepEqual(points[0], { x: first[exitSide], y: y1 });
      assert.deepEqual(points.at(-1), { x: second[entrySide], y: y2 });
      const approach = Math.sign(points.at(-1).x - points.at(-2).x);
      assert.equal(approach, entrySide === 'left' ? 1 : -1, `${mode} must enter from outside the bar`);
    }
  }
  assert.deepEqual(
    dependencyRoute({ left: 0, right: 10, y: 0 }, { left: 100, right: 120, y: 68 }, null, 34),
    dependencyRoute({ left: 0, right: 10, y: 0 }, { left: 100, right: 120, y: 68 }, 'finish-to-start', 34),
  );
});

test('a connector drops clear of a bar between its two rows', () => {
  const points = dependencyRoute(
    { left: 0, right: 20, y: 17 }, { left: 200, right: 260, y: 85 }, 'finish-to-start', 34,
    [{ left: 150, right: 250, y: 51 }],
  );
  assert.ok(points[1].x < 150);
});

test('graph connectors are orthogonal in every direction', () => {
  const grid = { columnWidth: 250, nodeHeight: 76, rowGap: 69 };
  const centers = [140, 390, 890].flatMap((x) => [80, 230, 375, 520].map((y) => ({ x, y })));
  for (const source of centers) for (const target of centers) {
    if (source !== target) for (const lane of [-12, 0, 12]) assertOrthogonal(graphRoute(source, target, grid, lane));
  }
});

test('path helpers emit finite SVG data', () => {
  const points = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 2 }, { x: 30, y: 2 }];
  assert.match(roundedPath(points), /^M 0 0 L 6 0 Q 10 0 10 1 /);
  assert.equal(arrowHead(points, 5), 'M 30 2 L 25 5 L 25 -1 Z');
});

test('collapsing a group removes both its own and its children’s connector endpoints', () => {
  const rows = containedRows([item('group'), item('child'), item('outside')],
    new Map([['child', 'group']]));
  const getEndpoints = (collapsedIds) => {
    const visible = visibleContainedRows(rows, new Set(collapsedIds));
    return [...timelineConnectorIndices(visible, visible.map(() => ({}))).keys()];
  };
  assert.deepEqual(getEndpoints(['group']), ['outside']);
  assert.deepEqual(getEndpoints([]), ['group', 'child', 'outside']);
});
