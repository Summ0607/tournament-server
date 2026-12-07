const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const express = require('express');
const { createSimulationWorkspaceRouter } = require('../backend/simulationWorkspaceRoutes');
const { createInHouseJudgeFeatureStore } = require('../backend/inHouseJudgeFeature');

async function serve(router) {
  const app = express();
  app.use('/api', router);
  app.get('/api/events', (_req, res) => res.json({ scope: 'live' }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function call(base, endpoint, method = 'GET', body) {
  const response = await fetch(`${base}${endpoint}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  return { status: response.status, data: await response.json() };
}

async function setUpSimulationJudgeDatabase(base, date = '2040-01-15', judgeCount) {
  return call(base, '/api/judge-management-environment/simulation', 'POST', {
    date, ...(judgeCount === undefined ? {} : { judgeCount })
  });
}

test('Judge Management environment status exposes persisted In-House availability', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-environment-status-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const featureStore = createInHouseJudgeFeatureStore(path.join(root, 'in-house-feature.json'));
  const router = createSimulationWorkspaceRouter({
    root: path.join(root, 'workspaces'),
    judgeDatabaseFile: path.join(root, 'simulation', 'judges.db'),
    inHouseJudgeDatabaseFile: path.join(root, 'in-house', 'judges.db'),
    inHouseFeatureStore: featureStore
  });
  let service;
  try {
    service = await serve(router);
    let status = await call(service.base, '/api/judge-management-environment');
    assert.equal(status.data.inHouseFeature.enabled, false);
    assert.equal(status.data.inHouseFeature.approvalRequired, true);
    featureStore.setEnabled(true, status.data.inHouseFeature.revision, 'test-admin');
    status = await call(service.base, '/api/judge-management-environment');
    assert.equal(status.data.inHouseFeature.enabled, true);
    assert.equal(status.data.inHouseFeature.approvalRequired, true);
  } finally {
    await router.closeSimulationServers();
    if (service?.server.listening) await new Promise((resolve) => service.server.close(resolve));
  }
});

test('simulated tournament location is saved in both workspace and event metadata', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'simulation-workspaces-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const router = createSimulationWorkspaceRouter({
    root, judgeDatabaseFile: path.join(root, 'shared-judge-db', 'judges.db')
  });
  let service;
  try {
    service = await serve(router);
    const initialized = await setUpSimulationJudgeDatabase(service.base);
    assert.equal(initialized.status, 201);
    const created = await call(service.base, '/api/simulation-workspaces', 'POST', {
      name: 'YMCA Simulation', location: 'YMCA', eventDate: '2040-01-15',
      competitorCount: 130, scope: 'regional', tournamentDays: 1
    });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    assert.equal(created.data.workspace.location, 'YMCA');
    const configResponse = await workspaceRequest(service.base, created.data.workspace.id,
      '/api/events/config?eventName=YMCA%20Simulation');
    const config = await configResponse.json();
    assert.equal(configResponse.status, 200);
    assert.equal(config.eventConfig.location, 'YMCA');
    await call(service.base, `/api/simulation-workspaces/${created.data.workspace.id}/stop`, 'POST', {});
  } finally {
    await router.closeSimulationServers();
    if (service?.server.listening) await new Promise((resolve) => service.server.close(resolve));
  }
});

function workspaceRequest(base, id, endpoint, options = {}) {
  return fetch(`${base}${endpoint}`, {
    ...options,
    headers: { ...options.headers, 'X-Simulation-Workspace': id }
  });
}

test('closed workspaces with only unstarted runs can be deleted directly', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'simulation-workspaces-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sharedJudgeFile = path.join(root, 'shared-judge-db', 'judges.db');
  const router = createSimulationWorkspaceRouter({ root, judgeDatabaseFile: sharedJudgeFile });
  let service;
  try {
    service = await serve(router);
    assert.equal((await call(service.base, '/api/judge-management-environment')).data.simulationConfigured, false);
    const initialized = await setUpSimulationJudgeDatabase(service.base);
    assert.equal(initialized.status, 201, JSON.stringify(initialized.data));
    assert.equal(initialized.data.judgeCount, 180);
    const created = await call(service.base, '/api/simulation-workspaces', 'POST', {
      name: 'Never Run', eventDate: '2040-01-15', competitorCount: 130,
      scope: 'regional', tournamentDays: 1
    });
    assert.equal(created.status, 201);

    const build = await workspaceRequest(service.base, created.data.workspace.id,
      '/api/divisions/build', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventName: 'Never Run' })
      });
    const built = await build.json();
    assert.equal(build.status, 200, JSON.stringify(built));
    const save = await workspaceRequest(service.base, created.data.workspace.id,
      '/api/divisions/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventName: 'Never Run', groups: built.groups })
      });
    assert.equal(save.status, 200);

    const runResponse = await workspaceRequest(service.base, created.data.workspace.id,
      '/api/simulator/runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventName: 'Never Run' })
      });
    assert.equal(runResponse.status, 201);
    const run = await runResponse.json();

    const closed = await call(service.base,
      `/api/simulation-workspaces/${created.data.workspace.id}/stop`, 'POST', {});
    assert.equal(closed.status, 200);
    const listed = await call(service.base, '/api/simulation-workspaces');
    assert.equal(listed.data.workspaces[0].hasTournamentRuns, true);
    assert.equal(listed.data.workspaces[0].canDelete, true);

    const deleted = await call(service.base,
      `/api/simulation-workspaces/${created.data.workspace.id}`, 'DELETE');
    assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
    assert.equal(deleted.data.deleted, true);
    assert.equal((await call(service.base, '/api/simulation-workspaces')).data.workspaces.length, 0);
    assert.equal(fs.existsSync(sharedJudgeFile), true);
    assert.ok(run.runId);
  } finally {
    await router.closeSimulationServers();
    if (service?.server.listening) await new Promise((resolve) => service.server.close(resolve));
  }
});

test('workspace deletion removes stopped simulation history but rejects active runs', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'simulation-workspaces-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const historicalId = '123e4567-e89b-12d3-a456-426614174000';
  const activeId = '123e4567-e89b-12d3-a456-426614174002';
  const writeWorkspace = (id, name, createdAt, runId, status) => {
    const workspaceDirectory = path.join(root, id);
    const runDirectory = path.join(workspaceDirectory, 'judge-simulation', 'simulator-runs', runId);
    fs.mkdirSync(runDirectory, { recursive: true });
    fs.writeFileSync(path.join(workspaceDirectory, 'workspace.json'),
      JSON.stringify({ id, name, createdAt }));
    fs.writeFileSync(path.join(runDirectory, 'manifest.json'),
      JSON.stringify({ runId, status }));
    if (status === 'complete') {
      fs.writeFileSync(path.join(runDirectory, 'judge-experience.json'),
        JSON.stringify({ eventId: runId, records: [{ simulatorRunId: runId }] }));
    }
    return workspaceDirectory;
  };
  const historicalDirectory = writeWorkspace(historicalId, 'Historical', '2040-01-01',
    '123e4567-e89b-12d3-a456-426614174001', 'complete');
  writeWorkspace(activeId, 'Active', '2040-01-02',
    '123e4567-e89b-12d3-a456-426614174003', 'day-break');

  const router = createSimulationWorkspaceRouter({
    root, judgeDatabaseFile: path.join(root, 'shared-judge-db', 'judges.db')
  });
  let service;
  try {
    service = await serve(router);
    const listed = await call(service.base, '/api/simulation-workspaces');
    assert.equal(listed.data.workspaces.find((item) => item.id === historicalId).canDelete, true);
    assert.equal(listed.data.workspaces.find((item) => item.id === activeId).canDelete, false);
    const activeDelete = await call(service.base,
      `/api/simulation-workspaces/${activeId}`, 'DELETE');
    assert.equal(activeDelete.status, 409);
    assert.match(activeDelete.data.error, /Stop every simulated tournament/);

    const deleted = await call(service.base,
      `/api/simulation-workspaces/${historicalId}`, 'DELETE');
    assert.equal(deleted.status, 200);
    assert.equal(fs.existsSync(historicalDirectory), false);
  } finally {
    await router.closeSimulationServers();
    if (service?.server.listening) await new Promise((resolve) => service.server.close(resolve));
  }
});

test('configured Simulation Judge DB size carries into event generation and reports staffing shortfalls', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'simulation-workspaces-'));
  const sharedJudgeFile = path.join(root, 'shared-judge-db', 'judges.db');
  const router = createSimulationWorkspaceRouter({ root, judgeDatabaseFile: sharedJudgeFile });
  let service;
  try {
    service = await serve(router);
    const tooLarge = await setUpSimulationJudgeDatabase(service.base, '2040-01-15', 251);
    assert.equal(tooLarge.status, 400);
    assert.equal(fs.existsSync(sharedJudgeFile), false);

    const initialized = await setUpSimulationJudgeDatabase(service.base, '2040-01-15', 60);
    assert.equal(initialized.status, 201, JSON.stringify(initialized.data));
    assert.equal(initialized.data.judgeCount, 60);
    assert.equal(initialized.data.priorExperienceCount, 18);
    assert.equal(initialized.data.verifiedPriorExperienceCount, 18);

    const created = await call(service.base, '/api/simulation-workspaces', 'POST', {
      name: 'Smaller Judge Pool', eventDate: '2040-01-15', competitorCount: 600,
      scope: 'regional', tournamentDays: 1
    });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    assert.equal(created.data.workspace.judgeCount, 60);
    assert.equal(created.data.workspace.judgeCoverageShortfall, 75);

    const packagePath = path.join(root, created.data.workspace.id, 'package', 'setup.json');
    const setup = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
    assert.equal(setup.profile.judgePoolCount, 60);
    assert.equal(setup.judges.length, 60);
    assert.equal(setup.priorExperience.length, 18);
    const rosterResponse = await workspaceRequest(service.base, created.data.workspace.id, '/api/judge-management');
    const roster = await rosterResponse.json();
    const databaseIds = new Set(roster.judges.map((judge) => judge.associationId));
    assert.deepEqual(setup.judges.map((judge) => judge.associationId).sort(),
      [...databaseIds].sort());
    assert.ok(setup.volunteers.filter((volunteer) => volunteer.primaryType === 'judging')
      .every((volunteer) => databaseIds.has(volunteer.associationId)));
  } finally {
    await router.closeSimulationServers();
    if (service) await new Promise((resolve) => service.server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('GUI workspace creation isolates and loads a full simulation, then recovers after service restart', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'simulation-workspaces-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sharedJudgeFile = path.join(root, 'shared-judge-db', 'judges.db');
  const legacyJudgeFile = path.join(root, '123e4567-e89b-12d3-a456-426614174004', 'judge-simulation', 'judges.db');
  fs.mkdirSync(path.dirname(legacyJudgeFile), { recursive: true });
  fs.writeFileSync(legacyJudgeFile, 'legacy database to discard');
  fs.writeFileSync(path.join(root, '123e4567-e89b-12d3-a456-426614174004', 'workspace.json'),
    JSON.stringify({ id: '123e4567-e89b-12d3-a456-426614174004', name: 'Legacy', createdAt: '2040-01-01' }));
  let router = createSimulationWorkspaceRouter({ root, judgeDatabaseFile: sharedJudgeFile });
  let apiServer;
  try {
    let service = await serve(router);
    apiServer = service.server;
    const unconfiguredCreation = await call(service.base, '/api/simulation-workspaces', 'POST', {
      name: 'No Pool', eventDate: '2040-01-15', competitorCount: 130,
      scope: 'regional', tournamentDays: 1
    });
    assert.equal(unconfiguredCreation.status, 409);
    const overMaximumCompetitors = await call(service.base, '/api/simulation-workspaces', 'POST', {
      name: 'Too Large', eventDate: '2040-01-15', competitorCount: 1076,
      scope: 'regional', tournamentDays: 1
    });
    assert.equal(overMaximumCompetitors.status, 400);
    const invalid = await call(service.base, '/api/simulation-workspaces', 'POST', {
      name: 'Unsafe/Name', eventDate: '2040-01-15', competitorCount: 130,
      scope: 'regional', tournamentDays: 1
    });
    assert.equal(invalid.status, 400);
    const oldDate = await call(service.base, '/api/simulation-workspaces', 'POST', {
      name: 'Too Early', eventDate: '2019-12-31', competitorCount: 130,
      scope: 'regional', tournamentDays: 1
    });
    assert.equal(oldDate.status, 400);
    const initialized = await setUpSimulationJudgeDatabase(service.base);
    assert.equal(initialized.status, 201, JSON.stringify(initialized.data));
    assert.equal(initialized.data.judgeCount, 180);
    assert.equal(initialized.data.priorExperienceCount, 54);
    assert.equal(initialized.data.verifiedPriorExperienceCount, 54);
    assert.equal(fs.existsSync(legacyJudgeFile), false);
    fs.rmSync(path.dirname(path.dirname(legacyJudgeFile)), { recursive: true });

    const created = await call(service.base, '/api/simulation-workspaces', 'POST', {
      name: 'GUI Regional', location: 'YMCA', eventDate: '2040-01-15', competitorCount: 600,
      scope: 'regional', tournamentDays: 1
    });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    assert.equal(created.data.workspace.location, 'YMCA');
    assert.equal(created.data.workspace.ringCount, 16);
    assert.equal(created.data.workspace.ringRows, 4);
    assert.equal(created.data.workspace.ringColumns, 4);
    assert.equal(created.data.workspace.judgeCount, 180);
    assert.equal(created.data.workspace.competitorCount, 600);
    assert.equal(created.data.workspace.judgeRequirementCount, 112);
    assert.equal(created.data.workspace.judgeTargetCount, 135);
    assert.equal(created.data.workspace.competitorJudgeCount, 46);
    assert.equal(created.data.workspace.judgingVolunteerCount, 89);
    assert.ok(created.data.workspace.supportVolunteerCount >= 28);
    assert.ok(created.data.workspace.supportVolunteerCount <= 31);
    assert.ok(created.data.workspace.volunteerCount >= 117);
    assert.ok(created.data.workspace.volunteerCount <= 120);
    const supportRoles = created.data.workspace.supportRoleCounts;
    assert.ok(supportRoles.setup >= 3 && supportRoles.setup <= 6);
    assert.ok(supportRoles.teardown >= 3 && supportRoles.teardown <= 6);
    assert.equal(supportRoles.setupTeardownUnique,
      supportRoles.setup + supportRoles.teardown - supportRoles.setupTeardownOverlap);
    assert.ok(supportRoles.setupTeardownUnique <= 9);
    assert.equal(supportRoles.security, 8);
    assert.equal(supportRoles.operations, 10);
    assert.equal(supportRoles.awards, 2);
    assert.equal(supportRoles.medical, 2);
    assert.equal(created.data.workspace.divisionCount, 0);
    assert.equal(created.data.workspace.running, true);

    assert.equal(created.data.url,
      `/tournament-management/?view=simulator&simulationWorkspaceId=${created.data.workspace.id}`);
    const runnerHtml = fs.readFileSync(path.join(__dirname, '..', 'simulator', 'index.html'), 'utf8');
    assert.doesNotMatch(runnerHtml, /workspaceSetupLink/);
    assert.match(runnerHtml, /speedSelect'\)\.value = '5'/);
    const eventList = await workspaceRequest(service.base, created.data.workspace.id, '/api/events/list');
    assert.deepEqual((await eventList.json()).events, ['GUI Regional']);
    const eventConfig = await workspaceRequest(service.base, created.data.workspace.id,
      '/api/events/config?eventName=GUI%20Regional');
    const eventConfigData = await eventConfig.json();
    assert.equal(eventConfig.status, 200);
    assert.equal(eventConfigData.eventConfig.name, 'GUI Regional');
    assert.equal(eventConfigData.eventConfig.location, 'YMCA');
    assert.equal(eventConfigData.eventConfig.judgeDatabaseEnvironment, 'simulation');
    assert.equal(eventConfigData.dbExists, true);
    const competitorsResponse = await workspaceRequest(service.base, created.data.workspace.id,
      '/api/competitors?eventName=GUI%20Regional');
    const competitors = await competitorsResponse.json();
    assert.equal(competitorsResponse.status, 200);
    assert.equal(competitors.length, 600);
    const emptyGroupsResponse = await workspaceRequest(service.base, created.data.workspace.id,
      '/api/groups?eventName=GUI%20Regional');
    const emptyGroups = await emptyGroupsResponse.json();
    assert.equal(emptyGroupsResponse.status, 200);
    assert.deepEqual(emptyGroups.groups, []);
    const buildDivisionsResponse = await workspaceRequest(service.base, created.data.workspace.id,
      '/api/divisions/build', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventName: 'GUI Regional' })
      });
    const builtDivisions = await buildDivisionsResponse.json();
    assert.equal(buildDivisionsResponse.status, 200, JSON.stringify(builtDivisions));
    assert.ok(builtDivisions.groups.length > 0);
    const saveDivisionsResponse = await workspaceRequest(service.base, created.data.workspace.id,
      '/api/divisions/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventName: 'GUI Regional', groups: builtDivisions.groups })
      });
    const savedDivisions = await saveDivisionsResponse.json();
    assert.equal(saveDivisionsResponse.status, 200, JSON.stringify(savedDivisions));
    assert.equal(savedDivisions.saved, builtDivisions.groups.length);
    const groupsResponse = await workspaceRequest(service.base, created.data.workspace.id,
      '/api/groups?eventName=GUI%20Regional');
    const groups = await groupsResponse.json();
    assert.equal(groupsResponse.status, 200);
    assert.equal(groups.groups.length, savedDivisions.saved);
    const listedWorkspaces = await call(service.base, '/api/simulation-workspaces');
    assert.equal(listedWorkspaces.data.workspaces[0].divisionCount, savedDivisions.saved);
    const resultsResponse = await workspaceRequest(service.base, created.data.workspace.id,
      '/api/tournament-results?eventName=GUI%20Regional');
    const results = await resultsResponse.json();
    assert.equal(resultsResponse.status, 200, JSON.stringify(results));
    const volunteersResponse = await workspaceRequest(service.base, created.data.workspace.id,
      '/api/volunteers?eventName=GUI%20Regional');
    const volunteers = await volunteersResponse.json();
    assert.equal(volunteersResponse.status, 200);
    assert.equal(volunteers.volunteers.length, created.data.workspace.volunteerCount);
    assert.equal(volunteers.eventName, 'GUI Regional');
    const assignmentPlan = await workspaceRequest(service.base, created.data.workspace.id,
      '/api/judge-assignments?eventName=GUI%20Regional');
    const assignmentPlanData = await assignmentPlan.json();
    assert.equal(assignmentPlan.status, 200);
    assert.equal(assignmentPlanData.eventName, 'GUI Regional');
    const volunteerJudgeIds = assignmentPlanData.judges
      .filter((judge) => !judge.sources.includes('competitor'))
      .map((judge) => judge.id);
    for (const [phase, discipline] of [['P1', 'black-belt'], ['P2', 'gup']]) {
      const autoAssignment = await workspaceRequest(service.base, created.data.workspace.id,
        '/api/judge-assignments/auto?eventName=GUI%20Regional', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            revision: assignmentPlanData.revision,
            sourceRevision: assignmentPlanData.sourceRevision,
            phase: {
              discipline,
              rings: assignmentPlanData.rings.slice(0, 1),
              available: volunteerJudgeIds,
              arbitrators: [],
              assignments: {}
            }
          })
        });
      const autoAssignmentData = await autoAssignment.json();
      assert.equal(autoAssignment.status, 200, JSON.stringify(autoAssignmentData));
      assert.equal(autoAssignmentData.operatingRings, 1, `${phase} should staff one simulation ring`);
    }
    const liveEvents = await workspaceRequest(service.base, created.data.workspace.id, '/api/events');
    assert.deepEqual(await liveEvents.json(), { scope: 'live' });
    const runResponse = await workspaceRequest(service.base, created.data.workspace.id, '/api/simulator/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventName: 'GUI Regional' })
    });
    const run = await runResponse.json();
    assert.equal(runResponse.status, 201, JSON.stringify(run));
    assert.ok(run.assignedGroupCount > 0);
    const speedResponse = await workspaceRequest(service.base, created.data.workspace.id, `/api/simulator/runs/${run.runId}/speed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ speed: 5 })
    });
    assert.equal(speedResponse.status, 200);
    assert.equal((await speedResponse.json()).speed, 5);
    const startRun = await workspaceRequest(service.base, created.data.workspace.id, `/api/simulator/runs/${run.runId}/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(startRun.status, 202);
    const settingsWhileRunning = await call(service.base,
      `/api/simulation-workspaces/${created.data.workspace.id}/settings`, 'PUT', {
        name: 'GUI Busy', scope: 'national', tournamentDays: 2
      });
    assert.equal(settingsWhileRunning.status, 409);
    const closeWhileRunning = await call(service.base,
      `/api/simulation-workspaces/${created.data.workspace.id}/stop`, 'POST', {});
    assert.equal(closeWhileRunning.status, 409);
    assert.match(closeWhileRunning.data.error, /active tournament run/);
    const stopRun = await workspaceRequest(service.base, created.data.workspace.id, `/api/simulator/runs/${run.runId}/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(stopRun.status, 200);
    const unsafeSettings = await call(service.base,
      `/api/simulation-workspaces/${created.data.workspace.id}/settings`, 'PUT', {
        name: 'GUI Regional', scope: 'national', tournamentDays: 2, competitorCount: 400
      });
    assert.equal(unsafeSettings.status, 400);
    const settings = await call(service.base,
      `/api/simulation-workspaces/${created.data.workspace.id}/settings`, 'PUT', {
        name: 'GUI National', scope: 'national', tournamentDays: 2
      });
    assert.equal(settings.status, 200, JSON.stringify(settings.data));
    assert.equal(settings.data.workspace.name, 'GUI National');
    assert.equal(settings.data.workspace.scope, 'national');
    assert.equal(settings.data.workspace.tournamentDays, 2);
    const renamedEvents = await workspaceRequest(service.base, created.data.workspace.id, '/api/events/list');
    assert.deepEqual((await renamedEvents.json()).events, ['GUI National']);
    const originalRun = await workspaceRequest(service.base, created.data.workspace.id, `/api/simulator/runs/${run.runId}`);
    const originalRunData = await originalRun.json();
    assert.equal(originalRun.status, 200);
    assert.equal(originalRunData.sourceEventName, 'GUI Regional');
    assert.equal(originalRunData.tournamentScope, 'REGIONAL');
    assert.equal(originalRunData.diagnostics.schedule.tournamentDays, 1);
    const updatedRunResponse = await workspaceRequest(service.base, created.data.workspace.id, '/api/simulator/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventName: 'GUI National' })
    });
    const updatedRun = await updatedRunResponse.json();
    assert.equal(updatedRunResponse.status, 201, JSON.stringify(updatedRun));
    assert.equal(updatedRun.tournamentScope, 'NATIONAL');
    const updatedRunDetails = await workspaceRequest(service.base, created.data.workspace.id, `/api/simulator/runs/${updatedRun.runId}`);
    assert.equal((await updatedRunDetails.json()).diagnostics.schedule.tournamentDays, 2);
    const earlierRunDelete = await workspaceRequest(service.base, created.data.workspace.id,
      `/api/simulator/runs/${run.runId}`, { method: 'DELETE' });
    assert.equal(earlierRunDelete.status, 409);

    const judgeResponse = await workspaceRequest(service.base, created.data.workspace.id, '/api/judge-management');
    const judges = await judgeResponse.json();
    assert.equal(judges.judges.length, 180);
    assert.equal(judges.experience.length, 54);
    assert.ok(judges.experience.every((record) => record.logVerified === 1));
    assert.equal(fs.existsSync(path.join(root, created.data.workspace.id, 'judge-simulation', 'judges.db')), false);
    const baselineJudge = judges.judges.find((judge) => judge.certification === 'SK_TK');
    const simulatedService = await workspaceRequest(service.base, created.data.workspace.id,
      '/api/judge-management/experience', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          revision: judges.revision,
          associationId: baselineJudge.associationId,
          records: [{
            eventName: 'Shared Simulation Service',
            eventDate: '2040-01-15',
            location: 'Fabricated venue',
            role: 'SK_TK',
            eventScope: 'REGIONAL',
            eventId: 'shared-simulation-service',
            phase: 'P1',
            source: 'SIMULATION',
            sourceId: 'shared-simulation-service-p1',
            logVerified: false
          }]
        })
      });
    assert.equal(simulatedService.status, 200, JSON.stringify(await simulatedService.json()));
    const participationResponse = await workspaceRequest(service.base, created.data.workspace.id,
      '/api/simulation/participation?eventName=GUI%20National');
    const participation = await participationResponse.json();
    assert.equal(participation.competitors.length, 600);
    assert.equal(participation.volunteers.length, created.data.workspace.volunteerCount);
    assert.ok(participation.competitors.every((person) => !Object.hasOwn(person, 'dob')));

    await router.closeSimulationServers();
    await new Promise((resolve) => apiServer.close(resolve));
    apiServer = null;
    router = createSimulationWorkspaceRouter({ root, judgeDatabaseFile: sharedJudgeFile });
    service = await serve(router);
    apiServer = service.server;
    const listed = await call(service.base, '/api/simulation-workspaces');
    assert.equal(listed.status, 200);
    assert.equal(listed.data.workspaces.length, 1);
    assert.equal(listed.data.workspaces[0].running, false);
    const opened = await call(service.base,
      `/api/simulation-workspaces/${created.data.workspace.id}/open`, 'POST', {});
    assert.equal(opened.status, 200, JSON.stringify(opened.data));
    const activeDelete = await call(service.base,
      `/api/simulation-workspaces/${created.data.workspace.id}`, 'DELETE');
    assert.equal(activeDelete.status, 409);
    assert.equal(opened.data.url, created.data.url);
    const recovered = await workspaceRequest(service.base, created.data.workspace.id,
      '/api/simulation/participation?eventName=GUI%20National');
    const recoveredRoster = await recovered.json();
    assert.equal(recoveredRoster.competitors.length, 600);
    assert.equal(recoveredRoster.volunteers.length, created.data.workspace.volunteerCount);
    const recoveredRuns = await workspaceRequest(service.base, created.data.workspace.id, '/api/simulator/runs');
    assert.deepEqual(new Set((await recoveredRuns.json()).runs.map((entry) => entry.runId)),
      new Set([run.runId, updatedRun.runId]));
    const stopped = await call(service.base,
      `/api/simulation-workspaces/${created.data.workspace.id}/stop`, 'POST', {});
    assert.equal(stopped.status, 200);
    assert.equal(stopped.data.stopped, true);
    const stoppedList = await call(service.base, '/api/simulation-workspaces');
    assert.equal(stoppedList.data.workspaces[0].running, false);
    assert.equal(stoppedList.data.workspaces[0].hasTournamentRuns, true);
    assert.equal(stoppedList.data.workspaces[0].canDelete, true);

    const reopened = await call(service.base,
      `/api/simulation-workspaces/${created.data.workspace.id}/open`, 'POST', {});
    assert.equal(reopened.status, 200);
    for (const runId of [updatedRun.runId, run.runId]) {
      if (runId === run.runId) {
        const reset = await workspaceRequest(service.base, created.data.workspace.id,
          `/api/simulator/runs/${runId}/reset`, { method: 'POST' });
        assert.equal(reset.status, 200, runId);
      }
      const removeRun = await workspaceRequest(service.base, created.data.workspace.id,
        `/api/simulator/runs/${runId}`, { method: 'DELETE' });
      assert.equal(removeRun.status, 200, runId);
    }
    const reclosed = await call(service.base,
      `/api/simulation-workspaces/${created.data.workspace.id}/stop`, 'POST', {});
    assert.equal(reclosed.status, 200);
    const finalDelete = await call(service.base,
      `/api/simulation-workspaces/${created.data.workspace.id}`, 'DELETE');
    assert.equal(finalDelete.status, 200);
    assert.equal(finalDelete.data.deleted, true);
    assert.equal((await call(service.base, '/api/simulation-workspaces')).data.workspaces.length, 0);
    assert.equal(fs.existsSync(sharedJudgeFile), true);

    const secondWorkspace = await call(service.base, '/api/simulation-workspaces', 'POST', {
      name: 'Shared Pool Consumer', eventDate: '2040-02-15', competitorCount: 130,
      scope: 'regional', tournamentDays: 1
    });
    assert.equal(secondWorkspace.status, 201, JSON.stringify(secondWorkspace.data));
    const sharedExperience = await workspaceRequest(service.base, secondWorkspace.data.workspace.id,
      '/api/judge-management');
    const sharedExperienceData = await sharedExperience.json();
    assert.equal(sharedExperienceData.judges.length, 180);
    assert.equal(sharedExperienceData.experience.length, 55);
    assert.ok(sharedExperienceData.experience.some((record) => record.eventId === 'shared-simulation-service'));
    await call(service.base, `/api/simulation-workspaces/${secondWorkspace.data.workspace.id}/stop`, 'POST', {});
    await call(service.base, `/api/simulation-workspaces/${secondWorkspace.data.workspace.id}`, 'DELETE');
    const deletedDatabase = await call(service.base, '/api/judge-management-environment/simulation',
      'DELETE', { confirmation: 'DELETE SIMULATION JUDGE DATABASE' });
    assert.equal(deletedDatabase.status, 200, JSON.stringify(deletedDatabase.data));
    assert.equal((await call(service.base, '/api/judge-management-environment')).data.simulationConfigured, false);
    const noImplicitRecreate = await call(service.base, '/api/simulation-workspaces', 'POST', {
      name: 'No Auto Recreate', eventDate: '2040-03-15', competitorCount: 130,
      scope: 'regional', tournamentDays: 1
    });
    assert.equal(noImplicitRecreate.status, 409);
  } finally {
    await router.closeSimulationServers();
    if (apiServer?.listening) await new Promise((resolve) => apiServer.close(resolve));
  }
});
