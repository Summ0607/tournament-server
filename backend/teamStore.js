const fs = require('fs');
const sqlite3 = require('sqlite3').verbose();
const { normalizeRank } = require('../db/rankNormalization');
const { ageOf } = require('../assets/division-rules');
const { compareCaptains, teamRankDivision } = require('../assets/team-rules');
const { TEAM_SIZE, buildTeamCompetitionContract, teamSparringRankDivisions } = require('./teamCompetitionContract');

function fail(message, statusCode = 400) {
  throw Object.assign(new Error(message), { statusCode });
}
function run(db, sql, params = []) {
  return new Promise((resolve, reject) => db.run(sql, params, function (error) {
    error ? reject(error) : resolve(this);
  }));
}
function all(db, sql, params = []) {
  return new Promise((resolve, reject) => db.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows)));
}
function hasSpecialNeeds(member) {
  return ['1', 'true', 'y', 'yes'].includes(String(member.specialNeeds ?? '').trim().toLowerCase());
}
function optedIn(member, discipline) {
  const field = discipline === 'TS' ? 'teamSparringOptIn' : 'teamHyungOptIn';
  return ['1', 'true', 'y', 'yes'].includes(String(member[field] ?? '').trim().toLowerCase());
}
function compareLineup(left, right) {
  const result = compareCaptains(left, right);
  return Number.isFinite(result) && result ? result : left.id - right.id;
}
function requestedTeamKey(value) {
  return String(value ?? '').trim().toLowerCase();
}

function deriveTeam(team, members, eventConfig = {}) {
  if (members.length !== TEAM_SIZE) fail(`Teams require exactly ${TEAM_SIZE} members.`);
  const prepared = members.map((member) => {
    const rank = normalizeRank(member.rank);
    if (!rank.recognized) fail(`Competitor ${member.id} has an unknown rank. Correct the roster before selecting this member.`);
    const division = teamRankDivision(rank.code);
    if (!division) fail(`Competitor ${member.id} is not eligible for Gup or Black Belt teams.`);
    const gender = String(member.gender || '').trim().toLowerCase();
    if (!['male', 'female'].includes(gender)) fail(`Competitor ${member.id} has an unknown gender. Correct the roster first.`);
    const age = ageOf(member);
    if (!Number.isInteger(age) || age < 0 || age > 120) fail(`Competitor ${member.id} has an invalid age/date of birth.`);
    if (eventConfig.date && member.ageAsOf !== eventConfig.date) {
      fail(`Competitor ${member.id} age must be calculated on the event date.`);
    }
    if (hasSpecialNeeds(member)) fail(`Competitor ${member.id} is not currently eligible for team competition.`);
    return { ...member, rank: rank.code, age, gender: gender === 'male' ? 'Male' : 'Female', division };
  });
  const divisions = new Set(prepared.map((member) => member.division));
  if (divisions.size !== 1) fail('Teams cannot mix Gup and Black Belt members.');
  if (team.discipline === 'TS' && !teamSparringRankDivisions(eventConfig.teamSparringDivisionScope)
    .includes(prepared[0].division)) {
    fail(`Team Sparring is not active for the ${prepared[0].division} division.`);
  }
  const genders = new Set(prepared.map((member) => member.gender));
  if (team.discipline === 'TS' && prepared[0].division === 'Gup' && genders.size !== 1) {
    fail('Gup Team Sparring teams must be single-gender.');
  }
  if (team.discipline === 'TS' && eventConfig.scope === 'in-house') {
    const division = prepared[0].division;
    const configuredAge = division === 'Black Belt'
      ? eventConfig.teamSparringBlackBeltMaxAge
      : eventConfig.teamSparringGupMaxAge;
    const maxAge = configuredAge === undefined ? eventConfig.teamSparringMaxAge ?? 18 : configuredAge;
    const overAgeMember = maxAge == null ? null : prepared.find((member) => member.age > maxAge);
    if (overAgeMember) fail(`Competitor ${overAgeMember.id} exceeds the In-House Team Sparring ${division} maximum age of ${maxAge}.`);
  }
  const captain = [...prepared].sort(compareLineup)[0];
  return {
    ...team,
    members: prepared,
    memberIds: prepared.map((member) => member.id),
    lineupIds: prepared.map((member) => member.id),
    captain,
    gender: genders.size === 1 ? prepared[0].gender : 'Mixed',
    division: prepared[0].division
  };
}

function createTeamStore(dbFilePath, { assertWritable = () => {}, eventConfig = {} } = {}) {
  async function access(callback, write = false) {
    if (!dbFilePath || !fs.existsSync(dbFilePath)) fail('Selected tournament database not found.', 404);
    const db = await new Promise((resolve, reject) => {
      const connection = new sqlite3.Database(dbFilePath, sqlite3.OPEN_READWRITE, (error) =>
        error ? reject(error) : resolve(connection));
    });
    let transaction = false;
    try {
      await run(db, 'PRAGMA busy_timeout = 5000');
      await run(db, 'PRAGMA foreign_keys = ON');
      await run(db, 'BEGIN IMMEDIATE');
      transaction = true;
      if (!(await all(db, "SELECT name FROM sqlite_master WHERE type='table' AND name='competitors'")).length) {
        fail('Selected tournament roster is not initialized.', 409);
      }
      await run(db, `CREATE TABLE IF NOT EXISTS teams (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
        discipline TEXT NOT NULL CHECK(discipline IN ('TS','TH')), UNIQUE(id, discipline))`);
      await run(db, `CREATE TABLE IF NOT EXISTS team_members (
        teamId INTEGER NOT NULL, discipline TEXT NOT NULL, competitorId INTEGER NOT NULL,
        lineupPosition INTEGER NOT NULL, PRIMARY KEY(teamId, competitorId),
        UNIQUE(discipline, competitorId), UNIQUE(teamId, lineupPosition),
        FOREIGN KEY(teamId, discipline) REFERENCES teams(id, discipline) ON DELETE CASCADE,
        FOREIGN KEY(competitorId) REFERENCES competitors(id) ON DELETE RESTRICT)`);
      const memberColumns = await all(db, 'PRAGMA table_info(team_members)');
      if (!memberColumns.some((column) => column.name === 'lineupPosition')) {
        await run(db, 'ALTER TABLE team_members ADD COLUMN lineupPosition INTEGER NOT NULL DEFAULT 0');
        const oldMembers = await all(db, `SELECT tm.teamId, tm.competitorId, c.rank, c.age
          FROM team_members tm LEFT JOIN competitors c ON c.id=tm.competitorId
          ORDER BY tm.teamId, tm.competitorId`);
        const byTeam = new Map();
        for (const member of oldMembers) {
          if (!byTeam.has(member.teamId)) byTeam.set(member.teamId, []);
          byTeam.get(member.teamId).push({
            ...member,
            rank: normalizeRank(member.rank).code,
            age: ageOf(member)
          });
        }
        for (const members of byTeam.values()) {
          members.sort(compareLineup);
          for (const [index, member] of members.entries()) {
            await run(db, 'UPDATE team_members SET lineupPosition=? WHERE teamId=? AND competitorId=?',
              [index + 1, member.teamId, member.competitorId]);
          }
        }
      }
      await run(db, 'CREATE UNIQUE INDEX IF NOT EXISTS idx_team_members_lineup ON team_members(teamId,lineupPosition)');
      if (write) assertWritable();
      const result = await callback(db);
      if (write) assertWritable();
      await run(db, 'COMMIT');
      transaction = false;
      return result;
    } catch (error) {
      if (transaction) await run(db, 'ROLLBACK');
      if (String(error.code).startsWith('SQLITE_CONSTRAINT') && !error.statusCode) {
        error.statusCode = 409;
        error.message = 'A competitor already belongs to another team in this discipline, or the roster changed. Reload and review members.';
      }
      throw error;
    } finally {
      await new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve()));
    }
  }

  function isEnabled(discipline) {
    return discipline === 'TS' ? eventConfig.teamSparringEnabled : eventConfig.teamHyungEnabled;
  }

  async function snapshot(db) {
    const roster = (await all(db, 'SELECT * FROM competitors ORDER BY lastName, firstName, id'))
      .map((member) => ({ ...member, rank: normalizeRank(member.rank).code, age: ageOf(member) }));
    const lookup = new Map(roster.map((row) => [row.id, row]));
    const memberships = await all(db, 'SELECT * FROM team_members ORDER BY teamId, lineupPosition, competitorId');
    const teams = (await all(db, 'SELECT * FROM teams ORDER BY name, id')).map((team) => {
      const ids = memberships.filter((row) => row.teamId === team.id).map((row) => row.competitorId);
      try {
        if (ids.some((id) => !lookup.has(id))) fail(`Stale competitor IDs: ${ids.filter((id) => !lookup.has(id)).join(', ')}`);
        return deriveTeam(team, ids.map((id) => lookup.get(id)), eventConfig);
      } catch (error) {
        return {
          ...team, memberIds: ids, lineupIds: ids,
          members: ids.map((id) => lookup.get(id) || { id, firstName: 'Missing competitor' }),
          captain: null, gender: 'Unknown', division: 'Unknown', error: error.message
        };
      }
    });
    return { roster, teams, teamCompetitionContract: buildTeamCompetitionContract(eventConfig) };
  }

  return {
    load: () => access((db) => snapshot(db)),
    buildPlan: (discipline) => access(async (db) => {
      if (!['TS', 'TH'].includes(discipline)) fail('Discipline must be TS (Team Sparring) or TH (Team Hyung).');
      if (!isEnabled(discipline)) {
        fail(`${discipline === 'TS' ? 'Team Sparring' : 'Team Hyung'} is not enabled for this event.`, 409);
      }
      const { roster, teams } = await snapshot(db);
      const requestedField = discipline === 'TS' ? 'teamSparringRequestedTeam' : 'teamHyungRequestedTeam';
      const candidates = roster.filter((member) => optedIn(member, discipline));
      const groupsByName = new Map();
      const unnamed = [];
      for (const member of candidates) {
        const name = String(member[requestedField] ?? '').trim();
        const key = requestedTeamKey(name);
        if (!key) {
          unnamed.push(member);
          continue;
        }
        if (!groupsByName.has(key)) groupsByName.set(key, { name, members: [] });
        groupsByName.get(key).members.push(member);
      }

      const existing = teams.filter((team) => team.discipline === discipline);
      const assignedIds = new Set(existing.flatMap((team) => team.memberIds));
      const groups = [];
      const issues = [];
      const alreadySaved = [];
      const addIssue = (name, members, message) => issues.push({
        name, memberIds: members.map((member) => member.id),
        members: members.map((member) => ({ id: member.id, firstName: member.firstName, lastName: member.lastName })),
        message
      });

      if (unnamed.length) {
        addIssue('No requested team name', unnamed, 'These opted-in competitors have no requested team name. Assign them to a team manually.');
      }
      for (const { name, members } of [...groupsByName.values()].sort((a, b) => a.name.localeCompare(b.name))) {
        const memberIds = members.map((member) => member.id).sort((a, b) => a - b);
        const matchingTeam = existing.find((team) => requestedTeamKey(team.name) === requestedTeamKey(name));
        if (matchingTeam) {
          const existingIds = [...matchingTeam.memberIds].sort((a, b) => a - b);
          if (!matchingTeam.error && existingIds.length === memberIds.length &&
              existingIds.every((id, index) => id === memberIds[index])) {
            alreadySaved.push({ name, teamId: matchingTeam.id });
          } else {
            addIssue(name, members, 'A saved team already uses this name with different or invalid membership. Review it manually.');
          }
          continue;
        }
        if (members.length !== TEAM_SIZE) {
          addIssue(name, members, `This requested group has ${members.length} members; teams require exactly ${TEAM_SIZE}. Resolve membership manually.`);
          continue;
        }
        if (members.some((member) => assignedIds.has(member.id))) {
          addIssue(name, members, 'One or more competitors are already assigned to a saved team in this discipline.');
          continue;
        }
        const ordered = [...members].sort(compareLineup);
        try {
          const team = deriveTeam({ name, discipline }, ordered, eventConfig);
          groups.push({
            name,
            discipline,
            memberIds: team.memberIds,
            lineupIds: team.lineupIds,
            members: team.members
          });
        } catch (error) {
          addIssue(name, members, error.message);
        }
      }
      return { discipline, groups, issues, alreadySaved };
    }),
    activationReadiness: () => access(async (db) => {
      const { roster, teams } = await snapshot(db);
      return ['TS', 'TH'].filter(isEnabled).map((discipline) => {
        const label = discipline === 'TS' ? 'Team Sparring' : 'Team Hyung';
        const optInField = discipline === 'TS' ? 'teamSparringOptIn' : 'teamHyungOptIn';
        const entrants = roster.filter((member) =>
          ['1', 'true', 'y', 'yes'].includes(String(member[optInField] ?? '').trim().toLowerCase()));
        const savedTeams = teams.filter((team) => team.discipline === discipline);
        const invalidTeams = savedTeams.filter((team) => team.error ||
          team.members.some((member) => !optedIn(member, discipline)));
        const validTeams = savedTeams.filter((team) => !invalidTeams.includes(team));
        const assigned = new Set(validTeams.flatMap((team) => team.memberIds));
        const unassigned = entrants.filter((member) => !assigned.has(member.id));
        const ready = validTeams.length > 0 && invalidTeams.length === 0 && unassigned.length === 0;
        const message = ready ? '' : !entrants.length
          ? `No competitors are registered for ${label}.`
          : invalidTeams.length
            ? `${invalidTeams.length} saved ${label} team${invalidTeams.length === 1 ? '' : 's'} need correction.`
            : unassigned.length
              ? `${unassigned.length} opted-in competitor${unassigned.length === 1 ? ' is' : 's are'} not in a valid saved ${label} team.`
              : `Save at least one valid ${label} team.`;
        return {
          key: discipline === 'TS' ? 'team-sparring' : 'team-hyung',
          label: `All ${label} registrants belong to valid saved teams`,
          ready,
          message
        };
      });
    }),
    save: (input, teamId) => access(async (db) => {
      if (teamId !== undefined && (!Number.isSafeInteger(teamId) || teamId < 1)) fail('Invalid team ID.');
      if (teamId !== undefined && !(await all(db, 'SELECT id FROM teams WHERE id=?', [teamId])).length) fail('Team not found.', 404);
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      if (!name || name.length > 100) fail('Team name is required and must be at most 100 characters.');
      if (!['TS', 'TH'].includes(input.discipline)) fail('Discipline must be TS (Team Sparring) or TH (Team Hyung).');
      if (!isEnabled(input.discipline)) fail(`${input.discipline === 'TS' ? 'Team Sparring' : 'Team Hyung'} is not enabled for this event.`, 409);
      const ids = input.memberIds;
      if (!Array.isArray(ids) || ids.length !== TEAM_SIZE ||
          ids.some((id) => !Number.isSafeInteger(id) || id < 1) || new Set(ids).size !== ids.length) {
        fail(`Select exactly ${TEAM_SIZE} distinct, valid registered competitors.`);
      }
      const data = await snapshot(db);
      const members = ids.map((id) => data.roster.find((row) => row.id === id));
      if (members.some((member) => !member)) fail('One or more selected competitors are not registered in this tournament.');
      if (members.some((member) => !member[input.discipline === 'TS' ? 'teamSparringOptIn' : 'teamHyungOptIn'])) {
        fail('Every team member must have opted in to this team discipline during registration.');
      }
      let lineupIds = input.lineupIds;
      if (lineupIds === undefined) lineupIds = [...members].sort(compareLineup).map((member) => member.id);
      if (!Array.isArray(lineupIds) || lineupIds.length !== TEAM_SIZE ||
          new Set(lineupIds).size !== TEAM_SIZE || ids.some((id) => !lineupIds.includes(id))) {
        fail('Lineup order must include each selected competitor exactly once.');
      }
      const orderedMembers = lineupIds.map((id) => members.find((member) => member.id === id));
      deriveTeam({ name, discipline: input.discipline }, orderedMembers, eventConfig);
      if (teamId === undefined) teamId = (await run(db, 'INSERT INTO teams(name, discipline) VALUES (?,?)', [name, input.discipline])).lastID;
      else {
        await run(db, 'DELETE FROM team_members WHERE teamId=?', [teamId]);
        await run(db, 'UPDATE teams SET name=?, discipline=? WHERE id=?', [name, input.discipline, teamId]);
      }
      for (const [index, id] of lineupIds.entries()) {
        await run(db, 'INSERT INTO team_members(teamId,discipline,competitorId,lineupPosition) VALUES (?,?,?,?)',
          [teamId, input.discipline, id, index + 1]);
      }
      return (await snapshot(db)).teams.find((team) => team.id === teamId);
    }, true),
    delete: (teamId) => access(async (db) => {
      if (!Number.isSafeInteger(teamId) || teamId < 1) fail('Invalid team ID.');
      if (!(await run(db, 'DELETE FROM teams WHERE id=?', [teamId])).changes) fail('Team not found.', 404);
      return { ok: true };
    }, true)
  };
}

module.exports = { createTeamStore, deriveTeam, TEAM_SIZE };
