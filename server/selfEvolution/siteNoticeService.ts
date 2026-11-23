import { createHash } from 'node:crypto';
import { adminDb, isFirebaseAdminConfigured } from '../lib/firebaseAdmin.js';
import type { OperationalEvent } from '../observability/operationalTelemetryService.js';
import { failureCauseFromCode } from './failureCauseClassifier.js';
import { routeFileFor, scheduledJobFor } from './routeFileMap.js';

/**
 * Avisos para o administrador: problemas que a auto-evolucao ENXERGA mas que
 * nao se resolvem com codigo (faturamento, permissao, credencial, cota), alem
 * de tarefas agendadas falhando, CI da main reprovado e deploy atrasado.
 * Ficam em self_evolution_notices e aparecem no painel e no chat.
 */
export type SiteNoticeKind = 'scheduled_job' | 'external' | 'ci' | 'deploy';

export interface SiteNoticeDraft {
  id: string;
  kind: SiteNoticeKind;
  severity: 'critical' | 'warning';
  title: string;
  detail: string;
  instruction: string;
  operation: string;
  causeCode: string;
  occurrences: number;
  lastEventAt: string;
  links: string[];
}

export interface SiteNotice extends SiteNoticeDraft {
  status: 'open' | 'resolved';
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt?: string | null;
  resolvedBy?: string | null;
}

export interface CiSnapshot {
  conclusion: string | null;
  status: string;
  headSha: string;
  createdAt: string;
  url: string;
}

const WINDOW_MS = 24 * 60 * 60 * 1000;
const DEPLOY_GRACE_MS = 30 * 60 * 1000;

function noticeId(parts: string[]): string {
  return `notice-${createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 32)}`;
}

function inWindow(event: OperationalEvent, nowMs: number): boolean {
  return Number.isFinite(event.occurredAtMs) && event.occurredAtMs >= nowMs - WINDOW_MS && event.occurredAtMs <= nowMs;
}

export function buildSiteNotices(input: {
  events: readonly OperationalEvent[];
  nowMs: number;
  latestMainCi?: CiSnapshot | null;
  deployedSha?: string | null;
  mainSha?: string | null;
}): SiteNoticeDraft[] {
  const { events, nowMs } = input;
  const groups = new Map<string, SiteNoticeDraft>();

  for (const event of events) {
    if (event.category !== 'http' || event.status !== 'error' || !inWindow(event, nowMs)) continue;
    const match = typeof event.operation === 'string'
      ? event.operation.match(/^(GET|POST|PUT|PATCH|DELETE) (\/api\/[\w/.:\-]+)$/)
      : null;
    if (!match) continue;
    const errorCode = event.errorCode || '';
    const job = scheduledJobFor(match[2]);
    const cause = failureCauseFromCode(event.failureCause);

    let draft: SiteNoticeDraft | null = null;
    if (job && (/^http_5\d\d$/.test(errorCode) || errorCode === 'http_401' || errorCode === 'http_403')) {
      const unauthorized = errorCode === 'http_401' || errorCode === 'http_403';
      const causeCode = unauthorized ? 'cron_secret_rejected' : cause?.code || 'unclassified';
      draft = {
        id: noticeId(['scheduled_job', job.path, causeCode]),
        kind: 'scheduled_job',
        severity: 'critical',
        title: `Tarefa agendada falhando: ${job.label}`,
        detail: unauthorized
          ? `A Vercel chamou ${job.path} e o segredo do cron foi recusado (${errorCode}).`
          : cause
            ? `${job.path} falhou (${errorCode}). Causa: ${cause.title}.`
            : `${job.path} falhou (${errorCode}). A causa nao foi classificada; veja o log da Vercel desse horario.`,
        instruction: unauthorized
          ? 'Confira se CRON_SECRET na Vercel tem 32+ caracteres e faca Redeploy.'
          : cause?.instruction || 'Abra Logs na Vercel, filtre pelo caminho e horario do erro e cole a mensagem no chat.',
        operation: `${match[1]} ${job.path}`,
        causeCode,
        occurrences: 0,
        lastEventAt: event.occurredAt,
        links: [],
      };
    } else if (!job && cause?.kind === 'external') {
      const route = routeFileFor(match[2]);
      const prefix = route?.prefix || match[2].split('/').slice(0, 3).join('/');
      draft = {
        id: noticeId(['external', prefix, cause.code]),
        kind: 'external',
        severity: 'warning',
        title: cause.title,
        detail: `Erros em ${prefix} causados por servico externo/configuracao (${cause.code}), nao por codigo.`,
        instruction: cause.instruction,
        operation: `${match[1]} ${prefix}`,
        causeCode: cause.code,
        occurrences: 0,
        lastEventAt: event.occurredAt,
        links: [],
      };
    }
    if (!draft) continue;
    const existing = groups.get(draft.id);
    if (existing) {
      existing.occurrences += 1;
      if (event.occurredAt > existing.lastEventAt) existing.lastEventAt = event.occurredAt;
    } else {
      draft.occurrences = 1;
      groups.set(draft.id, draft);
    }
  }

  const ci = input.latestMainCi;
  if (ci && ci.status === 'completed' && ci.conclusion && !['success', 'skipped', 'neutral', 'cancelled'].includes(ci.conclusion)) {
    const draft: SiteNoticeDraft = {
      id: noticeId(['ci', ci.headSha]),
      kind: 'ci',
      severity: 'critical',
      title: 'Testes (CI) da main reprovados',
      detail: `A ultima verificacao concluida da main (commit ${ci.headSha.slice(0, 7)}) terminou como "${ci.conclusion}".`,
      instruction: 'Abra o link da execucao, veja o passo que falhou e peca no chat: "corrija o CI da main".',
      operation: 'CI main',
      causeCode: `ci_${ci.conclusion}`,
      occurrences: 1,
      lastEventAt: ci.createdAt,
      links: ci.url ? [ci.url] : [],
    };
    groups.set(draft.id, draft);
  }

  const { deployedSha, mainSha } = input;
  if (deployedSha && mainSha && deployedSha !== mainSha && ci && ci.headSha === mainSha &&
      Date.parse(ci.createdAt) < nowMs - DEPLOY_GRACE_MS) {
    const draft: SiteNoticeDraft = {
      id: noticeId(['deploy', mainSha]),
      kind: 'deploy',
      severity: 'warning',
      title: 'Site publicado esta atras da main',
      detail: `Producao roda ${deployedSha.slice(0, 7)}, mas a main ja esta em ${mainSha.slice(0, 7)} ha mais de 30 minutos.`,
      instruction: 'Na Vercel, abra Deployments e confira se o deploy da main falhou ou ficou parado; use Redeploy se preciso.',
      operation: 'Deploy producao',
      causeCode: 'deploy_behind_main',
      occurrences: 1,
      lastEventAt: new Date(nowMs).toISOString(),
      links: [],
    };
    groups.set(draft.id, draft);
  }

  return [...groups.values()].sort((a, b) =>
    (a.severity === b.severity ? 0 : a.severity === 'critical' ? -1 : 1) || b.occurrences - a.occurrences);
}

export class SiteNoticeService {
  /** Grava os avisos atuais e resolve sozinho os que pararam de acontecer. */
  static async sync(drafts: SiteNoticeDraft[], now: Date = new Date()): Promise<{ open: number; resolved: number; created: number }> {
    if (!isFirebaseAdminConfigured()) return { open: 0, resolved: 0, created: 0 };
    const nowIso = now.toISOString();
    const collection = adminDb.collection('self_evolution_notices');
    const openSnapshot = await collection.where('status', '==', 'open').limit(200).get();
    const current = new Set(drafts.map((draft) => draft.id));
    let created = 0;
    let resolved = 0;
    const batch = adminDb.batch();
    for (const draft of drafts) {
      const reference = collection.doc(draft.id);
      const existing = await reference.get();
      if (!existing.exists || existing.data()?.status !== 'open') created += 1;
      batch.set(reference, {
        ...draft,
        status: 'open',
        firstSeenAt: existing.exists && existing.data()?.status === 'open' ? existing.data()?.firstSeenAt || nowIso : nowIso,
        lastSeenAt: nowIso,
        resolvedAt: null,
        resolvedBy: null,
      }, { merge: true });
    }
    for (const document of openSnapshot.docs) {
      if (current.has(document.id)) continue;
      resolved += 1;
      batch.set(document.ref, { status: 'resolved', resolvedAt: nowIso, resolvedBy: 'auto-evolucao' }, { merge: true });
    }
    await batch.commit();
    return { open: drafts.length, resolved, created };
  }

  static async list(status: 'open' | 'all' = 'open', limit = 50): Promise<SiteNotice[]> {
    if (!isFirebaseAdminConfigured()) return [];
    const collection = adminDb.collection('self_evolution_notices');
    const snapshot = status === 'open'
      ? await collection.where('status', '==', 'open').limit(limit).get()
      : await collection.orderBy('lastSeenAt', 'desc').limit(limit).get();
    return snapshot.docs
      .map((document) => document.data() as SiteNotice)
      .sort((a, b) => String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)));
  }

  static async resolve(id: string, actorUid: string): Promise<boolean> {
    if (!isFirebaseAdminConfigured() || !/^notice-[a-f0-9]{32}$/.test(id)) return false;
    const reference = adminDb.collection('self_evolution_notices').doc(id);
    const snapshot = await reference.get();
    if (!snapshot.exists) return false;
    await reference.set({ status: 'resolved', resolvedAt: new Date().toISOString(), resolvedBy: actorUid }, { merge: true });
    return true;
  }
}
