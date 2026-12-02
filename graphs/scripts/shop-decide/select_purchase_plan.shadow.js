export default function run(input) {
  // Every flag is computed in code upstream, so choosing among them needs no model:
  // the valid plan (all four flags true) that covers the most requests; ties keep the first listed.
  const valid = new Map(input.evaluations.map(e => [e.id, e.constraintsMet && e.withinBudget && e.inputProvenanceValid && e.cheapestEligible]));
  let selection = 'no_purchase';
  let covered = 0;
  for (const a of input.alternatives) {
    if (a.id === 'no_purchase' || a.steps.length === 0 || !valid.get(a.id)) continue;
    if (a.steps.length > covered) {
      selection = a.id;
      covered = a.steps.length;
    }
  }
  return { selection };
}
