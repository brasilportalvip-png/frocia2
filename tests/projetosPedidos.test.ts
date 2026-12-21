/**
 * 19/12/2026 — O Froc IA trabalha como o Claude trabalhou nos sites do dono:
 * conhece os projetos pelo nome, faz um PEDIDO específico com teste e PR, e confere o site no ar.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createZip, parseTextSwap as workerParseTextSwap, runExternalAudit, validateAuditRequest } from '../worker/external-audit.mjs';
import { run } from '../worker/sandbox-process.mjs';
import { ExternalAuditService, type DbLike } from '../server/externalAudit/externalAuditService.js';
import { externalAuditReply, projectConversationReply, setWriteCredentialConfigured } from '../server/externalAudit/externalAuditChatService.js';
import { DEFAULT_PROJECTS, formatLiveCheck, liveSiteCheck, safeSiteUrl } from '../server/externalAudit/projectRegistry.js';
import { ExternalAuditRunner } from '../server/externalAudit/externalAuditRunner.js';
import { downloadRepositoryZip } from '../server/externalAudit/githubPullRequest.js';
import { createHmac } from 'node:crypto';
import { formatAuditEvent, formatAuditFinished } from '../server/externalAudit/externalAuditMessages.js';
import { parseTextSwap } from '../shared/projectIntent.js';
import { formatChangeReady } from '../server/externalAudit/externalAuditMessages.js';
import { changeInstruction, findProjectMention, isChangeCancel, isChangeConfirm, isChangeRequest, isLiveCheckRequest, parseProjectCommand, type ProjectRef } from '../shared/projectIntent.js';
import { isAuditConversationMessage } from '../shared/externalAuditIntent.js';
import type { GithubApi } from '../server/externalAudit/githubPullRequest.js';
import { deepThinkingConfig } from '../worker/external-audit-agent.mjs';
import { strongestProModel } from '../worker/engineering-model-session.mjs';
import { runEngineerAgent } from '../worker/external-audit.mjs';
import { hasChangeSignal, hasProblemSignal, isAffirmative, isNegative, lexiconSize, wantsStartNow } from '../shared/frocLexicon.js';
import { fuzzyProjectMention, parseBrainDecision, setProjectBrain, type BrainDecision } from '../server/externalAudit/projectBrain.js';

// Testes nunca chamam a IA de verdade (mesmo com GEMINI_API_KEY no .env): cada teste do cérebro troca por uma resposta fixa.
setProjectBrain(async () => null);

// ---------------------------------------------------------------- banco em memória (mesma forma do Firestore Admin)
function memoryDb() {
  const rows = new Map<string, Map<string, any>>();
  const table = (name: string) => { if (!rows.has(name)) rows.set(name, new Map()); return rows.get(name)!; };
  const clone = (v: any) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const ref = (name: string, id: string) => ({
    async get() { const d = table(name).get(id); return { exists: d !== undefined, id, data: () => clone(d) }; },
    async set(data: any, options?: any) { table(name).set(id, options?.merge ? { ...(table(name).get(id) || {}), ...clone(data) } : clone(data)); },
    async update(data: any) { if (!table(name).has(id)) throw new Error('not_found'); table(name).set(id, { ...table(name).get(id), ...clone(data) }); },
    async delete() { table(name).delete(id); },
  });
  const query = (name: string, filters: Array<[string, string, any]>, max = Infinity): any => ({
    where: (f: string, op: string, v: any) => query(name, [...filters, [f, op, v]], max),
    limit: (n: number) => query(name, filters, n),
    async get() {
      const docs = [...table(name).entries()].filter(([, d]) => filters.every(([f, op, v]) => (op === 'in' ? v.includes(d[f]) : d[f] === v)))
        .slice(0, max).map(([id, d]) => ({ exists: true, id, data: () => clone(d) }));
      return { docs };
    },
  });
  const db: DbLike = {
    collection: (name: string) => ({ ...query(name, []), doc: (id: string) => ref(name, id) }),
    async runTransaction(fn) { const w: Array<() => Promise<unknown>> = []; const r = await fn({ get: x => x.get(), update: (x, d) => { w.push(() => x.update(d)); } }); for (const f of w) await f(); return r; },
  };
  return { db, rows };
}

function fakeGithub() {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  let blob = 0;
  const api: GithubApi = async (method, p, body) => {
    calls.push({ method, path: p, body });
    if (method === 'GET' && /^\/repos\/[^/]+\/[^/]+$/.test(p)) return { status: 200, json: { default_branch: 'main', permissions: { push: true } } };
    if (method === 'GET' && p.includes('/git/commits/')) return { status: 200, json: { tree: { sha: 'tree0' } } };
    if (method === 'GET' && p.includes('/git/ref/heads/')) return { status: 200, json: { object: { sha: 'c'.repeat(40) } } };
    if (method === 'GET' && p.includes('/git/trees/')) return { status: 200, json: { tree: [] } };
    if (method === 'POST' && p.endsWith('/git/blobs')) return { status: 201, json: { sha: `blob${++blob}` } };
    if (method === 'POST' && p.endsWith('/git/trees')) return { status: 201, json: { sha: 'tree1' } };
    if (method === 'POST' && p.endsWith('/git/commits')) return { status: 201, json: { sha: 'd'.repeat(40) } };
    if (method === 'POST' && p.endsWith('/git/refs')) return { status: 201, json: {} };
    if (method === 'GET' && p.includes('/pulls?state=open')) return { status: 200, json: [] };
    if (method === 'GET' && p.includes('/pulls?state=all')) return { status: 200, json: [{ number: 7, html_url: 'https://github.com/brasilportalvip-png/Froc-Rota-Turismo/pull/7', state: 'closed', merged_at: '2026-12-19T12:00:00Z', head: { ref: 'froc/auditoria-auditid000' } }] };
    if (method === 'POST' && p.endsWith('/pulls')) return { status: 201, json: { number: 7, html_url: 'https://github.com/brasilportalvip-png/Froc-Rota-Turismo/pull/7' } };
    return { status: 404, json: { message: 'Not Found' } };
  };
  return { api, calls };
}

function makeService(denied: string[] = []) {
  const { db, rows } = memoryDb();
  const github = fakeGithub();
  let clock = 1_000_000; let n = 0; let dispatches = 0;
  const service = new ExternalAuditService({ db, dispatch: async () => { dispatches++; return { success: true, message: 'ok' }; }, now: () => (clock += 1000),
    writeApi: async (owner: string, repo: string) => {
      if (denied.includes(repo)) throw new Error(`não tenho permissão de escrita em ${owner}/${repo}. Instale o GitHub App do Froc IA nesse repositório.`);
      return github.api;
    }, newId: () => `auditid${String(++n).padStart(3, '0')}` });
  return { service, rows, github, dispatches: () => dispatches, advance: (ms: number) => { clock += ms; } };
}
const admin = { role: 'admin', uid: 'admin1', tenantId: 't1', conversationId: 'conv1', hasAttachments: false };
const ask = (service: ExternalAuditService, prompt: string) => externalAuditReply(service, { ...admin, prompt });

// ---------------------------------------------------------------- entender o que o dono escreveu
describe('Projetos do dono: entender a conversa', () => {
  const projects: ProjectRef[] = DEFAULT_PROJECTS.map(p => ({ ...p, id: p.name }));

  it('lista, cadastra e remove projeto pela conversa', () => {
    expect(parseProjectCommand('meus projetos')).toEqual({ action: 'list' });
    expect(parseProjectCommand('Quais são os meus projetos')).toEqual({ action: 'list' });
    expect(parseProjectCommand('projeto Froc X: repo https://github.com/brasilportalvip-png/froc-x-uber site https://froc-x-uber.vercel.app app com.frocx.app')).toEqual({
      action: 'upsert', name: 'Froc X', owner: 'brasilportalvip-png', repo: 'froc-x-uber', siteUrl: 'https://froc-x-uber.vercel.app', androidPackage: 'com.frocx.app' });
    expect(parseProjectCommand('projeto Manual Católico: site https://manual-cat-lico.vercel.app/')).toMatchObject({ action: 'upsert', siteUrl: 'https://manual-cat-lico.vercel.app', repo: null });
    expect(parseProjectCommand('remova o projeto Froc X')).toEqual({ action: 'remove', name: 'Froc X' });
    expect(parseProjectCommand('projeto novo: quero ideias')).toBeNull();
  });

  it('reconhece o projeto pelo nome, apelido, link do GitHub ou site (o nome mais longo vence)', () => {
    expect(findProjectMention('no Froc Rota, adicione a wemobi', projects)?.name).toBe('Froc Rota Turismo');
    expect(findProjectMention('confira o site do caça fantasma', projects)?.name).toBe('Froc Sobrenatural');
    expect(findProjectMention('mude o título do Froc IA Marketing Engine', projects)?.name).toBe('Froc IA Marketing Engine');
    expect(findProjectMention('ajuste o https://github.com/brasilportalvip-png/Portal-Vip-Brasil', projects)?.name).toBe('Portal Vip Brasil');
    expect(findProjectMention('olhe https://froc-x-uber.vercel.app/painel', projects)?.name).toBe('Froc X');
    expect(findProjectMention('crie um site de pizzaria', projects)).toBeNull();
  });

  it('pedido específico: verbo de mudança vira pedido; pergunta, auditoria e conversa comum não', () => {
    expect(isChangeRequest('Adicione a wemobi como parceira de ônibus no Froc Rota Turismo')).toBe(true);
    expect(isChangeRequest('no Froc Sobrenatural, coloque o botão de excluir conta no painel')).toBe(true);
    expect(isChangeRequest('troque o preço do pacote de 50 créditos no Froc Sobrenatural para 19,90')).toBe(true);
    expect(isChangeRequest('faça uma auditoria completa no Froc Rota')).toBe(false);
    expect(isChangeRequest('como faço para adicionar parceiro no Froc Rota?')).toBe(false);
    expect(isChangeRequest('adicione isso')).toBe(false);
    expect(isChangeRequest('crie um post sobre o Froc Rota Turismo para o Instagram')).toBe(false);
    expect(isChangeRequest('crie uma imagem do Froc Sobrenatural para o Facebook')).toBe(false);
    expect(isChangeRequest('coloque a foto do fundador na página Sobre do Portal Vip')).toBe(true);
    expect(changeInstruction('  por favor,   adicione   a wemobi  ')).toBe('adicione a wemobi');
  });

  it('confirmação e cancelamento não se confundem com o "sim"/"confirmar" dos comandos do site', () => {
    for (const t of ['pode começar', 'Pode começar!', 'sim, pode começar', 'confirmo o pedido', 'manda bala']) expect(isChangeConfirm(t)).toBe(true);
    for (const t of ['sim', 'confirmar', 'pode excluir', 'pode']) expect(isChangeConfirm(t)).toBe(false);
    expect(isChangeCancel('cancela o pedido')).toBe(true);
    expect(isChangeCancel('cancelar')).toBe(false);
  });

  it('conferir o site no ar', () => {
    expect(isLiveCheckRequest('confira o site do Froc Sobrenatural')).toBe(true);
    expect(isLiveCheckRequest('veja se o Froc Rota está no ar')).toBe(true);
    expect(isLiveCheckRequest('verifique as páginas do Portal Vip')).toBe(true);
    expect(isLiveCheckRequest('escreva um texto sobre turismo')).toBe(false);
  });

  it('o chat do administrador manda direto ao servidor (sem cair no "confirmar" dos comandos do site)', () => {
    expect(isAuditConversationMessage('meus projetos')).toBe(true);
    expect(isAuditConversationMessage('pode começar')).toBe(true);
    expect(isAuditConversationMessage('cancela o pedido')).toBe(true);
    expect(isAuditConversationMessage('projeto Froc X: site https://froc-x-uber.vercel.app')).toBe(true);
    expect(isAuditConversationMessage('teste de prontidão')).toBe(true);
    expect(isAuditConversationMessage('olá, tudo bem?')).toBe(false);
  });

  it('endereço do site: só https público (nada de IP, localhost ou rede interna)', () => {
    expect(safeSiteUrl('https://froc-rota-turismo.vercel.app/')).toBe('https://froc-rota-turismo.vercel.app');
    for (const bad of ['http://site.com', 'https://127.0.0.1', 'https://localhost', 'https://user:pw@site.com', 'https://intranet', 'https://x.internal']) expect(safeSiteUrl(bad)).toBeNull();
  });
});

// ---------------------------------------------------------------- conversa completa
describe('Projetos do dono: pela conversa', () => {
  it('"meus projetos" mostra os projetos conhecidos; dá para completar o repositório', async () => {
    const { service, rows } = makeService();
    const list = await ask(service, 'meus projetos');
    expect(list).toMatch(/Seus projetos \(12\)/);
    expect(list).toMatch(/Froc Rota Turismo\*\* — `brasilportalvip-png\/Froc-Rota-Turismo`/);
    expect(list).toMatch(/Oráculos TS\*\* — sem repositório cadastrado/);
    expect(list).toMatch(/Musa Privé\*\* — `brasilportalvip-png\/MUSA-PRIVE`/);
    expect(await ask(service, 'projeto Froc X: repo https://github.com/brasilportalvip-png/froc-x-uber')).toMatch(/Projeto Froc X salvo:\*\* repositório `brasilportalvip-png\/froc-x-uber`, site https:\/\/froc-x-uber\.vercel\.app/);
    expect([...rows.get('owner_projects')!.values()].filter(p => p.uid === 'admin1')).toHaveLength(12);
    expect(await ask(service, 'remova o projeto Froc X')).toMatch(/Tirei o projeto \*\*Froc X\*\*/);
    expect(await ask(service, 'meus projetos')).toMatch(/Seus projetos \(11\)/);
  });

  it('pedido específico: pergunta antes, só começa com "pode começar" e vai para a fila com o pedido', async () => {
    const { service, rows, dispatches } = makeService();
    const reply = await ask(service, 'No Froc Rota, adicione a wemobi (Awin 41828) como parceira de ônibus');
    expect(reply).toMatch(/^\*\*Froc Rota Turismo:\*\* \n> No Froc Rota, adicione a wemobi/);
    expect(reply).toMatch(/Eu aviso aqui o Pull Request assim que ele abrir\. Responda \*\*"pode começar"\*\*/);
    expect(rows.get('external_audits')?.size || 0).toBe(0);
    expect(dispatches()).toBe(0);
    const started = await ask(service, 'pode começar');
    expect(started).toBe('⏳ Fazendo em **Froc Rota Turismo**. Te aviso aqui quando o Pull Request estiver pronto para o Merge.');
    const [doc] = [...rows.get('external_audits')!.values()];
    expect(doc.change).toEqual({ instruction: 'No Froc Rota, adicione a wemobi (Awin 41828) como parceira de ônibus', projectName: 'Froc Rota Turismo' });
    expect(doc.source).toMatchObject({ type: 'github', owner: 'brasilportalvip-png', repo: 'Froc-Rota-Turismo' });
    expect(dispatches()).toBe(1);
    // O pedido foi usado: "pode começar" de novo só conta o andamento, não cria outro.
    expect(await ask(service, 'pode começar')).not.toMatch(/Fazendo em/);
    expect(rows.get('external_audits')!.size).toBe(1);
  });

  it('cancelar, pedido vencido e projeto sem repositório', async () => {
    const { service, rows, advance } = makeService();
    await ask(service, 'no Froc Sobrenatural, troque o texto do botão Sair para Sair da conta');
    expect(await ask(service, 'cancela o pedido')).toMatch(/Cancelei o pedido/);
    expect(await ask(service, 'pode começar')).toBeNull();
    await ask(service, 'no Froc Sobrenatural, troque o texto do botão Sair para Sair da conta');
    advance(31 * 60_000);
    expect(await ask(service, 'pode começar')).toBeNull();
    expect(rows.get('external_audits')?.size || 0).toBe(0);
    expect(await ask(service, 'no Exu Responde, mude a cor do botão de consulta para verde')).toMatch(/preciso do repositório no GitHub/);
  });

  it('sem permissão de abrir PR no repositório: avisa antes e não gasta crédito', async () => {
    setWriteCredentialConfigured(() => true);
    const { service, rows, dispatches } = makeService(['Froc-Rota-Turismo']);
    const reply = await ask(service, 'no Froc Rota, adicione a wemobi como parceira de ônibus');
    expect(reply).toMatch(/Ainda não posso fazer pedidos em Froc Rota Turismo/);
    expect(reply).toMatch(/Instale o GitHub App do Froc IA/);
    expect(reply).toMatch(/nenhum crédito foi gasto/);
    expect(await ask(service, 'pode começar')).toBeNull();
    expect(rows.get('external_audits')?.size || 0).toBe(0);
    expect(dispatches()).toBe(0);
  });

  it('servidor sem credencial própria do GitHub (ela fica no executor): não bloqueia o pedido à toa', async () => {
    setWriteCredentialConfigured(() => false);
    const { service } = makeService(['Froc-Rota-Turismo']);
    expect(await ask(service, 'no Froc Rota, adicione a wemobi como parceira de ônibus')).toMatch(/Responda \*\*"pode começar"\*\*/);
    const sites = (async () => new Response('ok', { status: 200 })) as unknown as typeof fetch;
    expect(await projectConversationReply(service, { uid: 'admin1', tenantId: 't1', conversationId: 'conv1', prompt: 'teste de prontidão' }, sites))
      .toMatch(/⚠️ \*\*Froc Rota Turismo\*\* — repositório cadastrado; não consigo conferir daqui/);
    setWriteCredentialConfigured(() => true);
  });

  it('teste de prontidão: mostra quais projetos podem receber pedidos, sem usar a IA', async () => {
    const { service } = makeService(['Portal-Vip-Brasil']);
    const sites = (async (url: string) => new Response('ok', { status: String(url).includes('froc-x-uber') ? 500 : 200 })) as unknown as typeof fetch;
    const reply = await projectConversationReply(service, { uid: 'admin1', tenantId: 't1', conversationId: 'conv1', prompt: 'está tudo pronto para os pedidos?' }, sites);
    expect(reply).toMatch(/Prontidão para pedidos \(não gasta crédito de IA\)/);
    expect(reply).toMatch(/✅ \*\*Froc Rota Turismo\*\* — pode receber pedidos/);
    expect(reply).toMatch(/❌ \*\*Portal Vip Brasil\*\* — \*\*sem permissão de abrir PR\*\*/);
    expect(reply).toMatch(/Froc X\*\* — pode receber pedidos.*site NÃO respondeu/);
    expect(reply).toMatch(/Oráculos TS\*\* — sem repositório cadastrado/);
    expect(reply).toMatch(/Corrija os ❌/);
  });

  it('pedido com link de um repositório fora da lista também vale', async () => {
    const { service } = makeService();
    expect(await ask(service, 'adicione um rodapé com o CNPJ em https://github.com/dono/loja-nova')).toMatch(/^\*\*loja-nova:\*\* \n> adicione um rodapé/);
  });

  it('não atrapalha a auditoria completa nem a conversa comum', async () => {
    const { service, rows } = makeService();
    expect(await ask(service, 'faça uma auditoria completa em https://github.com/dono/app')).toMatch(/auditoria completa de \*\*dono\/app\*\*/);
    expect([...rows.get('external_audits')!.values()][0].change).toBeNull();
    expect(await ask(service, 'escreva um poema sobre o mar')).toBeNull();
    expect(await projectConversationReply(service, { uid: 'admin1', tenantId: 't1', conversationId: 'conv1', prompt: 'crie uma imagem de um gato astronauta' })).toBeNull();
  });

  it('PR do pedido tem título e descrição do pedido; "merge ok" lembra de conferir o site', async () => {
    const { service, rows, github } = makeService();
    await ask(service, 'no Froc Rota, adicione a wemobi como parceira de ônibus');
    await ask(service, 'pode começar');
    const [doc] = [...rows.get('external_audits')!.values()];
    const resultPath = await service.saveResult(doc, { files: [{ path: 'src/lib/afiliados.ts', content: 'x' }], report: 'relatório', commitMessage: 'feat: pedido' });
    await service.ref(doc.id).update({ status: 'completed', result: { summary: '', findingsCount: 0, bySeverity: {}, changedFiles: ['src/lib/afiliados.ts'], verified: true, checksAfter: [], baseSha: 'a'.repeat(40), branch: 'froc/auditoria-auditid000', resultPath } });
    const fresh = (await service.ref(doc.id).get()).data();
    const pr = await service.openPullRequest(fresh);
    expect(pr.url).toMatch(/pull\/7$/);
    const created = github.calls.find(c => c.method === 'POST' && c.path.endsWith('/pulls'))!;
    expect(created.body.title).toBe('Pedido Froc IA: no Froc Rota, adicione a wemobi como parceira de ônibus');
    expect(created.body.body).toMatch(/^\*\*Pedido do dono:\*\* no Froc Rota, adicione a wemobi/);
    const merged = await ask(service, 'merge ok');
    expect(merged).toMatch(/foi mesclado/);
    expect(merged).toMatch(/O pedido está no código/);
    expect(merged).toMatch(/confira o site do Froc Rota Turismo/);
  });

  it('mensagens do pedido na conversa', () => {
    expect(formatAuditEvent({ type: 'change_plan', viable: true, plan: 'Incluir a wemobi na lista de parceiros.', files: ['src/lib/afiliados.ts'], testable: true })).toMatch(/Plano do pedido:.*`src\/lib\/afiliados.ts`.*teste do pedido/s);
    expect(formatAuditEvent({ type: 'change_plan', viable: false, reason: 'não sei qual tela' })).toMatch(/não vou mexer:\*\* não sei qual tela/);
    expect(formatAuditEvent({ type: 'checks_before', change: true, checks: [{ id: 'test', command: 'npm test', passed: true, exitCode: 0 }] })).toMatch(/planejar o pedido/);
    expect(formatAuditFinished({ label: 'dono/app', change: 'adicione X', prUrl: 'https://github.com/dono/app/pull/3', prNumber: 3, changedFiles: ['a.ts'], verified: true, checksAfter: [], findingsCount: 0, proven: [{ id: 'PEDIDO' } as any] }))
      .toMatch(/Pedido feito em dono\/app\. Abri o Pull Request #3/);
    expect(formatAuditFinished({ label: 'dono/app', change: 'adicione X', prUrl: null, prNumber: null, changedFiles: [], verified: true, checksAfter: [], findingsCount: 0, undecided: [{ id: 'PEDIDO', reason: 'tentei, mas desfiz: quebrou: build' } as any] }))
      .toMatch(/Não consegui entregar o pedido.*quebrou: build/s);
  });
});

// ---------------------------------------------------------------- executor: o pedido de verdade
describe('Executor: faz o pedido com teste, roda tudo e passa no revisor', () => {
  const project = () => createZip([
    { path: 'loja/package.json', content: JSON.stringify({ name: 'loja', scripts: { test: 'vitest run', build: 'vite build' } }) },
    { path: 'loja/package-lock.json', content: '{"lockfileVersion":3}' },
    { path: 'loja/src/parceiros.js', content: "export const PARCEIROS = ['buser', 'deonibus'];\n" },
    { path: 'loja/src/tela.js', content: "import { PARCEIROS } from './parceiros.js';\nexport const lista = () => PARCEIROS.join(', ');\n" },
    { path: 'loja/tests/base.test.js', content: 'ok' },
  ]);
  type Opts = { plan?: 'ok' | 'inviavel'; change?: 'certo' | 'quebra'; review?: 'aprovar' | 'rejeitar' };
  function deps(options: Opts = {}) {
    const events: any[] = []; const prompts: any[] = []; const reviews: any[] = [];
    const runner = async (command: string, args: string[], cwd: string, timeout: number, extraEnv: Record<string, string>, isolated: boolean) => {
      if (command === 'git') return run(command, args, cwd, timeout, extraEnv, false);
      const read = (p: string) => { try { return readFileSync(path.join(cwd, p), 'utf8'); } catch { return ''; } };
      const result = (ok: boolean, out = '') => ({ exitCode: ok ? 0 : 1, stdout: Buffer.from(out), stderr: Buffer.from(''), startedAt: '', completedAt: '', durationMs: 1 });
      const temWemobi = read('src/parceiros.js').includes('wemobi');
      const testeFalha = () => Boolean(read('tests/froc-prova-pedido.test.js')) && !temWemobi;
      if (command === 'npx' && args[1] === 'vitest') {
        if (args[3].endsWith('froc-prova-pedido.test.js')) return result(!testeFalha(), testeFalha() ? '× PEDIDO: wemobi entre os parceiros\nexpected [ buser, deonibus ] to include wemobi' : '✓ PEDIDO: wemobi entre os parceiros');
        return result(true);
      }
      if (args[1] === 'test') return result(!testeFalha(), `✓ base${read('tests/froc-prova-pedido.test.js') ? (testeFalha() ? '\nFAIL tests/froc-prova-pedido.test.js > PEDIDO' : '\n✓ tests/froc-prova-pedido.test.js > PEDIDO') : ''}`);
      if (args[1] === 'build') return result(!read('src/parceiros.js').includes('ERRO'));
      return result(true);
    };
    const call = (name: string, args: any) => ({ candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ functionCall: { name, args } }] } }] });
    const answer = (obj: any) => ({ candidates: [{ finishReason: 'STOP' }], text: JSON.stringify(obj) });
    const generateContent = async (request: any) => {
      prompts.push(request);
      const sys = String(request.config.systemInstruction);
      if (sys.includes('revisor independente')) {
        const input = JSON.parse(request.contents[0].text);
        reviews.push(input);
        return answer({ files: input.changes.map((c: any) => ({ path: c.path, verdict: options.review ?? 'aprovar', reason: options.review === 'rejeitar' ? 'vai além do pedido' : 'faz exatamente o pedido' })) });
      }
      const step = request.contents.filter((c: any) => c.role === 'model').length;
      const task = JSON.parse(request.contents[0].parts[0].text);
      if (sys.includes('recebe um PEDIDO do dono')) {
        if (step === 0) return call('search', { pattern: 'buser' });
        if (options.plan === 'inviavel') return call('concluir_plano', { viavel: false, motivo: 'não sei qual número da Awin usar', plano: '', arquivos: [], testavel: false });
        return call('concluir_plano', { viavel: true, plano: 'Incluir "wemobi" na lista PARCEIROS.', arquivos: ['src/parceiros.js', 'package.json', '../fora.js'], testavel: true });
      }
      if (sys.includes('verifica o PEDIDO do dono')) {
        if (step === 0) return call('write_test', { path: task.caminhoDoTeste, content: "test('PEDIDO: wemobi entre os parceiros', () => expect(PARCEIROS).toContain('wemobi'));" });
        if (step === 1) return call('run_test', { path: task.caminhoDoTeste });
        return call('concluir_prova', { reproduzido: true, motivo: 'falha: wemobi ainda não está na lista' });
      }
      if (sys.includes('fazendo o PEDIDO do dono')) {
        if (step === 0) return call('read_file', { path: 'src/parceiros.js' });
        if (step === 1) return call('write_file', { path: 'src/parceiros.js', content: options.change === 'quebra' ? "export const PARCEIROS = ['buser', 'deonibus', 'wemobi']; // ERRO\n" : "export const PARCEIROS = ['buser', 'deonibus', 'wemobi'];\n" });
        if (step === 2) return call('write_file', { path: 'package.json', content: '{}' });
        return call('concluir_correcao', { corrigido: true, resumo: 'wemobi incluída na lista de parceiros' });
      }
      throw new Error(`pedido inesperado ao Gemini: ${sys.slice(0, 80)}`);
    };
    const browserCheck = async () => ({ applicable: true, pages: [{ path: '/', errors: [] }] });
    return { events, prompts, reviews, deps: { runner, generateContent, browserCheck, emit: (e: any) => events.push(e), ownership: async () => undefined,
      fileOwnership: async () => undefined, cleanup: async () => 0, wait: async () => undefined, model: 'gemini-test' } };
  }
  const request = () => ({ auditId: 'pedido1234', nonce: 'n'.repeat(24), change: { instruction: 'adicione a wemobi como parceira de ônibus' },
    source: { type: 'zip', zipBase64: project().toString('base64'), fileName: 'loja.zip' } });

  it('valida o pedido: texto curto demais ou gigante é recusado', () => {
    expect(validateAuditRequest(request()).change).toEqual({ instruction: 'adicione a wemobi como parceira de ônibus' });
    expect(() => validateAuditRequest({ ...request(), change: { instruction: 'oi' } })).toThrow('invalid_change');
    expect(() => validateAuditRequest({ ...request(), change: { instruction: 'x'.repeat(2001) } })).toThrow('invalid_change');
    expect(validateAuditRequest({ ...request(), change: undefined }).change).toBeNull();
  });

  it('planeja, escreve o teste do pedido (falha antes), faz a mudança, roda tudo, revisor aprova e entrega para o PR', async () => {
    const { events, reviews, deps: d } = deps();
    const result = await runExternalAudit(request(), d);
    expect(events.map(e => e.type)).toEqual(['source', 'checks_before', 'browser_before', 'change_plan', 'change_test', 'round', 'review']);
    expect(events.find(e => e.type === 'change_plan').files).toEqual(['src/parceiros.js']); // package.json e caminho de fora ficam de fora
    expect(events.find(e => e.type === 'change_test')).toMatchObject({ ok: true, path: 'tests/froc-prova-pedido.test.js' });
    expect(result.proven.map((f: any) => f.id)).toEqual(['PEDIDO']);
    expect(result.files.map((f: any) => f.path).sort()).toEqual(['src/parceiros.js', 'tests/froc-prova-pedido.test.js']);
    expect(result.files.find((f: any) => f.path === 'src/parceiros.js')?.content).toContain("'wemobi'");
    expect(result.verified).toBe(true);
    expect(result.commitMessage).toBe('feat: pedido do dono pelo Froc IA - adicione a wemobi como parceira de ônibus');
    expect(result.report).toMatch(/^## Pedido do dono\nadicione a wemobi/);
    // O revisor sabe que foi pedido do dono (senão rejeitaria "funcionalidade nova").
    expect(reviews[0].pedidoDoDono).toBe('adicione a wemobi como parceira de ônibus');
  });

  it('regras do pedido: fazer exatamente o pedido (e não as regras de "não crie funcionalidade" da auditoria)', async () => {
    const { prompts, deps: d } = deps();
    await runExternalAudit(request(), d);
    const planTask = JSON.parse(prompts.find(p => String(p.config.systemInstruction).includes('recebe um PEDIDO')).contents[0].parts[0].text);
    expect(planTask.regras.dono.join(' ')).toMatch(/faca exatamente o que ele pediu/);
    expect(planTask.regras.dono.join(' ')).not.toMatch(/Nao crie funcionalidades novas/);
  });

  it('mudança que quebra o build é tentada de novo com o erro e, se continuar quebrando, é desfeita', async () => {
    const { events, deps: d } = deps({ change: 'quebra' });
    const result = await runExternalAudit(request(), d);
    expect(result.files).toEqual([]);
    expect(result.proven).toEqual([]);
    expect(result.undecided[0]).toMatchObject({ id: 'PEDIDO' });
    expect(result.undecided[0].reason).toMatch(/tentei, mas desfiz: quebrou: build/);
    expect(events.filter(e => e.type === 'round').length).toBe(2);
  });

  it('revisor rejeita: o pedido inteiro é desfeito (nada pela metade)', async () => {
    const { deps: d } = deps({ review: 'rejeitar' });
    const result = await runExternalAudit(request(), d);
    expect(result.files).toEqual([]);
    expect(result.undecided[0].reason).toMatch(/revisor/);
  });

  it('pedido que não dá para fazer com segurança: explica e não mexe', async () => {
    const { events, deps: d } = deps({ plan: 'inviavel' });
    const result = await runExternalAudit(request(), d);
    expect(events.find(e => e.type === 'change_plan')).toMatchObject({ viable: false, reason: 'não sei qual número da Awin usar' });
    expect(result.files).toEqual([]);
    expect(result.undecided[0].reason).toMatch(/não fiz o pedido: não sei qual número da Awin usar/);
  });
});

// ---------------------------------------------------------------- conferir o site no ar
describe('Conferir o site no ar', () => {
  const site = 'https://froc-sobrenatural-ca-a-fantasma.vercel.app';
  const page = (body: string, extra = '') => `<html><head><title>Caça Fantasma App: Detector Paranormal</title><meta name="description" content="${'Estação de investigação paranormal no celular com psicofonia, medidor EMF e câmera.'}">` +
    `<link rel="canonical" href="${site}/"><meta name="google-site-verification" content="abc"><meta property="og:image" content="${site}/og.png">${extra}</head><body>${body}</body></html>`;
  const texto = Array.from({ length: 80 }, (_, i) => `palavra${i}`).join(' ');
  function fetcher(overrides: Record<string, { status: number; body: string }> = {}) {
    const routes: Record<string, { status: number; body: string }> = {
      [`${site}/`]: { status: 200, body: page(texto) },
      [`${site}/robots.txt`]: { status: 200, body: `User-agent: *\nAllow: /\nSitemap: ${site}/sitemap.xml\n` },
      [`${site}/sitemap.xml`]: { status: 200, body: `<sitemapindex><sitemap><loc>${site}/s1.xml</loc></sitemap></sitemapindex>` },
      [`${site}/s1.xml`]: { status: 200, body: `<urlset><url><loc>${site}/sobre</loc><lastmod>2026-12-19</lastmod></url><url><loc>${site}/excluir-conta</loc></url></urlset>` },
      [`${site}/sobre`]: { status: 200, body: 'ok' },
      [`${site}/excluir-conta`]: { status: 404, body: 'não encontrado' },
      [`${site}/.well-known/assetlinks.json`]: { status: 200, body: JSON.stringify([{ target: { package_name: 'com.froc.sobrenatural', sha256_cert_fingerprints: ['AA', 'BB'] } }]) },
      ...overrides,
    };
    const seen: string[] = [];
    const f = (async (url: string) => {
      seen.push(String(url));
      const r = routes[String(url)];
      if (!r) return new Response('não', { status: 404 });
      return new Response(r.body, { status: r.status });
    }) as unknown as typeof fetch;
    return { f, seen };
  }

  it('confere página, Google, robots, sitemap (e páginas dele) e o assetlinks do app', async () => {
    const { f } = fetcher();
    const result = await liveSiteCheck({ name: 'Froc Sobrenatural', siteUrl: site, androidPackage: 'com.froc.sobrenatural' }, f);
    const by = (label: string) => result.items.find(i => i.label === label)!;
    expect(by('Página inicial').ok).toBe(true);
    expect(by('Título (Google)').detail).toMatch(/Caça Fantasma App/);
    expect(by('Liberado para o Google').ok).toBe(true);
    expect(by('Sitemap')).toMatchObject({ ok: true, detail: '2 página(s), atualizado por último em 19/12/2026' });
    expect(by('Páginas do sitemap')).toMatchObject({ ok: false });
    expect(by('Páginas do sitemap').detail).toMatch(/\/excluir-conta \(HTTP 404\)/);
    expect(by('App Android (assetlinks)')).toMatchObject({ ok: true, detail: 'com.froc.sobrenatural com 2 chave(s)' });
    expect(result.problems).toBe(1);
    const text = formatLiveCheck('Froc Sobrenatural', result);
    expect(text).toMatch(/^❌ \*\*Froc Sobrenatural no ar \(https:\/\/froc-sobrenatural-ca-a-fantasma\.vercel\.app\): 1 problema/);
    expect(text).toMatch(/✅ \*\*App Android \(assetlinks\):\*\*/);
  });

  it('pega noindex, robots que bloqueia tudo e assetlinks sem o pacote', async () => {
    const { f } = fetcher({
      [`${site}/`]: { status: 200, body: page(texto, '<meta name="robots" content="noindex">') },
      [`${site}/robots.txt`]: { status: 200, body: 'User-agent: *\nDisallow: /\n' },
      [`${site}/.well-known/assetlinks.json`]: { status: 200, body: JSON.stringify([{ target: { package_name: 'com.outro', sha256_cert_fingerprints: ['AA'] } }]) },
    });
    const result = await liveSiteCheck({ name: 'X', siteUrl: site, androidPackage: 'com.froc.sobrenatural' }, f);
    const by = (label: string) => result.items.find(i => i.label === label)!;
    expect(by('Liberado para o Google').ok).toBe(false);
    expect(by('robots.txt')).toMatchObject({ ok: false, detail: 'bloqueia o site inteiro para os buscadores' });
    expect(by('App Android (assetlinks)').detail).toMatch(/não cita o pacote com\.froc\.sobrenatural/);
  });

  it('pela conversa: "confira o site do Froc Sobrenatural" usa o site cadastrado', async () => {
    const { service } = makeService();
    const { f, seen } = fetcher();
    const reply = await projectConversationReply(service, { uid: 'admin1', tenantId: 't1', conversationId: 'conv1', prompt: 'confira o site do Froc Sobrenatural' }, f);
    expect(reply).toMatch(/Froc Sobrenatural no ar/);
    expect(seen[0]).toBe(`${site}/`);
    expect(seen).toContain(`${site}/.well-known/assetlinks.json`);
    const semSite = await projectConversationReply(service, { uid: 'admin1', tenantId: 't1', conversationId: 'conv1', prompt: 'projeto Loja Nova: repo https://github.com/dono/loja-nova' }, f);
    expect(semSite).toMatch(/Loja Nova salvo/);
    expect(await projectConversationReply(service, { uid: 'admin1', tenantId: 't1', conversationId: 'conv1', prompt: 'confira o site da Loja Nova' }, f)).toMatch(/não tem site cadastrado/);
  });

  it('endereço inválido nem é buscado', async () => {
    const { f, seen } = fetcher();
    const result = await liveSiteCheck({ name: 'X', siteUrl: 'http://127.0.0.1', androidPackage: null }, f);
    expect(result.problems).toBe(1);
    expect(seen).toEqual([]);
  });
});

// ---------------------------------------------------------------- cérebro do engenheiro: o Gemini mais forte
describe('Executor com o Gemini mais forte como engenheiro', () => {
  const row = (name: string, extra: any = {}) => ({ name: `models/${name}`, supportedActions: ['generateContent'], outputTokenLimit: 65536, ...extra });

  it('escolhe o Gemini Pro estável de versão mais alta; sem Pro, fica com o modelo base', () => {
    expect(strongestProModel([row('gemini-3.8-flash'), row('gemini-3.5-pro'), row('gemini-3.8-pro'), row('gemini-3.9-pro-preview')], 'gemini-3.8-flash')).toBe('gemini-3.9-pro-preview');
    expect(strongestProModel([row('gemini-3.8-pro-preview'), row('gemini-3.8-pro')], 'base')).toBe('gemini-3.8-pro');
    expect(strongestProModel([row('gemini-3.8-pro', { supportedActions: ['embedContent'] }), row('gemini-3.8-pro-image'), row('gemini-3.8-flash')], 'gemini-3.8-flash')).toBe('gemini-3.8-flash');
    expect(strongestProModel([row('gemini-3.8-pro', { outputTokenLimit: 8192 })], 'base')).toBe('base');
    expect(strongestProModel([], 'base')).toBe('base');
  });

  it('pensa em modo profundo (HIGH) nas tarefas de engenharia', () => {
    expect(deepThinkingConfig('gemini-3.8-pro', true)).toEqual({ thinkingLevel: 'HIGH' });
    expect(deepThinkingConfig('gemini-3.8-flash', false)).toEqual({ thinkingLevel: 'LOW' });
    expect(deepThinkingConfig('gemini-2.5-pro', true)).toEqual({ thinkingBudget: 16384 });
  });

  it('se o Pro falhar (cota/erro do provedor), refaz a mesma tarefa com o modelo base', async () => {
    const used: Array<{ model: string; thinking: any }> = [];
    const call = (name: string, args: any) => ({ candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ functionCall: { name, args } }] } }] });
    const generateContent = async (req: any) => {
      used.push({ model: req.model, thinking: req.config.thinkingConfig });
      if (req.model === 'gemini-3.8-pro') throw Object.assign(new Error('quota'), { status: 429 });
      return call('fim', { ok: true });
    };
    const out = await runEngineerAgent({ generateContent, agentModel: 'gemini-3.8-pro', wait: async () => undefined }, 'gemini-3.8-flash',
      { system: 's', task: 't', tools: {}, finish: { name: 'fim', description: 'f', parameters: { type: 'OBJECT', properties: {} } } });
    expect(out).toMatchObject({ finished: true, result: { ok: true } });
    expect(used.filter(u => u.model === 'gemini-3.8-pro').length).toBe(3);
    expect(used.filter(u => u.model === 'gemini-3.8-pro').every(u => u.thinking?.thinkingLevel === 'HIGH')).toBe(true);
    expect(used.at(-1)).toEqual({ model: 'gemini-3.8-flash', thinking: { thinkingLevel: 'LOW' } });
  });

  it('o executor escolhe o cérebro uma vez por auditoria e diz no relatório quem escreveu o código', async () => {
    const server = readFileSync(new URL('../worker/server.mjs', import.meta.url), 'utf8');
    expect(server).toMatch(/agentModel: async \(\) => \{/);
    expect(server).toMatch(/strongestProModel\(rows, base\)/);
    expect(server).not.toMatch(/anthropicGenerateContent/);
  });
});

// ---------------------------------------------------------------- repositório privado
describe('Repositório privado: baixado com a credencial do Froc IA e entregue ao executor como ZIP', () => {
  it('baixa o commit exato com o token (sem token, não tenta)', async () => {
    const seen: string[] = [];
    const sha = 'b'.repeat(40);
    const fetcher = (async (url: string, init: any) => {
      seen.push(`${init?.headers?.Authorization || 'sem-token'} ${url}`);
      if (String(url).endsWith('/repos/dono/privado')) return new Response('{}', { status: 200 });
      if (String(url).includes('/commits/HEAD')) return new Response(JSON.stringify({ sha }), { status: 200 });
      if (String(url).endsWith(`/zipball/${sha}`)) return new Response(new Uint8Array([80, 75, 3, 4]), { status: 200 });
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;
    const before = process.env.EXTERNAL_AUDIT_GITHUB_TOKEN;
    delete process.env.EXTERNAL_AUDIT_GITHUB_TOKEN; delete process.env.GITHUB_TOKEN; delete process.env.GITHUB_APP_TOKEN;
    expect(await downloadRepositoryZip('dono', 'privado', null, fetcher)).toBeNull();
    expect(seen).toEqual([]);
    process.env.EXTERNAL_AUDIT_GITHUB_TOKEN = 'tok-teste';
    try {
      const got = await downloadRepositoryZip('dono', 'privado', null, fetcher);
      expect(got?.sha).toBe(sha);
      expect([...got!.zip]).toEqual([80, 75, 3, 4]);
      expect(seen.every(l => l.startsWith('Bearer tok-teste '))).toBe(true);
      await expect(downloadRepositoryZip('dono', 'privado', null, fetcher, 2)).rejects.toThrow(/limite/);
    } finally {
      if (before === undefined) delete process.env.EXTERNAL_AUDIT_GITHUB_TOKEN; else process.env.EXTERNAL_AUDIT_GITHUB_TOKEN = before;
    }
  });

  it('o executor recebe o projeto como ZIP (sem credencial) e o PR usa o commit baixado', async () => {
    const secret = 's'.repeat(40);
    const sign = (raw: string) => `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
    const { service, rows, github } = makeService();
    await ask(service, 'no Froc Rota, troque o texto "Prefere ir de ônibus?" por "Prefere viajar de ônibus?"');
    await ask(service, 'pode começar');
    const [doc] = [...rows.get('external_audits')!.values()];
    let sent: any = null; let nonce = '';
    const fetcher = (async (_url: string, init: any) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      if (body) { sent = body; nonce = body.nonce; }
      const payload = body ? { status: 'running', jobId: 'job1', nonce, auditId: doc.id, events: [] }
        : { status: 'completed', nonce, auditId: doc.id, events: [], summary: 'ok', files: [{ path: 'src/a.tsx', content: 'x' }], checksAfter: [], verified: true, report: 'r', commitMessage: 'feat: pedido' };
      const raw = JSON.stringify(payload);
      return new Response(raw, { status: 200, headers: { 'x-frocia-worker-signature': sign(raw) } });
    }) as unknown as typeof fetch;
    const runner = new ExternalAuditRunner({ service, workerUrl: 'http://w', workerToken: 't', signingSecret: secret, fetch: fetcher, sleep: async () => undefined, log: () => undefined,
      ciWaitMs: 0, downloadRepository: async (owner, repo) => (owner === 'brasilportalvip-png' && repo === 'Froc-Rota-Turismo' ? { zip: Buffer.from('ZIPDATA'), sha: 'c'.repeat(40) } : null) });
    await runner.drain(Date.now() + 60 * 60_000);
    expect(sent.source).toEqual({ type: 'zip', zipBase64: Buffer.from('ZIPDATA').toString('base64'), fileName: 'Froc-Rota-Turismo.zip' });
    expect(JSON.stringify(sent)).not.toMatch(/tok|Bearer/);
    expect(sent.change.instruction).toMatch(/Prefere viajar de ônibus/);
    const saved = [...rows.get('external_audits')!.values()][0];
    expect(saved.result.baseSha).toBe('c'.repeat(40));
    expect(github.calls.some(c => c.method === 'POST' && c.path.endsWith('/pulls'))).toBe(true);
  });
});

// ---------------------------------------------------------------- pedido simples: rápido e curto
describe('Pedido simples de texto: rápido, sem IA, e só 2 mensagens na conversa', () => {
  const pedido = 'no Froc Rota Turismo, troque o texto "Prefere ir de ônibus?" por "Prefere viajar de ônibus?"';

  it('reconhece a troca de texto (servidor e executor com a mesma regra)', () => {
    const quick = [
      [pedido, { from: 'Prefere ir de ônibus?', to: 'Prefere viajar de ônibus?' }],
      ['troque "R$ 49" por "R$ 59".', { from: 'R$ 49', to: 'R$ 59' }],
      ['No Portal Vip, mude o telefone “(11) 9999-0000” para “(11) 98888-1111”', { from: '(11) 9999-0000', to: '(11) 98888-1111' }],
      ['substitua "Contato" por "Fale conosco"', { from: 'Contato', to: 'Fale conosco' }],
    ] as const;
    for (const [text, expected] of quick) {
      expect(parseTextSwap(text)).toEqual(expected);
      expect(workerParseTextSwap(text)).toEqual(expected);
    }
    for (const text of [
      'troque "A" por "B" e adicione um botão de WhatsApp', // mais de uma coisa: caminho completo
      'adicione a wemobi como parceira de ônibus',
      'troque o texto do botão por algo mais chamativo', // sem os textos exatos
      'troque "A" por "A"',
    ]) {
      expect(parseTextSwap(text)).toBeNull();
      expect(workerParseTextSwap(text)).toBeNull();
    }
  });

  it('confirmação curta, e "pode começar" responde numa linha', async () => {
    const { service } = makeService();
    const reply = await ask(service, pedido);
    expect(reply).toBe('**Froc Rota Turismo:** trocar **"Prefere ir de ônibus?"** por **"Prefere viajar de ônibus?"**\n\nLeva poucos minutos. Responda **"pode começar"** (ou "sim", "pode", "manda") — ou **"cancela o pedido"**.');
    expect(await ask(service, 'pode começar')).toBe('⏳ Fazendo em **Froc Rota Turismo**. Te aviso aqui quando o Pull Request estiver pronto para o Merge.');
  });

  const site = (extra: Array<{ path: string; content: string }> = []) => createZip([
    { path: 'rota/package.json', content: JSON.stringify({ name: 'rota', scripts: { test: 'vitest run', build: 'vite build' } }) },
    { path: 'rota/package-lock.json', content: '{"lockfileVersion":3,"x":"Prefere ir de ônibus?"}' },
    { path: 'rota/src/components/Viagem.tsx', content: '<h3>🚌 Prefere ir de ônibus?</h3>\n<p>Outro texto</p>\n' },
    { path: 'rota/tests/viagem.test.tsx', content: "expect(screen.getByText('🚌 Prefere ir de ônibus?')).toBeTruthy();\n" },
    { path: 'rota/src/outro.ts', content: 'export const x = 1;\n' },
    ...extra,
  ]);
  function quickDeps(fail: { test?: 'sempre' | 'depois'; build?: 'depois' } = {}) {
    const events: any[] = []; const calls: string[] = []; let gemini = 0;
    const runner = async (command: string, args: string[], cwd: string) => {
      const read = (p: string) => { try { return readFileSync(path.join(cwd, p), 'utf8'); } catch { return ''; } };
      const result = (ok: boolean) => ({ exitCode: ok ? 0 : 1, stdout: Buffer.from(ok ? 'ok' : 'FAIL'), stderr: Buffer.from(''), startedAt: '', completedAt: '', durationMs: 1 });
      const swapped = read('src/components/Viagem.tsx').includes('viajar');
      calls.push(`${command} ${args.join(' ')}`);
      if (args[1] === 'test') return result(!(fail.test === 'sempre' || (fail.test === 'depois' && swapped)));
      if (args[1] === 'build') return result(!(fail.build === 'depois' && swapped));
      return result(true);
    };
    return { events, calls, gemini: () => gemini, deps: { runner, emit: (e: any) => events.push(e), ownership: async () => undefined, fileOwnership: async () => undefined,
      cleanup: async () => 0, wait: async () => undefined, model: 'gemini-test', browserCheck: async () => { throw new Error('não deveria abrir o navegador'); },
      generateContent: async () => { gemini++; throw new Error('não deveria chamar a IA'); } } };
  }
  const quickRequest = (zip = site(), instruction = pedido) => ({ auditId: 'rapido1234', nonce: 'n'.repeat(24), change: { instruction },
    source: { type: 'zip', zipBase64: zip.toString('base64'), fileName: 'Froc-Rota-Turismo.zip' } });

  it('troca exata (mantém o 🚌), também no teste que confere o texto, nunca no lockfile; sem IA, sem navegador, roda tudo UMA vez', async () => {
    const q = quickDeps();
    const result: any = await runExternalAudit(quickRequest(), q.deps);
    expect(result.quick).toBe(true);
    expect(result.changedFiles.sort()).toEqual(['src/components/Viagem.tsx', 'tests/viagem.test.tsx']);
    expect(result.files.find((f: any) => f.path === 'src/components/Viagem.tsx').content).toBe('<h3>🚌 Prefere viajar de ônibus?</h3>\n<p>Outro texto</p>\n');
    expect(result.verified).toBe(true);
    expect(q.gemini()).toBe(0);
    expect(q.calls.filter(c => /^npm ci/.test(c))).toHaveLength(1);
    expect(q.calls.filter(c => /\btest\b/.test(c))).toHaveLength(1);
    expect(q.calls.filter(c => /build/.test(c))).toHaveLength(1);
    expect(q.events.map(e => e.type)).toEqual(['source', 'quick_swap']);
    expect(result.report).toMatch(/"Prefere ir de ônibus\?" → "Prefere viajar de ônibus\?"/);
  });

  it('teste que já falhava antes da troca não bloqueia (e fica anotado)', async () => {
    const q = quickDeps({ test: 'sempre' });
    const result: any = await runExternalAudit(quickRequest(), q.deps);
    expect(result.changedFiles).toHaveLength(2);
    expect(result.notes.join(' ')).toMatch(/Já falhava antes da troca/);
  });

  it('se a troca quebrar o build, não entrega nada', async () => {
    const q = quickDeps({ build: 'depois' });
    const result: any = await runExternalAudit(quickRequest(), q.deps);
    expect(result.changedFiles).toEqual([]);
    expect(result.undecided[0].reason).toMatch(/a troca fez falhar: build/);
  });

  it('texto que não existe no projeto: vai pelo caminho completo (não inventa)', async () => {
    const q = quickDeps();
    const result: any = await runExternalAudit(quickRequest(site(), 'troque "Texto que não existe" por "Outro"'), q.deps).catch(() => ({}));
    expect(result.quick).toBeUndefined();
    expect(q.gemini()).toBeGreaterThan(0); // tentou o caminho do engenheiro, sem trocar nada às cegas
  });

  it('fim do pedido: UMA mensagem com PR e CI; sem relatório por etapa', async () => {
    const secret = 's'.repeat(40);
    const sign = (raw: string) => `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
    const { service, rows } = makeService();
    await ask(service, pedido);
    await ask(service, 'pode começar');
    const [doc] = [...rows.get('external_audits')!.values()];
    const before = [...(rows.get('messages')?.values() ?? [])].length;
    let nonce = ''; let polls = 0;
    const events = [{ type: 'source', sourceLabel: 'x.zip', fileCount: 3, checks: ['npm test'] }, { type: 'quick_swap', accepted: true, files: ['a.tsx'], occurrences: 1 }];
    const fetcher = (async (_url: string, init: any) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      if (body) nonce = body.nonce;
      const payload = body || ++polls < 2 ? { status: 'running', jobId: 'job1', nonce, auditId: doc.id, events }
        : { status: 'completed', nonce, auditId: doc.id, events, summary: 'ok', files: [{ path: 'src/components/Viagem.tsx', content: 'x' }], checksAfter: [], verified: true, report: 'r', commitMessage: 'feat' };
      const raw = JSON.stringify(payload);
      return new Response(raw, { status: 200, headers: { 'x-frocia-worker-signature': sign(raw) } });
    }) as unknown as typeof fetch;
    const runner = new ExternalAuditRunner({ service, workerUrl: 'http://w', workerToken: 't', signingSecret: secret, fetch: fetcher, sleep: async () => undefined, log: () => undefined, ciWaitMs: 0 });
    await runner.drain(Date.now() + 60 * 60_000);
    const fresh = [...(rows.get('messages')?.values() ?? [])].slice(before).filter((m: any) => m.role === 'assistant').map((m: any) => m.content);
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toMatch(/^✅ \*\*Pronto: PR #\d+\*\* — https:\/\/github\.com\//);
    expect(fresh[0]).toMatch(/`src\/components\/Viagem\.tsx`/);
    expect(fresh[0]).toMatch(/Pode dar \*\*Merge\*\* e me dizer \*\*"merge ok"\*\*/);
  });

  it('CI falhou: avisa para não dar Merge', () => {
    expect(formatChangeReady({ label: 'x', prNumber: 5, prUrl: 'u', changedFiles: ['a'], ci: { failed: ['build'], timedOut: false, hasCi: true, previewUrl: null } }))
      .toMatch(/CI falhou\*\* \(build\)\. \*\*Não dê Merge\.\*\*/);
  });
});

// ---------------------------------------------------------------- 21/12/2026: o dono pede do jeito dele
describe('Cérebro do Froc IA: entende qualquer jeito de pedir', () => {
  const projects: ProjectRef[] = DEFAULT_PROJECTS.map(p => ({ ...p, id: p.name }));
  const noBrain = async () => null;

  it('dicionário grande: verbos conjugados, erros de digitação, gírias e só a descrição do problema', () => {
    expect(lexiconSize()).toBeGreaterThan(2500);
    for (const t of ['dá um jeito no login do Musa', 'concerta o cadastro do Musa', 'arruma pra mim a página de planos do Froc Rota', 'resolve aí o erro do Cigano',
      'corrije o botão do Froc X', 'quero que o botão de whatsapp fique verde no Froc Rota', 'tira esse erro do Froc IA', 'faz funcionar o pagamento do Froc Rota'])
      expect(hasChangeSignal(t) || hasProblemSignal(t)).toBe(true);
    for (const t of ['o pagamento do Froc Rota não funciona', 'tá dando erro fatal no Froc IA', 'tela branca no Musa Privé', 'o login do Musa não entra'])
      expect(hasProblemSignal(t)).toBe(true);
    for (const t of ['oi tudo bem', 'me fala sobre o tempo hoje', 'escreva um poema sobre o mar']) expect(hasChangeSignal(t) || hasProblemSignal(t)).toBe(false);
  });

  it('pedido em qualquer posição da frase, sem verbo, ou só o problema', () => {
    expect(isChangeRequest('o login do Musa Privé, conserta aí')).toBe(true);
    expect(isChangeRequest('o pagamento do Froc Rota não funciona')).toBe(true);
    expect(isChangeRequest('tá dando erro fatal no Froc IA')).toBe(true);
    expect(isChangeRequest('por que o login do Musa não funciona?')).toBe(true); // pergunta com problema = consertar
    expect(changeInstruction('o pagamento do Froc Rota não funciona')).toMatch(/^Corrigir este problema relatado pelo dono/);
    expect(changeInstruction('conserta o login do Musa')).toBe('conserta o login do Musa');
  });

  it('qualquer "sim" e qualquer "não" (com pedido esperando); pergunta não é sim', () => {
    for (const t of ['sim', 'pode', 'pode sim', 'vai', 'manda', 'bora', 'ok', 'beleza', 'faz', 'isso mesmo', 'pode ir', '👍', 'sim pode fazer', 'manda ver']) expect(isAffirmative(t)).toBe(true);
    for (const t of ['não', 'nao', 'cancela', 'esquece', 'deixa pra lá', 'para tudo', '❌']) expect(isNegative(t)).toBe(true);
    expect(isAffirmative('pode me explicar o que vai fazer?')).toBe(false);
    expect(isNegative('não esquece de testar o login')).toBe(false);
    expect(wantsStartNow('conserta o login do Musa, faz agora sem perguntar')).toBe(true);
    expect(wantsStartNow('conserta o login do Musa')).toBe(false);
  });

  it('projeto citado de um jeito aproximado ("musa", "cigano", "sobrenatural")', () => {
    expect(fuzzyProjectMention('o login das musas não entra', projects)).toBeNull();
    expect(fuzzyProjectMention('o cadastro da musa não salva', projects)?.name).toBe('Musa Privé');
    expect(fuzzyProjectMention('o oráculo do cigano parou', projects)?.name).toBe('Cigano');
  });

  it('conversa: descreve o problema → mostra o pedido; "pode" começa; "sim" também', async () => {
    setProjectBrain(noBrain);
    const { service, rows, dispatches } = makeService();
    const reply = await ask(service, 'o login do Musa Privé não funciona, a pessoa confirma o e-mail e não consegue entrar');
    expect(reply).toMatch(/^\*\*Musa Privé:\*\* \n> Corrigir este problema relatado pelo dono/);
    expect(reply).toMatch(/Responda \*\*"pode começar"\*\* \(ou "sim", "pode", "manda"\)/);
    expect(reply).not.toMatch(/20 a 90/);
    expect(await ask(service, 'pode')).toMatch(/Fazendo em \*\*Musa Privé\*\*/);
    expect(dispatches()).toBe(1);
    const [doc] = [...rows.get('external_audits')!.values()];
    expect(doc.source).toMatchObject({ owner: 'brasilportalvip-png', repo: 'MUSA-PRIVE' });
    // outro pedido, confirmado com "sim"
    await ask(service, 'no Froc Rota, deixa o botão do WhatsApp verde');
    expect(await ask(service, 'sim')).toMatch(/Fazendo em \*\*Froc Rota Turismo\*\*/);
  });

  it('"faz agora", "sem perguntar": começa direto, sem esperar o sim', async () => {
    setProjectBrain(noBrain);
    const { service, dispatches } = makeService();
    expect(await ask(service, 'conserta o pagamento do Froc Rota agora mesmo, sem perguntar')).toMatch(/Fazendo em \*\*Froc Rota Turismo\*\*/);
    expect(dispatches()).toBe(1);
  });

  it('"não"/"esquece" cancela o pedido esperando', async () => {
    setProjectBrain(noBrain);
    const { service, rows } = makeService();
    await ask(service, 'no Froc Rota, deixa o botão do WhatsApp verde');
    expect(await ask(service, 'esquece')).toMatch(/Cancelei o pedido/);
    expect(rows.get('external_audits')?.size || 0).toBe(0);
  });

  it('frase que o dicionário não pega: o cérebro (Gemini) entende, escolhe o projeto da lista e escreve o pedido', async () => {
    const seen: string[] = [];
    setProjectBrain(async ({ prompt }): Promise<BrainDecision> => {
      seen.push(prompt);
      return { intent: 'change', project: 'Musa Privé', instruction: 'Corrigir o layout da vitrine no celular: os cartões estão saindo da tela', startNow: false };
    });
    const { service } = makeService();
    const reply = await ask(service, 'aquele site das musas tá esquisito no celular, vê isso pra mim');
    expect(seen).toHaveLength(1);
    expect(reply).toMatch(/^\*\*Musa Privé:\*\* \n> Corrigir o layout da vitrine no celular/);
    expect(reply).toMatch(/palavras do dono: "aquele site das musas/);
    setProjectBrain(noBrain);
  });

  it('cérebro: acrescentar ao pedido esperando ("e também…"), confirmar com outras palavras, e conversa comum não vira pedido', async () => {
    const { service, rows } = makeService();
    setProjectBrain(noBrain);
    await ask(service, 'no Froc Rota, deixa o botão do WhatsApp verde');
    setProjectBrain(async () => ({ intent: 'amend', project: 'Froc Rota Turismo', instruction: 'Deixar o botão do WhatsApp verde e aumentar o tamanho dele', startNow: false }));
    expect(await ask(service, 'e aproveita e aumenta ele um pouco também')).toMatch(/Deixar o botão do WhatsApp verde e aumentar/);
    setProjectBrain(async () => ({ intent: 'confirm', project: 'Froc Rota Turismo', instruction: '', startNow: false }));
    expect(await ask(service, 'tá ótimo assim, segue com isso')).toMatch(/Fazendo em \*\*Froc Rota Turismo\*\*/);
    const [doc] = [...rows.get('external_audits')!.values()];
    expect(doc.change.instruction).toMatch(/aumentar o tamanho/);
    setProjectBrain(async () => ({ intent: 'none', project: null, instruction: '', startNow: false }));
    expect(await ask(service, 'o Froc Rota é um site de turismo, né?')).toBeNull();
    setProjectBrain(noBrain);
  });

  it('cérebro sem projeto certo: pergunta em qual projeto (nunca inventa)', async () => {
    setProjectBrain(async () => ({ intent: 'change', project: null, instruction: 'Corrigir o erro do botão de pagamento', startNow: false }));
    const { service } = makeService();
    expect(await ask(service, 'o botão de pagar do site tá com erro')).toMatch(/não sei em qual projeto/);
    setProjectBrain(noBrain);
  });

  it('resposta da IA é validada: só projeto da lista, intenção conhecida, pedido com texto', () => {
    expect(parseBrainDecision('{"intent":"change","project":"musa prive","instruction":"Corrigir o login","startNow":true}', projects))
      .toEqual({ intent: 'change', project: 'Musa Privé', instruction: 'Corrigir o login', startNow: true });
    expect(parseBrainDecision('{"intent":"change","project":"Projeto Inventado","instruction":"Corrigir o login","startNow":false}', projects)?.project).toBeNull();
    expect(parseBrainDecision('{"intent":"apagar_tudo","project":"","instruction":"x","startNow":false}', projects)).toBeNull();
    expect(parseBrainDecision('{"intent":"change","project":"Musa Privé","instruction":"","startNow":false}', projects)).toBeNull();
    expect(parseBrainDecision('isso não é json', projects)).toBeNull();
  });

  it('o link do PR vai na hora quando o CI demora (não espera 20 minutos calado)', async () => {
    setProjectBrain(noBrain);
    const secret = 's'.repeat(40);
    const sign = (raw: string) => `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
    const { service, rows } = makeService();
    await ask(service, pedido2);
    await ask(service, 'pode começar');
    const [doc] = [...rows.get('external_audits')!.values()];
    const before = [...(rows.get('messages')?.values() ?? [])].length;
    let nonce = ''; let polls = 0;
    const events = [{ type: 'source', sourceLabel: 'x.zip', fileCount: 3, checks: ['npm test'] }];
    const fetcher = (async (_url: string, init: any) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      if (body) nonce = body.nonce;
      const payload = body || ++polls < 2 ? { status: 'running', jobId: 'job1', nonce, auditId: doc.id, events }
        : { status: 'completed', nonce, auditId: doc.id, events, summary: 'ok', files: [{ path: 'src/a.tsx', content: 'x' }], checksAfter: [], verified: true, report: 'r', commitMessage: 'feat' };
      const raw = JSON.stringify(payload);
      return new Response(raw, { status: 200, headers: { 'x-frocia-worker-signature': sign(raw) } });
    }) as unknown as typeof fetch;
    const runner = new ExternalAuditRunner({ service, workerUrl: 'http://w', workerToken: 't', signingSecret: secret, fetch: fetcher, sleep: async () => undefined, log: () => undefined, ciWaitMs: 10 * 60_000, earlyPrNoticeMs: 0 });
    await runner.drain(Date.now() + 60 * 60_000);
    const fresh = [...(rows.get('messages')?.values() ?? [])].slice(before).filter((m: any) => m.role === 'assistant').map((m: any) => m.content);
    expect(fresh[0]).toMatch(/^🔗 \*\*PR #\d+ já está aberto:\*\* https:\/\/github\.com\//);
    expect(fresh[fresh.length - 1]).toMatch(/Pronto: PR #\d+/);
    expect(fresh).toHaveLength(2);
  });
});
const pedido2 = 'no Froc Rota Turismo, deixa o botão do WhatsApp verde';

describe('Tela do administrador: pedido num projeto conhecido vai direto ao servidor', () => {
  it('não abre o criador de projetos nem o editor', () => {
    expect(isAuditConversationMessage('cria uma página de contato no site do Froc Rota')).toBe(true);
    expect(isAuditConversationMessage('o login do Musa Privé não funciona')).toBe(true);
    expect(isAuditConversationMessage('crie um site de pizzaria')).toBe(false);
    expect(isAuditConversationMessage('crie uma imagem do Froc Sobrenatural para o Facebook')).toBe(false);
    expect(isAuditConversationMessage('sim')).toBe(false); // "sim" dos comandos do site continua com eles
  });
});
