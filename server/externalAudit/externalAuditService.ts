import { createHash, randomUUID } from 'node:crypto';
import {
  branchPullRequestState,
  GithubAccessError,
  githubApi,
  openAuditPullRequest,
  pullRequestChecks,
  type PullRequestChecks,
  type GithubApi,
} from './githubPullRequest.js';

/**
 * Auditoria completa de projetos externos, conduzida pela conversa (somente administrador).
 *
 * O chat registra o pedido na fila `external_audits` e acorda o workflow
 * `external-audit.yml`. O executor isolado do GitHub Actions faz o trabalho;
 * cada etapa vira uma mensagem do Froc IA na mesma conversa, e no fim o
 * próprio Froc IA abre o Pull Request no repositório auditado.
 */
export const EXTERNAL_AUDITS = 'external_audits';
export const EXTERNAL_AUDIT_UPLOADS = 'external_audit_uploads';
export const EXTERNAL_AUDIT_WORKFLOW = 'external-audit.yml';
/** A Vercel aceita ~4,5 MB por pedido; em base64 isso dá ~3,3 MB de ZIP. */
export const MAX_ZIP_UPLOAD_BYTES = 3_300_000;
export const ZIP_UPLOAD_TTL_MS = 60 * 60_000;
export const MAX_ATTEMPTS = 3;
export const EXTERNAL_AUDIT_RULES = 'external_audit_rules';
export const EXTERNAL_AUDIT_SCHEDULES = 'external_audit_schedules';
export const MAX_OWNER_RULES = 30;

export interface AuditSchedule {
  id: string; uid: string; tenantId: string; conversationId: string; owner: string; repo: string; url: string;
  everyDays: number; lastQueuedAt: number; active: boolean; createdAt: number;
}

export type ExternalAuditStatus = 'queued' | 'running' | 'completed' | 'failed';

export interface RepoRef { owner: string; repo: string; url: string }

export interface ExternalAuditDoc {
  id: string;
  uid: string;
  tenantId: string;
  conversationId: string;
  status: ExternalAuditStatus;
  label: string;
  source: { type: 'github'; owner: string; repo: string; ref: string | null; url: string } |
    { type: 'zip'; fileName: string; storagePath: string; sha256: string; sizeBytes: number };
  target: RepoRef | null;
  /** Pedido específico do dono ("adicione…"): o executor faz exatamente isso em vez da auditoria completa. */
  change?: { instruction: string; projectName: string | null } | null;
  createdAt: number;
  updatedAt: number;
  attempts: number;
  lease: { runId: string; expires: number } | null;
  dispatch: { success: boolean; message: string; at: number } | null;
  messageCount: number;
  eventsPosted: number;
  result: null | {
    summary: string;
    findingsCount: number;
    bySeverity: Record<string, number>;
    changedFiles: string[];
    verified: boolean;
    checksAfter: Array<Record<string, unknown>>;
    baseSha: string | null;
    branch: string;
    resultPath: string;
  };
  pr: null | { number: number | null; url: string | null; error: string | null; installUrl: string | null; at: number; headSha?: string | null };
  merge: null | { status: string; number: number | null; url: string | null; mergedAt: string | null; checkedAt: number };
  /** Quando a última mensagem da auditoria (final / resultado do CI) já foi escrita na conversa. */
  closedAt?: number | null;
  error: string | null;
}

export class ExternalAuditError extends Error {
  constructor(public code: string, message: string, public httpStatus = 400) {
    super(message);
    this.name = 'ExternalAuditError';
  }
}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const REF = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/;

/** Aceita https://github.com/dono/repo, .git, /tree/<branch> e links colados com pontuação no fim. */
export function parseGithubRepoUrl(value: unknown): (RepoRef & { ref: string | null }) | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(/[.,;:!?)\]]+$/, '');
  const match = cleaned.match(/^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s?#]+?)(?:\.git)?(?:\/tree\/([^?#\s]+))?\/?(?:[?#].*)?$/i);
  if (!match) return null;
  const [, owner, repo, rawRef] = match;
  if (!OWNER.test(owner) || !REPO.test(repo) || repo === '.' || repo === '..') return null;
  let ref: string | null = null;
  if (rawRef) {
    try { ref = decodeURIComponent(rawRef).replace(/\/+$/, ''); } catch { return null; }
    if (!REF.test(ref)) return null;
  }
  return { owner, repo, ref, url: `https://github.com/${owner}/${repo}` };
}

export function branchFor(auditId: string): string {
  return `froc/auditoria-${auditId.replace(/[^A-Za-z0-9]/g, '').slice(0, 10).toLowerCase()}`;
}

export function decodeZipUpload(zipBase64: unknown): Buffer {
  if (typeof zipBase64 !== 'string' || !zipBase64) throw new ExternalAuditError('invalid_zip', 'Envie o arquivo ZIP do projeto.');
  const base64 = zipBase64.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw new ExternalAuditError('invalid_zip', 'O arquivo enviado não é um ZIP válido.');
  const zip = Buffer.from(base64, 'base64');
  if (zip.length > MAX_ZIP_UPLOAD_BYTES) throw new ExternalAuditError('zip_too_large', 'O ZIP passou de 3,3 MB. Envie sem node_modules, dist e .git, ou mande o link do GitHub.', 413);
  if (zip.length < 22 || zip.readUInt32LE(0) !== 0x04034b50) throw new ExternalAuditError('invalid_zip', 'O arquivo enviado não é um ZIP válido.');
  return zip;
}

// Interfaces mínimas (Firestore Admin e Storage) para manter o serviço testável.
export interface DocSnapshotLike { exists: boolean; id: string; data(): any }
export interface DocRefLike {
  get(): Promise<DocSnapshotLike>;
  set(data: any, options?: any): Promise<unknown>;
  update(data: any): Promise<unknown>;
  delete(): Promise<unknown>;
}
export interface QueryLike {
  where(field: string, op: any, value: any): QueryLike;
  limit(n: number): QueryLike;
  get(): Promise<{ docs: DocSnapshotLike[] }>;
}
export interface CollectionLike extends QueryLike { doc(id: string): DocRefLike }
export interface TransactionLike {
  get(ref: DocRefLike): Promise<DocSnapshotLike>;
  update(ref: DocRefLike, data: any): unknown;
}
export interface DbLike {
  collection(name: string): CollectionLike;
  runTransaction<T>(fn: (tx: TransactionLike) => Promise<T>): Promise<T>;
}
/** Dados grandes (ZIP enviado e correções) ficam no Firestore em pedaços: não depende do Storage. */
export const EXTERNAL_AUDIT_BLOBS = 'external_audit_blobs';
const BLOB_PART_CHARS = 900_000;

export interface ExternalAuditServiceDeps {
  db: DbLike;
  dispatch: () => Promise<{ success: boolean; message: string }>;
  /** Credencial com escrita no repositório auditado (GitHub App ou token). */
  writeApi: (owner: string, repo: string) => Promise<GithubApi>;
  now?: () => number;
  newId?: () => string;
}

export interface StoredAuditResult {
  files: Array<{ path: string; content: string }>;
  report: string;
  commitMessage: string;
}

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

export class ExternalAuditService {
  readonly now: () => number;
  private readonly newId: () => string;
  constructor(readonly deps: ExternalAuditServiceDeps) {
    this.now = deps.now || Date.now;
    this.newId = deps.newId || (() => randomUUID().replace(/-/g, ''));
  }

  ref(id: string) {
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) throw new ExternalAuditError('audit_not_found', 'Auditoria não encontrada.', 404);
    return this.deps.db.collection(EXTERNAL_AUDITS).doc(id);
  }

  /** Grava um conteúdo em pedaços (base64, até ~900 KB cada) e devolve a referência. */
  async putBlob(key: string, data: Buffer): Promise<string> {
    const encoded = data.toString('base64');
    const parts = Math.max(1, Math.ceil(encoded.length / BLOB_PART_CHARS));
    for (let n = 0; n < parts; n++) {
      await this.deps.db.collection(EXTERNAL_AUDIT_BLOBS).doc(`${key}_${n}`).set({ key, n, data: encoded.slice(n * BLOB_PART_CHARS, (n + 1) * BLOB_PART_CHARS) });
    }
    await this.deps.db.collection(EXTERNAL_AUDIT_BLOBS).doc(key).set({ key, parts, sha256: sha256(data), bytes: data.length, createdAt: this.now() });
    return key;
  }

  async getBlob(key: string): Promise<Buffer> {
    const meta = await this.deps.db.collection(EXTERNAL_AUDIT_BLOBS).doc(key).get();
    if (!meta.exists) throw new Error(`conteúdo ${key} não encontrado`);
    const { parts, sha256: expected } = meta.data();
    let encoded = '';
    for (let n = 0; n < parts; n++) {
      const part = await this.deps.db.collection(EXTERNAL_AUDIT_BLOBS).doc(`${key}_${n}`).get();
      if (!part.exists) throw new Error(`conteúdo ${key} incompleto`);
      encoded += part.data().data;
    }
    const data = Buffer.from(encoded, 'base64');
    if (sha256(data) !== expected) throw new Error(`conteúdo ${key} corrompido`);
    return data;
  }

  /** Guarda o ZIP enviado no chat até o administrador pedir a auditoria (1 hora). */
  async stageZip(uid: string, zip: Buffer, fileName: string): Promise<{ fileName: string; sizeBytes: number }> {
    const safeName = String(fileName || 'projeto.zip').replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 120) || 'projeto.zip';
    const storagePath = await this.putBlob(`zip_${this.newId()}`, zip);
    await this.deps.db.collection(EXTERNAL_AUDIT_UPLOADS).doc(uid).set({ uid, fileName: safeName, storagePath, sha256: sha256(zip), sizeBytes: zip.length, expiresAt: this.now() + ZIP_UPLOAD_TTL_MS });
    return { fileName: safeName, sizeBytes: zip.length };
  }

  async pendingZip(uid: string): Promise<{ fileName: string; storagePath: string; sha256: string; sizeBytes: number } | null> {
    const snap = await this.deps.db.collection(EXTERNAL_AUDIT_UPLOADS).doc(uid).get();
    const data = snap.exists ? snap.data() : null;
    if (!data || data.expiresAt < this.now()) return null;
    return { fileName: data.fileName, storagePath: data.storagePath, sha256: data.sha256, sizeBytes: data.sizeBytes };
  }

  async create(input: { uid: string; tenantId: string; conversationId: string; source: ExternalAuditDoc['source']; target: RepoRef | null; change?: ExternalAuditDoc['change'] }): Promise<ExternalAuditDoc> {
    if (!input.conversationId) throw new ExternalAuditError('conversation_required', 'Abra uma conversa para eu relatar a auditoria.');
    const id = this.newId();
    const now = this.now();
    const label = input.source.type === 'github' ? `${input.source.owner}/${input.source.repo}${input.source.ref ? ` (${input.source.ref})` : ''}` : input.source.fileName;
    const doc: ExternalAuditDoc = {
      id, uid: input.uid, tenantId: input.tenantId, conversationId: input.conversationId, status: 'queued', label,
      source: input.source, target: input.target, change: input.change || null, createdAt: now, updatedAt: now, attempts: 0, lease: null, dispatch: null,
      messageCount: 0, eventsPosted: 0, result: null, pr: null, merge: null, error: null,
    };
    await this.ref(id).set(doc);
    if (input.source.type === 'zip') await this.deps.db.collection(EXTERNAL_AUDIT_UPLOADS).doc(input.uid).delete();
    let outcome: { success: boolean; message: string };
    try { outcome = await this.deps.dispatch(); }
    catch (error) { outcome = { success: false, message: error instanceof Error ? error.message.slice(0, 300) : 'falha ao acionar o GitHub Actions' }; }
    const dispatch = { success: outcome.success, message: outcome.message.slice(0, 500), at: this.now() };
    await this.ref(id).update({ dispatch });
    return { ...doc, dispatch };
  }

  /** Aciona o executor de novo quando o pedido ficou parado (no máximo a cada 10 minutos). */
  async redispatch(doc: ExternalAuditDoc): Promise<{ success: boolean; message: string } | null> {
    if (doc.status !== 'queued' || this.now() - (doc.dispatch?.at || 0) < 10 * 60_000) return null;
    let outcome: { success: boolean; message: string };
    try { outcome = await this.deps.dispatch(); }
    catch (error) { outcome = { success: false, message: error instanceof Error ? error.message.slice(0, 300) : 'falha ao acionar o GitHub Actions' }; }
    await this.ref(doc.id).update({ dispatch: { success: outcome.success, message: outcome.message.slice(0, 500), at: this.now() } });
    return outcome;
  }

  // ---------------------------------------------------------------- regras do dono por projeto
  private ruleRef(uid: string, repo: string) {
    return this.deps.db.collection(EXTERNAL_AUDIT_RULES).doc(`${uid.replace(/[^A-Za-z0-9_-]/g, '_')}__${repo.toLowerCase().replace(/[^a-z0-9._-]/g, '_')}`);
  }

  /** Projetos que este administrador já auditou (para reconhecer "regra do <projeto>"). */
  async knownRepos(uid: string): Promise<Set<string>> {
    const snap = await this.deps.db.collection(EXTERNAL_AUDITS).where('uid', '==', uid).limit(300).get();
    const repos = new Set<string>();
    for (const d of snap.docs) {
      const doc = d.data() as ExternalAuditDoc;
      if (doc.source.type === 'github') repos.add(doc.source.repo.toLowerCase());
      if (doc.target) repos.add(doc.target.repo.toLowerCase());
    }
    return repos;
  }

  async rulesFor(uid: string, repo: string): Promise<string[]> {
    const snap = await this.ruleRef(uid, repo).get();
    return snap.exists ? ((snap.data().rules || []) as Array<{ text: string }>).map(r => r.text) : [];
  }

  async addRule(uid: string, repo: string, text: string): Promise<string[]> {
    const rules = await this.rulesFor(uid, repo);
    const clean = text.replace(/\s+/g, ' ').trim().slice(0, 500);
    if (rules.length >= MAX_OWNER_RULES) throw new ExternalAuditError('too_many_rules', `O ${repo} já tem ${MAX_OWNER_RULES} regras. Apague alguma antes.`);
    const next = rules.includes(clean) ? rules : [...rules, clean];
    await this.ruleRef(uid, repo).set({ uid, repo: repo.toLowerCase(), rules: next.map(r => ({ text: r })), updatedAt: this.now() });
    return next;
  }

  async deleteRule(uid: string, repo: string, index: number): Promise<{ removed: string | null; rules: string[] }> {
    const rules = await this.rulesFor(uid, repo);
    if (index < 1 || index > rules.length) return { removed: null, rules };
    const removed = rules[index - 1];
    const next = rules.filter((_, i) => i !== index - 1);
    await this.ruleRef(uid, repo).set({ uid, repo: repo.toLowerCase(), rules: next.map(r => ({ text: r })), updatedAt: this.now() });
    return { removed, rules: next };
  }

  // ---------------------------------------------------------------- auditoria semanal
  private scheduleId(uid: string, owner: string, repo: string) {
    return `${uid}__${owner}__${repo}`.toLowerCase().replace(/[^a-z0-9_.-]/g, '_').slice(0, 300);
  }

  async schedule(input: { uid: string; tenantId: string; conversationId: string; owner: string; repo: string; url: string }): Promise<AuditSchedule> {
    const id = this.scheduleId(input.uid, input.owner, input.repo);
    const schedule: AuditSchedule = { id, ...input, everyDays: 7, lastQueuedAt: this.now(), active: true, createdAt: this.now() };
    await this.deps.db.collection(EXTERNAL_AUDIT_SCHEDULES).doc(id).set(schedule);
    return schedule;
  }

  async schedules(uid: string): Promise<AuditSchedule[]> {
    const snap = await this.deps.db.collection(EXTERNAL_AUDIT_SCHEDULES).where('uid', '==', uid).limit(100).get();
    return snap.docs.map(d => d.data() as AuditSchedule).filter(s => s.active);
  }

  async unschedule(uid: string, repo: string): Promise<AuditSchedule[]> {
    const stopped = (await this.schedules(uid)).filter(s => s.repo.toLowerCase() === repo.toLowerCase());
    for (const s of stopped) await this.deps.db.collection(EXTERNAL_AUDIT_SCHEDULES).doc(s.id).update({ active: false, updatedAt: this.now() });
    return stopped;
  }

  /** Coloca na fila as auditorias semanais vencidas (chamado pelo executor no GitHub Actions). */
  async enqueueDueSchedules(): Promise<number> {
    const snap = await this.deps.db.collection(EXTERNAL_AUDIT_SCHEDULES).where('active', '==', true).limit(200).get();
    let queued = 0;
    for (const d of snap.docs) {
      const s = d.data() as AuditSchedule;
      if (this.now() - s.lastQueuedAt < s.everyDays * 24 * 3600_000) continue;
      await this.deps.db.collection(EXTERNAL_AUDIT_SCHEDULES).doc(s.id).update({ lastQueuedAt: this.now() });
      const doc = await this.create({ uid: s.uid, tenantId: s.tenantId, conversationId: s.conversationId,
        source: { type: 'github', owner: s.owner, repo: s.repo, ref: null, url: s.url }, target: null });
      await this.postMessage(doc, `🗓️ **Auditoria semanal de ${s.owner}/${s.repo} começando.** Vou escrevendo o andamento aqui. (Para parar: "pare a auditoria semanal do ${s.repo}".)`);
      queued++;
    }
    return queued;
  }

  /** Auditorias desta conversa, mais recente primeiro. */
  async forConversation(uid: string, conversationId: string): Promise<ExternalAuditDoc[]> {
    const snap = await this.deps.db.collection(EXTERNAL_AUDITS).where('conversationId', '==', conversationId).limit(50).get();
    return snap.docs.map(d => d.data() as ExternalAuditDoc).filter(d => d.uid === uid).sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Para a tela atualizar a conversa sozinha enquanto a auditoria anda. */
  async liveState(uid: string, conversationId: string): Promise<{ active: boolean; version: string }> {
    const audits = await this.forConversation(uid, conversationId);
    // Continua "ao vivo" depois de concluir/falhar até a última mensagem (PR, resultado do CI) ser escrita:
    // senão a tela para de atualizar antes do aviso final. Limite de 45 min se o executor sumir.
    const closing = (a: ExternalAuditDoc) => (a.status === 'completed' || a.status === 'failed') && !a.closedAt && this.now() - (a.updatedAt || 0) < 45 * 60_000;
    const active = audits.some(a => a.status === 'queued' || a.status === 'running' || closing(a));
    return { active, version: audits.map(a => `${a.id}:${a.status}:${a.messageCount}`).join('|') };
  }

  /** Escreve uma mensagem do Froc IA na conversa da auditoria. */
  async postMessage(doc: ExternalAuditDoc, content: string): Promise<void> {
    const fresh = (await this.ref(doc.id).get()).data() as ExternalAuditDoc;
    const n = (fresh?.messageCount || 0) + 1;
    const now = new Date(this.now());
    await this.deps.db.collection('messages').doc(`msg_ast_external-audit-${doc.id}-${n}`).set({
      userId: doc.uid, tenantId: doc.tenantId, conversationId: doc.conversationId, role: 'assistant', content: content.slice(0, 20_000),
      executionId: `external-audit-${doc.id}-${n}`, messageOrder: 1, model: 'external-audit', origin: 'external_audit', createdAt: now,
    });
    await this.ref(doc.id).update({ messageCount: n, updatedAt: this.now() });
    await this.deps.db.collection('conversations').doc(doc.conversationId).update({ updatedAt: now }).catch(() => undefined);
  }

  /** Registra na conversa o pedido do administrador e a resposta do Froc IA. */
  async postExchange(input: { uid: string; tenantId: string; conversationId: string; prompt: string; reply: string }): Promise<string> {
    const executionId = `external-audit-chat-${this.newId()}`;
    const now = new Date(this.now());
    for (const [role, content, order] of [['user', input.prompt, 0], ['assistant', input.reply, 1]] as const) {
      await this.deps.db.collection('messages').doc(`msg_${role === 'user' ? 'usr' : 'ast'}_${executionId}`).set({
        userId: input.uid, tenantId: input.tenantId, conversationId: input.conversationId, role, content: content.slice(0, 20_000), executionId,
        messageOrder: order, model: role === 'assistant' ? 'external-audit' : null, origin: 'external_audit', createdAt: now,
      });
    }
    await this.deps.db.collection('conversations').doc(input.conversationId).update({ updatedAt: now }).catch(() => undefined);
    return executionId;
  }

  async setTarget(doc: ExternalAuditDoc, target: RepoRef): Promise<ExternalAuditDoc> {
    await this.ref(doc.id).update({ target, updatedAt: this.now() });
    return { ...doc, target };
  }

  async saveResult(doc: ExternalAuditDoc, stored: StoredAuditResult): Promise<string> {
    return this.putBlob(`result_${doc.id}`, Buffer.from(JSON.stringify(stored), 'utf8'));
  }

  /** Abre (ou atualiza) o Pull Request com as correções guardadas. */
  async openPullRequest(doc: ExternalAuditDoc): Promise<NonNullable<ExternalAuditDoc['pr']>> {
    if (doc.status !== 'completed' || !doc.result) throw new ExternalAuditError('audit_not_finished', 'A auditoria ainda não terminou.', 409);
    if (!doc.result.changedFiles.length) throw new ExternalAuditError('nothing_to_merge', 'Esta auditoria não gerou correções.', 409);
    const target = doc.source.type === 'github' ? { owner: doc.source.owner, repo: doc.source.repo } : doc.target;
    let pr: NonNullable<ExternalAuditDoc['pr']>;
    if (!target) {
      pr = { number: null, url: null, error: 'falta o repositório: me diga em qual repositório do GitHub abrir o PR (mande o link).', installUrl: null, at: this.now() };
    } else {
      try {
        const data = await this.getBlob(doc.result.resultPath);
        const stored = JSON.parse(data.toString('utf8')) as StoredAuditResult;
        const api = await this.deps.writeApi(target.owner, target.repo);
        const opened = await openAuditPullRequest(api, {
          owner: target.owner, repo: target.repo, baseSha: doc.source.type === 'github' ? doc.result.baseSha : null,
          branch: doc.result.branch, files: stored.files, commitMessage: stored.commitMessage,
          title: (doc.change
            ? `Pedido Froc IA: ${doc.change.instruction.replace(/\s+/g, ' ').slice(0, 120)}`
            : `Auditoria Froc IA: ${doc.result.changedFiles.length} correção(ões) em ${doc.label}`).slice(0, 200),
          body: `${doc.change ? `**Pedido do dono:** ${doc.change.instruction}\n\n` : ''}${stored.report}\n\n---\nAberto pelo Froc IA a pedido do administrador. Revise e clique em Merge; depois diga "merge ok" na conversa.`,
        });
        pr = { number: opened.number, url: opened.url, error: null, installUrl: null, at: this.now(), headSha: opened.headSha };
      } catch (error) {
        pr = { number: null, url: null, error: error instanceof Error ? error.message.slice(0, 500) : 'falha ao abrir o PR',
          installUrl: error instanceof GithubAccessError ? error.installUrl : null, at: this.now() };
      }
    }
    await this.ref(doc.id).update({ pr, updatedAt: this.now() });
    return pr;
  }

  /** CI e preview do commit do PR desta auditoria (leitura pública quando não há credencial). */
  async pullRequestChecks(doc: ExternalAuditDoc): Promise<PullRequestChecks | null> {
    const target = doc.source.type === 'github' ? { owner: doc.source.owner, repo: doc.source.repo } : doc.target;
    if (!target || !doc.pr?.headSha) return null;
    const api = await this.deps.writeApi(target.owner, target.repo).catch(error => {
      if (error instanceof GithubAccessError) return githubApi('');
      throw error;
    });
    return pullRequestChecks(api, target.owner, target.repo, doc.pr.headSha);
  }

  /** "merge ok": confere no GitHub o PR da branch desta auditoria. */
  async verifyMerge(doc: ExternalAuditDoc): Promise<NonNullable<ExternalAuditDoc['merge']>> {
    if (!doc.result?.branch) throw new ExternalAuditError('audit_not_finished', 'A auditoria ainda não terminou.', 409);
    const target = doc.source.type === 'github' ? { owner: doc.source.owner, repo: doc.source.repo } : doc.target;
    if (!target) throw new ExternalAuditError('target_repository_required', 'Não sei em qual repositório o PR foi aberto.');
    // Ler o PR não exige escrita: sem credencial, a leitura pública de um repositório público basta.
    const api = await this.deps.writeApi(target.owner, target.repo).catch(error => {
      if (error instanceof GithubAccessError) return githubApi('');
      throw error;
    });
    const state = await branchPullRequestState(api, target.owner, target.repo, doc.result.branch);
    const merge = { status: state.status, number: state.number, url: state.url, mergedAt: state.mergedAt, checkedAt: this.now() };
    await this.ref(doc.id).update({ merge, updatedAt: this.now() });
    return merge;
  }
}
