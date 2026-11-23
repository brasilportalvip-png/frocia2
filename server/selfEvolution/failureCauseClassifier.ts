/**
 * Separa falhas de CONFIGURACAO/SERVICO EXTERNO (faturamento, permissao,
 * credencial, cota, rede) de falhas de CODIGO. Causas externas viram aviso
 * com instrucao para o administrador; so causas de codigo viram tarefa de
 * correcao automatica. Nunca devolve a mensagem original (pode ter segredo).
 */
export type FailureCauseKind = 'external' | 'code';

export interface FailureCause {
  kind: FailureCauseKind;
  code: string;
  title: string;
  instruction: string;
}

const EXTERNAL_RULES: ReadonlyArray<{
  code: string;
  pattern: RegExp;
  title: string;
  instruction: string;
}> = [
  {
    code: 'billing_disabled',
    pattern: /billing account|billing.{0,40}(disabled|not enabled)|accountDisabled|BILLING_DISABLED/i,
    title: 'Faturamento do Google Cloud/Firebase desativado',
    instruction: 'Abra o console do Firebase, confirme o plano Blaze e uma conta de faturamento ativa no projeto. Nao e erro de codigo.',
  },
  {
    code: 'credentials_invalid',
    pattern: /invalid_grant|UNAUTHENTICATED|invalid.{0,20}credential|private key|Bad credentials|token (expired|revoked)/i,
    title: 'Credencial invalida ou expirada',
    instruction: 'Gere uma nova chave/token no servico correspondente e atualize a variavel na Vercel (Settings > Environment Variables). Depois faca Redeploy.',
  },
  {
    code: 'permission_denied',
    pattern: /PERMISSION_DENIED|does not have .{0,60}(permission|access)|insufficient permission|Resource not accessible by integration|403 Forbidden/i,
    title: 'Permissao negada pelo servico externo',
    instruction: 'Conceda a permissao necessaria a conta de servico ou ao GitHub App (papel/escopo) no painel do servico. Nao e erro de codigo.',
  },
  {
    code: 'quota_exceeded',
    pattern: /quota|RESOURCE_EXHAUSTED|rate.?limit|429 Too Many|exceeded your current/i,
    title: 'Cota ou limite do servico externo atingido',
    instruction: 'Verifique a cota/limite no painel do provedor (Google, Gemini, GitHub, Mercado Pago) e aumente o limite ou aguarde a renovacao.',
  },
  {
    code: 'resource_missing',
    pattern: /bucket does not exist|The specified bucket|NOT_FOUND: .{0,40}(database|bucket|project)|project .{0,30} not found/i,
    title: 'Recurso externo inexistente (bucket, banco ou projeto)',
    instruction: 'Confira se o recurso existe e se o nome na variavel da Vercel esta correto (ex.: FIREBASE_STORAGE_BUCKET).',
  },
  {
    code: 'config_missing',
    pattern: /not[_ ]configured|nao configurad|não configurad|missing (env|environment|variable)|is not set/i,
    title: 'Configuracao ausente',
    instruction: 'Defina a variavel de ambiente indicada na Vercel e faca Redeploy.',
  },
  {
    code: 'network_unavailable',
    pattern: /ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|503 Service Unavailable/i,
    title: 'Servico externo indisponivel ou rede instavel',
    instruction: 'Normalmente se resolve sozinho. Se repetir por horas, verifique a pagina de status do provedor.',
  },
];

function describeError(error: unknown, depth = 0): string {
  if (depth > 3 || error === null || error === undefined) return '';
  if (typeof error === 'string') return error;
  if (error instanceof Error) {
    const extra = error as Error & { code?: unknown; errors?: unknown; cause?: unknown; reason?: unknown };
    return [
      error.name,
      error.message,
      typeof extra.code === 'string' || typeof extra.code === 'number' ? String(extra.code) : '',
      typeof extra.reason === 'string' ? extra.reason : '',
      Array.isArray(extra.errors)
        ? extra.errors.map((item) => describeError(item, depth + 1)).join(' ')
        : '',
      describeError(extra.cause, depth + 1),
    ].join(' ');
  }
  if (typeof error === 'object') {
    const record = error as Record<string, unknown>;
    return ['message', 'reason', 'code', 'status']
      .map((key) => (typeof record[key] === 'string' || typeof record[key] === 'number' ? String(record[key]) : ''))
      .join(' ');
  }
  return '';
}

export function classifyFailureCause(error: unknown): FailureCause {
  const text = describeError(error).slice(0, 4000);
  for (const rule of EXTERNAL_RULES) {
    if (rule.pattern.test(text)) {
      return { kind: 'external', code: rule.code, title: rule.title, instruction: rule.instruction };
    }
  }
  return {
    kind: 'code',
    code: 'code_error',
    title: 'Erro no codigo do servidor',
    instruction: 'A auto-evolucao investiga o arquivo da rota, reproduz o erro em teste e propoe a correcao.',
  };
}

const KNOWN_CODES = new Set([...EXTERNAL_RULES.map((rule) => rule.code), 'code_error']);

export function failureCauseFromCode(code: string | null | undefined): FailureCause | null {
  if (!code || !KNOWN_CODES.has(code)) return null;
  if (code === 'code_error') return classifyFailureCause('');
  const rule = EXTERNAL_RULES.find((item) => item.code === code)!;
  return { kind: 'external', code: rule.code, title: rule.title, instruction: rule.instruction };
}

/** Anota a causa (somente o codigo, sem a mensagem) para a telemetria da requisicao. */
export function noteFailureCause(res: { locals?: Record<string, unknown> } | undefined, error: unknown): FailureCause {
  const cause = classifyFailureCause(error);
  if (res) {
    res.locals = res.locals || {};
    res.locals.failureCause = cause.code;
  }
  return cause;
}
