const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createEventManagementRouter } = require('../backend/eventManagementRoutes');

test('reset-run limits repeated reset requests from one source', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'event-management-routes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const eventsRoot = path.join(root, 'events');
  const eventDir = path.join(eventsRoot, 'Regional');
  fs.mkdirSync(eventDir, { recursive: true });

  let resetCount = 0;
  const app = express();
  app.use(express.json());
  app.use(createEventManagementRouter({
    eventsRoot,
    activeEventFile: path.join(eventsRoot, 'active.json'),
    eventService: { getEventPaths: (eventName) => ({ eventDir: path.join(eventsRoot, eventName) }) },
    readActiveEvent: () => '',
    resetRun: () => { resetCount++; return { archived: true }; }
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const url = `http://127.0.0.1:${server.address().port}/api/events/reset-run`;
  const reset = () => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ eventName: 'Regional', confirm: true })
  });
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.equal((await reset()).status, 200);
  }
  const limited = await reset();
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { error: 'Too many reset-run requests. Try again shortly.' });
  assert.equal(resetCount, 5);
});
