const fs = require('node:fs');
const path = require('node:path');
const { getJudgeDatabaseRevision } = require('../db/judgeManagement');

const APPROVAL_FILE = 'in-house-judge-db-approval.json';

async function inHouseJudgeDbApproval(eventsRoot, eventName, judgeFile) {
  const file = path.join(eventsRoot, eventName, APPROVAL_FILE);
  const approval = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  if (approval && (approval.version !== 1 || approval.eventName !== eventName ||
      !Number.isSafeInteger(approval.judgeDatabaseRevision) || approval.judgeDatabaseRevision < 0 ||
      typeof approval.approvedBy !== 'string' || !approval.approvedBy.trim() ||
      !Number.isFinite(Date.parse(approval.approvedAt)))) {
    throw new Error('In-House Judge DB approval record is invalid.');
  }
  const currentDatabaseRevision = judgeFile && fs.existsSync(judgeFile)
    ? await getJudgeDatabaseRevision(judgeFile) : null;
  const approved = Boolean(approval && currentDatabaseRevision !== null &&
    approval.judgeDatabaseRevision === currentDatabaseRevision);
  const message = approved
    ? `Approved by ${approval.approvedBy} on ${approval.approvedAt}.`
    : approval
      ? 'The In-House Judge DB changed after approval. An Administrator or Judging Coordinator must approve the current list again.'
      : 'An Administrator or Judging Coordinator must approve the In-House Judge DB list for this event.';
  return {
    approved,
    approvedBy: approval?.approvedBy || '',
    approvedAt: approval?.approvedAt || '',
    judgeDatabaseRevision: approval?.judgeDatabaseRevision ?? null,
    currentDatabaseRevision,
    message
  };
}

async function requireCurrentInHouseJudgeDbApproval(eventsRoot, eventName, judgeFile) {
  const status = await inHouseJudgeDbApproval(eventsRoot, eventName, judgeFile);
  if (!status.approved) {
    throw Object.assign(new Error(status.message), { statusCode: 409 });
  }
  return status;
}

module.exports = { APPROVAL_FILE, inHouseJudgeDbApproval, requireCurrentInHouseJudgeDbApproval };
