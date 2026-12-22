const SIGN_OUT_CONFIRMATION = 'Sign out and leave this page? Unsaved edits will be discarded if you leave.';
const JUDGE_IMPORT_CONFIRMATION = 'Import this file? Matching Association IDs will be updated with nonblank CSV values.';

async function handleDialog(dialog, log = console.log) {
  log(`[browser dialog] ${dialog.type()}: ${dialog.message()}`);
  if (dialog.type() === 'confirm' && dialog.message() === SIGN_OUT_CONFIRMATION) {
    await dialog.accept();
    log('[browser dialog] Accepted sign-out confirmation.');
    return;
  }
  if (dialog.type() === 'confirm' && dialog.message() === JUDGE_IMPORT_CONFIRMATION) {
    await dialog.accept();
    log('[browser dialog] Accepted Judge DB import confirmation.');
    return;
  }
  await dialog.dismiss();
}

module.exports = { handleDialog };
