const fs = require('fs');
const path = require('path');

const { clampInt, buildRingId, buildRingLabel } = require('../../group-server-helpers');
const { divisionDurationMs } = require('../../backend/ringEstimates');
const { estimateDivisionTiming } = require('../../backend/simulatorTiming');

const MAX_LETTERS = 26;
const MAX_NUMBERS = 50;
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function createEmptyRingState(ringLabel) {
  return {
    ringLabel,
    groupDivisionNumber: '',
    queuedGroupDivisionNumbers: [],
    completedGroupDivisionNumbers: [],
    currentGroupId: '',
    queuedGroupIds: [],
    completedGroupIds: [],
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
    phaseHistory: [],
    phase: 'idle'
  };
}

function stripLegacyRingAliases(ringState) {
  if (!ringState || typeof ringState !== 'object') {
    return ringState;
  }
  const {
    currentGroupId,
    currentGroupDivisionNumber,
    phaseHistory,
    queuedGroupIds,
    completedGroupIds,
    ...rest
  } = ringState;
  return rest;
}

function normalizePhaseName(phase) {
  const normalized = String(phase || 'idle').trim().toLowerCase();
  if (!normalized) return 'idle';
  if (normalized === 'check-in') return 'setup';
  return normalized || 'idle';
}

function normalizeRingState(ringState, ringLabel) {
  const normalized = createEmptyRingState(ringLabel);
  if (!ringState || typeof ringState !== 'object') {
    return normalized;
  }
  normalized.ringLabel = ringState.ringLabel || ringLabel;
  const groupDivisionNumber = String(ringState.groupDivisionNumber || ringState.currentGroupId || '').trim();
  const queuedGroupDivisionNumbers = Array.isArray(ringState.queuedGroupDivisionNumbers) && ringState.queuedGroupDivisionNumbers.length
    ? ringState.queuedGroupDivisionNumbers
    : (Array.isArray(ringState.queuedGroupIds) ? ringState.queuedGroupIds : []);
  const completedGroupDivisionNumbers = Array.isArray(ringState.completedGroupDivisionNumbers) && ringState.completedGroupDivisionNumbers.length
    ? ringState.completedGroupDivisionNumbers
    : (Array.isArray(ringState.completedGroupIds) ? ringState.completedGroupIds : []);
  normalized.groupDivisionNumber = groupDivisionNumber;
  normalized.queuedGroupDivisionNumbers = queuedGroupDivisionNumbers;
  normalized.completedGroupDivisionNumbers = completedGroupDivisionNumbers;
  normalized.currentGroupId = groupDivisionNumber;
  normalized.queuedGroupIds = queuedGroupDivisionNumbers;
  normalized.completedGroupIds = completedGroupDivisionNumbers;
  normalized.assignmentStartedAt = groupDivisionNumber
    ? (ringState.assignmentStartedAt || ringState.phaseStartedAt || ringState.lastHeartbeatAt || '')
    : '';
  normalized.checkInCount = clampInt(ringState.checkInCount, 0, 0, 9999);
  normalized.checkInTotal = clampInt(ringState.checkInTotal, 0, 0, 9999);
  normalized.phaseCompletedCount = clampInt(ringState.phaseCompletedCount, 0, 0, 9999);
  normalized.phaseTotalCount = clampInt(ringState.phaseTotalCount, 0, 0, 9999);
  normalized.phaseProgress = clampInt(ringState.phaseProgress, 0, 0, 100);
  normalized.assistanceType = ringState.assistanceType || '';
  normalized.assistanceRequestedAt = ringState.assistanceRequestedAt || '';
  normalized.tabletLabel = ringState.tabletLabel || '';
  normalized.lastHeartbeatAt = ringState.lastHeartbeatAt || '';
  normalized.phase = normalizePhaseName(ringState.phase);
  normalized.phaseStartedAt = ringState.phaseStartedAt || (normalized.phase !== 'idle' ? normalized.lastHeartbeatAt || '' : '');
  normalized.currentPhaseStartTime = ringState.currentPhaseStartTime || normalized.phaseStartedAt || '';
  normalized.currentPhaseEndTime = typeof ringState.currentPhaseEndTime === 'string' ? ringState.currentPhaseEndTime : null;
  normalized.phaseHistory = Array.isArray(ringState.phaseHistory)
    ? ringState.phaseHistory.map((entry) => ({
      name: normalizePhaseName(entry && entry.name),
      startTime: String(entry && entry.startTime ? entry.startTime : '').trim(),
      endTime: entry && entry.endTime ? String(entry.endTime).trim() : null,
      elapsed: String(entry && entry.elapsed ? entry.elapsed : '').trim(),
      estimated: String(entry && entry.estimated ? entry.estimated : '').trim()
    })).filter((entry) => entry.name && entry.startTime)
    : [];
  return normalized;
}

function normalizeConfig(rawConfig) {
  const defaults = { letterCount: 1, numberCount: 2 };
  if (!rawConfig || typeof rawConfig !== 'object') return defaults;
  return {
    letterCount: clampInt(rawConfig.letterCount, defaults.letterCount, 0, MAX_LETTERS),
    numberCount: clampInt(rawConfig.numberCount, defaults.numberCount, 0, MAX_NUMBERS)
  };
}

function generateRings(config, existingRings = {}) {
  const rings = {};
  for (let letterIndex = 0; letterIndex < config.letterCount; letterIndex += 1) {
    const letter = LETTERS[letterIndex];
    for (let number = 1; number <= config.numberCount; number += 1) {
      const ringId = buildRingId(letter, number);
      const ringLabel = buildRingLabel(letter, number);
      rings[ringId] = normalizeRingState(existingRings[ringId], ringLabel);
    }
  }
  return rings;
}

function createDefaultAssignments() {
  const config = { letterCount: 1, numberCount: 2 };
  return {
    config,
    eventStartedAt: '',
    rings: generateRings(config)
  };
}

function ensureStateStructure(rawState, hasOperationalUse) {
  if (typeof hasOperationalUse !== 'function') {
    throw new TypeError('hasOperationalUse must be a function');
  }
  const state = rawState && typeof rawState === 'object' ? rawState : {};
  const config = normalizeConfig(state.config);
  const rings = generateRings(config, state.rings || {});
  return {
    config,
    configLockedAt: state.configLockedAt || (hasOperationalUse(state) ? new Date().toISOString() : ''),
    eventStartedAt: String(state.eventStartedAt || '').trim(),
    day2StartedAt: String(state.day2StartedAt || '').trim(),
    rings
  };
}

function getRingState(state, ringId) {
  return state.rings[ringId] || null;
}

function listAllowedRingLabels(state) {
  return Object.values(state.rings).map((ring) => ring.ringLabel);
}

function serverBaseUrlForRequest(req) {
  return `${req.protocol}://${req.get('host')}`;
}

function formatDurationMs(ms) {
  const duration = Math.max(0, Math.floor(Number(ms) || 0));
  const totalSeconds = Math.floor(duration / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function getRingStartTime(ringState, state = {}) {
  const candidates = [
    ringState.assignmentStartedAt,
    ringState.currentPhaseStartTime,
    ringState.phaseStartedAt,
    ringState.lastHeartbeatAt,
    state.eventStartedAt
  ].filter(Boolean);
  for (const candidate of candidates) {
    const parsed = Date.parse(candidate);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return '';
}

function buildPhaseEstimateMs(phaseName, currentGroup) {
  const phase = normalizePhaseName(phaseName);
  return estimateDivisionTiming(currentGroup).phaseDurationsMs[phase] || 0;
}

function buildRingEstimateMs(currentGroup) {
  return divisionDurationMs(currentGroup) || 0;
}

function buildSparringMetrics(ringState, currentGroup) {
  const timing = estimateDivisionTiming(currentGroup);
  const sparringByeCount = timing.sparringByeCount;
  const sparringActualBoutCount = timing.sparringBoutCount;
  const sparringCompletedBoutCount = normalizePhaseName(ringState.phase) === 'sparring'
    ? Math.max(0, Number.parseInt(ringState.phaseCompletedCount, 10) || 0)
    : 0;
  return {
    sparringByeCount,
    sparringActualBoutCount,
    sparringCompletedBoutCount
  };
}

function buildPhaseHistory(ringState, currentGroup) {
  const now = Date.now();
  const currentPhaseName = normalizePhaseName(ringState.phase);
  const phaseHistory = Array.isArray(ringState.phaseHistory) ? ringState.phaseHistory : [];
  const sanitized = phaseHistory
    .map((entry) => ({
      name: normalizePhaseName(entry && entry.name),
      startTime: String(entry && entry.startTime ? entry.startTime : '').trim(),
      endTime: entry && entry.endTime ? String(entry.endTime).trim() : null,
      elapsed: String(entry && entry.elapsed ? entry.elapsed : '').trim(),
      estimated: String(entry && entry.estimated ? entry.estimated : '').trim()
    }))
    .filter((entry) => entry.name && entry.startTime);

  if (currentPhaseName !== 'idle') {
    const currentStart = ringState.currentPhaseStartTime || ringState.phaseStartedAt || ringState.lastHeartbeatAt || '';
    const estimatedMs = buildPhaseEstimateMs(currentPhaseName, currentGroup);
    const elapsedMs = currentStart && Number.isFinite(Date.parse(currentStart))
      ? Math.max(0, now - Date.parse(currentStart))
      : 0;
    const currentEntry = {
      name: currentPhaseName,
      startTime: currentStart,
      endTime: ringState.currentPhaseEndTime || null,
      elapsed: formatDurationMs(elapsedMs),
      estimated: formatDurationMs(estimatedMs)
    };
    if (currentEntry.startTime) {
      const last = sanitized[sanitized.length - 1];
      if (!last || last.name !== currentEntry.name || last.startTime !== currentEntry.startTime) {
        sanitized.push(currentEntry);
      } else {
        sanitized[sanitized.length - 1] = currentEntry;
      }
    }
  }

  return sanitized;
}

function buildRingTimingData(ringState, state = {}, currentGroup) {
  const currentPhaseName = normalizePhaseName(ringState.phase);
  const currentPhaseStartTime = currentPhaseName === 'idle'
    ? ''
    : (ringState.currentPhaseStartTime || ringState.phaseStartedAt || ringState.lastHeartbeatAt || '');
  const currentPhaseEndTime = currentPhaseName === 'idle'
    ? (ringState.currentPhaseEndTime || null)
    : null;
  const currentPhaseElapsed = currentPhaseStartTime && Number.isFinite(Date.parse(currentPhaseStartTime))
    ? formatDurationMs(Date.now() - Date.parse(currentPhaseStartTime))
    : '0:00';
  const currentPhaseEstimatedMs = buildPhaseEstimateMs(currentPhaseName, currentGroup);
  const currentPhaseEstimated = formatDurationMs(currentPhaseEstimatedMs);
  const currentPhaseCompletedCount = Math.max(0, Number.parseInt(
    currentPhaseName === 'setup' ? (ringState.checkInCount ?? ringState.phaseCompletedCount) : ringState.phaseCompletedCount,
    10
  ) || 0);
  const currentPhaseTotalCount = Math.max(0, Number.parseInt(
    currentPhaseName === 'setup' ? (ringState.checkInTotal ?? ringState.phaseTotalCount) : ringState.phaseTotalCount,
    10
  ) || 0);
  const sparringMetrics = buildSparringMetrics(ringState, currentGroup);
  const ringStartTime = getRingStartTime(ringState, state);
  const ringStartMs = ringStartTime && Number.isFinite(Date.parse(ringStartTime)) ? Date.parse(ringStartTime) : 0;
  const ringElapsedMs = ringStartMs > 0 ? Math.max(0, Date.now() - ringStartMs) : 0;
  const ringElapsed = formatDurationMs(ringElapsedMs);
  const ringEstimatedMs = buildRingEstimateMs(currentGroup);
  const ringEstimated = formatDurationMs(ringEstimatedMs);
  const ringPacePercent = ringStartMs > 0 && ringEstimatedMs > 0
    ? Math.round(((ringElapsedMs - ringEstimatedMs) / ringEstimatedMs) * 100)
    : 0;

  return {
    currentPhaseName,
    currentPhaseStartTime,
    currentPhaseEndTime,
    currentPhaseElapsed,
    currentPhaseEstimated,
    currentPhaseCompletedCount,
    currentPhaseTotalCount,
    sparringByeCount: sparringMetrics.sparringByeCount,
    sparringActualBoutCount: sparringMetrics.sparringActualBoutCount,
    sparringCompletedBoutCount: sparringMetrics.sparringCompletedBoutCount,
    ringElapsed,
    ringEstimated,
    ringPacePercent,
    phaseHistory: buildPhaseHistory(ringState, currentGroup)
  };
}

function buildRingResponse(req, ringId, ringState, state = {}, loadGroup) {
  if (typeof loadGroup !== 'function') {
    throw new TypeError('loadGroup must be a function');
  }
  const normalizedRingState = normalizeRingState(ringState, ringState && ringState.ringLabel ? ringState.ringLabel : ringId);
  const queuedGroupDivisionNumbers = Array.isArray(normalizedRingState.queuedGroupDivisionNumbers) ? normalizedRingState.queuedGroupDivisionNumbers : [];
  const completedGroupDivisionNumbers = Array.isArray(normalizedRingState.completedGroupDivisionNumbers) ? normalizedRingState.completedGroupDivisionNumbers : [];
  const groupDivisionNumber = String(normalizedRingState.groupDivisionNumber || normalizedRingState.currentGroupId || '').trim();
  const currentGroup = loadGroup(groupDivisionNumber);
  const timingData = buildRingTimingData(normalizedRingState, state, currentGroup);
  return {
    ringId,
    ringLabel: normalizedRingState.ringLabel,
    serverBaseUrl: serverBaseUrlForRequest(req),
    eventStartedAt: state.eventStartedAt || '',
    groupDivisionNumber,
    queuedGroupDivisionNumbers,
    completedGroupDivisionNumbers,
    assignmentStartedAt: normalizedRingState.assignmentStartedAt,
    checkInCount: normalizedRingState.checkInCount,
    checkInTotal: normalizedRingState.checkInTotal,
    phaseCompletedCount: normalizedRingState.phaseCompletedCount,
    phaseTotalCount: normalizedRingState.phaseTotalCount,
    phaseProgress: normalizedRingState.phaseProgress,
    assistanceType: normalizedRingState.assistanceType,
    assistanceRequestedAt: normalizedRingState.assistanceRequestedAt,
    tabletLabel: normalizedRingState.tabletLabel,
    lastHeartbeatAt: normalizedRingState.lastHeartbeatAt,
    phaseStartedAt: normalizedRingState.phaseStartedAt,
    phase: normalizedRingState.phase,
    currentGroup,
    currentPhaseName: timingData.currentPhaseName,
    currentPhaseStartTime: timingData.currentPhaseStartTime,
    currentPhaseEndTime: timingData.currentPhaseEndTime,
    currentPhaseElapsed: timingData.currentPhaseElapsed,
    currentPhaseEstimated: timingData.currentPhaseEstimated,
    currentPhaseCompletedCount: timingData.currentPhaseCompletedCount,
    currentPhaseTotalCount: timingData.currentPhaseTotalCount,
    sparringByeCount: timingData.sparringByeCount,
    sparringActualBoutCount: timingData.sparringActualBoutCount,
    sparringCompletedBoutCount: timingData.sparringCompletedBoutCount,
    ringElapsed: timingData.ringElapsed,
    ringEstimated: timingData.ringEstimated,
    ringPacePercent: timingData.ringPacePercent,
    phaseHistory: timingData.phaseHistory
  };
}

function touchHeartbeat(ringState) {
  ringState.lastHeartbeatAt = new Date().toISOString();
}

function setRingPhase(ringState, phase, loadGroup) {
  const nextPhase = phase || 'idle';
  const now = new Date().toISOString();
  const currentPhase = normalizePhaseName(ringState.phase);
  const nextPhaseName = normalizePhaseName(nextPhase);

  if (currentPhase !== 'idle' && currentPhase !== nextPhaseName && ringState.currentPhaseStartTime) {
    const history = Array.isArray(ringState.phaseHistory) ? ringState.phaseHistory.slice() : [];
    const lastEntry = history.length ? history[history.length - 1] : null;
    if (lastEntry && normalizePhaseName(lastEntry.name) === currentPhase && !lastEntry.endTime) {
      const elapsed = Date.parse(now) - Date.parse(lastEntry.startTime);
      lastEntry.endTime = now;
      lastEntry.elapsed = formatDurationMs(Number.isFinite(elapsed) ? elapsed : 0);
      history[history.length - 1] = lastEntry;
    }
    ringState.phaseHistory = history;
    ringState.currentPhaseEndTime = now;
  }

  ringState.phase = nextPhaseName;
  if (nextPhaseName === 'idle') {
    ringState.phaseStartedAt = '';
    ringState.currentPhaseStartTime = '';
    ringState.currentPhaseEndTime = ringState.currentPhaseEndTime || null;
    return;
  }

  if (!ringState.currentPhaseStartTime || currentPhase !== nextPhaseName) {
    ringState.currentPhaseStartTime = now;
    ringState.currentPhaseEndTime = null;
    ringState.phaseStartedAt = now;
    const history = Array.isArray(ringState.phaseHistory) ? ringState.phaseHistory.slice() : [];
    history.push({
      name: nextPhaseName,
      startTime: now,
      endTime: null,
      elapsed: '0:00',
      estimated: formatDurationMs(buildPhaseEstimateMs(
        nextPhaseName,
        loadGroup(ringState.groupDivisionNumber || ringState.currentGroupId)
      ))
    });
    ringState.phaseHistory = history;
    return;
  }

  ringState.phaseStartedAt = ringState.currentPhaseStartTime;
}

function resetRingToScratch(ringState) {
  ringState.groupDivisionNumber = '';
  ringState.queuedGroupDivisionNumbers = [];
  ringState.completedGroupDivisionNumbers = [];
  ringState.currentGroupId = '';
  ringState.queuedGroupIds = [];
  ringState.completedGroupIds = [];
  ringState.assignmentStartedAt = '';
  ringState.checkInCount = 0;
  ringState.checkInTotal = 0;
  ringState.phaseCompletedCount = 0;
  ringState.phaseTotalCount = 0;
  ringState.phaseProgress = 0;
  ringState.assistanceType = '';
  ringState.assistanceRequestedAt = '';
  ringState.tabletLabel = '';
  ringState.lastHeartbeatAt = '';
  ringState.phaseStartedAt = '';
  ringState.currentPhaseStartTime = '';
  ringState.currentPhaseEndTime = null;
  ringState.phaseHistory = [];
  ringState.phase = 'idle';
}

function applyHeartbeatPolicy() {
  return false;
}

function resetAssignments(state) {
  state.rings = generateRings(state.config);
  state.eventStartedAt = '';
  state.day2StartedAt = '';
}

function setRingConfig(state, letterCount, numberCount) {
  state.config = normalizeConfig({ letterCount, numberCount });
  state.rings = generateRings(state.config);
  state.eventStartedAt = '';
  state.day2StartedAt = '';
}

function findGroupUsageAcrossRings(state, targetGroupId, excludedRingId = '') {
  if (!targetGroupId) return null;
  const normalizedTarget = Number.isFinite(Number.parseInt(targetGroupId, 10))
    ? String(Number.parseInt(targetGroupId, 10))
    : String(targetGroupId).trim();
  const rings = state.rings || {};
  for (const [ringId, ringState] of Object.entries(rings)) {
    if (ringId === excludedRingId) continue;
    const queue = Array.isArray(ringState.queuedGroupDivisionNumbers)
      ? ringState.queuedGroupDivisionNumbers
      : (Array.isArray(ringState.queuedGroupIds) ? ringState.queuedGroupIds : []);
    const currentGroupId = String(ringState.currentGroupDivisionNumber || ringState.currentGroupId || '').trim();
    if (currentGroupId === normalizedTarget || queue.map((value) => String(value).trim()).includes(normalizedTarget)) {
      return {
        ringId,
        ringLabel: ringState.ringLabel || ringId
      };
    }
  }
  return null;
}

function createRingStateService({
  rootAssignmentsFile,
  eventsRoot,
  readActiveEvent,
  readAssignmentState,
  hasOperationalUse,
  writeJsonAtomicSync,
  loadGroup
}) {
  if (!rootAssignmentsFile || !eventsRoot) {
    throw new TypeError('rootAssignmentsFile and eventsRoot are required');
  }
  const requiredFunctions = {
    readActiveEvent,
    readAssignmentState,
    hasOperationalUse,
    writeJsonAtomicSync,
    loadGroup
  };
  for (const [name, dependency] of Object.entries(requiredFunctions)) {
    if (typeof dependency !== 'function') {
      throw new TypeError(`${name} must be a function`);
    }
  }

  function resolveRingAssignmentsFile(eventName = readActiveEvent()) {
    const normalizedEventName = String(eventName || '').trim();
    if (!normalizedEventName) {
      return rootAssignmentsFile;
    }
    return path.join(eventsRoot, normalizedEventName, 'ring-assignments.json');
  }

  function ensureAssignmentsFile(filePath) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }

  function ensureState(rawState) {
    return ensureStateStructure(rawState, hasOperationalUse);
  }

  function readAssignmentsState(eventName = readActiveEvent()) {
    if (eventName) {
      const normalized = ensureState(readAssignmentState(eventName));
      writeAssignmentsState(normalized, eventName);
      return normalized;
    }
    const ringAssignmentsFile = resolveRingAssignmentsFile();
    if (!fs.existsSync(ringAssignmentsFile)) {
      const defaults = createDefaultAssignments();
      ensureAssignmentsFile(ringAssignmentsFile);

      if (ringAssignmentsFile !== rootAssignmentsFile && fs.existsSync(rootAssignmentsFile)) {
        const legacyRaw = JSON.parse(fs.readFileSync(rootAssignmentsFile, 'utf8'));
        const normalizedLegacy = ensureState(legacyRaw);
        fs.writeFileSync(ringAssignmentsFile, JSON.stringify(normalizedLegacy, null, 2));
        return normalizedLegacy;
      }

      fs.writeFileSync(ringAssignmentsFile, JSON.stringify(defaults, null, 2));
      return defaults;
    }
    const raw = JSON.parse(fs.readFileSync(ringAssignmentsFile, 'utf8'));
    const normalized = ensureState(raw);
    fs.writeFileSync(ringAssignmentsFile, JSON.stringify({
      ...normalized,
      rings: Object.fromEntries(
        Object.entries(normalized.rings).map(([ringId, ringState]) => [ringId, stripLegacyRingAliases(ringState)])
      )
    }, null, 2));
    return normalized;
  }

  function writeAssignmentsState(state, eventName = readActiveEvent()) {
    const ringAssignmentsFile = resolveRingAssignmentsFile(eventName);
    ensureAssignmentsFile(ringAssignmentsFile);
    if (hasOperationalUse(state) && !state.configLockedAt) state.configLockedAt = new Date().toISOString();
    writeJsonAtomicSync(ringAssignmentsFile, {
      ...state,
      rings: Object.fromEntries(
        Object.entries(state.rings || {}).map(([ringId, ringState]) => [ringId, stripLegacyRingAliases(ringState)])
      )
    });
  }

  function removeAssignmentsFile(eventName) {
    const ringAssignmentsFile = resolveRingAssignmentsFile(eventName);
    if (fs.existsSync(ringAssignmentsFile)) {
      fs.unlinkSync(ringAssignmentsFile);
    }
  }

  function writeDefaultAssignments(eventName, config) {
    const ringAssignmentsFile = resolveRingAssignmentsFile(eventName);
    ensureAssignmentsFile(ringAssignmentsFile);
    fs.writeFileSync(ringAssignmentsFile, JSON.stringify({
      config,
      eventStartedAt: '',
      rings: {}
    }, null, 2));
  }

  return {
    resolveRingAssignmentsFile,
    createEmptyRingState,
    stripLegacyRingAliases,
    normalizeRingState,
    normalizeConfig,
    generateRings,
    createDefaultAssignments,
    ensureStateStructure: ensureState,
    readAssignmentsState,
    writeAssignmentsState,
    removeAssignmentsFile,
    writeDefaultAssignments,
    getRingState,
    listAllowedRingLabels,
    serverBaseUrlForRequest,
    normalizePhaseName,
    formatDurationMs,
    buildRingResponse: (req, ringId, ringState, state = {}) =>
      buildRingResponse(req, ringId, ringState, state, loadGroup),
    touchHeartbeat,
    setRingPhase: (ringState, phase) => setRingPhase(ringState, phase, loadGroup),
    resetRingToScratch,
    applyHeartbeatPolicy,
    resetAssignments,
    setRingConfig,
    findGroupUsageAcrossRings
  };
}

module.exports = {
  createRingStateService,
  createEmptyRingState,
  stripLegacyRingAliases,
  normalizeRingState,
  normalizeConfig,
  generateRings,
  createDefaultAssignments,
  ensureStateStructure,
  getRingState,
  listAllowedRingLabels,
  normalizePhaseName,
  formatDurationMs,
  resetRingToScratch,
  resetAssignments,
  setRingConfig,
  findGroupUsageAcrossRings
};
