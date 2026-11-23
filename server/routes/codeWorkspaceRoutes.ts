import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middlewares/requireAuth.js';
import { createRateLimiter } from '../middlewares/rateLimiter.js';
import { AuthenticatedRequest } from '../types.js';
import { ExternalImportError } from '../services/externalImportService.js';
import {
  buildCorrectionPackage,
  editCodeWorkspace,
  fetchRepoTree,
  findPackageJson,
  openCodeWorkspace,
  readRepoFile,
  sanitizeCodeOverrides,
  sanitizeDeletions,
} from '../services/codeWorkspaceService.js';
import { CreditWalletService, InsufficientCreditsError } from '../services/creditWalletService.js';
import { FeatureFlagService, FeatureFlagDisabledError } from '../services/featureFlagService.js';
import { GeminiFailoverService } from '../ai/geminiFailoverService.js';
import { env } from '../config/env.js';
import { REFINE_SITE_CREDIT_COST } from './siteBuilderRoutes.js';

/**
 * Modo Engenharia de Código: abre repositórios públicos do GitHub, corrige com a IA
 * e gera o pacote de correção (ZIP + CMD que abre o Pull Request).
 */
export const codeWorkspaceRouter = Router();
codeWorkspaceRouter.use(requireAuth);

export const CODE_EDIT_CREDIT_COST = REFINE_SITE_CREDIT_COST;

const openLimiter = createRateLimiter({ windowMs: 60_000, max: 10, keyPrefix: 'code-workspace-open' });
const fileLimiter = createRateLimiter({ windowMs: 60_000, max: 90, keyPrefix: 'code-workspace-file' });
const editLimiter = createRateLimiter({ windowMs: 60_000, max: 6, keyPrefix: 'code-workspace-edit' });
const packageLimiter = createRateLimiter({ windowMs: 60_000, max: 10, keyPrefix: 'code-workspace-package' });

const segment = z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/);
const sha = z.string().regex(/^[a-f0-9]{40}$/i);
const repoPath = z.string().min(1).max(240);

function sendError(res: any, error: unknown, correlationId: string | undefined, fallbackCode: string, fallbackMessage: string) {
  if (error instanceof ExternalImportError) {
    return res.status(error.status).json({ error: { code: error.code, message: error.message, correlationId } });
  }
  console.error(`${fallbackCode}:`, { correlationId, error });
  return res.status(500).json({ error: { code: fallbackCode, message: fallbackMessage, correlationId } });
}

codeWorkspaceRouter.get('/pricing', (_req, res) => res.json({ editCredits: CODE_EDIT_CREDIT_COST }));

codeWorkspaceRouter.post('/open', openLimiter, async (req: AuthenticatedRequest, res) => {
  const parsed = z.object({ url: z.string().trim().min(8).max(2048) }).strict().safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: { code: 'invalid_code_workspace_request', message: 'Informe o link do repositório no GitHub.', correlationId: req.correlationId } });
  }
  try {
    const workspace = await openCodeWorkspace(parsed.data.url);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ workspace, editCredits: CODE_EDIT_CREDIT_COST });
  } catch (error) {
    return sendError(res, error, req.correlationId, 'code_workspace_open_failed', 'Não foi possível abrir o repositório agora.');
  }
});

codeWorkspaceRouter.post('/file', fileLimiter, async (req: AuthenticatedRequest, res) => {
  const parsed = z.object({ owner: segment, repository: segment, commitSha: sha, path: repoPath }).strict().safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: { code: 'invalid_code_file_request', message: 'Arquivo inválido.', correlationId: req.correlationId } });
  }
  try {
    const content = await readRepoFile(parsed.data.owner, parsed.data.repository, parsed.data.commitSha, parsed.data.path);
    res.setHeader('Cache-Control', 'private, max-age=300');
    return res.json({ path: parsed.data.path, content });
  } catch (error) {
    return sendError(res, error, req.correlationId, 'code_file_read_failed', 'Não foi possível abrir o arquivo agora.');
  }
});

const editSchema = z.object({
  owner: segment,
  repository: segment,
  commitSha: sha,
  subpath: z.string().max(240).optional(),
  instruction: z.string().trim().min(3).max(6000),
  overrides: z.record(z.string(), z.string()).optional(),
  deletions: z.array(z.string().max(240)).max(200).optional(),
  focusFiles: z.array(repoPath).max(10).optional(),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9:_-]{8,200}$/).optional(),
}).strict();

codeWorkspaceRouter.post('/edit', editLimiter, async (req: AuthenticatedRequest, res) => {
  const correlationId = req.correlationId;
  const parsed = editSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: { code: 'invalid_code_edit_request', message: 'Descreva o que deve ser corrigido.', correlationId } });
  }
  try {
    await FeatureFlagService.assertEnabled('ai_chat');
  } catch (flagError) {
    const disabled = flagError instanceof FeatureFlagDisabledError;
    return res.status(503).json({
      error: {
        code: disabled ? 'feature_temporarily_disabled' : 'feature_flag_check_failed',
        message: disabled ? 'A correção por IA está temporariamente desativada.' : 'Não foi possível validar a disponibilidade do recurso.',
        correlationId,
      },
    });
  }

  const uid = req.user!.uid;
  const idempotencyKey = parsed.data.idempotencyKey || `code-edit-${uid}-${Date.now()}`;
  let reservationId: string;
  try {
    const reserved = await CreditWalletService.reserveCredits({
      userId: uid, amount: CODE_EDIT_CREDIT_COST, operation: 'Correção de código (Modo Engenharia)', idempotencyKey,
    });
    reservationId = reserved.reservationId;
  } catch (reserveError) {
    const insufficient = reserveError instanceof InsufficientCreditsError;
    return res.status(insufficient ? 402 : 500).json({
      error: {
        code: insufficient ? 'insufficient_credits' : 'credit_reservation_failed',
        message: reserveError instanceof Error ? reserveError.message : 'Erro ao reservar créditos.',
        correlationId,
      },
    });
  }

  try {
    const result = await editCodeWorkspace(
      {
        owner: parsed.data.owner,
        repository: parsed.data.repository,
        commitSha: parsed.data.commitSha.toLowerCase(),
        subpath: parsed.data.subpath || '',
        instruction: parsed.data.instruction,
        overrides: sanitizeCodeOverrides(parsed.data.overrides),
        deletions: sanitizeDeletions(parsed.data.deletions),
        focusFiles: parsed.data.focusFiles,
      },
      async ({ system, user }) => {
        const generation = await GeminiFailoverService.generate({
          model: env.GEMINI_CODE_MODEL || env.GEMINI_DEFAULT_MODEL,
          systemInstruction: system,
          userMessage: user,
          attachments: [],
          responseFormat: 'json',
          temperature: 0.2,
        });
        return generation.response.text || '';
      }
    );
    await CreditWalletService.confirmConsumption({
      userId: uid, reservationId, amountConsumed: CODE_EDIT_CREDIT_COST,
      operation: 'Correção de código (Modo Engenharia)', idempotencyKey: `cnf-${idempotencyKey}`,
    });
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ result, consumedCredits: CODE_EDIT_CREDIT_COST, correlationId });
  } catch (error) {
    await CreditWalletService.releaseReservation({
      userId: uid, reservationId,
      operation: `Estorno: correção de código não aplicada (${error instanceof Error ? error.message.slice(0, 120) : 'erro'})`,
      idempotencyKey: `rel-${idempotencyKey}`,
    }).catch((releaseError: unknown) => {
      console.error('Falha ao devolver créditos da correção de código:', { correlationId, userId: uid, releaseError });
    });
    return sendError(res, error, correlationId, 'code_edit_failed', 'Não foi possível corrigir o código agora. Nenhum crédito foi cobrado.');
  }
});

const packageSchema = z.object({
  owner: segment,
  repository: segment,
  commitSha: sha,
  baseBranch: z.string().regex(/^[A-Za-z0-9._/-]{1,200}$/),
  subpath: z.string().max(240).optional(),
  overrides: z.record(z.string(), z.string()).optional(),
  deletions: z.array(z.string().max(240)).max(200).optional(),
  notes: z.array(z.string().max(2000)).max(40).optional(),
}).strict();

codeWorkspaceRouter.post('/package', packageLimiter, async (req: AuthenticatedRequest, res) => {
  const parsed = packageSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: { code: 'invalid_code_package_request', message: 'Dados do pacote inválidos.', correlationId: req.correlationId } });
  }
  try {
    const { owner, repository } = parsed.data;
    const commitSha = parsed.data.commitSha.toLowerCase();
    const overrides = sanitizeCodeOverrides(parsed.data.overrides);
    const tree = await fetchRepoTree(owner, repository, commitSha);
    const pkgInfo = findPackageJson(tree.files, parsed.data.subpath || '');
    let packageJson: { dir: string; content: string; lockfile: 'npm' | 'pnpm' | 'yarn' | 'none' } | null = null;
    if (pkgInfo) {
      const pkgPath = pkgInfo.dir ? `${pkgInfo.dir}/package.json` : 'package.json';
      const content = overrides[pkgPath] ?? await readRepoFile(owner, repository, commitSha, pkgPath).catch(() => '');
      packageJson = { ...pkgInfo, content };
    }
    const pack = buildCorrectionPackage({
      owner, repository, commitSha,
      baseBranch: parsed.data.baseBranch,
      overrides,
      deletions: sanitizeDeletions(parsed.data.deletions),
      notes: parsed.data.notes || [],
      packageJson,
    });
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      filename: pack.filename,
      zipBase64: Buffer.from(pack.zip).toString('base64'),
      branch: pack.branch,
      compareUrl: pack.compareUrl,
      files: pack.files,
      deletions: pack.deletions,
      checks: pack.checks,
      correlationId: req.correlationId,
    });
  } catch (error) {
    return sendError(res, error, req.correlationId, 'code_package_failed', 'Não foi possível montar o pacote de correção agora.');
  }
});
