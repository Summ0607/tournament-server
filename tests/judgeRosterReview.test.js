const assert = require('node:assert/strict');
const { test } = require('node:test');
const { create, reviewCsv } = require('../tournament-management/judge-roster-review');

function fakeDocument() {
  const nodes = new Map();
  const getElementById = (id) => {
    if (!nodes.has(id)) nodes.set(id, {
      value: '', textContent: '', disabled: false, files: [], handlers: {}, attributes: {},
      addEventListener(name, callback) { this.handlers[name] = callback; },
      setAttribute(name, value) { this.attributes[name] = value; }
    });
    return nodes.get(id);
  };
  return { nodes, document: { getElementById } };
}

test('review CSV exports event-scoped priorities safely and previews before applying feedback', async () => {
  const { document, nodes } = fakeDocument();
  const data = {
    eventName: 'Regional 2027', sourceRevision: 'candidates-1', revision: 'plan-1',
    phases: { P1: { available: ['A001'] }, P2: { available: [] } },
    judges: [{
      id: 'A001', associationId: 'A001', name: 'Alpha, One', rank: 'D3', certification: 'REGIONAL',
      sources: ['volunteer'], roles: { center: true, corner: false, sktk: false },
      qualificationIssue: '', reviewPriorities: { P1: null, P2: 2 }, coordinatorNotes: '=formula'
    }]
  };
  const calls = [], downloads = [], confirmations = [];
  const preview = {
    rows: 1, matched: 1, unmatched: ['OLD-1'], conflicts: [],
    priorityChanges: 1, availabilityChanges: 1, notesChanges: 1, changedRows: 1,
    removedAssignments: 1, removedArbitrators: 0
  };
  create({
    document, selectedEvent: () => 'Regional 2027',
    confirm: (message) => { confirmations.push(message); return true; },
    download: (filename, contents) => downloads.push({ filename, contents }),
    request: async (url, options) => {
      calls.push({ url, options });
      if (url.startsWith('/api/judge-assignments?')) return data;
      if (url.includes('/review-import/preview')) return preview;
      return { ...preview, imported: true };
    }
  });

  await nodes.get('rjExportReview').handlers.click();
  assert.equal(downloads[0].filename, 'judge-review-regional-2027.csv');
  assert.match(downloads[0].contents, /Candidate Revision/);
  assert.match(downloads[0].contents, /"Available"/);
  assert.match(reviewCsv(data), /"'=formula"/, 'spreadsheet formulas are escaped');

  nodes.get('rjReviewFile').files = [{ size: 20, text: async () => downloads[0].contents }];
  nodes.get('rjReviewFile').handlers.change();
  await nodes.get('rjImportReview').handlers.click();
  assert.equal(calls.filter((call) => call.url.includes('/review-import/preview')).length, 1);
  assert.equal(calls.filter((call) => call.url.includes('/review-import/apply')).length, 1);
  assert.match(confirmations[0], /1 ring assignment\(s\).*will be removed/);
  assert.match(confirmations[0], /will be skipped: OLD-1/);
  assert.equal(nodes.get('rjReviewFile').value, '');
  assert.match(nodes.get('rjReviewNotice').textContent, /pending Judging Coordinator approval/);
});
