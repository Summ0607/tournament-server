const fs = require('node:fs');
const path = require('node:path');
const { writeJsonAtomicSync } = require('./atomicJsonFile');

const DEFAULT_IN_HOUSE_FEATURE_FILE = path.join(__dirname, '..', 'in-house-judge-management-data', 'feature.json');

function defaultState() {
  return {
    version: 1,
    revision: 0,
    enabled: false,
    approvalRequired: true,
    changedBy: '',
    changedAt: ''
  };
}

function validateState(value) {
  if (!value || value.version !== 1 || !Number.isSafeInteger(value.revision) || value.revision < 0 ||
      typeof value.enabled !== 'boolean' || typeof value.approvalRequired !== 'boolean' ||
      typeof value.changedBy !== 'string' || typeof value.changedAt !== 'string' ||
      value.changedAt && !Number.isFinite(Date.parse(value.changedAt))) {
    throw new Error('In-House feature settings are invalid.');
  }
  return value;
}

function createInHouseJudgeFeatureStore(file = DEFAULT_IN_HOUSE_FEATURE_FILE) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) {
    throw new Error('An absolute In-House feature settings path is required.');
  }

  function read() {
    if (!fs.existsSync(file)) return defaultState();
    return validateState(JSON.parse(fs.readFileSync(file, 'utf8')));
  }

  function save(state) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJsonAtomicSync(file, state);
    return state;
  }

  return {
    get: read,
    setEnabled(enabled, expectedRevision, changedBy) {
      if (typeof enabled !== 'boolean') {
        throw Object.assign(new Error('enabled must be true or false.'), { statusCode: 400 });
      }
      const current = read();
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== current.revision) {
        throw Object.assign(new Error('In-House feature settings changed. Reload before saving.'), { statusCode: 409 });
      }
      if (typeof changedBy !== 'string' || !changedBy.trim()) {
        throw Object.assign(new Error('An authenticated Administrator ID is required.'), { statusCode: 403 });
      }
      if (current.enabled === enabled) return current;
      return save({
        ...current,
        revision: current.revision + 1,
        enabled,
        approvalRequired: true,
        changedBy: changedBy.trim(),
        changedAt: new Date().toISOString()
      });
    },
    markApproved(expectedRevision, changedBy) {
      const current = read();
      if (!current.enabled) {
        throw Object.assign(new Error('Enable In-House functionality before approving its roster.'), { statusCode: 409 });
      }
      if (current.revision !== expectedRevision) {
        throw Object.assign(new Error('In-House functionality changed during approval. Reload and approve again.'), { statusCode: 409 });
      }
      if (typeof changedBy !== 'string' || !changedBy.trim()) {
        throw Object.assign(new Error('An authenticated manager ID is required.'), { statusCode: 403 });
      }
      return save({
        ...current,
        revision: current.revision + 1,
        approvalRequired: false,
        changedBy: changedBy.trim(),
        changedAt: new Date().toISOString()
      });
    },
    requireApproval(changedBy) {
      const current = read();
      if (typeof changedBy !== 'string' || !changedBy.trim()) {
        throw Object.assign(new Error('An authenticated manager ID is required.'), { statusCode: 403 });
      }
      if (current.approvalRequired) return current;
      return save({
        ...current,
        revision: current.revision + 1,
        approvalRequired: true,
        changedBy: changedBy.trim(),
        changedAt: new Date().toISOString()
      });
    }
  };
}

module.exports = {
  DEFAULT_IN_HOUSE_FEATURE_FILE,
  createInHouseJudgeFeatureStore
};
