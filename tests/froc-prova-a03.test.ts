import { describe, expect, it } from 'vitest';
import { ownerDispatchDecision } from '../server/selfEvolution/ownerDispatchPolicy.js';

describe('A03: ownerDispatchDecision cooldown handling with invalid or missing lastDispatchedAt', () => {
  it('A03: should not bypass the 10-minute cooldown or allow dispatch when lastDispatchedAt is invalid or empty', () => {
    const now = 1_700_000_000_000;
    const prior = {
      dispatchConfirmed: true,
      dispatchVersion: 'v1',
      dispatchAttempts: 1,
      lastDispatchedAt: 'invalid-date',
    };
    const candidate = {
      state: 'tests_failed',
    };
    const version = 'v1';

    // When lastDispatchedAt is invalid or missing, Date.parse returns NaN.
    // In current code: now - NaN < 10 * 60000 evaluates to NaN < 600000, which is false!
    // As a result, ownerDispatchDecision incorrectly allows dispatch (allowed: true, resumed: true)
    // instead of rejecting or handling the corrupt/missing timestamp safely.
    const decision = ownerDispatchDecision(prior, candidate, version, now);

    // If cooldown protection is functioning or invalid timestamp is rejected, allowed should be false.
    expect(decision.allowed).toBe(false);
  });
});
