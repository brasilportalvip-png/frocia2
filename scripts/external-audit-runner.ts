import { appendFile } from 'node:fs/promises';
import { downloadRepositoryZip } from '../server/externalAudit/githubPullRequest.js';
import { adminDb } from '../server/lib/firebaseAdmin.js';
import { ExternalAuditRunner } from '../server/externalAudit/externalAuditRunner.js';
import { ExternalAuditService, type DbLike } from '../server/externalAudit/externalAuditService.js';
import { resolveRepositoryWriteApi } from '../server/externalAudit/githubPullRequest.js';

// Uso: --check (há pedidos na fila?) ou --run (processa a fila com o executor isolado).
const service = new ExternalAuditService({
  db: adminDb as unknown as DbLike,
  dispatch: async () => ({ success: true, message: 'executando no GitHub Actions' }),
  writeApi: (owner, repo) => resolveRepositoryWriteApi(owner, repo),
});
const runner = new ExternalAuditRunner({
  service,
  workerUrl: process.env.SELF_EVOLUTION_WORKER_URL || 'http://127.0.0.1:8080',
  workerToken: process.env.SELF_EVOLUTION_WORKER_TOKEN || '',
  signingSecret: process.env.SELF_EVOLUTION_WORKER_SIGNING_SECRET || '',
  // Repositório privado: baixa com o GitHub App do Froc IA e entrega ao executor como ZIP.
  downloadRepository: (owner, repo, ref) => downloadRepositoryZip(owner, repo, ref),
});

if (process.argv.includes('--check')) {
  // Auditorias semanais vencidas viram pedidos na fila (e a execucao segue para processa-las).
  const scheduled = await service.enqueueDueSchedules();
  if (scheduled) console.log('Auditorias semanais colocadas na fila:', scheduled);
  const queue = await runner.pending();
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `has_jobs=${String(queue.length > 0)}\n`);
  console.log('Auditorias pendentes:', queue.length);
} else if (process.argv.includes('--run')) {
  if (!process.env.SELF_EVOLUTION_WORKER_TOKEN || !process.env.SELF_EVOLUTION_WORKER_SIGNING_SECRET) {
    console.error('SELF_EVOLUTION_WORKER_TOKEN e SELF_EVOLUTION_WORKER_SIGNING_SECRET são obrigatórios.');
    process.exit(1);
  }
  const processed = await runner.drain(Date.now() + 210 * 60_000);
  console.log('Auditorias processadas:', processed);
} else {
  console.error('Use --check ou --run.');
  process.exit(1);
}
