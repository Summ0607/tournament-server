const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const express = require('express');
const sqlite3 = require('sqlite3');
const { initializeJudgeDatabase } = require('../db/judgeManagement');
const { createInHouseJudgeFeatureStore } = require('../backend/inHouseJudgeFeature');
const { createInHouseJudgeDraftStore } = require('../backend/inHouseJudgeDraft');
const { createJudgeManagementRouter } = require('../backend/judgeManagementRoutes');
const { inHouseJudgeDbApproval, approveInHouseJudgeDb } = require('../backend/inHouseJudgeDbApproval');
const { apiRoles, VIEW_ROLES } = require('../backend/browserPermissions');

const run = (db, sql, args = []) => new Promise((resolve, reject) =>
  db.run(sql, args, function (error) { error ? reject(error) : resolve(this); }));
const all = (db, sql, args = []) => new Promise((resolve, reject) =>
  db.all(sql, args, (error, rows) => error ? reject(error) : resolve(rows)));

async function setup(t, seed = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'in-house-judge-draft-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const databaseFile = path.join(root, 'judges.db');
  await initializeJudgeDatabase(databaseFile);
  if (seed) {
    const db = new sqlite3.Database(databaseFile);
    try {
      await run(db, `INSERT INTO judges
        (association_id, first_name, last_name, school, rank, certification, status, notes)
        VALUES ('OLD-1', 'Avery', 'Judge', 'Studio', 'D2', 'CORNER', 'Active', 'Keep')`);
      await run(db, 'PRAGMA foreign_keys = ON');
      await run(db, `INSERT INTO judge_test_attempts
        (judge_id, target_level, written_date, written_score)
        VALUES (1, 'REGIONAL', '2040-01-01', 85)`);
    } finally {
      await new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve()));
    }
  }
  const featureStore = createInHouseJudgeFeatureStore(path.join(root, 'feature.json'));
  featureStore.setEnabled(true, 0, 'admin');
  const draftStore = createInHouseJudgeDraftStore(path.join(root, 'draft.json'));
  const router = createJudgeManagementRouter({
    file: databaseFile,
    inHouseJudgeDatabaseFile: databaseFile,
    inHouseFeatureStore: featureStore,
    inHouseDraftStore: draftStore
  });
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const roles = (req.get('x-test-roles') || 'event-coordinator').split(',');
    res.locals.accountSession = { account: { roles, userId: req.get('x-test-user') || 'test-user' } };
    next();
  });
  app.use('/api', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  t.after(async () => {
    await router.closeSimulationServers?.();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function call(endpoint, method = 'GET', body, role = 'event-coordinator') {
    const response = await fetch(`${base}${endpoint}`, {
      method,
      headers: {
        'X-Test-Roles': role,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: response.status, data: await response.json() };
  }
  return { databaseFile, featureStore, draftStore, call };
}

async function readDatabase(file, sql, args = []) {
  const db = new sqlite3.Database(file, sqlite3.OPEN_READONLY);
  try { return await all(db, sql, args); }
  finally { await new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve())); }
}

test('In-House draft isolates coordinator edits until manager publish and roster reapproval', async (t) => {
  const { databaseFile, featureStore, draftStore, call } = await setup(t);
  const approved = await approveInHouseJudgeDb(databaseFile, 'judge-coordinator', 0);
  featureStore.markApproved(featureStore.get().revision, 'judge-coordinator');
  assert.equal(approved.judgeDatabaseRevision, 0);
  assert.equal((await inHouseJudgeDbApproval(databaseFile, 0, featureStore.get())).approved, true);

  const started = await call('/api/in-house-judge-draft/start', 'POST', {});
  assert.equal(started.status, 201);
  let revision = started.data.draft.revision;
  assert.equal(started.data.draft.judges.length, 1);
  const existing = started.data.draft.judges[0];
  const edited = await call(`/api/in-house-judge-draft/judges/${existing.draftId}`, 'PUT', {
    revision,
    judge: {
      associationId: 'OLD-1', firstName: 'Avery', lastName: 'Updated',
      school: 'Studio', rank: 'D2', status: 'Active', notes: 'Updated',
      certification: 'INTERNATIONAL'
    }
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  revision = edited.data.draft.revision;
  const added = await call('/api/in-house-judge-draft/judges', 'POST', {
    revision,
    judge: {
      associationId: 'NEW-1', firstName: 'Casey', lastName: 'Candidate',
      school: 'Studio', rank: 'D1', status: 'Active', notes: '',
      certification: 'INTERNATIONAL'
    }
  });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  revision = added.data.draft.revision;

  const beforePublish = await readDatabase(databaseFile, 'SELECT association_id FROM judges ORDER BY id');
  assert.deepEqual(beforePublish.map((judge) => judge.association_id), ['OLD-1']);
  const forbiddenPublish = await call('/api/in-house-judge-draft/publish', 'POST', { revision });
  assert.equal(forbiddenPublish.status, 403);

  const published = await call('/api/in-house-judge-draft/publish', 'POST', { revision }, 'judging-coordinator');
  assert.equal(published.status, 200, JSON.stringify(published.data));
  assert.equal(published.data.added, 1);
  assert.equal(published.data.updated, 1);
  assert.equal(published.data.approvalRequired, true);
  assert.equal(draftStore.get(), null);
  const judges = await readDatabase(databaseFile,
    'SELECT association_id AS associationId, first_name AS firstName, last_name AS lastName, certification FROM judges ORDER BY id');
  assert.deepEqual(judges, [
    { associationId: 'OLD-1', firstName: 'Avery', lastName: 'Updated', certification: 'CORNER' },
    { associationId: 'NEW-1', firstName: 'Casey', lastName: 'Candidate', certification: 'UNKNOWN' }
  ]);
  assert.equal((await readDatabase(databaseFile, 'SELECT count(*) AS count FROM judge_test_attempts'))[0].count, 1);
  assert.equal((await inHouseJudgeDbApproval(databaseFile, published.data.revision, featureStore.get())).approved, false);
});

test('In-House draft CSV ignores certification and rejects publish after the shared roster changes', async (t) => {
  const { databaseFile, draftStore, call } = await setup(t, false);
  const started = await call('/api/in-house-judge-draft/start', 'POST', {});
  assert.equal(started.status, 201);
  const imported = await call('/api/in-house-judge-draft/import', 'POST', {
    revision: started.data.draft.revision,
    csv: 'associationId,firstName,lastName,rank,certification\nNEW-2,Jordan,Candidate,D1,International'
  });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  assert.equal(imported.data.certificationValuesIgnored, true);
  assert.equal(Object.hasOwn(imported.data.draft.judges[0], 'certification'), false);

  const db = new sqlite3.Database(databaseFile);
  try {
    await run(db, 'UPDATE judge_management_settings SET revision = revision + 1 WHERE id = 1');
  } finally {
    await new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve()));
  }
  const conflict = await call('/api/in-house-judge-draft/publish', 'POST', {
    revision: imported.data.draft.revision
  }, 'administrator');
  assert.equal(conflict.status, 409);
  assert.match(conflict.data.error, /shared In-House Judge DB changed/);
  assert.ok(draftStore.get(), 'the stale draft remains available for review');
  assert.equal((await readDatabase(databaseFile, 'SELECT count(*) AS count FROM judges'))[0].count, 0);
});

test('Event Coordinators can reach only draft APIs, while publishing remains manager-only', () => {
  assert.ok(VIEW_ROLES['in-house-judge-draft'].includes('event-coordinator'));
  assert.deepEqual(apiRoles('GET', '/api/in-house-judge-draft').sort(),
    ['administrator', 'event-coordinator', 'judging-coordinator']);
  assert.ok(apiRoles('POST', '/api/in-house-judge-draft/import').includes('event-coordinator'));
  assert.ok(!apiRoles('POST', '/api/in-house-judge-draft/publish').includes('event-coordinator'));
  assert.ok(!apiRoles('GET', '/api/judge-management').includes('event-coordinator'));
});
