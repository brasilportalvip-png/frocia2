import { describe, expect, it } from 'vitest';
import { SelfEvolutionPolicyEngine } from '../server/selfEvolution/selfEvolutionPolicyEngine.js';
import { requiredCommitteeRoles } from '../server/selfEvolution/committeeReviewPolicy.js';

const risk = (...files: string[]) => SelfEvolutionPolicyEngine.classifyRisk(files);

describe('Classificacao de risco da auto-evolucao', () => {
  it('pagamentos, carteira e webhook (server.ts) exigem comite completo', () => {
    expect(risk('server.ts')).toBe('R2');
    expect(requiredCommitteeRoles(risk('server.ts')).length).toBeGreaterThan(3);
  });

  it('nucleo critico do servidor nunca fica em risco minimo', () => {
    for (const file of [
      'api/index.ts', 'server/middlewares/operationalTelemetry.ts', 'server/lib/firebaseAdmin.ts',
      'server/security/securityEventService.ts', 'server/observability/operationalTelemetryService.ts',
      'server/selfSite/codeIndex.ts', 'server/types.ts', 'scripts/self-evolution-runner.ts',
      'shared/advancedAgentCatalog.ts', 'package.json', 'package-lock.json', 'firestore.indexes.json',
    ]) {
      expect([file, risk(file)]).toEqual([file, 'R2']);
    }
  });

  it('as regras da propria auto-evolucao sao R3', () => {
    expect(risk('server/selfEvolution/committeeGateService.ts')).toBe('R3');
    expect(risk('server/selfEvolution/releaseDecisionService.ts')).toBe('R3');
    expect(risk('src/App.tsx', 'server/selfEvolution/selfEvolutionOrchestrator.ts')).toBe('R3');
  });

  it('nao confunde prefixos parecidos e mantem telas como R1', () => {
    expect(risk('server.tsx.md')).toBe('R1');
    expect(risk('src/components/Header.tsx')).toBe('R1');
    expect(risk('docs/guia.md')).toBe('R1');
    expect(risk('tests/algum.test.ts')).toBe('R0');
  });

  it('arquivos protegidos continuam R3', () => {
    expect(risk('server/middlewares/requireAuth.ts')).toBe('R3');
    expect(risk('vercel.json')).toBe('R3');
  });
});
