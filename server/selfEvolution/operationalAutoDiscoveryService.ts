import { createHash, randomBytes } from 'node:crypto';
import { adminDb, isFirebaseAdminConfigured } from '../lib/firebaseAdmin.js';
import type { OperationalEvent } from '../observability/operationalTelemetryService.js';
import type { ImprovementCandidate } from './selfEvolutionTypes.js';
import { SelfEvolutionPolicyEngine } from './selfEvolutionPolicyEngine.js';
import { routeFileFor, scheduledJobFor } from './routeFileMap.js';
import { failureCauseFromCode } from './failureCauseClassifier.js';

// Producao: apenas dados medidos; nao inventar problemas na ausencia de telemetria.
const WINDOW_MS = 24 * 60 * 60 * 1000;
const DEDUP_MS = 14 * WINDOW_MS;
const MIN_OBSERVATIONS = 10;
const MIN_FAILURES = 5;
const MIN_ERROR_RATE = 0.25;
// Modo site inteiro: le ate 5000 eventos em paginas e usa limites ajustaveis.
const SITE_WIDE_MAX_EVENTS = 5000;
const SITE_WIDE_PAGE = 1000;

export interface DiscoveryThresholds {
  minObservations: number;
  minFailures: number;
  minErrorRate: number;
}

export const LEGACY_DISCOVERY_THRESHOLDS: DiscoveryThresholds = {
  minObservations: MIN_OBSERVATIONS, minFailures: MIN_FAILURES, minErrorRate: MIN_ERROR_RATE,
};
/** Padrao mais sensivel do modo site inteiro (ajustavel no painel). */
export const DEFAULT_SITE_WIDE_THRESHOLDS: DiscoveryThresholds = {
  minObservations: 4, minFailures: 3, minErrorRate: 0.2,
};

export function sanitizeThresholds(input: unknown): DiscoveryThresholds {
  const source = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const integer = (value: unknown, fallback: number, min: number, max: number) => {
    const number = Number(value);
    return Number.isInteger(number) && number >= min && number <= max ? number : fallback;
  };
  const rate = Number(source.minErrorRate);
  return {
    minObservations: integer(source.minObservations, DEFAULT_SITE_WIDE_THRESHOLDS.minObservations, 1, 1000),
    minFailures: integer(source.minFailures, DEFAULT_SITE_WIDE_THRESHOLDS.minFailures, 1, 1000),
    minErrorRate: Number.isFinite(rate) && rate > 0 && rate <= 1 ? rate : DEFAULT_SITE_WIDE_THRESHOLDS.minErrorRate,
  };
}

export interface DetectionOptions {
  /** true: todas as rotas /api (exceto internas e da propria auto-evolucao). */
  siteWide?: boolean;
  thresholds?: DiscoveryThresholds;
}

// Arquivos existentes no repositorio, mapeados por dominio conhecido.
// A correspondencia indica area de investigacao, NAO causa raiz confirmada.
const HTTP_SCOPES: ReadonlyArray<readonly [string, string]> = [
  ['/api/conversations', 'server/routes/conversationRoutes.ts'],
  ['/api/projects', 'server/routes/projectRoutes.ts'],
  ['/api/tools', 'server/routes/toolRoutes.ts'],
  ['/api/memories', 'server/routes/memoryRoutes.ts'],
  ['/api/site-audits', 'server/routes/siteAuditRoutes.ts'],
  ['/api/site-factory', 'server/routes/siteFactoryRoutes.ts'],
  ['/api/social-search', 'server/routes/socialSearchRoutes.ts'],
  ['/api/ai/media', 'server/routes/mediaRoutes.ts'],
];
const CATEGORY_SCOPES: Readonly<Record<string, string>> = {
  ai: 'server/ai/requestOrchestrator.ts',
  tool: 'server/ai/toolExecutionService.ts',
  job: 'server/ai/durableExecutionService.ts',
};

export interface OperationalProblemPattern {
  category: string;
  operation: string;
  probableFile: string;
  signature: string;
  failureCount: number;
  observationCount: number;
  affectedUsersCount: number;
  errorRate: number;
  eventIds: string[];
}

function eligibleScope(event: OperationalEvent, siteWide = false): { probableFile: string; safeOperation: string } | null {
  if (typeof event.operation !== 'string' ||
      !/^[\w\-.:/ ]{1,100}$/.test(event.operation) ||
      /secret|password|token|credential|api.?key/i.test(event.operation)) {
    return null;
  }

  if (event.category !== 'http') {
    const probableFile = CATEGORY_SCOPES[event.category];
    return probableFile ? { probableFile, safeOperation: event.operation } : null;
  }

  // Erros HTTP 4xx (incluindo falta de login) nao sao defeitos confirmados.
  const pathMatch = event.operation.match(/^(GET|POST|PUT|PATCH|DELETE) (\/api\/[\w/.:\-]+)$/);
  if (siteWide) {
    if (!pathMatch || pathMatch[2].startsWith('/api/internal/') ||
        pathMatch[2].startsWith('/api/admin/self-evolution')) {
      return null;
    }
    const route = routeFileFor(pathMatch[2]);
    if (!route) return null;
    // Agrupa pelo prefixo da rota: nunca copia parametros do caminho.
    return { probableFile: route.file, safeOperation: `${pathMatch[1]} ${route.prefix}` };
  }
  if (!pathMatch || pathMatch[2].includes('/admin/') ||
      pathMatch[2].startsWith('/api/internal/')) {
    return null;
  }
  const path = pathMatch[2];
  const match = HTTP_SCOPES.find(([prefix]) => path === prefix || path.startsWith(`${prefix}/`));
  if (!match) return null;
  // Nunca copiar parametros de caminho HTTP para a fila de melhorias.
  return { probableFile: match[1], safeOperation: `${pathMatch[1]} ${match[0]}` };
}

export function detectRecurringOperationalFailures(
  events: readonly OperationalEvent[],
  nowMs: number = Date.now(),
  options: DetectionOptions = {}
): OperationalProblemPattern[] {
  const siteWide = options.siteWide === true;
  const limits = options.thresholds || (siteWide ? DEFAULT_SITE_WIDE_THRESHOLDS : LEGACY_DISCOVERY_THRESHOLDS);
  const groups = new Map<string, {
    category: string; operation: string; probableFile: string;
    observations: number; failures: number;
    correlationIds: Set<string>; userIds: Set<string>; eventIds: string[];
  }>();

  for (const event of events) {
    if (!Number.isFinite(event.occurredAtMs) ||
        event.occurredAtMs < nowMs - WINDOW_MS || event.occurredAtMs > nowMs ||
        (event.status !== 'success' && event.status !== 'error')) {
      continue;
    }
    const scope = eligibleScope(event, siteWide);
    if (!scope) continue;
    // Causa externa (faturamento, permissao, credencial...) vira aviso, nao tarefa de codigo.
    if (siteWide && event.status === 'error' && failureCauseFromCode(event.failureCause)?.kind === 'external') continue;
    const { probableFile, safeOperation } = scope;

    const isFailure = event.status === 'error' && (
      event.category !== 'http' || /^http_5\d\d$/.test(event.errorCode || '')
    );
    const key = `${event.category}|${safeOperation}|${probableFile}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        category: event.category, operation: safeOperation, probableFile,
        observations: 0, failures: 0, correlationIds: new Set(),
        userIds: new Set(), eventIds: [],
      };
      groups.set(key, group);
    }
    group.observations += 1;
    if (isFailure && typeof event.correlationId === 'string' &&
        event.correlationId !== 'missing-correlation-id') {
      group.failures += 1;
      group.correlationIds.add(event.correlationId);
      if (event.userId) group.userIds.add(event.userId);
      // Persistir apenas IDs de eventos; nunca payload, URL de usuario ou segredo.
      if (typeof event.eventId === 'string' &&
          /^[a-zA-Z0-9-]{8,100}$/.test(event.eventId) &&
          group.eventIds.length < 8) {
        group.eventIds.push(event.eventId);
      }
    }
  }

  return [...groups.values()]
    .filter((g) => g.observations >= limits.minObservations &&
      g.failures >= limits.minFailures &&
      g.correlationIds.size >= limits.minFailures &&
      g.failures / g.observations >= limits.minErrorRate &&
      g.eventIds.length > 0)
    .map((g) => ({
      category: g.category,
      operation: g.operation,
      probableFile: g.probableFile,
      signature: createHash('sha256').update(`${g.category}|${g.operation}|${g.probableFile}`).digest('hex'),
      failureCount: g.failures,
      observationCount: g.observations,
      affectedUsersCount: g.userIds.size,
      errorRate: g.failures / g.observations,
      eventIds: g.eventIds,
    }))
    .sort((a, b) => (b.failureCount * b.errorRate) - (a.failureCount * a.errorRate));
}

/**
 * Tarefas agendadas (cron) com erro de CODIGO comprovado: uma falha ja basta.
 * Falhas sem causa classificada ou com causa externa ficam so como aviso.
 */
export function detectScheduledJobCodeFailures(
  events: readonly OperationalEvent[],
  nowMs: number = Date.now()
): OperationalProblemPattern[] {
  const groups = new Map<string, { label: string; path: string; observations: number; failures: number; eventIds: string[]; correlationIds: Set<string> }>();
  for (const event of events) {
    if (event.category !== 'http' || !Number.isFinite(event.occurredAtMs) ||
        event.occurredAtMs < nowMs - WINDOW_MS || event.occurredAtMs > nowMs) continue;
    const match = typeof event.operation === 'string' ? event.operation.match(/^(GET|POST) (\/api\/internal\/[\w/.:\-]+)$/) : null;
    const job = match ? scheduledJobFor(match[2]) : null;
    if (!job) continue;
    let group = groups.get(job.path);
    if (!group) {
      group = { label: job.label, path: job.path, observations: 0, failures: 0, eventIds: [], correlationIds: new Set() };
      groups.set(job.path, group);
    }
    group.observations += 1;
    if (event.status === 'error' && /^http_5\d\d$/.test(event.errorCode || '') && event.failureCause === 'code_error') {
      group.failures += 1;
      if (typeof event.correlationId === 'string') group.correlationIds.add(event.correlationId);
      if (typeof event.eventId === 'string' && /^[a-zA-Z0-9-]{8,100}$/.test(event.eventId) && group.eventIds.length < 8) {
        group.eventIds.push(event.eventId);
      }
    }
  }
  return [...groups.values()].filter((g) => g.failures >= 1 && g.eventIds.length > 0).map((g) => {
    const probableFile = g.path === '/api/internal/self-evolution/run' ? 'api/index.ts' : 'server/routes/internalRoutes.ts';
    const operation = `JOB ${g.path}`;
    return {
      category: 'job', operation, probableFile,
      signature: createHash('sha256').update(`job|${operation}|${probableFile}`).digest('hex'),
      failureCount: g.failures, observationCount: g.observations, affectedUsersCount: 0,
      errorRate: g.failures / Math.max(1, g.observations), eventIds: g.eventIds,
    };
  });
}

export interface DiscoveryOutcome {
  status: 'no_evidence' | 'created' | 'duplicate' | 'insufficient_data';
  candidateId?: string;
  evidenceCount: number;
}

export interface SiteWideDiscoveryOutcome {
  status: 'no_evidence' | 'created' | 'duplicate' | 'disabled';
  createdCandidateIds: string[];
  patternsFound: number;
  duplicates: number;
  evidenceCount: number;
  truncated: boolean;
  thresholds: DiscoveryThresholds;
}

const TERMINAL_STATES = new Set(['accepted', 'rejected', 'cancelled', 'failed',
  'rolled_back', 'tests_failed', 'ci_failed', 'preview_failed', 'duplicate', 'no_change']);

export class OperationalAutoDiscoveryService {
  /** Limites do modo site inteiro, ajustaveis em self_evolution_config/discovery. */
  static async thresholds(): Promise<DiscoveryThresholds> {
    if (!isFirebaseAdminConfigured()) return { ...DEFAULT_SITE_WIDE_THRESHOLDS };
    try {
      const snapshot = await adminDb.collection('self_evolution_config').doc('discovery').get();
      return sanitizeThresholds(snapshot.exists ? snapshot.data() : {});
    } catch {
      return { ...DEFAULT_SITE_WIDE_THRESHOLDS };
    }
  }

  static async saveThresholds(input: unknown, actorUid: string): Promise<DiscoveryThresholds> {
    const thresholds = sanitizeThresholds(input);
    await adminDb.collection('self_evolution_config').doc('discovery').set({
      ...thresholds, updatedAt: new Date().toISOString(), updatedBy: actorUid,
    }, { merge: true });
    return thresholds;
  }

  /** Le a janela de 24h em paginas (ate 5000 eventos). */
  static async loadRecentEvents(nowMs: number): Promise<{ events: OperationalEvent[]; truncated: boolean }> {
    const events: OperationalEvent[] = [];
    let cursor: number | null = null;
    while (events.length < SITE_WIDE_MAX_EVENTS) {
      let query = adminDb.collection('operational_telemetry_events')
        .where('occurredAtMs', '>=', nowMs - WINDOW_MS)
        .orderBy('occurredAtMs', 'desc');
      if (cursor !== null) query = query.startAfter(cursor);
      const page = await query.limit(SITE_WIDE_PAGE).get();
      const docs = page.docs.map((document) => document.data() as OperationalEvent);
      events.push(...docs);
      if (docs.length < SITE_WIDE_PAGE) return { events, truncated: false };
      cursor = docs[docs.length - 1].occurredAtMs;
    }
    return { events, truncated: true };
  }

  private static candidateFromPattern(pattern: OperationalProblemPattern, now: Date): ImprovementCandidate {
    const nowMs = now.getTime();
    const id = `cand-${nowMs}-${randomBytes(3).toString('hex')}`;
    const level = SelfEvolutionPolicyEngine.classifyRisk([pattern.probableFile]);
    const nowIso = now.toISOString();
    const isJob = pattern.category === 'job';
    return {
      id,
      title: `${isJob ? 'Corrigir tarefa agendada' : 'Investigar falhas recorrentes'}: ${pattern.operation}`.slice(0, 160),
      summary: `${pattern.failureCount} erros em ${pattern.observationCount} eventos ` +
        `(taxa ${(pattern.errorRate * 100).toFixed(1)}%) nas ultimas 24h. ` +
        'A causa raiz ainda precisa ser comprovada pelo agente em testes.',
      evidence: [
        `Fonte: operational_telemetry_events; janela: 24h; grupo: ${pattern.category}/${pattern.operation}`,
        `Falhas: ${pattern.failureCount}; total: ${pattern.observationCount}; taxa: ${pattern.errorRate.toFixed(4)}`,
        ...pattern.eventIds.map((eventId) => `operational_telemetry_events/${eventId}`),
      ],
      frequency: pattern.failureCount,
      affectedUsersCount: pattern.affectedUsersCount,
      severity: isJob || pattern.errorRate >= 0.5 ? 'high' : 'medium',
      confidence: 0.8,
      affectedComponents: [pattern.category, pattern.operation],
      probableFiles: [pattern.probableFile],
      hypothesis: `Existe falha recorrente observada em ${pattern.operation}; causa raiz nao identificada.`,
      expectedBehavior: `A operacao ${pattern.operation} deve concluir sem falhas de servidor recorrentes.`,
      riskLevel: level,
      estimatedCostCredits: 10,
      testPlan: 'Reproduzir os erros a partir dos eventos, adicionar teste de regressao, executar lint, testes e build.',
      rollbackStrategy: 'Reverter o commit e restaurar a ultima versao estavel.',
      duplicates: [],
      requiresApproval: level === 'R2' || level === 'R3',
      state: 'detected',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  /** Cria a tarefa com controle transacional de duplicidade por assinatura. */
  private static async createIfNew(pattern: OperationalProblemPattern, now: Date): Promise<string | null> {
    const nowMs = now.getTime();
    const signatureRef = adminDb.collection('self_evolution_discovery_signatures').doc(pattern.signature);
    const candidate = this.candidateFromPattern(pattern, now);
    const created = await adminDb.runTransaction(async (transaction) => {
      const previous = await transaction.get(signatureRef);
      const lastId = previous.data()?.candidateId;
      if (typeof lastId === 'string' && lastId.length > 0) {
        const priorCandidate = await transaction.get(
          adminDb.collection('self_evolution_candidates').doc(lastId)
        );
        const priorState = priorCandidate.data()?.state;
        if (priorCandidate.exists && !TERMINAL_STATES.has(priorState)) return false;
        const lastCreatedAtMs = Number(previous.data()?.lastCreatedAtMs || 0);
        if (lastCreatedAtMs > nowMs - DEDUP_MS) return false;
      }
      transaction.create(adminDb.collection('self_evolution_candidates').doc(candidate.id), candidate);
      transaction.set(signatureRef, { candidateId: candidate.id, lastCreatedAtMs: nowMs,
        category: pattern.category, operation: pattern.operation });
      return true;
    });
    return created ? candidate.id : null;
  }

  /**
   * Rodada completa: olha o site inteiro e cria uma tarefa para CADA problema
   * de codigo novo (ate maxNew), em vez de parar no primeiro.
   */
  static async discoverAll(
    now: Date = new Date(),
    maxNew = 10,
    preloaded?: { events: OperationalEvent[]; truncated: boolean }
  ): Promise<SiteWideDiscoveryOutcome> {
    if (!isFirebaseAdminConfigured()) {
      throw new Error('Autodescoberta exige Firestore Admin persistente.');
    }
    const thresholds = await this.thresholds();
    if (!(await SelfEvolutionPolicyEngine.isSelfEvolutionEnabledPersisted())) {
      return { status: 'disabled', createdCandidateIds: [], patternsFound: 0, duplicates: 0, evidenceCount: 0, truncated: false, thresholds };
    }
    const nowMs = now.getTime();
    const { events, truncated } = preloaded || await this.loadRecentEvents(nowMs);
    const patterns = [
      ...detectScheduledJobCodeFailures(events, nowMs),
      ...detectRecurringOperationalFailures(events, nowMs, { siteWide: true, thresholds }),
    ];
    const createdCandidateIds: string[] = [];
    let duplicates = 0;
    for (const pattern of patterns) {
      if (createdCandidateIds.length >= Math.max(1, maxNew)) break;
      const id = await this.createIfNew(pattern, now);
      if (id) createdCandidateIds.push(id); else duplicates += 1;
    }
    return {
      status: createdCandidateIds.length ? 'created' : patterns.length ? 'duplicate' : 'no_evidence',
      createdCandidateIds, patternsFound: patterns.length, duplicates,
      evidenceCount: events.length, truncated, thresholds,
    };
  }

  /** Compatibilidade: mesma assinatura de antes, agora olhando o site inteiro. */
  static async discoverOne(now: Date = new Date()): Promise<DiscoveryOutcome> {
    const outcome = await this.discoverAll(now, 1);
    if (outcome.status === 'disabled') return { status: 'no_evidence', evidenceCount: 0 };
    if (outcome.createdCandidateIds.length) {
      return { status: 'created', candidateId: outcome.createdCandidateIds[0], evidenceCount: outcome.evidenceCount };
    }
    return { status: outcome.status === 'duplicate' ? 'duplicate' : 'no_evidence', evidenceCount: outcome.evidenceCount };
  }
}
