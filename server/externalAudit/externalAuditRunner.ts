import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  branchFor,
  EXTERNAL_AUDITS,
  MAX_ATTEMPTS,
  type ExternalAuditDoc,
  type ExternalAuditService,
} from './externalAuditService.js';
import { formatAuditEvent, formatAuditFailed, formatAuditFinished, formatChangeReady, formatCiResult } from './externalAuditMessages.js';

/**
 * Lado do GitHub Actions: lê a fila `external_audits`, entrega cada pedido ao
 * executor isolado (http://127.0.0.1:8080), escreve o andamento na conversa,
 * guarda as correções e abre o Pull Request. Toda resposta do executor é
 * conferida pela assinatura HMAC.
 */
export interface ExternalAuditRunnerDeps {
  service: ExternalAuditService;
  workerUrl: string;
  workerToken: string;
  signingSecret: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: Record<string, unknown>) => void;
  pollMs?: number;
  ciPollMs?: number;
  ciWaitMs?: number;
  /** Depois de quanto tempo esperando o CI o link do PR vai na conversa (padrão 1 minuto). */
  earlyPrNoticeMs?: number;
  /** Baixa repositório privado com a credencial do Froc IA (o executor não tem senha). */
  downloadRepository?: (owner: string, repo: string, ref: string | null) => Promise<{ zip: Buffer; sha: string } | null>;
}

const LEASE_MS = 190 * 60_000;
const MAX_WORKER_RESPONSE = 48 * 1024 * 1024;

export function isClaimable(doc: ExternalAuditDoc, now: number): boolean {
  if (doc.status === 'queued') return true;
  return doc.status === 'running' && (!doc.lease || doc.lease.expires < now);
}

export function verifyWorkerSignature(raw: string, header: string | null, secret: string): boolean {
  const supplied = Buffer.from(header || '');
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export class ExternalAuditRunner {
  private readonly fetcher: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (line: Record<string, unknown>) => void;
  constructor(private readonly deps: ExternalAuditRunnerDeps) {
    this.fetcher = deps.fetch || fetch;
    this.sleep = deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.log = deps.log || (line => console.log(JSON.stringify(line)));
  }

  private get service() { return this.deps.service; }
  private get db() { return this.deps.service.deps.db; }

  async pending(): Promise<ExternalAuditDoc[]> {
    const snap = await this.db.collection(EXTERNAL_AUDITS).where('status', 'in', ['queued', 'running']).limit(25).get();
    const now = this.service.now();
    return snap.docs.map(d => d.data() as ExternalAuditDoc).filter(d => isClaimable(d, now)).sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Reserva o pedido em transação para que duas execuções nunca peguem o mesmo. */
  async claim(id: string, runId: string): Promise<ExternalAuditDoc | null> {
    const ref = this.service.ref(id);
    type ClaimOutcome = { exhausted: ExternalAuditDoc; claimed?: undefined } | { claimed: ExternalAuditDoc; exhausted?: undefined } | null;
    const outcome = await this.db.runTransaction<ClaimOutcome>(async tx => {
      const snap = await tx.get(ref);
      if (!snap.exists) return null;
      const doc = snap.data() as ExternalAuditDoc;
      const now = this.service.now();
      if (!isClaimable(doc, now)) return null;
      if (doc.attempts >= MAX_ATTEMPTS) {
        tx.update(ref, { status: 'failed', lease: null, updatedAt: now, error: 'O executor falhou em 3 tentativas seguidas.' });
        return { exhausted: doc };
      }
      const update = { status: 'running', attempts: doc.attempts + 1, lease: { runId, expires: now + LEASE_MS }, updatedAt: now, error: null };
      tx.update(ref, update);
      return { claimed: { ...doc, ...update } as ExternalAuditDoc };
    });
    if (outcome?.exhausted) {
      await this.say(outcome.exhausted, formatAuditFailed(outcome.exhausted.label, `o executor falhou em 3 tentativas seguidas${outcome.exhausted.error ? ` (última: ${outcome.exhausted.error})` : ''}.`));
      return null;
    }
    return outcome?.claimed || null;
  }

  private async call(path: string, body?: unknown): Promise<{ status: number; payload: any }> {
    const response = await this.fetcher(`${this.deps.workerUrl.replace(/\/$/, '')}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${this.deps.workerToken}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(60_000),
    });
    const raw = await response.text();
    if (raw.length > MAX_WORKER_RESPONSE) throw new Error('worker_response_too_large');
    if (!verifyWorkerSignature(raw, response.headers.get('x-frocia-worker-signature'), this.deps.signingSecret)) throw new Error('worker_signature_invalid');
    return { status: response.status, payload: JSON.parse(raw) };
  }

  /** Publica na conversa os eventos novos do executor (cada etapa uma vez só). */
  private async postEvents(doc: ExternalAuditDoc, events: unknown, posted: { count: number }) {
    const list = Array.isArray(events) ? events : [];
    while (posted.count < list.length) {
      // Pedido do dono: sem relatório por etapa; só o início e o fim aparecem na conversa.
      const text = doc.change ? null : formatAuditEvent(list[posted.count]);
      posted.count++;
      if (text) await this.service.postMessage(doc, text);
      await this.service.ref(doc.id).update({ eventsPosted: posted.count, lease: { runId: doc.lease?.runId || 'runner', expires: this.service.now() + LEASE_MS } });
    }
  }

  async process(doc: ExternalAuditDoc, deadline: number): Promise<ExternalAuditDoc['status']> {
    const ref = this.service.ref(doc.id);
    const nonce = randomUUID();
    const fail = async (message: string) => {
      await ref.update({ status: 'failed', lease: null, error: message.slice(0, 500), updatedAt: this.service.now() });
      try { await this.service.postMessage(doc, formatAuditFailed(doc.label, message)); }
      finally { await ref.update({ closedAt: this.service.now() }).catch(() => undefined); }
      this.log({ auditId: doc.id, status: 'failed', message });
      return 'failed' as const;
    };
    let source: Record<string, unknown>;
    let downloadedSha: string | null = null;
    if (doc.source.type === 'github') {
      source = { type: 'github', owner: doc.source.owner, repo: doc.source.repo, ref: doc.source.ref || null };
      // Com a credencial do Froc IA, baixa aqui fora e entrega como ZIP: funciona com repositório privado.
      // Sem credencial ou sem acesso, o executor tenta clonar sozinho (só repositório público).
      try {
        const downloaded = this.deps.downloadRepository ? await this.deps.downloadRepository(doc.source.owner, doc.source.repo, doc.source.ref || null) : null;
        if (downloaded) {
          source = { type: 'zip', zipBase64: downloaded.zip.toString('base64'), fileName: `${doc.source.repo}.zip` };
          downloadedSha = downloaded.sha;
        }
      } catch (error) {
        return fail(`não consegui baixar o repositório com a credencial do Froc IA: ${error instanceof Error ? error.message : 'erro desconhecido'}.`);
      }
    } else {
      const zip = await this.service.getBlob(doc.source.storagePath);
      if (createHash('sha256').update(zip).digest('hex') !== doc.source.sha256) return fail('o ZIP guardado não confere com o arquivo enviado.');
      source = { type: 'zip', zipBase64: zip.toString('base64'), fileName: doc.source.fileName };
    }

    // Regras que o dono salvou pela conversa para este projeto.
    const repoName = doc.source.type === 'github' ? doc.source.repo : doc.target?.repo;
    const ownerRules = repoName ? (await this.service.rulesFor(doc.uid, repoName)).slice(0, 30) : [];
    const change = doc.change?.instruction ? { instruction: doc.change.instruction } : undefined;
    const body = { auditId: doc.id, nonce, source, ownerRules, ...(change ? { change } : {}) };
    let started = await this.call('/audit/jobs', body);
    while (started.status === 429 && this.service.now() < deadline - 60_000) {
      await this.sleep(15_000);
      started = await this.call('/audit/jobs', body);
    }
    if (started.status >= 400 || !started.payload.jobId) return fail(started.payload.message || 'o executor recusou o pedido.');
    if (started.payload.nonce !== nonce || started.payload.auditId !== doc.id) return fail('a resposta do executor não corresponde ao pedido.');
    const jobId = String(started.payload.jobId);
    // Numa nova tentativa, não repete na conversa etapas que já foram contadas.
    const posted = { count: 0 };
    const alreadyPosted = doc.eventsPosted || 0;
    let payload = started.payload;
    for (;;) {
      const events = Array.isArray(payload.events) ? payload.events : [];
      if (posted.count < alreadyPosted) posted.count = Math.min(alreadyPosted, events.length);
      await this.postEvents(doc, events, posted);
      if (payload.status !== 'running') break;
      if (this.service.now() > deadline) return fail('a auditoria não terminou dentro do tempo desta execução.');
      await this.sleep(this.deps.pollMs ?? 8_000);
      const polled = await this.call(`/audit/jobs/${encodeURIComponent(jobId)}`);
      if (polled.status === 404) return fail('o executor foi reiniciado e perdeu a auditoria.');
      payload = polled.payload;
      if (payload.nonce !== nonce || payload.auditId !== doc.id) return fail('a resposta do executor não corresponde ao pedido.');
    }
    if (payload.status !== 'completed') return fail(String(payload.message || 'o executor não concluiu a auditoria.'));

    const files = Array.isArray(payload.files) ? payload.files.filter((f: any) => typeof f?.path === 'string' && typeof f?.content === 'string') : [];
    const branch = branchFor(doc.id);
    const resultPath = await this.service.saveResult(doc, { files, report: String(payload.report || ''), commitMessage: String(payload.commitMessage || 'fix: correcoes da auditoria Froc IA') });
    const result: NonNullable<ExternalAuditDoc['result']> = {
      summary: String(payload.summary || '').slice(0, 2000),
      findingsCount: Array.isArray(payload.findings) ? payload.findings.length : 0,
      bySeverity: payload.bySeverity || {},
      changedFiles: files.map((f: any) => String(f.path)).slice(0, 200),
      verified: payload.verified === true,
      checksAfter: Array.isArray(payload.checksAfter) ? payload.checksAfter.map(({ excerpt, ...rest }: any) => rest) : [],
      baseSha: typeof payload.baseSha === 'string' && /^[a-f0-9]{40}$/.test(payload.baseSha) ? payload.baseSha : downloadedSha,
      branch, resultPath,
    };
    await ref.update({ status: 'completed', lease: null, result, error: null, updatedAt: this.service.now() });
    const completed = { ...doc, status: 'completed', result } as ExternalAuditDoc;
    try {
      await this.finish(doc, completed, result, payload, deadline);
    } finally {
      // Avisa a tela que a auditoria terminou de falar: ela para de atualizar depois desta.
      await ref.update({ closedAt: this.service.now(), updatedAt: this.service.now() }).catch(() => undefined);
    }
    return 'completed';
  }

  /** Abre o PR, escreve a mensagem final e espera o CI. */
  private async finish(doc: ExternalAuditDoc, completed: ExternalAuditDoc, result: NonNullable<ExternalAuditDoc['result']>, payload: any, deadline: number) {
    const pr = result.changedFiles.length ? await this.service.openPullRequest(completed) : null;
    if (doc.change && pr?.url) {
      // Uma mensagem só, quando o PR já pode receber Merge.
      this.log({ auditId: doc.id, status: 'completed', changedFiles: result.changedFiles.length, pr: pr.url });
      await this.watchChecks({ ...completed, pr }, deadline, ci => formatChangeReady({ label: doc.label, prNumber: pr.number || null, prUrl: pr.url || null, changedFiles: result.changedFiles, ci }));
      return;
    }
    await this.service.postMessage(completed, formatAuditFinished({
      label: doc.label, change: doc.change?.instruction || null, prUrl: pr?.url || null, prNumber: pr?.number || null, changedFiles: result.changedFiles,
      verified: result.verified, checksAfter: result.checksAfter as any, findingsCount: result.findingsCount, prError: pr?.error,
      proven: Array.isArray(payload.proven) ? payload.proven.slice(0, 20) : [], undecided: Array.isArray(payload.undecided) ? payload.undecided.slice(0, 40) : [],
      notes: Array.isArray(payload.notes) ? payload.notes.map(String).slice(0, 8) : [],
    }));
    this.log({ auditId: doc.id, status: 'completed', findings: result.findingsCount, changedFiles: result.changedFiles.length, pr: pr?.url || null });
    if (pr?.url) await this.watchChecks({ ...completed, pr }, deadline);
  }

  private async workerHealthy(): Promise<boolean> {
    try {
      const response = await this.fetcher(`${this.deps.workerUrl.replace(/\/$/, '')}/health`, { signal: AbortSignal.timeout(10_000) });
      return response.ok;
    } catch {
      return false;
    }
  }

  /** Mensagem na conversa sem derrubar a fila se o banco falhar. */
  private async say(doc: ExternalAuditDoc, text: string) {
    try { await this.service.postMessage(doc, text); }
    catch (error) { this.log({ auditId: doc.id, status: 'message_failed', message: error instanceof Error ? error.message : String(error) }); }
  }

  /** Espera o CI e o preview do PR e conta na conversa se pode dar Merge. */
  async watchChecks(doc: ExternalAuditDoc, deadline: number,
    custom?: (ci: { failed: string[]; timedOut: boolean; hasCi: boolean; previewUrl: string | null }) => string): Promise<void> {
    const limit = Math.min(this.service.now() + (this.deps.ciWaitMs ?? 20 * 60_000), deadline - 2 * 60_000);
    const startedAt = this.service.now();
    let last = null as Awaited<ReturnType<ExternalAuditService['pullRequestChecks']>>;
    let announced = false;
    for (;;) {
      try { last = await this.service.pullRequestChecks(doc); }
      catch (error) { this.log({ auditId: doc.id, status: 'ci_check_failed', message: error instanceof Error ? error.message : String(error) }); }
      const nothingYet = last && !last.checks.length && !last.statuses.length;
      // O GitHub leva um tempo para registrar o CI: sem nada por 4 minutos, o projeto não tem CI.
      const settled = last && ((!nothingYet && last.done) || (nothingYet && this.service.now() - startedAt >= 4 * 60_000) || last.failed.length > 0);
      if (settled || this.service.now() >= limit) break;
      // Pedido do dono: se o CI ainda demora, o link do PR vai na hora (o dono não fica esperando sem notícia).
      if (custom && !announced && doc.pr?.url && this.service.now() - startedAt >= (this.deps.earlyPrNoticeMs ?? 60_000)) {
        announced = true;
        await this.say(doc, `🔗 **PR #${doc.pr.number ?? ''} já está aberto:** ${doc.pr.url}\nOs testes do GitHub ainda estão rodando. Assim que terminarem eu digo aqui se pode dar **Merge**.`);
      }
      await this.sleep(this.deps.ciPollMs ?? 30_000);
    }
    if (custom) {
      const timedOut = Boolean(last && !last.done && !last.failed.length && (last.checks.length + last.statuses.length) > 0);
      await this.say(doc, custom({ failed: last?.failed || [], timedOut: !last || timedOut, hasCi: Boolean(last && (last.checks.length + last.statuses.length)), previewUrl: last?.previewUrl || null }));
      return;
    }
    if (!last) return;
    await this.say(doc, formatCiResult({ prNumber: doc.pr?.number || null, prUrl: doc.pr?.url || null, checks: last.checks, statuses: last.statuses,
      failed: last.failed, previewUrl: last.previewUrl, timedOut: !last.done && !last.failed.length && (last.checks.length + last.statuses.length) > 0 }));
  }

  /** Processa a fila em ordem até esvaziar ou acabar o tempo da execução. */
  async drain(deadline: number): Promise<number> {
    const runId = randomUUID();
    let processed = 0;
    // Auditorias semanais vencidas entram na fila antes.
    await this.service.enqueueDueSchedules().catch(error => this.log({ status: 'schedule_failed', message: error instanceof Error ? error.message : String(error) }));
    while (this.service.now() < deadline - 5 * 60_000) {
      const [next] = await this.pending();
      if (!next) break;
      const claimed = await this.claim(next.id, runId);
      if (!claimed) continue;
      processed++;
      try {
        await this.process(claimed, deadline);
      } catch (error) {
        const message = (error instanceof Error ? error.message : 'falha inesperada').replace(/\s+/g, ' ').slice(0, 300);
        this.log({ auditId: claimed.id, status: 'error', message });
        const healthy = await this.workerHealthy();
        const retry = !healthy || /fetch failed|ECONN|socket|timeout|aborted|terminated/i.test(message);
        const ref = this.service.ref(claimed.id);
        if (retry && claimed.attempts < MAX_ATTEMPTS) {
          await ref.update({ status: 'queued', lease: null, updatedAt: this.service.now(), error: `Tentativa ${claimed.attempts} interrompida: ${message}` });
          await this.say(claimed, `⚠️ A tentativa ${claimed.attempts} foi interrompida: ${healthy ? message : 'o executor isolado caiu no meio do trabalho'}. ` +
            (healthy ? 'Vou tentar de novo agora.' : 'O GitHub Actions monta um executor novo e tenta de novo em até 1 hora.'));
        } else {
          await ref.update({ status: 'failed', lease: null, updatedAt: this.service.now(), error: message });
          await this.say(claimed, formatAuditFailed(claimed.label, `erro ao processar no Froc IA: ${message}`));
        }
        // Executor fora do ar: as próximas auditorias desta execução também falhariam.
        if (!healthy) break;
      }
    }
    return processed;
  }
}
