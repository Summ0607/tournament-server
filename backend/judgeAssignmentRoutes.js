const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeJsonAtomicSync } = require('./atomicJsonFile');
const { createEventConfigStore } = require('./eventConfig');
const { assignmentCandidates } = require('./judgeAssignmentCandidates');
const { DEFAULT_JUDGE_DATABASE } = require('../db/judgeManagement');
const { requireCurrentInHouseJudgeDbApproval } = require('./inHouseJudgeDbApproval');
const { judgeRankOptions } = require('../db/judgeCertification');
const { POSITIONS, maximums, roleAllowedForDiscipline, validGupRing, autoAssign } = require('./judgeAssignmentAlgorithm');
const { buildRingId, buildRingLabel } = require('../group-server-helpers');
const phases = ['P1', 'P2'];
const fail = (message, statusCode = 400) => { throw Object.assign(new Error(message), { statusCode }); };
const emptyPhase = (discipline) => ({ discipline, rings: [], available: [], arbitrators: [], assignments: {} });
function read(file) {
  if (!fs.existsSync(file)) return {
    revision: null,
    phases: { P1: emptyPhase('black-belt'), P2: emptyPhase('gup') },
    replacementPinVerifier: null,
    approvalStatus: 'draft',
    submittedBy: null,
    submittedAt: null,
    approvedBy: null,
    approvedAt: null
  };
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!data || typeof data.revision !== 'string' || !data.phases || phases.some((phase) => !data.phases[phase])) throw new Error('Invalid saved judge assignment phases.');
  if (data.replacementPinVerifier && !validReplacementPinVerifier(data.replacementPinVerifier)) {
    throw new Error('Invalid saved event replacement PIN verifier.');
  }
  if (data.approvalStatus != null && !['pending', 'approved'].includes(data.approvalStatus)) {
    throw new Error('Invalid saved judge assignment approval status.');
  }
  return {
    ...data,
    replacementPinVerifier: data.replacementPinVerifier || null,
    approvalStatus: data.approvalStatus || 'pending',
    submittedBy: data.submittedBy || null,
    submittedAt: data.submittedAt || null,
    approvedBy: data.approvedBy || null,
    approvedAt: data.approvedAt || null
  };
}
function competitionDiscipline(judge) {
  if (!Array.isArray(judge?.sources) || !judge.sources.includes('competitor')) return '';
  const rank = String(judge.rank || '').trim().toUpperCase();
  if (/^D[1-8]$/.test(rank)) return 'black-belt';
  if (/^(?:G(?:10|[1-9])|CDB)$/.test(rank)) return 'gup';
  return '';
}
function competingInPhase(judge, phase) {
  return Boolean(competitionDiscipline(judge) && competitionDiscipline(judge) === phase.discipline);
}
function canServe(judge, phase, role, phaseName = 'P1') {
  return Boolean(roleAllowedForDiscipline(judge, phase.discipline, role, phaseName) &&
    judge?.roles[role] && !competingInPhase(judge, phase));
}
function createReplacementPinVerifier(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  const digest = crypto.createHash('sha256').update(`${salt}:${pin}`, 'utf8').digest('hex');
  return { algorithm: 'SHA-256-salted-v1', salt, digest };
}
function validReplacementPinVerifier(value) {
  return value && value.algorithm === 'SHA-256-salted-v1' &&
    /^[a-f0-9]{32}$/i.test(value.salt) && /^[a-f0-9]{64}$/i.test(value.digest);
}
function validatePhase(phase, rings, judges, requireCompleteGup = false, phaseName = 'P1') {
  if (!phase || !['black-belt', 'gup'].includes(phase.discipline)) fail('Select Black Belt or Gup for each phase.');
  const byId = new Map(judges.map((judge) => [judge.id, judge]));
  const limits = maximums(phase.discipline);
  const distinct = (list, allowed, label) => {
    if (!Array.isArray(list) || new Set(list).size !== list.length || list.some((id) => !allowed.has(id))) fail(`Invalid ${label}. Reload and correct the draft.`);
  };
  distinct(phase.rings, new Set(rings), 'rings');
  distinct(phase.available, new Set(byId.keys()), 'availability');
  for (const id of phase.available) {
    if (competingInPhase(byId.get(id), phase)) fail('An official competing in this phase cannot be marked available.');
  }
  if (!Array.isArray(phase.arbitrators)) fail('Arbitrators must be a list.');
  distinct(phase.arbitrators, new Set(phase.available), 'arbitrators');
  const used = new Set(phase.arbitrators);
  for (const id of phase.arbitrators) if (!canServe(byId.get(id), phase, 'arbitrator', phaseName)) fail('An arbitrator is not qualified or is competing in this phase.');
  if (!phase.assignments || typeof phase.assignments !== 'object' || Array.isArray(phase.assignments)) fail('Assignments are required.');
  for (const [ring, assignment] of Object.entries(phase.assignments)) {
    if (!phase.rings.includes(ring) || !assignment || Object.keys(assignment).some((role) => !POSITIONS.includes(role))) fail('Invalid ring or position.');
    for (const role of POSITIONS) {
      distinct(assignment[role], new Set(phase.available), `${role} assignments`);
      if (assignment[role].length > limits[role]) {
        fail(`Too many ${role} officials.`);
      }
      for (const id of assignment[role]) {
        if (used.has(id)) fail('An official cannot hold two positions in the same phase.');
        if (!canServe(byId.get(id), phase, role, phaseName)) fail('An assigned official is not qualified or is competing in this phase.');
        used.add(id);
      }
    }
    if (phase.discipline === 'gup') {
      if (assignment.corner.length === 3) fail('Gup rings cannot have three Corners; use two or four.');
      const hasOfficials = POSITIONS.some((role) => assignment[role].length > 0);
      if (requireCompleteGup && hasOfficials && !validGupRing(assignment)) {
        fail('Each staffed Gup ring must have one Center, either two or four Corners, and one or two SK/TKs.');
      }
    }
  }
  return structuredClone(phase);
}
function createJudgeAssignmentRouter({
  eventsRoot, judgeFile = DEFAULT_JUDGE_DATABASE, readActiveEvent = () => '', requireApproval = true,
  judgeDatabaseEnvironment = 'live', inHouseFeatureStore
}) {
  const router = express.Router();
  const { readEventConfig, configurationStatus } = createEventConfigStore(eventsRoot, { judgeDatabaseEnvironment });
  async function contextForEvent(name) {
    if (typeof name !== 'string' || !name.trim() || name !== name.trim() || /[<>:"/\\|?*\x00-\x1F]/.test(name) || ['.', '..'].includes(name)) fail('An explicit valid eventName is required.');
    const dir = path.join(eventsRoot, name), eventFile = path.join(dir, 'tournament.db');
    if (!fs.existsSync(eventFile)) fail('Tournament database not found.', 404);
    const config = readEventConfig(name);
    const eventJudgeFile = typeof judgeFile === 'function' ? judgeFile(name, config) : judgeFile;
    if (config.scope === 'in-house' && config.judgeDatabaseEnvironment !== 'simulation') {
      const featureStatus = inHouseFeatureStore?.get() || { enabled: true, approvalRequired: false };
      if (!featureStatus.enabled) fail('In-House functionality is disabled by an Administrator.', 409);
      if (!eventJudgeFile) fail('The In-House Judge DB is required for this event.', 409);
      await requireCurrentInHouseJudgeDbApproval(eventJudgeFile, featureStatus);
    }
    const candidates = await assignmentCandidates({ eventFile, judgeFile: eventJudgeFile, config });
    const sourceRevision = crypto.createHash('sha256').update(JSON.stringify([config, candidates.judgeRevision,
      candidates.volunteerRevision, candidates.sourceFingerprint])).digest('hex');
    const rings = [];
    for (let x = 0; x < config.ringConfigX; x++) for (let y = 1; y <= config.ringConfigY; y++) rings.push(buildRingLabel(String.fromCharCode(65 + x), y));
    const file = path.join(dir, 'judge-assignments.json');
    const saved = read(file);
    const approvalStale = Boolean(requireApproval && saved.approvalStatus === 'approved' &&
      saved.sourceRevision !== sourceRevision);
    return { ...saved, eventName: name, file, rings, judges: candidates.judges, sourceRevision,
      approvalRequired: requireApproval,
      approvalStatus: requireApproval ? approvalStale ? 'pending' : saved.approvalStatus : 'not-required',
      approvalStale,
      assignmentSourceRevision: saved.sourceRevision || null, asOf: config.date, ...configurationStatus(name) };
  }
  const context = (req) => contextForEvent(req.query.eventName);
  const payload = ({ file, replacementPinVerifier, ...data }) => ({
    ...data,
    judgeRanks: judgeRankOptions(),
    replacementPinConfigured: Boolean(replacementPinVerifier)
  });
  const handle = (action) => async (req, res) => {
    try { res.json(await action(req, await context(req), res)); }
    catch (error) {
      if (!error.statusCode) console.error('Judge assignments failed:', error);
      res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : 'Unable to access judge assignments. Check the server log.' });
    }
  };
  function isJudgingCoordinator(res) {
    return Boolean(res.locals.accountSession?.account?.roles?.includes('judging-coordinator'));
  }
  function writable(state, req, res) {
    if (state.configurationLocked) fail('Assignments are locked after operational use begins. Reset Run before editing.', 409);
    if (state.approvalRequired && state.approvalStatus === 'approved' && !isJudgingCoordinator(res)) {
      fail('Only a Judging Coordinator can amend approved assignments.', 403);
    }
    if (req.body?.sourceRevision !== state.sourceRevision || req.body?.revision !== state.revision) fail('Judge qualifications, event data or assignments changed. Reload before saving.', 409);
  }
  router.get('/rings/:ringId/judge-plan', async (req, res) => {
    try {
      const eventName = req.query.eventName || res.locals.tabletSession?.event || readActiveEvent();
      const state = await contextForEvent(eventName);
      const phaseName = req.query.phase;
      if (!phases.includes(phaseName)) fail('phase must be P1 or P2.');
      const ringId = String(req.params.ringId || '').trim();
      const ringLabel = state.rings.find((label) =>
        label === ringId || buildRingId(label[0], label.slice(1)) === ringId);
      if (!ringLabel) fail('Ring is not configured for this event.', 404);
      const phase = state.phases[phaseName];
      if (!phase) fail('The requested phase has no saved judge assignment.', 404);
      if (state.assignmentSourceRevision && state.assignmentSourceRevision !== state.sourceRevision) {
        fail('Judge qualifications or event data changed. Reload and save the assignment plan before using it.', 409);
      }
      if (state.approvalRequired && state.approvalStatus !== 'approved') {
        fail('Judging Coordinator approval is required before tablet judge plans can be used.', 409);
      }
      const candidates = new Map(state.judges.map((judge) => [judge.id, judge]));
      const checked = validatePhase(phase, state.rings, state.judges, false, phaseName);
      const planned = checked.rings.includes(ringLabel);
      const ids = planned ? checked.assignments[ringLabel] : null;
      if (planned && phase.discipline === 'gup' && !validGupRing(ids)) {
        fail('This Gup ring does not have a valid assignment: one Center, either two or four Corners, and one or two SK/TKs are required.', 409);
      }
      const officials = (role) => (ids?.[role] || []).map((id) => {
        const judge = candidates.get(id);
        return { associationId: judge.associationId, name: judge.name, rank: judge.rank, certification: judge.certification };
      });
      res.json({
        type: 'tournament-judge-plan',
        schemaVersion: 1,
        eventName: state.eventName,
        eventDate: state.asOf,
        ringId,
        phase: phaseName,
        assignmentRevision: state.revision,
        sourceRevision: state.sourceRevision,
        replacementPinVerifier: state.replacementPinVerifier || null,
        replacementPinConfigured: Boolean(state.replacementPinVerifier),
        assigned: planned,
        positions: Object.fromEntries(POSITIONS.map((role) => [role, officials(role)])),
        arbitrators: checked.arbitrators.map((id) => {
          const judge = candidates.get(id);
          return { associationId: judge.associationId, name: judge.name, rank: judge.rank, certification: judge.certification };
        })
      });
    } catch (error) {
      if (!error.statusCode) console.error('Judge assignment plan slice failed:', error);
      res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : 'Unable to access judge assignment plan. Check the server log.' });
    }
  });
  router.get('/judge-assignments', handle((_req, state) => payload(state)));
  router.post('/judge-assignments/auto', handle((req, state, res) => {
    writable(state, req, res);
    const phaseName = req.body.phaseName ?? 'P1';
    if (!phases.includes(phaseName)) fail('phaseName must be P1 or P2.');
    const phase = validatePhase({ ...req.body.phase, assignments: {} }, state.rings, state.judges, false, phaseName);
    const priorRoles = new Map();
    if (phaseName === 'P2') {
      const previous = validatePhase(state.phases.P1, state.rings, state.judges, false, 'P1');
      for (const assignment of Object.values(previous.assignments)) {
        for (const role of POSITIONS) {
          for (const id of assignment[role]) {
            if (!priorRoles.has(id)) priorRoles.set(id, new Set());
            priorRoles.get(id).add(role);
          }
        }
      }
    }
    const candidates = state.judges.filter((judge) => phase.available.includes(judge.id) && !phase.arbitrators.includes(judge.id))
      .map((judge) => {
        const previousRoles = priorRoles.get(judge.id) || new Set();
        const highestRole = {
          SK_TK: 'sktk',
          CORNER: 'corner',
          REGIONAL: 'center',
          INTERNATIONAL: 'center'
        }[judge.certification];
        const phaseOpportunity = phaseName !== 'P2' ? 0
          : !previousRoles.size ? 2 : highestRole && previousRoles.has(highestRole) ? 0 : 1;
        return {
          ...judge,
          phaseOpportunity,
          roles: Object.fromEntries(POSITIONS.map((role) => [role, canServe(judge, phase, role, phaseName)]))
        };
      });
    return autoAssign(candidates, phase.rings, phase.discipline);
  }));
  router.put('/judge-assignments', handle(async (req, state, res) => {
    writable(state, req, res);
    const actor = res.locals.accountSession?.account;
    if (state.approvalRequired && typeof actor?.userId !== 'string') {
      fail('Sign in with an authorized account to submit or approve assignments.', 401);
    }
    const canApprove = isJudgingCoordinator(res);
    const approvalAction = req.body.approvalAction ?? (canApprove ? 'approve' : 'submit');
    if (!['submit', 'approve'].includes(approvalAction)) fail('approvalAction must be submit or approve.');
    if (approvalAction === 'approve' && !canApprove) {
      fail('Only a Judging Coordinator can approve assignments.', 403);
    }
    if (approvalAction === 'submit' && state.approvalStatus === 'approved') {
      fail('Approved assignments must remain approved when amended.', 409);
    }
    if (!req.body.phases || Object.keys(req.body.phases).length !== 2) fail('Both phases are required.');
    if (Object.hasOwn(req.body, 'replacementPin') && typeof req.body.replacementPin !== 'string') {
      fail('The event replacement PIN must be text.');
    }
    const replacementPin = req.body.replacementPin || '';
    if (replacementPin && !/^[\x21-\x7e]{4}$/.test(replacementPin)) {
      fail('The event replacement PIN must contain exactly four visible ASCII characters.');
    }
    const approvalAt = new Date().toISOString();
    const next = { revision: crypto.randomUUID(), sourceRevision: state.sourceRevision,
      replacementPinVerifier: replacementPin ? createReplacementPinVerifier(replacementPin) : state.replacementPinVerifier,
      phases: Object.fromEntries(phases.map((phase) =>
      [phase, validatePhase(req.body.phases[phase], state.rings, state.judges, true, phase)])),
      ...(state.approvalRequired ? {
        approvalStatus: approvalAction === 'approve' ? 'approved' : 'pending',
        submittedBy: approvalAction === 'submit' ? actor.userId : state.submittedBy || actor.userId,
        submittedAt: approvalAction === 'submit' ? approvalAt : state.submittedAt || approvalAt,
        approvedBy: approvalAction === 'approve' ? actor.userId : null,
        approvedAt: approvalAction === 'approve' ? approvalAt : null
      } : {}) };
    const latest = await context(req);
    writable(latest, req, res);
    if (read(state.file).revision !== req.body.revision) fail('Assignments changed. Reload before saving.', 409);
    writeJsonAtomicSync(state.file, next);
    return payload({ ...latest, ...next, assignmentSourceRevision: next.sourceRevision, approvalStale: false });
  }));
  return router;
}
module.exports = { createJudgeAssignmentRouter, validatePhase, canServe };
