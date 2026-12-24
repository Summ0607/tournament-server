const TEAM_SIZE = 3;

function teamSparringRankDivisions(scope = 'black-belt') {
  if (scope === 'black-belt') return ['Black Belt'];
  if (scope === 'gup') return ['Gup'];
  return ['Gup', 'Black Belt'];
}

function buildTeamCompetitionContract(eventConfig = {}) {
  const inHouse = eventConfig.scope === 'in-house';
  return {
    eventDate: eventConfig.date || '',
    teamSparring: {
      enabled: Boolean(eventConfig.teamSparringEnabled),
      teamSize: TEAM_SIZE,
      rankDivisions: teamSparringRankDivisions(eventConfig.teamSparringDivisionScope),
      mixedRankTeams: false,
      ttldEligible: false,
      specialNeedsEligible: false,
      lineup: { defaultOrder: 'rank', organizerMayReorder: true, captain: 'highest-rank-oldest-age-lowest-id' },
      genderByDivision: { Gup: 'single-gender', 'Black Belt': 'mixed-or-single' },
      ageLimit: inHouse ? {
        maximumAgeInclusiveByDivision: {
          Gup: eventConfig.teamSparringGupMaxAge === undefined
            ? eventConfig.teamSparringMaxAge ?? 18 : eventConfig.teamSparringGupMaxAge,
          'Black Belt': eventConfig.teamSparringBlackBeltMaxAge === undefined
            ? eventConfig.teamSparringMaxAge ?? 18 : eventConfig.teamSparringBlackBeltMaxAge
        },
        ageCalculatedOn: 'event-date'
      } : null,
      match: {
        boutsPerTeam: 3,
        pairing: 'same-lineup-position',
        boutDurationSeconds: 90,
        pointsLimit: null,
        scoring: 'standard-sparring',
        advancement: 'team-bracket-by-total-points'
      }
    },
    teamHyung: {
      enabled: Boolean(eventConfig.teamHyungEnabled),
      teamSize: TEAM_SIZE,
      rankDivisions: ['Gup', 'Black Belt'],
      mixedRankTeams: false,
      ttldEligible: false,
      specialNeedsEligible: false,
      age: 'any',
      gender: 'any',
      performanceCount: 1,
      requiredHyung: { basedOn: 'lowest-ranked-member', returnValue: 'rank' },
      judging: { panelSize: 5, scoring: 'overall', dropHighest: 1, dropLowest: 1 },
      placements: [{ place: 1 }, { place: 2 }, { place: 3, shared: true }]
    }
  };
}

module.exports = { TEAM_SIZE, buildTeamCompetitionContract, teamSparringRankDivisions };
