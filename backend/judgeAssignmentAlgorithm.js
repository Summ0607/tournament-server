const POSITIONS = ['center', 'corner', 'sktk'];
const minimums = (discipline) => ({
  center: 1, corner: discipline === 'black-belt' ? 4 : 2, sktk: 1
});
const preferred = { center: 1, corner: 4, sktk: 2 };
const maximums = () => ({ ...preferred });
const certificationPriority = { SK_TK: 3, CORNER: 2, REGIONAL: 1, INTERNATIONAL: 0 };
function roleAllowedForDiscipline(judge, _discipline, role, phaseName = 'P1') {
  const rank = String(judge?.rank || '').trim().toUpperCase();
  return !(phaseName === 'P1' && ['center', 'corner'].includes(role) && !/^D[3-8]$/.test(rank));
}
function validGupRing(assignment) {
  return Array.isArray(assignment?.center) && assignment.center.length === 1 &&
    Array.isArray(assignment.corner) && [2, 4].includes(assignment.corner.length) &&
    Array.isArray(assignment.sktk) && [1, 2].includes(assignment.sktk.length);
}
function progressionOpportunity(judge, role) {
  const progression = judge.progression;
  if (!progression || progression.recertifying || progression.experienceCount >= progression.requiredExperience) return false;
  return judge.certification === 'SK_TK' && role === 'sktk' && progression.targetLevel === 'CORNER' ||
    judge.certification === 'CORNER' && role === 'corner' && progression.targetLevel === 'REGIONAL' ||
    judge.certification === 'REGIONAL' && role === 'center' && progression.targetLevel === 'INTERNATIONAL';
}
function priorityWeights(judges) {
  const maximumReviewRank = judges.reduce((maximum, judge) =>
    Number.isSafeInteger(judge.phaseReviewRank) && judge.phaseReviewRank > maximum &&
      judge.phaseReviewRank <= 1_000_000 ? judge.phaseReviewRank : maximum, 0);
  const reviewWeight = 992;
  const lowerPriorityMaximum = maximumReviewRank * reviewWeight + 991;
  const certificationWeight = lowerPriorityMaximum + 1;
  const opportunityWeight = 3 * certificationWeight + lowerPriorityMaximum + 1;
  return { maximumReviewRank, reviewWeight, certificationWeight, opportunityWeight };
}
function assignmentPriority(judge, role, weights = priorityWeights([judge])) {
  const opportunity = Number.isSafeInteger(judge.phaseOpportunity) && judge.phaseOpportunity >= 0 &&
    judge.phaseOpportunity <= 2 ? judge.phaseOpportunity : 0;
  const certification = certificationPriority[judge.certification] || 0;
  const manual = Number.isSafeInteger(judge.priority) ? judge.priority : 6;
  const reviewRank = Number.isSafeInteger(judge.phaseReviewRank) && judge.phaseReviewRank > 0 &&
    judge.phaseReviewRank <= weights.maximumReviewRank ? judge.phaseReviewRank : null;
  const reviewPreference = reviewRank === null ? 0 : weights.maximumReviewRank - reviewRank + 1;
  return opportunity * weights.opportunityWeight + certification * weights.certificationWeight +
    reviewPreference * weights.reviewWeight + manual * 10 +
    Number(progressionOpportunity(judge, role));
}
function compareAssignmentPriority(a, b, role, weights = priorityWeights([a, b])) {
  return assignmentPriority(b, role, weights) - assignmentPriority(a, role, weights) || a.id.localeCompare(b.id);
}
function allocate(judges, counts, weights) {
  const source = 0, firstJudge = 1, firstRole = judges.length + 1, sink = firstRole + 3;
  const graph = Array.from({ length: sink + 1 }, () => []);
  function edge(from, to, capacity, cost) {
    const item = { to, capacity, cost, reverse: graph[to].length };
    graph[from].push(item);
    graph[to].push({ to: from, capacity: 0, cost: -cost, reverse: graph[from].length - 1 });
    return item;
  }
  const links = [];
  judges.forEach((judge, index) => {
    edge(source, firstJudge + index, 1, 0);
    POSITIONS.forEach((role, roleIndex) => {
      if (judge.roles[role]) {
        const preference = assignmentPriority(judge, role, weights);
        links.push({ judge, role, edge: edge(firstJudge + index, firstRole + roleIndex, 1, -preference) });
      }
    });
  });
  POSITIONS.forEach((role, index) => edge(firstRole + index, sink, counts[role], 0));
  let flow = 0;
  for (;;) {
    const distances = Array(graph.length).fill(Infinity), previous = [];
    distances[source] = 0;
    for (let pass = 0; pass < graph.length - 1; pass++) {
      let changed = false;
      graph.forEach((edges, from) => edges.forEach((item, index) => {
        if (item.capacity && distances[from] + item.cost < distances[item.to]) {
          distances[item.to] = distances[from] + item.cost; previous[item.to] = { from, index }; changed = true;
        }
      }));
      if (!changed) break;
    }
    if (!previous[sink]) break;
    for (let node = sink; node !== source;) {
      const step = previous[node], item = graph[step.from][step.index];
      item.capacity--; graph[node][item.reverse].capacity++; node = step.from;
    }
    flow++;
  }
  return { flow, assignments: links.filter((link) => !link.edge.capacity) };
}
function autoAssign(judges, rings, discipline) {
  const weights = priorityWeights(judges);
  const minimum = minimums(discipline);
  const maximumPositions = maximums(discipline);
  const plan = (availableJudges, availableRings, required) => {
    const positionsPerRing = POSITIONS.reduce((total, role) => total + required[role], 0);
    const maximumRings = Math.min(availableRings.length, Math.floor(availableJudges.length / positionsPerRing),
      ...POSITIONS.filter((role) => required[role] > 0)
        .map((role) => Math.floor(availableJudges.filter((judge) => judge.roles[role]).length / required[role])));
    for (let count = maximumRings; count >= 0; count--) {
      const counts = Object.fromEntries(POSITIONS.map((role) => [role, required[role] * count]));
      const selected = allocate(availableJudges, counts, weights);
      if (selected.flow === Object.values(counts).reduce((total, value) => total + value, 0)) {
        return { selected, operating: availableRings.slice(0, count), required };
      }
    }
  };
  const plans = [];
  if (discipline === 'black-belt' || discipline === 'gup') {
    const preferredPlan = plan(judges, rings, preferred);
    plans.push(preferredPlan);
    const preferredUsed = new Set(preferredPlan.selected.assignments.map(({ judge }) => judge.id));
    const remainingJudges = judges.filter((judge) => !preferredUsed.has(judge.id));
    const remainingRings = rings.filter((ring) => !preferredPlan.operating.includes(ring));
    plans.push(plan(remainingJudges, remainingRings, minimum));
  } else {
    plans.push(plan(judges, rings, minimum));
  }
  const assignments = Object.fromEntries(rings.map((ring) => [ring, { center: [], corner: [], sktk: [] }]));
  const used = new Set();
  for (const assignmentPlan of plans) {
    for (const { judge, role } of assignmentPlan.selected.assignments) {
      const ring = assignmentPlan.operating.find((id) => assignments[id][role].length < assignmentPlan.required[role]);
      assignments[ring][role].push(judge.id); used.add(judge.id);
    }
  }
  const operating = [...new Set(plans.flatMap((assignmentPlan) => assignmentPlan.operating))];
  for (const role of ['corner', 'sktk']) {
    const extras = judges.filter((judge) => !used.has(judge.id) && judge.roles[role])
      .sort((a, b) => compareAssignmentPriority(a, b, role, weights));
    if (discipline !== 'black-belt' && role === 'corner') {
      for (const ring of operating) {
        if (extras.length < 2 || assignments[ring][role].length !== minimum[role]) continue;
        for (let count = 0; count < 2; count++) {
          const judge = extras.shift();
          assignments[ring][role].push(judge.id);
          used.add(judge.id);
        }
      }
      continue;
    }
    for (let slot = minimum[role]; slot < maximumPositions[role]; slot++) {
      for (const ring of operating) {
        if (assignments[ring][role].length !== slot) continue;
        const judge = extras.shift();
        if (judge) { assignments[ring][role].push(judge.id); used.add(judge.id); }
      }
    }
  }
  const selected = plans.flatMap((assignmentPlan) => assignmentPlan.selected.assignments);
  return { assignments, operatingRings: operating.length,
    reasons: Object.fromEntries(selected.map(({ judge, role }) => [judge.id,
      judge.phaseOpportunity === 2 ? 'Prioritized because this judge did not serve in P1.' :
        judge.phaseOpportunity === 1 ? 'Prioritized because this judge did not serve at their highest role in P1.' :
          progressionOpportunity(judge, role) ? 'Qualified role provides needed progression experience.' : 'Qualified role fills required staffing.'])) };
}
module.exports = { POSITIONS, minimums, preferred, maximums, roleAllowedForDiscipline, validGupRing, autoAssign, progressionOpportunity,
  assignmentPriority, compareAssignmentPriority };
