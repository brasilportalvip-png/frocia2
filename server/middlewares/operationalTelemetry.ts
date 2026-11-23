import { NextFunction, Response } from 'express';
import { AuthenticatedRequest } from '../types.js';
import { recordOperationalEventBestEffort } from '../observability/operationalTelemetryRuntime.js';

export function normalizeTelemetryPath(value: string): string {
  return (value || '/api')
    .split('?')[0]
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, ':id')
    .replace(/\b[0-9a-f]{24,64}\b/gi, ':id')
    .replace(/\/\d+(?=\/|$)/g, '/:id')
    .slice(0, 240);
}

export function operationalTelemetryMiddleware(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): void {
  if (!req.path.startsWith('/api')) {
    next();
    return;
  }

  // O caminho e capturado AGORA. No evento 'finish' o Express ja removeu o
  // prefixo do router montado (ex.: /api/internal), e a telemetria gravava
  // so "/backups/run", o que impedia a auto-evolucao de achar o arquivo.
  const resource = normalizeTelemetryPath(req.originalUrl || req.path);
  const method = req.method.toUpperCase();
  const startedAt = process.hrtime.bigint();
  res.once('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    const status = res.statusCode >= 400 ? 'error' : 'success';
    const failureCause = typeof res.locals?.failureCause === 'string' ? res.locals.failureCause : null;
    void recordOperationalEventBestEffort({
      category: 'http',
      operation: `${method} ${resource}`,
      resource,
      status,
      correlationId: req.correlationId || 'missing-correlation-id',
      tenantId: req.user?.tenantId || null,
      userId: req.user?.uid || null,
      durationMs,
      errorCode: status === 'error' ? `http_${res.statusCode}` : null,
      failureCause: status === 'error' ? failureCause : null,
      occurredAt: new Date().toISOString(),
    });
  });

  next();
}
