const assert = require('node:assert/strict');
const { test } = require('node:test');
const { create } = require('../tournament-management/official-judge-import');

test('Official import UI stages CSV without allowing Event Coordinators to publish', async (t) => {
  const previousSession = global.BrowserSession;
  t.after(() => {
    if (previousSession === undefined) delete global.BrowserSession;
    else global.BrowserSession = previousSession;
  });
  let roles = ['event-coordinator'];
  global.BrowserSession = { hasRole: (role) => roles.includes(role) };
  const nodes = new Map(), calls = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, {
      value: '', innerHTML: '', textContent: '', handlers: {}, hidden: false,
      disabled: false, dataset: {}, files: [],
      addEventListener(name, callback) { this.handlers[name] = callback; }
    });
    return nodes.get(id);
  };
  let draft = null;
  let preview = [];
  const workspace = create({
    document: { getElementById: node },
    confirm: () => true,
    request: async (url, options = {}) => {
      calls.push({ url, options });
      if (url === '/api/live-judge-import-draft' && !options.method) return { draft, preview };
      if (url === '/api/live-judge-import-draft' && options.method === 'POST') {
        draft = { revision: 1, baselineRevision: 4, stale: false };
        preview = [{ associationId: 'OFF-1', firstName: 'Alex', lastName: 'Official', exists: false }];
        return { draft, preview };
      }
      if (url === '/api/live-judge-import-draft/publish') {
        draft = null;
        preview = [];
        return { added: 1, updated: 0 };
      }
      throw new Error(`Unexpected request: ${url}`);
    }
  });

  await workspace.load();
  node('officialImportCsv').files = [{
    size: 12,
    text: async () => 'associationId,firstName,lastName\nOFF-1,Alex,Official'
  }];
  await node('officialImportStage').handlers.click();
  const stage = calls.find((call) => call.options.method === 'POST' && call.url === '/api/live-judge-import-draft');
  assert.deepEqual(JSON.parse(stage.options.body), {
    revision: 0, csv: 'associationId,firstName,lastName\nOFF-1,Alex,Official'
  });
  assert.equal(node('officialImportPublish').hidden, true);
  assert.match(node('officialImportBody').innerHTML, /OFF-1/);

  roles = ['judging-coordinator'];
  await workspace.load();
  assert.equal(node('officialImportPublish').hidden, false);
  await node('officialImportPublish').handlers.click();
  assert.equal(calls.some((call) => call.url === '/api/live-judge-import-draft/publish'), true);
});
