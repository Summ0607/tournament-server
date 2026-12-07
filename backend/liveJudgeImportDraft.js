const fs = require('node:fs');
const path = require('node:path');
const { writeJsonAtomicSync } = require('./atomicJsonFile');

const DEFAULT_LIVE_JUDGE_IMPORT_DRAFT_FILE = path.join(
  __dirname, '..', 'judge-management-data', 'live-import-draft.json'
);

function validateDraft(value) {
  if (!value || value.version !== 1 || !Number.isSafeInteger(value.revision) || value.revision < 1 ||
      !Number.isSafeInteger(value.baselineRevision) || value.baselineRevision < 0 ||
      typeof value.csv !== 'string' || !value.csv.trim() || Buffer.byteLength(value.csv) > 2 * 1024 * 1024 ||
      typeof value.createdBy !== 'string' || typeof value.createdAt !== 'string' ||
      typeof value.updatedBy !== 'string' || typeof value.updatedAt !== 'string') {
    throw new Error('Official Judge DB import draft is invalid.');
  }
  return value;
}

function createLiveJudgeImportDraftStore(file = DEFAULT_LIVE_JUDGE_IMPORT_DRAFT_FILE) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) {
    throw new Error('An absolute official Judge DB import draft path is required.');
  }
  let publishingRevision = null;

  function read() {
    if (!fs.existsSync(file)) return null;
    return validateDraft(JSON.parse(fs.readFileSync(file, 'utf8')));
  }

  function write(value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJsonAtomicSync(file, validateDraft(value));
    return value;
  }

  return {
    get: read,
    replace(csv, baselineRevision, actor, expectedRevision) {
      if (publishingRevision !== null) {
        throw Object.assign(new Error('The official Judge DB import draft is being published.'), { statusCode: 409 });
      }
      const current = read();
      const revision = current?.revision || 0;
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== revision) {
        throw Object.assign(new Error('The official Judge DB import draft changed. Reload before replacing it.'), { statusCode: 409 });
      }
      const now = new Date().toISOString();
      return write({
        version: 1,
        revision: revision + 1,
        baselineRevision,
        csv,
        createdBy: current?.createdBy || actor,
        createdAt: current?.createdAt || now,
        updatedBy: actor,
        updatedAt: now
      });
    },
    beginPublish(expectedRevision) {
      const current = read();
      if (publishingRevision !== null || !current || !Number.isSafeInteger(expectedRevision) ||
          expectedRevision !== current.revision) {
        throw Object.assign(new Error('The official Judge DB import draft changed. Reload before publishing.'), { statusCode: 409 });
      }
      publishingRevision = expectedRevision;
      return current;
    },
    releasePublish(expectedRevision) {
      if (publishingRevision === expectedRevision) publishingRevision = null;
    },
    clear(expectedRevision) {
      const current = read();
      if (!current || !Number.isSafeInteger(expectedRevision) || expectedRevision !== current.revision ||
          publishingRevision !== null && publishingRevision !== expectedRevision) {
        throw Object.assign(new Error('The official Judge DB import draft changed. Reload before clearing it.'), { statusCode: 409 });
      }
      fs.rmSync(file);
      publishingRevision = null;
    }
  };
}

module.exports = {
  DEFAULT_LIVE_JUDGE_IMPORT_DRAFT_FILE,
  createLiveJudgeImportDraftStore
};
