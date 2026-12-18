const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const sqlite3 = require('sqlite3');
const { initializeJudgeDatabase } = require('../db/judgeManagement');
const { createJudgeManagementRouter, evaluateEligibility } = require('../backend/judgeManagementRoutes');
const { apiRoles } = require('../backend/browserPermissions');

test('In-House roster draft endpoints are no longer exposed', () => {
  assert.equal(apiRoles('GET', '/api/in-house-judge-draft'), null);
  assert.equal(apiRoles('POST', '/api/in-house-judge-draft/start'), null);
  assert.equal(apiRoles('POST', '/api/in-house-judge-draft/publish'), null);
});

test('Judge Management selects the requested shared database without mixing records', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-environments-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const liveFile = path.join(dir, 'live.db');
  const simulationFile = path.join(dir, 'simulation.db');
  const inHouseFile = path.join(dir, 'in-house.db');
  await initializeJudgeDatabase(liveFile);
  await initializeJudgeDatabase(simulationFile);
  await initializeJudgeDatabase(inHouseFile);
  const app = express(); app.use(express.json());
  app.use((req, res, next) => {
    res.locals.accountSession = {
      account: { userId: 'test-coordinator', roles: [req.get('x-role') || 'judging-coordinator'] }
    };
    next();
  });
  app.use('/api', createJudgeManagementRouter({
    file: liveFile,
    fileForRequest: (req) => ({
      simulation: simulationFile, 'in-house': inHouseFile
    }[req.get('x-judge-environment')] || liveFile),
    allowSimulationForRequest: (req) => req.get('x-judge-environment') === 'simulation',
    allowManualJudgeEntryForRequest: (req) => ['simulation', 'in-house'].includes(req.get('x-judge-environment')),
    databaseLabelForRequest: (req) => ({
      simulation: 'Simulation', 'in-house': 'In-House'
    }[req.get('x-judge-environment')] || 'Live')
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const request = async (endpoint, environment = 'live', method = 'GET', body, role = 'judging-coordinator') => {
    const response = await fetch(base + endpoint, {
      method,
      headers: {
        'X-Judge-Environment': environment, 'X-Role': role,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: response.status, data: await response.json() };
  };
  const live = await request('/judge-management');
  const simulation = await request('/judge-management', 'simulation');
  const inHouse = await request('/judge-management', 'in-house');
  assert.deepEqual((await request('/judge-management/status')).data, { exists: true, count: 0 });
  assert.deepEqual((await request('/judge-management/status', 'simulation')).data, { exists: true, count: 0 });
  assert.deepEqual((await request('/judge-management/status', 'in-house')).data, { exists: true, count: 0 });
  const emptyApproval = await request('/judge-management/approval', 'in-house', 'POST',
    { revision: inHouse.data.revision });
  assert.equal(emptyApproval.status, 409);
  assert.match(emptyApproval.data.error, /Populate the In-House Judge DB/);
  assert.equal(live.data.databaseLabel, 'Live');
  assert.equal(live.data.manualJudgeEntryAllowed, false);
  assert.equal(simulation.data.databaseLabel, 'Simulation');
  assert.equal(simulation.data.manualJudgeEntryAllowed, true);
  assert.equal(inHouse.data.databaseLabel, 'In-House');
  assert.equal(inHouse.data.judgeEnvironment, 'in-house');
  assert.equal(inHouse.data.manualJudgeEntryAllowed, true);
  const liveCreate = await request('/judge-management', 'live', 'POST', {
    revision: live.data.revision,
    judge: {
      associationId: 'LIVE-MANUAL', firstName: 'Manual', lastName: 'Judge',
      school: 'School', rank: 'D1', certification: 'SK_TK',
      expiration: '2030-01-01', status: 'Active', notes: ''
    }
  });
  assert.equal(liveCreate.status, 403);
  assert.match(liveCreate.data.error, /CSV import/);
  const liveCsvImport = await request('/judge-management-import', 'live', 'POST', {
    revision: live.data.revision,
    csv: 'associationId,firstName,lastName\nLIVE-1,Official,Judge'
  });
  assert.equal(liveCsvImport.status, 403);
  assert.match(liveCsvImport.data.error, /official tournament setup/);
  for (const [endpoint, method, body] of [
    ['/judge-management/1', 'PUT', { revision: 0, judge: {} }],
    ['/judge-management/1/award', 'POST', { revision: 0, grantedAt: '2040-01-15' }],
    ['/judge-management/delete', 'POST', { revision: 0, ids: [1] }],
    ['/judge-management/reset', 'POST', { revision: 0, confirmation: 'CLEAR ALL JUDGES' }]
  ]) {
    const response = await request(endpoint, 'live', method, body);
    assert.equal(response.status, 403, `${method} ${endpoint} must remain import-only`);
    assert.match(response.data.error, /Live Judge DB is import-only/);
  }
  const created = await request('/judge-management', 'simulation', 'POST', {
    revision: simulation.data.revision,
    judge: {
      associationId: 'SIM-ONLY', firstName: 'Simulation', lastName: 'Judge',
      school: 'Fabricated', rank: 'D1', certification: 'SK_TK',
      expiration: '2030-01-01', status: 'Active', notes: ''
    }
  });
  assert.equal(created.status, 200);
  assert.equal(created.data.simulationMode, true);
  assert.deepEqual((await request('/judge-management/status', 'simulation')).data, { exists: true, count: 1 });
  assert.deepEqual((await request('/judge-management/status')).data, { exists: true, count: 0 });
  assert.deepEqual((await request('/judge-management/status', 'in-house')).data, { exists: true, count: 0 });
  assert.deepEqual((await request('/judge-management')).data.judges, []);
  const localJudge = await request('/judge-management', 'in-house', 'POST', {
    revision: inHouse.data.revision,
    judge: {
      associationId: 'LOCAL-ONLY', firstName: 'Local', lastName: 'Judge',
      school: 'School', rank: 'D1', certification: 'UNCERTIFIED',
      expiration: '', status: 'Active', notes: ''
    }
  });
  assert.equal(localJudge.status, 200);
  assert.deepEqual((await request('/judge-management', 'in-house')).data.judges.map((judge) => judge.associationId), ['LOCAL-ONLY']);
  let localState = (await request('/judge-management', 'in-house')).data;
  assert.deepEqual(localState.certificationHistory.map((entry) => [
    entry.associationId, entry.previousCertification, entry.certification, entry.changedBy
  ]), [['LOCAL-ONLY', 'UNKNOWN', 'UNCERTIFIED', 'test-coordinator']]);
  assert.equal((await request('/judge-management/approval', 'live', 'POST',
    { revision: localState.revision })).status, 400);
  const deniedApproval = await request('/judge-management/approval', 'in-house', 'POST',
    { revision: localState.revision }, 'event-coordinator');
  assert.equal(deniedApproval.status, 403);
  const approval = await request('/judge-management/approval', 'in-house', 'POST',
    { revision: localState.revision });
  assert.equal(approval.status, 200);
  assert.equal(approval.data.approved, true);
  assert.equal(approval.data.approvedBy, 'test-coordinator');
  localState = (await request('/judge-management', 'in-house')).data;
  assert.equal(localState.inHouseApproval.approved, true);

  const localRecord = localState.judges[0];
  const certified = await request('/judge-management/1', 'in-house', 'PUT', {
    revision: localState.revision,
    judge: { ...localRecord, certification: 'SK_TK', expiration: '2030-01-01' }
  });
  assert.equal(certified.status, 200);
  assert.equal(certified.data.inHouseApproval.approved, false);
  localState = (await request('/judge-management', 'in-house')).data;
  assert.deepEqual(localState.certificationHistory.slice(0, 2).map((entry) => [
    entry.previousCertification, entry.certification, entry.changedBy
  ]), [['UNCERTIFIED', 'SK_TK', 'test-coordinator'], ['UNKNOWN', 'UNCERTIFIED', 'test-coordinator']]);
  const inHouseDb = new sqlite3.Database(inHouseFile);
  const retainedJudge = localState.judges[0];
  await new Promise((resolve, reject) => inHouseDb.run(`INSERT INTO judge_experience
    (judge_id,event_name,event_date,location,role,event_scope,log_verified,event_id,phase,source,source_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  [retainedJudge.id, 'Legacy Practice', '2026-01-01', 'Studio', 'CORNER_JUDGE',
    'IN_HOUSE', 0, 'legacy-practice', '', 'MANUAL', null], (error) => error ? reject(error) : resolve()));
  await new Promise((resolve, reject) => inHouseDb.close((error) => error ? reject(error) : resolve()));
  const savedWithoutExperience = await request('/judge-management/1', 'in-house', 'PUT', {
    revision: localState.revision,
    judge: retainedJudge,
    tests: [],
    experience: []
  });
  assert.equal(savedWithoutExperience.status, 200);
  assert.deepEqual(savedWithoutExperience.data.experience, []);
  localState = savedWithoutExperience.data;
  const verifyDb = new sqlite3.Database(inHouseFile);
  const retained = await new Promise((resolve, reject) => verifyDb.all(
    'SELECT event_name FROM judge_experience WHERE judge_id = ?', [retainedJudge.id],
    (error, rows) => error ? reject(error) : resolve(rows)));
  await new Promise((resolve, reject) => verifyDb.close((error) => error ? reject(error) : resolve()));
  assert.deepEqual(retained, [{ event_name: 'Legacy Practice' }]);
  const blockedExperienceWrites = [
    ['/judge-management/experience', 'POST', { associationId: 'LOCAL-ONLY', records: [] }],
    ['/judge-management/service-packets/packet/import', 'POST', { eventName: 'Practice', confirmImport: true }],
    ['/judge-management/service-packets/packet/replacement-reviews', 'PUT', { eventName: 'Practice', reviews: [] }],
    ['/judge-management/experience/1/reject', 'POST', { reason: 'Rejected' }],
    ['/judge-management/experience/1', 'PUT', { confirmedRoleAdjustment: true, record: { role: 'JUDGE' } }],
    ['/judge-management/experience/simulation-reset', 'DELETE', { confirmedReset: true, eventId: 'practice', experienceIds: [1] }],
    ['/judge-management/experience/1', 'DELETE', { confirmedWithdrawal: true }],
    ['/judge-management/experience-verify', 'POST', { associationId: 'LOCAL-ONLY', ids: [1], verified: true }],
    ['/judge-management/experience/verify-simulation', 'POST', { confirmedApproval: true, eventId: 'practice' }]
  ];
  for (const [endpoint, method, body] of blockedExperienceWrites) {
    const denied = await request(endpoint, 'in-house', method, { ...body, revision: localState.revision });
    assert.equal(denied.status, 403, `${method} ${endpoint} must not modify In-House experience`);
  }
  assert.deepEqual((await request('/judge-management')).data.judges, []);
  assert.equal((await request('/judge-management', 'simulation')).data.judges[0].associationId, 'SIM-ONLY');

  const simulationState = (await request('/judge-management', 'simulation')).data;
  const eventRecords = ['sim-run-a', 'sim-run-b'].map((eventId) => ({
    eventId, eventName: eventId === 'sim-run-a' ? 'Simulation Run A' : 'Simulation Run B',
    eventDate: simulationState.asOf, location: 'Fabricated venue', role: 'SK_TK',
    eventScope: 'REGIONAL', phase: 'P1', source: 'SIMULATION', sourceId: `legacy:${eventId}`
  }));
  const submitted = await request('/judge-management/experience', 'simulation', 'POST', {
    revision: simulationState.revision, associationId: 'SIM-ONLY', records: eventRecords
  });
  assert.equal(submitted.status, 200);
  const normalized = submitted.data.experience.filter((record) => record.source === 'SIMULATION');
  const simulationJudge = submitted.data.judges.find((judge) => judge.associationId === 'SIM-ONLY');
  assert.equal(normalized.length, 2);
  assert.ok(normalized.every((record) => record.phase === ''));
  assert.ok(normalized.every((record) => record.sourceId === `${simulationJudge.associationId}:${record.eventId}:SK_TK`));
  const retry = await request('/judge-management/experience', 'simulation', 'POST', {
    revision: submitted.data.revision,
    associationId: 'SIM-ONLY',
    records: [{ ...eventRecords[0], phase: 'P2' }]
  });
  assert.equal(retry.status, 200);
  assert.equal(retry.data.duplicates, 1, 'a second phase does not create another simulated event credit');

  const liveApproval = await request('/judge-management/experience/verify-simulation', 'live', 'POST', {
    revision: live.data.revision, confirmedApproval: true, eventId: 'sim-run-a'
  });
  assert.equal(liveApproval.status, 403, 'bulk simulation approval cannot touch the Live Judge DB');
  const approved = await request('/judge-management/experience/verify-simulation', 'simulation', 'POST', {
    revision: retry.data.revision, confirmedApproval: true, eventId: 'sim-run-a'
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.approved, 1);
  assert.equal(approved.data.experience.find((record) => record.eventId === 'sim-run-a').logVerified, 1);
  assert.equal(approved.data.experience.find((record) => record.eventId === 'sim-run-b').logVerified, 0);
  assert.deepEqual(apiRoles('POST', '/api/judge-management/experience/verify-simulation'), ['administrator']);
  assert.deepEqual(apiRoles('POST', '/api/judge-management/approval').sort(),
    ['administrator', 'judging-coordinator']);
  assert.ok(apiRoles('GET', '/api/judge-management/status').includes('event-coordinator'));
});

test('Judge DB status reports absence separately from verification failures', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-status-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'judges.db');
  const app = express(); app.use('/api', createJudgeManagementRouter({ file }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/judge-management/status`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { exists: false });

  fs.writeFileSync(file, 'not a Judge Management database');
  const invalidDatabaseResponse = await fetch(`http://127.0.0.1:${server.address().port}/api/judge-management/status`);
  assert.equal(invalidDatabaseResponse.status, 500);
  assert.match((await invalidDatabaseResponse.json()).error, /Unable to verify Judge Management database status/);
});

test('judge records, ID-based imports, CSV aliases and revision conflicts are safe', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-routes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'judges.db');
  await initializeJudgeDatabase(file);
  const app = express(); app.use(express.json()); app.use('/api', createJudgeManagementRouter({ file }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const request = async (endpoint, method = 'GET', body) => {
    const response = await fetch(base + endpoint, { method, ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json() };
  };
  let state = (await request('/judge-management')).data;
  assert.equal(state.revision, 0);
  const judge = { associationId: 'ID1', firstName: 'John', lastName: 'Smith', school: 'Original', rank: 'D1',
    certification: 'CORNER', expiration: '2030-01-01', status: 'Active', notes: 'Keep' };
  let result = await request('/judge-management', 'POST', { revision: state.revision, judge });
  assert.equal(result.status, 200); state = result.data;
  result = await request('/judge-management', 'POST', { revision: state.revision, judge: { ...judge, associationId: 'id1' } });
  assert.equal(result.status, 409);
  result = await request('/judge-management', 'POST', { revision: 0, judge: { ...judge, associationId: 'ID2' } });
  assert.equal(result.status, 409);
  const csv = 'idNumber,firstName,lastName,studioName,rank,level,judgingLevelExpDate,status,DOB\nID1,John,Smith,New School,,,,,\nID2,John,Smith,,D1,Corner,12/31/2030,Active,2000-01-01\nID3,Third,Judge,,D1,Unknown,,Active,2000-01-01\n';
  result = await request('/judge-management-import', 'POST', { revision: state.revision, csv });
  assert.equal(result.status, 200); state = result.data;
  assert.equal(state.added, 2); assert.equal(state.updated, 1);
  assert.equal(state.judges.length, 3);
  assert.equal(state.judges.find((j) => j.associationId === 'ID1').school, 'New School');
  assert.equal(state.judges.find((j) => j.associationId === 'ID1').notes, 'Keep');
  assert.equal(state.judges.find((j) => j.associationId === 'ID1').expiration, '2030-01-01');
  assert.equal(state.judges.find((j) => j.associationId === 'ID2').expiration, '2030-12-31');
  const privateDobJudge = state.judges.find((j) => j.associationId === 'ID3');
  assert.equal(Object.hasOwn(privateDobJudge, 'dateOfBirth'), false);
  assert.equal(state.eligibility.find((item) => item.judgeId === privateDobJudge.id).eligible, true);
  result = await request('/judge-management-import', 'POST', { revision: state.revision,
    csv: 'idNumber,firstName,lastName\nID3,Good,Row\n,Bad,Row\n' });
  assert.equal(result.status, 400);
  assert.match(result.data.error, /CSV row 3.*Association ID/);
  assert.equal((await request('/judge-management')).data.judges.length, 3);
  result = await request('/judge-management-settings', 'PUT', { revision: state.revision,
    aliases: { ...state.aliases, associationId: [...state.aliases.associationId, 'member id'] } });
  assert.equal(result.status, 200); state = result.data;
  result = await request('/judge-management-import', 'POST', { revision: state.revision,
    csv: 'member id,firstName,lastName\nID4,Fourth,Judge\n' });
  assert.equal(result.status, 200); state = result.data;
  const target = state.judges.find((j) => j.associationId === 'ID4');
  result = await request(`/judge-management/${target.id}`, 'PUT', { revision: state.revision,
    judge: { ...target, firstName: 'Edited' } });
  assert.equal(result.status, 200); state = result.data;
  result = await request('/judge-management/delete', 'POST', { revision: state.revision, ids: [target.id] });
  assert.equal(result.status, 200); assert.equal(result.data.judges.length, 3);
  result = await request('/judge-management-import', 'POST', { revision: result.data.revision,
    csv: 'WTSDA Number,Given Name,Family Name,School Name,Belt Rank,Judging Certification Level,Judging Certification Expiration,Judge Status,Birth Date,JOT Form Submission ID\n' +
      'ID5,Alias,Judge,Alias School,D1,Corner,2030-12-31,Active,2000-01-01,FORM-005' });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.equal(result.data.added, 1);
  const aliasJudge = result.data.judges.find((item) => item.associationId === 'ID5');
  assert.equal(aliasJudge.firstName, 'Alias');
  assert.equal(aliasJudge.school, 'Alias School');
  assert.equal(aliasJudge.certification, 'CORNER');
  assert.equal(aliasJudge.expiration, '2030-12-31');
  const liveRows = Array.from({ length: 251 }, (_, index) =>
    `LIVE-${index + 1},Live${index + 1},Judge`).join('\n');
  result = await request('/judge-management-import', 'POST', {
    revision: result.data.revision,
    csv: `associationId,firstName,lastName\n${liveRows}`
  });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.equal(result.data.added, 251);
});

test('DOB remains private; eligibility, tests, experience and coordinator awards follow the certification rules', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-eligibility-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'judges.db');
  await initializeJudgeDatabase(file);
  const app = express(); app.use(express.json()); app.use('/api', createJudgeManagementRouter({ file }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const request = async (endpoint, method = 'GET', body) => {
    const response = await fetch(base + endpoint, { method, ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json() };
  };
  const today = new Date().toISOString().slice(0, 10);
  let state = (await request('/judge-management')).data;
  let response = await request('/judge-management', 'POST', {
    revision: state.revision,
    judge: { associationId: 'AGE1', firstName: 'Alex', lastName: 'Judge', rank: 'D1',
      certification: 'UNKNOWN', dateOfBirth: '2000-01-01', status: 'Active' },
    tests: [], experience: []
  });
  assert.equal(response.status, 200);
  state = response.data;
  const judge = state.judges.find((item) => item.associationId === 'AGE1');
  assert.equal(Object.hasOwn(judge, 'dateOfBirth'), false);
  assert.equal(state.eligibility[0].targetLevel, 'SK_TK');
  assert.equal(state.eligibility[0].eligible, true);

  response = await request(`/judge-management/${judge.id}/award`, 'POST', { revision: state.revision, grantedAt: today });
  assert.equal(response.status, 409);

  response = await request(`/judge-management/${judge.id}`, 'PUT', {
    revision: state.revision, judge, tests: [{ targetLevel: 'SK_TK', writtenDate: today, writtenScore: 79 }], experience: []
  });
  assert.equal(response.status, 200);
  state = response.data;
  assert.equal(state.eligibility[0].writtenPassed, false);
  response = await request(`/judge-management/${judge.id}/award`, 'POST', { revision: state.revision, grantedAt: today });
  assert.equal(response.status, 409);

  response = await request(`/judge-management/${judge.id}`, 'PUT', {
    revision: state.revision, judge, tests: [{ targetLevel: 'SK_TK', writtenDate: today, writtenScore: 80 }], experience: []
  });
  assert.equal(response.status, 200);
  state = response.data;
  response = await request(`/judge-management/${judge.id}/award`, 'POST', { revision: state.revision, grantedAt: today });
  assert.equal(response.status, 200);
  state = response.data;
  assert.equal(state.judges[0].certification, 'SK_TK');
  assert.equal(state.judges[0].expiration, `${new Date(Date.UTC(new Date(today).getUTCFullYear() + 5, new Date(today).getUTCMonth(), new Date(today).getUTCDate())).toISOString().slice(0, 10)}`);

  const promotedJudge = state.judges.find((item) => item.id === judge.id);
  response = await request(`/judge-management/${judge.id}`, 'PUT', {
    revision: state.revision, judge: promotedJudge,
    tests: [{ targetLevel: 'CORNER', writtenDate: today, writtenScore: 80, practicalDate: today, practicalPassed: true }],
    experience: [{ eventName: 'Regional Championship', eventDate: today, location: 'Venue', role: 'JUDGE',
      eventScope: 'REGIONAL', logVerified: true }]
  });
  assert.equal(response.status, 200);
  state = response.data;
  assert.equal(state.eligibility[0].targetLevel, 'CORNER');
  assert.equal(state.eligibility[0].eligible, true);
  assert.equal(state.eligibility[0].writtenPassed, true);
  assert.equal(state.eligibility[0].practicalPassed, true);
  response = await request(`/judge-management/${judge.id}/award`, 'POST', { revision: state.revision, grantedAt: today });
  assert.equal(response.status, 200);
  state = response.data;
  assert.equal(state.judges[0].certification, 'CORNER');
  assert.equal(state.experience.length, 1);
  assert.equal(state.tests.length, 1);

  response = await request(`/judge-management/${judge.id}`, 'PUT', {
    revision: state.revision, judge: state.judges[0], tests: [{ targetLevel: 'CORNER', writtenDate: today, writtenScore: 80 }],
    experience: []
  });
  assert.equal(response.status, 200);
  state = response.data;
  assert.equal(Object.hasOwn(state.judges[0], 'dateOfBirth'), false);
  assert.equal(state.eligibility[0].practicalPassed, false);
  response = await request('/judge-management/delete', 'POST', { revision: state.revision, ids: [judge.id] });
  assert.equal(response.status, 200);
  assert.equal(response.data.tests.length, 0);
  assert.equal(response.data.experience.length, 0);
});

test('age eligibility uses stored DOB and the CDB 14-year threshold without exposing birth dates', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-age-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'judges.db');
  await initializeJudgeDatabase(file);
  const app = express(); app.use(express.json()); app.use('/api', createJudgeManagementRouter({ file }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const request = async (endpoint, method = 'GET', body) => {
    const response = await fetch(base + endpoint, { method, ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json() };
  };
  const today = new Date();
  const birthDateForAge = (age) => `${today.getUTCFullYear() - age}-01-01`;
  let state = (await request('/judge-management')).data;
  const result = await request('/judge-management-import', 'POST', { revision: state.revision,
    csv: `idNumber,firstName,lastName,rank,level,DOB\nCDB14,Fourteen,Judge,CDB,Unknown,${birthDateForAge(14)}\nCDB13,Thirteen,Judge,CDB,Unknown,${birthDateForAge(13)}` });
  assert.equal(result.status, 200);
  state = result.data;
  const fourteen = state.judges.find((judge) => judge.associationId === 'CDB14');
  const thirteen = state.judges.find((judge) => judge.associationId === 'CDB13');
  assert.equal(state.eligibility.find((item) => item.judgeId === fourteen.id).eligible, true);
  assert.equal(state.eligibility.find((item) => item.judgeId === thirteen.id).eligible, false);
  assert.match(state.eligibility.find((item) => item.judgeId === thirteen.id).reason, /age 14 or older/);
  assert.ok(state.judges.every((judge) => !Object.hasOwn(judge, 'dateOfBirth')));
});

test('effective-date eligibility evaluates written/practical attempts independently and excludes future service', () => {
  const judge = { id: 1, certification: 'CORNER', rank: 'D2', expiration: '2030-01-01', grantedAt: '2025-01-01' };
  const tests = [{ judgeId: 1, targetLevel: 'REGIONAL', writtenDate: '2026-01-10', writtenScore: 80,
    practicalDate: '2026-01-15', practicalPassed: 1 }];
  const experience = ['2026-01-09', '2026-01-14'].map((eventDate, index) => ({
    judgeId: 1, eventId: `event-${index}`, eventDate, role: 'CORNER_JUDGE', eventScope: 'REGIONAL', logVerified: 1
  }));
  let result = evaluateEligibility(judge, tests, experience, '2026-01-10');
  assert.equal(result.experienceCount, 1);
  assert.equal(result.eligible, false);
  assert.equal(result.writtenPassed, true, 'later practical date must not hide an already-passed written test');
  assert.equal(result.practicalPassed, false);
  result = evaluateEligibility(judge, tests, experience, '2026-01-14');
  assert.equal(result.eligible, true);
  assert.equal(result.practicalPassed, false);
  result = evaluateEligibility(judge, tests, experience, '2026-01-15');
  assert.equal(result.eligible, true);
  assert.equal(result.writtenPassed, true);
  assert.equal(result.practicalPassed, true);
  const reversed = [{ ...tests[0], writtenDate: '2026-01-16', practicalDate: '2026-01-10' }];
  result = evaluateEligibility(judge, reversed, experience, '2026-01-15');
  assert.equal(result.writtenPassed, false);
  assert.equal(result.practicalPassed, true);
  const arbitrator = { judgeId: 1, eventId: 'arbitrator-service', eventDate: '2026-01-15',
    role: 'ARBITRATOR', eventScope: 'REGIONAL', logVerified: 1 };
  result = evaluateEligibility(judge, tests, [arbitrator], '2026-01-15');
  assert.equal(result.experienceCount, 0);
});

test('database reset requires explicit confirmation, clears linked records, and preserves CSV settings', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-reset-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'judges.db');
  await initializeJudgeDatabase(file);
  const app = express(); app.use(express.json());
  app.use('/api', createJudgeManagementRouter({ file, databaseLabel: 'Test judge database' }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const request = async (endpoint, method = 'GET', body) => {
    const response = await fetch(base + endpoint, { method,
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json() };
  };
  const today = new Date().toISOString().slice(0, 10);
  let state = (await request('/judge-management')).data;
  assert.equal(state.databaseLabel, 'Test judge database');
  let response = await request('/judge-management', 'POST', {
    revision: state.revision,
    judge: { associationId: 'RESET-1', firstName: 'Reset', lastName: 'Judge',
      rank: 'D1', certification: 'UNKNOWN', status: 'Active' },
    tests: [{ targetLevel: 'SK_TK', writtenDate: today, writtenScore: 80 }],
    experience: [{ eventName: 'Reset Test Event', eventDate: today, location: 'Venue',
      role: 'JUDGE', eventScope: 'REGIONAL', logVerified: false }]
  });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  state = response.data;
  assert.equal(state.judges.length, 1);
  assert.equal(state.tests.length, 1);
  assert.equal(state.experience.length, 1);
  response = await request('/judge-management-settings', 'PUT', {
    revision: state.revision,
    aliases: { ...state.aliases, associationId: [...state.aliases.associationId, 'Reset Test ID'] }
  });
  assert.equal(response.status, 200);
  state = response.data;

  response = await request('/judge-management/reset', 'POST',
    { revision: state.revision, confirmation: 'RESET' });
  assert.equal(response.status, 400);
  assert.equal(response.data.judges, undefined);
  assert.equal((await request('/judge-management')).data.judges.length, 1);

  state = (await request('/judge-management')).data;
  response = await request('/judge-management/reset', 'POST',
    { revision: state.revision, confirmation: 'CLEAR ALL JUDGES' });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  assert.equal(response.data.reset, true);
  assert.equal(response.data.deleted, 1);
  assert.equal(response.data.judges.length, 0);
  assert.equal(response.data.tests.length, 0);
  assert.equal(response.data.experience.length, 0);
  assert.ok(response.data.aliases.associationId.includes('Reset Test ID'));
});
