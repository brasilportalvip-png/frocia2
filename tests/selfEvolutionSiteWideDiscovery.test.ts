import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  InMemoryOperationalTelemetryRepository,
  OperationalTelemetryService,
  type OperationalEvent,
} from '../server/observability/operationalTelemetryService.js';
import { setOperationalTelemetryServiceForTests } from '../server/observability/operationalTelemetryRuntime.js';
import { operationalTelemetryMiddleware, normalizeTelemetryPath } from '../server/middlewares/operationalTelemetry.js';
import { API_ROUTE_FILES, routeFileFor, scheduledJobFor } from '../server/selfEvolution/routeFileMap.js';
import { classifyFailureCause, failureCauseFromCode, noteFailureCause } from '../server/selfEvolution/failureCauseClassifier.js';
import {
  detectRecurringOperationalFailures,
  detectScheduledJobCodeFailures,
  sanitizeThresholds,
  DEFAULT_SITE_WIDE_THRESHOLDS,
} from '../server/selfEvolution/operationalAutoDiscoveryService.js';
import { buildSiteNotices } from '../server/selfEvolution/siteNoticeService.js';

const NOW = Date.parse('2026-11-23T15:00:00.000Z');

function event(index: number, status: 'success' | 'error', options: Partial<OperationalEvent> = {}): OperationalEvent {
  return {
    eventId: `event-${String(index).padStart(6, '0')}`,
    category: 'http',
    operation: 'POST /api/ai/chat',
    resource: '/api/ai/chat',
    status,
    correlationId: `corr-${index}`,
    errorCode: status === 'error' ? 'http_500' : null,
    occurredAt: new Date(NOW - 60_000).toISOString(),
    occurredAtMs: NOW - 60_000,
    ...options,
  } as OperationalEvent;
}

// Erro real visto no log da Vercel em 23/11/2026 (backup das 03:00).
const BILLING_ERROR = Object.assign(new Error('The billing account for the owning project is disabled in state absent'), {
  code: 403,
  errors: [{ message: 'The billing account for the owning project is disabled in state absent', reason: 'accountDisabled' }],
});

describe('Mapa de rotas do site inteiro', () => {
  it('cobre todo prefixo /api montado ou declarado em server.ts', () => {
    const source = readFileSync('server.ts', 'utf8');
    const mounted = [...source.matchAll(/app\.use\(\s*'(\/api\/[^']+)'\s*,\s*(?:requireFeatureFlag\([^)]*\)\s*,\s*)?\w+Router/g)].map((match) => match[1]);
    const multiline = [...source.matchAll(/app\.use\(\s*\n\s*'(\/api\/[^']+)'/g)].map((match) => match[1]);
    const declared = [...source.matchAll(/app\.(?:get|post|put|patch|delete)\('(\/api\/[^']+)'/g)].map((match) => match[1].replace(/\/:[^/]+/g, ''));
    const all = [...new Set([...mounted, ...multiline, ...declared])];
    expect(all.length).toBeGreaterThan(20);
    const missing = all.filter((path) => !routeFileFor(path));
    expect(missing).toEqual([]);
  });

  it('aponta para arquivos que existem no repositorio', () => {
    for (const [, file] of API_ROUTE_FILES) {
      expect(() => readFileSync(file, 'utf8')).not.toThrow();
    }
  });

  it('escolhe o prefixo mais especifico e reconhece tarefas agendadas', () => {
    expect(routeFileFor('/api/ai/media/generate')?.file).toBe('server/routes/mediaRoutes.ts');
    expect(routeFileFor('/api/ai/chat')?.file).toBe('server/routes/aiRoutes.ts');
    expect(routeFileFor('/api/payments/checkout')?.file).toBe('server.ts');
    expect(routeFileFor('/api/aix')).toBeNull();
    expect(scheduledJobFor('/api/internal/backups/run')?.label).toMatch(/Backup/);
  });
});

describe('Telemetria grava o caminho completo', () => {
  it('registra /api/internal/backups/run mesmo depois que o Express corta o prefixo', async () => {
    const repository = new InMemoryOperationalTelemetryRepository();
    setOperationalTelemetryServiceForTests(new OperationalTelemetryService(repository));
    try {
      const listeners: Array<() => void> = [];
      const req = { path: '/api/internal/backups/run', originalUrl: '/api/internal/backups/run?x=1', method: 'get', correlationId: 'corr-backup-1' } as any;
      const res = { statusCode: 500, locals: {}, once: (_name: string, listener: () => void) => listeners.push(listener) } as any;
      operationalTelemetryMiddleware(req, res, () => undefined);
      // O router montado reescreve o caminho antes da resposta terminar.
      req.path = '/backups/run';
      req.originalUrl = '/api/internal/backups/run?x=1';
      noteFailureCause(res, BILLING_ERROR);
      listeners.forEach((listener) => listener());
      await new Promise((resolve) => setTimeout(resolve, 0));
      const [recorded] = await repository.query({ sinceMs: 0, untilMs: Date.now() + 1000, limit: 10 });
      expect(recorded.operation).toBe('GET /api/internal/backups/run');
      expect(recorded.errorCode).toBe('http_500');
      expect(recorded.failureCause).toBe('billing_disabled');
    } finally {
      setOperationalTelemetryServiceForTests(null);
    }
  });

  it('normaliza identificadores do caminho', () => {
    expect(normalizeTelemetryPath('/api/payments/123?token=a')).toBe('/api/payments/:id');
  });
});

describe('Classificacao da causa da falha', () => {
  it('reconhece faturamento desativado como causa externa', () => {
    const cause = classifyFailureCause(BILLING_ERROR);
    expect(cause.kind).toBe('external');
    expect(cause.code).toBe('billing_disabled');
    expect(cause.instruction).toMatch(/Blaze/);
  });

  it('trata erro comum de programacao como codigo e nunca devolve a mensagem original', () => {
    const cause = classifyFailureCause(new TypeError("Cannot read properties of undefined (reading 'uid')"));
    expect(cause).toMatchObject({ kind: 'code', code: 'code_error' });
    expect(JSON.stringify(cause)).not.toContain('uid');
  });

  it('reconhece credencial, permissao, cota e rede', () => {
    expect(classifyFailureCause(new Error('invalid_grant: account not found')).code).toBe('credentials_invalid');
    expect(classifyFailureCause(new Error('7 PERMISSION_DENIED: Missing or insufficient permissions')).code).toBe('permission_denied');
    expect(classifyFailureCause(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded')).code).toBe('quota_exceeded');
    expect(classifyFailureCause(Object.assign(new Error('getaddrinfo ENOTFOUND api.github.com'), { code: 'ENOTFOUND' })).code).toBe('network_unavailable');
    expect(failureCauseFromCode('codigo-inventado')).toBeNull();
  });
});

describe('Deteccao no site inteiro', () => {
  const failing = Array.from({ length: 6 }, (_, index) => event(index, index < 4 ? 'error' : 'success'));

  it('encontra falhas em rotas que o modo antigo ignorava (ex.: chat da IA)', () => {
    expect(detectRecurringOperationalFailures(failing, NOW)).toHaveLength(0);
    const patterns = detectRecurringOperationalFailures(failing, NOW, { siteWide: true });
    expect(patterns).toHaveLength(1);
    expect(patterns[0]).toMatchObject({ operation: 'POST /api/ai', probableFile: 'server/routes/aiRoutes.ts', failureCount: 4 });
  });

  it('nao cria tarefa de codigo quando a causa e externa', () => {
    const external = failing.map((item) => (item.status === 'error' ? { ...item, failureCause: 'billing_disabled' } : item));
    expect(detectRecurringOperationalFailures(external, NOW, { siteWide: true })).toHaveLength(0);
  });

  it('nao vigia as rotas da propria auto-evolucao nem as internas no detector de rotas', () => {
    const own = failing.map((item) => ({ ...item, operation: 'GET /api/admin/self-evolution/status' }));
    const internal = failing.map((item) => ({ ...item, operation: 'GET /api/internal/backups/run' }));
    expect(detectRecurringOperationalFailures(own, NOW, { siteWide: true })).toHaveLength(0);
    expect(detectRecurringOperationalFailures(internal, NOW, { siteWide: true })).toHaveLength(0);
  });

  it('respeita os limites ajustaveis e os sanitiza', () => {
    const strict = { minObservations: 50, minFailures: 3, minErrorRate: 0.2 };
    expect(detectRecurringOperationalFailures(failing, NOW, { siteWide: true, thresholds: strict })).toHaveLength(0);
    expect(sanitizeThresholds({ minObservations: -1, minFailures: 'x', minErrorRate: 5 })).toEqual(DEFAULT_SITE_WIDE_THRESHOLDS);
    expect(sanitizeThresholds({ minObservations: 2, minFailures: 1, minErrorRate: 0.1 })).toEqual({ minObservations: 2, minFailures: 1, minErrorRate: 0.1 });
  });

  it('tarefa agendada com erro de codigo vira tarefa ja na primeira falha; causa externa nao', () => {
    const job = event(1, 'error', { operation: 'GET /api/internal/backups/run', failureCause: 'code_error' });
    const [pattern] = detectScheduledJobCodeFailures([job], NOW);
    expect(pattern).toMatchObject({ category: 'job', probableFile: 'server/routes/internalRoutes.ts', failureCount: 1 });
    expect(detectScheduledJobCodeFailures([{ ...job, failureCause: 'billing_disabled' }], NOW)).toHaveLength(0);
  });
});

describe('Avisos para o administrador', () => {
  it('o backup sem faturamento vira aviso critico com a instrucao certa', () => {
    const backup = event(1, 'error', { operation: 'GET /api/internal/backups/run', failureCause: 'billing_disabled' });
    const [notice] = buildSiteNotices({ events: [backup, { ...backup, eventId: 'event-000002', correlationId: 'c2' }], nowMs: NOW });
    expect(notice).toMatchObject({ kind: 'scheduled_job', severity: 'critical', causeCode: 'billing_disabled', occurrences: 2 });
    expect(notice.instruction).toMatch(/Blaze/);
    expect(notice.id).toMatch(/^notice-[a-f0-9]{32}$/);
  });

  it('segredo do cron recusado, causa externa em rota comum, CI reprovado e deploy atrasado', () => {
    const notices = buildSiteNotices({
      events: [
        event(1, 'error', { operation: 'GET /api/internal/backups/run', errorCode: 'http_401' }),
        event(2, 'error', { failureCause: 'quota_exceeded' }),
        event(3, 'error', { errorCode: 'http_401' }),
      ],
      nowMs: NOW,
      latestMainCi: { status: 'completed', conclusion: 'failure', headSha: 'b'.repeat(40), createdAt: new Date(NOW - 3_600_000).toISOString(), url: 'https://github.com/x/y/actions/runs/1' },
      deployedSha: 'a'.repeat(40),
      mainSha: 'b'.repeat(40),
    });
    const kinds = notices.map((item) => `${item.kind}:${item.causeCode}`).sort();
    expect(kinds).toEqual(['ci:ci_failure', 'deploy:deploy_behind_main', 'external:quota_exceeded', 'scheduled_job:cron_secret_rejected']);
  });

  it('nao acusa deploy atrasado logo apos um merge', () => {
    const notices = buildSiteNotices({
      events: [], nowMs: NOW,
      latestMainCi: { status: 'completed', conclusion: 'success', headSha: 'b'.repeat(40), createdAt: new Date(NOW - 5 * 60_000).toISOString(), url: '' },
      deployedSha: 'a'.repeat(40), mainSha: 'b'.repeat(40),
    });
    expect(notices).toEqual([]);
  });
});

describe('Ciclo agendado e painel', () => {
  it('roda 2 vezes ao dia e processa varias tarefas com limite de tempo', () => {
    const vercel = JSON.parse(readFileSync('vercel.json', 'utf8')) as { crons: Array<{ path: string; schedule: string }> };
    expect(vercel.crons.find((cron) => cron.path === '/api/internal/self-evolution/run')?.schedule).toBe('0 12,21 * * *');
    const cron = readFileSync('api/index.ts', 'utf8');
    expect(cron).toContain('SiteWideSweepService.run(');
    expect(cron).toContain('MAX_CANDIDATES_PER_RUN');
    expect(cron).toContain('START_NEW_CANDIDATE_UNTIL_MS');
    expect(cron).toMatch(/export\s+const\s+maxDuration\s*=\s*300/);
  });

  it('o executor do GitHub registra todos os problemas da rodada', () => {
    expect(readFileSync('scripts/self-evolution-runner.ts', 'utf8')).toContain('discoverAll(new Date(), 10)');
  });

  it('o painel mostra avisos e permite varrer o site agora', () => {
    const dashboard = readFileSync('src/components/self-evolution/SelfEvolutionDashboard.tsx', 'utf8');
    expect(dashboard).toContain('<SiteSweepPanel');
    const routes = readFileSync('server/routes/selfEvolutionRoutes.ts', 'utf8');
    for (const path of ["'/notices'", "'/notices/:id/resolve'", "'/discovery/config'", "'/sweep/run'"]) {
      expect(routes).toContain(path);
    }
  });
});
