const sqlite3 = require('sqlite3');
const { validateExperiencePayload } = require('./judgeSimulationData');

function open(file) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(file, sqlite3.OPEN_READWRITE, (error) =>
      error ? reject(error) : resolve(db));
  });
}

function run(db, sql, params = []) {
  return new Promise((resolve, reject) => db.run(sql, params, function (error) {
    if (error) reject(error);
    else resolve({ changes: this.changes, lastID: this.lastID });
  }));
}

function get(db, sql, params = []) {
  return new Promise((resolve, reject) => db.get(sql, params, (error, row) =>
    error ? reject(error) : resolve(row)));
}

function all(db, sql, params = []) {
  return new Promise((resolve, reject) => db.all(sql, params, (error, rows) =>
    error ? reject(error) : resolve(rows)));
}

async function applySimulationExperience(file, simulation, payload) {
  const db = await open(file);
  db.configure('busyTimeout', 5000);
  let committed = false;
  try {
    await run(db, 'PRAGMA foreign_keys = ON');
    await run(db, 'BEGIN IMMEDIATE');
    const judges = await all(db, `SELECT id, association_id AS associationId, rank, certification,
      certification_expiration AS expiration, status FROM judges`);
    const validated = validateExperiencePayload(payload, simulation, judges);
    const judgesByAssociation = new Map(judges.map((judge) => [judge.associationId.toUpperCase(), judge]));
    let added = 0;
    let duplicates = 0;
    const receipts = [];

    for (const entry of validated.payload) {
      const judge = judgesByAssociation.get(entry.associationId.toUpperCase());
      if (!judge) throw new Error(`Judge ${entry.associationId} is not imported into the isolated Judge DB.`);
      let judgeAdded = 0;
      let judgeDuplicates = 0;
      for (const record of entry.records) {
        const values = [record.eventName, record.eventDate, record.location, record.role,
          record.eventScope, record.eventId, record.phase || '', 'SIMULATION', record.sourceId];
        const candidates = await all(db, `SELECT event_name,event_date,location,role,event_scope,event_id,phase,source,source_id
          FROM judge_experience WHERE judge_id = ? AND event_id = ? AND source = 'SIMULATION'`,
        [judge.id, record.eventId]);
        const existing = candidates[0];
        if (existing) {
          const existingValues = [existing.event_name, existing.event_date, existing.location, existing.role,
            existing.event_scope, existing.event_id, existing.phase, existing.source];
          if (JSON.stringify(existingValues) !== JSON.stringify(values.slice(0, 8))) {
            throw new Error('Experience identity already exists with different details.');
          }
          duplicates++;
          judgeDuplicates++;
          continue;
        }
        const [event] = await all(db, `SELECT event_name,event_date,event_scope,event_id FROM judge_experience
          WHERE event_id = ? OR (event_name = ? COLLATE NOCASE AND event_date = ?) LIMIT 1`,
        [record.eventId, record.eventName, record.eventDate]);
        if (event && event.event_id !== record.eventId) throw new Error('This event already uses a different eventId.');
        if (event && (event.event_name !== record.eventName || event.event_date !== record.eventDate ||
            event.event_scope !== record.eventScope)) {
          throw new Error('Event identity has conflicting name, date or scope.');
        }
        await run(db, `INSERT INTO judge_experience
          (judge_id,event_name,event_date,location,role,event_scope,log_verified,event_id,phase,source,source_id)
          VALUES (?,?,?,?,?,?,0,?,?,?,?)`, [judge.id, ...values]);
        added++;
        judgeAdded++;
      }
      receipts.push({ associationId: entry.associationId, added: judgeAdded, duplicates: judgeDuplicates });
    }

    if (added) await run(db, 'UPDATE judge_management_settings SET revision = revision + 1 WHERE id = 1');
    await run(db, 'COMMIT');
    committed = true;
    return {
      requestCount: validated.requestCount,
      eventId: validated.eventIdentity[0],
      eventDate: validated.eventIdentity[2],
      added,
      duplicates,
      receipts
    };
  } catch (error) {
    if (!committed) {
      try { await run(db, 'ROLLBACK'); }
      catch (rollbackError) { console.error('Unable to roll back simulated judge experience:', rollbackError); }
    }
    throw error;
  } finally {
    await new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve()));
  }
}

async function removeSimulationExperience(file, eventId) {
  const db = await open(file);
  db.configure('busyTimeout', 5000);
  let committed = false;
  try {
    await run(db, 'BEGIN IMMEDIATE');
    const entries = await all(db, `SELECT id, judge_id AS judgeId FROM judge_experience
      WHERE event_id = ? AND source = 'SIMULATION'`, [eventId]);
    if (entries.length) {
      await run(db, `DELETE FROM judge_experience WHERE event_id = ? AND source = 'SIMULATION'`, [eventId]);
      await run(db, 'UPDATE judge_management_settings SET revision = revision + 1 WHERE id = 1');
    }
    await run(db, 'COMMIT');
    committed = true;
    return { removed: entries.length, judgeCount: new Set(entries.map((entry) => entry.judgeId)).size };
  } catch (error) {
    if (!committed) {
      try { await run(db, 'ROLLBACK'); }
      catch (rollbackError) { console.error('Unable to roll back simulated judge experience removal:', rollbackError); }
    }
    throw error;
  } finally {
    await new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve()));
  }
}

module.exports = { applySimulationExperience, removeSimulationExperience };
