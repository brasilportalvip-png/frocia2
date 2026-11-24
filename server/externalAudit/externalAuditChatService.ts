import { adminDb, getMediaStorageBucket, isFirebaseAdminConfigured } from '../lib/firebaseAdmin.js';
import { GithubAutomationService } from '../selfEvolution/githubAutomationService.js';
import type { ExecutionParams } from '../ai/types/ai.js';
import {
  EXTERNAL_AUDIT_WORKFLOW,
  ExternalAuditError,
  ExternalAuditService,
  parseGithubRepoUrl,
  type BucketLike,
  type DbLike,
  type ExternalAuditDoc,
} from './externalAuditService.js';
import { resolveRepositoryWriteApi } from './githubPullRequest.js';
import {
  auditRequestUrls,
  githubUrlsIn,
  isAuditFollowUp,
  isAuditStatusQuestion,
  isMergeOkCommand,
  isOpenPullRequestCommand,
  isZipAuditRequest,
} from '../../shared/externalAuditIntent.js';
import { formatAuditStarted } from './externalAuditMessages.js';

/**
 * A auditoria de projetos externos acontece na conversa (somente administrador):
 * "faça uma auditoria completa em <link>", "merge ok", "abra o PR", "como está a auditoria?".
 * Mensagens que não são sobre isso seguem para o chat normal (retorna null).
 */
export async function externalAuditReply(service: ExternalAuditService, params: {
  role?: string; uid: string; tenantId: string; conversationId?: string | null; prompt: string; hasAttachments: boolean;
}): Promise<string | null> {
  if (params.role !== 'admin' || !params.conversationId || params.hasAttachments) return null;
  const prompt = params.prompt.trim();
  const conversationId = params.conversationId;
  const urls = githubUrlsIn(prompt);
  // Sem nenhum sinal de auditoria, nem consulta o banco: a mensagem segue para o chat normal.
  const followUp = isAuditFollowUp(prompt);
  if (!urls.length && !followUp && !isMergeOkCommand(prompt) && !isOpenPullRequestCommand(prompt) && !isAuditStatusQuestion(prompt) &&
      !(auditRequestUrls(prompt) && isZipAuditRequest(prompt))) return null;
  const audits = () => service.forConversation(params.uid, conversationId);

  // "merge ok" → confere no GitHub o PR aberto nesta conversa.
  if (isMergeOkCommand(prompt)) {
    const target = (await audits()).find(a => a.pr?.url && a.merge?.status !== 'merged');
    if (!target) return null;
    const merge = await service.verifyMerge(target);
    if (merge.status === 'merged') return `✅ **Confirmado no GitHub:** o Pull Request #${merge.number} de **${target.label}** foi mesclado${merge.mergedAt ? ` em ${new Date(merge.mergedAt).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}` : ''}. As correções da auditoria estão no código.`;
    if (merge.status === 'open') return `Ainda não: o Pull Request #${merge.number} continua **aberto** (${merge.url}). Falta clicar em **Merge pull request**. Depois me diga "merge ok" de novo.`;
    if (merge.status === 'closed') return `O Pull Request #${merge.number} foi **fechado sem merge** (${merge.url}). As correções não entraram no código.`;
    return `Não encontrei no GitHub o Pull Request da branch \`${target.result?.branch}\`. Ele pode ter sido apagado.`;
  }

  // "abra o PR" (ou o link do repositório para o PR de um ZIP).
  const waitingPr = (await audits()).find(a => a.status === 'completed' && a.result?.changedFiles.length && !a.pr?.url);
  if (waitingPr && (isOpenPullRequestCommand(prompt) || (urls.length && waitingPr.source.type === 'zip' && !waitingPr.target))) {
    let doc: ExternalAuditDoc = waitingPr;
    const repo = urls.length ? parseGithubRepoUrl(urls[0]) : null;
    if (repo && doc.source.type === 'zip') doc = await service.setTarget(doc, { owner: repo.owner, repo: repo.repo, url: repo.url });
    const pr = await service.openPullRequest(doc);
    if (pr.url) return `✅ **Abri o Pull Request #${pr.number}:** ${pr.url}\n\nConfira, clique em **Merge** e me diga **"merge ok"**.`;
    return `⚠️ Não consegui abrir o Pull Request: ${pr.error}`;
  }

  // "ok" / "e aí?" enquanto a auditoria anda: responde o andamento real (o chat comum não sabe dele).
  if (followUp) {
    const active = (await audits()).find(a => a.status === 'queued' || a.status === 'running');
    if (!active) return null;
    return auditProgressText(active, service.now());
  }

  // "como está a auditoria?"
  if (isAuditStatusQuestion(prompt)) {
    const latest = (await audits())[0];
    if (!latest) return null;
    if (latest.status === 'queued' || latest.status === 'running') return auditProgressText(latest, service.now());
    if (latest.status === 'failed') return `A auditoria de **${latest.label}** parou: ${latest.error || 'erro no executor'}. Mande o pedido de novo para eu refazer.`;
    return latest.pr?.url
      ? `A auditoria de **${latest.label}** terminou. Pull Request: ${latest.pr.url}${latest.merge?.status === 'merged' ? ' (já mesclado ✅)' : ' — falta o seu Merge.'}`
      : `A auditoria de **${latest.label}** terminou${latest.result?.changedFiles.length ? `, mas o PR não abriu: ${latest.pr?.error || 'diga "abra o PR"'}` : ' sem correções automáticas'}.`;
  }

  // Novo pedido: ZIP enviado antes ou link público do GitHub.
  const request = auditRequestUrls(prompt);
  if (!request) return null;
  const zip = isZipAuditRequest(prompt) ? await service.pendingZip(params.uid) : null;
  let created: ExternalAuditDoc;
  if (zip) {
    const target = request.urls[0] ? parseGithubRepoUrl(request.urls[0]) : null;
    created = await service.create({ uid: params.uid, tenantId: params.tenantId, conversationId,
      source: { type: 'zip', ...zip }, target: target ? { owner: target.owner, repo: target.repo, url: target.url } : null });
  } else {
    const repo = request.sourceUrl ? parseGithubRepoUrl(request.sourceUrl) : null;
    if (!repo) return null;
    const running = (await audits()).find(a => (a.status === 'queued' || a.status === 'running') && a.source.type === 'github' && a.source.owner === repo.owner && a.source.repo === repo.repo);
    if (running) return `A auditoria de **${running.label}** já está ${running.status === 'running' ? 'rodando' : 'na fila'} nesta conversa. Vou escrevendo o andamento aqui.`;
    created = await service.create({ uid: params.uid, tenantId: params.tenantId, conversationId,
      source: { type: 'github', owner: repo.owner, repo: repo.repo, ref: repo.ref, url: repo.url }, target: null });
  }
  const started = formatAuditStarted(created.label, Boolean(created.dispatch?.success), created.dispatch?.message || '');
  return created.source.type === 'zip' && !created.target
    ? `${started}\n\nComo veio em ZIP, no fim vou precisar do link do repositório no GitHub para abrir o PR (pode mandar já ou quando eu terminar).`
    : started;
}

/** Andamento real de uma auditoria que ainda não terminou. */
export function auditProgressText(audit: ExternalAuditDoc, now: number): string {
  const minutes = Math.max(0, Math.round((now - audit.createdAt) / 60_000));
  const since = minutes < 1 ? 'agora há pouco' : `há ${minutes} min`;
  if (audit.status === 'queued') {
    const late = minutes >= 10;
    return `A auditoria de **${audit.label}** foi pedida ${since} e está na fila do executor${audit.dispatch?.success ? ' (já acionado no GitHub Actions)' : ''}. ` +
      (late ? 'Ainda não começou: se o disparo não pegou, o executor roda sozinho de hora em hora e eu escrevo aqui quando começar.'
        : 'Primeiro o GitHub Actions monta o executor isolado (leva alguns minutos); quando ele baixar o projeto, eu escrevo aqui.');
  }
  return `A auditoria de **${audit.label}** está rodando (pedida ${since}). ` +
    (audit.messageCount ? `Já escrevi ${audit.messageCount} atualização(ões) acima; ` : 'O executor já pegou o pedido; ') +
    'as próximas etapas aparecem aqui sozinhas. Instalar, testar e corrigir um projeto inteiro costuma levar de 10 a 40 minutos.';
}

let shared: ExternalAuditService | null = null;
export function externalAuditService(): ExternalAuditService {
  if (!isFirebaseAdminConfigured()) throw new ExternalAuditError('database_unavailable', 'Banco de dados indisponível no servidor.', 503);
  shared ||= new ExternalAuditService({
    db: adminDb as unknown as DbLike,
    bucket: async () => (await getMediaStorageBucket()) as unknown as BucketLike,
    dispatch: () => GithubAutomationService.dispatchWorkflow(EXTERNAL_AUDIT_WORKFLOW, process.env.GITHUB_BASE_BRANCH || 'main'),
    writeApi: (owner, repo) => resolveRepositoryWriteApi(owner, repo),
  });
  return shared;
}

/** Ponto de entrada usado pelo chat (mesmo formato das respostas operacionais). */
export class ExternalAuditChatService {
  static async respond(params: ExecutionParams) {
    if (params.trustedUserRole !== 'admin' || !params.conversationId || !isFirebaseAdminConfigured()) return null;
    const tenantId = params.tenantId || `user:${params.userId}`;
    let text: string | null;
    let service: ExternalAuditService | null = null;
    try {
      service = externalAuditService();
      text = await externalAuditReply(service, { role: params.trustedUserRole, uid: params.userId, tenantId,
        conversationId: params.conversationId, prompt: params.prompt, hasAttachments: Boolean(params.attachments?.length) });
    } catch (error) {
      const asked = Boolean(auditRequestUrls(params.prompt)) || isMergeOkCommand(params.prompt) || isOpenPullRequestCommand(params.prompt) || isAuditStatusQuestion(params.prompt);
      // Um link do GitHub sem pedido de auditoria segue para o chat normal mesmo se a consulta falhar.
      if (!asked) return null;
      text = `⚠️ ${error instanceof Error ? error.message : 'Não consegui registrar a auditoria agora.'}`;
    }
    if (!text || !service) return null;
    let executionId = `external-audit-chat-${Date.now()}`;
    try {
      executionId = await service.postExchange({ uid: params.userId, tenantId, conversationId: params.conversationId, prompt: params.prompt, reply: text });
    } catch (error) {
      console.warn('[external-audit] resposta entregue; histórico indisponível.', error instanceof Error ? error.message : error);
    }
    return { text, modelUsed: 'external-audit', executionId, consumedCredits: 0, citations: [], fallbackUsed: false,
      operationalControl: { kind: 'external_audit' }, evidence: { researchStatus: 'not_requested', ragStatus: 'not_requested',
        socialSearchStatus: 'not_requested', siteAuditStatus: 'not_requested', siteAuditPages: 0,
        sourceCount: 0, sourceDomains: [], socialPlatforms: [] } };
  }
}
