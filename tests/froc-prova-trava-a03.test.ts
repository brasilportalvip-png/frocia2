import { describe, expect, it } from 'vitest';
import { ownerDispatchDecision } from '../server/selfEvolution/ownerDispatchPolicy.js';

describe('TRAVA-A03: ownerDispatchPolicy characterization tests', () => {
  it('TRAVA-A03: blocks duplicate when lease is active', () => {
    const prior = { dispatchLeaseUntil: 2000 };
    const res = ownerDispatchDecision(prior, { state: 'tests_failed' }, 'v1', 1000);
    expect(res).toEqual({
      allowed: false,
      status: 'already_requested',
      message: 'Uma solicitação desta tarefa já está sendo enviada; não foi duplicada.',
    });
  });

  it('TRAVA-A03: allows execution when dispatch is not confirmed yet', () => {
    const res = ownerDispatchDecision(undefined, undefined, 'v1', 1000);
    expect(res).toEqual({
      allowed: true,
      resumed: false,
    });

    const res2 = ownerDispatchDecision({ dispatchConfirmed: false }, undefined, 'v1', 1000);
    expect(res2).toEqual({
      allowed: true,
      resumed: false,
    });
  });

  it('TRAVA-A03: blocks if candidate is missing or in non-failed state', () => {
    const prior = { dispatchConfirmed: true };
    const resMissing = ownerDispatchDecision(prior, undefined, 'v1', 1000);
    expect(resMissing).toEqual({
      allowed: false,
      status: 'already_requested',
      message: 'A tarefa está em estado indisponível; não foi iniciada outra execução.',
    });

    const resRunning = ownerDispatchDecision(prior, { state: 'running' }, 'v1', 1000);
    expect(resRunning).toEqual({
      allowed: false,
      status: 'already_requested',
      message: 'A tarefa está em running; não foi iniciada outra execução.',
    });
  });

  it('TRAVA-A03: accepts failed states (tests_failed, preview_failed, ci_failed)', () => {
    const prior = {
      dispatchConfirmed: true,
      dispatchVersion: 'v1',
      dispatchAttempts: 1,
      lastDispatchedAt: new Date(1000).toISOString(),
    };
    // 15 minutes later (> 10 mins cooldown)
    const now = 1000 + 15 * 60000;

    for (const state of ['tests_failed', 'preview_failed', 'ci_failed']) {
      const res = ownerDispatchDecision(prior, { state }, 'v1', now);
      expect(res).toEqual({
        allowed: true,
        resumed: true,
      });
    }
  });

  it('TRAVA-A03: blocks when attempts reach limit of 3 for the same version', () => {
    const prior = {
      dispatchConfirmed: true,
      dispatchVersion: 'v1',
      dispatchAttempts: 3,
      lastDispatchedAt: new Date(1000).toISOString(),
    };
    const now = 1000 + 15 * 60000;
    const res = ownerDispatchDecision(prior, { state: 'tests_failed' }, 'v1', now);
    expect(res).toEqual({
      allowed: false,
      status: 'already_requested',
      message: 'Limite de três solicitações para esta versão atingido; a tarefa foi preservada.',
    });
  });

  it('TRAVA-A03: resets attempt count if version has changed', () => {
    const prior = {
      dispatchConfirmed: true,
      dispatchVersion: 'v1',
      dispatchAttempts: 3,
      lastDispatchedAt: new Date(1000).toISOString(),
    };
    const now = 1000 + 1000;
    const res = ownerDispatchDecision(prior, { state: 'tests_failed' }, 'v2', now);
    expect(res).toEqual({
      allowed: true,
      resumed: true,
    });
  });

  it('TRAVA-A03: enforces 10 minute cooldown when same version has valid lastDispatchedAt timestamp', () => {
    const dispatchTime = 1_000_000;
    const prior = {
      dispatchConfirmed: true,
      dispatchVersion: 'v1',
      dispatchAttempts: 1,
      lastDispatchedAt: new Date(dispatchTime).toISOString(),
    };

    // 5 minutes later (< 10 minutes)
    const resWithinCooldown = ownerDispatchDecision(prior, { state: 'tests_failed' }, 'v1', dispatchTime + 5 * 60000);
    expect(resWithinCooldown).toEqual({
      allowed: false,
      status: 'already_requested',
      message: 'A retomada desta versão já foi solicitada há menos de dez minutos; não foi duplicada.',
    });

    // 11 minutes later (> 10 minutes)
    const resAfterCooldown = ownerDispatchDecision(prior, { state: 'tests_failed' }, 'v1', dispatchTime + 11 * 60000);
    expect(resAfterCooldown).toEqual({
      allowed: true,
      resumed: true,
    });
  });
});
