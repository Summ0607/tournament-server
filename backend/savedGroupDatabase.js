const fs = require('node:fs');
const sqlite3 = require('sqlite3');

function groupRowsToGroups(rows) {
  const groupsByKey = new Map();
  for (const row of rows) {
    const groupDivisionNumber = Number.parseInt(row.groupDivisionNumber, 10);
    const key = Number.isFinite(groupDivisionNumber)
      ? `num-${groupDivisionNumber}`
      : `id-${String(row.groupDivisionId || '').trim()}`;
    if (!groupsByKey.has(key)) {
      const legacyId = String(row.groupDivisionId || '').trim();
      const displayNumber = Number.isFinite(groupDivisionNumber) ? groupDivisionNumber : null;
      groupsByKey.set(key, {
        groupId: displayNumber != null ? `group-${displayNumber}` : String(legacyId || `group-${groupsByKey.size + 1}`),
        id: displayNumber != null ? String(displayNumber) : String(legacyId || `group-${groupsByKey.size + 1}`),
        name: String(row.groupDivisionName || (displayNumber != null ? `Division ${displayNumber}` : legacyId || `Group ${groupsByKey.size + 1}`)),
        groupDivisionNumber: displayNumber != null ? displayNumber : undefined,
        competitors: []
      });
    }

    const group = groupsByKey.get(key);
    group.competitors.push({
      ...row,
      id: String(row.id),
      firstName: row.firstName || '',
      lastName: row.lastName || '',
      fullName: [row.firstName, row.lastName].filter(Boolean).join(' ') || '',
      gender: row.gender || 'Unknown',
      rank: row.rank || '',
      age: row.age
    });
  }

  return Array.from(groupsByKey.values()).map((group) => ({
    ...group,
    competitors: group.competitors.sort((a, b) => {
      const aDivision = Number.parseInt(a.competitionDivisionNumber, 10);
      const bDivision = Number.parseInt(b.competitionDivisionNumber, 10);
      if (Number.isFinite(aDivision) && Number.isFinite(bDivision) && aDivision !== bDivision) {
        return aDivision - bDivision;
      }
      return Number.parseInt(a.id, 10) - Number.parseInt(b.id, 10);
    })
  }));
}

async function loadGroupsFromDatabase(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return [];

  const db = new sqlite3.Database(dbPath, sqlite3.OPEN_READONLY);
  try {
    const rows = await new Promise((resolve, reject) => {
      db.all('SELECT * FROM competitors WHERE groupDivisionNumber IS NOT NULL ORDER BY groupDivisionNumber ASC, competitionDivisionNumber ASC, id ASC',
        (error, result) => error ? reject(error) : resolve(result || []));
    });
    return groupRowsToGroups(rows);
  } finally {
    await new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve()));
  }
}

module.exports = { groupRowsToGroups, loadGroupsFromDatabase };
