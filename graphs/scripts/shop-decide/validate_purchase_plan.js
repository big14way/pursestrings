export default function run(input) {
  function micros(text, label) {
    const m = /^(\d+)(?:\.(\d+))?$/.exec(text);
    if (!m || (m[2] || '').slice(6).replace(/0/g, '') !== '') {
      throw new Error(`Invalid micro-dollar amount for ${label}: ${text}`);
    }
    return BigInt(m[1]) * 1000000n + BigInt(((m[2] || '') + '000000').slice(0, 6));
  }
  function dollars(value) {
    const cents = (value + 5000n) / 10000n;
    return `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;
  }
  // Inputs may only carry values the user gave: a value that is not in the task was invented.
  function normalize(text) {
    return String(text).normalize('NFKC').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim().toLowerCase();
  }
  const task = normalize(input.task);
  const budget = micros(input.budgetUsd, 'budget');
  const catalog = new Map();
  for (const item of input.catalog) {
    const key = JSON.stringify([item.shop, item.product]);
    if (!catalog.has(key)) catalog.set(key, item);
  }
  const steps = [], problems = [], unmet = [...input.unmet];
  const seen = new Set();
  let total = 0n, cap = 0n;
  for (const proposed of input.proposedSteps) {
    const label = `${proposed.shop}/${proposed.product}`;
    const item = catalog.get(JSON.stringify([proposed.shop, proposed.product]));
    if (!item) {
      problems.push(`Unknown catalog reference ${label}.`);
      continue;
    }
    const declared = new Set(item.params.map(p => p.name));
    const invalid = proposed.inputs.find(p => !declared.has(p.name) || p.value.length === 0 || p.value.length > 100 || /[\u0000-\u001f\u007f-\u009f]/.test(p.value));
    if (invalid) {
      problems.push(`Invalid input ${invalid.name} for ${label}.`);
      continue;
    }
    const invented = proposed.inputs.filter(p => !task.includes(normalize(p.value)));
    for (const p of invented) problems.push(`Dropped ${p.name} for ${label}: the value is not in the task.`);
    const supplied = new Set(proposed.inputs.filter(p => !invented.includes(p)).map(p => p.name));
    const missing = [...declared].filter(name => !supplied.has(name));
    if (missing.length) {
      for (const name of missing) unmet.push(`Missing required input ${name} for ${label}.`);
      continue;
    }
    const canonicalInputs = proposed.inputs.map(p => [p.name, p.value]).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
    const key = JSON.stringify([proposed.shop, proposed.product, canonicalInputs]);
    if (seen.has(key)) continue;
    seen.add(key);
    const price = micros(item.priceUsd, label);
    if (total + price > budget) {
      unmet.push(`Insufficient budget for ${label} at $${item.priceUsd}.`);
      continue;
    }
    total += price;
    if (price > cap) cap = price;
    steps.push({shop: item.shop, product: item.product, shopName: item.shopName, priceUsd: item.priceUsd, inputs: proposed.inputs.map(p => ({name: p.name, value: p.value})), why: proposed.why});
  }
  return {steps, unmet, problems, totalUsd: dollars(total), perTxCapUsd: dollars(cap), hasSteps: steps.length > 0, hasUnmet: unmet.length > 0};
}
