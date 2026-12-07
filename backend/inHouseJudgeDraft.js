const fs = require('node:fs');
const path = require('node:path');
const { writeJsonAtomicSync } = require('./atomicJsonFile');

const DEFAULT_IN_HOUSE_JUDGE_DRAFT_FILE = path.join(
  __dirname, '..', 'in-house-judge-management-data', 'draft.json'
);
const EDITABLE_FIELDS = Object.freeze([
  'associationId', 'firstName', 'lastName', 'school', 'rank', 'status', 'notes'
]);

function validateDraft(value) {
  if (!value || value.version !== 1 || !Number.isSafeInteger(value.revision) || value.revision < 1 ||
      !Number.isSafeInteger(value.baselineRevision) || value.baselineRevision < 0 ||
      !Array.isArray(value.judges) || typeof value.createdBy !== 'string' ||
      typeof value.createdAt !== 'string' || typeof value.updatedBy !== 'string' ||
      typeof value.updatedAt !== 'string') {
    throw new Error('In-House Judge DB draft is invalid.');
  }
  const draftIds = new Set();
  const associationIds = new Set();
  for (const judge of value.judges) {
    if (!judge || typeof judge.draftId !== 'string' || !judge.draftId ||
        typeof judge.associationId !== 'string' || !judge.associationId.trim() ||
        !EDITABLE_FIELDS.every((field) => typeof judge[field] === 'string') ||
        !(judge.originalAssociationId === null || typeof judge.originalAssociationId === 'string')) {
      throw new Error('In-House Judge DB draft contains an invalid judge.');
    }
    const associationId = judge.associationId.trim().toUpperCase();
    if (draftIds.has(judge.draftId) || associationIds.has(associationId)) {
      throw new Error('In-House Judge DB draft contains duplicate identities.');
    }
    draftIds.add(judge.draftId);
    associationIds.add(associationId);
  }
  return value;
}

function createInHouseJudgeDraftStore(file = DEFAULT_IN_HOUSE_JUDGE_DRAFT_FILE) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) {
    throw new Error('An absolute In-House Judge DB draft path is required.');
  }

  function read() {
    if (!fs.existsSync(file)) return null;
    return validateDraft(JSON.parse(fs.readFileSync(file, 'utf8')));
  }

  let publishingRevision = null;

  function write(value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJsonAtomicSync(file, validateDraft(value));
    return value;
  }

  return {
    get: read,
    create(value) {
      if (publishingRevision !== null) {
        throw Object.assign(new Error('The In-House Judge DB draft is being published.'), { statusCode: 409 });
      }
      if (read()) {
        throw Object.assign(new Error('An In-House Judge DB draft already exists.'), { statusCode: 409 });
      }
      return write(value);
    },
    save(value, expectedRevision) {
      if (publishingRevision !== null) {
        throw Object.assign(new Error('The In-House Judge DB draft is being published.'), { statusCode: 409 });
      }
      const current = read();
      if (!current || !Number.isSafeInteger(expectedRevision) || expectedRevision !== current.revision) {
        throw Object.assign(new Error('In-House Judge DB draft changed. Reload before saving.'), { statusCode: 409 });
      }
      return write(value);
    },
    beginPublish(expectedRevision) {
      const current = read();
      if (publishingRevision !== null || !current || !Number.isSafeInteger(expectedRevision) ||
          expectedRevision !== current.revision) {
        throw Object.assign(new Error('In-House Judge DB draft changed. Reload before publishing.'), { statusCode: 409 });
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
        throw Object.assign(new Error('In-House Judge DB draft changed. Reload before clearing it.'), { statusCode: 409 });
      }
      fs.rmSync(file);
      publishingRevision = null;
    }
  };
}

module.exports = {
  DEFAULT_IN_HOUSE_JUDGE_DRAFT_FILE,
  EDITABLE_FIELDS,
  createInHouseJudgeDraftStore
};
