const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { create } = require('../tournament-management/in-house-judge-draft');

test('In-House draft UI separates coordinator editing from manager publishing', async (t) => {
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
      disabled: false, dataset: {}, parentElement: { hidden: false },
      addEventListener(name, callback) { this.handlers[name] = callback; },
      reset() { this.value = ''; },
      focus() {}
    });
    return nodes.get(id);
  };
  let draft = null;
  const workspace = create({
    document: { getElementById: node },
    confirm: () => true,
    request: async (url, options = {}) => {
      calls.push({ url, options });
      if (url === '/api/in-house-judge-feature') return { enabled: true };
      if (url === '/api/in-house-judge-draft' && !options.method) return { draft };
      const body = options.body ? JSON.parse(options.body) : {};
      if (url === '/api/in-house-judge-draft/start') {
        draft = { revision: 1, baselineRevision: 7, judges: [] };
        return { draft };
      }
      if (url === '/api/in-house-judge-draft/judges') {
        draft = { ...draft, revision: draft.revision + 1, judges: [{ draftId: 'draft-id', ...body.judge }] };
        return { draft };
      }
      if (url === '/api/in-house-judge-draft/publish') {
        draft = null;
        return { published: true, added: 1, updated: 0 };
      }
      throw new Error(`Unexpected request: ${url}`);
    }
  });

  await workspace.load();
  assert.equal(node('ihDraftStart').hidden, false);
  assert.equal(node('ihDraftPublish').hidden, true);
  await node('ihDraftStart').handlers.click();
  assert.equal(draft.baselineRevision, 7);
  await node('ihDraftAdd').handlers.click();
  for (const [field, value] of Object.entries({
    associationId: 'NEW-1', firstName: 'Alex', lastName: 'Candidate',
    school: 'Studio', rank: 'D1', status: 'Active', notes: ''
  })) node(`ihDraft-${field}`).value = value;
  await node('ihDraftForm').handlers.submit({ preventDefault() {} });
  const addCall = calls.find((call) => call.url === '/api/in-house-judge-draft/judges');
  assert.deepEqual(JSON.parse(addCall.options.body), {
    revision: 1,
    judge: {
      associationId: 'NEW-1', firstName: 'Alex', lastName: 'Candidate',
      school: 'Studio', rank: 'D1', status: 'Active', notes: ''
    }
  });
  assert.equal(node('ihDraftPublish').hidden, true);

  roles = ['judging-coordinator'];
  await workspace.load();
  assert.equal(node('ihDraftAdd').hidden, true);
  assert.equal(node('ihDraftPublish').hidden, false);
  await node('ihDraftPublish').handlers.click();
  assert.equal(calls.some((call) => call.url === '/api/in-house-judge-draft/publish'), true);

  const html = fs.readFileSync(path.join(__dirname, '../tournament-management/index.html'), 'utf8');
  assert.match(html, /data-nav-id="in-house-judge-draft"/);
  assert.equal(html.includes('id="ihDraft-certification"'), false);
});
