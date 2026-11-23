import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { getApp } from '../server.js';
import { adminDb, isFirebaseAdminConfigured } from '../server/lib/firebaseAdmin.js';
import type { ImprovementCandidate } from '../server/selfEvolution/selfEvolutionTypes.js';
import { SelfEvolutionOrchestrator } from '../server/selfEvolution/selfEvolutionOrchestrator.js';
import { SelfEvolutionPolicyEngine } from '../server/selfEvolution/selfEvolutionPolicyEngine.js';
import { SiteWideSweepService } from '../server/selfEvolution/siteWideSweepService.js';
import { recordOperationalEventBestEffort } from '../server/observability/operationalTelemetryRuntime.js';
import { classifyFailureCause } from '../server/selfEvolution/failureCauseClassifier.js';

// Mantem o limite atual da API. A Vercel pode encerrar execucoes mais longas.
export const maxDuration = 300;

const CRON_PATH = 'internal/self-evolution/run';

// Nao reexecutar candidatos ja finalizados ou com erro que exige diagnostico.
// Rodada completa: processa varios candidatos enquanto houver tempo
// (maxDuration 300 s); cada um tem lock proprio contra execucao concorrente.
const MAX_CANDIDATES_PER_RUN = 5;
const START_NEW_CANDIDATE_UNTIL_MS = 150_000;
const RESUMABLE_STATES = new Set([
  'detected',
  'triaged',
  'awaiting_work_approval',
  'approved_for_work',
  'pull_request_opened',
  'ci_pending',
  'ci_passed',
  'preview_deployed',
  'awaiting_release_approval',
]);

function validCronAuthorization(header: string | undefined): boolean {
  const secret = process.env.CRON_SECRET;
  // Nao habilitar a rota sem segredo forte explicitamente configurado.
  if (!secret || secret.length < 32 || !header?.startsWith('Bearer ')) {
    return false;
  }

  const provided = header.slice('Bearer '.length);
  const expectedDigest = createHash('sha256').update(secret).digest();
  const providedDigest = createHash('sha256').update(provided).digest();
  return timingSafeEqual(expectedDigest, providedDigest);
}

async function runScheduledSelfEvolution(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'no-store');

  const startedAt = Date.now();

  console.info('[self-evolution-cron] INICIO', {
    data: new Date().toISOString(),
    metodo: req.method,
  });

  res.once('finish', () => {
    console.info('[self-evolution-cron] FIM', {
      status: res.statusCode,
      duracaoMs: Date.now() - startedAt,
    });
  });

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Metodo nao permitido.' });
  }

  if (!process.env.CRON_SECRET || process.env.CRON_SECRET.length < 32) {
    return res.status(503).json({ error: 'CRON_SECRET nao configurado corretamente.' });
  }

  if (!validCronAuthorization(req.headers.authorization)) {
    return res.status(401).json({ error: 'Nao autorizado.' });
  }

  // O agendador nao deve executar a partir de deployments de preview.
  if (process.env.VERCEL_ENV !== 'production') {
    return res.status(403).json({ error: 'Execucao permitida apenas em producao.' });
  }

  // Sem Firestore duravel nao existe fila segura para um job automatico.
  if (!isFirebaseAdminConfigured()) {
    return res.status(503).json({ error: 'Firestore Admin nao configurado.' });
  }

  const recordCron = (status: 'success' | 'error', error?: unknown) => recordOperationalEventBestEffort({
    category: 'http',
    operation: `GET /api/${CRON_PATH}`,
    resource: `/api/${CRON_PATH}`,
    status,
    correlationId: `self-evolution-cron-${randomUUID()}`,
    durationMs: Date.now() - startedAt,
    errorCode: status === 'error' ? 'http_503' : null,
    failureCause: status === 'error' ? classifyFailureCause(error).code : null,
    occurredAt: new Date().toISOString(),
  });

  try {
    // 1) Rodada completa: olha o site inteiro, cria uma tarefa para cada erro
    //    de codigo e atualiza os avisos (mesmo com a correcao pausada).
    let sweep: unknown;
    let createdThisRun = new Set<string>();
    try {
      const result = await SiteWideSweepService.run(new Date(), 10);
      sweep = result;
      if ('createdCandidateIds' in result.discovery) {
        createdThisRun = new Set(result.discovery.createdCandidateIds);
      }
    } catch (error) {
      console.error('[self-evolution-cron] Falha na rodada completa:', error);
      sweep = { status: 'failed', cause: classifyFailureCause(error).code };
    }

    if (!(await SelfEvolutionPolicyEngine.isSelfEvolutionEnabledPersisted())) {
      await recordCron('success');
      return res.status(200).json({ status: 'disabled', processed: 0, sweep });
    }

    // 2) Retoma/processa as tarefas pendentes, da mais antiga para a mais nova.
    //    Consulta direto o Firestore: erros nao devem ser mascarados por fallback em memoria.
    //    Tarefas criadas nesta mesma rodada ficam para a proxima (nao executa codigo recem-detectado).
    const snapshot = await adminDb.collection('self_evolution_candidates')
      .orderBy('createdAt', 'desc')
      .limit(100)
      .get();
    const queue = snapshot.docs
      .map((doc) => ({ ...(doc.data() as ImprovementCandidate), id: doc.id }))
      .filter((item) => RESUMABLE_STATES.has(item.state) && !createdThisRun.has(item.id))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    const results: Array<{ candidateId: string; state?: string; message?: string; error?: string }> = [];
    for (const candidate of queue) {
      if (results.length >= MAX_CANDIDATES_PER_RUN) break;
      if (Date.now() - startedAt > START_NEW_CANDIDATE_UNTIL_MS) break;
      // Identidade unica por tentativa: protege contra duas execucoes simultaneas.
      const actor = `self-evolution-cron-${randomUUID()}`;
      try {
        const result = await SelfEvolutionOrchestrator.processCandidateLifecycle(candidate.id, actor);
        results.push({ candidateId: candidate.id, state: result.state, message: result.message });
      } catch (error) {
        console.error('[self-evolution-cron] Falha ao processar tarefa:', candidate.id, error);
        results.push({ candidateId: candidate.id, error: classifyFailureCause(error).code });
      }
    }

    await recordCron('success');
    return res.status(200).json({
      status: results.length ? 'processed' : 'idle',
      processed: results.length,
      pending: Math.max(0, queue.length - results.length),
      candidateId: results[0]?.candidateId,
      result: results[0],
      results,
      sweep,
      processedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[self-evolution-cron] Falha na execucao:', error);
    await recordCron('error', error);
    return res.status(503).json({
      error: 'Nao foi possivel concluir o ciclo de autoevolucao.',
      cause: classifyFailureCause(error).code,
    });
  }
}

export default async function handler(
  req: Request,
  res: Response
) {
  const forwardedPath = req.query.__path;

  // O rewrite /api/:path* aponta para esta funcao. Intercepta so o cron.
  if (forwardedPath === CRON_PATH) {
    return runScheduledSelfEvolution(req, res);
  }

  if (typeof forwardedPath === 'string') {
    const query = new URLSearchParams();

    for (const [key, value] of Object.entries(req.query)) {
      if (key === '__path') continue;

      if (Array.isArray(value)) {
        for (const item of value) {
          query.append(key, String(item));
        }
      } else if (value !== undefined) {
        query.append(key, String(value));
      }
    }

    const queryString = query.toString();
    req.url = `/api/${forwardedPath}${queryString ? `?${queryString}` : ''}`;
  }

  const app = await getApp();
  return app(req, res);
}
