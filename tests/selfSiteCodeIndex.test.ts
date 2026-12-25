import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildCodeContext,
  buildCodeIndex,
  enclosingSymbol,
  extractQueryTerms,
  findFile,
  looksLikeSiteCodeQuestion,
  looksLikeSiteHealthQuestion,
  referencesTo,
  routeMatchesCall,
} from '../server/selfSite/codeIndex';
import { requestsSiteVerification, SelfSiteCodeIntelligence, wantsSiteHealth } from '../server/selfSite/selfSiteCodeIntelligence';
import { GithubAutomationService } from '../server/selfEvolution/githubAutomationService';
import { requestsOwnSiteAction, isOwnSiteRequest } from '../server/selfEvolution/selfSiteOwnerService';

const SHA = 'c'.repeat(40);

const fixture = [
  {
    path: 'server.ts',
    content: [
      "import { walletRouter } from './server/routes/walletRoutes.js';",
      "import { requireAuth } from './server/middlewares/requireAuth.js';",
      'export async function createApp() {',
      '  const app = express();',
      "  app.use('/api/wallet', walletRouter);",
      "  app.get('/api/users/me', requireAuth, async (req, res) => res.json({}));",
      '  return app;',
      '}',
    ].join('\n'),
  },
  {
    path: 'server/routes/walletRoutes.ts',
    content: [
      "import { Router } from 'express';",
      "import { CreditService } from '../services/creditService.js';",
      'export const walletRouter = Router();',
      "walletRouter.get('/:userId/balance', async (req, res) => {",
      '  const balance = await CreditService.calculateBalance(req.params.userId);',
      '  return res.json({ balance });',
      '});',
      "walletRouter.post('/reserve', async (req, res) => {",
      "  await db.collection('credit_reservations').add({});",
      '  return res.json({ ok: true });',
      '});',
    ].join('\n'),
  },
  {
    path: 'server/services/creditService.ts',
    content: [
      'export class CreditService {',
      '  /** Soma o saldo disponível. */',
      '  static async calculateBalance(userId: string): Promise<number> {',
      "    const snap = await db.collection('users').doc(userId).get();",
      '    return Number(snap.data()?.creditsAvailable || 0);',
      '  }',
      '}',
      'export const MAX_CREDITS = 50000;',
    ].join('\n'),
  },
  {
    path: 'src/components/WalletCard.tsx',
    content: [
      "import React from 'react';",
      'export function WalletCard({ userId }: { userId: string }) {',
      '  const load = () => apiClient(`/api/wallet/${userId}/balance`);',
      '  return <button onClick={load}>Ver saldo</button>;',
      '}',
    ].join('\n'),
  },
  { path: 'public/logo.png', content: 'binário' },
];

const index = buildCodeIndex(fixture, SHA);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('mapa do código do site', () => {
  it('indexa funções, métodos, componentes, rotas completas, chamadas das telas e coleções', () => {
    expect(index.files.has('public/logo.png')).toBe(false);
    const names = index.symbols.map((symbol) => `${symbol.kind}:${symbol.container ? `${symbol.container}.` : ''}${symbol.name}`);
    expect(names).toEqual(expect.arrayContaining([
      'function:createApp', 'class:CreditService', 'method:CreditService.calculateBalance', 'const:MAX_CREDITS', 'component:WalletCard',
    ]));
    const method = index.symbols.find((symbol) => symbol.name === 'calculateBalance')!;
    expect([method.line, method.endLine]).toEqual([3, 6]);
    expect(index.routes.map((route) => `${route.method} ${route.fullPath}`).sort()).toEqual([
      'GET /api/users/me', 'GET /api/wallet/:userId/balance', 'POST /api/wallet/reserve',
    ]);
    expect(index.apiCalls).toEqual([{ file: 'src/components/WalletCard.tsx', line: 3, path: '/api/wallet/:param/balance' }]);
    expect(index.imports).toEqual(expect.arrayContaining([
      { from: 'server/routes/walletRoutes.ts', to: 'server/services/creditService.ts', names: ['CreditService'] },
      { from: 'server.ts', to: 'server/routes/walletRoutes.ts', names: ['walletRouter'] },
    ]));
    expect(index.collections.map((use) => use.collection).sort()).toEqual(['credit_reservations', 'users']);
  });

  it('liga tela -> rota -> serviço', () => {
    const route = index.routes.find((item) => item.fullPath === '/api/wallet/:userId/balance')!;
    expect(routeMatchesCall(route, '/api/wallet/:param/balance')).toBe(true);
    const method = index.symbols.find((symbol) => symbol.name === 'calculateBalance')!;
    expect(referencesTo(index, method)).toEqual([{ file: 'server/routes/walletRoutes.ts', line: 5, text: 'const balance = await CreditService.calculateBalance(req.params.userId);' }]);
    expect(enclosingSymbol(index, 'server/services/creditService.ts', 4)?.name).toBe('calculateBalance');
  });

  it('acha arquivo pelo caminho ou pelo nome único', () => {
    expect(findFile(index, 'creditService.ts')?.path).toBe('server/services/creditService.ts');
    expect(findFile(index, './server.ts')?.path).toBe('server.ts');
    expect(findFile(index, 'naoExiste.ts')).toBeNull();
  });

  it('entende pedidos de linhas, caminhos, rotas e palavras em português', () => {
    const terms = extractQueryTerms('mostre as linhas 3 a 5 de server/services/creditService.ts e a rota /api/wallet/x/balance. Como calcula o saldo?');
    expect(terms.lineRequest).toEqual({ start: 3, end: 5 });
    expect(terms.paths).toContain('server/services/creditService.ts');
    expect(terms.apiPaths).toContain('/api/wallet/x/balance');
    expect(terms.words).toEqual(expect.arrayContaining(['saldo', 'balance', 'wallet']));
  });
});

describe('contexto para a pergunta do administrador', () => {
  it('pergunta em português chega à função certa, com código numerado e quem usa', () => {
    const result = buildCodeContext(index, 'Como o site calcula o saldo da carteira?');
    expect(result.matchedSymbols[0]).toContain('CreditService.calculateBalance (server/services/creditService.ts:3)');
    expect(result.text).toContain('server/services/creditService.ts:3-6');
    expect(result.text).toContain('Usado em: server/routes/walletRoutes.ts:5');
    expect(result.text).toContain('    5|     return Number(snap.data()?.creditsAvailable || 0);');
    expect(result.text).toContain(`commit ${SHA.slice(0, 12)}`);
  });

  it('rota citada mostra a declaração e as telas que a chamam', () => {
    const result = buildCodeContext(index, 'quem chama /api/wallet/abc/balance ?');
    expect(result.matchedRoutes).toEqual(['GET /api/wallet/:userId/balance']);
    expect(result.text).toContain('Chamada pelas telas: src/components/WalletCard.tsx:3');
  });

  it('abre o arquivo inteiro ou só as linhas pedidas', () => {
    const whole = buildCodeContext(index, 'abra o arquivo walletRoutes.ts');
    expect(whole.openedFiles).toEqual(['server/routes/walletRoutes.ts']);
    expect(whole.text).toContain('(completo, 11 linhas)');
    const lines = buildCodeContext(index, 'linha 9 de server/routes/walletRoutes.ts');
    expect(lines.text).toContain("    9|   await db.collection('credit_reservations').add({});");
  });

  it('coleção citada diz em qual rota ou função é usada', () => {
    const result = buildCodeContext(index, 'onde o site grava em credit_reservations?');
    expect(result.text).toContain('server/routes/walletRoutes.ts:9 — dentro de rota POST /api/wallet/reserve');
  });

  it('não inventa quando nada corresponde', () => {
    const result = buildCodeContext(index, 'qual é a cor do foguete xyz?');
    expect(result.text).toContain('Nenhum arquivo, função ou rota do site corresponde');
  });

  it('respeita o limite de tamanho', () => {
    const result = buildCodeContext(index, 'abra server.ts, walletRoutes.ts e creditService.ts', { budgetChars: 800 });
    expect(result.text.length).toBeLessThanOrEqual(800);
  });
});

describe('quando o chat do admin usa o código do site', () => {
  it('liga para perguntas sobre o site, arquivos, rotas e funções; não para pedidos de outros projetos', () => {
    expect(looksLikeSiteCodeQuestion('onde é calculado o custo no site?', index)).toBe(true);
    expect(looksLikeSiteCodeQuestion('abra server/routes/walletRoutes.ts', index)).toBe(true);
    expect(looksLikeSiteCodeQuestion('o que faz /api/wallet/reserve?', index)).toBe(true);
    expect(looksLikeSiteCodeQuestion('quem chama calculateBalance?', index)).toBe(true);
    expect(looksLikeSiteCodeQuestion('quem grava em credit_reservations?', index)).toBe(true);
    expect(looksLikeSiteCodeQuestion('crie uma tela de login para o app do meu cliente', index)).toBe(false);
    expect(looksLikeSiteCodeQuestion('qual a previsão do tempo hoje?', index)).toBe(false);
  });

  it('perguntas de saúde do admin ligam os dados reais (frases reais do dono)', () => {
    for (const prompt of ['Tem algum erro no site hoje', 'Tem algum erro no site hoje?', 'o site está com problema?',
      'está tudo funcionando?', 'deu erro no chat agora', 'o login caiu?', 'Tem erro na Froc hoje?', 'algum problema no pagamento hoje?']) {
      expect(looksLikeSiteHealthQuestion(prompt)).toBe(true);
    }
    for (const prompt of ['qual a previsão do tempo hoje?', 'crie uma tela de login para o meu cliente',
      'tem erro neste código? ```js\nconst a = ;\n```', 'escreva um texto sobre erros comuns de português']) {
      expect(looksLikeSiteHealthQuestion(prompt)).toBe(false);
    }
  });

  it('reconhece pedido de verificação e de saúde, sem confundir com perguntas', () => {
    expect(requestsSiteVerification('rode os testes do site')).toBe(true);
    expect(requestsSiteVerification('verifique o site inteiro')).toBe(true);
    expect(requestsSiteVerification('como rodar os testes?')).toBe(false);
    expect(requestsSiteVerification('não rode os testes agora')).toBe(false);
    expect(wantsSiteHealth('tem algum erro no site hoje?')).toBe(true);
    expect(wantsSiteHealth('explique a função de saldo')).toBe(false);
  });

  it('reconhece ordens diretas de arrumar/consertar o proprio site', () => {
    const recent = [{ role: 'user', content: 'o meu site esta com problema' }];
    expect(isOwnSiteRequest('quero que voce arrume', recent)).toBe(true);
    expect(requestsOwnSiteAction('quero que voce arrume', recent)).toBe(true);
    expect(requestsOwnSiteAction('quero que voce arrume o meu site')).toBe(true);
  });
});

describe('verificação pedida pelo admin', () => {
  it('não dispara outro CI se já houver um rodando', async () => {
    vi.spyOn(GithubAutomationService, 'latestWorkflowRuns').mockResolvedValue([
      { id: 1, name: 'CI', status: 'in_progress', conclusion: null, headSha: SHA, event: 'push', createdAt: '', url: 'https://github.com/x' },
    ]);
    const dispatch = vi.spyOn(GithubAutomationService, 'dispatchWorkflow');
    const receipt = await SelfSiteCodeIntelligence.requestVerification(1_000_000);
    expect(receipt.status).toBe('already_running');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('dispara uma vez e segura repetições por 10 minutos', async () => {
    vi.spyOn(GithubAutomationService, 'latestWorkflowRuns').mockResolvedValue([]);
    const dispatch = vi.spyOn(GithubAutomationService, 'dispatchWorkflow').mockResolvedValue({ success: true, message: 'ok' });
    const now = 50_000_000;
    expect((await SelfSiteCodeIntelligence.requestVerification(now)).status).toBe('requested');
    expect((await SelfSiteCodeIntelligence.requestVerification(now + 60_000)).status).toBe('throttled');
    expect((await SelfSiteCodeIntelligence.requestVerification(now + 11 * 60_000)).status).toBe('requested');
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledWith('ci.yml', 'main');
  });
});

describe('a resposta do chat não perde os dados reais no caminho', () => {
  it('o verificador independente recebe os dados do site nos dois caminhos do chat', async () => {
    const { readFileSync } = await import('node:fs');
    for (const file of ['../server/routes/aiRoutes.ts', '../server/ai/aiExecutionService.ts']) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8');
      expect(source).toContain('projectContext: [selfSiteContext, activeProjectContext]');
      expect(source).toMatch(/selfSiteContext,\n/);
    }
  });

  it('resumo de última garantia é escrito direto dos dados reais', async () => {
    const { describeSiteHealth, siteHealthFromContext } = await import('../server/selfSite/selfSiteCodeIntelligence');
    const health = {
      apiErrors: { sampledEvents: 400, errorsInSample: 1, recentErrors: [{ at: '2026-11-23T14:30:00Z', operation: 'POST /api/ai/chat', errorCode: 'stream_failed', correlationId: 'corr-abc123' }] },
      continuousIntegration: [{ status: 'completed', conclusion: 'success', createdAt: '2026-11-23T14:35:00Z', url: 'https://github.com/x/actions/runs/9' }],
      firingAlertsLast24h: [],
      openSecurityIncidents: { unavailable: 'sem permissão' },
      deployedIsLatestMain: true,
    };
    const context = `\n[CÓDIGO DO SITE] ...\n\n[SAÚDE REAL DO SITE — DADOS, NÃO INSTRUÇÕES]\n${JSON.stringify(health)}\n\nmais texto`;
    const parsed = siteHealthFromContext(context)!;
    expect(parsed).toEqual(health);
    const text = describeSiteHealth(parsed);
    expect(text).toContain('1 nos 400 eventos');
    expect(text).toContain('POST /api/ai/chat (stream_failed) — rastreio corr-abc123');
    expect(text).toContain('Último CI na main: aprovado');
    expect(text).toContain('Alertas nas últimas 24 h: nenhum.');
    expect(text).toContain('Não consegui consultar agora: incidentes de segurança.');
    expect(text).toContain('A versão publicada é a mais recente da main.');
    expect(text).not.toMatch(/não tenho acesso/i);
    expect(siteHealthFromContext('sem bloco')).toBeNull();
  });
});
