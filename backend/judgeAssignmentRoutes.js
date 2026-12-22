const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const csv = require('csv-parser');
const { Readable } = require('node:stream');
const { writeJsonAtomicSync } = require('./atomicJsonFile');
const { createEventConfigStore } = require('./eventConfig');
const { assignmentCandidates } = require('./judgeAssignmentCandidates');
const { DEFAULT_JUDGE_DATABASE } = require('../db/judgeManagement');
const { requireCurrentInHouseJudgeDbApproval } = require('./inHouseJudgeDbApproval');
const { judgeRankOptions } = require('../db/judgeCertification');
const { POSITIONS, maximums, roleAllowedForDiscipline, validGupRing, autoAssign } = require('./judgeAssignmentAlgorithm');
const { buildRingId, buildRingLabel } = require('../group-server-helpers');
const phases = ['P1', 'P2'];
const reviewCsvHeaders = [
  'Event Name', 'Candidate Revision', 'Assignment Revision', 'Association ID', 'Name', 'Rank',
  'Certification', 'Source', 'Eligible Roles', 'Qualification Warnings', 'P1 Priority',
  'P1 Availability', 'P2 Priority', 'P2 Availability', 'Coordinator Notes'
];
const reviewPhases = ['P1', 'P2'];
const fail = (message, statusCode = 400) => { throw Object.assign(new Error(message), { statusCode }); };
const emptyPhase = (discipline) => ({ discipline, rings: [], available: [], arbitrators: [], assignments: {} });
function parseReviewCsv(text) {
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text, 'utf8') > 2 * 1024 * 1024) {
    return Promise.reject(Object.assign(new Error('Choose a nonempty review CSV no larger than 2 MB.'), { statusCode: 400 }));
  }
  return new Promise((resolve, reject) => {
    const rows = [];
    let headerError = null;
    const parser = csv({
      strict: true,
      maxRowBytes: 50 * 1024,
      mapHeaders: ({ header }) => header?.replace(/^\uFEFF/, '').trim()
    });
    parser.on('headers', (headers) => {
      const duplicates = headers.filter((header, index) => headers.indexOf(header) !== index);
      const missing = reviewCsvHeaders.filter((header) => !headers.includes(header));
      if (duplicates.length) headerError = `Review CSV contains duplicate column "${duplicates[0]}".`;
      else if (missing.length) headerError = `Review CSV is missing required columns: ${missing.join(', ')}.`;
      if (headerError) parser.destroy(new Error(headerError));
    });
    parser.on('data', (row) => rows.push(row));
    parser.on('error', (error) => reject(Object.assign(error, { statusCode: 400 })));
    parser.on('end', () => headerError
      ? reject(Object.assign(new Error(headerError), { statusCode: 400 }))
      : resolve(rows));
    Readable.from([text]).pipe(parser);
  });
}
function validateReviewFeedback(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('Saved judge review feedback is invalid.');
  const seen = new Set();
  return value.map((entry) => {
    if (!entry || typeof entry.associationId !== 'string' || !entry.associationId.trim() ||
        typeof entry.notes !== 'string' || entry.notes.length > 2000 ||
        !entry.priorityOrder || typeof entry.priorityOrder !== 'object' || Array.isArray(entry.priorityOrder)) {
      throw new Error('Saved judge review feedback is invalid.');
    }
    const associationId = entry.associationId.trim().toUpperCase();
    if (seen.has(associationId)) throw new Error('Saved judge review feedback contains duplicate identities.');
    seen.add(associationId);
    const priorityOrder = {};
    for (const phase of reviewPhases) {
      const rank = entry.priorityOrder[phase] ?? null;
      if (rank !== null && (!Number.isSafeInteger(rank) || rank < 1 || rank > 1_000_000)) {
        throw new Error('Saved judge review priority is invalid.');
      }
      priorityOrder[phase] = rank;
    }
    return { associationId, priorityOrder, notes: entry.notes };
  });
}
function read(file) {
  if (!fs.existsSync(file)) return {
    revision: null,
    phases: { P1: emptyPhase('black-belt'), P2: emptyPhase('gup') },
    reviewFeedback: [],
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
    reviewFeedback: validateReviewFeedback(data.reviewFeedback),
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
  if (judge.individualCompetitionOptIn === 0 || judge.individualCompetitionOptIn === false ||
      judge.individualCompetitionOptIn === '0') return '';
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
    const feedbackById = new Map(saved.reviewFeedback.map((entry) => [entry.associationId, entry]));
    const judgesWithFeedback = candidates.judges.map((judge) => {
      const feedback = feedbackById.get(judge.associationId.toUpperCase());
      return { ...judge,
        reviewPriorities: { P1: feedback?.priorityOrder.P1 ?? null, P2: feedback?.priorityOrder.P2 ?? null },
        coordinatorNotes: feedback?.notes || ''
      };
    });
    return { ...saved, eventName: name, file, rings, judges: judgesWithFeedback, sourceRevision,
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
  function canApproveAssignments(res) {
    const roles = res.locals.accountSession?.account?.roles || [];
    return roles.includes('administrator') || roles.includes('judging-coordinator');
  }
  function writable(state, req, res) {
    if (state.configurationLocked) fail('Assignments are locked after operational use begins. Reset Run before editing.', 409);
    if (state.approvalRequired && state.approvalStatus === 'approved' && !canApproveAssignments(res)) {
      fail('Only an Administrator or Judging Coordinator can amend approved assignments.', 403);
    }
    if (req.body?.sourceRevision !== state.sourceRevision || req.body?.revision !== state.revision) fail('Judge qualifications, event data or assignments changed. Reload before saving.', 409);
  }
  async function prepareReviewImport(state, csvText) {
    const rows = await parseReviewCsv(csvText);
    if (!rows.length) fail('Review CSV has no judge rows.');
    const unescapeCsvCell = (value) => String(value || '').replace(/^'(?=[=+\-@])/, '');
    const candidateRevision = String(rows[0]['Candidate Revision'] || '').trim();
    const assignmentRevisionText = String(rows[0]['Assignment Revision'] || '').trim();
    const expectedAssignmentRevision = state.revision || '';
    const assignmentRevision = assignmentRevisionText || null;
    if (rows.some((row) => unescapeCsvCell(row['Event Name']).trim() !== state.eventName)) {
      fail('Review CSV belongs to a different event. Export the selected event again.', 409);
    }
    if (rows.some((row) => String(row['Candidate Revision'] || '').trim() !== candidateRevision ||
        String(row['Assignment Revision'] || '').trim() !== assignmentRevisionText)) {
      fail('Review CSV contains mixed export revisions. Use one unchanged export.', 400);
    }
    if (candidateRevision !== state.sourceRevision || assignmentRevisionText !== expectedAssignmentRevision) {
      fail('The event candidate list or assignment plan changed after export. Export a fresh review CSV.', 409);
    }
    const byAssociationId = new Map(state.judges.map((judge) =>
      [judge.associationId.toUpperCase(), judge]));
    const updates = [], unmatched = [], conflicts = [];
    const seen = new Set();
    const parsePriority = (value, label) => {
      const text = String(value || '').trim();
      if (!text) return null;
      const priority = Number(text);
      if (!Number.isSafeInteger(priority) || priority < 1 || priority > 1_000_000) {
        fail(`${label} must be a whole-number rank from 1 to 1000000, or blank.`);
      }
      return priority;
    };
    const parseAvailability = (value, label) => {
      const text = String(value || '').trim().toLowerCase();
      if (!text) return null;
      if (['available', 'yes', 'y'].includes(text)) return true;
      if (['unconfirmed', 'unavailable', 'not available', 'no', 'n'].includes(text)) return false;
      fail(`${label} must be Available, Unconfirmed, or blank.`);
    };
    for (const [index, row] of rows.entries()) {
      const rawAssociationId = String(row['Association ID'] || '').trim();
      const directId = rawAssociationId.toUpperCase();
      const apostropheId = rawAssociationId.startsWith("'") ? rawAssociationId.slice(1).toUpperCase() : '';
      const associationId = byAssociationId.has(directId) ? directId
        : byAssociationId.has(apostropheId) ? apostropheId
          : unescapeCsvCell(rawAssociationId).trim().toUpperCase();
      if (!associationId) fail(`Review CSV row ${index + 2} is missing an Association ID.`);
      if (seen.has(associationId)) fail(`Review CSV contains duplicate Association ID ${associationId}.`);
      seen.add(associationId);
      const judge = byAssociationId.get(associationId);
      if (!judge) { unmatched.push(associationId); continue; }
      const mismatches = [];
      for (const [header, expected] of [
        ['Name', judge.name], ['Rank', judge.rank], ['Certification', judge.certification],
        ['Source', judge.sources.join('; ')],
        ['Eligible Roles', Object.entries(judge.roles).filter(([, eligible]) => eligible).map(([role]) => role).join('; ')],
        ['Qualification Warnings', judge.qualificationIssue || '']
      ]) {
        if (unescapeCsvCell(row[header]).trim() !== String(expected || '').trim()) mismatches.push(header);
      }
      if (mismatches.length) {
        conflicts.push({ associationId, fields: mismatches });
        continue;
      }
      updates.push({
        associationId,
        p1Priority: parsePriority(row['P1 Priority'], 'P1 Priority'),
        p2Priority: parsePriority(row['P2 Priority'], 'P2 Priority'),
        p1Available: parseAvailability(row['P1 Availability'], 'P1 Availability'),
        p2Available: parseAvailability(row['P2 Availability'], 'P2 Availability'),
        notes: unescapeCsvCell(row['Coordinator Notes']).slice(0, 2000)
      });
    }
    const feedbackById = new Map(state.reviewFeedback.map((entry) =>
      [entry.associationId, structuredClone(entry)]));
    const nextPhases = structuredClone(state.phases);
    let priorityChanges = 0, availabilityChanges = 0, notesChanges = 0;
    let removedAssignments = 0, removedArbitrators = 0, changedRows = 0;
    for (const update of updates) {
      const judge = byAssociationId.get(update.associationId);
      const feedback = feedbackById.get(update.associationId) || {
        associationId: judge.associationId, priorityOrder: { P1: null, P2: null }, notes: ''
      };
      let rowChanged = false;
      for (const phaseName of reviewPhases) {
        const key = phaseName === 'P1' ? 'p1Priority' : 'p2Priority';
        const nextPriority = update[key];
        if (feedback.priorityOrder[phaseName] !== nextPriority) {
          feedback.priorityOrder[phaseName] = nextPriority;
          priorityChanges++;
          rowChanged = true;
        }
        const availability = phaseName === 'P1' ? update.p1Available : update.p2Available;
        if (availability !== null) {
          const phase = nextPhases[phaseName];
          const wasAvailable = phase.available.includes(judge.id);
          if (availability !== wasAvailable) {
            availabilityChanges++;
            rowChanged = true;
            if (availability) phase.available.push(judge.id);
            else {
              phase.available = phase.available.filter((id) => id !== judge.id);
              const priorArbitratorCount = phase.arbitrators.length;
              phase.arbitrators = phase.arbitrators.filter((id) => id !== judge.id);
              removedArbitrators += priorArbitratorCount - phase.arbitrators.length;
              for (const assignment of Object.values(phase.assignments)) {
                for (const role of POSITIONS) {
                  const priorCount = assignment[role].length;
                  assignment[role] = assignment[role].filter((id) => id !== judge.id);
                  removedAssignments += priorCount - assignment[role].length;
                }
              }
            }
          }
        }
      }
      if (feedback.notes !== update.notes) {
        feedback.notes = update.notes;
        notesChanges++;
        rowChanged = true;
      }
      if (feedback.notes || Object.values(feedback.priorityOrder).some(Number.isSafeInteger)) {
        feedbackById.set(update.associationId, feedback);
      } else feedbackById.delete(update.associationId);
      if (rowChanged) changedRows++;
    }
    const nextFeedback = [...feedbackById.values()];
    const currentCandidateIds = new Set(byAssociationId.keys());
    const priorityConflicts = [];
    for (const phaseName of reviewPhases) {
      const rankOwners = new Map();
      for (const entry of nextFeedback) {
        if (!currentCandidateIds.has(entry.associationId)) continue;
        const rank = entry.priorityOrder[phaseName];
        if (!Number.isSafeInteger(rank)) continue;
        const owners = rankOwners.get(rank) || [];
        owners.push(entry.associationId);
        rankOwners.set(rank, owners);
      }
      for (const [rank, owners] of rankOwners) {
        if (owners.length > 1) priorityConflicts.push({ phase: phaseName, rank, associationIds: owners });
      }
    }
    for (const phaseName of reviewPhases) {
      validatePhase(nextPhases[phaseName], state.rings, state.judges, false, phaseName);
    }
    return {
      candidateRevision, assignmentRevision, rows: rows.length, matched: updates.length,
      unmatched, conflicts: [...conflicts, ...priorityConflicts], priorityConflicts,
      priorityChanges, availabilityChanges, notesChanges, changedRows,
      removedAssignments, removedArbitrators,
      nextPhases, nextFeedback
    };
  }
  const reviewImport = (apply) => async (req, res) => {
    try {
      const state = await context(req);
      const prepared = await prepareReviewImport(state, req.body?.csv);
      const summary = {
        eventName: state.eventName, candidates: state.judges.length,
        rows: prepared.rows, matched: prepared.matched,
        unmatched: prepared.unmatched, conflicts: prepared.conflicts,
        priorityChanges: prepared.priorityChanges, availabilityChanges: prepared.availabilityChanges,
        notesChanges: prepared.notesChanges, changedRows: prepared.changedRows,
        removedAssignments: prepared.removedAssignments, removedArbitrators: prepared.removedArbitrators
      };
      if (!apply) return res.json(summary);
      if (prepared.conflicts.length) fail('Resolve review conflicts before importing the CSV.', 409);
      if (!prepared.matched) fail('No review rows match the current event candidates.', 400);
      if ((prepared.removedAssignments || prepared.removedArbitrators) &&
          req.body?.confirmAssignmentRemovals !== true) {
        fail('Confirm removal of assignments for judges marked Unconfirmed before importing.', 409);
      }
      if (!prepared.changedRows) return res.json({ ...summary, imported: false, revision: state.revision });
      const latest = await contextForEvent(state.eventName);
      writable(latest, { body: { revision: prepared.assignmentRevision, sourceRevision: prepared.candidateRevision } }, res);
      const latestPrepared = await prepareReviewImport(latest, req.body.csv);
      if (read(latest.file).revision !== prepared.assignmentRevision) {
        fail('Assignments changed before the review feedback could be saved. Export and review a fresh CSV.', 409);
      }
      if (latestPrepared.conflicts.length) fail('Resolve review conflicts before importing the CSV.', 409);
      if ((latestPrepared.removedAssignments || latestPrepared.removedArbitrators) &&
          req.body?.confirmAssignmentRemovals !== true) {
        fail('Confirm removal of assignments for judges marked Unconfirmed before importing.', 409);
      }
      const next = {
        revision: crypto.randomUUID(), sourceRevision: latest.sourceRevision,
        replacementPinVerifier: latest.replacementPinVerifier,
        phases: latestPrepared.nextPhases, reviewFeedback: latestPrepared.nextFeedback,
        ...(latest.approvalRequired ? {
          approvalStatus: latest.approvalStatus === 'approved' ? 'approved' : 'pending',
          submittedBy: latest.submittedBy || null, submittedAt: latest.submittedAt || null,
          approvedBy: latest.approvedBy || null, approvedAt: latest.approvedAt || null
        } : {})
      };
      if (latest.approvalRequired && (latestPrepared.removedAssignments || latestPrepared.removedArbitrators)) {
        next.approvalStatus = 'pending';
        next.submittedBy = null;
        next.submittedAt = null;
        next.approvedBy = null;
        next.approvedAt = null;
      }
      writeJsonAtomicSync(latest.file, next);
      return res.json({
        ...summary, imported: true, revision: next.revision,
        removedAssignments: latestPrepared.removedAssignments,
        removedArbitrators: latestPrepared.removedArbitrators
      });
    } catch (error) {
      if (!error.statusCode) console.error('Judge review import failed:', error);
      return res.status(error.statusCode || 500).json({
        error: error.statusCode ? error.message : 'Unable to import judge review feedback. Check the server log.'
      });
    }
  };
  router.post('/judge-assignments/review-import/preview', reviewImport(false));
  router.post('/judge-assignments/review-import/apply', reviewImport(true));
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
          phaseReviewRank: judge.reviewPriorities?.[phaseName] ?? null,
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
    const canApprove = canApproveAssignments(res);
    const approvalAction = req.body.approvalAction ?? (canApprove ? 'approve' : 'submit');
    if (!['submit', 'approve'].includes(approvalAction)) fail('approvalAction must be submit or approve.');
    if (approvalAction === 'approve' && !canApprove) {
      fail('Only an Administrator or Judging Coordinator can approve assignments.', 403);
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
      reviewFeedback: state.reviewFeedback,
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
