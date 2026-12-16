import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { load } from 'js-yaml';

const CATEGORIES = new Set(['backlog', 'unstarted', 'started', 'done', 'cancelled']);
const schema = async (name) => load(await readFile(new URL(`../schemas/${name}`, import.meta.url), 'utf8'));
const categories = (options) => Object.fromEntries(options.map(({ value, category }) => [value, category]));

for (const name of ['timeline-link.yaml']) {
  test(`${name} uses the current shared-schema format`, async () => {
    const model = await schema(name);
    assert.equal(model.sync, undefined, 'sync is the legacy sharing format');
    assert.equal(model.sharing, 'team');
    assert.equal(model.draftByDefault, false);
    const status = model.fields.find((field) => field.name === model.roles.workflowStatus);
    for (const option of status.options) assert.ok(CATEGORIES.has(option.category), `${option.value} needs a category`);
  });
}

test('timeline-link closes cleared, retired, and superseded relationships', async () => {
  const status = (await schema('timeline-link.yaml')).fields.find((field) => field.name === 'status');
  assert.deepEqual(categories(status.options), {
    active: 'started', blocked: 'started', cleared: 'done', retired: 'cancelled', superseded: 'cancelled',
  });
});

test('task is an additive patch that leaves ordinary tasks unchanged', async () => {
  const patch = await schema('task.patch.yaml');
  assert.equal(patch.type, 'task');
  for (const field of patch.fields) {
    assert.ok(!field.remove && !field.options, `${field.name} must not change built-in options`);
    assert.ok(field.set.type, `${field.name} needs a type`);
    assert.equal(field.set.required, false);
    assert.equal(field.set.default, undefined, `${field.name} must not fill in values on ordinary tasks`);
  }
});

test('milestone is an additive patch for the built-in type', async () => {
  const patch = await schema('milestone.patch.yaml');
  assert.equal(patch.type, 'milestone');
  const status = patch.fields.find((field) => field.name === 'status');
  assert.equal(categories(status.options.set).achieved, 'done');
  for (const option of status.options.set) assert.ok(CATEGORIES.has(option.category));
  for (const field of patch.fields) {
    assert.ok(!field.remove && !field.options?.remove, `${field.name} must not remove anything`);
    if (field.name !== 'status') assert.ok(field.set.type, `${field.name} needs a type`);
    assert.notEqual(field.set?.required, true, `${field.name} must not constrain existing milestones`);
  }
});
