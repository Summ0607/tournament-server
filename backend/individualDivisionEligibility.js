const { ageOf } = require('../assets/division-rules');
const { normalizeRank } = require('../db/rankNormalization');
const { teamRankDivision } = require('../assets/team-rules');

function individualAgeLimit(competitor, eventConfig = {}) {
  if (eventConfig.scope !== 'in-house') return null;
  const rank = normalizeRank(competitor && competitor.rank);
  const division = rank.recognized ? teamRankDivision(rank.code) : '';
  if (!division) return null;
  const field = division === 'Black Belt' ? 'individualBlackBeltMaxAge' : 'individualGupMaxAge';
  const maximumAge = eventConfig[field];
  const age = ageOf(competitor);
  if (maximumAge == null || !Number.isInteger(age) || age <= maximumAge) return null;
  return {
    age,
    division,
    maximumAge,
    reason: `Age ${age} exceeds the In-House Individual ${division} maximum age of ${maximumAge}.`
  };
}

function individualEligibilityIssue(competitor, eventConfig = {}) {
  const participation = competitor?.individualCompetitionOptIn;
  if (participation === 0 || participation === false || participation === '0') {
    return { kind: 'participation', reason: 'Not entered in Individual competition.' };
  }
  const ageLimit = individualAgeLimit(competitor, eventConfig);
  return ageLimit ? { ...ageLimit, kind: 'age-limit' } : null;
}

function partitionByIndividualAgeLimit(competitors, eventConfig = {}) {
  const eligibleCompetitors = [];
  const ineligibleCompetitors = [];
  for (const competitor of competitors) {
    const issue = individualEligibilityIssue(competitor, eventConfig);
    if (issue) ineligibleCompetitors.push({
      ...competitor,
      individualIneligibilityReason: issue.reason,
      ...(issue.kind === 'age-limit' ? { ageLimitReason: issue.reason } : {})
    });
    else eligibleCompetitors.push(competitor);
  }
  return { eligibleCompetitors, ineligibleCompetitors };
}

module.exports = { individualAgeLimit, individualEligibilityIssue, partitionByIndividualAgeLimit };
