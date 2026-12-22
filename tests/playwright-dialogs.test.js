const assert = require('node:assert/strict');
const { test } = require('node:test');
const { handleDialog } = require('../scripts/playwright-dialogs');

const signOutMessage = 'Sign out and leave this page? Unsaved edits will be discarded if you leave.';
const judgeImportMessage = 'Import this file? Matching Association IDs will be updated with nonblank CSV values.';

function fakeDialog(type, message) {
  const actions = [];
  return {
    actions,
    type: () => type,
    message: () => message,
    accept: async () => actions.push('accept'),
    dismiss: async () => actions.push('dismiss')
  };
}

test('Playwright accepts the app sign-out confirmation to allow account switching', async () => {
  const dialog = fakeDialog('confirm', signOutMessage);
  const logs = [];

  await handleDialog(dialog, (message) => logs.push(message));

  assert.deepEqual(dialog.actions, ['accept']);
  assert.match(logs.at(-1), /Accepted sign-out confirmation/);
});

test('Playwright accepts the explicit Judge DB import confirmation', async () => {
  const dialog = fakeDialog('confirm', judgeImportMessage);
  const logs = [];

  await handleDialog(dialog, (message) => logs.push(message));

  assert.deepEqual(dialog.actions, ['accept']);
  assert.match(logs.at(-1), /Accepted Judge DB import confirmation/);
});

test('Playwright dismisses unrelated confirmations instead of approving destructive actions', async () => {
  const dialog = fakeDialog('confirm', 'Delete this event?');

  await handleDialog(dialog, () => {});

  assert.deepEqual(dialog.actions, ['dismiss']);
});
