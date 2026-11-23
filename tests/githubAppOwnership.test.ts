import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ docs: new Map<string, Record<string, unknown>>(), queryResult: [] as Record<string, unknown>[] }));

vi.mock('../server/lib/firebaseAdmin.js', () => ({
  adminApp: undefined,
  adminAuth: undefined,
  getMediaStorageBucket: async () => { throw new Error('sem storage no teste'); },
  hasFullServiceAccountCredentials: () => true,
  isFirebaseAdminConfigured: () => true,
  adminDb: {
    collection: (name: string) => ({
      doc: (id: string) => ({
        get: async () => {
          const data = store.docs.get(`${name}/${id}`);
          return { exists: Boolean(data), data: () => data };
        },
      }),
      where: () => ({ where: () => ({ limit: () => ({
        get: async () => ({ docs: store.queryResult.map((data) => ({ data: () => data })) }),
      }) }) }),
    }),
  },
}));

import { GithubAppService, isFrocWriteBranch } from '../server/services/githubAppService.js';
import { verifyState } from '../server/routes/githubAppRoutes.js';

const connection = {
  id: 'c', userId: 'u', tenantId: 'user:u', projectId: 'p', installationId: 5196868,
  owner: 'owner', repository: 'repo', repositoryId: 1, permissions: { contents: 'write' },
  installationVerified: true, createdAt: '', updatedAt: '',
};

afterEach(() => {
  store.docs.clear();
  store.queryResult = [];
  vi.unstubAllGlobals();
  delete process.env.GITHUB_APP_STATE_SECRET;
});

describe('GitHub App: posse da instalação', () => {
  it('recusa usuário comum que não comprovou ser dono da instalação', async () => {
    await expect(GithubAppService.assertInstallationAccess({ uid: 'invasor', role: 'user' }, 5196868))
      .rejects.toMatchObject({ code: 'github_installation_not_owned', status: 403 });
  });

  it('recusa quando a instalação foi comprovada por outro usuário', async () => {
    store.docs.set('github_installation_claims/5196868', { userId: 'dono' });
    await expect(GithubAppService.assertInstallationAccess({ uid: 'invasor', role: 'user' }, 5196868))
      .rejects.toMatchObject({ code: 'github_installation_not_owned' });
  });

  it('aceita o dono comprovado e o admin', async () => {
    store.docs.set('github_installation_claims/5196868', { userId: 'dono' });
    await expect(GithubAppService.assertInstallationAccess({ uid: 'dono', role: 'user' }, 5196868)).resolves.toBeUndefined();
    await expect(GithubAppService.assertInstallationAccess({ uid: 'admin', role: 'admin' }, 1)).resolves.toBeUndefined();
  });

  it('conectar projeto ao repositório de outra pessoa falha antes de qualquer chamada ao GitHub', async () => {
    store.docs.set('projects/p', { userId: 'invasor' });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(GithubAppService.connectProject({
      userId: 'invasor', tenantId: 'user:invasor', projectId: 'p', installationId: 5196868,
      owner: 'brasilportalvip-png', repository: 'frocia2', role: 'user',
    })).rejects.toMatchObject({ code: 'github_installation_not_owned' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('conexões antigas sem prova de posse deixam de valer', async () => {
    store.queryResult = [{ ...connection, installationVerified: undefined }];
    await expect(GithubAppService.getProjectConnection('u', 'user:u', 'p'))
      .rejects.toMatchObject({ code: 'github_connection_needs_reauthorization' });
    store.queryResult = [connection];
    await expect(GithubAppService.getProjectConnection('u', 'user:u', 'p')).resolves.toMatchObject({ id: 'c' });
  });
});

describe('GitHub App: main protegida', () => {
  it('só aceita branches froc/*', () => {
    expect(isFrocWriteBranch('froc/correcao-1')).toBe(true);
    for (const branch of ['main', 'master', 'feature/x', 'froc/', 'froc/../main', 'froc/a.lock', 'froc/a b']) {
      expect(isFrocWriteBranch(branch)).toBe(false);
    }
  });

  it('commit direto na main é recusado sem chamar o GitHub', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(GithubAppService.commitFile(connection, {
      branch: 'main', path: 'index.html', content: 'x', message: 'teste', humanConfirmed: true,
    })).rejects.toMatchObject({ code: 'github_protected_branch', status: 403 });
    await expect(GithubAppService.createBranch(connection, 'a'.repeat(40), 'main', true))
      .rejects.toMatchObject({ code: 'github_protected_branch' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('GitHub App: state assinado', () => {
  function sign(payload: object, secret: string) {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${body}.${crypto.createHmac('sha256', secret).update(body).digest('base64url')}`;
  }

  it('aceita somente state do mesmo usuário, válido e dentro do prazo', () => {
    const secret = 's'.repeat(40);
    process.env.GITHUB_APP_STATE_SECRET = secret;
    const now = Date.now();
    expect(verifyState(sign({ uid: 'u', exp: now + 1000 }, secret), 'u', now)).toBe(true);
    expect(verifyState(sign({ uid: 'u', exp: now + 1000 }, secret), 'outro', now)).toBe(false);
    expect(verifyState(sign({ uid: 'u', exp: now - 1 }, secret), 'u', now)).toBe(false);
    expect(verifyState(sign({ uid: 'u', exp: now + 1000 }, 'x'.repeat(40)), 'u', now)).toBe(false);
    expect(verifyState('lixo', 'u', now)).toBe(false);
  });
});
