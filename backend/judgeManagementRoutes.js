const express = require('express');
const sqlite3 = require('sqlite3');
const path = require('node:path');
const csv = require('csv-parser');
const { Readable } = require('node:stream');
const crypto = require('node:crypto');
const { normalizeRank } = require('../db/rankNormalization');
const { CSV_HEADER_ALIASES, createCsvHeaderMapper, inspectMappedCsvHeaders, normalizeCsvHeader } = require('../db/csvHeaderAliases');
const { normalizeCertification, normalizeExperienceRole, certificationLevels, judgeRankOptions, JUDGE_RANKS, isJudgeRank } = require('../db/judgeCertification');
const { getJudgeDatabasePresence } = require('../db/judgeManagement');
const {
  approveInHouseJudgeDb,
  inHouseJudgeDbApproval
} = require('./inHouseJudgeDbApproval');
const { EDITABLE_FIELDS } = require('./inHouseJudgeDraft');
const { validDate } = require('./tournamentAge');
const { actualServiceRoles, eventIdFor, flaggedReplacements } = require('./judgeServicePacket');

const fields = ['associationId', 'firstName', 'lastName', 'school', 'rank', 'certification', 'expiration', 'status', 'notes'];
const dateOfBirthColumn = 'date_of_birth';
const csvFields = [...fields, 'dateOfBirth'];
const testLevels = ['SK_TK', 'CORNER', 'REGIONAL', 'INTERNATIONAL'];
const defaults = Object.fromEntries(csvFields.map((field) => [field,
  [...new Set([field, ...(CSV_HEADER_ALIASES[field] || []), ...({
    associationId: ['wtsda_id', 'idNumber'], firstName: ['first_name', 'firstName'],
    lastName: ['last_name', 'lastName'], school: ['studioName'], rank: ['current_rank'],
    certification: ['certification_level', 'level'], expiration: ['certification_expiration', 'judgingLevelExpDate'],
    status: ['judge_status'], notes: ['judging_notes'],
    dateOfBirth: ['date_of_birth', 'DOB', 'birthDate']
  }[field] || [])])]
]));
const columns = { associationId: 'association_id', firstName: 'first_name', lastName: 'last_name', school: 'school',
  rank: 'rank', certification: 'certification', expiration: 'certification_expiration', status: 'status', notes: 'notes',
  dateOfBirth: dateOfBirthColumn };
const levels = ['SK_TK', 'CORNER', 'REGIONAL', 'INTERNATIONAL'];
const experienceRoles = ['JUDGE', 'CORNER_JUDGE', 'CENTER_JUDGE', 'SK_TK', 'ARBITRATOR'];
const inHouseEnvironment = (req) => req.get('x-judge-environment') === 'in-house';
const rejectInHousePracticeExperience = (req) => {
  if (inHouseEnvironment(req)) {
    throw invalid('In-House practice service is not saved as lasting Judge DB experience.', 403);
  }
};
const creditRoleTiers = [['JUDGE'], ['SK_TK'], ['CORNER_JUDGE'], ['CENTER_JUDGE']];
const isLowerCreditRole = (current, next) => {
  const currentRole = normalizeExperienceRole(current);
  const nextRole = normalizeExperienceRole(next);
  const currentTier = creditRoleTiers.findIndex((tier) => tier.includes(currentRole));
  const nextTier = creditRoleTiers.findIndex((tier) => tier.includes(nextRole));
  return currentTier > nextTier && nextTier >= 0;
};
const scopes = ['REGIONAL', 'NATIONAL', 'WORLD', 'IN_HOUSE'];
const invalid = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const key = normalizeCsvHeader;
const run = (db, sql, args = []) => new Promise((resolve, reject) => db.run(sql, args, function (e) { e ? reject(e) : resolve(this); }));
const all = (db, sql, args = []) => new Promise((resolve, reject) => db.all(sql, args, (e, rows) => e ? reject(e) : resolve(rows)));
const close = (db) => new Promise((resolve, reject) => db.close((e) => e ? reject(e) : resolve()));
const manualSourceId = (eventId, role, phase) => `manual:${crypto.createHash('sha256').update(JSON.stringify([eventId, role, phase])).digest('hex')}`;
async function auditInHouseCertification(db, req, actor, judge, previousCertification, certification) {
  if (!inHouseEnvironment(req) || previousCertification === certification) return;
  const changedBy = String(actor?.userId || actor?.username || '').trim();
  if (!changedBy) throw invalid('Certification changes in the In-House Judge DB require an authenticated manager account.', 403);
  await run(db, `INSERT INTO judge_certification_history
    (judge_id,association_id,first_name,last_name,previous_certification,certification,changed_by)
    VALUES (?,?,?,?,?,?,?)`, [
    judge.id, judge.associationId, judge.firstName, judge.lastName,
    previousCertification || 'UNKNOWN', certification, changedBy
  ]);
}
function date(value, label) {
  try { return validDate(value); } catch { throw invalid(`${label} must be a valid YYYY-MM-DD date.`); }
}
function boundedEventName(value) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > 200 ||
      /[<>:"/\\|?*\x00-\x1F]/.test(value) || ['.', '..'].includes(value)) {
    throw invalid('An explicit valid eventName is required.');
  }
  return value;
}
function ageOn(dateOfBirth, asOf) {
  const birth = new Date(`${dateOfBirth}T00:00:00.000Z`), date = new Date(`${asOf}T00:00:00.000Z`);
  let age = date.getUTCFullYear() - birth.getUTCFullYear();
  if (date.getUTCMonth() < birth.getUTCMonth() || date.getUTCMonth() === birth.getUTCMonth() && date.getUTCDate() < birth.getUTCDate()) age--;
  if (age < 0 || age > 120) throw invalid('Date of birth must produce an age from 0 to 120.');
  return age;
}
function addFiveYears(value) {
  const result = new Date(`${value}T00:00:00.000Z`);
  result.setUTCFullYear(result.getUTCFullYear() + 5);
  return result.toISOString().slice(0, 10);
}
function subtractFiveYears(value) {
  const result = new Date(`${value}T00:00:00.000Z`);
  result.setUTCFullYear(result.getUTCFullYear() - 5);
  return result.toISOString().slice(0, 10);
}
function testPassed(records, level, type, after, asOf) {
  return records.some((row) => row.targetLevel === level &&
    (type === 'written' ? Boolean(row.writtenDate) && row.writtenDate >= after && row.writtenDate <= asOf && row.writtenScore >= 80 :
      Boolean(row.practicalDate) && row.practicalDate >= after && row.practicalDate <= asOf && row.practicalPassed === 1));
}
function evaluateEligibility(judge, tests, experience, today = new Date().toISOString().slice(0, 10)) {
  const currentIndex = levels.indexOf(judge.certification);
  const expired = judge.expiration && judge.expiration < today;
  const recertifying = Boolean(expired && currentIndex >= 0);
  const target = recertifying ? judge.certification : levels[currentIndex + 1] || (currentIndex < 0 ? levels[0] : null);
  const rankIndex = JUDGE_RANKS.indexOf(judge.rank);
  if (!target) return { judgeId: judge.id, targetLevel: judge.certification, eligible: false,
    reason: 'No higher certification level is available.', status: 'Highest certification level',
    recertifying: false, reviewRequired: false, writtenPassed: false, practicalRequired: false,
    practicalPassed: false, experienceCount: 0, requiredExperience: 0,
    mayJudge: !(judge.certification === 'CORNER' && judge.rank === 'CDB') };
  const grantedAt = judge.grantedAt || '';
  const logExempt = rankIndex >= JUDGE_RANKS.indexOf('D5');
  const records = experience.filter((item) => item.judgeId === judge.id && item.role !== 'ARBITRATOR' &&
    !item.rejectedAt && (item.logVerified || logExempt) &&
    item.eventDate <= today && item.eventScope !== 'IN_HOUSE' && (!grantedAt || item.eventDate >= grantedAt));
  const minimumRank = target === 'INTERNATIONAL' ? JUDGE_RANKS.indexOf('D2') :
    ['CORNER', 'REGIONAL'].includes(target) ? JUDGE_RANKS.indexOf('D1') : 0;
  const cdbCorner = target === 'CORNER' && judge.rank === 'CDB';
  const minimumAge = target === 'SK_TK' ? (judge.rank === 'CDB' ? 14 : 16) :
    target === 'CORNER' ? 16 : 0;
  const currentAge = judge.dateOfBirth ? ageOn(judge.dateOfBirth, today) : null;
  let requiredExperience = 0, requiredRole = null, reason = '';
  if (target === 'SK_TK' && rankIndex < 0) reason = 'A recognized judge rank is required.';
  else if (!recertifying && ['SK_TK', 'CORNER'].includes(target) && currentAge === null) reason = 'Date of birth must be available to verify the minimum age requirement.';
  else if (!recertifying && target === 'SK_TK' && currentAge < minimumAge) reason = `Scorekeeper certification requires age ${minimumAge} or older for rank ${judge.rank}.`;
  else if (target === 'CORNER' && judge.certification !== 'SK_TK' && !recertifying) reason = 'Certified Scorekeeper level is required before Corner.';
  else if (target === 'CORNER' && !cdbCorner && rankIndex < minimumRank) reason = 'Dan rank is required for Corner certification.';
  else if (!recertifying && target === 'CORNER' && currentAge < minimumAge) reason = 'Corner certification requires age 16 or older.';
  else if (target === 'REGIONAL' && judge.certification !== 'CORNER' && !recertifying) reason = 'Certified Corner level is required before Regional Center.';
  else if (target === 'REGIONAL' && rankIndex < minimumRank) reason = 'Dan rank is required for Regional Center.';
  else if (target === 'INTERNATIONAL' && judge.certification !== 'REGIONAL' && !recertifying) reason = 'Certified Regional Center level is required before International.';
  else if (target === 'INTERNATIONAL' && rankIndex < minimumRank) reason = 'International certification requires E Dan (D2) or higher.';
  else if (target === 'CORNER' && !recertifying) { requiredExperience = 1; }
  else if (target === 'REGIONAL') { requiredExperience = 2; }
  else if (target === 'INTERNATIONAL') { requiredExperience = 1; requiredRole = 'CENTER_JUDGE'; }
  if (target === 'REGIONAL') requiredRole = 'CORNER_JUDGE';
  const qualifying = requiredRole ? records.filter((row) => row.role === requiredRole) : records;
  const experienceCount = new Set(qualifying.map((row) => row.eventId || `legacy:${row.eventName?.trim().toLowerCase()}:${row.eventDate}`)).size;
  if (!reason && target === 'CORNER' && !recertifying && experienceCount < requiredExperience) reason = 'At least 1 verified sanctioned Championship judging-experience log is required.';
  if (!reason && target === 'REGIONAL' && experienceCount < requiredExperience) reason = `At least ${requiredExperience} verified sanctioned Championships as a Corner Judge are required.`;
  if (!reason && target === 'INTERNATIONAL' && experienceCount < requiredExperience) reason = 'At least 1 verified sanctioned Championship experience record as a Regional Center Judge is required.';
  if (!reason && target === 'INTERNATIONAL' && !records.some((row) => row.eventScope === 'WORLD' && ['JUDGE', 'CORNER_JUDGE', 'CENTER_JUDGE'].includes(row.role))) reason = 'Verified experience judging at a World Championship is required.';
  const needsReview = recertifying && ['REGIONAL', 'INTERNATIONAL'].includes(target) && Boolean(reason);
  const testAfter = judge.grantedAt || (judge.expiration ? subtractFiveYears(judge.expiration) : '');
  const judgeTests = tests.filter((row) => row.judgeId === judge.id);
  const writtenPassed = testPassed(judgeTests, target, 'written', testAfter, today);
  const practicalRequired = target !== 'SK_TK';
  const practicalPassed = !practicalRequired || testPassed(judgeTests, target, 'practical', testAfter, today);
  return { judgeId: judge.id, targetLevel: target || 'SK_TK', eligible: !reason, reason,
    status: needsReview ? 'Coordinator review required' : reason ? 'Not eligible' :
      recertifying ? 'Eligible to recertify' : 'Eligible to test',
    recertifying, reviewRequired: needsReview, writtenPassed, practicalRequired, practicalPassed,
    experienceCount, requiredExperience,
    mayJudge: !(judge.certification === 'CORNER' && judge.rank === 'CDB') };
}

function validate(input, today) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Judge details are required.');
  const result = {};
  for (const field of fields) {
    const value = input[field] == null ? '' : input[field];
    if (typeof value !== 'string') throw invalid(`${field} must be text.`);
    const text = value.trim();
    const limit = field === 'notes' ? 2000 : 200;
    if (text.length > limit || (['associationId', 'firstName', 'lastName'].includes(field) && !text)) throw invalid(`${field} is required or exceeds ${limit} characters.`);
    result[field] = text;
  }
  if (result.rank) {
    const rank = normalizeRank(result.rank);
    if (!rank.recognized || !isJudgeRank(rank.code)) throw invalid('Rank must be a recognized judge rank from G5 to D8.');
    result.rank = rank.code;
  }
  const certification = normalizeCertification(result.certification);
  if (!certification.recognized) throw invalid('Certification level is not recognized.');
  result.certification = certification.code;
  if (result.certification === 'SK_TK' && result.rank && !JUDGE_RANKS.includes(result.rank)) throw invalid('Scorekeeper certification requires an eligible judge rank.');
  if (result.certification === 'CORNER' && result.rank && !['CDB', ...JUDGE_RANKS.slice(JUDGE_RANKS.indexOf('D1'))].includes(result.rank)) throw invalid('Corner certification requires Cho Dan Bo or Dan rank.');
  if (result.certification === 'REGIONAL' && result.rank && !JUDGE_RANKS.slice(JUDGE_RANKS.indexOf('D1')).includes(result.rank)) throw invalid('Regional Center certification requires Dan rank.');
  if (result.certification === 'INTERNATIONAL' && result.rank && !JUDGE_RANKS.slice(JUDGE_RANKS.indexOf('D2')).includes(result.rank)) throw invalid('International certification requires E Dan (D2) or higher.');
  if (result.expiration) {
    const usDate = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(result.expiration);
    if (usDate) result.expiration = `${usDate[3]}-${usDate[1].padStart(2, '0')}-${usDate[2].padStart(2, '0')}`;
    try { validDate(result.expiration); }
    catch { throw invalid('Expiration must be a valid YYYY-MM-DD or MM/DD/YYYY date.'); }
  }
  const rawBirthDate = input.dateOfBirth || '';
  const birthUsDate = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(rawBirthDate);
  result.dateOfBirth = rawBirthDate
    ? date(birthUsDate ? `${birthUsDate[3]}-${birthUsDate[1].padStart(2, '0')}-${birthUsDate[2].padStart(2, '0')}` : rawBirthDate, 'Date of birth')
    : '';
  if (result.dateOfBirth) {
    if (result.dateOfBirth > today) throw invalid('Date of birth cannot be in the future.');
    ageOn(result.dateOfBirth, today);
  }
  return result;
}

function validateTest(input, today) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Test details are required.');
  const result = { targetLevel: input.targetLevel };
  if (!testLevels.includes(result.targetLevel)) throw invalid('Select a certification level for this test.');
  result.writtenDate = input.writtenDate ? date(input.writtenDate, 'Written test date') : null;
  if (result.writtenDate && result.writtenDate > today) throw invalid('Written test date cannot be in the future.');
  result.writtenScore = input.writtenScore === '' || input.writtenScore === null || input.writtenScore === undefined
    ? null : Number(input.writtenScore);
  if (result.writtenDate && (!Number.isInteger(result.writtenScore) || result.writtenScore < 0 || result.writtenScore > 100)) throw invalid('Written score must be a whole percentage from 0 to 100.');
  if (!result.writtenDate && result.writtenScore !== null) throw invalid('A written score requires a written test date.');
  result.practicalDate = input.practicalDate ? date(input.practicalDate, 'Practical test date') : null;
  if (result.practicalDate && result.practicalDate > today) throw invalid('Practical test date cannot be in the future.');
  result.practicalPassed = input.practicalPassed === '' || input.practicalPassed === null || input.practicalPassed === undefined
    ? null : input.practicalPassed === true || input.practicalPassed === 1 ? 1 : input.practicalPassed === false || input.practicalPassed === 0 ? 0 : NaN;
  if (result.practicalDate && ![0, 1].includes(result.practicalPassed)) throw invalid('Record the practical test result as pass or fail.');
  if (!result.practicalDate && result.practicalPassed !== null) throw invalid('A practical result requires a practical test date.');
  if (!result.writtenDate && !result.practicalDate) throw invalid('Enter a written or practical test date.');
  return result;
}

function validateExperience(input, today) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Experience details are required.');
  if (typeof input.eventName !== 'string' || !input.eventName.trim() || input.eventName.trim().length > 200) throw invalid('Event name is required and must be at most 200 characters.');
  if (typeof input.location !== 'string' || input.location.trim().length > 200) throw invalid('Location must be at most 200 characters.');
  const role = normalizeExperienceRole(input.role);
  if (!experienceRoles.includes(role)) throw invalid('Select a valid judging experience role.');
  if (!scopes.includes(input.eventScope)) throw invalid('Select a valid event scope.');
  if (typeof input.logVerified !== 'boolean') throw invalid('Confirm whether the experience log was verified.');
  const eventDate = date(input.eventDate, 'Event date');
  if (eventDate > today) throw invalid('Event date cannot be in the future.');
  return { eventName: input.eventName.trim(), eventDate,
    location: input.location.trim(), role, eventScope: input.eventScope, logVerified: Number(input.logVerified) };
}

function validateAliases(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('CSV aliases are required.');
  const aliases = {}, seen = new Map();
  for (const field of csvFields) {
    const values = field === 'dateOfBirth' && input[field] === undefined ? defaults[field] : input[field];
    if (!Array.isArray(values) || !values.length || values.some((v) => typeof v !== 'string' || !v.trim() || v.length > 100)) throw invalid(`Provide at least one valid alias for ${field}.`);
    aliases[field] = values.map((v) => v.trim());
    for (const alias of aliases[field]) {
      const normalized = key(alias);
      if (!normalized || (seen.has(normalized) && seen.get(normalized) !== field)) throw invalid(`Duplicate CSV alias: ${alias}.`);
      seen.set(normalized, field);
    }

  }
  return aliases;
}

function withCommonAliases(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('CSV aliases are required.');
  const supplied = Object.keys(input || {}).length ? validateAliases(input) : {};
  const merged = Object.fromEntries(csvFields.map((field) => {
    const values = [...defaults[field], ...(supplied[field] || [])];
    return [field, [...new Map(values.map((value) => [key(value), value])).values()]];
  }));
  return validateAliases(merged);
}

async function replaceRecords(db, judgeId, body, today, preserveExperience = false) {
  if (Object.hasOwn(body, 'tests')) {
    if (!Array.isArray(body.tests) || body.tests.length > 100) throw invalid('Testing records must be an array of at most 100 records.');
    const tests = body.tests.map((record) => validateTest(record, today));
    await run(db, 'DELETE FROM judge_test_attempts WHERE judge_id = ?', [judgeId]);
    for (const record of tests) {
      await run(db, `INSERT INTO judge_test_attempts
        (judge_id, target_level, written_date, written_score, practical_date, practical_passed)
        VALUES (?, ?, ?, ?, ?, ?)`, [judgeId, record.targetLevel, record.writtenDate, record.writtenScore,
        record.practicalDate, record.practicalPassed]);
    }
  }
  if (Object.hasOwn(body, 'experience') && preserveExperience &&
      (!Array.isArray(body.experience) || body.experience.length)) {
    throw invalid('In-House practice service is not saved as lasting Judge DB experience.', 403);
  }
  if (Object.hasOwn(body, 'experience') && !preserveExperience) {
    if (!Array.isArray(body.experience) || body.experience.length > 200) throw invalid('Experience records must be an array of at most 200 records.');
    for (const record of body.experience.filter((item) => item?.sourceId)) {
      const validated = validateExperience(record, today);
      const [existing] = await all(db, `SELECT event_name AS eventName,event_date AS eventDate,
        location,role,event_scope AS eventScope,log_verified AS logVerified
        FROM judge_experience WHERE judge_id = ? AND source_id = ?`, [judgeId, record.sourceId]);
      if (!existing || Object.keys(validated).some((field) =>
        validated[field] !== (field === 'role' ? normalizeExperienceRole(existing[field]) : existing[field]))) {
        throw invalid('API service records are read-only here. Use the experience verification action.', 409);
      }
    }
    const records = body.experience.filter((record) => !record?.sourceId).map((record) => validateExperience(record, today));
    await run(db, 'DELETE FROM judge_experience WHERE judge_id = ? AND source_id IS NULL', [judgeId]);
    for (const record of records) {
      await run(db, `INSERT INTO judge_experience
        (judge_id, event_name, event_date, location, role, event_scope, log_verified, event_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [judgeId, record.eventName, record.eventDate, record.location,
        record.role, record.eventScope, record.logVerified, `legacy:${record.eventName.toLowerCase()}:${record.eventDate}`]);
    }
  }
}

async function parseCsv(text, aliases) {
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 2 * 1024 * 1024) throw invalid('Choose a nonempty CSV file of at most 2 MB.');
  return new Promise((resolve, reject) => {
    const rows = [];
    const mapHeader = createCsvHeaderMapper(csvFields, aliases);
    const parser = csv({ strict: true, maxRowBytes: 10000, mapHeaders: ({ header }) => mapHeader(header) });
    parser.on('headers', (headers) => {
      const issues = inspectMappedCsvHeaders(headers, ['associationId', 'firstName', 'lastName']);
      if (issues.duplicates.length) return parser.destroy(invalid('CSV contains multiple columns for the same field.'));
      if (issues.missing.length) parser.destroy(invalid('CSV must contain Association ID, first name, and last name columns.'));
    });
    parser.on('data', (row) => rows.push(row));
    parser.on('error', (error) => reject(error.statusCode ? error : invalid(`Invalid CSV: ${error.message}`)));
    parser.on('end', () => rows.length ? resolve(rows) : reject(invalid('CSV contains no judge rows.')));
    Readable.from([text]).pipe(parser);
  });
}

async function importJudgeCsv(db, req, aliases, today, actor, csvText) {
  const rows = await parseCsv(csvText, aliases);
  const seen = new Set();
  let added = 0, updated = 0;
  for (const [index, raw] of rows.entries()) {
    try {
      const associationId = String(raw.associationId || '').trim();
      if (!associationId) throw invalid('Association ID is required.');
      const idKey = associationId.toUpperCase();
      if (seen.has(idKey)) throw invalid('Duplicate Association ID in CSV.');
      seen.add(idKey);
      const [existing] = await all(db, `SELECT id, ${[...fields.map((f) => `${columns[f]} AS ${f}`), `${dateOfBirthColumn} AS dateOfBirth`].join(',')} FROM judges WHERE association_id = ? COLLATE NOCASE`, [associationId]);
      const merged = { ...(existing || {}) };
      for (const field of csvFields) if (raw[field] && raw[field].trim()) merged[field] = raw[field];
      const judge = validate(merged, today);
      const values = [...fields.map((f) => judge[f] || (f === 'rank' || f === 'expiration' ? null : '')), judge.dateOfBirth || null];
      if (existing) {
        await run(db, `UPDATE judges SET ${[...fields.map((f) => `${columns[f]} = ?`), `${dateOfBirthColumn} = ?`].join(',')} WHERE association_id = ? COLLATE NOCASE`, [...values, associationId]);
        await auditInHouseCertification(db, req, actor, {
          id: existing.id, associationId: judge.associationId,
          firstName: judge.firstName, lastName: judge.lastName
        }, existing.certification, judge.certification);
        updated++;
      } else {
        const inserted = await run(db, `INSERT INTO judges (${[...fields.map((f) => columns[f]), dateOfBirthColumn].join(',')}) VALUES (${values.map(() => '?').join(',')})`, values);
        await auditInHouseCertification(db, req, actor, {
          id: inserted.lastID, associationId: judge.associationId,
          firstName: judge.firstName, lastName: judge.lastName
        }, 'UNKNOWN', judge.certification);
        added++;
      }
    } catch (error) {
      if (error.statusCode) throw invalid(`CSV row ${index + 2}: ${error.message}`, error.statusCode);
      throw error;
    }
  }
  return { added, updated };
}

function createJudgeManagementRouter({
  file,
  fileForRequest = () => file,
  currentDate = () => new Date().toISOString().slice(0, 10),
  allowSimulation = false,
  allowSimulationForRequest = () => allowSimulation,
  allowManualJudgeEntry = true,
  allowManualJudgeEntryForRequest = () => allowManualJudgeEntry,
  databaseLabel = allowSimulation ? 'Isolated simulation database' : 'Live Judge Management database',
  databaseLabelForRequest = () => databaseLabel,
  servicePacketStore,
  inHouseFeatureStore,
  inHouseJudgeDatabaseFile = file,
  inHouseDraftStore,
  liveImportDraftStore
}) {
  const router = express.Router();
  const featureStatus = () => inHouseFeatureStore?.get() || {
    enabled: true, approvalRequired: false, revision: 0
  };
  async function handle(req, res, operation, write = false) {
    let db;
    try {
      const today = date(currentDate(), 'Current date');
      const judgeEnvironment = req.get('x-judge-environment') || 'live';
      const currentFeatureStatus = featureStatus();
      if (judgeEnvironment === 'in-house' && !currentFeatureStatus.enabled) {
        throw invalid('In-House functionality is disabled by an Administrator.', 409);
      }
      const requestFile = fileForRequest(req);
      if (typeof requestFile !== 'string' || !path.isAbsolute(requestFile)) {
        throw new Error('An absolute Judge Management database path is required.');
      }
      db = await new Promise((resolve, reject) => {
        const instance = new sqlite3.Database(requestFile, sqlite3.OPEN_READWRITE, (error) => error ? reject(error) : resolve(instance));
      });
      db.configure('busyTimeout', 5000);
      const simulationAllowed = allowSimulationForRequest(req);
      const activeDatabaseLabel = databaseLabelForRequest(req);
      let committed = false;
      try {
        await run(db, 'PRAGMA foreign_keys = ON');
        if (write) await run(db, 'BEGIN IMMEDIATE');
        const [settings] = await all(db, 'SELECT revision, aliases FROM judge_management_settings WHERE id = 1');
        if (!settings) throw new Error('Judge Management settings are missing.');
        if (write && (!Number.isSafeInteger(req.body?.revision) || req.body.revision !== settings.revision)) throw invalid('Judge data changed. Reload before saving.', 409);
        const aliases = withCommonAliases(JSON.parse(settings.aliases));
        const operationResult = await operation(db, aliases, today);
        const afterCommit = typeof operationResult?.afterCommit === 'function' ? operationResult.afterCommit : null;
        const extra = operationResult && typeof operationResult === 'object'
          ? Object.fromEntries(Object.entries(operationResult).filter(([name]) => name !== 'afterCommit'))
          : operationResult;
        if (write) await run(db, 'UPDATE judge_management_settings SET revision = revision + 1 WHERE id = 1');
        const [next] = await all(db, 'SELECT revision, aliases FROM judge_management_settings WHERE id = 1');
        const judges = await all(db, `SELECT id, association_id AS associationId, first_name AS firstName, last_name AS lastName,
          school, rank, certification, certification_expiration AS expiration, certification_granted_at AS grantedAt,
          ${dateOfBirthColumn} AS dateOfBirth, status, notes
          FROM judges ORDER BY last_name COLLATE NOCASE, first_name COLLATE NOCASE, association_id`);
        const tests = await all(db, `SELECT id, judge_id AS judgeId, target_level AS targetLevel, written_date AS writtenDate,
          written_score AS writtenScore, practical_date AS practicalDate, practical_passed AS practicalPassed
          FROM judge_test_attempts ORDER BY written_date DESC, practical_date DESC, id DESC`);
        const experienceRows = await all(db, `SELECT id, judge_id AS judgeId, event_name AS eventName, event_date AS eventDate,
          location, role, event_scope AS eventScope, log_verified AS logVerified,
          event_id AS eventId, phase, source, source_id AS sourceId,
          rejected_at AS rejectedAt, rejection_reason AS rejectionReason
          FROM judge_experience ORDER BY event_date DESC, id DESC`);
        const certificationHistory = await all(db, `SELECT id, judge_id AS judgeId, association_id AS associationId,
          first_name AS firstName, last_name AS lastName,
          previous_certification AS previousCertification, certification, changed_by AS changedBy,
          changed_at AS changedAt FROM judge_certification_history ORDER BY id DESC`);
        const experience = judgeEnvironment === 'in-house' ? [] : experienceRows.map((row) => {
          const role = normalizeExperienceRole(row.role);
          if (!role) throw new Error(`Judge experience record ${row.id} has an unrecognized role.`);
          return { ...row, role };
        });
        const eligibility = judges.map((judge) => evaluateEligibility(judge, tests, experience, today));
        const publicJudges = judges.map(({ dateOfBirth, ...judge }) => judge);
        const inHouseApproval = judgeEnvironment === 'in-house'
          ? await inHouseJudgeDbApproval(requestFile, next.revision, featureStatus()) : null;
        if (write) {
          await run(db, 'COMMIT');
          committed = true;
        }
        if (afterCommit) await afterCommit();
        const payload = { asOf: today, revision: next.revision, simulationMode: simulationAllowed,
          judgeEnvironment,
          manualJudgeEntryAllowed: allowManualJudgeEntryForRequest(req), databaseLabel: activeDatabaseLabel,
          aliases: Object.keys(JSON.parse(next.aliases)).length ? JSON.parse(next.aliases) : defaults,
          judges: publicJudges, tests, experience, eligibility, certificationHistory,
          certificationLevels: certificationLevels(), ranks: judgeRankOptions(),
          ...(inHouseApproval ? { inHouseApproval } : {}), ...extra };
        if (req.path === '/judge-management/profile') {
          const judge = publicJudges.find((row) => row.associationId.toUpperCase() === String(req.query.associationId || '').trim().toUpperCase());
          if (!judge) throw invalid('Judge not found by Association ID.', 404);
          return res.json({ asOf: today, revision: next.revision, judge,
            tests: tests.filter((row) => row.judgeId === judge.id),
            experience: experience.filter((row) => row.judgeId === judge.id),
            certificationHistory: certificationHistory.filter((row) => row.judgeId === judge.id),
            eligibility: eligibility.find((row) => row.judgeId === judge.id) });
        }
        res.json(payload);
      } catch (error) {
        if (write && !committed) {
          try { await run(db, 'ROLLBACK'); } catch (rollbackError) { console.error('Judge Management rollback failed:', rollbackError); }
        }
        throw error;
      }
    } catch (error) {
      if (!error.statusCode) console.error('Judge Management request failed:', error);
      res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : 'Unable to access Judge Management data. Check the server log.' });
    } finally { if (db) await close(db); }
  }
  const endpoint = (operation, write = false) => (req, res) => handle(req, res,
    (db, aliases, today) => operation(req, db, aliases, today, res.locals.accountSession?.account), write);
  router.get('/judge-management/status', async (req, res) => {
    try {
      if (req.get('x-judge-environment') === 'in-house' && !featureStatus().enabled) {
        throw invalid('In-House functionality is disabled by an Administrator.', 409);
      }
      const requestFile = fileForRequest(req);
      if (typeof requestFile !== 'string' || !path.isAbsolute(requestFile)) {
        throw new Error('An absolute Judge Management database path is required.');
      }
      return res.json(await getJudgeDatabasePresence(requestFile));
    } catch (error) {
      console.error('Unable to verify Judge Management database status:', error);
      return res.status(error.statusCode || 500).json({
        error: error.statusCode ? error.message : 'Unable to verify Judge Management database status. Check the server log.'
      });
    }
  });
  router.post('/judge-management/approval', async (req, res) => {
    try {
      if (req.get('x-judge-environment') !== 'in-house') {
        return res.status(400).json({ error: 'Select the In-House Judge DB before approving its roster.' });
      }
      const currentFeatureStatus = featureStatus();
      if (!currentFeatureStatus.enabled) {
        return res.status(409).json({ error: 'Enable In-House functionality before approving its roster.' });
      }
      const account = res.locals.accountSession?.account;
      const roles = account?.roles || [];
      if (!roles.some((role) => ['administrator', 'judging-coordinator'].includes(role))) {
        return res.status(403).json({ error: 'Only Administrators and Judging Coordinators may approve the In-House Judge DB roster.' });
      }
      const requestFile = fileForRequest(req);
      if (typeof requestFile !== 'string' || !path.isAbsolute(requestFile)) {
        throw new Error('An absolute Judge Management database path is required.');
      }
      const approvedBy = String(account.userId || account.username || '').trim();
      if (!approvedBy) {
        return res.status(403).json({ error: 'The authenticated account has no auditable user ID.' });
      }
      const approval = await approveInHouseJudgeDb(requestFile, approvedBy, req.body?.revision);
      if (inHouseFeatureStore) inHouseFeatureStore.markApproved(currentFeatureStatus.revision, approvedBy);
      return res.json({ approved: true, ...approval });
    } catch (error) {
      if (!error.statusCode) console.error('Unable to approve the In-House Judge DB roster:', error);
      return res.status(error.statusCode || 500).json({
        error: error.statusCode ? error.message : 'Unable to approve the In-House Judge DB roster. Check the server log.'
      });
    }
  });
  router.get('/in-house-judge-feature', (_req, res) => {
    try {
      if (!inHouseFeatureStore) throw new Error('In-House feature settings are not configured.');
      return res.json(featureStatus());
    } catch (error) {
      console.error('Unable to read In-House feature settings:', error);
      return res.status(error.statusCode || 500).json({
        error: error.statusCode ? error.message : 'Unable to read In-House feature settings.'
      });
    }
  });
  router.put('/in-house-judge-feature', (req, res) => {
    try {
      if (!inHouseFeatureStore) throw new Error('In-House feature settings are not configured.');
      const account = res.locals.accountSession?.account;
      if (!account?.roles?.includes('administrator')) {
        return res.status(403).json({ error: 'Only Administrators may enable or disable In-House functionality.' });
      }
      const changedBy = String(account.userId || account.username || '').trim();
      return res.json(inHouseFeatureStore.setEnabled(req.body?.enabled, req.body?.revision, changedBy));
    } catch (error) {
      if (!error.statusCode) console.error('Unable to update In-House feature settings:', error);
      return res.status(error.statusCode || 500).json({
        error: error.statusCode ? error.message : 'Unable to update In-House feature settings.'
      });
    }
  });
  function requireDraftActor(res, managerOnly = false) {
    if (!inHouseDraftStore || !inHouseJudgeDatabaseFile) {
      throw new Error('In-House Judge DB draft storage is not configured.');
    }
    if (!featureStatus().enabled) {
      throw invalid('In-House functionality is disabled by an Administrator.', 409);
    }
    const account = res.locals.accountSession?.account;
    const roles = account?.roles || [];
    const manager = roles.some((role) => ['administrator', 'judging-coordinator'].includes(role));
    if (managerOnly ? !manager : !manager && !roles.includes('event-coordinator')) {
      throw invalid(managerOnly
        ? 'Only Administrators and Judging Coordinators may publish the In-House draft.'
        : 'Only Event Coordinators, Administrators, and Judging Coordinators may manage the In-House draft.', 403);
    }
    const actor = String(account.userId || account.username || '').trim();
    if (!actor) throw invalid('The authenticated account has no auditable user ID.', 403);
    return actor;
  }
  function sendDraftError(res, error, action) {
    if (!error.statusCode) console.error(`${action}:`, error);
    return res.status(error.statusCode || 500).json({
      error: error.statusCode ? error.message : `${action} Check the server log.`
    });
  }
  function requireLiveImportActor(res, managerOnly = false) {
    if (!liveImportDraftStore) throw new Error('Official Judge DB import draft storage is not configured.');
    const account = res.locals.accountSession?.account;
    const roles = account?.roles || [];
    const manager = roles.some((role) => ['administrator', 'judging-coordinator'].includes(role));
    if (managerOnly ? !manager : !manager && !roles.includes('event-coordinator')) {
      throw invalid(managerOnly
        ? 'Only Administrators and Judging Coordinators may publish the official Judge DB import.'
        : 'Only Event Coordinators, Administrators, and Judging Coordinators may manage the official Judge DB import draft.', 403);
    }
    const actor = String(account.userId || account.username || '').trim();
    if (!actor) throw invalid('The authenticated account has no auditable user ID.', 403);
    return actor;
  }
  async function liveImportContext() {
    if (typeof file !== 'string' || !path.isAbsolute(file)) {
      throw new Error('An absolute Live Judge DB path is required.');
    }
    const db = await new Promise((resolve, reject) => {
      const instance = new sqlite3.Database(file, sqlite3.OPEN_READONLY,
        (error) => error ? reject(error) : resolve(instance));
    });
    try {
      await run(db, 'BEGIN');
      const [settings] = await all(db, 'SELECT revision, aliases FROM judge_management_settings WHERE id = 1');
      if (!Number.isSafeInteger(settings?.revision)) throw new Error('Live Judge DB revision is invalid.');
      const judges = await all(db, `SELECT id, ${[...fields.map((field) => `${columns[field]} AS ${field}`),
        `${dateOfBirthColumn} AS dateOfBirth`].join(',')} FROM judges`);
      await run(db, 'COMMIT');
      return { revision: settings.revision, aliases: withCommonAliases(JSON.parse(settings.aliases)), judges };
    } catch (error) {
      try { await run(db, 'ROLLBACK'); } catch (rollbackError) { console.error('Official import preview rollback failed:', rollbackError); }
      throw error;
    } finally {
      await close(db);
    }
  }
  async function previewOfficialImport(csvText, context) {
    const rows = await parseCsv(csvText, context.aliases);
    const seen = new Set();
    const preview = [];
    const today = date(currentDate(), 'Current date');
    for (const [index, raw] of rows.entries()) {
      try {
        const associationId = String(raw.associationId || '').trim();
        if (!associationId) throw invalid('Association ID is required.');
        const idKey = associationId.toUpperCase();
        if (seen.has(idKey)) throw invalid('Duplicate Association ID in CSV.');
        seen.add(idKey);
        const existing = context.judges.find((judge) => judge.associationId.toUpperCase() === idKey);
        const merged = { ...(existing || {}) };
        for (const field of csvFields) if (raw[field] && raw[field].trim()) merged[field] = raw[field];
        const { dateOfBirth, ...judge } = validate(merged, today);
        preview.push({ ...judge, exists: Boolean(existing) });
      } catch (error) {
        if (error.statusCode) throw invalid(`CSV row ${index + 2}: ${error.message}`, error.statusCode);
        throw error;
      }
    }
    return preview;
  }
  router.get('/in-house-judge-draft', (_req, res) => {
    try {
      requireDraftActor(res);
      return res.json({ draft: inHouseDraftStore.get() });
    } catch (error) {
      return sendDraftError(res, error, 'Unable to read the In-House Judge DB draft.');
    }
  });
  router.delete('/in-house-judge-draft', (req, res) => {
    try {
      requireDraftActor(res);
      if (!Number.isSafeInteger(req.body?.revision)) {
        throw invalid('Provide the current draft revision before discarding it.');
      }
      inHouseDraftStore.clear(req.body.revision);
      return res.json({ discarded: true });
    } catch (error) {
      return sendDraftError(res, error, 'Unable to discard the In-House Judge DB draft.');
    }
  });
  router.post('/in-house-judge-draft/start', async (_req, res) => {
    let db;
    try {
      const actor = requireDraftActor(res);
      db = await new Promise((resolve, reject) => {
        const instance = new sqlite3.Database(inHouseJudgeDatabaseFile, sqlite3.OPEN_READONLY,
          (error) => error ? reject(error) : resolve(instance));
      });
      await run(db, 'BEGIN');
      const [settings] = await all(db, 'SELECT revision FROM judge_management_settings WHERE id = 1');
      if (!Number.isSafeInteger(settings?.revision)) throw new Error('In-House Judge DB revision is invalid.');
      const judges = await all(db, `SELECT association_id AS associationId, first_name AS firstName,
        last_name AS lastName, school, rank, status, notes FROM judges
        ORDER BY last_name COLLATE NOCASE, first_name COLLATE NOCASE, association_id`);
      await run(db, 'COMMIT');
      await close(db);
      db = null;
      const now = new Date().toISOString();
      const draft = inHouseDraftStore.create({
        version: 1,
        revision: 1,
        baselineRevision: settings.revision,
        createdBy: actor,
        createdAt: now,
        updatedBy: actor,
        updatedAt: now,
        judges: judges.map((judge) => ({
          draftId: crypto.randomUUID(),
          originalAssociationId: judge.associationId,
          ...Object.fromEntries(EDITABLE_FIELDS.map((field) => [field, judge[field] || '']))
        }))
      });
      return res.status(201).json({ draft });
    } catch (error) {
      if (db) {
        try { await run(db, 'ROLLBACK'); } catch (rollbackError) { console.error('In-House draft snapshot rollback failed:', rollbackError); }
      }
      return sendDraftError(res, error, 'Unable to start an In-House Judge DB draft.');
    } finally {
      if (db) await close(db);
    }
  });
  router.post('/in-house-judge-draft/import', async (req, res) => {
    let db;
    try {
      const actor = requireDraftActor(res);
      const current = inHouseDraftStore.get();
      if (!current) throw invalid('Start an In-House Judge DB draft before importing CSV.', 409);
      if (!Number.isSafeInteger(req.body?.revision) || req.body.revision !== current.revision) {
        throw invalid('In-House Judge DB draft changed. Reload before importing.', 409);
      }
      db = await new Promise((resolve, reject) => {
        const instance = new sqlite3.Database(inHouseJudgeDatabaseFile, sqlite3.OPEN_READONLY,
          (error) => error ? reject(error) : resolve(instance));
      });
      const [settings] = await all(db, 'SELECT aliases FROM judge_management_settings WHERE id = 1');
      if (!settings) throw new Error('In-House Judge DB settings are missing.');
      const rows = await parseCsv(req.body?.csv, withCommonAliases(JSON.parse(settings.aliases)));
      const today = date(currentDate(), 'Current date');
      const seen = new Set();
      const judges = [...current.judges];
      let added = 0, updated = 0;
      for (const [index, raw] of rows.entries()) {
        try {
          const associationId = String(raw.associationId || '').trim();
          if (!associationId) throw invalid('Association ID is required.');
          const idKey = associationId.toUpperCase();
          if (seen.has(idKey)) throw invalid('Duplicate Association ID in CSV.');
          seen.add(idKey);
          const existingIndex = judges.findIndex((judge) =>
            judge.associationId.toUpperCase() === idKey);
          const existing = existingIndex >= 0 ? judges[existingIndex] : null;
          const merged = Object.fromEntries(EDITABLE_FIELDS.map((field) => [
            field, existing?.[field] || ''
          ]));
          for (const field of EDITABLE_FIELDS) {
            if (raw[field] && raw[field].trim()) merged[field] = raw[field].trim();
          }
          const judge = validate({ ...merged, certification: 'UNKNOWN', expiration: '', dateOfBirth: '' }, today);
          const draftJudge = {
            draftId: existing?.draftId || crypto.randomUUID(),
            originalAssociationId: existing?.originalAssociationId ?? null,
            ...Object.fromEntries(EDITABLE_FIELDS.map((field) => [field, judge[field] || '']))
          };
          if (existingIndex >= 0) {
            judges[existingIndex] = draftJudge;
            updated++;
          } else {
            judges.push(draftJudge);
            added++;
          }
        } catch (error) {
          if (error.statusCode) throw invalid(`CSV row ${index + 2}: ${error.message}`, error.statusCode);
          throw error;
        }
      }
      const now = new Date().toISOString();
      const draft = inHouseDraftStore.save({
        ...current, revision: current.revision + 1, updatedBy: actor, updatedAt: now, judges
      }, current.revision);
      return res.json({ draft, added, updated, certificationValuesIgnored: true });
    } catch (error) {
      return sendDraftError(res, error, 'Unable to import the In-House Judge DB draft.');
    } finally {
      if (db) await close(db);
    }
  });
  router.post('/in-house-judge-draft/judges', (req, res) => {
    try {
      const actor = requireDraftActor(res);
      const current = inHouseDraftStore.get();
      if (!current) throw invalid('Start an In-House Judge DB draft before adding judges.', 409);
      const judge = validate({
        ...req.body?.judge, certification: 'UNKNOWN', expiration: '', dateOfBirth: ''
      }, date(currentDate(), 'Current date'));
      if (current.judges.some((item) => item.associationId.toUpperCase() === judge.associationId.toUpperCase())) {
        throw invalid('Association ID already exists in this draft.', 409);
      }
      const now = new Date().toISOString();
      const draft = inHouseDraftStore.save({
        ...current, revision: current.revision + 1, updatedBy: actor, updatedAt: now,
        judges: [...current.judges, {
          draftId: crypto.randomUUID(), originalAssociationId: null,
          ...Object.fromEntries(EDITABLE_FIELDS.map((field) => [field, judge[field] || '']))
        }]
      }, req.body?.revision);
      return res.status(201).json({ draft });
    } catch (error) {
      return sendDraftError(res, error, 'Unable to add a judge to the In-House draft.');
    }
  });
  router.put('/in-house-judge-draft/judges/:draftId', (req, res) => {
    try {
      const actor = requireDraftActor(res);
      const current = inHouseDraftStore.get();
      if (!current) throw invalid('Start an In-House Judge DB draft before editing judges.', 409);
      const index = current.judges.findIndex((judge) => judge.draftId === req.params.draftId);
      if (index < 0) throw invalid('Draft judge not found.', 404);
      const judge = validate({
        ...req.body?.judge, certification: 'UNKNOWN', expiration: '', dateOfBirth: ''
      }, date(currentDate(), 'Current date'));
      if (current.judges.some((item, itemIndex) => itemIndex !== index &&
          item.associationId.toUpperCase() === judge.associationId.toUpperCase())) {
        throw invalid('Association ID already exists in this draft.', 409);
      }
      const judges = [...current.judges];
      judges[index] = {
        draftId: judges[index].draftId,
        originalAssociationId: judges[index].originalAssociationId,
        ...Object.fromEntries(EDITABLE_FIELDS.map((field) => [field, judge[field] || '']))
      };
      const now = new Date().toISOString();
      const draft = inHouseDraftStore.save({
        ...current, revision: current.revision + 1, updatedBy: actor, updatedAt: now, judges
      }, req.body?.revision);
      return res.json({ draft });
    } catch (error) {
      return sendDraftError(res, error, 'Unable to update a judge in the In-House draft.');
    }
  });
  router.post('/in-house-judge-draft/publish', async (req, res) => {
    let db;
    let transaction = false;
    let publishRevision = null;
    try {
      const actor = requireDraftActor(res, true);
      const draft = inHouseDraftStore.beginPublish(req.body?.revision);
      publishRevision = draft.revision;
      if (!draft) throw invalid('There is no In-House Judge DB draft to publish.', 409);
      db = await new Promise((resolve, reject) => {
        const instance = new sqlite3.Database(inHouseJudgeDatabaseFile, sqlite3.OPEN_READWRITE,
          (error) => error ? reject(error) : resolve(instance));
      });
      db.configure('busyTimeout', 5000);
      await run(db, 'PRAGMA foreign_keys = ON');
      await run(db, 'BEGIN IMMEDIATE');
      transaction = true;
      const [settings] = await all(db, 'SELECT revision FROM judge_management_settings WHERE id = 1');
      if (settings?.revision !== draft.baselineRevision) {
        throw invalid('The shared In-House Judge DB changed after this draft started. Refresh and create a new draft.', 409);
      }
      const existingJudges = await all(db, `SELECT id, association_id AS associationId,
        certification FROM judges`);
      const byAssociationId = new Map(existingJudges.map((judge) =>
        [judge.associationId.toUpperCase(), judge]));
      let added = 0, updated = 0;
      for (const judge of draft.judges) {
        const existing = judge.originalAssociationId
          ? byAssociationId.get(judge.originalAssociationId.toUpperCase()) : null;
        const collision = byAssociationId.get(judge.associationId.toUpperCase());
        if (existing && collision && collision.id !== existing.id) {
          throw invalid(`Association ID ${judge.associationId} already belongs to another judge.`, 409);
        }
        if (judge.originalAssociationId && !existing) {
          throw invalid(`Original judge ${judge.originalAssociationId} no longer exists in the shared DB.`, 409);
        }
        if (existing) {
          const values = [judge.associationId, judge.firstName, judge.lastName, judge.school,
            judge.rank || null, judge.status, judge.notes, existing.id];
          const result = await run(db, `UPDATE judges SET association_id = ?, first_name = ?,
            last_name = ?, school = ?, rank = ?, status = ?, notes = ? WHERE id = ? AND
            (association_id != ? OR first_name != ? OR last_name != ? OR school != ? OR
             rank IS NOT ? OR status != ? OR notes != ?)`, [
            ...values, judge.associationId, judge.firstName, judge.lastName, judge.school,
            judge.rank || null, judge.status, judge.notes
          ]);
          if (result.changes) updated++;
        } else {
          if (collision) throw invalid(`Association ID ${judge.associationId} already exists in the shared DB.`, 409);
          await run(db, `INSERT INTO judges
            (association_id, first_name, last_name, school, rank, certification, status, notes)
            VALUES (?, ?, ?, ?, ?, 'UNKNOWN', ?, ?)`, [
            judge.associationId, judge.firstName, judge.lastName, judge.school,
            judge.rank || null, judge.status, judge.notes
          ]);
          added++;
        }
      }
      if (added || updated) await run(db, 'UPDATE judge_management_settings SET revision = revision + 1 WHERE id = 1');
      const [nextSettings] = await all(db, 'SELECT revision FROM judge_management_settings WHERE id = 1');
      await run(db, 'COMMIT');
      transaction = false;
      await close(db);
      db = null;
      inHouseDraftStore.clear(draft.revision);
      publishRevision = null;
      return res.json({ published: true, added, updated, revision: nextSettings.revision,
        approvalRequired: Boolean(added || updated), publishedBy: actor });
    } catch (error) {
      if (publishRevision !== null) inHouseDraftStore.releasePublish(publishRevision);
      if (transaction && db) {
        try { await run(db, 'ROLLBACK'); } catch (rollbackError) { console.error('In-House draft publish rollback failed:', rollbackError); }
      }
      return sendDraftError(res, error, 'Unable to publish the In-House Judge DB draft.');
    } finally {
      if (db) await close(db);
    }
  });
  router.get('/live-judge-import-draft', async (_req, res) => {
    try {
      requireLiveImportActor(res);
      const draft = liveImportDraftStore.get();
      if (!draft) return res.json({ draft: null });
      const context = await liveImportContext();
      const preview = await previewOfficialImport(draft.csv, context);
      return res.json({
        draft: {
          revision: draft.revision,
          baselineRevision: draft.baselineRevision,
          createdBy: draft.createdBy,
          createdAt: draft.createdAt,
          updatedBy: draft.updatedBy,
          updatedAt: draft.updatedAt,
          stale: context.revision !== draft.baselineRevision
        },
        preview
      });
    } catch (error) {
      return sendDraftError(res, error, 'Unable to read the official Judge DB import draft.');
    }
  });
  router.post('/live-judge-import-draft', async (req, res) => {
    try {
      const actor = requireLiveImportActor(res);
      const context = await liveImportContext();
      const preview = await previewOfficialImport(req.body?.csv, context);
      const expectedRevision = req.body?.revision ?? 0;
      const current = liveImportDraftStore.get();
      const draft = liveImportDraftStore.replace(req.body.csv, context.revision, actor, expectedRevision);
      return res.status(current ? 200 : 201).json({
        draft: {
          revision: draft.revision,
          baselineRevision: draft.baselineRevision,
          createdBy: draft.createdBy,
          createdAt: draft.createdAt,
          updatedBy: draft.updatedBy,
          updatedAt: draft.updatedAt,
          stale: false
        },
        preview
      });
    } catch (error) {
      return sendDraftError(res, error, 'Unable to save the official Judge DB import draft.');
    }
  });
  router.post('/live-judge-import-draft/publish', async (req, res) => {
    let db;
    let transaction = false;
    let publishRevision = null;
    try {
      const actor = requireLiveImportActor(res, true);
      const draft = liveImportDraftStore.beginPublish(req.body?.revision);
      publishRevision = draft.revision;
      db = await new Promise((resolve, reject) => {
        const instance = new sqlite3.Database(file, sqlite3.OPEN_READWRITE,
          (error) => error ? reject(error) : resolve(instance));
      });
      db.configure('busyTimeout', 5000);
      await run(db, 'PRAGMA foreign_keys = ON');
      await run(db, 'BEGIN IMMEDIATE');
      transaction = true;
      const [settings] = await all(db, 'SELECT revision, aliases FROM judge_management_settings WHERE id = 1');
      if (settings?.revision !== draft.baselineRevision) {
        throw invalid('The Live Judge DB changed after this import draft started. Refresh and upload the trusted CSV again.', 409);
      }
      const imported = await importJudgeCsv(db, req,
        withCommonAliases(JSON.parse(settings.aliases)), date(currentDate(), 'Current date'), actor, draft.csv);
      if (imported.added || imported.updated) {
        await run(db, 'UPDATE judge_management_settings SET revision = revision + 1 WHERE id = 1');
      }
      const [nextSettings] = await all(db, 'SELECT revision FROM judge_management_settings WHERE id = 1');
      await run(db, 'COMMIT');
      transaction = false;
      await close(db);
      db = null;
      liveImportDraftStore.clear(draft.revision);
      publishRevision = null;
      return res.json({ published: true, ...imported, revision: nextSettings.revision, publishedBy: actor });
    } catch (error) {
      if (publishRevision !== null) liveImportDraftStore.releasePublish(publishRevision);
      if (transaction && db) {
        try { await run(db, 'ROLLBACK'); } catch (rollbackError) { console.error('Official Judge DB import rollback failed:', rollbackError); }
      }
      return sendDraftError(res, error, 'Unable to publish the official Judge DB import.');
    } finally {
      if (db) await close(db);
    }
  });
  router.get('/judge-management', endpoint(() => ({})));
  router.get('/judge-management/profile', endpoint(() => ({})));
  router.get('/judge-management/service-packets', (_req, res) => {
    try {
      if (!servicePacketStore) throw new Error('Judge service packet storage is not configured.');
      res.json({ packets: servicePacketStore.list() });
    } catch (error) {
      console.error('Unable to list judge service packets:', error);
      res.status(500).json({ error: 'Unable to list judge service packets. Check the server log.' });
    }
  });
  router.put('/judge-management/service-packets/:submissionId/replacement-reviews', endpoint(async (req) => {
    rejectInHousePracticeExperience(req);
    if (!servicePacketStore) throw new Error('Judge service packet storage is not configured.');
    const eventName = boundedEventName(req.body.eventName);
    const submissionId = String(req.params.submissionId || '');
    const stored = servicePacketStore.get(eventName, submissionId);
    if (!stored) throw invalid('Judge service packet not found for this event.', 404);
    const reviews = await servicePacketStore.saveReplacementReviews(
      eventName,
      submissionId,
      req.body.reviews
    );
    return { replacementReviews: reviews };
  }, true));
  async function member(db, associationId) {
    if (typeof associationId !== 'string' || !associationId.trim()) throw invalid('Association ID is required.');
    const [judge] = await all(db, `SELECT id,association_id AS associationId FROM judges
      WHERE association_id = ? COLLATE NOCASE`, [associationId.trim()]);
    if (!judge) throw invalid('Judge not found by Association ID.', 404);
    return judge;
  }
  router.post('/judge-management/service-packets/:submissionId/import', endpoint(async (req, db) => {
    rejectInHousePracticeExperience(req);
    if (!servicePacketStore) throw new Error('Judge service packet storage is not configured.');
    if (req.body?.confirmImport !== true) throw invalid('Confirm intake of the tablet service packet.');
    const eventName = boundedEventName(req.body.eventName);
    const submissionId = String(req.params.submissionId || '');
    const stored = servicePacketStore.get(eventName, submissionId);
    if (!stored) throw invalid('Judge service packet not found for this event.', 404);
    if (stored.importedAt) return { added: 0, duplicates: 0, importedAt: stored.importedAt, alreadyImported: true };
    const { event, packet } = stored;
    const eventDate = date(event.date, 'Service event date');
    const eventScope = String(event.scope || '');
    if (!scopes.includes(eventScope) || event.id !== eventIdFor(event.name, eventDate)) {
      throw invalid('Stored tablet service packet has invalid event metadata.', 409);
    }
    const requiredReviews = flaggedReplacements(packet);
    const replacementReviews = stored.replacementReviews || [];
    if (replacementReviews.length !== requiredReviews.length ||
        replacementReviews.some((review) =>
          !['APPROVED', 'REJECTED'].includes(review.decision) ||
          review.reviewedWithAffectedParties !== true || !review.reviewedAt)) {
      throw invalid('Review every flagged replacement with the affected parties before importing this service packet.', 409);
    }
    const participants = actualServiceRoles(packet, replacementReviews);
    const [existingEvent] = await all(db, `SELECT event_name,event_date,event_scope,event_id FROM judge_experience
      WHERE event_id = ? OR (event_name = ? COLLATE NOCASE AND event_date = ?) LIMIT 1`,
    [event.id, event.name, eventDate]);
    if (existingEvent && (existingEvent.event_name !== event.name || existingEvent.event_date !== eventDate ||
        existingEvent.event_scope !== eventScope || existingEvent.event_id !== event.id)) {
      throw invalid('This event already has experience records with conflicting metadata.', 409);
    }
    let added = 0, duplicates = 0;
    for (const participant of participants) {
      const { id: judgeId } = await member(db, participant.associationId);
      const sourceId = `tournament:${crypto.createHash('sha256')
        .update(JSON.stringify([event.id, packet.phase, participant.associationId.toUpperCase(), participant.role]))
        .digest('hex')}`;
      const candidates = await all(db, `SELECT event_name,event_date,location,role,event_scope,event_id,phase,source,source_id
        FROM judge_experience WHERE judge_id = ? AND (source_id = ? OR (event_id = ? AND phase = ?))`,
      [judgeId, sourceId, event.id, packet.phase]);
      const roleMatches = candidates.filter((row) => normalizeExperienceRole(row.role) === participant.role);
      if (roleMatches.length > 1) {
        throw invalid(`Multiple legacy SK/TK records need reconciliation for ${participant.associationId}.`, 409);
      }
      const existing = candidates.find((row) => row.source_id === sourceId) || roleMatches[0];
      if (existing) {
        if (existing.event_name !== event.name || existing.event_date !== eventDate ||
            existing.location !== event.location || normalizeExperienceRole(existing.role) !== participant.role ||
            existing.event_scope !== eventScope || existing.event_id !== event.id ||
            existing.phase !== packet.phase || existing.source !== 'TOURNAMENT') {
          throw invalid(`Experience already exists with conflicting details for ${participant.associationId}.`, 409);
        }
        duplicates++;
        continue;
      }
      await run(db, `INSERT INTO judge_experience
        (judge_id,event_name,event_date,location,role,event_scope,log_verified,event_id,phase,source,source_id)
        VALUES (?,?,?,?,?,?,0,?,?,?,?)`,
      [judgeId, event.name, eventDate, event.location, participant.role, eventScope,
        event.id, packet.phase, 'TOURNAMENT', sourceId]);
      added++;
    }
    return {
      added,
      duplicates,
      approvedReplacements: replacementReviews.filter((review) => review.decision === 'APPROVED').length,
      rejectedReplacements: replacementReviews.filter((review) => review.decision === 'REJECTED').length,
      afterCommit: () => servicePacketStore.markImported(eventName, submissionId)
    };
  }, true));
  router.post('/judge-management/experience', endpoint(async (req, db, _aliases, today) => {
    rejectInHousePracticeExperience(req);
    const judge = await member(db, req.body.associationId);
    if (!Array.isArray(req.body.records) || !req.body.records.length || req.body.records.length > 200) throw invalid('Provide 1 to 200 experience records.');
    let added = 0, duplicates = 0;
    for (const supplied of req.body.records) {
      const input = { ...supplied };
      if (input.source === 'MANUAL') {
        if (req.body.confirmedCompleted !== true) throw invalid('Confirm actual completed service; assignments or check-in alone do not qualify.');
        if (typeof input.eventId !== 'string' || !input.eventId.trim() || input.eventId.length > 200) throw invalid('eventId is required and must be at most 200 characters.');
        if (!['P1', 'P2'].includes(input.phase)) throw invalid('Select P1 or P2 for completed service.');
        input.role = normalizeExperienceRole(input.role);
        if (!input.role) throw invalid('Select a valid judging experience role.');
        input.sourceId = manualSourceId(input.eventId.trim(), input.role, input.phase);
      }
      const record = validateExperience({ ...input, logVerified: false }, today);
      if (input.source === 'SIMULATION') {
        input.phase = '';
        input.sourceId = `${judge.associationId}:${input.eventId}:${record.role}`;
      }
      for (const field of ['eventId', 'sourceId']) {
        if (typeof input[field] !== 'string' || !input[field].trim() || input[field].length > 200) throw invalid(`${field} is required and must be at most 200 characters.`);
      }
      if (!['MANUAL', 'SIMULATION', 'TOURNAMENT'].includes(input.source) || input.source === 'SIMULATION' && !allowSimulationForRequest(req)) throw invalid('Experience source is not permitted.');
      if (input.logVerified !== undefined && input.logVerified !== false) throw invalid('Submitted experience must await coordinator verification.');
      if (!['', 'P1', 'P2'].includes(input.phase ?? '')) throw invalid('Phase must be blank, P1 or P2.');
      const values = [record.eventName, record.eventDate, record.location, record.role, record.eventScope,
        input.eventId.trim(), input.phase || '', input.source, input.sourceId.trim()];
      const candidates = await all(db, `SELECT event_name,event_date,location,role,event_scope,event_id,phase,source,source_id
        FROM judge_experience WHERE judge_id = ? AND
          (source_id = ? OR (event_id = ? AND (source = 'SIMULATION' OR phase = ?)))`,
      [judge.id, values[8], values[5], values[6]]);
      const roleMatches = candidates.filter((row) => normalizeExperienceRole(row.role) === record.role);
      if (roleMatches.length > 1) throw invalid('Multiple legacy role records need reconciliation before this experience can be added.', 409);
      const existing = (input.source === 'SIMULATION'
        ? candidates.find((row) => row.source === 'SIMULATION')
        : null) || candidates.find((row) => row.source_id === values[8]) || roleMatches[0];
      if (existing) {
        const existingValues = [existing.event_name, existing.event_date, existing.location,
          normalizeExperienceRole(existing.role), existing.event_scope, existing.event_id,
          existing.phase, existing.source];
        if (JSON.stringify(existingValues) !== JSON.stringify(values.slice(0, 8))) {
          throw invalid('Experience identity already exists with different details.', 409);
        }
        duplicates++; continue;
      }
      const [event] = await all(db, `SELECT event_name,event_date,event_scope,event_id FROM judge_experience
        WHERE event_id = ? OR (event_name = ? COLLATE NOCASE AND event_date = ?) LIMIT 1`, [values[5], record.eventName, record.eventDate]);
      if (event && event.event_id !== values[5]) throw invalid('This event already uses a different eventId.', 409);
      if (event && (event.event_name !== record.eventName || event.event_date !== record.eventDate || event.event_scope !== record.eventScope)) throw invalid('Event identity has conflicting name, date or scope.', 409);
      await run(db, `INSERT INTO judge_experience
        (judge_id,event_name,event_date,location,role,event_scope,event_id,phase,source,source_id)
        VALUES (?,?,?,?,?,?,?,?,?,?)`, [judge.id, ...values]);
      added++;
    }
    return { added, duplicates };
  }, true));
  router.post('/judge-management/experience/:id/reject', endpoint(async (req, db) => {
    rejectInHousePracticeExperience(req);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (!reason || reason.length > 500) throw invalid('Provide a rejection reason of at most 500 characters.');
    const [existing] = await all(db, 'SELECT log_verified AS logVerified, rejected_at AS rejectedAt FROM judge_experience WHERE id=?', [req.params.id]);
    if (!existing) throw invalid('Experience record not found.', 404);
    if (existing.logVerified) throw invalid('Verified experience cannot be rejected; unverify it first.', 409);
    if (existing.rejectedAt) throw invalid('Experience record has already been rejected.', 409);
    await run(db, `UPDATE judge_experience
      SET rejected_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), rejection_reason=?
      WHERE id=?`, [reason, req.params.id]);
    return {};
  }, true));
  router.put('/judge-management/experience/:id', endpoint(async (req, db, _aliases, today) => {
    rejectInHousePracticeExperience(req);
    const [existing] = await all(db, 'SELECT * FROM judge_experience WHERE id = ?', [req.params.id]);
    if (!existing) throw invalid('Experience record not found.', 404);
    if (existing.source !== 'MANUAL' || !existing.source_id) throw invalid('Only coordinator-recorded service credit can be adjusted here.', 409);
    if (existing.log_verified) throw invalid('Unverify the record before lowering its credited role.', 409);
    if (existing.role === 'ARBITRATOR') throw invalid('Arbitrator service does not earn experience credit.', 409);
    if (req.body.confirmedRoleAdjustment !== true) throw invalid('Confirm the credited role adjustment.');
    if (!req.body.record || typeof req.body.record !== 'object' || Array.isArray(req.body.record)) throw invalid('A credited role is required.');
    if (Object.hasOwn(req.body, 'associationId') || Object.keys(req.body.record).some((field) => field !== 'role')) {
      throw invalid('Judge identity, event details and phase cannot be changed; only the credited role can be adjusted.');
    }
    if (!isLowerCreditRole(existing.role, req.body.record.role)) throw invalid('Choose a lower eligible credited role.');
    const record = validateExperience({ eventName: existing.event_name, eventDate: existing.event_date,
      location: existing.location, role: req.body.record.role, eventScope: existing.event_scope, logVerified: false }, today);
    try {
      await run(db, `UPDATE judge_experience SET role=?,source_id=?,log_verified=0 WHERE id=?`,
        [record.role, manualSourceId(existing.event_id, record.role, existing.phase), existing.id]);
    } catch (error) {
      if (error.code === 'SQLITE_CONSTRAINT' && /UNIQUE/.test(error.message)) throw invalid('That judge already has this event, credited role and phase recorded.', 409);
      throw error;
    }
    return {};
  }, true));
  router.delete('/judge-management/experience/simulation-reset', endpoint(async (req, db) => {
    rejectInHousePracticeExperience(req);
    if (!allowSimulationForRequest(req)) throw invalid('Simulation experience can only be reset in the Simulation Judge DB.', 403);
    if (req.body?.confirmedReset !== true) throw invalid('Confirm resetting the selected simulation experience.');
    const eventId = typeof req.body?.eventId === 'string' ? req.body.eventId.trim() : '';
    const experienceIds = req.body?.experienceIds;
    if (!eventId || eventId.length > 200) throw invalid('Select a valid simulated event.');
    if (!Array.isArray(experienceIds) || !experienceIds.length || experienceIds.length > 200 ||
        new Set(experienceIds).size !== experienceIds.length ||
        experienceIds.some((id) => !Number.isSafeInteger(id) || id < 1)) {
      throw invalid('Select 1 to 200 distinct experience entries for the simulation reset.');
    }
    const placeholders = experienceIds.map(() => '?').join(',');
    const entries = await all(db, `SELECT id, judge_id AS judgeId
      FROM judge_experience WHERE event_id=? AND id IN (${placeholders})`, [eventId, ...experienceIds]);
    if (entries.length !== experienceIds.length) {
      throw invalid('One or more selected simulation entries changed. Reload and select the entries again.', 409);
    }
    const selectedJudges = new Set(entries.map((entry) => entry.judgeId));
    const result = await run(db, `DELETE FROM judge_experience
      WHERE event_id=? AND id IN (${placeholders})`,
    [eventId, ...experienceIds]);
    return { removed: result.changes, eventId, judgeCount: selectedJudges.size };
  }, true));
  router.delete('/judge-management/experience/:id', endpoint(async (req, db) => {
    rejectInHousePracticeExperience(req);
    const [existing] = await all(db, 'SELECT source,source_id,log_verified,rejected_at FROM judge_experience WHERE id=?', [req.params.id]);
    if (!existing) throw invalid('Experience record not found.', 404);
    if (existing.source !== 'MANUAL' || !existing.source_id) throw invalid('Only coordinator-recorded completed service can be withdrawn here.', 409);
    if (existing.log_verified) throw invalid('Unverify the record before withdrawing it.', 409);
    if (existing.rejected_at) throw invalid('Rejected experience is retained for audit and cannot be withdrawn.', 409);
    if (req.body.confirmedWithdrawal !== true) throw invalid('Confirm withdrawal of this service and its experience credit.');
    await run(db, 'DELETE FROM judge_experience WHERE id=?', [req.params.id]);
    return {};
  }, true));
  router.post('/judge-management/experience-verify', endpoint(async (req, db) => {
    rejectInHousePracticeExperience(req);
    const judge = await member(db, req.body.associationId);
    const ids = req.body.ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > 200 || new Set(ids).size !== ids.length ||
        ids.some((id) => !Number.isSafeInteger(id) || id < 1) || typeof req.body.verified !== 'boolean') throw invalid('Select distinct experience IDs and a verification decision.');
    const selected = await all(db, `SELECT id, rejected_at AS rejectedAt FROM judge_experience
      WHERE judge_id=? AND id IN (${ids.map(() => '?').join(',')})`, [judge.id, ...ids]);
    if (selected.length !== ids.length) throw invalid('One or more experience records do not belong to this judge.', 409);
    if (selected.some((record) => record.rejectedAt)) {
      throw invalid('Rejected experience cannot be changed through verification.', 409);
    }
    const result = await run(db, `UPDATE judge_experience SET log_verified = ? WHERE judge_id = ? AND id IN (${ids.map(() => '?').join(',')})`,
      [Number(req.body.verified), judge.id, ...ids]);
    if (result.changes !== ids.length) throw invalid('One or more experience records do not belong to this judge.', 409);
    return {};
  }, true));
  router.post('/judge-management/experience/verify-simulation', endpoint(async (req, db) => {
    rejectInHousePracticeExperience(req);
    if (!allowSimulationForRequest(req)) throw invalid('Simulation experience can only be approved in the Simulation Judge DB.', 403);
    if (req.body?.confirmedApproval !== true) throw invalid('Confirm approval of the selected simulated event.');
    const eventId = typeof req.body?.eventId === 'string' ? req.body.eventId.trim() : '';
    if (!eventId || eventId.length > 200) throw invalid('Select a valid simulated event.');
    const result = await run(db, `UPDATE judge_experience SET log_verified = 1
      WHERE source = 'SIMULATION' AND event_id = ? AND log_verified = 0 AND rejected_at IS NULL`, [eventId]);
    if (!result.changes) throw invalid('No pending simulated experience remains for this event. Reload and review the current records.', 409);
    return { approved: result.changes, eventId };
  }, true));
  router.post('/judge-management', endpoint(async (req, db, _aliases, today, actor) => {
    if (!allowManualJudgeEntryForRequest(req)) {
      throw invalid('Add judges to the Live Judge DB through CSV import.', 403);
    }
    const judge = validate(req.body.judge, today);
    const values = [...fields.map((f) => judge[f] || (f === 'rank' || f === 'expiration' ? null : '')), judge.dateOfBirth || null];
    let result;
    try { result = await run(db, `INSERT INTO judges (${[...fields.map((f) => columns[f]), dateOfBirthColumn].join(',')}) VALUES (${values.map(() => '?').join(',')})`, values); }
    catch (e) { if (e.code === 'SQLITE_CONSTRAINT' && /UNIQUE/.test(e.message)) throw invalid('Association ID already exists.', 409); throw e; }
    await replaceRecords(db, result.lastID, req.body, today, inHouseEnvironment(req));
    await auditInHouseCertification(db, req, actor, {
      id: result.lastID, associationId: judge.associationId,
      firstName: judge.firstName, lastName: judge.lastName
    }, 'UNKNOWN', judge.certification);
    return {};
  }, true));
  router.put('/judge-management/:id', endpoint(async (req, db, _aliases, today, actor) => {
    if (!allowManualJudgeEntryForRequest(req)) {
      throw invalid('The Live Judge DB is import-only; roster changes must come from the trusted CSV import.', 403);
    }
    const [existing] = await all(db, `SELECT ${dateOfBirthColumn} AS dateOfBirth, association_id AS associationId,
      first_name AS firstName, last_name AS lastName, certification FROM judges WHERE id = ?`, [req.params.id]);
    if (!existing) throw invalid('Judge not found.', 404);
    const judge = validate({ ...req.body.judge, dateOfBirth: req.body.judge?.dateOfBirth ?? existing.dateOfBirth }, today);
    const values = [...fields.map((f) => judge[f] || (f === 'rank' || f === 'expiration' ? null : '')), judge.dateOfBirth || null];
    let result;
    try { result = await run(db, `UPDATE judges SET ${[...fields.map((f) => `${columns[f]} = ?`), `${dateOfBirthColumn} = ?`].join(',')} WHERE id = ?`, [...values, req.params.id]); }
    catch (e) { if (e.code === 'SQLITE_CONSTRAINT' && /UNIQUE/.test(e.message)) throw invalid('Association ID already exists.', 409); throw e; }
    if (!result.changes) throw invalid('Judge not found.', 404);
    await replaceRecords(db, Number(req.params.id), req.body, today, inHouseEnvironment(req));
    await auditInHouseCertification(db, req, actor, {
      id: Number(req.params.id), associationId: judge.associationId,
      firstName: judge.firstName, lastName: judge.lastName
    }, existing.certification, judge.certification);
    return {};
  }, true));
  router.post('/judge-management/:id/award', endpoint(async (req, db, _aliases, today, actor) => {
    if (!allowManualJudgeEntryForRequest(req)) {
      throw invalid('The Live Judge DB is import-only; certification data must come from the trusted CSV import.', 403);
    }
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) throw invalid('Judge not found.', 404);
    const grantDate = date(req.body.grantedAt, 'Grant date');
    if (grantDate > today) throw invalid('Grant date cannot be in the future.');
    const [judge] = await all(db, `SELECT id, association_id AS associationId, first_name AS firstName,
      last_name AS lastName, rank, certification, certification_expiration AS expiration,
      certification_granted_at AS grantedAt, date_of_birth AS dateOfBirth FROM judges WHERE id = ?`, [id]);
    if (!judge) throw invalid('Judge not found.', 404);
    if (judge.grantedAt && grantDate < judge.grantedAt) throw invalid('Grant date cannot precede the current certification award.');
    const tests = await all(db, `SELECT judge_id AS judgeId, target_level AS targetLevel, written_date AS writtenDate,
      written_score AS writtenScore, practical_date AS practicalDate, practical_passed AS practicalPassed FROM judge_test_attempts WHERE judge_id = ?`, [id]);
    const experience = await all(db, `SELECT judge_id AS judgeId, event_name AS eventName, event_id AS eventId, event_date AS eventDate, role, event_scope AS eventScope,
      log_verified AS logVerified, rejected_at AS rejectedAt FROM judge_experience WHERE judge_id = ?`, [id]);
    const eligibility = evaluateEligibility(judge, tests, experience, grantDate);
    if (!eligibility.eligible || !eligibility.writtenPassed || !eligibility.practicalPassed) throw invalid('On the grant date, the judge must meet eligibility requirements and have passed the required written and practical tests before certification can be granted.', 409);
    const certification = eligibility.targetLevel;
    await run(db, 'UPDATE judges SET certification = ?, certification_granted_at = ?, certification_expiration = ? WHERE id = ?',
      [certification, grantDate, addFiveYears(grantDate), id]);
    await auditInHouseCertification(db, req, actor, {
      id: judge.id, associationId: judge.associationId,
      firstName: judge.firstName, lastName: judge.lastName
    }, judge.certification, certification);
    return {};
  }, true));
  router.post('/judge-management/delete', endpoint(async (req, db) => {
    if (!allowManualJudgeEntryForRequest(req)) {
      throw invalid('The Live Judge DB is import-only; judges cannot be deleted manually.', 403);
    }
    const ids = req.body.ids;
    if (!Array.isArray(ids) || !ids.length || ids.some((id) => !Number.isSafeInteger(id) || id < 1) || new Set(ids).size !== ids.length) throw invalid('Select distinct judges.');
    const result = await run(db, `DELETE FROM judges WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    if (result.changes !== ids.length) throw invalid('One or more judges no longer exist.', 409);
    return {};
  }, true));
  router.post('/judge-management/reset', endpoint(async (req, db) => {
    if (!allowManualJudgeEntryForRequest(req)) {
      throw invalid('The Live Judge DB is import-only; the database cannot be reset manually.', 403);
    }
    if (req.body.confirmation !== 'CLEAR ALL JUDGES') throw invalid('Type CLEAR ALL JUDGES to confirm the database reset.');
    const result = await run(db, 'DELETE FROM judges');
    return { reset: true, deleted: result.changes };
  }, true));
  router.put('/judge-management-settings', endpoint(async (req, db) => {
    const aliases = withCommonAliases(req.body.aliases);
    await run(db, 'UPDATE judge_management_settings SET aliases = ? WHERE id = 1', [JSON.stringify(aliases)]);
    return {};
  }, true));
  router.post('/judge-management-import', endpoint(async (req, db, aliases, today, actor) =>
    importJudgeCsv(db, req, aliases, today, actor, req.body.csv), true));
  return router;
}

module.exports = { createJudgeManagementRouter, defaults, evaluateEligibility };
