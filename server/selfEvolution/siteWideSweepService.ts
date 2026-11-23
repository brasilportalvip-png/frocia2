import { isFirebaseAdminConfigured } from '../lib/firebaseAdmin.js';
import { resolveGithubCommitSha, COMMIT_SHA_PATTERN } from '../services/githubSiteImportService.js';
import { GithubAutomationService } from './githubAutomationService.js';
import { OperationalAutoDiscoveryService, type SiteWideDiscoveryOutcome } from './operationalAutoDiscoveryService.js';
import { SelfEvolutionPolicyEngine } from './selfEvolutionPolicyEngine.js';
import { buildSiteNotices, SiteNoticeService, type CiSnapshot } from './siteNoticeService.js';

export interface SiteWideSweepResult {
  discovery: SiteWideDiscoveryOutcome | { status: 'failed'; message: string };
  notices: { open: number; resolved: number; created: number } | { status: 'failed'; message: string };
  ci: CiSnapshot | null;
  limitations: string[];
}

function failure(error: unknown): { status: 'failed'; message: string } {
  return { status: 'failed', message: error instanceof Error ? error.message.slice(0, 300) : 'erro desconhecido' };
}

/**
 * Rodada completa da auto-evolucao: olha o site inteiro, cria uma tarefa para
 * cada erro de codigo novo e atualiza os avisos (causas externas, tarefas
 * agendadas, CI e deploy). Cada parte falha sozinha sem derrubar as outras.
 */
export class SiteWideSweepService {
  static async run(now: Date = new Date(), maxNewCandidates = 10): Promise<SiteWideSweepResult> {
    const limitations: string[] = [];
    if (!isFirebaseAdminConfigured()) {
      throw new Error('Rodada completa exige Firestore Admin persistente.');
    }

    const owner = (process.env.GITHUB_OWNER || 'brasilportalvip-png').trim();
    const repo = (process.env.GITHUB_REPO || 'frocia2').trim();
    const branch = (process.env.GITHUB_BASE_BRANCH || 'main').trim();

    let ci: CiSnapshot | null = null;
    try {
      const runs = await GithubAutomationService.latestWorkflowRuns('ci.yml', branch, 5);
      ci = runs.find((run) => run.status === 'completed') || null;
    } catch (error) {
      limitations.push(`CI indisponivel: ${failure(error).message}`);
    }
    let mainSha: string | null = null;
    try {
      mainSha = await resolveGithubCommitSha(owner, repo, branch);
    } catch (error) {
      limitations.push(`Commit da main indisponivel: ${failure(error).message}`);
    }
    const deployedRaw = (process.env.VERCEL_GIT_COMMIT_SHA || '').trim().toLowerCase();
    const deployedSha = COMMIT_SHA_PATTERN.test(deployedRaw) ? deployedRaw : null;
    if (!deployedSha) limitations.push('VERCEL_GIT_COMMIT_SHA ausente: comparacao de deploy desativada.');

    let loaded: Awaited<ReturnType<typeof OperationalAutoDiscoveryService.loadRecentEvents>>;
    try {
      loaded = await OperationalAutoDiscoveryService.loadRecentEvents(now.getTime());
    } catch (error) {
      const message = failure(error);
      return { discovery: message, notices: message, ci, limitations: [...limitations, 'Telemetria indisponivel.'] };
    }
    const events = loaded.events;

    let discovery: SiteWideSweepResult['discovery'];
    try {
      discovery = await OperationalAutoDiscoveryService.discoverAll(now, maxNewCandidates, loaded);
    } catch (error) {
      discovery = failure(error);
    }

    let notices: SiteWideSweepResult['notices'];
    try {
      // Avisos funcionam mesmo com a correcao automatica pausada: so informam.
      const drafts = buildSiteNotices({ events, nowMs: now.getTime(), latestMainCi: ci, deployedSha, mainSha });
      notices = await SiteNoticeService.sync(drafts, now);
    } catch (error) {
      notices = failure(error);
    }

    if (!(await SelfEvolutionPolicyEngine.isSelfEvolutionEnabledPersisted())) {
      limitations.push('Correcao automatica pausada (SELF_EVOLUTION_ENABLED ou parada no painel). Apenas avisos foram atualizados.');
    }
    return { discovery, notices, ci, limitations };
  }
}
