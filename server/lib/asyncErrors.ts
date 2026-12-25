import type { NextFunction, Request, Response } from 'express';
import Layer from 'express/lib/router/layer.js';
import type { AuthenticatedRequest } from '../types.js';

/**
 * O Express 4 ignora a falha de uma rota `async`: a resposta nunca é enviada (a tela fica
 * "pensando" até o limite da Vercel) e o processo pode cair. Aqui toda promessa rejeitada
 * vai para o tratador de erros, em qualquer rota atual ou futura.
 */
const PATCHED = Symbol.for('frocia.asyncErrors');

if (!Layer.prototype[PATCHED]) {
  Layer.prototype[PATCHED] = true;
  Layer.prototype.handle_request = function handleRequest(req: Request, res: Response, next: NextFunction) {
    const fn = this.handle;
    if (fn.length > 3) return next();
    try {
      const result = fn(req, res, next);
      if (result && typeof result.catch === 'function') {
        result.catch((error: unknown) => next(error || new Error('Falha inesperada na rota.')));
      }
    } catch (error) {
      next(error);
    }
  };
}

const TECHNICAL_MESSAGE =
  /\b[A-Z]{3,}_[A-Z_]+\b|^\d+ [A-Z_]+:|ECONN|ETIMEDOUT|ENOTFOUND|fetch failed|is not a function|Cannot (read|access)|undefined|https?:\/\/console\./i;

/** Mensagem que pode aparecer para a pessoa: nunca texto técnico de banco, rede ou código. */
export function publicErrorMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message.trim() : '';
  return !message || TECHNICAL_MESSAGE.test(message) ? fallback : message;
}

/** Último tratador da API: sempre responde JSON em português, ou encerra o streaming já aberto. */
export function apiErrorHandler(error: any, req: Request, res: Response, _next: NextFunction) {
  const correlationId = (req as AuthenticatedRequest).correlationId;
  const send = (status: number, code: string, message: string) =>
    res.status(status).json({ error: { code, message, correlationId } });

  if (!res.headersSent) {
    if (error?.type === 'entity.too.large') {
      return send(413, 'request_too_large', 'O envio é grande demais. Reduza o arquivo ou envie em partes.');
    }
    if (error?.type === 'entity.parse.failed') {
      return send(400, 'invalid_json', 'Os dados enviados estão em um formato inválido.');
    }
  }

  console.error('Falha não tratada na API:', { correlationId, method: req.method, path: req.path, error });

  if (!res.headersSent) {
    return send(500, 'internal_error', 'Não foi possível concluir agora. Tente novamente em instantes.');
  }
  if (!res.writableEnded) {
    if (String(res.getHeader('Content-Type') || '').includes('text/event-stream')) {
      res.write(`event: error\ndata: ${JSON.stringify({
        code: 'stream_failed',
        message: 'A resposta foi interrompida por uma falha no servidor. Tente novamente.',
      })}\n\n`);
    }
    res.end();
  }
}
