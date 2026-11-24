import { Router, type Response } from 'express';
import { requireAuth } from '../middlewares/requireAuth.js';
import { requireAdmin } from '../middlewares/requireAdmin.js';
import { createRateLimiter } from '../middlewares/rateLimiter.js';
import type { AuthenticatedRequest } from '../types.js';
import { decodeZipUpload, ExternalAuditError } from '../externalAudit/externalAuditService.js';
import { externalAuditService } from '../externalAudit/externalAuditChatService.js';

/**
 * Apoio da auditoria feita na conversa (somente administrador):
 * - POST /zip  guarda o ZIP anexado no chat até o pedido "audite este projeto";
 * - GET  /live?conversationId=  diz à tela se há auditoria andando, para atualizar a conversa sozinha.
 */
export const externalAuditRouter = Router();
externalAuditRouter.use(requireAuth, requireAdmin, createRateLimiter({ windowMs: 60_000, max: 90, keyPrefix: 'external-audit' }));
externalAuditRouter.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

function fail(res: Response, error: unknown) {
  if (error instanceof ExternalAuditError) return res.status(error.httpStatus).json({ error: { code: error.code, message: error.message } });
  console.error('[external-audit] erro', error instanceof Error ? error.message : error);
  return res.status(503).json({ error: { code: 'external_audit_unavailable', message: 'Auditoria indisponível no momento. Tente de novo.' } });
}

externalAuditRouter.post('/zip', async (req: AuthenticatedRequest, res) => {
  try {
    const zip = decodeZipUpload(req.body?.zipBase64);
    const staged = await externalAuditService().stageZip(req.user!.uid, zip, String(req.body?.fileName || 'projeto.zip'));
    return res.status(201).json({ staged });
  } catch (error) {
    return fail(res, error);
  }
});

externalAuditRouter.get('/live', async (req: AuthenticatedRequest, res) => {
  try {
    const conversationId = String(req.query.conversationId || '');
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(conversationId)) throw new ExternalAuditError('invalid_conversation', 'Conversa inválida.');
    return res.json(await externalAuditService().liveState(req.user!.uid, conversationId));
  } catch (error) {
    return fail(res, error);
  }
});
