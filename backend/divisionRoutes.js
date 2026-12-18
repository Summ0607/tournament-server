const express = require('express');
const { assignDivisionNumbers, appendDivisionTrace, summarizeGroupDivisionNumbers } = require('./groupDivisionAssignments');
const { partitionByIndividualAgeLimit } = require('./individualDivisionEligibility');

function createDivisionRouter(deps) {
  const router = express.Router();
  const { competitorStore, groupStore, buildGroups, buildGroupsWithReview, readEventConfig } = deps;
  const loadSavedGroups = deps.loadSavedGroups || ((eventName) => groupStore.loadGroups(eventName));

  router.get('/groups', async (req, res) => {
    try {
      const eventName = String((req.query || {}).eventName || '').trim();
      const groups = await loadSavedGroups(eventName || undefined);
      res.json({ groups });
    } catch (err) {
      console.error('Failed to load saved groups:', err);
      res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : 'Failed to load saved divisions' });
    }
  });

  router.get('/groups/:groupId', (req, res) => {
    try {
      const eventName = String((req.query || {}).eventName || '').trim();
      const group = groupStore.loadGroup(req.params.groupId, eventName);
      if (!group) {
        return res.status(404).json({
          error: 'Group not found',
          groupId: req.params.groupId,
          availableAt: `/api/groups/${req.params.groupId}`
        });
      }
      return res.json(group);
    } catch (err) {
      console.error('Failed to load group:', err);
      return res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : 'Failed to load group' });
    }
  });

  router.post('/divisions/build', async (req, res) => {
    try {
      const payload = req.body || {};
      const eventName = String(payload.eventName || req.query.eventName || '').trim();
      const eventConfig = typeof readEventConfig === 'function' ? readEventConfig(eventName) : {};
      const explicitGroups = payload.groups || [];
      if (explicitGroups.length) {
        const explicitCompetitors = explicitGroups.flatMap((group) => Array.isArray(group.competitors) ? group.competitors : []);
        const { ineligibleCompetitors } = partitionByIndividualAgeLimit(explicitCompetitors, eventConfig);
        if (ineligibleCompetitors.length) {
          throw Object.assign(new Error(ineligibleCompetitors[0].individualIneligibilityReason), { code: 'INVALID_DIVISION_GROUP' });
        }
        const { groups: assignedGroups } = typeof buildGroupsWithReview === 'function'
          ? buildGroupsWithReview([], { ...payload, groups: explicitGroups })
          : { groups: assignDivisionNumbers(explicitGroups, payload.startingDivisionNumber ?? 20) };
        appendDivisionTrace('division-build', {
          source: 'explicit',
          groupCount: assignedGroups.length,
          groups: summarizeGroupDivisionNumbers(assignedGroups)
        });
        return res.json({ groups: assignedGroups });
      }

      const activeCompetitorStore = typeof competitorStore === 'function'
        ? competitorStore(eventName)
        : competitorStore;

      const competitors = Array.isArray(payload.competitors)
        ? payload.competitors
        : await activeCompetitorStore.loadCompetitors();
      const { eligibleCompetitors, ineligibleCompetitors } = partitionByIndividualAgeLimit(competitors, eventConfig);
      const { groups, reviewCompetitors } = typeof buildGroupsWithReview === 'function'
        ? buildGroupsWithReview(eligibleCompetitors, payload)
        : { groups: buildGroups(eligibleCompetitors, payload), reviewCompetitors: [] };
      appendDivisionTrace('division-build', {
        source: 'generated',
        groupCount: groups.length,
        reviewCount: reviewCompetitors.length,
        individualExcludedCount: ineligibleCompetitors.length,
        groups: summarizeGroupDivisionNumbers(groups)
      });
      return res.json({ groups, reviewCompetitors, ineligibleCompetitors });
    } catch (err) {
      console.error('BUILD ERROR:', err);
      if (err.code === 'INVALID_DIVISION_GROUP') return res.status(400).json({ error: err.message });
      return res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : 'Failed to build divisions' });
    }
  });

  router.post('/divisions/save', async (req, res) => {
    try {
      if (!Array.isArray(req.body.groups)) {
        return res.status(400).json({ error: 'Invalid groups payload' });
      }

      const eventName = String(req.body.eventName || req.query.eventName || '').trim();

      const groups = assignDivisionNumbers(
        req.body.groups,
        req.body.startingDivisionNumber ?? 20
      );

      const activeCompetitorStore = typeof competitorStore === 'function'
        ? competitorStore(eventName)
        : competitorStore;

      const individualAgeLimits = typeof readEventConfig === 'function' ? readEventConfig(eventName) : null;
      const persisted = await activeCompetitorStore.saveDivisionAssignments(groups, {
        maxGroupSize: req.body.maxGroupSize,
        minGroupSize: req.body.minGroupSize,
        startingDivisionNumber: req.body.startingDivisionNumber,
        individualAgeLimits
      });
      const savedGroups = groupStore.saveGroups(persisted.groups, eventName);
      appendDivisionTrace('division-save', {
        groupCount: savedGroups.length,
        updatedCompetitors: persisted.updatedCompetitors,
        groups: summarizeGroupDivisionNumbers(savedGroups)
      });
      return res.json({ success: true, saved: savedGroups.length, updatedCompetitors: persisted.updatedCompetitors, groups: savedGroups });
    } catch (err) {
      console.error('SAVE ERROR:', err);
      if (err.code === 'INVALID_DIVISION_GROUP') return res.status(400).json({ error: err.message });
      return res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : 'Failed to save divisions' });
    }
  });

  return router;
}

module.exports = {
  createDivisionRouter
};
