const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { test } = require('node:test');
const initializeDatabase = require('../db/init');
const { initializeJudgeDatabase } = require('../db/judgeManagement');
const {
  createEventConfigStore, normalizeEventRingConfig, normalizeTournamentScope
} = require('../backend/eventConfig');
const { createEventManagementRouter } = require('../backend/eventManagementRoutes');
const { createInHouseJudgeFeatureStore } = require('../backend/inHouseJudgeFeature');
const { createJudgeManagementRouter } = require('../backend/judgeManagementRoutes');
const { normalizeTournamentDays } = require('../backend/tournamentSchedule');
const { apiRoles } = require('../backend/browserPermissions');

test('In-House feature state is persistent, disabled by default, and requires approval after re-enabling', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'in-house-feature-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const settingsFile = path.join(root, 'feature.json');
  const inHouseFile = path.join(root, 'in-house.db');
  const liveFile = path.join(root, 'live.db');
  const store = createInHouseJudgeFeatureStore(settingsFile);
  await initializeJudgeDatabase(inHouseFile);
  await initializeJudgeDatabase(liveFile);

  assert.equal(store.get().enabled, false);
  assert.equal(store.get().approvalRequired, true);
  assert.equal(fs.existsSync(settingsFile), false);

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    res.locals.accountSession = { account: {
      userId: 'test-user', roles: [req.get('x-role') || 'judging-coordinator']
    } };
    next();
  });
  app.use('/api', createJudgeManagementRouter({
    file: liveFile,
    fileForRequest: (req) => req.get('x-judge-environment') === 'in-house' ? inHouseFile : liveFile,
    inHouseFeatureStore: store
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const request = async (endpoint, { role = 'judging-coordinator', environment = '', method = 'GET', body } = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${endpoint}`, {
      method,
      headers: {
        'X-Role': role,
        ...(environment ? { 'X-Judge-Environment': environment } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: response.status, data: await response.json() };
  };

  const initialFeature = await request('/in-house-judge-feature');
  assert.equal(initialFeature.data.enabled, false);
  assert.equal((await request('/judge-management', { environment: 'in-house' })).status, 409);

  const deniedEnable = await request('/in-house-judge-feature', {
    role: 'event-coordinator', method: 'PUT',
    body: { enabled: true, revision: initialFeature.data.revision }
  });
  assert.equal(deniedEnable.status, 403);

  const enabled = await request('/in-house-judge-feature', {
    role: 'administrator', method: 'PUT',
    body: { enabled: true, revision: initialFeature.data.revision }
  });
  assert.equal(enabled.status, 200);
  assert.equal(enabled.data.enabled, true);
  assert.equal(enabled.data.approvalRequired, true);

  const coordinatorDirectory = await request('/judge-management', {
    role: 'event-coordinator', environment: 'in-house'
  });
  assert.equal(coordinatorDirectory.status, 200);
  assert.equal(coordinatorDirectory.data.inHouseApproval.status, 'empty');
  assert.deepEqual(coordinatorDirectory.data.tests, []);
  assert.deepEqual(coordinatorDirectory.data.experience, []);
  assert.deepEqual(coordinatorDirectory.data.eligibility, []);
  assert.deepEqual(coordinatorDirectory.data.certificationHistory, []);
  assert.equal((await request('/judge-management', {
    role: 'event-coordinator'
  })).status, 403);
  assert.equal((await request('/judge-management/profile', {
    role: 'event-coordinator', environment: 'in-house'
  })).status, 403);
  const importedByCoordinator = await request('/judge-management-import', {
    role: 'event-coordinator', environment: 'in-house', method: 'POST',
    body: {
      revision: coordinatorDirectory.data.revision,
      csv: 'associationId,firstName,lastName\nEC-1,Event,Coordinator'
    }
  });
  assert.equal(importedByCoordinator.status, 200);
  assert.equal(importedByCoordinator.data.inHouseApproval.status, 'approval-required');
  assert.equal(importedByCoordinator.data.tests.length, 0);

  const directory = await request('/judge-management', { environment: 'in-house' });
  for (const [endpoint, method, body] of [
    ['/judge-management', 'POST', { revision: directory.data.revision, judge: {} }],
    ['/judge-management/1', 'PUT', { revision: directory.data.revision, judge: {} }],
    ['/judge-management/delete', 'POST', { revision: directory.data.revision, ids: [1] }],
    ['/judge-management/reset', 'POST', { revision: directory.data.revision, confirmation: 'CLEAR ALL JUDGES' }],
    ['/judge-management-settings', 'PUT', { revision: directory.data.revision, aliases: {} }]
  ]) {
    assert.equal((await request(endpoint, {
      role: 'event-coordinator', environment: 'in-house', method, body
    })).status, 403, `${method} ${endpoint} is manager-only`);
  }
  assert.equal((await request('/judge-management/approval', {
    role: 'event-coordinator', environment: 'in-house', method: 'POST',
    body: { revision: directory.data.revision }
  })).status, 403);
  const created = await request('/judge-management', {
    environment: 'in-house', method: 'POST',
    body: {
      revision: directory.data.revision,
      judge: {
        associationId: 'LOCAL-1', firstName: 'Local', lastName: 'Judge',
        school: 'Studio', rank: 'D1', certification: 'UNCERTIFIED',
        expiration: '', status: 'Active', notes: ''
      }
    }
  });
  assert.equal(created.status, 200);

  const approved = await request('/judge-management/approval', {
    environment: 'in-house', method: 'POST', body: { revision: created.data.revision }
  });
  assert.equal(approved.status, 200);
  assert.equal(store.get().approvalRequired, false);

  const beforeReset = await request('/judge-management', { environment: 'in-house' });
  const reset = await request('/judge-management/reset', {
    environment: 'in-house', method: 'POST',
    body: { revision: beforeReset.data.revision, confirmation: 'CLEAR ALL JUDGES' }
  });
  assert.equal(reset.status, 200);
  assert.equal(reset.data.inHouseApproval.status, 'empty');
  assert.equal(reset.data.inHouseApproval.approved, false);
  assert.equal(reset.data.inHouseApproval.approvedBy, 'test-user');
  assert.equal(store.get().approvalRequired, true);
  const reimportedByCoordinator = await request('/judge-management-import', {
    role: 'event-coordinator', environment: 'in-house', method: 'POST',
    body: {
      revision: reset.data.revision,
      csv: 'associationId,firstName,lastName\nEC-2,Event,Coordinator'
    }
  });
  assert.equal(reimportedByCoordinator.status, 200);
  assert.equal(reimportedByCoordinator.data.inHouseApproval.status, 'approval-required');

  const reimportedDirectory = await request('/judge-management', { environment: 'in-house' });
  const reapproved = await request('/judge-management/approval', {
    environment: 'in-house', method: 'POST',
    body: { revision: reimportedDirectory.data.revision }
  });
  assert.equal(reapproved.status, 200);
  assert.equal(store.get().approvalRequired, false);

  const disabled = await request('/in-house-judge-feature', {
    role: 'administrator', method: 'PUT',
    body: { enabled: false, revision: store.get().revision }
  });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.data.approvalRequired, true);

  const reenabled = await request('/in-house-judge-feature', {
    role: 'administrator', method: 'PUT',
    body: { enabled: true, revision: disabled.data.revision }
  });
  assert.equal(reenabled.status, 200);
  assert.equal(reenabled.data.approvalRequired, true);
  assert.equal((await request('/judge-management', { environment: 'in-house' })).data.inHouseApproval.approved, false);

  const staleUpdate = await request('/in-house-judge-feature', {
    role: 'administrator', method: 'PUT',
    body: { enabled: false, revision: initialFeature.data.revision }
  });
  assert.equal(staleUpdate.status, 409);
  assert.equal(createInHouseJudgeFeatureStore(settingsFile).get().enabled, true);
  assert.deepEqual(apiRoles('PUT', '/api/in-house-judge-feature'), ['administrator']);
});

test('In-House event creation is blocked until an Administrator enables the persistent feature', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'in-house-event-gate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const eventsRoot = path.join(root, 'events');
  const configStore = createEventConfigStore(eventsRoot);
  const featureStore = createInHouseJudgeFeatureStore(path.join(root, 'in-house-feature.json'));
  const eventService = {
    getEventPaths(name) {
      const eventDir = path.join(eventsRoot, name);
      return {
        eventDir,
        dbPath: path.join(eventDir, 'tournament.db'),
        resultsDir: path.join(eventDir, 'results')
      };
    }
  };
  const app = express();
  app.use(express.json());
  app.use(createEventManagementRouter({
    eventsRoot,
    activeEventFile: path.join(eventsRoot, 'active.json'),
    tournamentDbPath: path.join(root, 'tournament.db'),
    defaultJudgeDatabase: path.join(root, 'live.db'),
    judgeDatabaseFileForEvent: () => path.join(root, 'in-house.db'),
    readActiveEvent: () => '',
    eventService,
    initializeDatabase,
    readAssignmentState: configStore.readAssignmentState,
    getTournamentReadinessSnapshot: async () => ({ readiness: [], judgeDatabaseAssessment: { activationAllowed: true } }),
    readEventConfig: configStore.readEventConfig,
    primeGroupCacheFromDatabase: async () => {},
    writeJsonAtomicSync: () => {},
    importCSV: async () => ({}),
    currentGroupStore: () => ({ clearGroups() {} }),
    normalizeEventRingConfig,
    normalizeTournamentDays,
    normalizeTournamentScope,
    writeEventConfig: configStore.writeEventConfig,
    configurationStatus: configStore.configurationStatus,
    resetRun: configStore.resetRun,
    inHouseFeatureStore: featureStore
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const createEvent = async (eventName) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/events/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        eventName, scope: 'in-house', date: '2027-01-09',
        ringConfigX: 2, ringConfigY: 2, tournamentDays: 1
      })
    });
    return { status: response.status, data: await response.json() };
  };

  const disabled = await createEvent('Disabled');
  assert.equal(disabled.status, 409);
  assert.match(disabled.data.error, /disabled by an Administrator/);
  assert.equal(fs.existsSync(path.join(eventsRoot, 'Disabled')), false);

  featureStore.setEnabled(true, featureStore.get().revision, 'test-admin');
  const enabled = await createEvent('Enabled');
  assert.equal(enabled.status, 200);
  assert.equal(enabled.data.eventConfig.scope, 'in-house');
});
