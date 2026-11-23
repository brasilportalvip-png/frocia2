import { afterEach, describe, expect, it, vi } from 'vitest';
import { unzipSync } from 'fflate';
import {
  buildApplyCmd,
  buildCorrectionPackage,
  checkSyntax,
  detectChecks,
  editCodeWorkspace,
  findPackageJson,
  isEditableCodePath,
  isSafeRepoPath,
  openCodeWorkspace,
  parseCodeEditPlan,
  parseGithubCodeUrl,
  sanitizeCodeOverrides,
} from '../server/services/codeWorkspaceService';
import { extractGithubCodeRequest } from '../src/services/githubImportIntent';

const SHA = 'a'.repeat(40);
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('links do GitHub no Modo Engenharia', () => {
  it('entende repositório, pasta (tree) e arquivo (blob)', () => {
    expect(parseGithubCodeUrl('https://github.com/dono/repo')).toMatchObject({ owner: 'dono', repository: 'repo', kind: 'repo', refAndPath: [] });
    expect(parseGithubCodeUrl('https://github.com/dono/repo.git')).toMatchObject({ repository: 'repo' });
    expect(parseGithubCodeUrl('https://github.com/dono/repo/tree/feature/x/src/lib')).toMatchObject({ kind: 'tree', refAndPath: ['feature', 'x', 'src', 'lib'] });
    expect(parseGithubCodeUrl('https://github.com/dono/repo/blob/main/src/app.ts')).toMatchObject({ kind: 'blob', refAndPath: ['main', 'src', 'app.ts'] });
    expect(parseGithubCodeUrl('https://github.com/dono/repo/issues/3')).toMatchObject({ kind: 'repo' });
  });

  it('recusa outros domínios, http e caminhos com ..', () => {
    expect(() => parseGithubCodeUrl('https://gitlab.com/dono/repo')).toThrow();
    expect(() => parseGithubCodeUrl('http://github.com/dono/repo')).toThrow();
    expect(() => parseGithubCodeUrl('https://github.com/dono')).toThrow();
    // O próprio URL normaliza "..": nunca sobra um segmento que suba de pasta.
    expect(parseGithubCodeUrl('https://github.com/dono/repo/tree/main/../x').refAndPath).not.toContain('..');
    expect(parseGithubCodeUrl('https://github.com/dono/repo/tree/main/%2E%2E/x').refAndPath).not.toContain('..');
  });

  it('o chat reconhece pedidos de correção e links de pasta, mas não perguntas', () => {
    expect(extractGithubCodeRequest('corrija o bug de login em https://github.com/dono/repo')).toBe('https://github.com/dono/repo');
    expect(extractGithubCodeRequest('olha https://github.com/dono/repo/tree/main/src.')).toBe('https://github.com/dono/repo/tree/main/src');
    expect(extractGithubCodeRequest('abra o código de https://github.com/dono/repo')).toBe('https://github.com/dono/repo');
    expect(extractGithubCodeRequest('como corrigir https://github.com/dono/repo?')).toBeNull();
    expect(extractGithubCodeRequest('importe https://github.com/dono/repo')).toBeNull();
    // Comportamento antigo preservado: pedido de importar link de pasta continua no importador.
    expect(extractGithubCodeRequest('Traga https://github.com/dono/repo/tree/main/src para mim.')).toBeNull();
    expect(extractGithubCodeRequest('importe e corrija https://github.com/dono/repo')).toBe('https://github.com/dono/repo');
    expect(extractGithubCodeRequest('analise a segurança de https://github.com/dono/repo')).toBeNull();
  });
});

describe('caminhos seguros', () => {
  it('bloqueia segredos, .git, .., nomes reservados do Windows e caracteres perigosos para o CMD', () => {
    for (const bad of ['.env', 'config/.env.local', '.git/config', '../x.ts', 'a/../b.ts', 'id_rsa', 'server.pem', 'src/a&b.ts', 'src/100%.ts', 'src/a"b.ts', 'con.ts', 'src/aux/x.ts', 'a!b.ts', 'src/a^b.ts']) {
      expect(isSafeRepoPath(bad)).toBe(false);
    }
    for (const good of ['src/app.ts', 'docs/Guia (v2).md', 'packages/@scope/x/index.js', 'README.md']) {
      expect(isSafeRepoPath(good)).toBe(true);
    }
  });

  it('lockfiles e binários não são editáveis; código e configs sim', () => {
    expect(isEditableCodePath('package-lock.json')).toBe(false);
    expect(isEditableCodePath('pnpm-lock.yaml')).toBe(false);
    expect(isEditableCodePath('assets/logo.png')).toBe(false);
    expect(isEditableCodePath('package.json')).toBe(true);
    expect(isEditableCodePath('server/main.py')).toBe(true);
    expect(isEditableCodePath('Dockerfile')).toBe(true);
    expect(isEditableCodePath('.github/workflows/ci.yml')).toBe(true);
  });

  it('descarta alterações vindas do navegador com caminhos proibidos', () => {
    expect(sanitizeCodeOverrides({ 'src/a.ts': 'ok', '.env': 'SEGREDO=1', '../x.ts': 'x', 'package-lock.json': '{}' })).toEqual({ 'src/a.ts': 'ok' });
  });
});

describe('checagem de sintaxe', () => {
  it('acha erro de sintaxe em TS/TSX/JS e JSON e aceita código válido', async () => {
    expect(await checkSyntax('src/a.ts', 'export const a: number = 1;')).toEqual([]);
    expect((await checkSyntax('src/a.ts', 'export const a = {;')).length).toBeGreaterThan(0);
    expect(await checkSyntax('src/A.tsx', 'export const A = () => <div className="x">oi</div>;')).toEqual([]);
    expect((await checkSyntax('src/A.tsx', 'export const A = () => <div>oi</span>;')).length).toBeGreaterThan(0);
    expect((await checkSyntax('package.json', '{"name": }')).length).toBeGreaterThan(0);
    expect(await checkSyntax('tsconfig.json', '{ // comentário\n "compilerOptions": {} }')).toEqual([]);
    expect(await checkSyntax('main.py', 'def x(:')).toEqual([]);
  });
});

describe('plano da IA', () => {
  it('recusa arquivo proibido e aceita remoções válidas', () => {
    expect(() => parseCodeEditPlan({ files: [{ path: '.env', content: 'x' }] })).toThrow(/não permitido/);
    expect(parseCodeEditPlan({ explanation: 'ok', files: [], delete: ['src/old.ts', '../x'] })).toEqual({ explanation: 'ok', files: [], delete: ['src/old.ts'] });
    expect(() => parseCodeEditPlan({ files: [], delete: [] })).toThrow();
  });
});

describe('abrir repositório', () => {
  it('separa branch com barra da pasta e lista só a pasta pedida', async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      const href = String(url);
      if (href.endsWith('/repos/dono/repo')) return json({ default_branch: 'main', private: false, full_name: 'dono/repo' });
      if (href.endsWith('/commits/feature')) return new Response('not found', { status: 404 });
      if (href.endsWith('/commits/feature/x')) return new Response(SHA, { status: 200 });
      if (href.includes(`/git/trees/${SHA}`)) {
        return json({ truncated: false, tree: [
          { path: 'package.json', type: 'blob', size: 50 },
          { path: 'src/lib/a.ts', type: 'blob', size: 10 },
          { path: 'src/lib/logo.png', type: 'blob', size: 10 },
          { path: 'src/other.ts', type: 'blob', size: 10 },
          { path: '.env', type: 'blob', size: 10 },
          { path: 'node_modules/x/index.js', type: 'blob', size: 10 },
          { path: 'src', type: 'tree' },
        ] });
      }
      return new Response('?', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const ws = await openCodeWorkspace('https://github.com/dono/repo/tree/feature/x/src/lib');
    expect(ws).toMatchObject({ ref: 'feature/x', commitSha: SHA, subpath: 'src/lib', defaultBranch: 'main' });
    expect(ws.files.map((file) => file.path)).toEqual(['src/lib/a.ts', 'src/lib/logo.png']);
    expect(ws.files.find((file) => file.path === 'src/lib/logo.png')?.editable).toBe(false);
  });

  it('recusa repositório privado', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ default_branch: 'main', private: true })));
    await expect(openCodeWorkspace('https://github.com/dono/privado')).rejects.toMatchObject({ code: 'private_repository' });
  });
});

describe('correção pela IA', () => {
  function stubTree(paths: string[], sha = SHA) {
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      if (String(url).includes(`/git/trees/${sha}`)) {
        return json({ tree: paths.map((path) => ({ path, type: 'blob', size: 100 })) });
      }
      return new Response('?', { status: 500 });
    }));
  }

  it('refaz quando a sintaxe quebra, devolve segredos ao lugar e só aceita depois da revisão', async () => {
    const sha = 'b'.repeat(40);
    stubTree(['src/config.ts', 'src/login.ts', 'README.md'], sha);
    const files: Record<string, string> = {
      'src/config.ts': 'export const key = "AIzaSyA1234567890abcdefghijklmnopqrstuv";\nexport const x = 1;\n',
      'src/login.ts': 'export function login(email: string) { return email; }\n',
      'README.md': '# demo',
    };
    const prompts: string[] = [];
    const answers = [
      JSON.stringify({ explanation: 'quebrado', files: [{ path: 'src/login.ts', content: 'export function login( {' }] }),
      JSON.stringify({ explanation: 'Normaliza o e-mail.', files: [
        { path: 'src/login.ts', content: 'export function login(email: string) { return email.trim().toLowerCase(); }\n' },
        { path: 'src/config.ts', content: 'export const key = "[segredo-oculto-1]";\nexport const x = 2;\n' },
      ] }),
      JSON.stringify({ approved: true, issues: [] }),
    ];
    const askAi = vi.fn(async ({ user }: { system: string; user: string }) => {
      prompts.push(user);
      return answers.shift() || '{}';
    });
    const result = await editCodeWorkspace(
      { owner: 'dono', repository: 'repo', commitSha: sha, subpath: '', instruction: 'login falha com e-mail em maiúsculas (login e config)', overrides: {}, deletions: [] },
      askAi,
      async (path) => files[path]
    );
    expect(result.attempts).toBe(2);
    expect(prompts[1]).toContain('checagem automática');
    expect(prompts[0]).not.toContain('AIzaSyA1234567890');
    expect(result.overrides['src/config.ts']).toContain('AIzaSyA1234567890abcdefghijklmnopqrstuv');
    expect(result.overrides['src/login.ts']).toContain('toLowerCase');
    expect(result.reviewNotes).toEqual([]);
  });

  it('não aceita reescrever arquivo que a IA não leu', async () => {
    const sha = 'c'.repeat(40);
    stubTree(['src/a.ts', 'src/b.ts'], sha);
    const askAi = vi.fn(async () => JSON.stringify({ explanation: 'x', files: [{ path: 'src/b.ts', content: 'export const b = 2;' }] }));
    await expect(editCodeWorkspace(
      { owner: 'dono', repository: 'repo', commitSha: sha, subpath: '', instruction: 'ajuste o arquivo a.ts', overrides: {}, deletions: [] },
      askAi,
      async (path) => (path === 'src/a.ts' ? 'export const a = 1;' : (() => { throw new Error('não lido'); })())
    )).rejects.toMatchObject({ code: 'code_edit_rejected' });
    expect(askAi).toHaveBeenCalledTimes(3);
  });
});

describe('pacote de correção', () => {
  it('detecta as verificações do package.json e ignora o test padrão do npm init', () => {
    expect(detectChecks(JSON.stringify({ scripts: { typecheck: 'tsc', test: 'vitest run', build: 'vite build' } }))).toEqual(['typecheck', 'test', 'build']);
    expect(detectChecks(JSON.stringify({ scripts: { lint: 'eslint .', test: 'echo "Error: no test specified" && exit 1' } }))).toEqual(['lint']);
    expect(detectChecks('{inválido')).toEqual([]);
  });

  it('acha o package.json mais próximo da pasta aberta e o gerenciador', () => {
    const files = ['package.json', 'package-lock.json', 'apps/web/package.json', 'apps/web/pnpm-lock.yaml'].map((path) => ({ path, size: 1, editable: true }));
    expect(findPackageJson(files, 'apps/web/src')).toEqual({ dir: 'apps/web', lockfile: 'pnpm' });
    expect(findPackageJson(files, 'docs')).toEqual({ dir: '', lockfile: 'npm' });
    expect(findPackageJson([], '')).toBeNull();
  });

  it('gera ZIP com arquivos, remoções, mensagem e CMD em CRLF que nunca mexe na main', () => {
    const pack = buildCorrectionPackage({
      owner: 'dono', repository: 'repo', commitSha: SHA, baseBranch: 'main',
      overrides: { 'src/login.ts': 'export const ok = true;\n', 'package.json': '{"scripts":{"test":"vitest run","build":"vite build"}}' },
      deletions: ['src/old.ts'],
      notes: ['Normaliza o e-mail no login.'],
      packageJson: { dir: '', content: '{}', lockfile: 'npm' },
      now: new Date('2026-11-23T10:20:30Z'),
    });
    expect(pack.branch).toBe('froc/correcao-20261123-102030');
    expect(pack.checks).toEqual(['test', 'build']);
    const entries = unzipSync(pack.zip);
    expect(text(entries['arquivos/src/login.ts'])).toBe('export const ok = true;\n');
    expect(text(entries['REMOVER.txt'])).toContain('src/old.ts');
    expect(text(entries['MENSAGEM_COMMIT.txt'])).toContain('fix: Normaliza o e-mail no login.');
    const cmd = text(entries['APLICAR_E_ABRIR_PR.cmd']);
    expect(cmd).toContain('\r\n');
    expect(cmd.replace(/\r\n/g, '')).not.toContain('\n');
    expect(cmd).toContain(`git checkout -q -b "%FROC_BRANCH%" "%FROC_BASE_SHA%"`);
    expect(cmd).toContain('set "FROC_BRANCH=froc/correcao-20261123-102030"');
    // package.json mudou: npm install (atualiza o lockfile) em vez de npm ci, e o lockfile entra no commit.
    expect(cmd).toContain('call npm install --no-audit --no-fund');
    expect(cmd).toContain('git add -- "package-lock.json"');
    expect(cmd).toContain('call npm run test');
    expect(cmd).toContain('compare/main...froc/correcao-20261123-102030?expand=1');
    expect(cmd).not.toMatch(/git push[^\r\n]*\bmain\b/);
    expect(cmd).not.toMatch(/git push[^\r\n]*--force/);
    expect(/[^\x09\x0A\x0D\x20-\x7E]/.test(cmd)).toBe(false);
  });

  it('sem alterações não gera pacote; valores perigosos no CMD são recusados', () => {
    expect(() => buildCorrectionPackage({ owner: 'dono', repository: 'repo', commitSha: SHA, baseBranch: 'main', overrides: {}, deletions: [], notes: [] }))
      .toThrow(/Ainda não há alterações/);
    expect(() => buildApplyCmd({
      owner: 'dono&calc', repository: 'repo', commitSha: SHA, baseBranch: 'main', branch: 'froc/x',
      hasDeletions: false, checkDir: '', installCommand: null, checks: [], packageJsonChanged: false,
    })).toThrow();
  });
});
