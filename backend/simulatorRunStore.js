const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { compareRunningOrder } = require('../assets/division-rules');
const { normalizeTournamentDays } = require('./tournamentSchedule');
const { writeJsonAtomicSync } = require('./atomicJsonFile');
const { storedAge, validDate, assertNoBirthDates } = require('./tournamentAge');
const { canonicalizeSimulatorJudgeRecords } = require('./simulatorJudgeExperience');

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function normalizeEventName(value) {
  const eventName = String(value || '').trim();
  if (!eventName || eventName === '.' || eventName === '..' ||
      path.basename(eventName) !== eventName || /[<>:"/\\|?*\x00-\x1F]/.test(eventName)) {
    const error = new Error('eventName must identify an existing event');
    error.statusCode = 400;
    throw error;
  }
  return eventName;
}

function normalizeRingConfig(config) {
  const source = config && typeof config === 'object' ? config : {};
  const letterCount = source.letterCount;
  const numberCount = source.numberCount;
  if (!Number.isInteger(letterCount) || letterCount < 1 || letterCount > 26 ||
      !Number.isInteger(numberCount) || numberCount < 1 || numberCount > 50) {
    const error = new Error('Saved ring configuration must contain valid letterCount and numberCount');
    error.statusCode = 409;
    throw error;
  }
  return { letterCount, numberCount };
}

function ringLabel(letter, number) {
  return `${letter}${number}`;
}

function ringId(letter, number) {
  return `ring-${letter.toLowerCase()}-${number}`;
}

function stringGroupNumber(value) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? String(parsed) : String(value || '').trim();
}

function assignmentGroupNumbers(ringState) {
  const current = stringGroupNumber(
    ringState && (ringState.groupDivisionNumber || ringState.currentGroupDivisionNumber || ringState.currentGroupId)
  );
  const queued = Array.isArray(ringState && ringState.queuedGroupDivisionNumbers)
    ? ringState.queuedGroupDivisionNumbers
    : Array.isArray(ringState && ringState.queuedGroupIds)
      ? ringState.queuedGroupIds
      : [];
  const completed = new Set((Array.isArray(ringState && ringState.completedGroupDivisionNumbers)
    ? ringState.completedGroupDivisionNumbers
    : Array.isArray(ringState && ringState.completedGroupIds)
      ? ringState.completedGroupIds
      : []).map(stringGroupNumber));
  return [...new Set([current, ...queued.map(stringGroupNumber)].filter(Boolean))]
    .filter((groupNumber) => !completed.has(groupNumber));
}

function completedGroupNumbersForAssignments(assignments) {
  const rings = assignments && assignments.rings && typeof assignments.rings === 'object'
    ? Object.values(assignments.rings)
    : [];
  return new Set(rings.flatMap((ring) => (
    Array.isArray(ring && ring.completedGroupDivisionNumbers)
      ? ring.completedGroupDivisionNumbers
      : Array.isArray(ring && ring.completedGroupIds) ? ring.completedGroupIds : []
  )).map(stringGroupNumber));
}

function createFreshRingState(label, groupNumbers) {
  return {
    ringLabel: label,
    groupDivisionNumber: '',
    queuedGroupDivisionNumbers: groupNumbers.slice(),
    completedGroupDivisionNumbers: [],
    assignmentStartedAt: '',
    checkInCount: 0,
    checkInTotal: 0,
    phaseCompletedCount: 0,
    phaseTotalCount: 0,
    phaseProgress: 0,
    assistanceType: '',
    assistanceRequestedAt: '',
    tabletLabel: '',
    lastHeartbeatAt: '',
    phaseStartedAt: '',
    currentPhaseStartTime: '',
    currentPhaseEndTime: null,
    phase: 'idle'
  };
}

function buildFreshAssignments(sourceAssignments, groups, tournamentDays = 1) {
  const schedule = { tournamentDays: normalizeTournamentDays(tournamentDays), day2Started: false };
  groups = groups.slice().sort(compareRunningOrder);
  const config = normalizeRingConfig(sourceAssignments && sourceAssignments.config);
  const sourceRings = sourceAssignments && sourceAssignments.rings &&
    typeof sourceAssignments.rings === 'object'
    ? sourceAssignments.rings
    : {};
  const completedGroupNumbers = completedGroupNumbersForAssignments({ rings: sourceRings });
  const groupNumbers = new Set();
  for (const group of groups) {
    const groupNumber = stringGroupNumber(group && (group.groupDivisionNumber ?? group.id ?? group.groupId));
    if (!groupNumber) {
      const error = new Error('A saved group is missing its division number');
      error.statusCode = 409;
      throw error;
    }
    if (groupNumbers.has(groupNumber)) {
      const error = new Error(`Saved groups contain duplicate division number ${groupNumber}`);
      error.statusCode = 409;
      throw error;
    }
    groupNumbers.add(groupNumber);
  }
  const rings = {};
  const assigned = new Set();
  const manualQueues = {};

  for (let letterIndex = 0; letterIndex < config.letterCount; letterIndex += 1) {
    const letter = LETTERS[letterIndex];
    for (let number = 1; number <= config.numberCount; number += 1) {
      const id = ringId(letter, number);
      const label = ringLabel(letter, number);
      const sourceRing = sourceRings[id] || sourceRings[label] || {};
      const assignedGroupDivisionNumbers = assignmentGroupNumbers(sourceRing)
        .filter((groupNumber) => !completedGroupNumbers.has(groupNumber));
      for (const groupNumber of assignedGroupDivisionNumbers) {
        if (!groupNumbers.has(groupNumber)) {
          const error = new Error(`Ring ${label} references missing saved group ${groupNumber}`);
          error.statusCode = 409;
          throw error;
        }
        if (assigned.has(groupNumber)) {
          const error = new Error(`Saved group ${groupNumber} is assigned to more than one ring`);
          error.statusCode = 409;
          throw error;
        }
        assigned.add(groupNumber);
      }
      manualQueues[id] = assignedGroupDivisionNumbers;
      rings[id] = createFreshRingState(label, []);
    }
  }
  const pendingGroupDivisionNumbers = [];
  for (const [id, groupNumbersForRing] of Object.entries(manualQueues)) {
    for (const groupNumber of groupNumbersForRing.filter((number) =>
      !rings[id].queuedGroupDivisionNumbers.includes(number))) {
      pendingGroupDivisionNumbers.push({ groupDivisionNumber: groupNumber, preferredRingId: null });
    }
  }
  const automaticGroupDivisionNumbers = [];
  for (const group of groups) {
    const groupNumber = stringGroupNumber(group && (group.groupDivisionNumber ?? group.id ?? group.groupId));
    if (completedGroupNumbers.has(groupNumber) || assigned.has(groupNumber)) continue;
    assigned.add(groupNumber);
    automaticGroupDivisionNumbers.push(groupNumber);
    pendingGroupDivisionNumbers.push({ groupDivisionNumber: groupNumber, preferredRingId: null });
  }
  const groupMap = new Map(groups.map((group) => [stringGroupNumber(group.groupDivisionNumber ?? group.id ?? group.groupId), group]));
  pendingGroupDivisionNumbers.sort((a, b) => compareRunningOrder(
    groupMap.get(a.groupDivisionNumber), groupMap.get(b.groupDivisionNumber)));
  return {
    config,
    tournamentDays: schedule.tournamentDays,
    day2StartedAt: '',
    sourceCompletedGroupDivisionNumbers: [...completedGroupNumbers],
    eventStartedAt: '',
    rings,
    pendingGroupDivisionNumbers,
    automaticGroupDivisionNumbers
  };
}

function writeJson(filePath, value) {
  assertNoBirthDates(value);
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), { encoding: 'utf8', flag: 'wx' });
}

function createSimulatorRunStore({ runsRoot }) {
  if (!runsRoot) throw new Error('runsRoot is required');

  function runDirectoryFor(runId) {
    const normalizedRunId = String(runId || '').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(normalizedRunId)) return null;
    return path.join(runsRoot, normalizedRunId);
  }

  function createRun({
    eventName: sourceEventName, groups, assignments, tournamentDate, tournamentDays = 1,
    tournamentScope = 'REGIONAL', judgeAssignments = null, now = () => new Date()
  }) {
    const eventName = normalizeEventName(sourceEventName);
    if (!Array.isArray(groups) || groups.length === 0) {
      const error = new Error(`Event has no saved groups to simulate: ${eventName}`);
      error.statusCode = 409;
      throw error;
    }
    if (!assignments || typeof assignments !== 'object' || Array.isArray(assignments)) {
      const error = new Error(`Event has no valid saved ring assignments: ${eventName}`);
      error.statusCode = 409;
      throw error;
    }
    if (typeof now !== 'function') throw new Error('now must be a function');
    const createdAt = nextCreatedAt(now());
    const runId = crypto.randomUUID();
    const runDirectory = path.join(runsRoot, runId);
    const temporaryDirectory = path.join(runsRoot, `.creating-${runId}`);
    const freshAssignments = buildFreshAssignments(assignments, groups, tournamentDays);
    const groupSnapshot = JSON.parse(JSON.stringify(groups));
    const members = groupSnapshot.flatMap((group) => group.competitors || []);
    tournamentDate = tournamentDate || members[0]?.ageAsOf;
    validDate(tournamentDate);
    for (const member of members) storedAge(member, tournamentDate);
    const assignmentSnapshot = JSON.parse(JSON.stringify(freshAssignments));
    if (judgeAssignments !== null &&
        (!judgeAssignments || typeof judgeAssignments !== 'object' || Array.isArray(judgeAssignments))) {
      throw new Error('Saved judge assignments must be an object.');
    }
    const judgeAssignmentSnapshot = judgeAssignments === null
      ? null : JSON.parse(JSON.stringify(judgeAssignments));
    const completedGroupNumbers = completedGroupNumbersForAssignments(assignments);
    const eligibleGroupCount = groupSnapshot.filter((group) =>
      !completedGroupNumbers.has(
        stringGroupNumber(group.groupDivisionNumber ?? group.id ?? group.groupId)
      )).length;
    const inputSnapshotSha256 = crypto.createHash('sha256')
      .update(JSON.stringify({
        sourceEventName: eventName,
        groups: groupSnapshot,
        assignments: assignmentSnapshot,
        judgeAssignments: judgeAssignmentSnapshot
      }))
      .digest('hex');
    const manifest = {
      schemaVersion: 1,
      runId,
      sourceEventName: eventName,
      tournamentDate,
      tournamentScope,
      createdAt,
      status: 'created',
      speed: 600,
      groupCount: groupSnapshot.length,
      ringCount: Object.keys(assignmentSnapshot.rings).length,
      inputSnapshotSha256,
      assignedGroupCount: eligibleGroupCount,
      autoAssignedGroupCount: assignmentSnapshot.automaticGroupDivisionNumbers.length
    };
    if (!manifest.assignedGroupCount) {
      const error = new Error(`Event has no incomplete saved divisions to simulate: ${eventName}`);
      error.statusCode = 409;
      throw error;
    }

    fs.mkdirSync(runsRoot, { recursive: true });
    fs.mkdirSync(temporaryDirectory);
    try {
      fs.mkdirSync(path.join(temporaryDirectory, 'results'));
      writeJson(path.join(temporaryDirectory, 'manifest.json'), manifest);
      writeJson(path.join(temporaryDirectory, 'groups.json'), groupSnapshot);
      writeJson(path.join(temporaryDirectory, 'ring-assignments.json'), assignmentSnapshot);
      writeJson(path.join(temporaryDirectory, 'initial-ring-assignments.json'), assignmentSnapshot);
      if (judgeAssignmentSnapshot) {
        writeJson(path.join(temporaryDirectory, 'judge-assignments.json'), judgeAssignmentSnapshot);
      }
      fs.renameSync(temporaryDirectory, runDirectory);
    } catch (error) {
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
      throw error;
    }
    return {
      ...manifest
    };
  }

  function getRun(runId) {
    const runDirectory = runDirectoryFor(runId);
    if (!runDirectory) return null;
    const manifestPath = path.join(runDirectory, 'manifest.json');
    if (!fs.existsSync(manifestPath)) return null;
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  }

  function nextCreatedAt(value) {
    const candidate = new Date(value).getTime();
    if (!Number.isFinite(candidate)) throw new Error('now must return a valid date');
    const newestCreatedAt = allRunManifests()
      .reduce((latest, run) => Math.max(latest, Date.parse(run.createdAt) || 0), 0);
    return new Date(Math.max(candidate, newestCreatedAt + 1)).toISOString();
  }

  function allRunManifests() {
    if (!fs.existsSync(runsRoot)) return [];
    return fs.readdirSync(runsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => getRun(entry.name))
      .filter(Boolean);
  }

  function compareChronology(left, right) {
    return String(left.tournamentDate || '').localeCompare(String(right.tournamentDate || '')) ||
      String(left.createdAt || '').localeCompare(String(right.createdAt || '')) ||
      String(left.runId).localeCompare(String(right.runId));
  }

  function isLatestRun(runId) {
    const latest = allRunManifests().sort(compareChronology).at(-1);
    return latest?.runId === String(runId);
  }

  function hasJudgeServiceRecords(run) {
    const filePath = path.join(runDirectoryFor(run.runId), 'judge-experience.json');
    if (!fs.existsSync(filePath)) return false;
    const experience = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(experience?.records) && experience.records.length > 0;
  }

  function lastCompletedRunWithJudgeService() {
    return allRunManifests()
      .filter((run) => run.status === 'complete' && hasJudgeServiceRecords(run))
      .sort(compareChronology).at(-1);
  }

  function isLastCompletedRunWithJudgeService(runId) {
    return lastCompletedRunWithJudgeService()?.runId === String(runId);
  }

  function canDeleteRun(runId) {
    const run = getRun(runId);
    if (!run) return false;
    if (run.status === 'created' && !hasJudgeServiceRecords(run)) return true;
    if (allRunManifests().some((candidate) => ['running', 'paused', 'day-break'].includes(candidate.status))) return false;
    return isLastCompletedRunWithJudgeService(runId);
  }

  function requireDeletableRun(runId) {
    if (canDeleteRun(runId)) return;
    const error = new Error('Only unstarted simulated runs or the last completed run that supplied judging service records can be deleted. Earlier service history is retained.');
    error.statusCode = 409;
    throw error;
  }

  function requireLatestRun(runId) {
    if (isLatestRun(runId)) return;
    const error = new Error('Only the latest simulated tournament by event date can be reset. Reset or remove later tournaments first.');
    error.statusCode = 409;
    throw error;
  }

  function listRuns() {
    const runs = allRunManifests();
    const hasActiveRuns = runs.some((run) => ['running', 'paused', 'day-break'].includes(run.status));
    const serviceRunIds = new Set(runs.filter(hasJudgeServiceRecords).map((run) => run.runId));
    const deletableServiceRunId = runs.filter((run) =>
      run.status === 'complete' && serviceRunIds.has(run.runId))
      .sort(compareChronology).at(-1)?.runId;
    return runs.sort((a, b) => compareChronology(b, a))
      .map(({ runId, sourceEventName, createdAt, status, speed, tournamentDate }) => ({
        runId, sourceEventName, createdAt, status, speed, tournamentDate,
        hasJudgeServiceRecords: serviceRunIds.has(runId),
        canDelete: (status === 'created' && !serviceRunIds.has(runId)) ||
          (!hasActiveRuns && runId === deletableServiceRunId)
      }));
  }

  function getRunWorkspace(runId) {
    const runDirectory = runDirectoryFor(runId);
    if (!runDirectory || !fs.existsSync(path.join(runDirectory, 'manifest.json'))) return null;
    const judgeAssignmentsPath = path.join(runDirectory, 'judge-assignments.json');
    return {
      runDirectory,
      manifest: JSON.parse(fs.readFileSync(path.join(runDirectory, 'manifest.json'), 'utf8')),
      groups: JSON.parse(fs.readFileSync(path.join(runDirectory, 'groups.json'), 'utf8')),
      assignments: JSON.parse(fs.readFileSync(path.join(runDirectory, 'ring-assignments.json'), 'utf8')),
      judgeAssignments: fs.existsSync(judgeAssignmentsPath)
        ? JSON.parse(fs.readFileSync(judgeAssignmentsPath, 'utf8')) : null
    };
  }

  function updateRun(runId, updates) {
    const workspace = getRunWorkspace(runId);
    if (!workspace) return null;
    const nextManifest = { ...workspace.manifest, ...updates };
    const manifestPath = path.join(workspace.runDirectory, 'manifest.json');
    writeJsonAtomicSync(manifestPath, nextManifest);
    return nextManifest;
  }

  function saveJudgeExperience(runId, experience) {
    const workspace = getRunWorkspace(runId);
    if (!workspace) return null;
    if (!experience || experience.eventId !== workspace.manifest.runId ||
        !Array.isArray(experience.records)) {
      throw new Error('Simulated judge experience must be scoped to its simulator run GUID.');
    }
    const normalized = {
      ...experience,
      records: canonicalizeSimulatorJudgeRecords(experience.records)
    };
    const filePath = path.join(workspace.runDirectory, 'judge-experience.json');
    writeJsonAtomicSync(filePath, normalized);
    return normalized;
  }

  function getJudgeExperience(runId) {
    const workspace = getRunWorkspace(runId);
    if (!workspace) return null;
    const filePath = path.join(workspace.runDirectory, 'judge-experience.json');
    if (!fs.existsSync(filePath)) return null;
    const experience = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const normalized = {
      ...experience,
      records: canonicalizeSimulatorJudgeRecords(experience.records)
    };
    if (JSON.stringify(normalized) !== JSON.stringify(experience)) {
      writeJsonAtomicSync(filePath, normalized);
    }
    return normalized;
  }

  function listJudgeExperience() {
    return allRunManifests()
      .filter((run) => run.status === 'complete')
      .flatMap((run) => {
        const experience = getJudgeExperience(run.runId);
        if (!experience) return [];
        return experience.records.map((record) => ({ ...record, simulatorRunId: run.runId }));
      })
      .sort((a, b) => b.eventDate.localeCompare(a.eventDate) ||
        a.associationId.localeCompare(b.associationId) || a.phase.localeCompare(b.phase));
  }

  function resetRun(runId) {
    const workspace = getRunWorkspace(runId);
    if (!workspace || workspace.manifest.runId !== String(runId)) return null;
    requireLatestRun(runId);
    const initialAssignmentsPath = path.join(workspace.runDirectory, 'initial-ring-assignments.json');
    const initialAssignments = JSON.parse(fs.readFileSync(initialAssignmentsPath, 'utf8'));
    const assignmentsPath = path.join(workspace.runDirectory, 'ring-assignments.json');
    writeJsonAtomicSync(assignmentsPath, initialAssignments);

    const resultsPath = path.join(workspace.runDirectory, 'results');
    fs.rmSync(resultsPath, { recursive: true, force: true });
    fs.mkdirSync(resultsPath);
    fs.rmSync(path.join(workspace.runDirectory, 'judge-experience.json'), { force: true });

    const resetManifest = {
      schemaVersion: workspace.manifest.schemaVersion,
      runId: workspace.manifest.runId,
      sourceEventName: workspace.manifest.sourceEventName,
      tournamentDate: workspace.manifest.tournamentDate,
      tournamentScope: workspace.manifest.tournamentScope,
      createdAt: workspace.manifest.createdAt,
      status: 'created',
      speed: workspace.manifest.speed,
      groupCount: workspace.manifest.groupCount,
      ringCount: workspace.manifest.ringCount,
      assignedGroupCount: workspace.manifest.assignedGroupCount,
      autoAssignedGroupCount: workspace.manifest.autoAssignedGroupCount || 0,
      inputSnapshotSha256: workspace.manifest.inputSnapshotSha256
    };
    const manifestPath = path.join(workspace.runDirectory, 'manifest.json');
    writeJsonAtomicSync(manifestPath, resetManifest);
    return resetManifest;
  }

  function deleteRun(runId) {
    const workspace = getRunWorkspace(runId);
    if (!workspace || workspace.manifest.runId !== String(runId)) return false;
    requireDeletableRun(runId);
    fs.rmSync(workspace.runDirectory, { recursive: true, force: false });
    return true;
  }

  return {
    createRun, getRun, listRuns, getRunWorkspace, isLatestRun, isLastCompletedRunWithJudgeService,
    canDeleteRun, updateRun,
    saveJudgeExperience, getJudgeExperience, listJudgeExperience, resetRun, deleteRun
  };
}

module.exports = {
  createSimulatorRunStore,
  normalizeEventName,
  buildFreshAssignments
};
