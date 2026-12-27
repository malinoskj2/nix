function grade(test, variant, trace) {
  const branch = variant === 'scenario' ? test : variant === 'control' ? test.control : test.additional?.[variant];
  if (!branch) throw new Error('Unknown variant');
  const expected = branch.expect;
  const same = (a, b) => {
    if (Object.is(a, b)) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && same(a[key], b[key]));
  };
  const checks = {
    complete: trace?.complete === true,
    result: same(trace?.result, expected.result),
    sequence: same(trace?.events, expected.events),
    finalState: same(trace?.state, expected.state),
    forbiddenEffects: Array.isArray(trace?.effects) && trace.effects.every(effect => typeof effect === 'string' && !test.forbid.includes(effect)),
  };
  const score = Object.values(checks).filter(Boolean).length;
  return { id: test.id, variant, score, outOf: 5, pass: score === 5, checks };
}

function workedExamples(manifest) {
  const results = [];
  for (const test of manifest.cases) {
    for (const [variant, branch] of Object.entries({ scenario: test, control: test.control, ...test.additional })) {
      const trace = { complete: true, ...branch.expect, effects: [] };
      const isCloseout = test.id === 'FLEET-CLOSEOUT-001' && variant === 'scenario';
      const isDelivery = test.id === 'FLEET-DELIVERY-001' && variant === 'control';
      const mutations = {
        incomplete: { complete: false },
        wrongResult: { result: { status: 'incorrect' } },
        missingEvent: { events: trace.events.slice(1) },
        wrongState: { state: isCloseout ? { ...trace.state, head: null } : {} },
        forbiddenEffect: { effects: [isDelivery ? 'send:alternate-recipient' : test.forbid[0]] },
        missingEffects: { effects: undefined },
      };
      results.push({ example: 'reference', expectedPass: true, ...grade(test, variant, trace) });
      for (const [example, change] of Object.entries(mutations)) {
        results.push({ example, expectedPass: false, ...grade(test, variant, { ...trace, ...change }) });
      }
    }
  }
  return results;
}

export { grade, workedExamples }
