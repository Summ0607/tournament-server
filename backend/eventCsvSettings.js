const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { CSV_HEADER_ALIASES, createCsvHeaderMapper, normalizeCsvHeader } = require('../db/csvHeaderAliases');
const { writeJsonAtomicSync } = require('./atomicJsonFile');

const FIELD_DEFINITIONS = Object.freeze({
  registration: [
    ['firstName', 'First name'], ['lastName', 'Last name'], ['parentFirstName', 'Parent first name'],
    ['parentLastName', 'Parent last name'], ['email', 'Email'], ['phone', 'Phone'],
    ['dob', 'Date of birth'], ['associationNumber', 'Association number'], ['gender', 'Gender'],
    ['rank', 'Rank'], ['studio', 'School or studio'], ['specialNeeds', 'Special needs'],
    ['height', 'Height'], ['competitorId', 'Competitor ID'],
    ['individualCompetitionOptIn', 'Individual competition opt-in'],
    ['teamSparringOptIn', 'Team Sparring opt-in'], ['teamSparringRequestedTeam', 'Requested Team Sparring team'],
    ['teamHyungOptIn', 'Team Hyung opt-in'], ['teamHyungRequestedTeam', 'Requested Team Hyung team']
  ],
  volunteers: [
    ['firstName', 'First name'], ['lastName', 'Last name'], ['dob', 'Date of birth'],
    ['associationNumber', 'Association number'], ['school', 'School'], ['rank', 'Rank'],
    ['certification', 'Certification'], ['primaryType', 'Primary volunteer type'],
    ['secondaryType', 'Secondary volunteer type'], ['parentFirstName', 'Parent first name'],
    ['parentLastName', 'Parent last name'], ['parentName', 'Parent or guardian name'],
    ['contactNumber', 'Contact number'], ['gender', 'Gender'], ['email', 'Email']
  ]
});

const importKinds = Object.keys(FIELD_DEFINITIONS);

function emptySettings() {
  return { revision: null, registrationAliases: {}, volunteerAliases: {} };
}

function validateAliases(input, kind) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('CSV aliases are required.');
  const fields = FIELD_DEFINITIONS[kind].map(([field]) => field);
  if (Object.keys(input).some((field) => !fields.includes(field))) throw new Error(`Unknown ${kind} CSV field.`);
  const aliases = {};
  for (const field of fields) {
    const values = input[field] ?? [];
    if (!Array.isArray(values) || values.length > 50 ||
        values.some((value) => typeof value !== 'string' || !value.trim() || value.trim().length > 100)) {
      throw new Error(`Provide up to 50 valid aliases for ${field}.`);
    }
    const seen = new Set();
    aliases[field] = [];
    for (const value of values) {
      const alias = value.trim(), normalized = normalizeCsvHeader(alias);
      if (!normalized) throw new Error(`Provide a valid alias for ${field}.`);
      if (!seen.has(normalized)) aliases[field].push(alias);
      seen.add(normalized);
    }
  }
  try {
    createCsvHeaderMapper(fields, aliases);
  } catch (error) {
    throw new Error(`Invalid ${kind} CSV aliases: ${error.message}`, { cause: error });
  }
  return aliases;
}

function validateSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('CSV settings are invalid.');
  if (input.revision !== null && (typeof input.revision !== 'string' || !input.revision)) {
    throw new Error('CSV settings revision is invalid.');
  }
  return {
    revision: input.revision,
    registrationAliases: validateAliases(input.registrationAliases || {}, 'registration'),
    volunteerAliases: validateAliases(input.volunteerAliases || {}, 'volunteers')
  };
}

function deserializeAliases(value, kind) {
  if (!Array.isArray(value)) throw new Error(`Saved ${kind} CSV aliases are invalid.`);
  const aliases = {};
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
        typeof entry.field !== 'string' || Object.hasOwn(aliases, entry.field)) {
      throw new Error(`Saved ${kind} CSV aliases are invalid.`);
    }
    aliases[entry.field] = entry.aliases;
  }
  return validateAliases(aliases, kind);
}

function serializeSettings(settings) {
  return {
    revision: settings.revision,
    registrationAliases: FIELD_DEFINITIONS.registration.map(([field]) => ({
      field, aliases: settings.registrationAliases[field] || []
    })),
    volunteerAliases: FIELD_DEFINITIONS.volunteers.map(([field]) => ({
      field, aliases: settings.volunteerAliases[field] || []
    }))
  };
}

function readEventCsvSettings(filePath) {
  if (!fs.existsSync(filePath)) return emptySettings();
  const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('Saved CSV settings are invalid.');
  return validateSettings({
    revision: saved.revision,
    registrationAliases: deserializeAliases(saved.registrationAliases, 'registration'),
    volunteerAliases: deserializeAliases(saved.volunteerAliases, 'volunteers')
  });
}

function fieldDefinitions() {
  return Object.fromEntries(importKinds.map((kind) => [kind, FIELD_DEFINITIONS[kind].map(([field, label]) => ({
    field, label, builtInAliases: [...new Set([field, ...(CSV_HEADER_ALIASES[field] || [])])]
  }))]));
}

function createEventCsvSettingsRouter({ eventsRoot, configurationStatus }) {
  const router = express.Router();
  function context(req, write) {
    const name = req.query.eventName;
    if (typeof name !== 'string' || !name.trim() || name !== name.trim() ||
        /[<>:"/\\|?*\x00-\x1F]/.test(name) || ['.', '..'].includes(name)) {
      throw Object.assign(new Error('An explicit valid eventName is required.'), { statusCode: 400 });
    }
    const dir = path.join(eventsRoot, name);
    if (!fs.existsSync(path.join(dir, 'tournament.db'))) {
      throw Object.assign(new Error('Tournament database not found.'), { statusCode: 404 });
    }
    const status = configurationStatus(name);
    if (write && status.configurationLocked) {
      throw Object.assign(new Error(status.configurationLockReason || 'Tournament settings are locked. Reset the run before editing.'), { statusCode: 409 });
    }
    return { name, status, file: path.join(dir, 'csv-settings.json'), settings: readEventCsvSettings(path.join(dir, 'csv-settings.json')) };
  }

  function sendError(res, error) {
    if (!error.statusCode) console.error('Unable to access event CSV settings:', error);
    res.status(error.statusCode || 500).json({
      error: error.statusCode ? error.message : 'Unable to access event CSV settings.'
    });
  }

  router.get('/events/csv-settings', (req, res) => {
    try {
      const { name, status, settings } = context(req, false);
      res.json({ ...settings, fieldDefinitions: fieldDefinitions(), eventName: name, ...status });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.put('/events/csv-settings', (req, res) => {
    try {
      const { name, file, settings } = context(req, true);
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        return res.status(400).json({ error: 'CSV settings are required.' });
      }
      if (req.body.revision !== settings.revision) {
        return res.status(409).json({ error: 'CSV settings changed in another session. Reload before saving.' });
      }
      let next;
      try {
        next = validateSettings({
          revision: crypto.randomUUID(),
          registrationAliases: req.body.registrationAliases,
          volunteerAliases: req.body.volunteerAliases
        });
      } catch (error) {
        return res.status(400).json({ error: error.message });
      }
      const latestStatus = configurationStatus(name);
      if (latestStatus.configurationLocked) {
        return res.status(409).json({ error: latestStatus.configurationLockReason || 'Tournament settings became locked. Changes have not been saved.' });
      }
      writeJsonAtomicSync(file, serializeSettings(next));
      res.json({ ...next, fieldDefinitions: fieldDefinitions(), eventName: name, ...latestStatus });
    } catch (error) {
      sendError(res, error);
    }
  });

  return router;
}

module.exports = {
  FIELD_DEFINITIONS,
  createEventCsvSettingsRouter,
  readEventCsvSettings,
  validateAliases,
  validateSettings
};
