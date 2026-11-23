import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { requireAdmin } from '../server/middlewares/requireAdmin.js';

vi.mock('../server/security/securityEventService.js', () => ({ recordSecurityEventBestEffort: async () => undefined }));

describe('rotas de publicação usam as chaves do servidor: só admin', () => {
  it('todas as rotas de /api/deploy exigem login e admin', () => {
    const source = readFileSync(new URL('../server/routes/deployRoutes.ts', import.meta.url), 'utf8');
    const routes = [...source.matchAll(/deployRouter\.(get|post|put|patch|delete)\(\s*'([^']+)',([\s\S]*?)async \(/g)];
    expect(routes.map((route) => route[2]).sort()).toEqual(['/github', '/rollback', '/vercel', '/vercel/:deploymentId/status']);
    for (const route of routes) {
      expect(route[3]).toContain('requireAuth');
      expect(route[3]).toContain('requireAdmin');
    }
  });

  it('usuário comum recebe 403 antes de qualquer uso de token', () => {
    const res = { statusCode: 0, body: null as unknown, status(code: number) { this.statusCode = code; return this; }, json(body: unknown) { this.body = body; return this; } };
    const next = vi.fn();
    requireAdmin({ user: { uid: 'u', role: 'user', tenantId: 'user:u' }, path: '/github' } as any, res as any, next);
    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });
});
