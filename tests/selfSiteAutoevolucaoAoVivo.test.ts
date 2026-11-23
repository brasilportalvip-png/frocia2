import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { requestedOwnSiteToggle, requestsOwnSiteAction } from '../server/selfEvolution/selfSiteOwnerService.js';
import { formatSelfSiteControlReceipt } from '../server/ai/selfSiteChatControlService.js';

const OLD_RUN = 'https://github.com/brasilportalvip-png/frocia2/actions/runs/45062924183';
const LIVE_RUN = 'https://github.com/brasilportalvip-png/frocia2/actions/runs/45210000001';

describe('Ligar e desligar a autoevolucao pelo chat', () => {
  it.each([
    ['pause a auto evolução', false],
    ['pare a auto-evolução', false],
    ['desative a auto evolução do site', false],
    ['pause a autoevolução', false],
    ['ative a auto evolução', true],
    ['retome a auto-evolução', true],
    ['habilite a autoevolução', true],
  ])('"%s" -> %s', (prompt, expected) => {
    expect(requestedOwnSiteToggle(prompt)).toBe(expected);
  });

  it('negacao nao liga nem desliga', () => {
    expect(requestedOwnSiteToggle('não pause a auto evolução')).toBeNull();
    expect(requestedOwnSiteToggle('nao ative a auto-evolução')).toBeNull();
  });

  it('iniciar continua sendo pedido de execucao', () => {
    expect(requestsOwnSiteAction('iniciar auto evolução')).toBe(true);
    expect(requestedOwnSiteToggle('iniciar auto evolução')).toBeNull();
  });
});

describe('Resposta do estado da autoevolucao', () => {
  const base = {
    status: 'checked',
    connection: {},
    action: null,
    operations: { lastRunner: { state: 'idle', recordedAt: '2026-11-22T19:53:02.209Z', runUrl: OLD_RUN } },
  };

  it('a ultima execucao global nao e apresentada como "desta tarefa"', () => {
    const text = formatSelfSiteControlReceipt(base);
    expect(text).not.toContain('Execução desta tarefa');
    expect(text).toContain('última execução global registrada');
    expect(text).toContain(OLD_RUN);
  });

  it('o resultado do pedido atual continua como "desta tarefa"', () => {
    const text = formatSelfSiteControlReceipt({
      ...base,
      action: { status: 'already_requested', candidateId: 'owner-' + 'a'.repeat(32) },
      operations: {
        requestedCandidateId: 'owner-' + 'a'.repeat(32),
        taskOutcome: { state: 'ci_pending', recordedAt: '2026-11-23T16:40:00.000Z', runUrl: LIVE_RUN },
      },
    });
    expect(text).toContain(`Execução desta tarefa: ${LIVE_RUN}`);
  });

  it('mostra o estado AO VIVO do motor no GitHub', () => {
    const text = formatSelfSiteControlReceipt({
      ...base,
      liveRunner: {
        status: 'checked', checkedAt: '2026-11-23T16:45:00.000Z',
        runs: [
          { status: 'in_progress', conclusion: null, createdAt: '2026-11-23T16:37:10Z', event: 'workflow_dispatch', url: LIVE_RUN },
          { status: 'completed', conclusion: 'success', createdAt: '2026-11-22T19:50:00Z', event: 'schedule', url: OLD_RUN },
        ],
      },
    });
    expect(text).toContain('Estado AO VIVO do motor de autoevolução');
    expect(text).toContain(`EM ANDAMENTO agora · iniciada em 2026-11-23T16:37:10Z · pedido manual/chat — ${LIVE_RUN}`);
    expect(text).toContain('concluída com sucesso');
  });

  it('avisa quando nao conseguiu consultar ao vivo, sem inventar', () => {
    const text = formatSelfSiteControlReceipt({ ...base, liveRunner: { status: 'unavailable' } });
    expect(text).toContain('Não consegui consultar agora o estado ao vivo');
    expect(text).not.toContain('EM ANDAMENTO');
  });

  it('o contexto da IA recebe o estado ao vivo e a ordem de nao inventar etapas', () => {
    const source = readFileSync('server/selfEvolution/selfSiteOwnerService.ts', 'utf8');
    expect(source).toContain('[ESTADO AO VIVO DO MOTOR DE AUTOEVOLUCAO NO GITHUB');
    expect(source).toContain("latestWorkflowRuns(\n          'self-evolution-runner.yml'");
    expect(source).toContain('Nao descreva etapas ou progresso que nao constam aqui');
  });
});
