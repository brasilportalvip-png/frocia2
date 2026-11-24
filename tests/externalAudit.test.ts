import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AUDIT_LIMITS,
  createZip,
  pathsFromDiagnostics,
  planChecks,
  readZipEntries,
  runExternalAudit,
  mergeSpecialistFindings,
  validateAuditRequest,
  validateFindings,
  requestFindings,
  auditErrorMessage,
  reviewChange,
  testRuns,
  inferTestCommand,
  runAllChecks,
  addTestScript,
  callersOf,
} from '../worker/external-audit.mjs';
import { addTestsToScript, failingFindingIds, testConvention } from '../worker/external-audit-quality.mjs';
import { compactHistory, provesDefect, runAgent, singleTestCommand } from '../worker/external-audit-agent.mjs';
import { run } from '../worker/sandbox-process.mjs';
import { newBrowserErrors, normalizeBrowserError } from '../worker/external-audit-browser.mjs';
import {
  decodeZipUpload,
  ExternalAuditService,
  parseGithubRepoUrl,
  type DbLike,
  type ExternalAuditDoc,
} from '../server/externalAudit/externalAuditService.js';
import { externalAuditReply } from '../server/externalAudit/externalAuditChatService.js';
import { ExternalAuditRunner, verifyWorkerSignature } from '../server/externalAudit/externalAuditRunner.js';
import { branchPullRequestState, openAuditPullRequest, type GithubApi } from '../server/externalAudit/githubPullRequest.js';
import { formatAuditEvent } from '../server/externalAudit/externalAuditMessages.js';
import { auditRequestUrls, isAuditConversationMessage, isAuditFollowUp, isMergeOkCommand, isOpenPullRequestCommand } from '../shared/externalAuditIntent.js';

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

// ---------------------------------------------------------------------------
// Banco e Storage em memória (mesma forma usada pelo Firestore Admin)
// ---------------------------------------------------------------------------
function memoryDb() {
  const rows = new Map<string, Map<string, any>>();
  let reads = 0;
  const table = (name: string) => { if (!rows.has(name)) rows.set(name, new Map()); return rows.get(name)!; };
  const clone = (v: any) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const ref = (name: string, id: string) => ({
    async get() { reads++; const d = table(name).get(id); return { exists: d !== undefined, id, data: () => clone(d) }; },
    async set(data: any) { table(name).set(id, clone(data)); },
    async update(data: any) {
      if (!table(name).has(id)) throw new Error('not_found');
      table(name).set(id, { ...table(name).get(id), ...clone(data) });
    },
    async delete() { table(name).delete(id); },
  });
  const query = (name: string, filters: Array<[string, string, any]>, max = Infinity): any => ({
    where: (field: string, op: string, value: any) => query(name, [...filters, [field, op, value]], max),
    limit: (n: number) => query(name, filters, n),
    async get() {
      reads++;
      const docs = [...table(name).entries()].filter(([, d]) => filters.every(([f, op, v]) => (op === 'in' ? v.includes(d[f]) : d[f] === v)))
        .slice(0, max).map(([id, d]) => ({ exists: true, id, data: () => clone(d) }));
      return { docs };
    },
  });
  const db: DbLike = {
    collection: (name: string) => ({ ...query(name, []), doc: (id: string) => ref(name, id) }),
    async runTransaction(fn) {
      const writes: Array<() => Promise<unknown>> = [];
      const result = await fn({ get: r => r.get(), update: (r, data) => { writes.push(() => r.update(data)); } });
      for (const w of writes) await w();
      return result;
    },
  };
  return { db, rows, reads: () => reads };
}

/** GitHub falso: guarda as chamadas e responde como a API REST. */
function fakeGithub(options: { existingPr?: boolean; refExists?: boolean; pulls?: any[]; checks?: any[] } = {}) {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  let blob = 0;
  const api: GithubApi = async (method, p, body) => {
    calls.push({ method, path: p, body });
    if (method === 'GET' && /^\/repos\/[^/]+\/[^/]+$/.test(p)) return { status: 200, json: { default_branch: 'main', permissions: { push: true } } };
    if (method === 'GET' && p.includes('/git/commits/')) return { status: 200, json: { tree: { sha: 'tree0' } } };
    if (method === 'GET' && p.includes('/git/ref/heads/')) return { status: 200, json: { object: { sha: 'c'.repeat(40) } } };
    if (method === 'GET' && p.includes('/git/trees/')) return { status: 200, json: { tree: [{ path: 'scripts/run.sh', type: 'blob', mode: '100755' }] } };
    if (method === 'POST' && p.endsWith('/git/blobs')) return { status: 201, json: { sha: `blob${++blob}` } };
    if (method === 'POST' && p.endsWith('/git/trees')) return { status: 201, json: { sha: 'tree1' } };
    if (method === 'POST' && p.endsWith('/git/commits')) return { status: 201, json: { sha: 'd'.repeat(40) } };
    if (method === 'POST' && p.endsWith('/git/refs')) return options.refExists ? { status: 422, json: { message: 'Reference already exists' } } : { status: 201, json: {} };
    if (method === 'PATCH' && p.includes('/git/refs/heads/')) return { status: 200, json: {} };
    if (method === 'GET' && p.includes('/check-runs')) return { status: 200, json: { check_runs: options.checks ?? [{ name: 'CI', status: 'completed', conclusion: 'success', html_url: 'https://github.com/dono/app/runs/1' }] } };
    if (method === 'GET' && /\/commits\/[a-f0-9]{40}\/status$/.test(p)) return { status: 200, json: { statuses: [{ context: 'Vercel', state: 'success', target_url: 'https://app-git-froc.vercel.app' }] } };
    if (method === 'GET' && p.includes('/pulls?state=open')) return { status: 200, json: options.existingPr ? [{ number: 3, html_url: 'https://github.com/dono/app/pull/3' }] : [] };
    if (method === 'GET' && p.includes('/pulls?state=all')) return { status: 200, json: options.pulls || [] };
    if (method === 'POST' && p.endsWith('/pulls')) return { status: 201, json: { number: 7, html_url: 'https://github.com/dono/app/pull/7' } };
    return { status: 404, json: { message: 'Not Found' } };
  };
  return { api, calls };
}

function makeService(github = fakeGithub(), ids: string[] = []) {
  const { db, rows, reads } = memoryDb();
  let n = 0;
  let clock = 1_000_000;
  const service = new ExternalAuditService({
    db, dispatch: async () => ({ success: true, message: 'ok' }), now: () => (clock += 1000),
    writeApi: async () => github.api, newId: () => ids[n++] || `auditid${String(n).padStart(4, '0')}`,
  });
  const messages = () => [...(rows.get('messages')?.entries() || [])].map(([id, m]) => ({ id, ...m }))
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id.localeCompare(b.id)));
  return { service, db, rows, github, messages, reads };
}

const admin = { role: 'admin', uid: 'admin1', tenantId: 't1', conversationId: 'conv1', hasAttachments: false };

// ---------------------------------------------------------------------------
// Executor (worker)
// ---------------------------------------------------------------------------
describe('auditoria externa: executor isolado', () => {
  it('valida o pedido e recusa fontes perigosas', () => {
    const base = { auditId: 'abcdefgh12', nonce: 'n'.repeat(24) };
    expect(validateAuditRequest({ ...base, source: { type: 'github', owner: 'dono', repo: 'app' } }).source).toMatchObject({ owner: 'dono', repo: 'app', ref: null });
    for (const source of [
      { type: 'github', owner: '-x', repo: 'app' },
      { type: 'github', owner: 'dono', repo: '..' },
      { type: 'github', owner: 'dono', repo: 'app', ref: '--upload-pack=evil' },
      { type: 'github', owner: 'dono', repo: 'app', ref: 'a/../b' },
      { type: 'zip', zipBase64: 'não é base64' },
      { type: 'ftp' },
    ]) expect(() => validateAuditRequest({ ...base, source })).toThrow();
    expect(validateAuditRequest({ ...base, ownerRules: [' corrida volta em 30 min '], source: { type: 'github', owner: 'dono', repo: 'app' } }).ownerRules).toEqual(['corrida volta em 30 min']);
    expect(() => validateAuditRequest({ ...base, ownerRules: ['x'.repeat(501)], source: { type: 'github', owner: 'dono', repo: 'app' } })).toThrow('invalid_rules');
  });

  it('lê ZIP com pasta raiz, descarta node_modules, .git, fuga de pasta e links simbólicos', () => {
    const zip = createZip([
      { path: 'app-main/package.json', content: '{}' },
      { path: 'app-main/src/index.ts', content: 'export const a = 1;\n' },
      { path: 'app-main/node_modules/x/index.js', content: 'lixo' },
      { path: 'app-main/.git/config', content: '[core]' },
      { path: 'app-main/../fora.txt', content: 'fuga' },
    ]);
    expect(readZipEntries(zip).map((e: any) => e.path)).toEqual(['package.json', 'src/index.ts']);
    const withLink = Buffer.from(createZip([{ path: 'link', content: '/etc/passwd' }, { path: 'ok.txt', content: 'ok' }]));
    const central = withLink.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    withLink.writeUInt32LE((0o120777 << 16) >>> 0, central + 38);
    expect(readZipEntries(withLink).map((e: any) => e.path)).toEqual(['ok.txt']);
    expect(() => readZipEntries(Buffer.from('não é zip nenhum, só texto comprido o bastante'))).toThrow('zip_invalid');
    expect(() => readZipEntries(zip, { ...AUDIT_LIMITS, zipBytes: 10 })).toThrow('zip_too_large');
  });

  it('planeja instalação e verificações a partir do package.json real', () => {
    const plan = planChecks([{ path: 'package.json' }, { path: 'package-lock.json' }, { path: 'tsconfig.json' }],
      JSON.stringify({ scripts: { lint: 'eslint .', test: 'vitest run', build: 'vite build' }, devDependencies: { typescript: '5' } }));
    expect(plan.install?.display).toBe('npm ci');
    expect(plan.checks.map((c: any) => c.display)).toEqual(['npx tsc --noEmit', 'npm run lint', 'npm test', 'npm run build']);
    const noTests = planChecks([{ path: 'package.json' }], JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }));
    expect(noTests.checks).toEqual([]);
    expect(noTests.notes.join(' ')).toMatch(/não tem script de testes/);
    expect(planChecks([], null).kind).toBe('unknown');
  });

  it('só aceita achados com arquivo real do projeto e ordena por gravidade', () => {
    const known = new Set(['src/a.ts']);
    const out = validateFindings({ summary: 'ok', findings: [
      { severity: 'baixa', category: 'qualidade', file: 'src/a.ts', title: 'b', evidence: 'e', recommendation: 'r' },
      { severity: 'critica', category: 'seguranca', file: '../../etc/passwd', line: 3, title: 'c', evidence: 'e', recommendation: 'r' },
      { severity: 'inventada', title: 'x' },
    ] }, known);
    expect(out.findings.map((f: any) => [f.severity, f.file])).toEqual([['critica', null], ['baixa', 'src/a.ts']]);
    expect(pathsFromDiagnostics('src/a.ts(3,1): error TS2322\n at ./src/a.ts:9', known)).toEqual(['src/a.ts']);
  });
});

describe('auditoria externa: IA de achados resiliente', () => {
  const known = new Set(['src/a.ts']);
  const input = { task: 't', files: [{ path: 'src/a.ts', content: 'a'.repeat(1000) }, { path: 'src/b.ts', content: 'b'.repeat(1000) }] };
  const ok = { candidates: [{ finishReason: 'STOP' }], text: JSON.stringify({ summary: 's', findings: [{ severity: 'alta', category: 'bug', file: 'src/a.ts', title: 't', evidence: 'e', recommendation: 'r' }] }) };

  it('tenta de novo com contexto menor, troca de modelo em erro do provedor e conclui', async () => {
    const seen: any[] = []; const switched: string[] = [];
    const answers: Array<() => any> = [
      () => { const e: any = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; throw e; },
      () => ({ candidates: [{ finishReason: 'MAX_TOKENS' }], text: '{"summary":' }),
      () => ({ ...ok, text: '```json\n' + ok.text + '\n```' }),
    ];
    const result = await requestFindings({
      generateContent: async (req: any) => { seen.push({ model: req.model, files: JSON.parse(req.contents[0].text).files.length }); return answers[seen.length - 1](); },
      model: 'gemini-a', nextModel: async (current: string) => { switched.push(current); return 'gemini-b'; }, input, known, wait: async () => undefined,
    });
    expect(result.findings).toHaveLength(1);
    expect(seen.map(s => s.model)).toEqual(['gemini-a', 'gemini-b', 'gemini-b']);
    expect(seen.map(s => s.files)).toEqual([2, 1, 1]);
    expect(switched).toEqual(['gemini-a']);
  });

  it('HTTP 400 do Gemini: mostra a mensagem dele e tenta formas mais simples do pedido', async () => {
    const configs: any[] = [];
    const reject = () => { const e: any = new Error('{"error":{"code":400,"message":"Invalid JSON payload received. Unknown name \\"enum\\"","status":"INVALID_ARGUMENT"}}'); e.status = 400; throw e; };
    const answers = [reject, reject, () => ok];
    const result = await requestFindings({
      generateContent: async (req: any) => { configs.push(req.config); return answers[configs.length - 1](); },
      model: 'gemini-3.8-flash', input, known, wait: async () => undefined, onDiagnostic: () => undefined,
    });
    expect(result.findings).toHaveLength(1);
    expect(Boolean(configs[0].responseJsonSchema)).toBe(true);
    expect(Boolean(configs[1].responseJsonSchema)).toBe(false);
    expect(configs[1].systemInstruction).toContain('Formato exato');
    expect(Boolean(configs[2].thinkingConfig)).toBe(false);
    expect(configs[2].maxOutputTokens).toBe(32768);
    let error: any;
    try { await requestFindings({ generateContent: async () => reject(), model: 'm', input, known, wait: async () => undefined }); } catch (e) { error = e; }
    expect(error.reasons[0]).toBe('1) Gemini recusou o pedido (HTTP 400: Invalid JSON payload received. Unknown name "enum")');
  });

  it('se todas falharem, a conversa recebe o motivo de cada tentativa', async () => {
    const fail = async () => { const e: any = new Error('quota'); e.status = 429; throw e; };
    let error: any;
    try { await requestFindings({ generateContent: fail, model: 'm', input, known, wait: async () => undefined }); } catch (e) { error = e; }
    expect(error.reasons).toEqual(['1) limite de uso do Gemini (HTTP 429)', '2) limite de uso do Gemini (HTTP 429)', '3) limite de uso do Gemini (HTTP 429)', '4) limite de uso do Gemini (HTTP 429)']);
    expect(auditErrorMessage(error)).toMatch(/4 tentativas \(1\) limite de uso do Gemini \(HTTP 429\)/);
    expect(auditErrorMessage(error)).not.toContain('quota');
  });
});

describe('auditoria externa: agente que investiga, prova rodando, trava e corrige rodando', () => {
  // Projeto real em ZIP; git roda de verdade. Os testes são simulados pelo "executor de testes" falso abaixo.
  const project = () => createZip([
    { path: 'demo/package.json', content: JSON.stringify({ name: 'demo', scripts: { typecheck: 'tsc --noEmit', test: 'vitest run', build: 'vite build' } }) },
    { path: 'demo/package-lock.json', content: '{"lockfileVersion":3}' },
    { path: 'demo/src/soma.js', content: 'export const soma = (a, b) => a - b;\n' },
    { path: 'demo/src/index.js', content: "import { soma } from './soma.js';\nexport const total = soma(2, 3);\n" },
    { path: 'demo/src/recibo.js', content: '// window.open de propósito: o recibo precisa da janela\nexport const abre = () => 1;\n' },
    { path: 'demo/src/build.txt', content: 'ok\n' },
    { path: 'demo/tests/base.test.js', content: 'ok' },
  ]);
  const findings = [
    { severity: 'alta', category: 'bug', file: 'src/soma.js', line: 1, title: 'Soma subtrai', evidence: 'a - b', recommendation: 'usar a + b' },
    { severity: 'alta', category: 'seguranca', file: 'src/recibo.js', line: 2, title: 'Recibo inseguro', evidence: 'window.open', recommendation: 'trocar' },
  ];
  type Opts = { fixContent?: string; review?: 'aprovar' | 'rejeitar'; browserAfterError?: string; externalReviewer?: boolean; proofWrong?: boolean; proofNeverFinishes?: boolean; proofTypeError?: boolean; deadDuplicate?: boolean; envDb?: boolean };
  function deps(options: Opts = {}) {
    const calls: any[] = []; const events: any[] = []; const prompts: any[] = []; const toolCalls: string[] = [];
    const runner = async (command: string, args: string[], cwd: string, timeout: number, extraEnv: Record<string, string>, isolated: boolean) => {
      calls.push({ command, args, extraEnv, isolated });
      if (command === 'git') return run(command, args, cwd, timeout, extraEnv, false);
      const read = (p: string) => { try { return readFileSync(path.join(cwd, p), 'utf8'); } catch { return ''; } };
      const soma = read('src/soma.js');
      const result = (ok: boolean, out = '') => ({ exitCode: ok ? 0 : 1, stdout: Buffer.from(out), stderr: Buffer.from('aviso qualquer\n'), startedAt: '', completedAt: '', durationMs: 1 });
      const proofFails = () => read('tests/froc-prova-a01.test.js').includes('toBe(5)') && !soma.includes('a + b');
      const lockFails = () => Boolean(read('tests/froc-prova-trava-a01.test.js')) && soma.includes('Math.abs');
      if (command === 'npx' && args[1] === 'vitest') {
        const file = args[3];
        if (file.endsWith('froc-prova-a01.test.js')) return result(!proofFails(), proofFails() ? '× A01: soma soma\nAssertionError: expected -1 to be 5' : '✓ A01: soma soma');
        if (file.endsWith('froc-prova-trava-a01.test.js')) return result(!lockFails(), lockFails() ? '× TRAVA-A01: negativos' : '✓ TRAVA-A01');
        return result(true);
      }
      if (args[1] === 'typecheck') {
        const bad = options.proofTypeError && read('tests/froc-prova-a01.test.js');
        return result(!bad, bad ? "tests/froc-prova-a01.test.js(1,7): error TS2304: Cannot find name 'soma'." : '');
      }
      if (args[1] === 'test' && options.envDb) {
        // Projeto cujo teste precisa de um PostgreSQL que o executor não tem (saída real do node --test, formato spec).
        const db = "✖ 200 AI Agents financial approval lock (5.1ms)\n  Error: connect ECONNREFUSED 127.0.0.1:5432\n    errno: -111,\n    code: 'ECONNREFUSED',\n    port: 5432\n";
        const broken = proofFails() ? '✖ A01: soma soma (1.2ms)\n  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n' : '';
        const lock = lockFails() ? '✖ A01 trava: soma de positivos (1ms)\n  AssertionError [ERR_ASSERTION]: expected\n' : '';
        return result(false, `✔ pricing ok (0.8ms)\n${db}${broken}${lock}ℹ tests 3\nℹ fail 1`);
      }
      if (args[1] === 'test') return result(!proofFails() && !lockFails(), proofFails() ? 'FAIL tests/froc-prova-a01.test.js > A01: soma soma' : '');
      if (args[1] === 'build') return result(read('src/build.txt').startsWith('ok'));
      return result(true);
    };
    const call = (name: string, args: any) => ({ candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ functionCall: { name, args } }] } }] });
    const answer = (obj: any) => ({ candidates: [{ finishReason: 'STOP' }], text: JSON.stringify(obj) });
    const generateContent = async (request: any) => {
      prompts.push(request);
      const sys = String(request.config.systemInstruction);
      if (sys.includes('comite de auditoria')) return answer({ summary: 'Achados.', findings: options.deadDuplicate
        ? [findings[0], { ...findings[1], title: 'Recibo morto' }, { ...findings[1], line: 1, category: 'bug', title: 'Outro problema no recibo' }] : findings });
      if (sys.includes('revisor independente')) return answer({ files: [{ path: 'src/soma.js', verdict: options.review ?? 'aprovar', reason: options.review === 'rejeitar' ? 'muda o comportamento além do defeito' : 'corrige exatamente o defeito' }] });
      // Agente: decide a próxima ferramenta pelo papel e pelo número de passos já dados.
      const step = request.contents.filter((c: any) => c.role === 'model').length;
      const task = JSON.parse(request.contents[0].parts[0].text);
      const id = task.achado?.id || task.achadoProvado?.id;
      toolCalls.push(`${sys.slice(0, 20)}#${step}`);
      if (sys.includes('investigando UM achado')) {
        if (step === 0) return call('search', { pattern: id === 'A01' ? 'soma\\(' : 'abre\\(' });
        if (options.deadDuplicate && id !== 'A01') return call('concluir_investigacao', { real: true, afeta_o_site: false, decisao_do_dono: false, evidencia: 'ninguém importa src/recibo.js' });
        return call('concluir_investigacao', id === 'A01'
          ? { real: true, afeta_o_site: true, decisao_do_dono: false, evidencia: 'src/index.js:2 usa soma(2, 3) e espera 5' }
          : { real: false, afeta_o_site: true, decisao_do_dono: false, evidencia: 'o comentário em src/recibo.js explica que window.open é necessário' });
      }
      if (sys.includes('engenheiro de testes. Escreva UM teste')) {
        if (step === 0) return call('write_test', { path: task.caminhoDoTeste, content: options.proofWrong ? "test('A01: soma', () => expect(soma(2, 3)).toBe(-1));" : "test('A01: soma soma', () => expect(soma(2, 3)).toBe(5));" });
        if (step === 1 || options.proofNeverFinishes) return call('run_test', { path: task.caminhoDoTeste });
        return call('concluir_prova', { reproduzido: true, motivo: 'o teste falha: -1 em vez de 5' });
      }
      if (sys.includes('CARACTERIZACAO')) {
        if (step === 0) return call('write_test', { path: task.caminhoDoTeste, content: "test('TRAVA-A01: negativos', () => expect(soma(-1, -1)).toBe(-2));" });
        if (step === 1) return call('run_test', { path: task.caminhoDoTeste });
        return call('concluir_trava', { ok: true });
      }
      if (sys.includes('engenheiro principal')) {
        if (step === 0) return call('read_file', { path: 'src/soma.js' });
        if (step === 1) return call('write_file', { path: 'src/soma.js', content: options.fixContent ?? 'export const soma = (a, b) => a + b;\n' });
        if (step === 2) return call('run_test', { path: task.testeProva });
        return call('concluir_correcao', { corrigido: true, resumo: 'troca a subtração pela soma' });
      }
      throw new Error(`pedido inesperado: ${sys.slice(0, 60)}`);
    };
    const browserCheck = async ({ root }: any) => {
      const fixed = readFileSync(path.join(root, 'src/soma.js'), 'utf8').includes('a + b');
      return { applicable: true, pages: [{ path: '/', errors: fixed && options.browserAfterError ? [options.browserAfterError] : [] }] };
    };
    const externalReviewer = options.externalReviewer ? async (input: any) => ({ files: input.changes.map((c: any) => ({ path: c.path, verdict: 'aprovar', reason: 'ok pelo Claude' })) }) : undefined;
    return { calls, events, prompts, toolCalls, deps: { runner, generateContent, browserCheck, externalReviewer, externalReviewerName: 'Claude (Anthropic)',
      emit: (e: any) => events.push(e), ownership: async () => undefined, fileOwnership: async () => undefined, cleanup: async () => 0, wait: async () => undefined, model: 'gemini-test' } };
  }
  const request = () => ({ auditId: 'audit12345', nonce: 'n'.repeat(24), source: { type: 'zip', zipBase64: project().toString('base64'), fileName: 'demo.zip' } });

  it('investiga, descarta o falso com evidência, prova rodando, trava, corrige rodando e passa no revisor', async () => {
    const { calls, events, toolCalls, deps: d } = deps();
    const result = await runExternalAudit(request(), d);
    expect(result.proven.map((f: any) => f.id)).toEqual(['A01']);
    expect(result.undecided.map((f: any) => f.id)).toEqual(['A02']);
    expect(result.undecided[0].reason).toMatch(/investigado: não é defeito — o comentário em src\/recibo.js explica/);
    expect(result.files.map((f: any) => f.path).sort()).toEqual(['src/soma.js', 'tests/froc-prova-a01.test.js', 'tests/froc-prova-trava-a01.test.js']);
    expect(result.verified).toBe(true);
    const types = events.map(e => e.type);
    expect(types).toEqual(['source', 'checks_before', 'browser_before', 'findings', 'investigate_start', 'investigation', 'investigation', 'proof_start', 'proof', 'lock', 'round', 'review']);
    expect(events.filter(e => e.type === 'investigation').map(e => e.verdict)).toEqual(['real', 'falso']);
    // O agente usou as ferramentas de verdade: buscou, escreveu, rodou o teste e leu o arquivo antes de corrigir.
    // O teste-prova rodou: pelo agente ao provar, na conferência independente e pelo agente depois de corrigir.
    expect(calls.filter(c => c.command === 'npx' && c.args.includes('tests/froc-prova-a01.test.js')).length).toBeGreaterThan(2);
    expect(toolCalls.length).toBeGreaterThan(8);
    expect(calls.every(c => c.isolated === true)).toBe(true);
  });

  it('teste-prova que não falha pelo defeito não conta como prova (conferência independente)', async () => {
    const { deps: d } = deps({ proofWrong: true });
    const result = await runExternalAudit(request(), d);
    expect(result.files).toEqual([]);
    expect(result.undecided.find((f: any) => f.id === 'A01')?.reason).toBe('conferi o teste sozinho: ele não falhou pelo defeito (ou falhou por erro de carregamento)');
  });

  it('teste que só falha por falta de banco no executor (Froc-Rota-Turismo): não mexe nele, prova e corrige o resto', async () => {
    const { events, deps: d } = deps({ envDb: true });
    const result = await runExternalAudit(request(), d);
    expect(events.find(e => e.type === 'checks_before').environmentTests).toEqual(['200 AI Agents financial approval lock']);
    expect(events.filter(e => e.type === 'round' && !e.accepted && /não resolveu|regras do dono/.test(e.message))).toEqual([]); // não tenta "consertar" o ambiente
    expect(result.proven.map((f: any) => f.id)).toEqual(['A01']);
    expect(result.files.map((f: any) => f.path)).toContain('src/soma.js');
    expect(result.files.find((f: any) => f.path === 'src/soma.js').content).toContain('a + b');
    expect(result.notes.join(' ')).toMatch(/só falham por falta de um serviço no executor.*200 AI Agents/);
    // Na conversa: aparece como teste de ambiente, não como "falhou"
    const before = formatAuditEvent(events.find(e => e.type === 'checks_before'))!;
    expect(before).toContain('✅ passou, menos o(s) teste(s) que precisam de um serviço que o executor não tem (ex.: banco): 200 AI Agents financial approval lock');
    expect(before).toContain('Tudo passou.');
    expect(before).not.toContain('❌');
    const accepted = formatAuditEvent(events.find(e => e.type === 'round' && e.accepted))!;
    expect(accepted).not.toContain('❌');
    // package.json compacto continua compacto
    expect(addTestScript('{"name":"d","scripts":{"dev":"x"}}', 'node --test')).toBe('{"name":"d","scripts":{"test": "node --test","dev":"x"}}');
  });

  it('com teste de ambiente falhando, correção que quebra OUTRO teste continua sendo desfeita', async () => {
    const { deps: d } = deps({ envDb: true, fixContent: 'export const soma = (a, b) => Math.abs(a + b);\n' });
    const result = await runExternalAudit(request(), d);
    expect(result.files).toEqual([]);
  });

  it('teste-prova que não compila na checagem de tipos não conta como prova', async () => {
    const { deps: d } = deps({ proofTypeError: true });
    const result = await runExternalAudit(request(), d);
    expect(result.files).toEqual([]);
    expect(result.undecided.find((f: any) => f.id === 'A01')?.reason).toMatch(/não compila na checagem de tipos do projeto: .*TS2304/);
  });

  it('segundo achado no mesmo arquivo morto não gasta outra investigação', async () => {
    const { events, deps: d } = deps({ deadDuplicate: true });
    const result = await runExternalAudit(request(), d);
    const inv = events.filter(e => e.type === 'investigation');
    expect(inv.map(e => [e.id, e.verdict, e.steps > 0])).toEqual([['A01', 'real', true], ['A02', 'morto', true], ['A03', 'morto', false]]);
    expect(result.undecided.map((f: any) => f.id).sort()).toEqual(['A02', 'A03']);
  });

  it('prova reconhece a saída padrão do Node 24 (✖), não só TAP/vitest/jest', () => {
    const spec = '✔ pricing ok (0.85ms)\n✖ A11: modal de termos legais tem semântica de diálogo (3.2ms)\n  AssertionError [ERR_ASSERTION]: The input did not match the regular expression /role="dialog"/.\n';
    expect(provesDefect(spec, 'A11', 'tests/froc-prova-a11.test.tsx')).toBe(true);
    expect(failingFindingIds(spec, ['A11', 'A12'])).toEqual(['A11']);
  });

  it('prova só conta quando a falha é do teste do achado, não erro de carregamento nem nome de arquivo', () => {
    expect(provesDefect('× A01: soma soma\nAssertionError: expected -1 to be 5', 'A01', 'tests/froc-prova-a01.test.ts')).toBe(true);
    expect(provesDefect('FAIL tests/froc-prova-a01.test.ts [ tests/froc-prova-a01.test.ts ]\nError: Failed to load url ../src/x', 'A01', 'tests/froc-prova-a01.test.ts')).toBe(false);
    expect(provesDefect('FAIL tests/froc-prova-a01.test.ts\nSyntaxError: Unexpected token', 'A01', 'tests/froc-prova-a01.test.ts')).toBe(false);
    expect(provesDefect(' FAIL  tests/froc-prova-a01.test.tsx > A01: botão exporta sem título\nAssertionError: expected', 'A01', 'tests/froc-prova-a01.test.tsx')).toBe(true);
  });

  it('sem tempo: não começa novas investigações e entrega o resto como pendente', async () => {
    const { events, deps: d } = deps();
    const result = await runExternalAudit(request(), { ...d, budgetMs: -1 });
    expect(result.files).toEqual([]);
    expect(events.filter(e => e.type === 'investigation')).toEqual([]);
    expect(result.undecided.map((f: any) => f.reason)).toEqual(['não deu tempo de investigar nesta auditoria; fica para a próxima', 'não deu tempo de investigar nesta auditoria; fica para a próxima']);
  });

  it('projeto com testes mas sem script "test" (site gerado por IA): descobre como rodar e põe o script no PR', async () => {
    const files = ['src/a.ts', 'tests/critical-flows.test.ts', 'tests/firestore.rules.test.ts', 'e2e/x.spec.ts'].map(path => ({ path }));
    const pkg = '{\n  "name": "x",\n  "scripts": {\n    "dev": "tsx server.ts",\n    "lint": "tsc --noEmit"\n  },\n  "devDependencies": { "tsx": "^4", "typescript": "^5" }\n}\n';
    const plan = planChecks(files, pkg);
    const test = plan.checks.find((c: any) => c.id === 'test');
    expect(test).toMatchObject({ command: 'npx', args: ['--no-install', 'tsx', '--test', 'tests/**/*.test.ts'], inferred: true });
    expect(singleTestCommand(test.script, 'tests/froc-prova-a01.test.ts')).toEqual({ command: 'npx', args: ['--no-install', 'tsx', '--test', 'tests/froc-prova-a01.test.ts'] });
    expect(addTestScript(pkg, test.script)).toBe('{\n  "name": "x",\n  "scripts": {\n    "test": "tsx --test \\"tests/**/*.test.ts\\"",\n    "dev": "tsx server.ts",\n    "lint": "tsc --noEmit"\n  },\n  "devDependencies": { "tsx": "^4", "typescript": "^5" }\n}\n');
    expect(JSON.parse(addTestScript(pkg, test.script)!).scripts.test).toBe('tsx --test "tests/**/*.test.ts"');
    expect(addTestScript('{"scripts":{"test":"vitest"}}', 'x')).toBeNull();
    expect(inferTestCommand([{ path: 'src/a.ts' }], {})).toBeNull();
    // React + TS: os testes de tela (.test.tsx) também rodam
    expect(inferTestCommand([{ path: 'tests/a.test.ts' }], { tsx: '4', react: '19' })).toMatchObject({ script: 'tsx --test "tests/**/*.test.ts" "tests/**/*.test.tsx"', args: ['--no-install', 'tsx', '--test', 'tests/**/*.test.ts', 'tests/**/*.test.tsx'] });
    expect(inferTestCommand([{ path: 'tests/a.test.ts' }], { vitest: '^3' })?.script).toBe('vitest run');
    expect(inferTestCommand([{ path: 'test/a.test.mjs' }], {})).toMatchObject({ command: 'node', args: ['--test', 'test/**/*.test.mjs'] });
  });

  it('npm recusa por conflito de peer dependencies (site feito com bun): instala com --legacy-peer-deps e segue', async () => {
    const files = ['src/a.ts', 'bun.lock', 'tsconfig.json', 'tests/a.test.ts'].map(path => ({ path }));
    const plan: any = planChecks(files, JSON.stringify({ scripts: { lint: 'tsc --noEmit', build: 'vite build' }, devDependencies: { tsx: '1', typescript: '5' } }));
    expect(plan.checks.map((c: any) => c.id)).toEqual(['typecheck', 'test', 'build']); // "lint": "tsc --noEmit" não roda duas vezes
    const calls: string[] = [];
    const runner = async (cmd: string, args: string[]) => {
      calls.push(`${cmd} ${args.join(' ')}`);
      if (args[0] === 'install' && !args.includes('--legacy-peer-deps')) return { exitCode: 1, stdout: '', stderr: 'npm error code ERESOLVE\nnpm error ERESOLVE could not resolve' };
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    };
    const results = await runAllChecks(runner as any, '/r', plan, { cleanup: async () => 0 });
    expect(results.every((r: any) => r.passed)).toBe(true);
    expect(results[0].command).toBe('npm install --legacy-peer-deps');
    expect(plan.notes.join(' ')).toMatch(/--legacy-peer-deps/);
    await runAllChecks(runner as any, '/r', plan, { cleanup: async () => 0 });
    expect(calls.filter(c => c.startsWith('npm install')).at(-1)).toContain('--legacy-peer-deps'); // as próximas já instalam assim
  });

  it('navegador: erro que só muda a porta/hash do build não é "erro novo" (Froc-Rota-Turismo)', () => {
    const page = (path: string, errors: string[]) => ({ path, errors });
    const ws = (port: number) => `console: WebSocket connection to 'ws://127.0.0.1:${port}/ws' failed: Error during WebSocket handshake: Unexpected response code: 200`;
    const before = { applicable: true, pages: [page('/', [ws(41231), 'pageerror: TypeError: x is undefined at http://127.0.0.1:41231/assets/index-B7xQ2kLm.js:12:345']), page('/sitemap.xml', ['console: 404'])] };
    const after = { applicable: true, pages: [page('/', [ws(38907), 'pageerror: TypeError: x is undefined at http://127.0.0.1:38907/assets/index-Dk91PqZz.js:14:20']), page('/sitemap.xml', ['console: 404'])] };
    expect(newBrowserErrors(before, after)).toEqual([]);
    const broke = { applicable: true, pages: [page('/', [ws(35489), 'pageerror: ReferenceError: soma is not defined'])] };
    expect(newBrowserErrors(before, broke)).toEqual([{ path: '/', error: 'pageerror: ReferenceError: soma is not defined' }]);
    expect(normalizeBrowserError(ws(1))).toBe(normalizeBrowserError(ws(65000)));
  });

  it('teste-prova fora do que o "npm test" roda não conta (ex.: gravado em e2e/)', () => {
    const project = ['tests/a.test.ts', 'tests/b.test.tsx', 'e2e/froc-prova-a04.test.tsx'];
    const vitestOut = ' ✓ tests/a.test.ts (3 tests) 10ms\n ✓ tests/b.test.tsx (2 tests) 20ms\n Test Files  2 passed (2)';
    expect(testRuns(vitestOut, ['e2e/froc-prova-a04.test.tsx'], 'A04', project)).toBe(false);
    expect(testRuns(`${vitestOut}\n ✓ tests/froc-prova-a04.test.tsx (1 test)`, ['tests/froc-prova-a04.test.tsx'], 'A04', project)).toBe(true);
    expect(testRuns('ok 1 - A04: modal tem role dialog', ['tests/froc-prova-a04.test.ts'], 'A04', project)).toBe(true);
    expect(testRuns('.....\n5 passing', ['tests/froc-prova-a04.test.ts'], 'A04', project)).toBe(true);
  });

  it('revisor vê onde o componente é usado (ex.: onClose criado a cada render)', async () => {
    const texts: Record<string, string> = {
      'src/components/Header.tsx': "import { ModelSelectorModal } from './ModelSelectorModal';\nexport function Header() {\n  return (\n    <ModelSelectorModal\n      isOpen={open}\n      onClose={() => setOpen(false)}\n    />\n  );\n}\n",
      'src/components/Outro.tsx': 'export const x = 1;\n',
      'tests/modal.test.tsx': "import { ModelSelectorModal } from '../src/components/ModelSelectorModal';\n",
    };
    const out = await callersOf('/r', 'src/components/ModelSelectorModal.tsx', Object.keys(texts), async (p: string) => texts[p]);
    expect(out.map((c: any) => c.path)).toEqual(['src/components/Header.tsx']);
    expect(out[0].trecho).toContain('onClose={() => setOpen(false)}');
  });

  it('revisor recebe só o trecho alterado de arquivo grande, com contexto', () => {
    const lines = Array.from({ length: 20000 }, (_, i) => `const linha${i} = ${i};`);
    const before = lines.join('\n');
    const after = [...lines.slice(0, 10000), 'const corrigida = 1;', ...lines.slice(10001)].join('\n');
    const r = reviewChange('src/grande.ts', before, after);
    expect(r.trechoAlterado).toBe(true);
    expect(r.after).toContain('10001: const corrigida = 1;');
    expect(r.before).toContain('10001: const linha10000 = 10000;');
    expect(r.after.split('\n').length).toBe(61);
    expect(reviewChange('a.ts', 'x', 'y')).toEqual({ path: 'a.ts', before: 'x', after: 'y' });
  });

  it('histórico do agente: resultados antigos grandes são resumidos, os recentes ficam inteiros', () => {
    const big = 'x'.repeat(5000);
    const contents: any[] = [{ role: 'user', parts: [{ text: 'tarefa' }] }];
    for (let i = 0; i < 10; i++) contents.push({ role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { result: big } } }] });
    compactHistory(contents);
    expect(contents[0].parts[0].text).toBe('tarefa');
    expect(contents[1].parts[0].functionResponse.response.result.length).toBeLessThan(1700);
    expect(contents.at(-1).parts[0].functionResponse.response.result).toBe(big);
  });

  it('agente que esgota os passos sem concluir: o teste que ele escreveu ainda é conferido pelo executor', async () => {
    const { deps: d } = deps({ proofNeverFinishes: true });
    const result = await runExternalAudit(request(), d);
    expect(result.proven.map((f: any) => f.id)).toEqual(['A01']);
  });

  it('teste-prova de componente usa a extensão e os modelos de teste de componente do projeto', () => {
    const conv = testConvention([{ path: 'tests/a.test.ts' }, { path: 'tests/b.test.tsx' }, { path: 'tests/c.test.ts' }], 'vitest run tests');
    expect(conv.pathFor('A07', 'src/components/ExportModal.tsx')).toBe('tests/froc-prova-a07.test.tsx');
    expect(conv.pathFor('A01', 'server/x.ts')).toBe('tests/froc-prova-a01.test.ts');
    expect(conv.examplesFor('src/components/ExportModal.tsx')[0]).toBe('tests/b.test.tsx');
  });

  it('teste-prova vai para a pasta que o "npm test" roda, nunca para a pasta do Playwright (e2e)', () => {
    const files = [{ path: 'e2e/deployed.spec.ts' }, { path: 'e2e/login.spec.ts' }, { path: 'tests/a.test.ts' }, { path: 'tests/b.test.tsx' }];
    const conv = testConvention(files, 'vitest run tests');
    expect(conv.pathFor('A04', 'src/components/ModelSelectorModal.tsx')).toBe('tests/froc-prova-a04.test.tsx');
    expect(conv.pathFor('A11', 'server/lib/firebaseAdmin.ts')).toBe('tests/froc-prova-a11.test.ts');
    expect(conv.examplesFor('src/x.tsx')).not.toContain('e2e/deployed.spec.ts');
    expect(conv.examples.some((p: string) => p.startsWith('e2e/'))).toBe(false);
  });

  it('correção que quebra o teste de trava é desfeita', async () => {
    const { deps: d } = deps({ fixContent: 'export const soma = (a, b) => Math.abs(a + b);\n' });
    const result = await runExternalAudit(request(), d);
    expect(result.files).toEqual([]);
    expect(result.undecided.find((f: any) => f.id === 'A01')?.reason).toMatch(/provado, mas a correção não passou: desfeita: os testes não passaram/);
  });

  it('erro novo no navegador depois da correção desfaz a correção', async () => {
    const { deps: d } = deps({ browserAfterError: 'erro na página: recibo quebrou' });
    const result = await runExternalAudit(request(), d);
    expect(result.files).toEqual([]);
    expect(result.rounds[0].message).toMatch(/erro novo no navegador \(\/: erro na página: recibo quebrou\)/);
  });

  it('revisor rejeita: desfaz a correção e não entrega nada', async () => {
    const { deps: d } = deps({ review: 'rejeitar' });
    const result = await runExternalAudit(request(), d);
    expect(result.files).toEqual([]);
    expect(result.undecided.find((f: any) => f.id === 'A01')?.reason).toMatch(/revisor rejeitou a correção: muda o comportamento/);
  });

  it('com revisor de outra empresa configurado, é ele quem revisa', async () => {
    const { events, deps: d } = deps({ externalReviewer: true });
    await runExternalAudit(request(), d);
    expect(events.find(e => e.type === 'review').reviewer).toBe('Claude (Anthropic)');
  });

  it('loop do agente: executa ferramentas, devolve o resultado e respeita o limite de passos', async () => {
    let n = 0;
    const tools = { eco: { decl: { name: 'eco', description: 'eco', parameters: { type: 'OBJECT', properties: { x: { type: 'STRING' } } } }, run: async ({ x }: any) => `eco ${x}` } };
    const finish = { name: 'fim', description: 'fim', parameters: { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } } } };
    const seen: any[] = [];
    const out = await runAgent({ model: 'm', system: 's', task: 't', tools, finish, wait: async () => undefined,
      generateContent: async (req: any) => { seen.push(req.contents.at(-1)); n++;
        return { candidates: [{ content: { role: 'model', parts: [{ functionCall: n < 3 ? { name: 'eco', args: { x: String(n) } } : { name: 'fim', args: { ok: true } } }] } }] }; } });
    expect(out).toMatchObject({ finished: true, steps: 3, result: { ok: true } });
    expect(seen[1].parts[0].functionResponse).toEqual({ name: 'eco', response: { result: 'eco 1' } });
    const stuck = await runAgent({ model: 'm', system: 's', task: 't', tools, finish, maxSteps: 4, wait: async () => undefined,
      generateContent: async () => ({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'eco', args: {} } }] } }] }) });
    expect(stuck).toMatchObject({ finished: false, error: 'limite de passos' });
  });

  it('roda um teste sozinho com o executor do projeto', () => {
    expect(singleTestCommand('vitest run tests', 'tests/a.test.ts')).toEqual({ command: 'npx', args: ['--no-install', 'vitest', 'run', 'tests/a.test.ts'] });
    expect(singleTestCommand('node --experimental-strip-types --test tests/x.test.ts', 'tests/a.test.ts')).toEqual({ command: 'node', args: ['--experimental-strip-types', '--test', 'tests/a.test.ts'] });
    expect(singleTestCommand('jest', 'a.test.js').args).toContain('--runTestsByPath');
  });

  it('especialistas: junta achados repetidos e mantém a gravidade maior', () => {
    const merged = mergeSpecialistFindings([
      { specialist: 'bugs', findings: [{ id: 'A01', severity: 'media', file: 'a.ts', title: 'Soma errada!', category: 'bug' }] },
      { specialist: 'seguranca', findings: [{ id: 'A01', severity: 'critica', file: 'a.ts', title: 'soma errada', category: 'bug' }, { id: 'A02', severity: 'baixa', file: 'b.ts', title: 'outro', category: 'qualidade' }] },
    ]);
    expect(merged.map((f: any) => [f.id, f.severity, f.file])).toEqual([['A01', 'critica', 'a.ts'], ['A02', 'baixa', 'b.ts']]);
  });

  it('acrescenta o teste-prova ao script "test" que lista arquivos, sem reformatar o package.json', () => {
    const original = '{\n    "name": "x",\n    "scripts": { "test": "node --test tests/a.test.ts" }\n}\n';
    expect(addTestsToScript(original, ['tests/froc-prova-a01.test.ts'])).toBe('{\n    "name": "x",\n    "scripts": { "test": "node --test tests/a.test.ts tests/froc-prova-a01.test.ts" }\n}\n');
    expect(testConvention([{ path: 'tests/a.test.ts' }], 'node --test tests/a.test.ts').pathFor('A07')).toBe('tests/froc-prova-a07.test.ts');
    expect(failingFindingIds('ok 1 - A02: passa\nnot ok 2 - A01: falha', ['A01', 'A02'])).toEqual(['A01']);
  });
});

// ---------------------------------------------------------------------------
// Conversa
// ---------------------------------------------------------------------------
describe('auditoria externa: tudo pela conversa', () => {
  it('reconhece os pedidos sem capturar perguntas nem conversa comum', () => {
    expect(auditRequestUrls('faça uma auditoria completa em https://github.com/dono/app')?.sourceUrl).toBe('https://github.com/dono/app');
    expect(isAuditConversationMessage('Claude audita https://github.com/dono/app/tree/dev pra mim')).toBe(true);
    expect(isAuditConversationMessage('importe https://github.com/dono/app')).toBe(false);
    expect(isAuditConversationMessage('como funciona a auditoria?')).toBe(false);
    for (const t of ['merge ok', 'Merge OK!', 'cliquei em merge', 'cliuei em merge', 'já dei merge']) expect(isMergeOkCommand(t)).toBe(true);
    for (const t of ['o merge ok?', 'merge ok mas o deploy da vercel falhou hoje cedo']) expect(isMergeOkCommand(t)).toBe(false);
    expect(isOpenPullRequestCommand('abra o PR')).toBe(true);
    expect(parseGithubRepoUrl('https://github.com/dono/app/tree/dev.')).toMatchObject({ owner: 'dono', repo: 'app', ref: 'dev' });
    expect(parseGithubRepoUrl('https://gitlab.com/a/b')).toBeNull();
  });

  it('só o administrador inicia, e conversa comum nem consulta o banco', async () => {
    const { service, reads } = makeService();
    expect(await externalAuditReply(service, { ...admin, role: 'user', prompt: 'audite https://github.com/dono/app' })).toBeNull();
    expect(await externalAuditReply(service, { ...admin, prompt: 'me explique o que é um PR' })).toBeNull();
    expect(reads()).toBe(0);
  });

  it('pedido com link vira auditoria na fila e resposta na conversa', async () => {
    const { service, rows } = makeService();
    const reply = await externalAuditReply(service, { ...admin, prompt: 'Faça uma auditoria completa em https://github.com/dono/app' });
    expect(reply).toContain('auditoria completa de **dono/app**');
    expect(reply).toContain('abrir o Pull Request');
    const [doc] = [...rows.get('external_audits')!.values()] as ExternalAuditDoc[];
    expect(doc).toMatchObject({ status: 'queued', conversationId: 'conv1', uid: 'admin1', source: { type: 'github', owner: 'dono', repo: 'app' } });
    // Pedir de novo enquanto roda não duplica.
    expect(await externalAuditReply(service, { ...admin, prompt: 'audite https://github.com/dono/app' })).toMatch(/já está na fila/);
    expect(rows.get('external_audits')!.size).toBe(1);
  });

  it('"ok" e "e aí?" durante a auditoria respondem o andamento real, não o chat comum', async () => {
    const { service } = makeService();
    expect(await externalAuditReply(service, { ...admin, prompt: 'ok' })).toBeNull();
    await externalAuditReply(service, { ...admin, prompt: 'faça uma auditoria completa em https://github.com/dono/app' });
    for (const prompt of ['ok', 'e aí?', 'cadê', 'aguardando']) expect(await externalAuditReply(service, { ...admin, prompt })).toMatch(/dono\/app\*\* foi pedida .* na fila do executor/);
    expect(await externalAuditReply(service, { ...admin, prompt: 'ok, agora me fale sobre o tempo em São Paulo' })).toBeNull();
    expect(isAuditFollowUp('merge ok')).toBe(false);
  });

  it('"já faz 20 minutos" com a auditoria parada mostra o que o GitHub Actions está fazendo de verdade', async () => {
    const { service } = makeService();
    await externalAuditReply(service, { ...admin, prompt: 'faça uma auditoria completa em https://github.com/dono/app' });
    const failed = async () => [{ id: 9, status: 'completed', conclusion: 'failure', event: 'workflow_dispatch', createdAt: '2026-11-24T01:20:00Z', url: 'https://github.com/x/runs/9', failedStep: 'Iniciar executor' }];
    const reply = await externalAuditReply(service, { ...admin, prompt: 'já faz 20 minutos e nada' }, failed);
    expect(reply).toMatch(/No GitHub Actions agora/);
    expect(reply).toMatch(/22:20 · acionada pelo site · ❌ falhou no passo "Iniciar executor"/);
    expect(reply).toMatch(/Esse é o problema a corrigir/);
    expect(reply).not.toMatch(/Acionei o executor de novo/); // acabou de ser acionado: não repete antes de 10 min
    const [doc] = (await service.forConversation('admin1', 'conv1'));
    await service.ref(doc.id).update({ dispatch: { success: true, message: 'ok', at: 0 } });
    expect(await externalAuditReply(service, { ...admin, prompt: 'travou?' }, failed)).toMatch(/Acionei o executor de novo agora/);
    expect(await externalAuditReply(service, { ...admin, prompt: 'e aí?' }, async () => null)).toMatch(/Não consegui consultar o GitHub Actions/);
    // Sem auditoria andando, conversa comum segue para o chat normal.
    const other = makeService();
    expect(await externalAuditReply(other.service, { ...admin, prompt: 'já faz 20 minutos e nada' })).toBeNull();
    expect(await externalAuditReply(service, { ...admin, prompt: 'qual a capital da França?' })).toBeNull();
  });

  it('regras do dono pela conversa: salva, lista e apaga, só para projeto já auditado', async () => {
    const { service } = makeService();
    expect(await externalAuditReply(service, { ...admin, prompt: 'regra do app: corrida aceita volta em 30 minutos' })).toBeNull(); // projeto desconhecido: chat normal
    await externalAuditReply(service, { ...admin, prompt: 'faça uma auditoria completa em https://github.com/dono/app' });
    expect(await externalAuditReply(service, { ...admin, prompt: 'regra do app: corrida aceita volta em 30 minutos' })).toMatch(/Regra salva para o app.*\n1\. corrida aceita volta em 30 minutos/s);
    await externalAuditReply(service, { ...admin, prompt: 'regra do app: não existe encerramento de 48h' });
    expect(await externalAuditReply(service, { ...admin, prompt: 'quais são as regras do app?' })).toMatch(/1\. corrida.*\n2\. não existe encerramento de 48h/s);
    expect(await externalAuditReply(service, { ...admin, prompt: 'apague a regra 1 do app' })).toMatch(/Apaguei a regra "corrida aceita volta em 30 minutos"/);
    expect(await service.rulesFor('admin1', 'app')).toEqual(['não existe encerramento de 48h']);
  });

  it('auditoria semanal: liga pela conversa, a fila cria a próxima sozinha e dá para desligar', async () => {
    const { service, rows, messages } = makeService();
    const reply = await externalAuditReply(service, { ...admin, prompt: 'audite https://github.com/dono/app toda semana' });
    expect(reply).toMatch(/Auditoria semanal ligada/);
    expect(rows.get('external_audits')!.size).toBe(1);
    expect(await service.enqueueDueSchedules()).toBe(0); // acabou de rodar
    const [schedule] = await service.schedules('admin1');
    await service.deps.db.collection('external_audit_schedules').doc(schedule.id).update({ lastQueuedAt: -8 * 86_400_000 });
    expect(await service.enqueueDueSchedules()).toBe(1);
    expect(rows.get('external_audits')!.size).toBe(2);
    expect(messages().at(-1)!.content).toMatch(/Auditoria semanal de dono\/app começando/);
    expect(await externalAuditReply(service, { ...admin, prompt: 'auditorias agendadas' })).toMatch(/dono\/app/);
    expect(await externalAuditReply(service, { ...admin, prompt: 'pare a auditoria semanal do app' })).toMatch(/Desliguei/);
    expect(await service.schedules('admin1')).toEqual([]);
  });

  it('ZIP: guarda o arquivo, audita e pede o repositório para abrir o PR', async () => {
    const { service, rows } = makeService();
    await service.stageZip('admin1', decodeZipUpload(createZip([{ path: 'a.txt', content: 'a' }]).toString('base64')), 'loja.zip');
    const reply = await externalAuditReply(service, { ...admin, prompt: 'Faça a auditoria completa deste projeto (loja.zip).' });
    expect(reply).toContain('**loja.zip**');
    expect(reply).toMatch(/link do repositório/);
    const [doc] = [...rows.get('external_audits')!.values()] as ExternalAuditDoc[];
    expect(doc.source.type).toBe('zip');
    expect(rows.get('external_audit_uploads')!.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Pull Request pelo próprio Froc IA
// ---------------------------------------------------------------------------
describe('auditoria externa: Pull Request aberto pelo Froc IA', () => {
  const input = { owner: 'dono', repo: 'app', baseSha: 'a'.repeat(40), branch: 'froc/auditoria-x', files: [{ path: 'src/a.ts', content: 'x' }, { path: 'scripts/run.sh', content: '#!/bin/sh' }], commitMessage: 'fix', title: 't', body: 'b' };

  it('cria commit sobre a versão auditada, branch e PR, preservando o modo executável', async () => {
    const gh = fakeGithub();
    const pr = await openAuditPullRequest(gh.api, input);
    expect(pr).toMatchObject({ number: 7, url: 'https://github.com/dono/app/pull/7', baseBranch: 'main' });
    const tree = gh.calls.find(c => c.method === 'POST' && c.path.endsWith('/git/trees'))!.body;
    expect(tree.tree.map((t: any) => [t.path, t.mode])).toEqual([['src/a.ts', '100644'], ['scripts/run.sh', '100755']]);
    expect(gh.calls.find(c => c.path.endsWith('/git/commits') && c.method === 'POST')!.body.parents).toEqual(['a'.repeat(40)]);
    expect(gh.calls.find(c => c.path.endsWith('/pulls') && c.method === 'POST')!.body).toMatchObject({ head: 'froc/auditoria-x', base: 'main' });
  });

  it('atualiza a branch e reaproveita o PR já aberto', async () => {
    const gh = fakeGithub({ refExists: true, existingPr: true });
    expect((await openAuditPullRequest(gh.api, input)).number).toBe(3);
    expect(gh.calls.some(c => c.method === 'PATCH' && c.body.force === true)).toBe(true);
    expect(gh.calls.some(c => c.method === 'POST' && c.path.endsWith('/pulls'))).toBe(false);
    await expect(openAuditPullRequest(gh.api, { ...input, branch: '../main' })).rejects.toThrow(/branch inválido/);
  });

  it('merge ok só conta o PR da branch desta auditoria', async () => {
    const merged = fakeGithub({ pulls: [{ number: 9, state: 'closed', merged_at: '2026-11-23T10:00:00Z', head: { ref: 'outra' } },
      { number: 7, state: 'closed', merged_at: '2026-11-23T11:00:00Z', merge_commit_sha: 'abc', head: { ref: 'froc/auditoria-x' }, base: { ref: 'main' }, html_url: 'u7' }] });
    expect(await branchPullRequestState(merged.api, 'dono', 'app', 'froc/auditoria-x')).toMatchObject({ status: 'merged', number: 7 });
    const other = fakeGithub({ pulls: [{ number: 9, state: 'closed', merged_at: '2026-11-23T10:00:00Z', head: { ref: 'outra' } }] });
    expect((await branchPullRequestState(other.api, 'dono', 'app', 'froc/auditoria-x')).status).toBe('not_found');
  });
});

// ---------------------------------------------------------------------------
// Executor da fila: andamento na conversa e PR no fim
// ---------------------------------------------------------------------------
describe('auditoria externa: andamento ao vivo na conversa', () => {
  const secret = 's'.repeat(40);
  const sign = (raw: string) => `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
  function signedWorker(handler: (url: string, body: any) => { status: number; payload: any }) {
    return (async (url: string, init: any) => {
      const { status, payload } = handler(String(url), init?.body ? JSON.parse(init.body) : null);
      const raw = JSON.stringify(payload);
      return new Response(raw, { status, headers: { 'x-frocia-worker-signature': sign(raw) } });
    }) as typeof fetch;
  }

  it('confere a assinatura do executor', () => {
    expect(verifyWorkerSignature('{"a":1}', sign('{"a":1}'), secret)).toBe(true);
    expect(verifyWorkerSignature('{"a":1}', `sha256=${'0'.repeat(64)}`, secret)).toBe(false);
    expect(verifyWorkerSignature('{"a":1}', null, secret)).toBe(false);
  });

  /**
   * A tela do dono, igual ao App.tsx: pergunta /live; se a versão mudou, recarrega as mensagens;
   * continua perguntando só enquanto active = true. Aqui ela pergunta depois de CADA gravação no
   * banco (todo momento possível de uma consulta real): se em algum momento ela parar cedo, perde o fim.
   */
  function ownerScreen(ctx: ReturnType<typeof makeService>) {
    const seen = new Set<string>(); let version = ''; let polling = true; let first = true;
    const tick = async () => {
      if (!polling) return;
      const live = await ctx.service.liveState('admin1', 'conv1');
      const changed = first || live.version !== version;
      version = live.version; first = false;
      if (changed) for (const m of ctx.messages()) if (m.conversationId === 'conv1') seen.add(m.id);
      polling = live.active;
    };
    const service: any = ctx.service;
    const post = service.postMessage.bind(service);
    service.postMessage = async (...args: any[]) => { await post(...args); await tick(); };
    const refOf = service.ref.bind(service);
    service.ref = (id: string) => { const r = refOf(id); return { ...r, get: r.get.bind(r), update: async (d: any) => { await r.update(d); await tick(); } }; };
    return { tick, seen, isPolling: () => polling };
  }

  for (const outcome of ['completed', 'failed'] as const) {
    it(`caminho do dono (${outcome === 'completed' ? 'PR e CI' : 'falha'}): a tela recebe TODAS as mensagens, inclusive a final, sem recarregar`, async () => {
      const ctx = makeService(fakeGithub({ pulls: [] }));
      await externalAuditReply(ctx.service, { ...admin, prompt: 'audite https://github.com/dono/app' });
      const [queued] = [...ctx.rows.get('external_audits')!.values()] as ExternalAuditDoc[];
      const screen = ownerScreen(ctx);
      await screen.tick();
      expect(screen.isPolling()).toBe(true);
      let nonce = ''; let polls = 0;
      const events = [{ type: 'source', sourceLabel: 'dono/app', baseSha: 'a'.repeat(40), defaultBranch: 'main', fileCount: 3, checks: ['npm test'] }];
      const fetcher = signedWorker((_url, body) => {
        if (body) { nonce = body.nonce; return { status: 200, payload: { status: 'running', jobId: 'job1', nonce, auditId: queued.id, events } }; }
        if (++polls < 2) return { status: 200, payload: { status: 'running', nonce, auditId: queued.id, events } };
        if (outcome === 'failed') return { status: 200, payload: { status: 'failed', nonce, auditId: queued.id, events, message: 'O ZIP está corrompido.' } };
        return { status: 200, payload: { status: 'completed', nonce, auditId: queued.id, events, summary: 'ok', findings: [{}], bySeverity: { alta: 1 },
          checksAfter: [{ id: 'test', command: 'npm test', passed: true, exitCode: 0 }], files: [{ path: 'src/a.js', content: 'x\n' }],
          baseSha: 'a'.repeat(40), verified: true, report: '## r', commitMessage: 'fix' } };
      });
      const runner = new ExternalAuditRunner({ service: ctx.service, workerUrl: 'http://w', workerToken: 't', signingSecret: secret, fetch: fetcher, sleep: async () => undefined, log: () => undefined });
      await runner.drain(Date.now() + 60 * 60_000);
      const written = ctx.messages().filter(m => m.origin === 'external_audit' && m.role === 'assistant');
      const missed = written.filter(m => !screen.seen.has(m.id)).map(m => String(m.content).slice(0, 60));
      expect(missed).toEqual([]);
      if (outcome === 'completed') {
        expect(written.some(m => /Abri o Pull Request #7/.test(m.content))).toBe(true);
        expect(written.at(-1)!.content).toMatch(/CI do PR #7/);
      } else expect(written.at(-1)!.content).toMatch(/ZIP está corrompido/);
      expect(screen.isPolling()).toBe(false); // e para de perguntar no fim
      // A simulação acima copia a tela de verdade: se o App.tsx mudar essa lógica, este teste avisa.
      const app = read('src/App.tsx');
      expect(app).toMatch(/const changed = !first && live\.version !== auditLiveVersionRef\.current;/);
      expect(app).toMatch(/if \(changed\) await loadMessagesForConversation\(convId\);/);
      expect(app).toMatch(/if \(live\.active && !cancelled\) timer = window\.setTimeout/);
    });
  }

  it('escreve cada etapa na conversa, abre o PR e confirma o merge ok', async () => {
    const pulls: any[] = [];
    const ctx = makeService(fakeGithub({ pulls }));
    await externalAuditReply(ctx.service, { ...admin, prompt: 'audite https://github.com/dono/app' });
    const [queued] = [...ctx.rows.get('external_audits')!.values()] as ExternalAuditDoc[];
    const events = [
      { type: 'source', sourceLabel: 'dono/app', baseSha: 'a'.repeat(40), defaultBranch: 'main', fileCount: 12, checks: ['npm ci', 'npm test'] },
      { type: 'checks_before', checks: [{ id: 'install', command: 'npm ci', passed: true, exitCode: 0 }, { id: 'test', command: 'npm test', passed: false, exitCode: 1, excerpt: 'FAIL soma' }] },
      { type: 'findings', summary: 'Soma errada.', findings: [{ id: 'A01', severity: 'alta', category: 'bug', file: 'src/soma.js', line: 1, title: 'Soma subtrai' }] },
      { type: 'round', round: 1, accepted: true, files: ['src/soma.js'], message: 'fix: soma — agora passam: test', checks: [{ id: 'test', command: 'npm test', passed: true, exitCode: 0 }] },
    ];
    let polls = 0; let nonce = ''; let sentRules: string[] = [];
    const fetcher = signedWorker((_url, body) => {
      if (body) { nonce = body.nonce; sentRules = body.ownerRules; return { status: 200, payload: { status: 'running', jobId: 'job1', nonce, auditId: queued.id, events: events.slice(0, 1) } }; }
      polls++;
      if (polls === 1) return { status: 200, payload: { status: 'running', nonce, auditId: queued.id, events: events.slice(0, 3) } };
      return { status: 200, payload: { status: 'completed', nonce, auditId: queued.id, events, summary: 'Soma errada.', findings: [{}], bySeverity: { alta: 1 },
        checksAfter: [{ id: 'test', command: 'npm test', passed: true, exitCode: 0 }], files: [{ path: 'src/soma.js', content: 'export const soma = (a, b) => a + b;\n' }],
        baseSha: 'a'.repeat(40), verified: true, report: '## Auditoria', commitMessage: 'fix: auditoria' } };
    });
    await ctx.service.addRule('admin1', 'app', 'corrida aceita volta em 30 minutos');
    const runner = new ExternalAuditRunner({ service: ctx.service, workerUrl: 'http://w', workerToken: 't', signingSecret: secret, fetch: fetcher, sleep: async () => undefined, log: () => undefined });
    expect(await runner.drain(Date.now() + 60 * 60_000)).toBe(1);
    expect(sentRules).toEqual(['corrida aceita volta em 30 minutos']);

    const texts = ctx.messages().filter(m => m.origin === 'external_audit' && m.role === 'assistant').map(m => m.content as string);
    expect(texts.length).toBe(4 + 2); // 4 etapas + final + resultado do CI do PR (a resposta ao pedido é gravada pelo ExternalAuditChatService)
    expect(texts[5]).toMatch(/CI do PR #7 verde/);
    expect(texts[5]).toContain('https://app-git-froc.vercel.app');
    expect(texts[5]).toContain('merge ok');
    expect(texts[0]).toContain('Baixei **dono/app**');
    expect(texts[1]).toContain('❌ falhou');
    expect(texts[2]).toContain('Achei 1 problema');
    expect(texts[3]).toContain('Rodada 1 de correção aceita');
    expect(texts[4]).toContain('Abri o Pull Request #7');
    expect(texts[4]).toContain('esperar o CI');
    expect(ctx.messages().every(m => m.conversationId === 'conv1' && m.userId === 'admin1')).toBe(true);
    const done = ctx.rows.get('external_audits')!.get(queued.id) as ExternalAuditDoc;
    expect(done).toMatchObject({ status: 'completed', pr: { number: 7 } });
    expect(done.closedAt).toBeGreaterThan(0);
    expect((await ctx.service.liveState('admin1', 'conv1')).active).toBe(false);
    // Concluída mas ainda escrevendo o final (PR/CI): a tela continua atualizando.
    ctx.rows.get('external_audits')!.set(queued.id, { ...done, closedAt: null, updatedAt: Date.now() });
    expect((await ctx.service.liveState('admin1', 'conv1')).active).toBe(true);
    ctx.rows.get('external_audits')!.set(queued.id, done);

    // "merge ok" antes do merge: avisa que falta; depois do merge: confirma.
    pulls.push({ number: 7, state: 'open', head: { ref: done.result!.branch }, html_url: 'https://github.com/dono/app/pull/7' });
    expect(await externalAuditReply(ctx.service, { ...admin, prompt: 'merge ok' })).toMatch(/continua \*\*aberto\*\*/);
    pulls[0] = { ...pulls[0], state: 'closed', merged_at: '2026-11-23T23:00:00Z', base: { ref: 'main' } };
    expect(await externalAuditReply(ctx.service, { ...admin, prompt: 'cliquei em merge' })).toMatch(/Confirmado no GitHub/);
  });

  it('sem acesso ao repositório, avisa na conversa e abre o PR quando pedirem de novo', async () => {
    const gh = fakeGithub();
    let allowed = false;
    const ctx = makeService(gh);
    (ctx.service.deps as any).writeApi = async () => { if (!allowed) throw new Error('não tenho permissão de escrita em dono/app.'); return gh.api; };
    await externalAuditReply(ctx.service, { ...admin, prompt: 'audite https://github.com/dono/app' });
    const [queued] = [...ctx.rows.get('external_audits')!.values()] as ExternalAuditDoc[];
    let nonce = '';
    const fetcher = signedWorker((_url, body) => {
      if (body) nonce = body.nonce;
      return { status: 200, payload: { status: 'completed', jobId: 'j', nonce, auditId: queued.id, events: [], files: [{ path: 'a.ts', content: 'x' }], verified: false, checksAfter: [], findings: [], report: 'r' } };
    });
    await new ExternalAuditRunner({ service: ctx.service, workerUrl: 'http://w', workerToken: 't', signingSecret: secret, fetch: fetcher, sleep: async () => undefined, log: () => undefined }).drain(Date.now() + 3600_000);
    expect(ctx.messages().at(-1)!.content).toMatch(/não consegui abrir o Pull Request.*permissão/s);
    allowed = true;
    expect(await externalAuditReply(ctx.service, { ...admin, prompt: 'abra o PR' })).toMatch(/Abri o Pull Request #7/);
  });

  it('assinatura falsa: para na hora e a conversa mostra o motivo real', async () => {
    const ctx = makeService();
    await externalAuditReply(ctx.service, { ...admin, prompt: 'audite https://github.com/dono/app' });
    const forged = (async () => new Response('{"status":"completed"}', { status: 200, headers: { 'x-frocia-worker-signature': `sha256=${'0'.repeat(64)}` } })) as typeof fetch;
    await new ExternalAuditRunner({ service: ctx.service, workerUrl: 'http://w', workerToken: 't', signingSecret: secret, fetch: forged, sleep: async () => undefined, log: () => undefined }).drain(Date.now() + 3600_000);
    const [doc] = [...ctx.rows.get('external_audits')!.values()] as ExternalAuditDoc[];
    expect(doc).toMatchObject({ status: 'failed', attempts: 1 });
    expect(ctx.messages().at(-1)!.content).toMatch(/parou:.*worker_signature_invalid/);
  });

  it('executor caiu no meio: avisa na conversa e deixa para a próxima execução, sem queimar as 3 tentativas', async () => {
    const ctx = makeService();
    await externalAuditReply(ctx.service, { ...admin, prompt: 'audite https://github.com/dono/app' });
    const down = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
    const processed = await new ExternalAuditRunner({ service: ctx.service, workerUrl: 'http://w', workerToken: 't', signingSecret: secret, fetch: down, sleep: async () => undefined, log: () => undefined }).drain(Date.now() + 3600_000);
    expect(processed).toBe(1);
    const [doc] = [...ctx.rows.get('external_audits')!.values()] as ExternalAuditDoc[];
    expect(doc).toMatchObject({ status: 'queued', attempts: 1 });
    expect(ctx.messages().at(-1)!.content).toMatch(/executor isolado caiu.*até 1 hora/);
  });

  it('resultado e ZIP ficam no banco em pedaços e voltam íntegros', async () => {
    const { service } = makeService();
    const big = Buffer.from('x'.repeat(2_000_000) + 'fim');
    const key = await service.putBlob('teste', big);
    expect((await service.getBlob(key)).equals(big)).toBe(true);
  });

  it('mensagens de etapa só relatam o que veio do executor', () => {
    expect(formatAuditEvent({ type: 'desconhecido' })).toBeNull();
    expect(formatAuditEvent({ type: 'round', round: 2, accepted: false, files: ['a.ts'], message: 'descartada porque quebrou: build' })).toContain('Rodada 2 descartada');
  });
});

// ---------------------------------------------------------------------------
// Integração
// ---------------------------------------------------------------------------
describe('auditoria externa: integração no site', () => {
  it('a conversa responde antes do chat normal e só para administrador', () => {
    const routes = read('server/routes/aiRoutes.ts');
    expect(routes.indexOf('ExternalAuditChatService.respond')).toBeLessThan(routes.indexOf('SelfSiteChatControlService.respond({ ...parsedRequest'));
    expect(read('server/ai/aiExecutionService.ts')).toContain('ExternalAuditChatService.respond({ ...params, prompt: sanitizedPrompt })');
    expect(read('server/externalAudit/externalAuditChatService.ts')).toContain("if (params.trustedUserRole !== 'admin'");
    expect(read('server/routes/externalAuditRoutes.ts')).toMatch(/externalAuditRouter\.use\(requireAuth, requireAdmin/);
    const chat = read('src/components/ChatCentral.tsx');
    expect(chat).toContain("if (user?.role === 'admin' && attachedFiles.length === 0 && isAuditConversationMessage(normalizedText))");
    expect(chat).not.toContain('ExternalAuditPanel');
    expect(read('src/App.tsx')).toContain('/api/admin/external-audits/live?conversationId=');
  });

  it('workflow roda o projeto no executor trancado e nunca entrega segredos ao projeto', () => {
    const workflow = read('.github/workflows/external-audit.yml');
    for (const piece of ['--read-only', '--cap-drop ALL', 'no-new-privileges', 'worker-egress-firewall.sh up frocia-audit-worker', 'verify-worker-egress.sh frocia-audit-worker', 'timeout-minutes: 225'])
      expect(workflow).toContain(piece);
    // A credencial do GitHub fica no passo do runner, nunca no container do executor.
    const workerStep = workflow.slice(workflow.indexOf('- name: Iniciar executor'), workflow.indexOf('- name: Conferir binarios'));
    expect(workerStep).not.toMatch(/GITHUB_APP|GITHUB_TOKEN|FIREBASE/);
    const worker = read('worker/external-audit.mjs');
    expect(worker).not.toMatch(/process\.env/);
    expect(worker).toMatch(/runner\(check\.command \|\| 'npm', check\.args, cwd, timeout, \{\}, true\)/);
  });
});
