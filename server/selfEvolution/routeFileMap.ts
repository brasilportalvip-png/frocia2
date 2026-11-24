/**
 * Mapa completo de prefixos /api -> arquivo que implementa a rota.
 * Espelha os app.use/app.get de server.ts. O teste
 * tests/selfEvolutionSiteWideDiscovery.test.ts compara esta tabela com
 * server.ts, para que nenhuma rota nova fique fora da vigilancia.
 * A correspondencia indica a area de investigacao, NAO a causa raiz.
 */
export const API_ROUTE_FILES: ReadonlyArray<readonly [string, string]> = [
  // Montados com prefixo proprio (server.ts app.use)
  ['/api/internal', 'server/routes/internalRoutes.ts'],
  ['/api/conversations', 'server/routes/conversationRoutes.ts'],
  ['/api/projects', 'server/routes/projectRoutes.ts'],
  ['/api/memories', 'server/routes/memoryRoutes.ts'],
  ['/api/site-factory', 'server/routes/siteFactoryRoutes.ts'],
  ['/api/project-variables', 'server/routes/projectVariableRoutes.ts'],
  ['/api/professional-factory', 'server/routes/professionalFactoryRoutes.ts'],
  ['/api/forja', 'server/routes/forjaRoutes.ts'],
  ['/api/admin/ai', 'server/routes/adminAiRoutes.ts'],
  ['/api/admin/observability', 'server/routes/observabilityRoutes.ts'],
  ['/api/admin/self-evolution', 'server/routes/selfEvolutionRoutes.ts'],
  ['/api/admin/feature-flags', 'server/routes/featureFlagRoutes.ts'],
  ['/api/admin/external-audits', 'server/routes/externalAuditRoutes.ts'],
  ['/api/admin/disaster-recovery', 'server/routes/portableRecoveryRoutes.ts'],
  ['/api/admin/releases', 'server/routes/releaseGovernanceRoutes.ts'],
  ['/api/admin/security/incidents', 'server/routes/securityIncidentRoutes.ts'],
  ['/api/imports', 'server/routes/externalImportRoutes.ts'],
  ['/api/site-audits', 'server/routes/siteAuditRoutes.ts'],
  ['/api/social-search', 'server/routes/socialSearchRoutes.ts'],
  ['/api/tools', 'server/routes/toolRoutes.ts'],
  ['/api/github', 'server/routes/githubAppRoutes.ts'],
  ['/api/site-commands', 'server/routes/siteCommandRoutes.ts'],
  ['/api/code-workspace', 'server/routes/codeWorkspaceRoutes.ts'],
  ['/api/ai/speech', 'server/routes/speechRoutes.ts'],
  ['/api/ai/media', 'server/routes/mediaRoutes.ts'],
  ['/api/ai', 'server/routes/aiRoutes.ts'],
  ['/api/deploy', 'server/routes/deployRoutes.ts'],
  // Routers montados direto em /api
  ['/api/health', 'server/routes/healthRoutes.ts'],
  ['/api/capabilities', 'server/routes/capabilityRoutes.ts'],
  ['/api/knowledge-bases', 'server/routes/knowledgeRoutes.ts'],
  ['/api/generate-site', 'server/routes/siteBuilderRoutes.ts'],
  ['/api/refine-site', 'server/routes/siteBuilderRoutes.ts'],
  // Rotas declaradas no proprio server.ts
  ['/api/users', 'server.ts'],
  ['/api/credits', 'server.ts'],
  ['/api/wallet', 'server.ts'],
  ['/api/payments', 'server.ts'],
  ['/api/ai-chat', 'server.ts'],
  ['/api/chat', 'server.ts'],
  ['/api/admin/dashboard', 'server.ts'],
  ['/api/admin/grant-credits', 'server.ts'],
];

/** Rotas chamadas por agendamento (cron); uma unica falha ja merece aviso. */
export const SCHEDULED_JOB_PATHS: ReadonlyArray<readonly [string, string]> = [
  ['/api/internal/backups/run', 'Backup automatico criptografado'],
  ['/api/internal/self-evolution/run', 'Ciclo de auto-evolucao'],
  ['/api/internal/wallet/expire-reservations', 'Liberacao de reservas de credito'],
  ['/api/internal/payments/reconcile', 'Conciliacao de pagamentos'],
  ['/api/internal/executions/reconcile', 'Conciliacao de execucoes'],
  ['/api/internal/migrations', 'Migrations do banco'],
];

/** Prefixo mais longo que casa com o caminho (segmento inteiro). */
export function routeFileFor(path: string): { prefix: string; file: string } | null {
  let best: { prefix: string; file: string } | null = null;
  for (const [prefix, file] of API_ROUTE_FILES) {
    if (path === prefix || path.startsWith(`${prefix}/`)) {
      if (!best || prefix.length > best.prefix.length) best = { prefix, file };
    }
  }
  return best;
}

export function scheduledJobFor(path: string): { path: string; label: string } | null {
  for (const [jobPath, label] of SCHEDULED_JOB_PATHS) {
    if (path === jobPath || path.startsWith(`${jobPath}/`)) return { path: jobPath, label };
  }
  return null;
}
