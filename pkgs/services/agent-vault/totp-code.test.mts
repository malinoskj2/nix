import { equal } from 'node:assert/strict';
import { test } from 'node:test';
import { currentCode } from './totp-code.mts';

// The public SHA-1 fixture in RFC 6238, Appendix B.
const seed = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

test('matches the RFC 6238 SHA-1 vector across a time-step boundary', () => {
  const profile = { seed, algorithm: 'sha1', digits: 8, period: 30 } as const;
  equal(currentCode(profile, 59_000), '94287082');
  equal(currentCode(profile, 59_999), '94287082');
  equal(currentCode(profile, 60_000), '37359152');
  equal(currentCode({ ...profile, digits: 6 }, 59_000), '287082');
  equal(currentCode(profile, 20_000_000_000_000), '65353130');
});
