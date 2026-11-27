const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sqlite3 = require('sqlite3');
const { initializeJudgeDatabase, verifyJudgeDatabase } = require('../db/judgeManagement');

function open(file) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(file, sqlite3.OPEN_READWRITE, (error) => error ? reject(error) : resolve(db));
  });
}
function run(db, sql, params = []) {
  return new Promise((resolve, reject) => db.run(sql, params, (error) => error ? reject(error) : resolve()));
}
function get(db, sql) {
  return new Promise((resolve, reject) => db.get(sql, (error, row) => error ? reject(error) : resolve(row)));
}
function all(db, sql) {
  return new Promise((resolve, reject) => db.all(sql, (error, rows) => error ? reject(error) : resolve(rows)));
}
function close(db) {
  return new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve()));
}
function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-database-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'judges.db');
}

test('standalone judge database initializes safely and enforces member IDs and shared codes', async (t) => {
  const file = temporary(t);
  await Promise.all([initializeJudgeDatabase(file), initializeJudgeDatabase(file)]);
  const db = await open(file);
  try {
    assert.equal((await get(db, 'PRAGMA user_version')).user_version, 8);
    const experienceColumns = await all(db, 'PRAGMA table_info(judge_experience)');
    assert.ok(experienceColumns.some((column) => column.name === 'rejected_at'));
    assert.ok(experienceColumns.some((column) => column.name === 'rejection_reason'));
    const judgeColumns = await new Promise((resolve, reject) =>
      db.all('PRAGMA table_info(judges)', (error, rows) => error ? reject(error) : resolve(rows)));
    assert.ok(judgeColumns.some((column) => column.name === 'date_of_birth'));
    await run(db, `INSERT INTO judges (association_id, first_name, last_name, rank, certification)
      VALUES ('TSD-001', 'First', 'Last', 'D1', 'CORNER')`);
    await assert.rejects(run(db, "INSERT INTO judges (association_id, first_name, last_name) VALUES ('tsd-001', 'Other', 'Judge')"), /UNIQUE/);
    for (const id of ['', ' ', ' padded ']) {
      await assert.rejects(run(db, "INSERT INTO judges (association_id, first_name, last_name) VALUES (?, 'First', 'Last')", [id]), /CHECK/);
    }
    await assert.rejects(run(db, "INSERT INTO judges (first_name, last_name) VALUES ('First', 'Last')"), /NOT NULL/);
    await assert.rejects(run(db, "INSERT INTO judges (association_id, first_name, last_name, rank) VALUES ('2', 'First', 'Last', 'G10')"), /CHECK/);
    await assert.rejects(run(db, "INSERT INTO judges (association_id, first_name, last_name, certification) VALUES ('2', 'First', 'Last', 'INVALID')"), /CHECK/);
    assert.equal((await get(db, 'SELECT count(*) AS count FROM judges')).count, 1);
  } finally { await close(db); }
  await initializeJudgeDatabase(file);
  await verifyJudgeDatabase(file);
  const reopened = await open(file);
  try { assert.equal((await get(reopened, 'SELECT count(*) AS count FROM judges')).count, 1); }
  finally { await close(reopened); }
});

test('backup copy verifies and unrecognized or missing databases are rejected', async (t) => {
  const file = temporary(t);
  await initializeJudgeDatabase(file);
  const original = await open(file);
  try { await run(original, "INSERT INTO judges (association_id, first_name, last_name) VALUES ('ID1', 'First', 'Last')"); }
  finally { await close(original); }
  const backup = path.join(path.dirname(file), 'backup.db');
  fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  await verifyJudgeDatabase(backup);
  const changed = await open(file);
  try { await run(changed, "DELETE FROM judges"); } finally { await close(changed); }
  const safety = path.join(path.dirname(file), 'before-restore.db');
  fs.renameSync(file, safety);
  fs.copyFileSync(backup, file, fs.constants.COPYFILE_EXCL);
  await verifyJudgeDatabase(file);
  const restored = await open(file);
  try { assert.equal((await get(restored, 'SELECT count(*) AS count FROM judges')).count, 1); }
  finally { await close(restored); }
  await assert.rejects(verifyJudgeDatabase(path.join(path.dirname(file), 'missing.db')), /SQLITE_CANTOPEN/);
  const foreign = path.join(path.dirname(file), 'foreign.db');
  fs.writeFileSync(foreign, 'not a sqlite database');
  await assert.rejects(initializeJudgeDatabase(foreign));
  await assert.rejects(verifyJudgeDatabase(foreign));
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'not a sqlite database');
  const db = await open(file);
  try { await run(db, 'DROP TABLE judges'); } finally { await close(db); }
  await assert.rejects(initializeJudgeDatabase(file), /missing the judges table/);
  await assert.rejects(verifyJudgeDatabase(file), /missing the judges table/);
});

test('version 1 backups remain verifiable and upgrade without losing judge data', async (t) => {
  const file = temporary(t);
  await initializeJudgeDatabase(file);
  const db = await open(file);
  try {
    await run(db, "INSERT INTO judges (association_id, first_name, last_name) VALUES ('ID1', 'First', 'Last')");
    await run(db, 'DROP TABLE judge_management_settings');
    await run(db, 'PRAGMA user_version = 1');
  } finally { await close(db); }
  await verifyJudgeDatabase(file);
  await initializeJudgeDatabase(file);
  await verifyJudgeDatabase(file);
  const upgraded = await open(file);
  try { assert.equal((await get(upgraded, 'SELECT count(*) AS count FROM judges')).count, 1); }
  finally { await close(upgraded); }
});

test('version 4 experience migrates with stable identities, original verification and timestamps', async (t) => {
  const file = temporary(t);
  await initializeJudgeDatabase(file);
  const db = await open(file);
  try {
    await run(db, "INSERT INTO judges(id,association_id,first_name,last_name) VALUES(1,'LEGACY','Old','Judge')");
    await run(db, 'DROP TABLE judge_experience');
    await run(db, `CREATE TABLE judge_experience(
      id INTEGER PRIMARY KEY,judge_id INTEGER,event_name TEXT,event_date TEXT,location TEXT,
      role TEXT,event_scope TEXT,log_verified INTEGER,created_at TEXT)`);
    await run(db, `INSERT INTO judge_experience VALUES
      (7,1,'Regional Championship','2025-01-01','Venue','CORNER_JUDGE','REGIONAL',1,'2025-01-02')`);
    await run(db, 'PRAGMA user_version=4');
  } finally { await close(db); }
  await initializeJudgeDatabase(file);
  await initializeJudgeDatabase(file);
  const upgraded = await open(file);
  try {
    const row = await get(upgraded, 'SELECT * FROM judge_experience');
    assert.equal(row.id, 7);
    assert.equal(row.judge_id, 1);
    assert.equal(row.log_verified, 1);
    assert.equal(row.created_at, '2025-01-02');
    assert.equal(row.event_id, 'legacy:regional championship:2025-01-01');
    assert.equal(row.source, 'MANUAL');
    assert.equal(row.source_id, null);
    assert.equal(row.phase, '');
    assert.equal((await get(upgraded, 'PRAGMA user_version')).user_version, 8);
  } finally { await close(upgraded); }
});

test('version 5 databases normalize legacy simulated SK/TK records and accept the shared role', async (t) => {
  const file = temporary(t);
  await initializeJudgeDatabase(file);
  const db = await open(file);
  try {
    await run(db, "INSERT INTO judges(id,association_id,first_name,last_name) VALUES(1,'LEGACY','Old','Judge')");
    await run(db, 'DROP TABLE judge_experience');
    await run(db, `CREATE TABLE judge_experience(
      id INTEGER PRIMARY KEY,judge_id INTEGER NOT NULL REFERENCES judges(id) ON DELETE CASCADE,
      event_name TEXT NOT NULL,event_date TEXT NOT NULL,location TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL CHECK (role IN ('JUDGE','CORNER_JUDGE','CENTER_JUDGE','SCOREKEEPER','TIMEKEEPER','ARBITRATOR')),
      event_scope TEXT NOT NULL,log_verified INTEGER NOT NULL DEFAULT 0,event_id TEXT NOT NULL,
      phase TEXT NOT NULL DEFAULT '',source TEXT NOT NULL DEFAULT 'MANUAL',source_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(judge_id,source_id),UNIQUE(judge_id,event_id,role,phase))`);
    await run(db, `INSERT INTO judge_experience
      (id,judge_id,event_name,event_date,location,role,event_scope,log_verified,event_id,phase,source,source_id,created_at)
      VALUES (8,1,'Regional Championship','2025-01-01','Venue','TIMEKEEPER','REGIONAL',0,'event-1','P1','SIMULATION','source-1','2025-01-02')`);
    await run(db, 'PRAGMA user_version=5');
  } finally { await close(db); }

  await initializeJudgeDatabase(file);
  const upgraded = await open(file);
  try {
    const oldRecord = await get(upgraded, 'SELECT * FROM judge_experience WHERE id=8');
    assert.equal(oldRecord.role, 'SK_TK');
    assert.equal(oldRecord.phase, '');
    assert.equal(oldRecord.source_id, 'LEGACY:event-1:SK_TK');
    assert.equal(oldRecord.rejected_at, null);
    assert.equal(oldRecord.rejection_reason, null);
    await run(upgraded, `INSERT INTO judge_experience
      (judge_id,event_name,event_date,role,event_scope,event_id,phase,source,source_id)
      VALUES (1,'Simulated Regional','2025-02-01','SK_TK','REGIONAL','event-2','P1','SIMULATION','source-2')`);
    await assert.rejects(run(upgraded, `INSERT INTO judge_experience
      (judge_id,event_name,event_date,role,event_scope,event_id,phase)
      VALUES (1,'Invalid Role','2025-02-01','INVALID','REGIONAL','event-3','P1')`), /CHECK/);
    assert.equal((await get(upgraded, 'PRAGMA user_version')).user_version, 8);
  } finally { await close(upgraded); }
});

test('version 7 simulation service deduplicates by judge/event and keeps the highest credited role', async (t) => {
  const file = temporary(t);
  await initializeJudgeDatabase(file);
  const db = await open(file);
  try {
    await run(db, `INSERT INTO judges(id,association_id,first_name,last_name,certification)
      VALUES (1,'SIM-1','First','Judge','INTERNATIONAL'), (2,'SIM-2','Second','Judge','SK_TK')`);
    await run(db, 'DROP INDEX idx_simulation_experience_judge_event');
    await run(db, `INSERT INTO judge_experience
      (id,judge_id,event_name,event_date,location,role,event_scope,log_verified,event_id,phase,source,source_id,created_at)
      VALUES
      (1,1,'Simulation Championship','2026-01-01','Venue','SK_TK','REGIONAL',0,'event-1','P1','SIMULATION','old-1','2026-01-02'),
      (2,1,'Simulation Championship','2026-01-01','Venue','CENTER_JUDGE','REGIONAL',1,'event-1','P2','SIMULATION','old-2','2026-01-02'),
      (3,1,'Simulation Championship','2026-01-01','Venue','CORNER_JUDGE','REGIONAL',0,'event-1','P1','SIMULATION','old-3','2026-01-02'),
      (4,2,'Simulation Championship','2026-01-01','Venue','TIMEKEEPER','REGIONAL',0,'event-1','P1','SIMULATION','old-4','2026-01-02'),
      (5,2,'Simulation Championship','2026-01-01','Venue','SCOREKEEPER','REGIONAL',0,'event-1','P2','SIMULATION','old-5','2026-01-02'),
      (6,1,'Manual Championship','2026-01-01','Venue','JUDGE','REGIONAL',0,'event-1','','MANUAL',NULL,'2026-01-02')`);
    await run(db, 'PRAGMA user_version=7');
  } finally { await close(db); }

  await initializeJudgeDatabase(file);
  const upgraded = await open(file);
  try {
    const simulationRows = await all(upgraded, `SELECT judge_id,role,phase,source_id,log_verified
      FROM judge_experience WHERE source='SIMULATION' AND event_id='event-1' ORDER BY judge_id`);
    assert.deepEqual(simulationRows, [
      { judge_id: 1, role: 'CENTER_JUDGE', phase: '', source_id: 'SIM-1:event-1:CENTER_JUDGE', log_verified: 1 },
      { judge_id: 2, role: 'SK_TK', phase: '', source_id: 'SIM-2:event-1:SK_TK', log_verified: 0 }
    ]);
    assert.equal((await get(upgraded, `SELECT count(*) AS count FROM judge_experience
      WHERE source='MANUAL' AND event_id='event-1'`)).count, 1);
    await assert.rejects(run(upgraded, `INSERT INTO judge_experience
      (judge_id,event_name,event_date,role,event_scope,event_id,phase,source,source_id)
      VALUES (1,'Simulation Championship','2026-01-01','CORNER_JUDGE','REGIONAL','event-1','P1','SIMULATION','new-duplicate')`), /UNIQUE/);
    assert.equal((await get(upgraded, 'PRAGMA user_version')).user_version, 8);
  } finally { await close(upgraded); }
});
