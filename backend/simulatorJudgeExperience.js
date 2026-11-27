const { regionalDataset } = require('./judgeSimulationData');

const scopes = new Set(['REGIONAL', 'NATIONAL', 'WORLD', 'IN_HOUSE']);
const roleRanks = { JUDGE: 0, SK_TK: 1, SCOREKEEPER: 1, TIMEKEEPER: 1, CORNER_JUDGE: 2, CENTER_JUDGE: 3 };
const positionRoles = { sktk: 'SK_TK', corner: 'CORNER_JUDGE', center: 'CENTER_JUDGE' };

function canonicalizeSimulatorJudgeRecords(records) {
  const highestByJudgeAndEvent = new Map();
  for (const record of records || []) {
    const associationId = String(record.associationId || '').trim();
    const eventId = String(record.eventId || '').trim();
    const key = `${associationId.toUpperCase()}\u0000${eventId}`;
    const current = highestByJudgeAndEvent.get(key);
    if (!current || (roleRanks[record.role] ?? -1) > (roleRanks[current.role] ?? -1)) {
      highestByJudgeAndEvent.set(key, record);
    }
  }
  return [...highestByJudgeAndEvent.values()]
    .map((record) => ({
      ...record,
      phase: '',
      sourceId: `${record.associationId}:${record.eventId}:${record.role}`
    }))
    .sort((a, b) => a.associationId.localeCompare(b.associationId));
}

function buildSimulatorJudgeExperience(manifest, judgeAssignments) {
  const { runId, sourceEventName, tournamentDate } = manifest || {};
  const scope = String(manifest?.tournamentScope || 'REGIONAL').toUpperCase().replace(/-/g, '_');
  if (!/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(String(runId || '')) ||
      typeof sourceEventName !== 'string' || !sourceEventName.trim() ||
      !scopes.has(scope)) {
    throw new Error('A valid simulator run identity, event name, and event type are required to create simulated judge experience.');
  }
  const dataset = regionalDataset(tournamentDate);
  const judgeProfiles = new Map(dataset.judges.map((judge) => [judge.associationId.toUpperCase(), judge]));
  const eventName = `SIMULATED ${scope.replace(/_/g, ' ')} ${sourceEventName} ${runId}`;
  const eventId = runId;
  const roleByJudge = new Map();
  for (const phaseName of ['P1', 'P2']) {
    const phase = judgeAssignments?.phases?.[phaseName];
    if (!phase) continue;
    if (!phase.assignments || typeof phase.assignments !== 'object' || Array.isArray(phase.assignments)) {
      throw new Error(`Saved ${phaseName} judge assignments are invalid.`);
    }
    for (const [ring, assignments] of Object.entries(phase.assignments)) {
      if (!assignments || typeof assignments !== 'object' || Array.isArray(assignments)) {
        throw new Error(`Saved ${phaseName} assignments for ${ring} are invalid.`);
      }
      for (const [position, ids] of Object.entries(assignments)) {
        const role = positionRoles[position];
        if (!role || !Array.isArray(ids)) throw new Error(`Saved ${phaseName} ${position} assignments are invalid.`);
        for (const value of ids) {
          const associationId = typeof value === 'string' ? value.trim() : '';
          if (!associationId) throw new Error(`Saved ${phaseName} ${position} assignment has an invalid judge ID.`);
          const key = associationId.toUpperCase();
          const current = roleByJudge.get(key);
          if (!current || roleRanks[role] > roleRanks[current.role]) {
            roleByJudge.set(key, { associationId, role });
          }
        }
      }
    }
  }
  const records = canonicalizeSimulatorJudgeRecords([...roleByJudge.values()].map(({ associationId, role }) => {
    const judge = judgeProfiles.get(associationId.toUpperCase());
    return {
      associationId,
      judgeName: judge ? `${judge.firstName} ${judge.lastName}` : associationId,
      rank: judge?.rank || '',
      certification: judge?.certification || '',
      eventId,
      eventName,
      eventDate: tournamentDate,
      location: 'Fabricated simulation venue',
      role,
      eventScope: scope,
      phase: '',
      source: 'SIMULATION',
      sourceId: `${associationId}:${eventId}:${role}`,
      logVerified: false
    };
  }));
  return { eventId, eventName, eventDate: tournamentDate, eventScope: scope, records };
}

module.exports = { buildSimulatorJudgeExperience, canonicalizeSimulatorJudgeRecords };
