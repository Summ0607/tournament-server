const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createEventGroupStoreRegistry } = require('../backend/eventGroupStoreRegistry');

test('event group stores isolate events and normalize event names for cache lookup', () => {
  let activeEvent = 'Regional 2027';
  const { currentGroupStore, groupStore } = createEventGroupStoreRegistry({
    readActiveEvent: () => activeEvent
  });
  const regionalStore = currentGroupStore();
  const regionalGroup = { groupDivisionNumber: 17, competitors: [] };
  groupStore.saveGroups([regionalGroup]);

  assert.strictEqual(currentGroupStore(' regional 2027 '), regionalStore);
  assert.equal(groupStore.loadGroup(17).groupDivisionNumber, 17);

  activeEvent = 'National 2027';
  assert.deepEqual(groupStore.loadGroups(), []);
  const nationalGroup = { groupDivisionNumber: 17, competitors: [] };
  groupStore.saveGroups([nationalGroup]);
  assert.equal(groupStore.loadGroup(17).groupDivisionNumber, 17);

  assert.equal(groupStore.loadGroup(17, 'Regional 2027').groupDivisionNumber, 17);
  assert.equal(groupStore.groupExists(17, 'Regional 2027'), true);
  groupStore.clearGroups('Regional 2027');
  assert.equal(groupStore.groupExists(17, 'Regional 2027'), false);
  assert.equal(groupStore.groupExists(17), true);
});
