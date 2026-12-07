const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const sqlite3 = require('sqlite3');
const { test } = require('node:test');
const initializeDatabase = require('../db/init');
const {
  initializeJudgeDatabase,
  getJudgeDatabaseRevision
} = require('../db/judgeManagement');
const { writeJsonAtomicSync } = require('../backend/atomicJsonFile');
const { createEventConfigStore } = require('../backend/eventConfig');
const { createEventManagementRouter } = require('../backend/eventManagementRoutes');
const {
  assessJudgeDatabaseReadiness,
  getTournamentActivationReadiness,
  getTournamentReadinessSnapshot
} = require('../backend/eventPreparation');
const { createJudgeAssignmentRouter } = require('../backend/judgeAssignmentRoutes');

const run = (db, sql, params = []) => new Promise((resolve, reject) =>
  db.run(sql, params, (error) => error ? reject(error) : resolve()));

async function createEventFixture(t, name = 'Event') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'event-preparation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const eventsRoot = path.join(root, 'events');
  const eventDir = path.join(eventsRoot, name);
  const eventFile = path.join(eventDir, 'tournament.db');
  fs.mkdirSync(eventDir, { recursive: true });
  await initializeDatabase(eventFile);
  fs.writeFileSync(path.join(eventDir, 'event-config.json'), JSON.stringify({
    name, date: '2027-01-09', scope: 'regional', tournamentDays: 1, ringConfigX: 2, ringConfigY: 2
  }));
  return { root, eventsRoot, eventDir, eventFile, config: createEventConfigStore(eventsRoot) };
}

test('activation readiness requires half of configured rings staffed in both phases, validated judges, and approval', async (t) => {
  const fixture = await createEventFixture(t);
  fixture.config.writeEventConfig('Event', { ...fixture.config.readEventConfig('Event'), ringConfigY: 1 });
  const judgeFile = path.join(fixture.root, 'judges.db');
  await initializeJudgeDatabase(judgeFile);
  const db = new sqlite3.Database(fixture.eventFile);
  await run(db, `INSERT INTO competitors
    (firstName, lastName, rank, age, ageAsOf, groupDivisionNumber, groupDivisionId, groupDivisionName)
    VALUES ('Jane', 'Judge', 'D1', 30, '2027-01-09', 1, 'group-1', 'Division 1')`);
  await run(db, `INSERT INTO competitors (firstName, lastName, rank)
    VALUES ('Unassigned', 'Competitor', 'G1')`);
  await run(db, `INSERT INTO volunteers
    (id, first_name, last_name, association_id, school, rank, certification, primary_type, age, age_as_of)
    VALUES ('vol-1', 'Test', 'Judge', 'JUDGE-1', 'School', 'D3', 'UNKNOWN', 'judging', 30, '2027-01-09')`);
  const supportingJudges = [
    ...Array.from({ length: 4 }, (_, index) => ({
      id: `CORNER-${index + 1}`, first: 'Corner', last: `${index + 1}`, rank: 'D3', certification: 'CORNER'
    })),
    { id: 'SKTK-1', first: 'Scorekeeper', last: 'One', rank: 'G1', certification: 'SK_TK' },
    { id: 'SKTK-2', first: 'Scorekeeper', last: 'Two', rank: 'G1', certification: 'SK_TK' }
  ];
  for (const judge of supportingJudges) {
    await run(db, `INSERT INTO volunteers
      (id, first_name, last_name, association_id, school, rank, certification, primary_type, age, age_as_of)
      VALUES (?, ?, ?, ?, 'School', ?, 'UNKNOWN', 'judging', 30, '2027-01-09')`,
    [`vol-${judge.id}`, judge.first, judge.last, judge.id, judge.rank]);
  }
  await new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve()));

  const judgeDb = new sqlite3.Database(judgeFile);
  await run(judgeDb, `INSERT INTO judges
    (association_id, first_name, last_name, school, rank, certification, certification_expiration, status)
    VALUES ('JUDGE-1', 'Test', 'Judge', 'School', 'D3', 'REGIONAL', '2027-12-31', '')`);
  for (const judge of supportingJudges) {
    await run(judgeDb, `INSERT INTO judges
      (association_id, first_name, last_name, school, rank, certification, certification_expiration, status)
      VALUES (?, ?, ?, 'School', ?, ?, '2027-12-31', '')`,
    [judge.id, judge.first, judge.last, judge.rank, judge.certification]);
  }
  await run(judgeDb, 'UPDATE judge_management_settings SET revision = revision + 1 WHERE id = 1');
  await new Promise((resolve, reject) => judgeDb.close((error) => error ? reject(error) : resolve()));

  const readiness = (eventName = 'Event') => getTournamentActivationReadiness({
    eventsRoot: fixture.eventsRoot, eventName, judgeFile, readEventConfig: fixture.config.readEventConfig
  });
  let checks = await readiness();
  assert.equal(checks.find((check) => check.key === 'competitors').ready, true);
  assert.equal(checks.find((check) => check.key === 'saved-divisions').ready, false);
  assert.equal(checks.find((check) => check.key === 'volunteers').ready, true);
  assert.equal(checks.find((check) => check.key === 'validated-judging-volunteer').ready, true);
  let ringCheck = checks.find((check) => check.key === 'assigned-ring-judges');
  assert.equal(ringCheck.ready, false);
  assert.match(ringCheck.message, /P1 0\/2 rings in use; P2 0\/2 rings in use/);

  const eventDb = new sqlite3.Database(fixture.eventFile);
  await run(eventDb, `UPDATE competitors SET groupDivisionNumber=1, groupDivisionId='group-1',
    groupDivisionName='Division 1' WHERE firstName='Unassigned'`);
  await new Promise((resolve, reject) => eventDb.close((error) => error ? reject(error) : resolve()));

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    res.locals.accountSession = { account: {
      userId: req.get('x-user') || 'coordinator',
      roles: [req.get('x-role') || 'judging-coordinator']
    } };
    next();
  });
  app.use('/api', createJudgeAssignmentRouter({ eventsRoot: fixture.eventsRoot, judgeFile }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const request = async (method, body, role = 'judging-coordinator') => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/judge-assignments?eventName=Event`, {
      method, headers: body ? { 'Content-Type': 'application/json', 'x-role': role } : { 'x-role': role },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: response.status, data: await response.json() };
  };
  const draft = (await request('GET')).data;
  const judge = draft.judges.find((candidate) => candidate.associationId === 'JUDGE-1');
  assert.ok(judge);
  const cornerIds = supportingJudges.filter((candidate) => candidate.certification === 'CORNER')
    .map((candidate) => draft.judges.find((row) => row.associationId === candidate.id).id);
  const sktkId = draft.judges.find((candidate) => candidate.associationId === 'SKTK-1').id;
  const sktk2Id = draft.judges.find((candidate) => candidate.associationId === 'SKTK-2').id;
  const availableIds = [judge.id, ...cornerIds, sktkId, sktk2Id];
  const p1 = {
    ...draft.phases.P1,
    rings: ['A1', 'B1'],
    available: availableIds,
    assignments: { A1: { center: [judge.id], corner: cornerIds, sktk: [sktkId] } }
  };
  const submission = await request('PUT', {
    revision: draft.revision, sourceRevision: draft.sourceRevision, approvalAction: 'submit',
    phases: { P1: p1, P2: draft.phases.P2 }
  }, 'event-coordinator');
  assert.equal(submission.status, 200, JSON.stringify(submission.data));
  const approval = await request('PUT', {
    revision: submission.data.revision, sourceRevision: submission.data.sourceRevision,
    approvalAction: 'approve', phases: submission.data.phases
  });
  assert.equal(approval.status, 200);
  assert.equal(approval.data.approvalStatus, 'approved');

  checks = await readiness();
  ringCheck = checks.find((check) => check.key === 'assigned-ring-judges');
  assert.equal(ringCheck.ready, false,
    'a complete P1 plan does not make readiness green while P2 has not been evaluated');
  assert.match(ringCheck.message, /P1 1\/2 rings in use; P2 0\/2 rings in use/);
  const completedP2 = {
    ...approval.data.phases.P2,
    rings: ['A1', 'B1'],
    available: availableIds,
    assignments: { A1: { center: [judge.id], corner: cornerIds.slice(0, 2), sktk: [sktkId] } }
  };
  const completePlan = await request('PUT', {
    revision: approval.data.revision, sourceRevision: approval.data.sourceRevision,
    approvalAction: 'approve', phases: { ...approval.data.phases, P2: completedP2 }
  });
  assert.equal(completePlan.status, 200);
  checks = await readiness();
  assert.equal(checks.every((check) => check.ready), true, JSON.stringify(checks));
  ringCheck = checks.find((check) => check.key === 'assigned-ring-judges');
  assert.match(ringCheck.message, /P1 1\/2 rings in use; P2 1\/2 rings in use/);

  const rankDb = new sqlite3.Database(judgeFile);
  await run(rankDb, "UPDATE judges SET rank='D2' WHERE association_id='JUDGE-1'");
  await new Promise((resolve, reject) => rankDb.close((error) => error ? reject(error) : resolve()));
  const volunteerDb = new sqlite3.Database(fixture.eventFile);
  await run(volunteerDb, "UPDATE volunteers SET rank='D2' WHERE association_id='JUDGE-1'");
  await new Promise((resolve, reject) => volunteerDb.close((error) => error ? reject(error) : resolve()));
  checks = await readiness();
  assert.equal(checks.find((check) => check.key === 'assigned-ring-judges').ready, false,
    'P1 Center assignments below Sam Dan are not ready');
  const restoreRankDb = new sqlite3.Database(judgeFile);
  await run(restoreRankDb, "UPDATE judges SET rank='D3' WHERE association_id='JUDGE-1'");
  await new Promise((resolve, reject) => restoreRankDb.close((error) => error ? reject(error) : resolve()));
  const restoreVolunteerDb = new sqlite3.Database(fixture.eventFile);
  await run(restoreVolunteerDb, "UPDATE volunteers SET rank='D3' WHERE association_id='JUDGE-1'");
  await new Promise((resolve, reject) => restoreVolunteerDb.close((error) => error ? reject(error) : resolve()));

  const planFile = path.join(fixture.eventDir, 'judge-assignments.json');
  const approvedPlan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  fs.writeFileSync(planFile, JSON.stringify({
    ...approvedPlan,
    phases: {
      P1: { ...approvedPlan.phases.P1, assignments: {
        A1: { center: [judge.id], corner: cornerIds, sktk: [sktkId] },
        B1: { center: [], corner: [], sktk: [sktk2Id] }
      } },
      P2: { ...approvedPlan.phases.P2, discipline: 'gup', rings: ['A1', 'B1'], assignments: {
        A1: { center: [judge.id], corner: cornerIds.slice(0, 2), sktk: [sktkId] },
        B1: { center: [], corner: [cornerIds[2]], sktk: [] }
      } }
    }
  }));
  checks = await readiness();
  ringCheck = checks.find((check) => check.key === 'assigned-ring-judges');
  assert.equal(ringCheck.ready, false,
    'partially staffed rings must block readiness even when half the configured rings are complete');
  assert.match(ringCheck.message, /P1 1\/2 rings in use; P2 1\/2 rings in use/);
  assert.match(ringCheck.message, /Complete or clear partially staffed rings/);
  fs.writeFileSync(planFile, JSON.stringify(approvedPlan));

  const changedDb = new sqlite3.Database(fixture.eventFile);
  await run(changedDb, `UPDATE volunteers SET first_name='Changed'`);
  await new Promise((resolve, reject) => changedDb.close((error) => error ? reject(error) : resolve()));
  checks = await readiness();
  assert.equal(checks.find((check) => check.key === 'validated-judging-volunteer').ready, false);
  assert.equal(checks.find((check) => check.key === 'assigned-ring-judges').ready, false);
  assert.equal(checks.find((check) => check.key === 'judge-approval').ready, false);
});

test('readiness snapshot distinguishes Live Judge DB presence from usability', async (t) => {
  const fixture = await createEventFixture(t);
  const judgeFile = path.join(fixture.root, 'judges.db');
  const snapshot = (file) => getTournamentReadinessSnapshot({
    eventsRoot: fixture.eventsRoot, eventName: 'Event', judgeFile: file,
    readEventConfig: fixture.config.readEventConfig
  });

  let result = await snapshot(judgeFile);
  assert.equal(result.judgeDatabase.exists, false);
  assert.equal(result.judgeDatabase.available, false);
  assert.equal(result.judgeDatabase.count, null);
  assert.equal(result.competitorCount, 0);
  assert.equal(result.judgeDatabaseAssessment.state, 'red');
  assert.equal(result.judgeDatabaseAssessment.activationAllowed, false);
  assert.match(result.judgeDatabase.message, /not found in the Event Management System/);
  assert.equal(result.readiness.find((check) => check.key === 'validated-judging-volunteer').ready, false);

  await initializeJudgeDatabase(judgeFile);
  result = await snapshot(judgeFile);
  assert.equal(result.judgeDatabase.exists, true);
  assert.equal(result.judgeDatabase.available, true);
  assert.equal(result.judgeDatabase.count, 0);
  assert.equal(result.judgeDatabaseAssessment.state, 'red');
  assert.match(result.judgeDatabase.message, /present and verified/);

  fs.writeFileSync(judgeFile, 'invalid database');
  result = await snapshot(judgeFile);
  assert.equal(result.judgeDatabase.exists, true);
  assert.equal(result.judgeDatabase.available, false);
  assert.equal(result.judgeDatabase.count, null);
  assert.equal(result.judgeDatabaseAssessment.state, 'unavailable');
  assert.match(result.judgeDatabase.message, /file is present.*verification failed/i);
});

test('In-House readiness requires event approval for the current Judge DB revision', async (t) => {
  const fixture = await createEventFixture(t);
  fixture.config.writeEventConfig('Event', {
    ...fixture.config.readEventConfig('Event'), scope: 'in-house'
  });
  const judgeFile = path.join(fixture.root, 'in-house-judges.db');
  await initializeJudgeDatabase(judgeFile);
  const judgeDb = new sqlite3.Database(judgeFile);
  await run(judgeDb, `INSERT INTO judges
    (association_id, first_name, last_name, rank, certification)
    VALUES ('LOCAL-1', 'Studio', 'Judge', 'D1', 'REGIONAL')`);
  await run(judgeDb, 'UPDATE judge_management_settings SET revision = revision + 1 WHERE id = 1');
  await new Promise((resolve, reject) => judgeDb.close((error) => error ? reject(error) : resolve()));

  const readiness = () => getTournamentReadinessSnapshot({
    eventsRoot: fixture.eventsRoot, eventName: 'Event', judgeFile,
    readEventConfig: fixture.config.readEventConfig
  });
  let result = await readiness();
  assert.equal(result.judgeDatabase.message.startsWith('The In-House Judge DB'), true);
  assert.equal(result.judgeDatabaseAssessment.state, 'green');
  assert.equal(result.judgeDatabaseAssessment.minimumCount, null);
  assert.equal(result.readiness.find((check) =>
    check.key === 'in-house-judge-database-approval').ready, false);

  writeJsonAtomicSync(path.join(fixture.eventDir, 'in-house-judge-db-approval.json'), {
    version: 1,
    eventName: 'Event',
    judgeDatabaseRevision: await getJudgeDatabaseRevision(judgeFile),
    approvedBy: 'studio-coordinator',
    approvedAt: new Date().toISOString()
  });
  result = await readiness();
  assert.equal(result.judgeDatabaseApproval.approved, true);
  assert.equal(result.readiness.find((check) =>
    check.key === 'in-house-judge-database-approval').ready, true);

  const changedDb = new sqlite3.Database(judgeFile);
  await run(changedDb, 'UPDATE judge_management_settings SET revision = revision + 1 WHERE id = 1');
  await new Promise((resolve, reject) => changedDb.close((error) => error ? reject(error) : resolve()));
  result = await readiness();
  assert.equal(result.judgeDatabaseApproval.approved, false);
  assert.match(result.judgeDatabaseApproval.message, /changed after approval/);
});

test('only Administrators and Judging Coordinators may approve an In-House Judge DB list', async (t) => {
  const fixture = await createEventFixture(t);
  fixture.config.writeEventConfig('Event', {
    ...fixture.config.readEventConfig('Event'), scope: 'in-house'
  });
  const judgeFile = path.join(fixture.root, 'in-house-judges.db');
  await initializeJudgeDatabase(judgeFile);
  const judgeDb = new sqlite3.Database(judgeFile);
  await run(judgeDb, `INSERT INTO judges
    (association_id, first_name, last_name, rank, certification)
    VALUES ('LOCAL-1', 'Studio', 'Judge', 'D1', 'UNCERTIFIED')`);
  await run(judgeDb, 'UPDATE judge_management_settings SET revision = revision + 1 WHERE id = 1');
  await new Promise((resolve, reject) => judgeDb.close((error) => error ? reject(error) : resolve()));

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    res.locals.accountSession = { account: {
      userId: req.get('x-user') || 'coordinator',
      roles: [req.get('x-role') || 'judging-coordinator']
    } };
    next();
  });
  app.use(createEventManagementRouter({
    eventsRoot: fixture.eventsRoot,
    defaultJudgeDatabase: judgeFile,
    judgeDatabaseFileForEvent: () => judgeFile,
    readEventConfig: fixture.config.readEventConfig,
    configurationStatus: () => ({ configurationLocked: false }),
    writeJsonAtomicSync
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const endpoint = `http://127.0.0.1:${server.address().port}/api/events/judge-database-approval`;
  const approve = async (role) => {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-role': role },
      body: JSON.stringify({ eventName: 'Event' })
    });
    return { status: response.status, data: await response.json() };
  };
  assert.equal((await approve('event-coordinator')).status, 403);
  const approved = await approve('judging-coordinator');
  assert.equal(approved.status, 200);
  assert.equal(approved.data.approved, true);
  assert.equal(approved.data.approvedBy, 'coordinator');
});

test('In-House assignments use the approved local roster and exclude uncertified entries', async (t) => {
  const fixture = await createEventFixture(t);
  fixture.config.writeEventConfig('Event', {
    ...fixture.config.readEventConfig('Event'), scope: 'in-house'
  });
  const liveFile = path.join(fixture.root, 'live-judges.db');
  const inHouseFile = path.join(fixture.root, 'in-house-judges.db');
  await Promise.all([initializeJudgeDatabase(liveFile), initializeJudgeDatabase(inHouseFile)]);
  const eventDb = new sqlite3.Database(fixture.eventFile);
  await run(eventDb, `INSERT INTO competitors
    (id,firstName,lastName,associationNumber,rank,age,ageAsOf)
    VALUES (1,'Jordan','Certified','HOUSE-1','D1',30,'2027-01-09')`);
  await run(eventDb, `INSERT INTO competitors
    (id,firstName,lastName,associationNumber,rank,age,ageAsOf)
    VALUES (2,'Casey','Uncertified','HOUSE-2','D1',30,'2027-01-09')`);
  await new Promise((resolve, reject) => eventDb.close((error) => error ? reject(error) : resolve()));

  const localDb = new sqlite3.Database(inHouseFile);
  await run(localDb, `INSERT INTO judges
    (association_id,first_name,last_name,rank,certification,certification_expiration,status)
    VALUES ('HOUSE-1','Jordan','Certified','D1','REGIONAL','2028-01-01','Active')`);
  await run(localDb, `INSERT INTO judges
    (association_id,first_name,last_name,rank,certification,status)
    VALUES ('HOUSE-2','Casey','Uncertified','D1','UNCERTIFIED','Active')`);
  await run(localDb, 'UPDATE judge_management_settings SET revision = revision + 1 WHERE id = 1');
  await new Promise((resolve, reject) => localDb.close((error) => error ? reject(error) : resolve()));

  const app = express();
  app.use('/api', createJudgeAssignmentRouter({
    eventsRoot: fixture.eventsRoot,
    judgeFile: (_name, config) => config.judgeDatabaseEnvironment === 'in-house' ? inHouseFile : liveFile
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/judge-assignments?eventName=Event`;
  let response = await fetch(url);
  assert.equal(response.status, 409);

  writeJsonAtomicSync(path.join(fixture.eventDir, 'in-house-judge-db-approval.json'), {
    version: 1,
    eventName: 'Event',
    judgeDatabaseRevision: await getJudgeDatabaseRevision(inHouseFile),
    approvedBy: 'studio-coordinator',
    approvedAt: new Date().toISOString()
  });
  response = await fetch(url);
  assert.equal(response.status, 200);
  const candidates = (await response.json()).judges;
  assert.deepEqual(candidates.map((judge) => judge.associationId), ['HOUSE-1']);
  assert.equal(candidates[0].roles.center, true);
});

test('Judge DB assessment applies competitor-size bands and red, yellow, and green thresholds', () => {
  const cases = [
    { competitors: 100, belowRed: 14, yellow: 15, topYellow: 24, green: 25 },
    { competitors: 101, belowRed: 41, yellow: 42, topYellow: 55, green: 56 },
    { competitors: 300, belowRed: 41, yellow: 42, topYellow: 55, green: 56 },
    { competitors: 301, belowRed: 69, yellow: 70, topYellow: 87, green: 88 },
    { competitors: 500, belowRed: 69, yellow: 70, topYellow: 87, green: 88 },
    { competitors: 501, belowRed: 119, yellow: 120, topYellow: 149, green: 150 }
  ];
  for (const item of cases) {
    const assess = (count) => assessJudgeDatabaseReadiness(item.competitors,
      { exists: true, available: true, count });
    assert.equal(assess(item.belowRed).state, 'red', `${item.competitors} competitors, ${item.belowRed} judges`);
    assert.equal(assess(item.belowRed).activationAllowed, false);
    assert.equal(assess(item.yellow).state, 'yellow', `${item.competitors} competitors, ${item.yellow} judges`);
    assert.equal(assess(item.yellow).activationAllowed, true);
    assert.equal(assess(item.topYellow).state, 'yellow');
    assert.equal(assess(item.green).state, 'green');
    assert.equal(assess(item.green).activationAllowed, true);
  }
  assert.equal(assessJudgeDatabaseReadiness(50, { exists: true, available: true, count: 0 }).state, 'red');
  assert.equal(assessJudgeDatabaseReadiness(0, { exists: true, available: true, count: 1 }).state, 'pending');
});
