const fs = require('node:fs');
const path = require('node:path');
const {
  getJudgeDatabasePresence,
  getJudgeDatabaseRevision
} = require('../db/judgeManagement');
const { writeJsonAtomicSync } = require('./atomicJsonFile');

const APPROVAL_FILE = 'in-house-judge-db-approval.json';

function approvalPath(judgeFile) {
  return path.join(path.dirname(judgeFile), APPROVAL_FILE);
}

async function inHouseJudgeDbApproval(judgeFile, databaseRevision, featureStatus = {}) {
  const featureEnabled = featureStatus.enabled !== false;
  const approvalRequired = featureStatus.approvalRequired === true;
  const validJudgeFile = typeof judgeFile === 'string' && path.isAbsolute(judgeFile);
  const file = validJudgeFile ? approvalPath(judgeFile) : '';
  const approval = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  if (approval && (approval.version !== 1 ||
      !Number.isSafeInteger(approval.judgeDatabaseRevision) || approval.judgeDatabaseRevision < 0 ||
      typeof approval.approvedBy !== 'string' || !approval.approvedBy.trim() ||
      !Number.isFinite(Date.parse(approval.approvedAt)))) {
    throw new Error('In-House Judge DB approval record is invalid.');
  }
  const currentDatabaseRevision = Number.isSafeInteger(databaseRevision)
    ? databaseRevision : validJudgeFile && fs.existsSync(judgeFile)
      ? await getJudgeDatabaseRevision(judgeFile) : null;
  const approved = Boolean(featureEnabled && !approvalRequired && approval && currentDatabaseRevision !== null &&
    approval.judgeDatabaseRevision === currentDatabaseRevision);
  const message = !featureEnabled
    ? 'In-House functionality is disabled by an Administrator.'
    : approvalRequired
      ? 'An Administrator has enabled In-House functionality. A Judging Coordinator or Administrator must approve the current roster before it can be used.'
      : approved
    ? `Approved by ${approval.approvedBy} on ${approval.approvedAt}.`
    : approval
      ? 'The shared In-House Judge DB changed after approval. An Administrator or Judging Coordinator must approve the current list again.'
      : 'An Administrator or Judging Coordinator must approve the shared In-House Judge DB roster in Judge Management.';
  return {
    approved,
    approvedBy: approval?.approvedBy || '',
    approvedAt: approval?.approvedAt || '',
    judgeDatabaseRevision: approval?.judgeDatabaseRevision ?? null,
    currentDatabaseRevision,
    message
  };
}

async function approveInHouseJudgeDb(judgeFile, approvedBy, expectedRevision) {
  const presence = await getJudgeDatabasePresence(judgeFile);
  if (!presence.exists || !presence.count) {
    throw Object.assign(new Error('Populate the In-House Judge DB before approving its roster.'), { statusCode: 409 });
  }
  const judgeDatabaseRevision = await getJudgeDatabaseRevision(judgeFile);
  if (expectedRevision !== judgeDatabaseRevision) {
    throw Object.assign(new Error('Judge data changed. Reload before approving the roster.'), { statusCode: 409 });
  }
  const approval = {
    version: 1,
    judgeDatabaseRevision,
    approvedBy,
    approvedAt: new Date().toISOString()
  };
  writeJsonAtomicSync(approvalPath(judgeFile), approval);
  return approval;
}

async function requireCurrentInHouseJudgeDbApproval(judgeFile, featureStatus) {
  const status = await inHouseJudgeDbApproval(judgeFile, undefined, featureStatus);
  if (!status.approved) {
    throw Object.assign(new Error(status.message), { statusCode: 409 });
  }
  return status;
}

module.exports = {
  APPROVAL_FILE,
  approveInHouseJudgeDb,
  inHouseJudgeDbApproval,
  requireCurrentInHouseJudgeDbApproval
};
