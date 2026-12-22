const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const { DEFAULT_VOLUNTEER_TYPES } = require('./volunteerTypes');
const { normalizeRank, isCanonicalRank } = require('./rankNormalization');

const DEFAULT_DB_PATH = path.join(__dirname, 'tournament.db');

function ensureCompetitorColumns(db) {
  return new Promise((resolve, reject) => {
    db.all('PRAGMA table_info(competitors)', (infoErr, rows) => {
      if (infoErr) {
        reject(infoErr);
        return;
      }

      const existingColumns = new Set((rows || []).map((row) => row.name));
      const columnsToAdd = [
        ['age', 'INTEGER'],
        ['ageAsOf', 'TEXT'],
        ['personId', 'TEXT REFERENCES event_people(id)'],
        ['groupDivisionId', 'TEXT'],
        ['groupDivisionName', 'TEXT'],
        ['groupDivisionNumber', 'INTEGER'],
        ['competitionDivisionNumber', 'INTEGER'],
        ['individualCompetitionOptIn', 'INTEGER NOT NULL DEFAULT 1'],
        ['teamSparringOptIn', 'INTEGER NOT NULL DEFAULT 0'],
        ['teamSparringRequestedTeam', "TEXT NOT NULL DEFAULT ''"],
        ['teamHyungOptIn', 'INTEGER NOT NULL DEFAULT 0'],
        ['teamHyungRequestedTeam', "TEXT NOT NULL DEFAULT ''"]
      ];

      const missingColumns = columnsToAdd.filter(([columnName]) => !existingColumns.has(columnName));

      const addNext = (index) => {
        if (index >= missingColumns.length) {
          resolve();
          return;
        }

        const [columnName, columnType] = missingColumns[index];
        db.run(`ALTER TABLE competitors ADD COLUMN ${columnName} ${columnType}`, (alterErr) => {
          if (alterErr) {
            reject(alterErr);
            return;
          }
          addNext(index + 1);
        });
      };

      addNext(0);
    });
  });
}

function ensureCompetitorIndexes(db) {
  return new Promise((resolve, reject) => {
    const statements = [
      'CREATE INDEX IF NOT EXISTS idx_competitors_first_name ON competitors(firstName)',
      'CREATE INDEX IF NOT EXISTS idx_competitors_last_name ON competitors(lastName)',
      'CREATE INDEX IF NOT EXISTS idx_competitors_association_number ON competitors(associationNumber)',
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_competitors_person_id ON competitors(personId) WHERE personId IS NOT NULL',
      'CREATE INDEX IF NOT EXISTS idx_competitors_group_division_number ON competitors(groupDivisionNumber)',
      'CREATE INDEX IF NOT EXISTS idx_competitors_group_division_id ON competitors(groupDivisionId)',
      'CREATE INDEX IF NOT EXISTS idx_competitors_rank ON competitors(rank)'
    ];

    const runNext = (index) => {
      if (index >= statements.length) {
        resolve();
        return;
      }

      db.run(statements[index], (err) => {
        if (err) {
          reject(err);
          return;
        }
        runNext(index + 1);
      });
    };

    runNext(0);
  });
}

function normalizeExistingRanks(db) {
  return new Promise((resolve, reject) => {
    db.all('SELECT id, rank FROM competitors', (selectErr, rows) => {
      if (selectErr) {
        reject(selectErr);
        return;
      }

      const updates = [];
      for (const row of rows || []) {
        const current = row.rank === null || row.rank === undefined ? '' : String(row.rank);
        if (isCanonicalRank(current)) continue;
        const result = normalizeRank(current);
        if (result.recognized) {
          updates.push([result.code, row.id]);
        } else if (current.trim()) {
          console.warn(`[db-init] Competitor ${row.id} has unrecognized rank "${current}" (${result.reason}); left unchanged for review.`);
        }
      }

      const updateNext = (index) => {
        if (index >= updates.length) {
          resolve(updates.length);
          return;
        }
        db.run('UPDATE competitors SET rank = ? WHERE id = ?', updates[index], (updateErr) => {
          if (updateErr) {
            reject(updateErr);
            return;
          }
          updateNext(index + 1);
        });
      };

      updateNext(0);
    });
  });
}

function run(db, sql, params = []) {
  return new Promise((resolve, reject) => db.run(sql, params, (error) => error ? reject(error) : resolve()));
}

async function ensureVolunteerTables(db) {
  await run(db, `CREATE TABLE IF NOT EXISTS volunteer_types (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE
  )`);
  await run(db, `CREATE TABLE IF NOT EXISTS volunteers (
    id TEXT PRIMARY KEY,
    person_id TEXT REFERENCES event_people(id),
    first_name TEXT NOT NULL,
    last_name TEXT NOT NULL,
    association_id TEXT NOT NULL DEFAULT '',
    school TEXT NOT NULL,
    rank TEXT NOT NULL,
    certification TEXT NOT NULL DEFAULT 'UNKNOWN',
    primary_type TEXT NOT NULL REFERENCES volunteer_types(id),
    secondary_type TEXT REFERENCES volunteer_types(id),
    age INTEGER NOT NULL,
    age_as_of TEXT NOT NULL,
    parent_name TEXT NOT NULL DEFAULT '',
    contact_number TEXT NOT NULL DEFAULT '',
    gender TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL DEFAULT ''
  )`);
  await run(db, `CREATE UNIQUE INDEX IF NOT EXISTS idx_volunteers_association_id
    ON volunteers(UPPER(association_id)) WHERE association_id <> ''`);
  await run(db, `CREATE UNIQUE INDEX IF NOT EXISTS idx_volunteers_person_id
    ON volunteers(person_id) WHERE person_id IS NOT NULL`);
  await run(db, `CREATE TABLE IF NOT EXISTS volunteer_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision TEXT
  )`);
  await run(db, 'INSERT OR IGNORE INTO volunteer_settings (id, revision) VALUES (1, NULL)');
  for (const type of DEFAULT_VOLUNTEER_TYPES) {
    await run(db, 'INSERT OR IGNORE INTO volunteer_types (id, name) VALUES (?, ?)', type);
  }
}

function initializeDatabase(targetDbPath = DEFAULT_DB_PATH) {
  const directory = path.dirname(targetDbPath);
  if (!fs.existsSync(directory)) {
    fs.mkdirSync(directory, { recursive: true });
  }

  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(targetDbPath, (openErr) => {
      if (openErr) {
        reject(openErr);
        return;
      }

      db.serialize(() => {
        db.run(`
          CREATE TABLE IF NOT EXISTS competitors (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            firstName TEXT,
            lastName TEXT,
            parentFirstName TEXT,
            parentLastName TEXT,
            email TEXT,
            phone TEXT,
            age INTEGER,
            ageAsOf TEXT,
            associationNumber TEXT,
            gender TEXT,
            rank TEXT,
            studio TEXT,
            specialNeeds INTEGER,
            height INTEGER,

            weaponsDivision TEXT DEFAULT 'unassigned',
            hyungsDivision TEXT DEFAULT 'unassigned',
            sparringDivision TEXT DEFAULT 'unassigned',
            ringAssignment TEXT DEFAULT 'unassigned',
            groupDivisionId TEXT,
            groupDivisionName TEXT,
            groupDivisionNumber INTEGER,
            competitionDivisionNumber INTEGER,
            individualCompetitionOptIn INTEGER NOT NULL DEFAULT 1,
            teamSparringOptIn INTEGER NOT NULL DEFAULT 0,
            teamSparringRequestedTeam TEXT NOT NULL DEFAULT '',
            teamHyungOptIn INTEGER NOT NULL DEFAULT 0,
            teamHyungRequestedTeam TEXT NOT NULL DEFAULT '',
            personId TEXT REFERENCES event_people(id)
          )
        `, (createErr) => {
          if (createErr) {
            db.close();
            reject(createErr);
            return;
          }

          db.run(`CREATE TABLE IF NOT EXISTS event_people (
            id TEXT PRIMARY KEY,
            association_id TEXT NOT NULL COLLATE NOCASE UNIQUE,
            first_name TEXT NOT NULL,
            last_name TEXT NOT NULL
          )`, (peopleError) => {
          if (peopleError) {
            db.close();
            reject(peopleError);
            return;
          }
          ensureCompetitorColumns(db).then(() => {
            ensureCompetitorIndexes(db).then(() => normalizeExistingRanks(db)).then(() => ensureVolunteerTables(db)).then(() => {
              db.close((closeErr) => {
                if (closeErr) {
                  reject(closeErr);
                  return;
                }
                resolve(targetDbPath);
              });
            }).catch((indexErr) => {
              db.close(() => {
                reject(indexErr);
              });
            });
          }).catch((migrationErr) => {
            db.close(() => {
              reject(migrationErr);
            });
          });
          });
        });
      });
    });
  });
}

if (require.main === module) {
  initializeDatabase().catch((err) => {
    console.error('Failed to initialize default tournament database:', err);
    process.exitCode = 1;
  });
}

module.exports = initializeDatabase;