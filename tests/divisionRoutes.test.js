const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const { createDivisionRouter } = require('../backend/divisionRoutes');
const { createGroupStore } = require('../backend/groupStore');

const eventName = 'Winter Tournament 2027';

test('groups endpoint loads the requested saved event even with an empty runtime cache', async (t) => {
  const groupStore = createGroupStore();
  const loadedEvents = [];
  const app = express();
  app.use('/api', createDivisionRouter({
    groupStore,
    loadSavedGroups: async (name) => {
      loadedEvents.push(name);
      return [{ groupDivisionNumber: 20, competitors: [{ firstName: 'Saved' }] }];
    }
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/groups?eventName=${encodeURIComponent(eventName)}`);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).groups[0].groupDivisionNumber, 20);
  assert.deepEqual(loadedEvents, [eventName]);
  assert.deepEqual(groupStore.loadGroups(), []);
});

test('groups endpoint reports database failures rather than an empty saved snapshot', async (t) => {
  t.mock.method(console, 'error', () => {});
  const app = express();
  app.use('/api', createDivisionRouter({
    groupStore: createGroupStore(),
    loadSavedGroups: async () => { throw new Error('Database unavailable'); }
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/groups?eventName=${encodeURIComponent(eventName)}`);
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: 'Failed to load saved divisions' });
});

test('division build keeps over-limit in-house individuals registered but out of generated groups', async (t) => {
  const builtFrom = [];
  const app = express();
  app.use(express.json());
  app.use('/api', createDivisionRouter({
    groupStore: createGroupStore(),
    readEventConfig: () => ({
      scope: 'in-house',
      individualGupMaxAge: 17,
      individualBlackBeltMaxAge: 18
    }),
    buildGroupsWithReview: (competitors) => {
      builtFrom.push(...competitors.map((competitor) => competitor.id));
      return { groups: [], reviewCompetitors: [] };
    }
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/divisions/build`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      eventName,
      competitors: [
        { id: 1, rank: 'G1', age: 17 },
        { id: 2, rank: 'G2', age: 18 },
        { id: 3, rank: 'D1', age: 18 },
        { id: 4, rank: 'D2', age: 19 },
        { id: 5, rank: 'D3', age: 18, individualCompetitionOptIn: 0 }
      ]
    })
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(builtFrom, [1, 3]);
  assert.deepEqual(result.ineligibleCompetitors.map((competitor) => competitor.id), [2, 4, 5]);
  assert.match(result.ineligibleCompetitors[0].ageLimitReason, /Individual Gup maximum age of 17/);
  assert.match(result.ineligibleCompetitors[1].ageLimitReason, /Individual Black Belt maximum age of 18/);
  assert.match(result.ineligibleCompetitors[2].individualIneligibilityReason, /Not entered in Individual competition/);
});
