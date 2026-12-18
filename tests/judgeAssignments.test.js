const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const sqlite3 = require('sqlite3');
const initializeDatabase = require('../db/init');
const { initializeJudgeDatabase, getJudgeDatabaseRevision } = require('../db/judgeManagement');
const { approveInHouseJudgeDb } = require('../backend/inHouseJudgeDbApproval');
const { createJudgeManagementRouter } = require('../backend/judgeManagementRoutes');
const { createJudgeAssignmentRouter, canServe, validatePhase } = require('../backend/judgeAssignmentRoutes');
const { createRingJudgeRouter } = require('../backend/ringJudgeRoutes');
const { readVolunteerDirectory, replaceVolunteerDirectory } = require('../backend/volunteerStore');
const { autoAssign, progressionOpportunity, minimums } = require('../backend/judgeAssignmentAlgorithm');
const { regionalDataset } = require('../backend/judgeSimulationData');
const { ageOnDate } = require('../backend/tournamentAge');
const { apiRoles, isTabletEndpoint } = require('../backend/browserPermissions');
const run = (db, sql, args = []) => new Promise((resolve, reject) => db.run(sql, args, (error) => error ? reject(error) : resolve()));

async function approveInHouseDb(judgeFile) {
  await approveInHouseJudgeDb(judgeFile, 'test-coordinator', await getJudgeDatabaseRevision(judgeFile));
}

async function setup(t, { requireApproval = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-assignments-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const eventsRoot = path.join(root, 'events'), judgeFile = path.join(root, 'judges.db');
  await initializeJudgeDatabase(judgeFile);
  for (const name of ['A', 'B']) {
    const dir = path.join(eventsRoot, name);
    fs.mkdirSync(dir, { recursive: true });
    await initializeDatabase(path.join(dir, 'tournament.db'));
    fs.writeFileSync(path.join(dir, 'event-config.json'), JSON.stringify({
      date: '2026-01-15', scope: 'regional', tournamentDays: 1, ringConfigX: 4, ringConfigY: 5
    }));
  }
  const eventFile = path.join(eventsRoot, 'A', 'tournament.db');
  const app = express(); app.use(express.json({ limit: '3mb' }));
  app.use((req, res, next) => {
    const role = req.get('x-test-role') || 'judging-coordinator';
    res.locals.accountSession = { account: {
      userId: req.get('x-test-user') || `test-${role}`,
      roles: [role]
    } };
    next();
  });
  app.use('/api', createJudgeManagementRouter({ file: judgeFile, currentDate: () => '2026-01-15', allowSimulation: true }));
  app.use('/api', createJudgeAssignmentRouter({ eventsRoot, judgeFile, requireApproval }));
  app.use('/api', createRingJudgeRouter({ eventsRoot, judgeFile, configurationStatus: () => ({ configurationLocked: false }) }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const request = async (endpoint, method = 'GET', body, role = 'judging-coordinator', userId = `test-${role}`) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${endpoint}`, {
      method,
      headers: { 'x-test-role': role, 'x-test-user': userId, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: response.status, data: await response.json() };
  };
  const csv = regionalDataset('2026-01-15');
  const international = csv.judges.filter((judge) => judge.certification === 'INTERNATIONAL');
  const regional = csv.judges.filter((judge) => judge.certification === 'REGIONAL');
  const corner = csv.judges.filter((judge) => judge.certification === 'CORNER')
    .sort((a, b) => Number(b.rank === 'D1') - Number(a.rank === 'D1') ||
      ageOnDate(b.dateOfBirth, '2026-01-15') - ageOnDate(a.dateOfBirth, '2026-01-15'));
  const sktk = csv.judges.filter((judge) => judge.certification === 'SK_TK');
  const ordered = [...international.slice(0, 8), ...regional.slice(0, 32), ...corner, ...sktk,
    ...international.slice(8), ...regional.slice(32)];
  const judges = ordered.map((judge, index) => ({
    ...judge,
    associationId: `SIM-R-${String(index + 1).padStart(3, '0')}`,
    ...(index >= 40 && index <= 44 ? { rank: 'D1' } : {})
  }));
  const headers = ['idNumber', 'firstName', 'lastName', 'studioName', 'rank', 'level',
    'judgingLevelExpDate', 'status', 'DOB', 'notes'];
  const quote = (value) => `"${String(value).replaceAll('"', '""')}"`;
  const judgeCsv = [headers.join(','), ...judges.map((judge) => [
    judge.associationId, judge.firstName, judge.lastName, judge.school, judge.rank, judge.certification,
    judge.expiration, judge.status, judge.dateOfBirth, judge.notes
  ].map(quote).join(','))].join('\r\n') + '\r\n';
  const imported = await request('/judge-management-import', 'POST', { revision: 0, csv: judgeCsv });
  assert.equal(imported.status, 200);
  const judgeDb = new sqlite3.Database(judgeFile);
  try { await run(judgeDb, "UPDATE judges SET certification_expiration='2026-01-14' WHERE association_id='SIM-R-137'"); }
  finally { await new Promise((resolve) => judgeDb.close(resolve)); }
  let directory = await readVolunteerDirectory(eventFile);
  directory.volunteers = judges.map((judge, index) => ({
    id: `v${index}`, firstName: judge.firstName, lastName: judge.lastName, associationNumber: judge.associationId.toLowerCase(),
    school: judge.school, rank: judge.rank, certification: 'UNKNOWN', primaryType: 'judging', secondaryType: '',
    age: ageOnDate(judge.dateOfBirth, '2026-01-15'),
    ageAsOf: '2026-01-15', parentName: '', contactNumber: judge.contactNumber, gender: judge.gender, email: ''
  }));
  await replaceVolunteerDirectory(eventFile, directory.revision, directory);
  return { request, eventsRoot, eventFile, judgeFile };
}
const url = '/judge-assignments?eventName=A';
const phase = (data, available, discipline = 'black-belt', count = 20) => ({
  discipline, rings: data.rings.slice(0, count), available, arbitrators: [], assignments: {}
});

test('coordinator review CSV merges phase priorities and availability with stale and conflict guards', async (t) => {
  const { request } = await setup(t);
  const initial = await request(url);
  assert.equal(initial.status, 200);
  const candidates = initial.data.judges.filter((judge) => judge.roles.center).slice(0, 2);
  assert.equal(candidates.length, 2);
  const headers = [
    'Event Name', 'Candidate Revision', 'Assignment Revision', 'Association ID', 'Name', 'Rank',
    'Certification', 'Source', 'Eligible Roles', 'Qualification Warnings', 'P1 Priority',
    'P1 Availability', 'P2 Priority', 'P2 Availability', 'Coordinator Notes'
  ];
  const quote = (value) => `"${String(value ?? '').replaceAll('"', '""')}"`;
  const csvFor = (priorities = [1, 2], firstName = candidates[0].name) => [
    headers,
    ...candidates.map((judge, index) => [
      initial.data.eventName, initial.data.sourceRevision, initial.data.revision || '',
      judge.associationId, index === 0 ? firstName : judge.name, judge.rank, judge.certification,
      judge.sources.join('; '),
      Object.entries(judge.roles).filter(([, eligible]) => eligible).map(([role]) => role).join('; '),
      judge.qualificationIssue || '', priorities[index], index === 0 ? 'Available' : 'Unconfirmed',
      index === 0 ? 2 : 1, index === 0 ? 'Unconfirmed' : 'Available',
      index === 0 ? 'First choice' : ''
    ])
  ].map((row) => row.map(quote).join(',')).join('\r\n');

  const duplicateRanks = await request('/judge-assignments/review-import/preview?eventName=A', 'POST', {
    csv: csvFor([1, 1])
  });
  assert.equal(duplicateRanks.status, 200, JSON.stringify(duplicateRanks.data));
  assert.equal(duplicateRanks.data.conflicts.some((conflict) => conflict.phase === 'P1'), true);

  const identityConflict = await request('/judge-assignments/review-import/preview?eventName=A', 'POST', {
    csv: csvFor([1, 2], 'Different Person')
  });
  assert.equal(identityConflict.status, 200);
  assert.deepEqual(identityConflict.data.conflicts[0].fields, ['Name']);
  const blocked = await request('/judge-assignments/review-import/apply?eventName=A', 'POST', {
    csv: csvFor([1, 2], 'Different Person')
  });
  assert.equal(blocked.status, 409);

  const preview = await request('/judge-assignments/review-import/preview?eventName=A', 'POST', { csv: csvFor() });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.matched, 2);
  assert.equal(preview.data.priorityChanges, 4);
  assert.equal(preview.data.availabilityChanges, 2);
  const imported = await request('/judge-assignments/review-import/apply?eventName=A', 'POST', {
    csv: csvFor(), confirmAssignmentRemovals: true
  });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  assert.equal(imported.data.imported, true);

  const current = await request(url);
  assert.equal(current.data.judges.find((judge) => judge.id === candidates[0].id).reviewPriorities.P1, 1);
  assert.equal(current.data.judges.find((judge) => judge.id === candidates[1].id).reviewPriorities.P2, 1);
  assert.ok(current.data.phases.P1.available.includes(candidates[0].id));
  assert.ok(!current.data.phases.P1.available.includes(candidates[1].id));
  assert.ok(current.data.phases.P2.available.includes(candidates[1].id));
  assert.equal(current.data.judges.find((judge) => judge.id === candidates[0].id).coordinatorNotes, 'First choice');

  const stale = await request('/judge-assignments/review-import/preview?eventName=A', 'POST', { csv: csvFor() });
  assert.equal(stale.status, 409);
});

test('default 180-member directory respects the P1 Corner floor and two-SK/TK targets when sizing rings', async (t) => {
  const { request } = await setup(t);
  const response = await request(url);
  assert.equal(response.status, 200);
  const data = response.data;
  assert.equal(data.judges.length, 180);
  assert.ok(data.judges.every((judge) => judge.p1SamDanCompetitor === false));
  assert.deepEqual(data.judgeRanks.find((rank) => rank.code === 'D1'), { code: 'D1', label: 'Cho Dan' });
  assert.ok(data.judges.every((judge) => !Object.hasOwn(judge, 'dateOfBirth')));
  assert.equal(data.judges.filter((judge) => judge.roles.center).length, 55);
  assert.equal(data.judges.filter((judge) => judge.roles.corner).length, 150);
  assert.ok(data.judges.find((judge) => judge.id === 'SIM-R-137').qualificationIssue.includes('expires'));
  const available = data.judges.map((judge) => judge.id);
  for (const count of [8, 16, 20]) {
    const draft = phase(data, available, 'black-belt', count);
    draft.arbitrators = ['SIM-R-001', 'SIM-R-002', 'SIM-R-003', 'SIM-R-004'];
    const result = await request('/judge-assignments/auto?eventName=A', 'POST', {
      revision: data.revision, sourceRevision: data.sourceRevision, phase: draft
    });
    assert.equal(result.status, 200);
    const expectedRings = count;
    assert.equal(result.data.operatingRings, expectedRings);
    const used = Object.values(result.data.assignments).flatMap((ring) => Object.values(ring).flat());
    assert.equal(new Set(used).size, used.length);
    assert.ok(used.every((id) => !draft.arbitrators.includes(id)));
    assert.equal(used.length, expectedRings * 7);
    for (const ring of Object.values(result.data.assignments).filter((assignment) => assignment.center.length)) {
      assert.equal(ring.center.length, 1);
      assert.equal(ring.corner.length, 4);
      assert.equal(ring.sktk.length, 2);
      assert.ok(ring.center.every((id) => /^D[3-8]$/.test(data.judges.find((judge) => judge.id === id).rank)));
      assert.ok(ring.corner.every((id) => /^D[2-8]$/.test(data.judges.find((judge) => judge.id === id).rank)));
    }
  }
  const other = await request('/judge-assignments?eventName=B');
  assert.equal(other.data.judges.length, 0);
  assert.equal((await request('/judge-assignments')).status, 400);
  assert.equal((await request('/judge-assignments?eventName=..')).status, 400);
  assert.equal((await request('/judge-assignments?eventName=missing')).status, 404);
  assert.deepEqual(apiRoles('PUT', '/api/judge-assignments'), ['administrator', 'event-coordinator', 'judging-coordinator']);
});

test('Gup assignments require one Center, two or four Corners, and one or two SK/TKs', async (t) => {
  const { request } = await setup(t);
  let data = (await request(url)).data;
  const center = data.judges.find((judge) => judge.roles.center);
  const corners = data.judges.filter((judge) => judge.roles.corner && judge.id !== center.id).slice(0, 4);
  const scorekeepers = data.judges.filter((judge) => judge.roles.sktk &&
    judge.id !== center.id && !corners.some((corner) => corner.id === judge.id)).slice(0, 3);
  assert.equal(scorekeepers.length, 3);
  const available = [center.id, ...corners.map((judge) => judge.id), ...scorekeepers.map((judge) => judge.id)];
  const gup = phase(data, available, 'gup', 1);
  const p1 = phase(data, [], 'black-belt', 0);
  const save = (snapshot, assignment) => request(url, 'PUT', {
    revision: snapshot.revision,
    sourceRevision: snapshot.sourceRevision,
    phases: { P1: p1, P2: { ...gup, assignments: assignment ? { [gup.rings[0]]: assignment } : {} } }
  });
  for (const invalid of [
    { center: [center.id], corner: [corners[0].id], sktk: [scorekeepers[0].id] },
    { center: [center.id], corner: corners.slice(0, 3).map((judge) => judge.id), sktk: [scorekeepers[0].id] },
    { center: [], corner: corners.slice(0, 2).map((judge) => judge.id), sktk: [scorekeepers[0].id] },
    { center: [center.id], corner: corners.slice(0, 2).map((judge) => judge.id), sktk: [] }
  ]) {
    const result = await save(data, invalid);
    assert.equal(result.status, 400);
    assert.match(result.data.error, /one Center, either two or four Corners|cannot have three Corners/);
  }
  let result = await save(data, { center: [center.id], corner: corners.slice(0, 2).map((judge) => judge.id),
    sktk: [scorekeepers[0].id] });
  assert.equal(result.status, 200);
  data = result.data;
  result = await save(data, { center: [center.id], corner: corners.map((judge) => judge.id),
    sktk: scorekeepers.slice(0, 2).map((judge) => judge.id) });
  assert.equal(result.status, 200);
  data = result.data;
  result = await save(data, null);
  assert.equal(result.status, 200, 'an unstaffed selected ring remains a valid incomplete draft');
});

test('P2 auto-assignment prioritizes officials not assigned in P1 over those who served at their highest role', async (t) => {
  const { request } = await setup(t);
  let data = (await request(url)).data;
  const regional = data.judges.find((judge) => judge.certification === 'REGIONAL' && judge.roles.center);
  const international = data.judges.find((judge) => judge.certification === 'INTERNATIONAL' && judge.roles.center);
  const corners = data.judges.filter((judge) => judge.certification === 'CORNER' && judge.roles.corner).slice(0, 3);
  const sktk = data.judges.find((judge) => judge.roles.sktk);
  const p1 = phase(data, [regional.id], 'black-belt', 1);
  p1.assignments = { [p1.rings[0]]: { center: [regional.id], corner: [], sktk: [] } };
  const p2Available = [...new Set([regional.id, international.id, ...corners.map((judge) => judge.id), sktk.id])];
  const p2 = phase(data, p2Available, 'gup', 1);
  let saved = await request(url, 'PUT', {
    revision: data.revision,
    sourceRevision: data.sourceRevision,
    phases: { P1: p1, P2: p2 }
  });
  assert.equal(saved.status, 200);
  data = saved.data;
  const automatic = await request('/judge-assignments/auto?eventName=A', 'POST', {
    revision: data.revision,
    sourceRevision: data.sourceRevision,
    phaseName: 'P2',
    phase: p2
  });
  assert.equal(automatic.status, 200, JSON.stringify(automatic.data));
  assert.deepEqual(automatic.data.assignments[p2.rings[0]].center, [international.id],
    'the available International judge who did not serve in P1 takes Center ahead of the P1 Regional judge');
});

test('ring judge plan slices are read-only and preserve the saved qualification revision', async (t) => {
  const { request, eventsRoot } = await setup(t);
  const data = (await request(url)).data;
  const center = data.judges.find((judge) => judge.roles.center);
  const corner = data.judges.find((judge) => judge.roles.corner && !['D1', 'D2'].includes(judge.rank) && judge.id !== center.id);
  const draft = phase(data, [center.id, corner.id], 'black-belt', 2);
  const ringId = draft.rings[0];
  draft.assignments = { [ringId]: { center: [center.id], corner: [corner.id], sktk: [] } };
  const saved = await request(url, 'PUT', {
    revision: data.revision,
    sourceRevision: data.sourceRevision,
    replacementPin: 'A7!Q',
    phases: { P1: draft, P2: data.phases.P2 }
  });

  test('live assignments allow Administrators and Judging Coordinators to approve and amend approved plans', async (t) => {
    const { request } = await setup(t);
    const data = (await request(url)).data;
    const center = data.judges.find((judge) => judge.roles.center);
    const corner = data.judges.find((judge) => judge.roles.corner && !['D1', 'D2'].includes(judge.rank) && judge.id !== center.id);
    const draft = phase(data, [center.id, corner.id], 'black-belt', 1);
    draft.assignments = { [draft.rings[0]]: { center: [center.id], corner: [corner.id], sktk: [] } };
    const proposal = await request(url, 'PUT', {
      revision: data.revision,
      sourceRevision: data.sourceRevision,
      approvalAction: 'submit',
      phases: { P1: draft, P2: data.phases.P2 }
    }, 'event-coordinator', 'event-proposer');
    assert.equal(proposal.status, 200);
    assert.equal(proposal.data.approvalStatus, 'pending');
    assert.equal(proposal.data.submittedBy, 'event-proposer');
    assert.ok(proposal.data.submittedAt);
    assert.equal((await request(`/rings/${draft.rings[0]}/judge-plan?eventName=A&phase=P1`)).status, 409);

    const proposalBody = {
      revision: proposal.data.revision,
      sourceRevision: proposal.data.sourceRevision,
      approvalAction: 'approve',
      phases: proposal.data.phases
    };
    assert.equal((await request(url, 'PUT', proposalBody, 'event-coordinator')).status, 403);

    const approved = await request(url, 'PUT', proposalBody, 'administrator', 'admin-one');
    assert.equal(approved.status, 200);
    assert.equal(approved.data.approvalStatus, 'approved');
    assert.equal(approved.data.approvedBy, 'admin-one');
    assert.ok(Number.isFinite(Date.parse(approved.data.approvedAt)));
    assert.equal(approved.data.submittedBy, 'event-proposer');
    assert.equal((await request(`/rings/${draft.rings[0]}/judge-plan?eventName=A&phase=P1`)).status, 200);

    const approvedBody = {
      revision: approved.data.revision,
      sourceRevision: approved.data.sourceRevision,
      phases: approved.data.phases
    };
    assert.equal((await request(url, 'PUT', approvedBody, 'event-coordinator')).status, 403);
    assert.equal((await request('/judge-assignments/auto?eventName=A', 'POST', {
      revision: approved.data.revision,
      sourceRevision: approved.data.sourceRevision,
      phase: approved.data.phases.P1
    }, 'event-coordinator')).status, 403);

    const amendedPhases = structuredClone(approved.data.phases);
    amendedPhases.P2.discipline = 'black-belt';
    const amended = await request(url, 'PUT', {
      ...approvedBody,
      phases: amendedPhases
    }, 'administrator', 'admin-two');
    assert.equal(amended.status, 200);
    assert.equal(amended.data.approvalStatus, 'approved');
    assert.equal(amended.data.approvedBy, 'admin-two');
    assert.ok(Number.isFinite(Date.parse(amended.data.approvedAt)));
    assert.equal((await request(`/rings/${draft.rings[0]}/judge-plan?eventName=A&phase=P1`)).status, 200);

    const coordinatorAmendment = structuredClone(amended.data.phases);
    coordinatorAmendment.P2.discipline = 'gup';
    const coordinatorApproved = await request(url, 'PUT', {
      revision: amended.data.revision,
      sourceRevision: amended.data.sourceRevision,
      phases: coordinatorAmendment
    }, 'judging-coordinator', 'judge-two');
    assert.equal(coordinatorApproved.status, 200);
    assert.equal(coordinatorApproved.data.approvalStatus, 'approved');
    assert.equal(coordinatorApproved.data.approvedBy, 'judge-two');
  });

  test('simulation assignment plans do not require approval', async (t) => {
    const { request } = await setup(t, { requireApproval: false });
    const data = (await request(url)).data;
    assert.equal(data.approvalRequired, false);
    assert.equal(data.approvalStatus, 'not-required');
    const center = data.judges.find((judge) => judge.roles.center);
    const draft = phase(data, [center.id], 'black-belt', 1);
    draft.assignments = { [draft.rings[0]]: { center: [center.id], corner: [], sktk: [] } };
    const saved = await request(url, 'PUT', {
      revision: data.revision,
      sourceRevision: data.sourceRevision,
      phases: { P1: draft, P2: data.phases.P2 }
    });
    assert.equal(saved.status, 200);
    assert.equal((await request(`/rings/${draft.rings[0]}/judge-plan?eventName=A&phase=P1`)).status, 200);
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.replacementPinConfigured, true);
  assert.equal(JSON.stringify(saved.data).includes('A7!Q'), false);
  const plan = await request(`/rings/${encodeURIComponent(ringId)}/judge-plan?eventName=A&phase=P1`);
  assert.equal(plan.status, 200);
  assert.equal(plan.data.type, 'tournament-judge-plan');
  assert.equal(plan.data.assignmentRevision, saved.data.revision);
  assert.equal(plan.data.replacementPinVerifier.algorithm, 'SHA-256-salted-v1');
  assert.equal(
    require('node:crypto').createHash('sha256')
      .update(`${plan.data.replacementPinVerifier.salt}:A7!Q`, 'utf8').digest('hex'),
    plan.data.replacementPinVerifier.digest
  );
  assert.equal(JSON.stringify(plan.data).includes('A7!Q'), false);
  assert.deepEqual(plan.data.positions.center.map((judge) => judge.associationId), [center.id]);
  assert.deepEqual(plan.data.positions.corner.map((judge) => judge.associationId), [corner.id]);
  assert.equal(plan.data.assigned, true);
  const tabletPlan = await request('/rings/ring-a-1/judge-plan?eventName=A&phase=P1');
  assert.equal(tabletPlan.status, 200);
  assert.deepEqual(tabletPlan.data, { ...plan.data, ringId: 'ring-a-1' });
  const tabletSecondRing = await request('/rings/ring-a-2/judge-plan?eventName=A&phase=P1');
  assert.equal(tabletSecondRing.status, 200);
  assert.equal(tabletSecondRing.data.ringId, 'ring-a-2');
  assert.equal(tabletSecondRing.data.assigned, true);
  assert.deepEqual(tabletSecondRing.data.positions, { center: [], corner: [], sktk: [] });
  const tabletUnplanned = await request('/rings/ring-a-1/judge-plan?eventName=A&phase=P2');
  assert.equal(tabletUnplanned.status, 200);
  assert.equal(tabletUnplanned.data.assigned, false);
  assert.deepEqual(tabletUnplanned.data.positions, { center: [], corner: [], sktk: [] });
  for (const invalidRing of ['ring-z-1', 'ring-a-0', 'ring-a-01', 'unknown']) {
    const rejected = await request(`/rings/${invalidRing}/judge-plan?eventName=A&phase=P1`);
    assert.equal(rejected.status, 404);
    assert.match(rejected.data.error, /Ring is not configured/);
  }
  assert.equal(apiRoles('GET', `/api/rings/${ringId}/judge-plan`).includes('tournament-operator'), true);
  assert.equal(isTabletEndpoint('GET', `/api/rings/${ringId}/judge-plan`), true);
  const secondRing = await request(`/rings/${encodeURIComponent(draft.rings[1] || ringId)}/judge-plan?eventName=A&phase=P1`);
  assert.equal(secondRing.data.replacementPinVerifier.salt, plan.data.replacementPinVerifier.salt);
  const invalidPin = await request(url, 'PUT', {
    revision: saved.data.revision,
    sourceRevision: saved.data.sourceRevision,
    replacementPin: 'bad',
    phases: saved.data.phases
  });
  assert.equal(invalidPin.status, 400);
  const nonTextPin = await request(url, 'PUT', {
    revision: saved.data.revision,
    sourceRevision: saved.data.sourceRevision,
    replacementPin: 1234,
    phases: saved.data.phases
  });
  assert.equal(nonTextPin.status, 400);
  const configFile = path.join(eventsRoot, 'A', 'event-config.json');
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  fs.writeFileSync(configFile, JSON.stringify({ ...config, ringConfigX: 5 }));
  const stalePlan = await request('/rings/ring-a-1/judge-plan?eventName=A&phase=P1');
  assert.equal(stalePlan.status, 409);
  assert.match(stalePlan.data.error, /Reload and save the assignment plan/);
  const staleAssignments = await request(url);
  assert.equal(staleAssignments.data.approvalStatus, 'pending');
  assert.equal(staleAssignments.data.approvalStale, true);
  const reapproved = await request(url, 'PUT', {
    revision: staleAssignments.data.revision,
    sourceRevision: staleAssignments.data.sourceRevision,
    approvalAction: 'approve',
    phases: staleAssignments.data.phases
  });
  assert.equal(reapproved.status, 200);
  assert.equal(reapproved.data.approvalStatus, 'approved');
  assert.equal(reapproved.data.approvalStale, false);
  assert.equal(reapproved.data.assignmentSourceRevision, reapproved.data.sourceRevision);
  assert.equal((await request('/rings/ring-a-1/judge-plan?eventName=A&phase=P1')).status, 200);
});

test('certified competitors are potential candidates; agreement is per phase, duplicate role identities merge, and ring population uses directory certification', async (t) => {
  const { request, eventFile } = await setup(t);
  let directory = await readVolunteerDirectory(eventFile);
  const identity41 = directory.volunteers.find((row) => row.associationNumber.toUpperCase() === 'SIM-R-041');
  const identity42 = directory.volunteers.find((row) => row.associationNumber.toUpperCase() === 'SIM-R-042');
  directory.volunteers = directory.volunteers.filter((row) => row.associationNumber.toUpperCase() !== 'SIM-R-041');
  await replaceVolunteerDirectory(eventFile, directory.revision, directory);
  const db = new sqlite3.Database(eventFile);
  try {
    await run(db, `INSERT INTO competitors(id,firstName,lastName,associationNumber,rank,age,ageAsOf)
      VALUES(1,?,?, 'SIM-R-041','D1',30,'2026-01-15'),
      (2,?,?,'SIM-R-042','D1',42,'2026-01-15'),
      (3,'Unmatched','Competitor','OTHER','D1',30,'2026-01-15')`,
    [identity41.firstName, identity41.lastName, identity42.firstName, identity42.lastName]);
  } finally { await new Promise((resolve) => db.close(resolve)); }
  let data = (await request(url)).data;
  const candidate = data.judges.find((judge) => judge.id === 'SIM-R-041');
  assert.equal(candidate.potential, true);
  assert.equal(candidate.certification, 'CORNER');
  assert.equal(candidate.priority, 4);
  assert.equal(data.judges.filter((judge) => judge.id === 'SIM-R-042').length, 1);
  assert.deepEqual(data.judges.find((judge) => judge.id === 'SIM-R-042').sources, ['volunteer', 'competitor']);
  assert.equal(data.judges.find((judge) => judge.id === 'SIM-R-042').priority, 6);
  assert.ok(!data.judges.some((judge) => judge.id === 'OTHER'));
  assert.deepEqual(data.phases.P1.available, []);
  const gupCenter = data.judges.find((judge) => judge.roles.center);
  const gupCorner = data.judges.find((judge) => judge.roles.corner &&
    ![gupCenter.id, 'SIM-R-041', 'SIM-R-042'].includes(judge.id));
  const gupSktk = data.judges.find((judge) => judge.roles.sktk &&
    ![gupCenter.id, gupCorner.id, 'SIM-R-041', 'SIM-R-042'].includes(judge.id));
  assert.ok(gupSktk);
  const gupAvailable = ['SIM-R-041', gupCenter.id, gupCorner.id, gupSktk.id];
  const draft = phase(data, gupAvailable, 'gup', 1);
  draft.assignments = { [draft.rings[0]]: { center: [gupCenter.id], corner: ['SIM-R-041', gupCorner.id], sktk: [gupSktk.id] } };
  let result = await request(url, 'PUT', { revision: data.revision, sourceRevision: data.sourceRevision, approvalAction: 'submit',
    phases: { P1: data.phases.P1, P2: draft } });
  assert.equal(result.status, 200);
  data = result.data;
  assert.deepEqual(data.phases.P1.available, []);
  assert.deepEqual(data.phases.P2.available, gupAvailable);
  result = await request(url, 'PUT', { revision: data.revision, sourceRevision: data.sourceRevision,
    phases: { P1: { ...draft, discipline: 'black-belt' }, P2: draft } });
  assert.equal(result.status, 400);
  const rj = await request('/ring-judges?eventName=A');
  result = await request('/ring-judges/populate?eventName=A', 'POST', { revision: rj.data.revision });
  assert.equal(result.status, 200);
  assert.equal(result.data.judges.length, 1);
  assert.equal(result.data.judges[0].associationNumber, 'SIM-R-041');
  assert.equal(result.data.certificationReadOnly, true);
  assert.ok(result.data.judges.every((judge) => judge.certification === 'CORNER'));
  assert.match(result.data.judges[0].reviewNotes, /potential judge/);
  const beforePriority = (await request(url)).data;
  const ringFile = path.join(path.dirname(eventFile), 'ring-judges.json');
  const ringData = JSON.parse(fs.readFileSync(ringFile, 'utf8'));
  ringData.judges.find((judge) => judge.associationNumber === 'SIM-R-041').priority = 9;
  ringData.revision = 'edited-priority';
  fs.writeFileSync(ringFile, JSON.stringify(ringData));
  const afterPriority = (await request(url)).data;
  assert.equal(afterPriority.judges.find((judge) => judge.id === 'SIM-R-041').priority, 9);
  assert.notEqual(afterPriority.sourceRevision, beforePriority.sourceRevision);
  const populated = result.data.judges[0];
  assert.equal((await request(`/ring-judges/${populated.id}?eventName=A`, 'PUT', {
    revision: result.data.revision, judge: { ...populated, certification: 'INTERNATIONAL' }
  })).status, 409);
});

test('Gup competitors who volunteer for SK/TK are unavailable only in Gup phases for sanctioned and In-House events', async (t) => {
  const { request, eventFile, eventsRoot, judgeFile } = await setup(t);
  let directory = (await request('/judge-management')).data;
  const member = directory.judges.find((judge) => judge.associationId === 'SIM-R-041');
  assert.ok(member);
  let result = await request(`/judge-management/${member.id}`, 'PUT', {
    revision: directory.revision,
    judge: { ...member, rank: 'G5', certification: 'SK_TK', expiration: '2027-01-15', status: 'Active' }
  });
  assert.equal(result.status, 200);

  const volunteers = await readVolunteerDirectory(eventFile);
  const volunteer = volunteers.volunteers.find((row) => row.associationNumber.toUpperCase() === 'SIM-R-041');
  assert.ok(volunteer);
  Object.assign(volunteer, { rank: 'G5', certification: 'SK_TK', age: 16, ageAsOf: '2026-01-15' });
  await replaceVolunteerDirectory(eventFile, volunteers.revision, volunteers);
  const rosterDb = new sqlite3.Database(eventFile);
  try {
    await run(rosterDb, `INSERT INTO competitors(id,firstName,lastName,associationNumber,rank,age,ageAsOf)
      VALUES(1,?,?,?,?,?,?)`, [member.firstName, member.lastName, member.associationId, 'G5', 16, '2026-01-15']);
  } finally { await new Promise((resolve) => rosterDb.close(resolve)); }

  let data = (await request(url)).data;
  const candidate = data.judges.find((judge) => judge.id === member.associationId);
  assert.deepEqual(candidate.sources, ['volunteer', 'competitor']);
  assert.equal(candidate.roles.sktk, true);

  const gupPhase = phase(data, [candidate.id], 'gup', 1);
  const rejectedAuto = await request('/judge-assignments/auto?eventName=A', 'POST', {
    revision: data.revision, sourceRevision: data.sourceRevision, phase: gupPhase
  });
  assert.equal(rejectedAuto.status, 400);
  assert.match(rejectedAuto.data.error, /competing in this phase/);
  result = await request(url, 'PUT', { revision: data.revision, sourceRevision: data.sourceRevision, approvalAction: 'submit',
    phases: { P1: data.phases.P1, P2: gupPhase } });
  assert.equal(result.status, 400);
  assert.match(result.data.error, /cannot be marked available/);

  const blackBeltPhase = phase(data, [candidate.id], 'black-belt', 1);
  blackBeltPhase.assignments[blackBeltPhase.rings[0]] = { center: [], corner: [], sktk: [candidate.id] };
  result = await request(url, 'PUT', { revision: data.revision, sourceRevision: data.sourceRevision,
    phases: { P1: blackBeltPhase, P2: data.phases.P2 } });
  assert.equal(result.status, 200, 'the Gup competitor may serve in a phase where they are not competing');

  const configPath = path.join(eventsRoot, 'A', 'event-config.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(configPath, JSON.stringify({ ...config, scope: 'in-house' }));
  await approveInHouseDb(judgeFile);
  data = (await request(url)).data;
  const inHouseGup = phase(data, [candidate.id], 'gup', 1);
  const rejectedInHouse = await request('/judge-assignments/auto?eventName=A', 'POST', {
    revision: data.revision, sourceRevision: data.sourceRevision, phase: inHouseGup
  });
  assert.equal(rejectedInHouse.status, 400);
  assert.match(rejectedInHouse.data.error, /competing in this phase/);

  const eligibilityDb = new sqlite3.Database(eventFile);
  try {
    await run(eligibilityDb, 'UPDATE competitors SET individualCompetitionOptIn=0 WHERE id=1');
  } finally { await new Promise((resolve, reject) => eligibilityDb.close(error => error ? reject(error) : resolve())); }
  data = (await request(url)).data;
  const teamOnlyCandidate = data.judges.find((judge) => judge.id === member.associationId);
  assert.equal(teamOnlyCandidate.individualCompetitionOptIn, false);
  const teamOnlyBlackBeltPhase = phase(data, [teamOnlyCandidate.id], 'black-belt', 1);
  const teamOnlyGupPhase = phase(data, [teamOnlyCandidate.id], 'gup', 1);
  result = await request(url, 'PUT', {
    revision: data.revision, sourceRevision: data.sourceRevision,
    phases: { P1: teamOnlyBlackBeltPhase, P2: teamOnlyGupPhase }
  });
  assert.equal(result.status, 200, 'a team-only competitor may be available for both individual phases');
  assert.deepEqual(result.data.phases.P1.available, [teamOnlyCandidate.id]);
  assert.deepEqual(result.data.phases.P2.available, [teamOnlyCandidate.id]);
});

test('In-House competitor approval adds only to Ring Judges and never assigns uncertified competitors', async (t) => {
  const { request, eventsRoot, eventFile, judgeFile } = await setup(t);
  const configFile = path.join(eventsRoot, 'A', 'event-config.json');
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  fs.writeFileSync(configFile, JSON.stringify({ ...config, scope: 'in-house' }));
  await approveInHouseDb(judgeFile);
  const db = new sqlite3.Database(eventFile);
  try {
    await run(db, `INSERT INTO competitors(id,firstName,lastName,associationNumber,rank,age,ageAsOf)
      VALUES(1,'Jordan','Test','UNMATCHED','D1',25,'2026-01-15')`);
  } finally { await new Promise((resolve) => db.close(resolve)); }

  const directory = await request('/ring-judges?eventName=A');
  assert.equal(directory.data.eventScope, 'in-house');
  const review = await request('/ring-judges/in-house-competitors?eventName=A');
  assert.equal(review.status, 200);
  assert.deepEqual(review.data.candidates.map((candidate) => candidate.associationNumber), ['UNMATCHED']);
  assert.equal((await request('/ring-judges/in-house-competitors?eventName=B')).status, 400);
  assert.equal((await request('/ring-judges/approve-in-house-competitors?eventName=A', 'POST', {
    revision: directory.data.revision, candidateRevision: 'stale', competitorIds: ['1']
  })).status, 409);

  const approved = await request('/ring-judges/approve-in-house-competitors?eventName=A', 'POST', {
    revision: directory.data.revision, candidateRevision: review.data.candidateRevision, competitorIds: ['1']
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.judges[0].priority, 4);
  assert.equal(approved.data.judges[0].certification, 'UNKNOWN');
  assert.equal(approved.data.judges[0].flaggedForReview, false);
  const assignments = await request('/judge-assignments?eventName=A');
  assert.ok(!assignments.data.judges.some((judge) => judge.id === 'UNMATCHED'));
});

test('saves reject invalid qualification, unconfirmed availability, double booking, stale sources and operational locks', async (t) => {
  const { request, eventFile, eventsRoot, judgeFile } = await setup(t);
  let data = (await request(url)).data;
  const draft = phase(data, ['SIM-R-041', 'SIM-R-137'], 'gup', 1);
  draft.assignments = { [draft.rings[0]]: { center: ['SIM-R-041'], corner: [], sktk: [] } };
  const save = () => request(url, 'PUT', { revision: data.revision, sourceRevision: data.sourceRevision,
    phases: { P1: data.phases.P1, P2: draft } });
  assert.equal((await save()).status, 400);
  draft.assignments[draft.rings[0]] = { center: [], corner: ['SIM-R-137'], sktk: [] };
  assert.equal((await save()).status, 400);
  draft.assignments[draft.rings[0]] = { center: [], corner: ['SIM-R-041'], sktk: ['SIM-R-041'] };
  assert.equal((await save()).status, 400);
  draft.available = []; draft.assignments[draft.rings[0]] = { center: [], corner: ['SIM-R-041'], sktk: [] };
  assert.equal((await save()).status, 400);
  draft.assignments = {};
  const directory = await readVolunteerDirectory(eventFile);
  await replaceVolunteerDirectory(eventFile, directory.revision, directory);
  assert.equal((await save()).status, 409);
  data = (await request(url)).data;
  const configFile = path.join(eventsRoot, 'A', 'event-config.json');
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  fs.writeFileSync(configFile, JSON.stringify({ ...config, ringConfigX: 3 }));
  assert.equal((await save()).status, 409);
  data = (await request(url)).data;
  const rosterDb = new sqlite3.Database(eventFile);
  try { await run(rosterDb, `INSERT INTO competitors(id,firstName,lastName,associationNumber,rank,age,ageAsOf)
    VALUES(1,'Other','Competitor','OTHER','D1',30,'2026-01-15')`); }
  finally { await new Promise((resolve) => rosterDb.close(resolve)); }
  assert.equal((await save()).status, 409);
  data = (await request(url)).data;
  const db = new sqlite3.Database(judgeFile);
  try { await run(db, 'UPDATE judge_management_settings SET revision=revision+1'); }
  finally { await new Promise((resolve) => db.close(resolve)); }
  assert.equal((await save()).status, 409);
  data = (await request(url)).data;
  let response = await save();
  assert.equal(response.status, 200);
  assert.equal((await save()).status, 409);
  data = response.data;
  fs.writeFileSync(path.join(eventsRoot, 'A', 'ring-assignments.json'), JSON.stringify({ rings: {}, eventStartedAt: '2026-01-15' }));
  assert.equal((await save()).status, 409);
});

test('date-based rank, age, expiration and identity issues block assignments without leaking private DOB', async (t) => {
  const { request, eventFile, judgeFile } = await setup(t);
  const db = new sqlite3.Database(judgeFile);
  try {
    await run(db, "UPDATE judges SET first_name='Different' WHERE association_id='SIM-R-041'");
    await run(db, "UPDATE judges SET certification_granted_at='2026-01-16' WHERE association_id='SIM-R-042'");
    await run(db, "UPDATE judges SET rank='CDB' WHERE association_id='SIM-R-045'");
  } finally { await new Promise((resolve) => db.close(resolve)); }
  const directory = await readVolunteerDirectory(eventFile);
  directory.volunteers.find((row) => row.associationNumber.toUpperCase() === 'SIM-R-043').rank = 'D2';
  directory.volunteers.find((row) => row.associationNumber.toUpperCase() === 'SIM-R-044').ageAsOf = '2025-01-15';
  directory.volunteers.find((row) => row.associationNumber.toUpperCase() === 'SIM-R-145').age = 15;
  directory.volunteers.find((row) => row.associationNumber.toUpperCase() === 'SIM-R-045').rank = 'CDB';
  await replaceVolunteerDirectory(eventFile, directory.revision, directory);
  const data = (await request(url)).data;
  for (const id of ['SIM-R-041', 'SIM-R-042', 'SIM-R-043', 'SIM-R-044', 'SIM-R-145']) {
    assert.ok(Object.values(data.judges.find((judge) => judge.id === id).roles).every((allowed) => !allowed), id);
  }
  const cdb = data.judges.find((judge) => judge.id === 'SIM-R-045');
  assert.equal(cdb.roles.corner, false);
  assert.equal(cdb.roles.sktk, true);
});

test('P1 keeps Center at D3+ and lowers the Corner floor to D2 only without an individual D3 competitor', async (t) => {
  const { request, eventFile } = await setup(t);
  let data = (await request(url)).data;
  const choDan = { rank: 'D1', p1SamDanCompetitor: false, sources: [], roles: { center: true, corner: true, sktk: true } };
  const eDanWithoutSamDans = { rank: 'D2', p1SamDanCompetitor: false, sources: [], roles: { center: true, corner: true, sktk: true } };
  const eDanWithSamDans = { ...eDanWithoutSamDans, p1SamDanCompetitor: true };
  assert.equal(canServe(choDan, { discipline: 'black-belt' }, 'corner', 'P1'), false);
  assert.equal(canServe(eDanWithoutSamDans, { discipline: 'black-belt' }, 'corner', 'P1'), true);
  assert.equal(canServe(eDanWithSamDans, { discipline: 'black-belt' }, 'corner', 'P1'), false);
  for (const judge of [choDan, eDanWithoutSamDans, eDanWithSamDans]) {
    assert.equal(canServe(judge, { discipline: 'black-belt' }, 'center', 'P1'), false);
    assert.equal(canServe(judge, { discipline: 'black-belt' }, 'sktk', 'P1'), true);
    assert.equal(canServe(judge, { discipline: 'gup' }, 'corner', 'P2'), true);
  }
  const lowRankCenter = { id: 'LOW-CENTER', rank: 'D2', p1SamDanCompetitor: false, sources: ['volunteer'],
    roles: { center: true, corner: true, sktk: true } };
  assert.throws(() => validatePhase({
    discipline: 'black-belt', rings: ['A1'], available: ['LOW-CENTER'], arbitrators: [],
    assignments: { A1: { center: ['LOW-CENTER'], corner: [], sktk: [] } }
  }, ['A1'], [lowRankCenter], true, 'P1'), /not qualified/);

  const restricted = ['D1', 'D2'].map((rank) => {
    const judge = data.judges.find((candidate) =>
      candidate.rank === rank && candidate.certification === 'CORNER' && candidate.roles.sktk);
    assert.ok(judge, `expected a ${rank} Corner judge eligible for SK/TK`);
    return judge;
  });
  assert.equal(restricted.find((judge) => judge.rank === 'D2').p1SamDanCompetitor, false);
  const choDanCandidate = restricted.find((judge) => judge.rank === 'D1');
  const eDanCandidate = restricted.find((judge) => judge.rank === 'D2');
  const choDanPhase = phase(data, [choDanCandidate.id], 'black-belt', 1);
  choDanPhase.assignments = { A1: { center: [], corner: [choDanCandidate.id], sktk: [] } };
  const rejectedChoDan = await request(url, 'PUT', {
    revision: data.revision, sourceRevision: data.sourceRevision,
    phases: { P1: choDanPhase, P2: data.phases.P2 }
  });
  assert.equal(rejectedChoDan.status, 400, 'Cho Dan remains below the P1 Corner floor');

  const eDanPhase = phase(data, [eDanCandidate.id], 'black-belt', 1);
  eDanPhase.assignments = { A1: { center: [], corner: [eDanCandidate.id], sktk: [] } };
  const eDanAllowed = await request(url, 'PUT', {
    revision: data.revision, sourceRevision: data.sourceRevision,
    phases: { P1: eDanPhase, P2: data.phases.P2 }
  });
  assert.equal(eDanAllowed.status, 200, 'E Dan may corner when no individual Sam Dan competes in P1');

  const rosterDb = new sqlite3.Database(eventFile);
  try {
    await run(rosterDb, `INSERT INTO competitors(id,firstName,lastName,associationNumber,rank,age,ageAsOf)
      VALUES(1,'Sam','Competitor','UNMATCHED-SAM','D3',18,'2026-01-15')`);
  } finally { await new Promise((resolve, reject) => rosterDb.close(error => error ? reject(error) : resolve())); }
  data = (await request(url)).data;
  assert.equal(data.judges[0].p1SamDanCompetitor, true);
  const restrictedDan = data.judges.find((judge) => judge.id === eDanCandidate.id);
  const restrictedPhase = phase(data, [restrictedDan.id], 'black-belt', 1);
  restrictedPhase.assignments = { A1: { center: [], corner: [restrictedDan.id], sktk: [] } };
  const rejectedEDan = await request(url, 'PUT', {
    revision: data.revision, sourceRevision: data.sourceRevision,
    phases: { P1: restrictedPhase, P2: data.phases.P2 }
  });
  assert.equal(rejectedEDan.status, 400, 'an individual Sam Dan keeps the Corner floor at D3');

  const participationDb = new sqlite3.Database(eventFile);
  try {
    await run(participationDb, 'UPDATE competitors SET individualCompetitionOptIn=0 WHERE id=1');
  } finally { await new Promise((resolve, reject) => participationDb.close(error => error ? reject(error) : resolve())); }
  data = (await request(url)).data;
  assert.equal(data.judges[0].p1SamDanCompetitor, false, 'team-only Sam Dans do not raise the Individual Corner floor');
  const teamOnlyEDan = data.judges.find((judge) => judge.id === eDanCandidate.id);
  const teamOnlyPhase = phase(data, [teamOnlyEDan.id], 'black-belt', 1);
  teamOnlyPhase.assignments = { A1: { center: [], corner: [teamOnlyEDan.id], sktk: [] } };
  const teamOnlyEDanAllowed = await request(url, 'PUT', {
    revision: data.revision, sourceRevision: data.sourceRevision,
    phases: { P1: teamOnlyPhase, P2: data.phases.P2 }
  });
  assert.equal(teamOnlyEDanAllowed.status, 200);

  data = teamOnlyEDanAllowed.data;
  const p1 = phase(data, restricted.map((judge) => judge.id), 'black-belt', 1);
  p1.assignments = { A1: { center: [], corner: [], sktk: restricted.map((judge) => judge.id) } };
  const allowed = await request(url, 'PUT', {
    revision: data.revision, sourceRevision: data.sourceRevision,
    phases: { P1: p1, P2: data.phases.P2 }
  });
  assert.equal(allowed.status, 200, 'Cho Dan and E Dan officials remain eligible for P1 SK/TK');
  data = allowed.data;
  const qualifiedGup = data.judges.find((judge) =>
    /^G/.test(judge.rank) && judge.certification === 'SK_TK' && judge.roles.sktk);
  assert.ok(qualifiedGup, 'expected a rank-qualified Gup SK/TK candidate');
  const withGupSktk = phase(data, [restricted[0].id, qualifiedGup.id], 'black-belt', 1);
  withGupSktk.assignments = { A1: { center: [], corner: [], sktk: [restricted[0].id, qualifiedGup.id] } };
  const gupAllowed = await request(url, 'PUT', {
    revision: data.revision, sourceRevision: data.sourceRevision,
    phases: { P1: withGupSktk, P2: data.phases.P2 }
  });
  assert.equal(gupAllowed.status, 200, 'qualified Gup ranks can serve P1 SK/TK');
});

test('Gup rings use one Center, either two or four Corners, and one or two SK/TKs', async (t) => {
  const { request } = await setup(t);
  let data = (await request(url)).data;
  const center = data.judges.find((judge) => judge.roles.center);
  const corners = data.judges.filter((judge) => judge.roles.corner && judge.id !== center.id).slice(0, 4);
  const scorekeepers = data.judges.filter((judge) => judge.roles.sktk &&
    judge.id !== center.id && !corners.some((corner) => corner.id === judge.id)).slice(0, 3);
  assert.equal(corners.length, 4);
  assert.equal(scorekeepers.length, 3);
  const p2 = phase(data, [center.id, ...corners.map((judge) => judge.id), ...scorekeepers.map((judge) => judge.id)], 'gup', 1);
  const save = (assignment) => request(url, 'PUT', {
    revision: data.revision, sourceRevision: data.sourceRevision,
    phases: { P1: data.phases.P1, P2: { ...p2, assignments: { A1: assignment } } }
  });
  let result = await save({ center: [center.id], corner: corners.slice(0, 2).map((judge) => judge.id),
    sktk: [scorekeepers[0].id] });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  data = result.data;
  result = await save({ center: [center.id], corner: corners.map((judge) => judge.id),
    sktk: scorekeepers.slice(0, 2).map((judge) => judge.id) });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  data = result.data;
  result = await save({ center: [center.id], corner: corners.slice(0, 3).map((judge) => judge.id),
    sktk: [scorekeepers[0].id] });
  assert.equal(result.status, 400);
  result = await save({ center: [center.id], corner: corners.slice(0, 2).map((judge) => judge.id),
    sktk: [] });
  assert.equal(result.status, 400, 'a staffed Gup ring must include at least one SK/TK');
  result = await save({ center: [center.id], corner: corners.slice(0, 2).map((judge) => judge.id),
    sktk: scorekeepers.map((judge) => judge.id) });
  assert.equal(result.status, 400);
});

test('P2 Gup corners accept qualified Cho Dan and E Dan judges', async (t) => {
  const { request, eventFile, judgeFile } = await setup(t);
  let data = (await request(url)).data;
  const lowerCorners = data.judges.filter((judge) => judge.rank === 'D1' && judge.roles.corner).slice(0, 2);
  assert.equal(lowerCorners.length, 2);
  const db = new sqlite3.Database(judgeFile);
  try { await run(db, 'UPDATE judges SET rank=? WHERE association_id=?', ['D2', lowerCorners[1].associationId]); }
  finally { await new Promise((resolve) => db.close(resolve)); }
  const directory = await readVolunteerDirectory(eventFile);
  directory.volunteers.find((row) => row.associationNumber.toUpperCase() === lowerCorners[1].associationId.toUpperCase()).rank = 'D2';
  await replaceVolunteerDirectory(eventFile, directory.revision, directory);
  data = (await request(url)).data;
  const d1 = data.judges.find((judge) => judge.rank === 'D1' && judge.roles.corner);
  const d2 = data.judges.find((judge) => judge.rank === 'D2' && judge.roles.corner);
  const center = data.judges.find((judge) => judge.roles.center);
  const sktk = data.judges.find((judge) => judge.roles.sktk &&
    ![center.id, d1.id, d2.id].includes(judge.id));
  assert.ok(sktk);
  const p2 = phase(data, [center.id, d1.id, d2.id, sktk.id], 'gup', 1);
  p2.assignments = { [p2.rings[0]]: { center: [center.id], corner: [d1.id, d2.id], sktk: [sktk.id] } };
  const result = await request(url, 'PUT', {
    revision: data.revision, sourceRevision: data.sourceRevision,
    phases: { P1: data.phases.P1, P2: p2 }
  });
  assert.equal(result.status, 200, JSON.stringify(result.data));
});

test('assignment optimization preserves staffing before progression and returns unique valid positions', () => {
  const judge = (id, roles, certification = 'CORNER', needs = false) => ({
    id, roles: { center: false, corner: false, sktk: false, ...roles }, certification,
    progression: { targetLevel: certification === 'SK_TK' ? 'CORNER' : 'REGIONAL', requiredExperience: needs ? 2 : 0, experienceCount: 0 }
  });
  const judges = [judge('center', { center: true, corner: true, sktk: true }, 'REGIONAL'),
    ...Array.from({ length: 5 }, (_, i) => judge(`corner${i}`, { corner: true, sktk: true }, 'CORNER', i === 4)),
    judge('sk', { sktk: true }, 'SK_TK', true)];
  const result = autoAssign(judges, ['A1', 'A2'], 'black-belt');
  assert.equal(result.operatingRings, 1);
  assert.ok(result.assignments.A1.corner.includes('corner4'));
  assert.ok(result.assignments.A1.sktk.includes('sk'));
  assert.equal(result.assignments.A1.center[0], 'center');
  for (const [role, min] of Object.entries(minimums('black-belt'))) assert.ok(result.assignments.A1[role].length >= min);
  assert.equal(progressionOpportunity(judge('x', { corner: true }, 'CORNER', true), 'center'), false);
  const all = Object.values(result.assignments).flatMap((ring) => Object.values(ring).flat());
  assert.equal(new Set(all).size, all.length);
});

test('Black Belt auto-assignment targets two SK/TKs and falls back to one when needed', () => {
  const centerJudges = Array.from({ length: 2 }, (_, index) =>
    ({ id: `center-${index}`, roles: { center: true, corner: false, sktk: false } }));
  const cornerJudges = Array.from({ length: 8 }, (_, index) =>
    ({ id: `corner-${index}`, roles: { center: false, corner: true, sktk: false } }));
  const scorekeepers = Array.from({ length: 4 }, (_, index) =>
    ({ id: `sktk-${index}`, roles: { center: false, corner: false, sktk: true } }));
  const ideal = autoAssign([...centerJudges, ...cornerJudges, ...scorekeepers], ['A1', 'A2'], 'black-belt');
  assert.equal(ideal.operatingRings, 2);
  assert.deepEqual(['A1', 'A2'].map((ring) => ideal.assignments[ring].sktk.length), [2, 2]);

  const fallback = autoAssign(
    [...centerJudges, ...cornerJudges, ...scorekeepers.slice(0, 1)], ['A1', 'A2'], 'black-belt');
  assert.equal(fallback.operatingRings, 1);
  assert.equal(fallback.assignments.A1.sktk.length, 1);

  const mixed = autoAssign(
    [...centerJudges, ...cornerJudges, ...scorekeepers.slice(0, 3)], ['A1', 'A2'], 'black-belt');
  assert.equal(mixed.operatingRings, 2);
  assert.deepEqual(['A1', 'A2'].map((ring) => mixed.assignments[ring].sktk.length).sort(), [1, 2]);
});

test('Black Belt auto-assignment maximizes minimum-staffed rings before filling SK/TK targets', () => {
  const centers = Array.from({ length: 3 }, (_, index) => ({
    id: `center-${index}`, certification: 'REGIONAL',
    roles: { center: true, corner: false, sktk: false }
  }));
  const corners = Array.from({ length: 12 }, (_, index) => ({
    id: `corner-${index}`, certification: 'CORNER',
    roles: { center: false, corner: true, sktk: false }
  }));
  const scorekeepers = Array.from({ length: 4 }, (_, index) => ({
    id: `sktk-${index}`, certification: 'SK_TK',
    roles: { center: false, corner: false, sktk: true }
  }));

  const result = autoAssign([...centers, ...corners, ...scorekeepers], ['A1', 'A2', 'B1'], 'black-belt');

  assert.equal(result.operatingRings, 3);
  for (const ring of Object.values(result.assignments)) {
    assert.equal(ring.center.length, 1);
    assert.equal(ring.corner.length, 4);
    assert.ok(ring.sktk.length >= 1);
  }
  assert.deepEqual(['A1', 'A2', 'B1'].map((ring) => result.assignments[ring].sktk.length).sort(), [1, 1, 2]);
});

test('Black Belt auto-assignment staffs only the resource-supported rings when all rings are selected', () => {
  const centers = Array.from({ length: 3 }, (_, index) => ({
    id: `center-${index}`, roles: { center: true, corner: false, sktk: false }
  }));
  const corners = Array.from({ length: 12 }, (_, index) => ({
    id: `corner-${index}`, roles: { center: false, corner: true, sktk: false }
  }));
  const scorekeepers = Array.from({ length: 3 }, (_, index) => ({
    id: `sktk-${index}`, roles: { center: false, corner: false, sktk: true }
  }));
  const rings = ['A1', 'A2', 'B1', 'B2'];

  const result = autoAssign([...centers, ...corners, ...scorekeepers], rings, 'black-belt');

  assert.equal(result.operatingRings, 3);
  for (const ring of rings.slice(0, 3)) {
    assert.equal(result.assignments[ring].center.length, 1);
    assert.equal(result.assignments[ring].corner.length, 4);
    assert.equal(result.assignments[ring].sktk.length, 1);
  }
  assert.deepEqual(result.assignments.B2, { center: [], corner: [], sktk: [] });
});

test('Gup auto-assignment targets two SK/TKs with one as fallback', () => {
  const center = { id: 'center', roles: { center: true, corner: false, sktk: false } };
  const centers = [center, { id: 'center-2', roles: { center: true, corner: false, sktk: false } }];
  const corners = Array.from({ length: 8 }, (_, index) => ({
    id: `corner-${index}`, roles: { center: false, corner: true, sktk: false }
  }));
  const scorekeepers = Array.from({ length: 4 }, (_, index) => ({
    id: `sktk-${index}`, roles: { center: false, corner: false, sktk: true }
  }));
  const ideal = autoAssign([...centers, ...corners, ...scorekeepers], ['A1', 'A2'], 'gup');
  assert.equal(ideal.operatingRings, 2);
  for (const ring of Object.values(ideal.assignments)) {
    assert.equal(ring.center.length, 1);
    assert.equal(ring.corner.length, 4);
    assert.equal(ring.sktk.length, 2);
  }

  const mixed = autoAssign([...centers, ...corners, ...scorekeepers.slice(0, 3)], ['A1', 'A2'], 'gup');
  assert.equal(mixed.operatingRings, 2);
  assert.deepEqual(['A1', 'A2'].map((ring) => mixed.assignments[ring].sktk.length).sort(), [1, 2]);
});

test('higher priority wins role selection before progression opportunity', () => {
  const candidate = (id, priority, roles, progression = null) => ({
    id, priority, roles: { center: false, corner: false, sktk: false, ...roles },
    certification: 'REGIONAL', progression
  });
  const judges = [
    candidate('high-priority', 6, { center: true }),
    candidate('low-priority-progression', 4, { center: true }, {
      targetLevel: 'INTERNATIONAL', requiredExperience: 2, experienceCount: 0
    }),
    candidate('corner1', 4, { corner: true }),
    candidate('corner2', 4, { corner: true }),
    candidate('sktk', 4, { sktk: true })
  ];
  const result = autoAssign(judges, ['A1'], 'gup');
  assert.equal(result.operatingRings, 1);
  assert.deepEqual(result.assignments.A1.center, ['high-priority']);
});

test('phase review ranking guides auto-assignment ahead of the legacy priority score', () => {
  const candidate = (id, certification, role, priority, phaseReviewRank) => ({
    id, certification, priority, phaseReviewRank,
    roles: { center: role === 'center', corner: role === 'corner', sktk: role === 'sktk' }
  });
  const result = autoAssign([
    candidate('review-rank-1', 'REGIONAL', 'center', 0, 1),
    candidate('review-rank-2', 'REGIONAL', 'center', 99, 2),
    candidate('corner-1', 'CORNER', 'corner', 6),
    candidate('corner-2', 'CORNER', 'corner', 6),
    candidate('sktk', 'SK_TK', 'sktk', 6)
  ], ['A1'], 'gup');
  assert.deepEqual(result.assignments.A1.center, ['review-rank-1']);
});

test('auto-assignment favors available service opportunities, then lower certifications over International', () => {
  const official = (id, certification, role, phaseOpportunity, priority) => ({
    id, certification, phaseOpportunity, priority,
    roles: { center: role === 'center', corner: role === 'corner', sktk: role === 'sktk' }
  });
  const corners = [official('corner-1', 'CORNER', 'corner', 0, 6), official('corner-2', 'CORNER', 'corner', 0, 6)];
  const scorekeeper = official('sktk', 'SK_TK', 'sktk', 0, 6);
  const lowerCertified = official('regional', 'REGIONAL', 'center', 2, 0);
  const international = official('international', 'INTERNATIONAL', 'center', 2, 99);
  const roleResult = autoAssign([international, lowerCertified, ...corners, scorekeeper], ['A1'], 'gup');
  assert.deepEqual(roleResult.assignments.A1.center, ['regional'],
    'certification level outranks a manual priority difference');

  const previouslyServed = official('served-regional', 'REGIONAL', 'center', 0, 99);
  const notSelected = official('not-selected-international', 'INTERNATIONAL', 'center', 2, 0);
  const phaseResult = autoAssign([previouslyServed, notSelected, ...corners, scorekeeper], ['A1'], 'gup');
  assert.deepEqual(phaseResult.assignments.A1.center, ['not-selected-international'],
    'a P2 service opportunity outranks certification and manual priority');
});

test('verified service and retained retakes require an explicit award before subsequent-event Center assignment', async (t) => {
  const { request, eventsRoot, eventFile } = await setup(t);
  const associationId = 'SIM-R-041';
  const profile = async () => {
    const response = await request(`/judge-management/profile?associationId=${associationId}`);
    assert.equal(response.status, 200);
    return response.data;
  };
  let state = await profile();
  const judgeId = state.judge.id;
  const award = (grantedAt = '2026-01-15', revision = state.revision) =>
    request(`/judge-management/${judgeId}/award`, 'POST', { revision, grantedAt });
  const records = ['P1', 'P2'].map((phase) => ({
    eventId: 'step4-first', eventName: 'Step Four First Championship', eventDate: '2026-01-10',
    eventScope: 'REGIONAL', location: 'Fabricated venue', phase, role: 'CORNER_JUDGE', source: 'MANUAL'
  }));
  let response = await request('/judge-management/experience', 'POST', {
    associationId, revision: state.revision, confirmedCompleted: true, records
  });
  assert.equal(response.status, 200);
  state = await profile();
  assert.equal(state.eligibility.experienceCount, 0);
  const verify = async (ids, verified) => {
    const result = await request('/judge-management/experience-verify', 'POST', {
      associationId, revision: state.revision, ids, verified
    });
    assert.equal(result.status, 200);
    state = await profile();
  };
  await verify(state.experience.map((row) => row.id), true);
  assert.equal(state.eligibility.experienceCount, 1, 'two phases at one event count once');
  assert.equal(state.eligibility.eligible, false);
  assert.equal((await award()).status, 409);
  response = await request('/judge-management/experience', 'POST', {
    associationId, revision: state.revision, confirmedCompleted: true,
    records: [{ ...records[0], eventId: 'step4-second', eventName: 'Step Four Second Championship', eventDate: '2026-01-12' }]
  });
  assert.equal(response.status, 200);
  state = await profile();
  await verify(state.experience.filter((row) => row.eventId === 'step4-second').map((row) => row.id), true);
  assert.equal(state.eligibility.experienceCount, 2);
  assert.equal(state.eligibility.eligible, true);
  const attempts = [];
  const testAttempt = async (attempt) => {
    attempts.push({ targetLevel: 'REGIONAL', ...attempt });
    const result = await request(`/judge-management/${judgeId}`, 'PUT', {
      revision: state.revision, judge: state.judge, tests: attempts
    });
    assert.equal(result.status, 200);
    state = await profile();
    assert.equal(state.tests.length, attempts.length, 'retain previous attempts, not just latest result');
    assert.equal(state.judge.certification, 'CORNER', 'neither service nor tests auto-promote');
  };
  await testAttempt({ writtenDate: '2026-01-12', writtenScore: 79, practicalDate: '2026-01-12', practicalPassed: false });
  assert.equal(state.eligibility.writtenPassed, false);
  assert.equal(state.eligibility.practicalPassed, false);
  assert.equal((await award()).status, 409);
  await testAttempt({ writtenDate: '2026-01-13', writtenScore: 80 });
  assert.equal(state.eligibility.writtenPassed, true);
  assert.equal(state.eligibility.practicalPassed, false);
  assert.equal((await award()).status, 409);
  await testAttempt({ practicalDate: '2026-01-15', practicalPassed: true });
  assert.equal(state.eligibility.practicalPassed, true);
  assert.equal((await award('2026-01-14')).status, 409, 'cannot award before passing practical retake');
  assert.equal((await award('2026-01-16')).status, 400, 'cannot grant a future award');
  const nextFile = path.join(eventsRoot, 'B', 'tournament.db');
  let directory = await readVolunteerDirectory(nextFile);
  const officials = [associationId, 'SIM-R-042', 'SIM-R-043', 'SIM-R-145'];
  directory.volunteers = (await readVolunteerDirectory(eventFile)).volunteers
    .filter((row) => officials.includes(row.associationNumber.toUpperCase()))
    .map((row) => ({ ...row, ageAsOf: '2026-02-15', certification: 'UNKNOWN' }));
  await replaceVolunteerDirectory(nextFile, directory.revision, directory);
  const configFile = path.join(eventsRoot, 'B', 'event-config.json');
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  fs.writeFileSync(configFile, JSON.stringify({ ...config, date: '2026-02-15' }));
  const nextUrl = '/judge-assignments?eventName=B';
  const before = (await request(nextUrl)).data;
  const candidate = (data) => data.judges.find((row) => row.id === associationId);
  assert.equal(candidate(before).roles.center, false, 'ready to award is not yet a Center qualification');
  const planSktk = before.judges.find((judge) => judge.id === 'SIM-R-145' && judge.roles.sktk);
  assert.ok(planSktk);
  assert.ok(officials.includes(planSktk.id));
  const planCorners = before.judges.filter((judge) => judge.id !== associationId && judge.roles.corner).slice(0, 2);
  const plan = phase(before, [associationId, ...planCorners.map((judge) => judge.id), planSktk.id], 'gup', 1);
  plan.assignments = { [plan.rings[0]]: {
    center: [associationId], corner: planCorners.map((judge) => judge.id), sktk: [planSktk.id]
  } };
  const save = (data) => request(nextUrl, 'PUT', { revision: data.revision,
    sourceRevision: data.sourceRevision, phases: { P1: data.phases.P1, P2: plan } });
  assert.equal((await save(before)).status, 400);
  const secondId = state.experience.find((row) => row.eventId === 'step4-second').id;
  await verify([secondId], false);
  assert.equal(state.eligibility.experienceCount, 1);
  assert.equal((await award()).status, 409, 'passing tests alone cannot replace verified experience');
  await verify([secondId], true);
  assert.equal((await award('2026-01-15', state.revision - 1)).status, 409);
  response = await award();
  assert.equal(response.status, 200);
  state = await profile();
  assert.equal(state.judge.certification, 'REGIONAL');
  assert.equal(state.judge.grantedAt, '2026-01-15');
  assert.equal(state.judge.expiration, '2031-01-15');
  assert.equal(state.tests.length, 3);
  assert.equal(state.experience.length, 3);
  assert.equal((await award('2026-01-14')).status, 400, 'cannot move an award before the current certification grant');
  assert.equal((await save(before)).status, 409, 'old qualification snapshots must be reloaded after award');
  const after = (await request(nextUrl)).data;
  assert.equal(candidate(after).certification, 'REGIONAL');
  assert.equal(candidate(after).roles.center, true);
  assert.equal(candidate(after).progression.targetLevel, 'INTERNATIONAL');
  assert.equal(candidate(after).progression.experienceCount, 0, 'old Corner service does not become Center credit');
  assert.equal((await save(after)).status, 200);
  const automatic = await request('/judge-assignments/auto?eventName=B', 'POST', {
    revision: (await request(nextUrl)).data.revision, sourceRevision: after.sourceRevision,
    phaseName: 'P2', phase: { ...plan, available: officials }
  });
  assert.equal(automatic.status, 200);
  assert.equal(automatic.data.operatingRings, 1);
  assert.deepEqual(automatic.data.assignments[plan.rings[0]].center, [associationId]);
  assert.equal((await readVolunteerDirectory(nextFile)).volunteers[0].certification, 'UNKNOWN',
    'assignment reads the award without rewriting volunteer claims');
});

test('In-House approved Judge DB assignments do not require current certification expiration dates', async (t) => {
  const { request, eventsRoot, judgeFile } = await setup(t);
  const configPath = path.join(eventsRoot, 'A', 'event-config.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(configPath, JSON.stringify({ ...config, scope: 'in-house' }));
  const db = new sqlite3.Database(judgeFile);
  try { await run(db, "UPDATE judges SET certification_expiration=NULL WHERE association_id='SIM-R-009'"); }
  finally { await new Promise((resolve) => db.close(resolve)); }
  await approveInHouseDb(judgeFile);

  const data = (await request(url)).data;
  const candidate = data.judges.find((row) => row.id === 'SIM-R-009');
  assert.equal(candidate.roles.center, true);
  assert.doesNotMatch(candidate.qualificationIssue, /expiration|expires/i);
});

test('expired Center qualification and arbitrator reserves expose staffing shortfalls until explicit recertification', async (t) => {
  const { request } = await setup(t);
  const associationId = 'SIM-R-009';
  const profile = async () => {
    const response = await request(`/judge-management/profile?associationId=${associationId}`);
    assert.equal(response.status, 200);
    return response.data;
  };
  let state = await profile();
  const id = state.judge.id;
  const change = async (extra) => {
    const response = await request(`/judge-management/${id}`, 'PUT', {
      revision: state.revision, judge: state.judge, ...extra
    });
    assert.equal(response.status, 200);
    state = await profile();
  };
  await change({ judge: { ...state.judge, expiration: '2026-01-15' } });
  let data = (await request(url)).data;
  assert.equal(data.judges.find((row) => row.id === associationId).roles.center, true,
    'certificate remains usable on event-date expiration boundary');
  await change({ judge: { ...state.judge, expiration: '2026-01-14' } });
  data = (await request(url)).data;
  const candidate = data.judges.find((row) => row.id === associationId);
  assert.equal(candidate.roles.center, false);
  assert.match(candidate.qualificationIssue, /expires/);
  assert.equal(state.judge.certification, 'REGIONAL');
  assert.equal(state.eligibility.recertifying, true);
  assert.equal(state.eligibility.targetLevel, 'REGIONAL');
  assert.equal(state.eligibility.reviewRequired, true);
  const scorekeeper = data.judges.find((judge) => judge.roles.sktk &&
    ![associationId, 'SIM-R-041', 'SIM-R-042'].includes(judge.id));
  assert.ok(scorekeeper);
  const available = [associationId, 'SIM-R-041', 'SIM-R-042', scorekeeper.id];
  const draft = phase(data, available, 'gup');
  const automatic = (snapshot, overrides = {}) => request('/judge-assignments/auto?eventName=A', 'POST', {
    revision: snapshot.revision, sourceRevision: snapshot.sourceRevision,
    phaseName: 'P2', phase: { ...draft, ...overrides }
  });
  let result = await automatic(data);
  assert.equal(result.status, 200);
  assert.equal(result.data.operatingRings, 0, 'unavailable directory Centers cannot fill a volunteer staffing gap');
  assert.ok(Object.values(result.data.assignments).every((ring) => Object.values(ring).every((list) => !list.length)));
  const manual = { ...draft, assignments: { [draft.rings[0]]: { center: [associationId], corner: [], sktk: [] } } };
  assert.equal((await request(url, 'PUT', { revision: data.revision, sourceRevision: data.sourceRevision,
    phases: { P1: data.phases.P1, P2: manual } })).status, 400);
  result = await request(url, 'PUT', { revision: data.revision, sourceRevision: data.sourceRevision,
    phases: { P1: data.phases.P1, P2: { ...draft, assignments: result.data.assignments } } });
  assert.equal(result.status, 200, 'staffing shortfalls remain saveable as incomplete preparation');
  data = result.data;
  const award = () => request(`/judge-management/${id}/award`, 'POST', {
    revision: state.revision, grantedAt: '2026-01-15'
  });
  assert.equal((await award()).status, 409);
  const oldTests = [{ targetLevel: 'REGIONAL', writtenDate: '2020-01-01', writtenScore: 80,
    practicalDate: '2020-01-01', practicalPassed: true }];
  await change({ tests: oldTests });
  assert.equal(state.eligibility.writtenPassed, false);
  assert.equal((await award()).status, 409);
  const records = [10, 12].map((day) => ({
    eventId: `renewal-${day}`, eventName: `Renewal Championship ${day}`, eventDate: `2026-01-${day}`,
    location: 'Fabricated venue', eventScope: 'REGIONAL', phase: 'P1', role: 'CORNER_JUDGE', source: 'MANUAL'
  }));
  result = await request('/judge-management/experience', 'POST', {
    associationId, revision: state.revision, confirmedCompleted: true, records
  });
  assert.equal(result.status, 200);
  state = await profile();
  assert.equal(state.eligibility.eligible, false, 'unverified logs do not satisfy Regional recertification');
  result = await request('/judge-management/experience-verify', 'POST', {
    associationId, revision: state.revision, ids: state.experience.map((row) => row.id), verified: true
  });
  assert.equal(result.status, 200);
  state = await profile();
  assert.equal(state.eligibility.eligible, true);
  assert.equal(state.eligibility.writtenPassed, false);
  await change({ tests: [...oldTests, { targetLevel: 'REGIONAL', writtenDate: '2026-01-15', writtenScore: 80,
    practicalDate: '2026-01-15', practicalPassed: true }] });
  result = await award();
  assert.equal(result.status, 200);
  state = await profile();
  assert.equal(state.judge.certification, 'REGIONAL', 'recertification preserves the level, not International promotion');
  assert.equal(state.judge.expiration, '2031-01-15');
  assert.equal(state.tests.length, 2);
  assert.equal(state.experience.length, 2);
  assert.equal((await automatic(data)).status, 409, 'renewal invalidates stale preparation snapshots');
  data = (await request(url)).data;
  assert.equal(data.judges.find((row) => row.id === associationId).roles.center, true);
  for (const count of [8, 16, 20]) {
    result = await automatic(data, { rings: data.rings.slice(0, count) });
    assert.equal(result.status, 200);
    assert.equal(result.data.operatingRings, 1, 'four available officials staff only one Gup ring');
    const used = Object.values(result.data.assignments).flatMap((ring) => Object.values(ring).flat());
    assert.equal(used.length, 4);
    assert.equal(result.data.assignments[data.rings[0]].sktk.length, 1);
    assert.equal(new Set(used).size, 4);
    assert.ok(used.every((member) => available.includes(member)));
  }
  result = await automatic(data, { discipline: 'black-belt' });
  assert.equal(result.data.operatingRings, 0, 'two Corners are insufficient for a BB ring');
  result = await automatic(data, { arbitrators: [associationId] });
  assert.equal(result.data.operatingRings, 0, 'reserved arbitrator cannot double as the only Center');
  result = await automatic(data, { available: [] });
  assert.equal(result.data.operatingRings, 0);
  assert.deepEqual((await profile()).experience, state.experience, 'planning never creates service or credit');
});
