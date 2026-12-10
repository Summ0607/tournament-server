const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const express = require('express');
const { initializeJudgeDatabase } = require('../db/judgeManagement');
const { createJudgeManagementRouter } = require('../backend/judgeManagementRoutes');
const { apiRoles } = require('../backend/browserPermissions');
const { create: createImportUi } = require('../tournament-management/event-judge-roster-import');

async function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'event-judge-import-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const databaseFile = path.join(root, 'live.db');
  await initializeJudgeDatabase(databaseFile);
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const role = req.get('x-test-role') || 'event-coordinator';
    res.locals.accountSession = { account: { roles: [role], userId: `${role}-user` } };
    next();
  });
  app.use('/api', createJudgeManagementRouter({
    file: databaseFile,
    fileForRequest: () => databaseFile,
    allowManualJudgeEntryForRequest: () => false,
    readEventConfig: (eventName) => ({
      scope: eventName === 'studio-practice' ? 'in-house' : 'regional',
      judgeDatabaseEnvironment: eventName === 'studio-practice' ? 'in-house' : 'live'
    })
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (eventName, body, role = 'event-coordinator') => {
    const response = await fetch(
      `${base}/judge-management-event-import?eventName=${encodeURIComponent(eventName)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Test-Role': role },
        body: JSON.stringify(body)
      }
    );
    return { status: response.status, data: await response.json() };
  };
  const read = async () => {
    const response = await fetch(`${base}/judge-management`);
    return response.json();
  };
  return { databaseFile, call, read };
}

test('Event Coordinator imports a trusted roster directly during official event setup', async (t) => {
  const { call, read } = await setup(t);
  const csv = 'associationId,firstName,lastName,school,rank,certification,status\n' +
    'OFF-1,Alex,Official,Studio,D2,Regional,Active';
  const imported = await call('regional-tournament', { eventName: 'regional-tournament', csv });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  assert.deepEqual(imported.data, { revision: 1, added: 1, updated: 0 });

  const state = await read();
  assert.equal(state.judges.length, 1);
  assert.equal(state.judges[0].associationId, 'OFF-1');
  assert.equal(apiRoles('POST', '/api/judge-management-event-import').includes('event-coordinator'), true);
  assert.equal(apiRoles('POST', '/api/live-judge-import-draft'), null);
});

test('Event roster import rejects wrong event context and invalid CSV without changing the DB', async (t) => {
  const { call, read } = await setup(t);
  const wrongContext = await call('regional-tournament', {
    eventName: 'studio-practice',
    csv: 'associationId,firstName,lastName\nOFF-2,Sam,Judge'
  });
  assert.equal(wrongContext.status, 409);

  const inHouse = await call('studio-practice', {
    eventName: 'studio-practice',
    csv: 'associationId,firstName,lastName\nOFF-2,Sam,Judge'
  });
  assert.equal(inHouse.status, 400);

  const invalid = await call('regional-tournament', {
    eventName: 'regional-tournament',
    csv: 'associationId,firstName,lastName\nOFF-2,Sam'
  });
  assert.equal(invalid.status, 400);
  assert.equal((await read()).judges.length, 0);
});

test('Event Setup imports the selected official event CSV directly without staging or publishing', async () => {
  const nodes = new Map(), calls = [], importedEvents = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, {
      value: '', textContent: '', handlers: {}, dataset: {}, disabled: false, files: [],
      addEventListener(name, callback) { this.handlers[name] = callback; }
    });
    return nodes.get(id);
  };
  createImportUi({
    document: { getElementById: node },
    confirm: () => true,
    getSelectedEvent: () => ({ name: 'regional-tournament', scope: 'regional' }),
    request: async (url, options) => {
      calls.push({ url, options });
      return { added: 2, updated: 1 };
    },
    onImported: async (eventName) => importedEvents.push(eventName)
  });
  node('tournamentJudgeRosterCsv').files = [{
    size: 20,
    text: async () => 'associationId,firstName,lastName\nOFF-2,Sam,Judge'
  }];
  await node('tournamentJudgeRosterImportButton').handlers.click();

  assert.equal(calls[0].url, '/api/judge-management-event-import?eventName=regional-tournament');
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    eventName: 'regional-tournament',
    csv: 'associationId,firstName,lastName\nOFF-2,Sam,Judge'
  });
  assert.deepEqual(importedEvents, ['regional-tournament']);
  assert.match(node('tournamentJudgeRosterImportNotice').textContent, /2 added, 1 updated/);
  assert.match(node('tournamentJudgeRosterImportNotice').textContent, /ring-assignment approval separately/);
  assert.equal(node('tournamentJudgeRosterCsv').value, '');
});
