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
} from '../worker/external-audit.mjs';
import { addTestsToScript, failingFindingIds, testConvention } from '../worker/external-audit-quality.mjs';
import { run } from '../worker/sandbox-process.mjs';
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

describe('auditoria externa: ciclo completo do jeito do Claude (provar, corrigir, revisar)', () => {
  // Projeto real em ZIP; git roda de verdade. "npm" é simulado: o teste-prova da soma falha enquanto a soma subtrai.
  const project = () => createZip([
    { path: 'demo/package.json', content: JSON.stringify({ name: 'demo', scripts: { typecheck: 'tsc --noEmit', test: 'vitest run', build: 'vite build' } }) },
    { path: 'demo/package-lock.json', content: '{"lockfileVersion":3}' },
    { path: 'demo/src/soma.js', content: 'export const soma = (a, b) => a - b;\n' },
    { path: 'demo/src/recibo.js', content: '// window.open de propósito: o recibo precisa da janela\nexport const abre = () => 1;\n' },
    { path: 'demo/src/build.txt', content: 'ok\n' },
    { path: 'demo/tests/base.test.js', content: 'ok' },
  ]);
  const findings = [
    { severity: 'alta', category: 'bug', file: 'src/soma.js', line: 1, title: 'Soma subtrai', evidence: 'a - b', recommendation: 'usar a + b' },
    { severity: 'alta', category: 'seguranca', file: 'src/recibo.js', line: 2, title: 'Recibo inseguro', evidence: 'window.open', recommendation: 'trocar' },
  ];
  function deps(options: { fix?: Array<{ path: string; content: string }>; review?: 'aprovar' | 'rejeitar'; proofs?: Array<{ findingId: string; path: string; content: string }>;
    browserAfterError?: string; externalReviewer?: boolean; noisyStderr?: boolean; firstProofBreaksTypecheck?: boolean } = {}) {
    let proofCalls = 0;
    const calls: any[] = []; const events: any[] = []; const prompts: any[] = [];
    const runner = async (command: string, args: string[], cwd: string, timeout: number, extraEnv: Record<string, string>, isolated: boolean) => {
      calls.push({ command, args, extraEnv, isolated });
      if (command === 'git') return run(command, args, cwd, timeout, extraEnv, false);
      const read = (p: string) => { try { return readFileSync(path.join(cwd, p), 'utf8'); } catch { return ''; } };
      let ok = true; let out = '';
      if (args[1] === 'test' && read('tests/froc-prova-a01.test.js') && !read('src/soma.js').includes('a + b')) { ok = false; out = 'not ok 1 - A01: soma soma\n  AssertionError: 5 !== -1'; }
      if (args[1] === 'typecheck' && read('tests/froc-prova-a01.test.js').includes('tipo-errado')) return { exitCode: 2, stdout: Buffer.from("tests/froc-prova-a01.test.js(1,1): error TS2304: Cannot find name 'tipo-errado'."), stderr: Buffer.from(''), startedAt: '', completedAt: '', durationMs: 1 };
      // Teste que trava o comportamento atual: quebra se a correção mexer além do defeito (ex.: Math.abs).
      if (args[1] === 'test' && read('tests/froc-prova-trava-a01.test.js') && read('src/soma.js').includes('Math.abs')) { ok = false; out += '\nnot ok 2 - TRAVA-A01: negativos continuam negativos'; }
      if (args[1] === 'build') ok = read('src/build.txt').startsWith('ok');
      // Como o vitest real: resumo das falhas no stdout e muito aviso no stderr.
      return { exitCode: ok ? 0 : 1, stdout: Buffer.from(out), stderr: Buffer.from(options.noisyStderr ? '⚠️ Firebase não configurado\n'.repeat(2000) : ''), startedAt: '', completedAt: '', durationMs: 1 };
    };
    const answer = (obj: any) => ({ candidates: [{ finishReason: 'STOP' }], text: JSON.stringify(obj) });
    const generateContent = async (request: any) => {
      prompts.push(request);
      const sys = String(request.config.systemInstruction);
      if (sys.includes('comite de auditoria')) return answer({ summary: 'Dois achados.', findings });
      if (sys.includes('CARACTERIZACAO')) return answer({ summary: 'trava', files: [{ findingId: 'A01', path: 'tests/froc-prova-trava-a01.test.js', content: "test('TRAVA-A01: negativos', () => expect(soma(-1, -1)).toBe(-2));" }] });
      if (sys.includes('engenheiro de testes') && options.firstProofBreaksTypecheck && proofCalls++ === 0) return answer({ summary: 'provas', files: [
        { findingId: 'A01', path: 'tests/froc-prova-a01.test.js', content: "tipo-errado; test('A01: soma soma', () => expect(soma(2, 3)).toBe(5));" }] });
      if (sys.includes('engenheiro de testes')) return answer({ summary: 'provas', files: options.proofs ?? [
        { findingId: 'A01', path: 'tests/froc-prova-a01.test.js', content: "test('A01: soma soma', () => expect(soma(2, 3)).toBe(5));" },
        { findingId: 'A02', path: 'tests/froc-prova-a02.test.js', content: "test('A02: recibo', () => expect(abre()).toBe(1));" }] });
      if (sys.includes('engenheiro principal')) return answer({ summary: 'corrige a soma', files: (options.fix ?? [{ path: 'src/soma.js', content: 'export const soma = (a, b) => a + b;\n' }]).map(f => ({ ...f, findingId: 'A01' })) });
      if (sys.includes('revisor independente')) return answer({ files: [{ path: 'src/soma.js', verdict: options.review ?? 'aprovar', reason: options.review === 'rejeitar' ? 'muda o comportamento além do defeito' : 'corrige exatamente o defeito' }] });
      throw new Error('pedido inesperado');
    };
    let browserRuns = 0;
    const browserCheck = async ({ root }: any) => {
      browserRuns++;
      const fixed = readFileSync(path.join(root, 'src/soma.js'), 'utf8').includes('a + b');
      return { applicable: true, pages: [{ path: '/', errors: fixed && options.browserAfterError ? [options.browserAfterError] : [] }] };
    };
    const externalReviewer = options.externalReviewer ? async (input: any) => ({ files: input.changes.map((c: any) => ({ path: c.path, verdict: 'aprovar', reason: 'ok pelo Claude' })) }) : undefined;
    return { calls, events, prompts, browserRuns: () => browserRuns, deps: { runner, generateContent, browserCheck, externalReviewer, externalReviewerName: 'Claude (Anthropic)',
      emit: (e: any) => events.push(e), ownership: async () => undefined, fileOwnership: async () => undefined, cleanup: async () => 0, wait: async () => undefined, model: 'gemini-test' } };
  }
  const request = () => ({ auditId: 'audit12345', nonce: 'n'.repeat(24), source: { type: 'zip', zipBase64: project().toString('base64'), fileName: 'demo.zip' } });

  it('prova o defeito com teste, corrige, passa no revisor e NÃO mexe no que não provou', async () => {
    const { calls, events, prompts, deps: d } = deps();
    const result = await runExternalAudit(request(), d);
    expect(result.proven.map((f: any) => f.id)).toEqual(['A01']);
    expect(result.undecided.map((f: any) => [f.id, f.reason])).toEqual([['A02', 'o teste passou: o defeito não apareceu (pode não ser defeito)']]);
    expect(result.files.map((f: any) => f.path).sort()).toEqual(['src/soma.js', 'tests/froc-prova-a01.test.js', 'tests/froc-prova-trava-a01.test.js']);
    expect(result.lockTests).toEqual(['tests/froc-prova-trava-a01.test.js']);
    expect(result.files.some((f: any) => f.path === 'src/recibo.js')).toBe(false);
    expect(result.verified).toBe(true);
    expect(events.map(e => e.type)).toEqual(['source', 'checks_before', 'browser_before', 'findings', 'proof_start', 'proof', 'lock', 'round', 'review']);
    // 5 especialistas responderam os mesmos 2 achados: sem duplicados.
    expect(prompts.filter(p => String(p.config.systemInstruction).includes('comite de auditoria')).length).toBe(5);
    expect(result.findings).toHaveLength(2);
    expect(events.find(e => e.type === 'review').reviewer).toBe('Gemini');
    expect(result.report).toContain('### Precisa da sua decisão (1)');
    // As regras do dono vão em todos os pedidos e o projeto roda sempre isolado, sem variáveis herdadas.
    expect(prompts.every(p => JSON.parse(p.contents[0].text).rules?.dono?.length > 0)).toBe(true);
    expect(calls.every(c => c.isolated === true)).toBe(true);
    expect(calls.filter(c => c.command === 'npm').every(c => Object.keys(c.extraEnv).length === 0)).toBe(true);
  });

  it('acha o teste que falhou mesmo com muito aviso no stderr (como o vitest do frocia2)', async () => {
    const { deps: d } = deps({ noisyStderr: true });
    const result = await runExternalAudit(request(), d);
    expect(result.proven.map((f: any) => f.id)).toEqual(['A01']);
  });

  it('teste-prova que não compila volta para a IA consertar o teste, e aí prova o defeito', async () => {
    const { events, prompts, deps: d } = deps({ firstProofBreaksTypecheck: true });
    const result = await runExternalAudit(request(), d);
    expect(result.proven.map((f: any) => f.id)).toEqual(['A01']);
    const proofPrompts = prompts.filter(p => String(p.config.systemInstruction).startsWith('Voce e o engenheiro de testes') && !String(p.config.systemInstruction).includes('CARACTERIZACAO'));
    expect(proofPrompts).toHaveLength(2);
    expect(JSON.parse(proofPrompts[1].contents[0].text).feedback.erros).toContain("tests/froc-prova-a01.test.js(1,1): error TS2304");
    expect(events.find(e => e.type === 'proof').unproven.find((f: any) => f.id === 'A02').reason).toMatch(/o teste passou/);
  });

  it('revisor rejeita: desfaz a correção e não entrega nada', async () => {
    const { events, deps: d } = deps({ review: 'rejeitar' });
    const result = await runExternalAudit(request(), d);
    expect(result.files).toEqual([]);
    expect(result.proven).toEqual([]);
    expect(result.undecided.find((f: any) => f.id === 'A01')?.reason).toMatch(/revisor rejeitou a correção: muda o comportamento/);
    expect(events.find(e => e.type === 'review')?.rejected[0].path).toBe('src/soma.js');
  });

  it('correção que não faz o teste-prova passar é desfeita e o defeito fica para decisão', async () => {
    const { deps: d } = deps({ fix: [{ path: 'src/soma.js', content: 'export const soma = (a, b) => a * b;\n' }, { path: 'src/build.txt', content: 'fora dos arquivos permitidos\n' }] });
    const result = await runExternalAudit(request(), d);
    expect(result.files).toEqual([]);
    expect(result.undecided.find((f: any) => f.id === 'A01')?.reason).toBe('provado, mas a correção automática não passou nos testes');
  });

  it('correção que muda comportamento além do defeito quebra o teste de trava e é desfeita', async () => {
    const { deps: d } = deps({ fix: [{ path: 'src/soma.js', content: 'export const soma = (a, b) => Math.abs(a + b);\n' }] });
    const result = await runExternalAudit(request(), d);
    expect(result.files).toEqual([]);
    expect(result.undecided.find((f: any) => f.id === 'A01')?.reason).toBe('provado, mas a correção automática não passou nos testes');
  });

  it('erro novo no navegador depois da correção desfaz a correção', async () => {
    const { deps: d, browserRuns } = deps({ browserAfterError: 'erro na página: recibo quebrou' });
    const result = await runExternalAudit(request(), d);
    expect(result.files).toEqual([]);
    expect(result.rounds[0].message).toMatch(/erro novo no navegador \(\/: erro na página: recibo quebrou\)/);
    expect(browserRuns()).toBeGreaterThan(1);
  });

  it('com revisor de outra empresa configurado, é ele quem revisa', async () => {
    const { events, deps: d } = deps({ externalReviewer: true });
    const result = await runExternalAudit(request(), d);
    expect(result.proven.map((f: any) => f.id)).toEqual(['A01']);
    expect(events.find(e => e.type === 'review').reviewer).toBe('Claude (Anthropic)');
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
    expect((await ctx.service.liveState('admin1', 'conv1')).active).toBe(false);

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
