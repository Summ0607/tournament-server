const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const express = require('express');
const sqlite3 = require('sqlite3');
const { initializeJudgeDatabase } = require('../db/judgeManagement');
const { createLiveJudgeImportDraftStore } = require('../backend/liveJudgeImportDraft');
const { createJudgeManagementRouter } = require('../backend/judgeManagementRoutes');
const { apiRoles, VIEW_ROLES } = require('../backend/browserPermissions');

const all = (db, sql) => new Promise((resolve, reject) =>
  db.all(sql, (error, rows) => error ? reject(error) : resolve(rows)));

async function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'live-judge-import-draft-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const databaseFile = path.join(root, 'live.db');
  await initializeJudgeDatabase(databaseFile);
  const draftStore = createLiveJudgeImportDraftStore(path.join(root, 'live-import-draft.json'));
  const router = createJudgeManagementRouter({
    file: databaseFile,
    fileForRequest: () => databaseFile,
    allowManualJudgeEntryForRequest: () => false,
    liveImportDraftStore: draftStore
  });
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const role = req.get('x-test-role') || 'event-coordinator';
    res.locals.accountSession = { account: { roles: [role], userId: `${role}-user` } };
    next();
  });
  app.use('/api', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function call(endpoint, method = 'GET', body, role = 'event-coordinator') {
    const response = await fetch(`${base}${endpoint}`, {
      method,
      headers: {
        'X-Test-Role': role,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: response.status, data: await response.json() };
  }
  return { databaseFile, draftStore, call };
}

async function readDatabase(file, sql) {
  const db = new sqlite3.Database(file, sqlite3.OPEN_READONLY);
  try { return await all(db, sql); }
  finally { await new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve())); }
}

const csv = 'associationId,firstName,lastName,school,rank,certification,status\nOFF-1,Alex,Official,Studio,D2,Regional,Active';

test('Event Coordinator can stage trusted Live CSV, but only a manager can publish it', async (t) => {
  const { databaseFile, draftStore, call } = await setup(t);
  const staged = await call('/api/live-judge-import-draft', 'POST', { revision: 0, csv });
  assert.equal(staged.status, 201, JSON.stringify(staged.data));
  assert.equal(staged.data.draft.baselineRevision, 0);
  assert.deepEqual(staged.data.preview.map((judge) => ({
    associationId: judge.associationId, certification: judge.certification, exists: judge.exists
  })), [{ associationId: 'OFF-1', certification: 'REGIONAL', exists: false }]);
  assert.equal((await readDatabase(databaseFile, 'SELECT count(*) AS count FROM judges'))[0].count, 0);

  const denied = await call('/api/live-judge-import-draft/publish', 'POST',
    { revision: staged.data.draft.revision }, 'event-coordinator');
  assert.equal(denied.status, 403);
  const published = await call('/api/live-judge-import-draft/publish', 'POST',
    { revision: staged.data.draft.revision }, 'judging-coordinator');
  assert.equal(published.status, 200, JSON.stringify(published.data));
  assert.equal(published.data.added, 1);
  assert.equal(published.data.revision, 1);
  assert.equal(draftStore.get(), null);
  assert.deepEqual(await readDatabase(databaseFile,
    'SELECT association_id AS associationId, certification FROM judges'),
  [{ associationId: 'OFF-1', certification: 'REGIONAL' }]);
});

test('Stale official import drafts cannot publish and can be replaced against the current revision', async (t) => {
  const { databaseFile, call } = await setup(t);
  const staged = await call('/api/live-judge-import-draft', 'POST', { revision: 0, csv });
  assert.equal(staged.status, 201);
  const db = new sqlite3.Database(databaseFile);
  try {
    await new Promise((resolve, reject) => db.run(
      'UPDATE judge_management_settings SET revision = revision + 1',
      (error) => error ? reject(error) : resolve()));
  } finally {
    await new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve()));
  }
  const current = await call('/api/live-judge-import-draft');
  assert.equal(current.data.draft.stale, true);
  const conflict = await call('/api/live-judge-import-draft/publish', 'POST',
    { revision: current.data.draft.revision }, 'administrator');
  assert.equal(conflict.status, 409);

  const replaced = await call('/api/live-judge-import-draft', 'POST',
    { revision: current.data.draft.revision, csv });
  assert.equal(replaced.status, 200);
  assert.equal(replaced.data.draft.baselineRevision, 1);
  const published = await call('/api/live-judge-import-draft/publish', 'POST',
    { revision: replaced.data.draft.revision }, 'administrator');
  assert.equal(published.status, 200, JSON.stringify(published.data));
  assert.equal(published.data.added, 1);
});

test('Official import workspace and routes are role classified', () => {
  assert.ok(VIEW_ROLES['official-judge-import'].includes('event-coordinator'));
  assert.ok(apiRoles('POST', '/api/live-judge-import-draft').includes('event-coordinator'));
  assert.ok(!apiRoles('POST', '/api/live-judge-import-draft/publish').includes('event-coordinator'));
});
