const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createCompetitorStore } = require('./competitorStore');
const { loadGroupsFromDatabase } = require('./savedGroupDatabase');
const { readVolunteerDirectory } = require('./volunteerStore');
const { assignmentCandidates } = require('./judgeAssignmentCandidates');
const { getJudgeDatabasePresence } = require('../db/judgeManagement');
const { inHouseJudgeDbApproval } = require('./inHouseJudgeDbApproval');
const { roleAllowedForDiscipline, validGupRing } = require('./judgeAssignmentAlgorithm');
const { partitionByIndividualAgeLimit } = require('./individualDivisionEligibility');
const { createTeamStore } = require('./teamStore');

const ASSIGNED_ROLES = ['center', 'corner', 'sktk'];
const fail = (message, statusCode = 400) => { throw Object.assign(new Error(message), { statusCode }); };

function validEventName(name) {
  return typeof name === 'string' && name.trim() === name &&
    !/[<>:"/\\|?*\x00-\x1F]/.test(name) && !['', '.', '..'].includes(name);
}

function validDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!match) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function currentJudgeAssignmentSourceRevision(config, candidates) {
  return crypto.createHash('sha256').update(JSON.stringify([
    config, candidates.judgeRevision, candidates.volunteerRevision, candidates.sourceFingerprint
  ])).digest('hex');
}

function assignedJudgeRoles(plan) {
  const assigned = [];
  for (const phaseName of ['P1', 'P2']) {
    const phase = plan?.phases?.[phaseName];
    if (!phase || !phase.assignments || typeof phase.assignments !== 'object') continue;
    for (const [ringLabel, roles] of Object.entries(phase.assignments)) {
      if (!roles || typeof roles !== 'object') continue;
      for (const role of ASSIGNED_ROLES) {
        for (const judgeId of Array.isArray(roles[role]) ? roles[role] : []) {
          assigned.push({ phaseName, ringLabel, role, judgeId });
        }
      }
    }
  }
  return assigned;
}

function phaseRingUsage(phase, candidateById, configuredRingCount) {
  const usage = { inUse: 0, partiallyStaffed: false, ready: false };
  if (!Number.isSafeInteger(configuredRingCount) || configuredRingCount < 1 ||
    !phase || !Array.isArray(phase.rings) || !phase.rings.length ||
    phase.rings.length > configuredRingCount || new Set(phase.rings).size !== phase.rings.length ||
    !Array.isArray(phase.available) || !phase.available.length ||
    !phase.available.every((id) => candidateById.has(id)) ||
    !phase.assignments || typeof phase.assignments !== 'object' || Array.isArray(phase.assignments)) return usage;
  if (Object.keys(phase.assignments).some((ring) => !phase.rings.includes(ring))) return usage;
  for (const ringLabel of phase.rings) {
    const assignment = phase.assignments[ringLabel];
    if (!assignment) continue;
    if (typeof assignment !== 'object' || Array.isArray(assignment) ||
      Object.keys(assignment).some((role) => !ASSIGNED_ROLES.includes(role)) ||
      !ASSIGNED_ROLES.every((role) => Array.isArray(assignment[role]))) {
      usage.partiallyStaffed = true;
      continue;
    }
    if (!ASSIGNED_ROLES.some((role) => assignment[role].length)) continue;
    const fullyStaffed = phase.discipline === 'gup' ? validGupRing(assignment) :
      phase.discipline === 'black-belt' && assignment.center.length === 1 &&
        assignment.corner.length === 4 && [1, 2].includes(assignment.sktk.length);
    if (fullyStaffed) usage.inUse++;
    else usage.partiallyStaffed = true;
  }
  usage.ready = !usage.partiallyStaffed && usage.inUse >= Math.ceil(configuredRingCount / 2);
  return usage;
}

async function getTournamentActivationReadiness(options) {
  return (await buildTournamentReadiness(options)).readiness;
}

function judgeDatabaseThresholds(competitorCount) {
  if (competitorCount <= 100) return { redBelow: 15, greenAt: 25 };
  if (competitorCount <= 300) return { redBelow: 42, greenAt: 56 };
  if (competitorCount <= 500) return { redBelow: 70, greenAt: 88 };
  return { redBelow: 120, greenAt: 150 };
}

function assessJudgeDatabaseReadiness(competitorCount, judgeDatabase, environment = 'live') {
  const databaseLabel = environment === 'in-house' ? 'In-House' :
    environment === 'simulation' ? 'Simulation' : 'Live';
  if (!judgeDatabase.exists) {
    return {
      state: 'red',
      activationAllowed: false,
      minimumCount: null,
      targetCount: null,
      message: `No ${databaseLabel} Judge DB was found. The Judging Coordinator must create or import it.`
    };
  }
  if (!judgeDatabase.available || !Number.isSafeInteger(judgeDatabase.count) || judgeDatabase.count < 0) {
    return {
      state: 'unavailable',
      activationAllowed: false,
      minimumCount: null,
      targetCount: null,
      message: `The ${databaseLabel} Judge DB could not be verified; activation is blocked until it can be checked.`
    };
  }
  if (judgeDatabase.count === 0) {
    return {
      state: 'red',
      activationAllowed: false,
      minimumCount: null,
      targetCount: null,
      message: `The ${databaseLabel} Judge DB is present but empty (0 judges). The Judging Coordinator must populate it.`
    };
  }
  if (environment === 'in-house') {
    return {
      state: 'green',
      activationAllowed: true,
      minimumCount: null,
      targetCount: null,
      message: `${judgeDatabase.count} judges are present in the In-House Judge DB.`
    };
  }
  if (!Number.isSafeInteger(competitorCount) || competitorCount < 1) {
    return {
      state: 'pending',
      activationAllowed: true,
      minimumCount: null,
      targetCount: null,
      message: `${judgeDatabase.count} judge records are present. Register competitors to assess the pool size.`
    };
  }
  const { redBelow, greenAt } = judgeDatabaseThresholds(competitorCount);
  if (judgeDatabase.count < redBelow) {
    return {
      state: 'red',
      activationAllowed: false,
      minimumCount: redBelow,
      targetCount: greenAt,
      message: `${judgeDatabase.count} judges for ${competitorCount} competitors is below the minimum of ${redBelow}. The Judging Coordinator must add records; activation is blocked.`
    };
  }
  if (judgeDatabase.count < greenAt) {
    return {
      state: 'yellow',
      activationAllowed: true,
      minimumCount: redBelow,
      targetCount: greenAt,
      message: `${judgeDatabase.count} judges for ${competitorCount} competitors is below the recommended ${greenAt}. This warning does not block activation.`
    };
  }
  return {
    state: 'green',
    activationAllowed: true,
    minimumCount: redBelow,
    targetCount: greenAt,
    message: `${judgeDatabase.count} judges meets the recommended ${greenAt} for ${competitorCount} competitors.`
  };
}

async function buildTournamentReadiness({
  eventsRoot, eventName, judgeFile, readEventConfig, judgeDatabaseStatus, inHouseFeatureStore
}) {
  if (!validEventName(eventName)) fail('An explicit valid eventName is required.');
  const eventDir = path.join(eventsRoot, eventName);
  const eventFile = path.join(eventDir, 'tournament.db');
  if (!fs.existsSync(eventFile)) fail('Tournament database not found.', 404);

  const config = readEventConfig(eventName);
  const [competitors, groups, volunteers, teamReadiness] = await Promise.all([
    createCompetitorStore(eventFile).loadCompetitors(),
    loadGroupsFromDatabase(eventFile),
    readVolunteerDirectory(eventFile),
    config.teamSparringEnabled || config.teamHyungEnabled
      ? createTeamStore(eventFile, { eventConfig: config }).activationReadiness()
      : []
  ]);
  const savedCompetitorIds = new Set(groups.flatMap((group) =>
    group.competitors.map((competitor) => String(competitor.id))));
  const { eligibleCompetitors } = partitionByIndividualAgeLimit(competitors, config);
  const allIndividualCompetitorsSaved = competitors.length > 0 &&
    eligibleCompetitors.every((competitor) => savedCompetitorIds.has(String(competitor.id)));

  const environment = config.judgeDatabaseEnvironment || 'live';
  const database = judgeDatabaseStatus ?? (await getJudgeDatabaseStatus(judgeFile, environment));
  const inHouseProductionEvent = config.scope === 'in-house' && environment !== 'simulation';
  const inHouseFeature = inHouseProductionEvent
    ? inHouseFeatureStore?.get() || { enabled: true, approvalRequired: false }
    : null;
  const inHouseApproval = inHouseProductionEvent
    ? await inHouseJudgeDbApproval(database.available ? judgeFile : '', undefined, inHouseFeature)
    : null;
  const databaseAvailable = database.available;
  let candidates = null;
  let judgeSourceRevision = '';
  if (databaseAvailable && validDate(config.date) &&
      (!inHouseProductionEvent || inHouseFeature.enabled)) {
    candidates = await assignmentCandidates({ eventFile, judgeFile, config });
    judgeSourceRevision = currentJudgeAssignmentSourceRevision(config, candidates);
  }
  const judgeAssignmentFile = path.join(eventDir, 'judge-assignments.json');
  const judgePlan = fs.existsSync(judgeAssignmentFile)
    ? JSON.parse(fs.readFileSync(judgeAssignmentFile, 'utf8')) : null;
  const assigned = assignedJudgeRoles(judgePlan);
  const candidateById = new Map((candidates?.judges || []).map((judge) => [judge.id, judge]));
  const assignmentPlanCurrent = Boolean(judgePlan?.revision && candidates &&
    judgePlan.sourceRevision === judgeSourceRevision);
  const ringColumns = Number(config.ringConfigX), ringRows = Number(config.ringConfigY);
  const configuredRingCount = Number.isSafeInteger(ringColumns) && Number.isSafeInteger(ringRows)
    ? ringColumns * ringRows : 0;
  const phaseUsage = Object.fromEntries(['P1', 'P2'].map((phaseName) => [
    phaseName, phaseRingUsage(judgePlan?.phases?.[phaseName], candidateById, configuredRingCount)
  ]));
  const bothPhasesReady = assignmentPlanCurrent && phaseUsage.P1.ready && phaseUsage.P2.ready;
  const allAssignedJudgesValidated = bothPhasesReady && assigned.length > 0 && assigned.every(({ phaseName, judgeId, role }) => {
    const judge = candidateById.get(judgeId);
    const phase = judgePlan?.phases?.[phaseName];
    return Boolean(judge && phase && roleAllowedForDiscipline(judge, phase.discipline, role, phaseName) &&
      judge.roles?.[role] && !judge.qualificationIssue);
  });
  const minimumRingsInUse = configuredRingCount > 0 ? Math.ceil(configuredRingCount / 2) : 0;
  const ringUsageMessage = configuredRingCount < 1
    ? 'Configure the event ring layout before assigning judges.'
    : phaseUsage.P1.inUse < configuredRingCount || phaseUsage.P2.inUse < configuredRingCount
      ? `P1 ${phaseUsage.P1.inUse}/${configuredRingCount} rings in use; P2 ${phaseUsage.P2.inUse}/${configuredRingCount} rings in use. At least ${minimumRingsInUse} must be fully staffed in each phase.${phaseUsage.P1.partiallyStaffed || phaseUsage.P2.partiallyStaffed ? ' Complete or clear partially staffed rings.' : ''}`
      : '';
  const hasValidatedJudgingVolunteer = Boolean(candidates?.judges.some((judge) =>
    judge.sources.includes('volunteer') && Object.values(judge.roles).some(Boolean) && !judge.qualificationIssue));
  const approvalCurrent = Boolean(candidates && judgePlan && judgePlan.approvalStatus === 'approved' &&
    judgePlan.sourceRevision === judgeSourceRevision && judgePlan.approvedBy &&
    Number.isFinite(Date.parse(judgePlan.approvedAt)));

  const readiness = [
      { key: 'competitors', label: 'At least one competitor is registered', ready: competitors.length > 0 },
      { key: 'saved-divisions', label: 'Every Individual-eligible competitor is assigned to a saved division', ready: allIndividualCompetitorsSaved },
      ...teamReadiness,
      { key: 'volunteers', label: 'At least one volunteer is registered', ready: volunteers.volunteers.length > 0 },
      { key: 'validated-judging-volunteer', label: 'At least one Judging volunteer is validated against the Judge DB', ready: hasValidatedJudgingVolunteer },
      { key: 'assigned-ring-judges', label: 'At least half of configured rings are fully staffed in both phases', ready: allAssignedJudgesValidated, message: ringUsageMessage },
      { key: 'judge-approval', label: 'The current judge assignment schedule is approved by a Judging Coordinator', ready: approvalCurrent }
    ];
  if (inHouseProductionEvent) {
    readiness.splice(3, 0, {
      key: 'in-house-functionality-enabled',
      label: 'In-House functionality is enabled by an Administrator',
      ready: inHouseFeature.enabled,
      message: inHouseFeature.enabled ? '' : inHouseApproval.message
    });
    readiness.splice(3, 0, {
      key: 'in-house-judge-database-approval',
      label: 'Shared In-House Judge DB roster is approved',
      ready: inHouseFeature.enabled && inHouseApproval.approved,
      message: inHouseApproval.message
    });
  }
  return {
    readiness,
    competitorCount: competitors.length,
    judgeDatabaseAssessment: assessJudgeDatabaseReadiness(competitors.length, database, environment),
    judgeDatabaseApproval: inHouseApproval,
    inHouseFeature
  };
}

async function getJudgeDatabaseStatus(judgeFile, environment = 'live') {
  const databaseLabel = environment === 'in-house' ? 'In-House' :
    environment === 'simulation' ? 'Simulation' : 'Live';
  try {
    const presence = await getJudgeDatabasePresence(judgeFile);
    if (!presence.exists) {
      return {
        exists: false,
        available: false,
        count: null,
        message: `The ${databaseLabel} Judge DB was not found in the Event Management System.`
      };
    }
    return {
      ...presence,
      available: true,
      message: `The ${databaseLabel} Judge DB is present and verified in the Event Management System.`
    };
  } catch (error) {
    const exists = fs.existsSync(judgeFile);
    return {
      exists,
      available: false,
      count: null,
      message: `The ${databaseLabel} Judge DB file is present in the Event Management System, but verification failed: ${error.message}`
    };
  }
}

async function getTournamentReadinessSnapshot(options) {
  const config = options.readEventConfig(options.eventName);
  const judgeDatabase = await getJudgeDatabaseStatus(options.judgeFile, config.judgeDatabaseEnvironment || 'live');
  const { readiness, competitorCount, judgeDatabaseAssessment, judgeDatabaseApproval, inHouseFeature } = await buildTournamentReadiness({
    ...options,
    judgeDatabaseStatus: judgeDatabase
  });
  return { readiness, competitorCount, judgeDatabaseAssessment, judgeDatabase, judgeDatabaseApproval, inHouseFeature };
}

module.exports = {
  getJudgeDatabaseStatus,
  assessJudgeDatabaseReadiness,
  getTournamentActivationReadiness,
  getTournamentReadinessSnapshot
};
