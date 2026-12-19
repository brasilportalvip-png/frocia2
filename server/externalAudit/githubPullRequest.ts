import { GithubAppService } from '../services/githubAppService.js';

/**
 * Abre o Pull Request da auditoria direto pela API do GitHub (sem git local):
 * blobs → árvore → commit sobre a versão auditada → branch → PR.
 */
export type GithubApi = (method: string, path: string, body?: unknown) => Promise<{ status: number; json: any }>;

export class GithubAccessError extends Error {
  constructor(message: string, public installUrl: string | null = null) {
    super(message);
    this.name = 'GithubAccessError';
  }
}

export function githubApi(token: string, fetcher: typeof fetch = fetch): GithubApi {
  return async (method, path, body) => {
    const response = await fetcher(`https://api.github.com${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}), Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'froc-ia-external-audit', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { message: text.slice(0, 300) }; }
    return { status: response.status, json };
  };
}

const repoPath = (owner: string, repo: string) => `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

async function must(api: GithubApi, method: string, path: string, body?: unknown, ok: number[] = [200, 201]) {
  const res = await api(method, path, body);
  if (!ok.includes(res.status)) {
    const detail = typeof res.json?.message === 'string' ? res.json.message.slice(0, 200) : '';
    throw new Error(`GitHub respondeu HTTP ${res.status} em ${method} ${path.replace(/\?.*$/, '')}${detail ? `: ${detail}` : ''}`);
  }
  return res.json;
}

export interface AuditPullRequestInput {
  owner: string;
  repo: string;
  baseSha: string | null;
  branch: string;
  files: Array<{ path: string; content: string }>;
  commitMessage: string;
  title: string;
  body: string;
}

export async function openAuditPullRequest(api: GithubApi, input: AuditPullRequestInput): Promise<{ number: number; url: string; baseBranch: string; headSha: string }> {
  if (!input.files.length) throw new Error('Sem arquivos para o Pull Request.');
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(input.branch) || input.branch.includes('..')) throw new Error('Nome de branch inválido.');
  if (input.baseSha && !/^[a-f0-9]{40}$/.test(input.baseSha)) throw new Error('Commit base inválido.');
  const base = repoPath(input.owner, input.repo);
  const repository = await must(api, 'GET', base);
  const baseBranch = String(repository.default_branch || 'main');
  let baseSha = input.baseSha;
  if (baseSha) {
    const probe = await api('GET', `${base}/git/commits/${baseSha}`);
    if (probe.status !== 200) baseSha = null; // a versão auditada sumiu (force-push): usa a atual
  }
  if (!baseSha) baseSha = String((await must(api, 'GET', `${base}/git/ref/heads/${encodeURIComponent(baseBranch)}`)).object.sha);
  const baseCommit = await must(api, 'GET', `${base}/git/commits/${baseSha}`);
  const baseTree = String(baseCommit.tree.sha);
  // Preserva o modo dos arquivos existentes (ex.: scripts executáveis).
  const modes = new Map<string, string>();
  const tree = await api('GET', `${base}/git/trees/${baseTree}?recursive=1`);
  if (tree.status === 200 && Array.isArray(tree.json?.tree)) for (const entry of tree.json.tree) if (entry.type === 'blob') modes.set(entry.path, entry.mode);
  const entries = [];
  for (const file of input.files) {
    const blob = await must(api, 'POST', `${base}/git/blobs`, { content: Buffer.from(file.content, 'utf8').toString('base64'), encoding: 'base64' });
    const mode = modes.get(file.path);
    entries.push({ path: file.path, mode: mode === '100755' ? '100755' : '100644', type: 'blob', sha: blob.sha });
  }
  const newTree = await must(api, 'POST', `${base}/git/trees`, { base_tree: baseTree, tree: entries });
  const commit = await must(api, 'POST', `${base}/git/commits`, { message: input.commitMessage, tree: newTree.sha, parents: [baseSha] });
  const created = await api('POST', `${base}/git/refs`, { ref: `refs/heads/${input.branch}`, sha: commit.sha });
  if (created.status === 422) await must(api, 'PATCH', `${base}/git/refs/heads/${input.branch}`, { sha: commit.sha, force: true });
  else if (created.status !== 201) throw new Error(`GitHub respondeu HTTP ${created.status} ao criar a branch ${input.branch}.`);
  const open = await must(api, 'GET', `${base}/pulls?state=open&head=${encodeURIComponent(`${input.owner}:${input.branch}`)}`);
  if (Array.isArray(open) && open[0]) return { number: Number(open[0].number), url: String(open[0].html_url), baseBranch, headSha: String(commit.sha) };
  const pr = await must(api, 'POST', `${base}/pulls`, { title: input.title.slice(0, 200), head: input.branch, base: baseBranch, body: input.body.slice(0, 60_000) });
  return { number: Number(pr.number), url: String(pr.html_url), baseBranch, headSha: String(commit.sha) };
}

export interface BranchPullRequestState {
  status: 'merged' | 'open' | 'closed' | 'not_found';
  number: number | null;
  url: string | null;
  mergedAt: string | null;
  mergeCommitSha: string | null;
  baseBranch: string | null;
}

export async function branchPullRequestState(api: GithubApi, owner: string, repo: string, branch: string): Promise<BranchPullRequestState> {
  const list = await must(api, 'GET', `${repoPath(owner, repo)}/pulls?state=all&per_page=10&head=${encodeURIComponent(`${owner}:${branch}`)}`);
  const pulls = Array.isArray(list) ? list.filter((p: any) => p?.head?.ref === branch) : [];
  const pick = pulls.find((p: any) => p.merged_at) || pulls.find((p: any) => p.state === 'open') || pulls[0];
  if (!pick) return { status: 'not_found', number: null, url: null, mergedAt: null, mergeCommitSha: null, baseBranch: null };
  return {
    status: pick.merged_at ? 'merged' : pick.state === 'open' ? 'open' : 'closed',
    number: Number(pick.number), url: String(pick.html_url || ''), mergedAt: pick.merged_at ? String(pick.merged_at) : null,
    mergeCommitSha: pick.merge_commit_sha ? String(pick.merge_commit_sha) : null, baseBranch: pick.base?.ref ? String(pick.base.ref) : null,
  };
}

/**
 * Credencial com escrita no repositório auditado: primeiro o GitHub App do Froc IA
 * (instalação naquele repositório), depois um token configurado no ambiente.
 */
/**
 * Repositório PRIVADO: o executor isolado não tem senha e não consegue clonar. Quem tem a credencial
 * (GitHub App do Froc IA ou token) baixa o projeto aqui fora e entrega ao executor como ZIP, com o commit
 * exato. A credencial nunca entra no executor nem no projeto. Devolve null se não houver credencial/acesso.
 */
export async function downloadRepositoryZip(owner: string, repo: string, ref: string | null, fetcher: typeof fetch = fetch,
  maxBytes = 24 * 1024 * 1024): Promise<{ zip: Buffer; sha: string } | null> {
  const token = await repositoryReadToken(owner, repo, fetcher);
  if (!token) return null;
  const api = githubApi(token, fetcher);
  const commit = await api('GET', `${repoPath(owner, repo)}/commits/${encodeURIComponent(ref || 'HEAD')}`);
  const sha = typeof commit.json?.sha === 'string' && /^[a-f0-9]{40}$/.test(commit.json.sha) ? commit.json.sha : null;
  if (commit.status !== 200 || !sha) return null;
  const response = await fetcher(`https://api.github.com${repoPath(owner, repo)}/zipball/${sha}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'froc-ia-external-audit' },
    redirect: 'follow', signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) return null;
  const length = Number(response.headers.get('content-length') || 0);
  if (length > maxBytes) throw new Error(`o projeto compactado tem ${Math.round(length / 1048576)} MB (limite ${Math.round(maxBytes / 1048576)} MB)`);
  const zip = Buffer.from(await response.arrayBuffer());
  if (zip.length > maxBytes) throw new Error(`o projeto compactado tem ${Math.round(zip.length / 1048576)} MB (limite ${Math.round(maxBytes / 1048576)} MB)`);
  return { zip, sha };
}

/** Token que consegue LER o repositório (GitHub App instalado nele ou token com acesso). */
async function repositoryReadToken(owner: string, repo: string, fetcher: typeof fetch): Promise<string | null> {
  if (GithubAppService.isConfigured()) {
    try {
      const installation = await GithubAppService.inspectRepositoryInstallation(owner, repo);
      const access = await GithubAppService.installationToken(installation.installationId);
      if (access.permissions.contents === 'read' || access.permissions.contents === 'write') return access.token;
    } catch {
      // sem instalação neste repositório: tenta os tokens abaixo
    }
  }
  for (const name of ['EXTERNAL_AUDIT_GITHUB_TOKEN', 'GITHUB_TOKEN', 'GITHUB_APP_TOKEN']) {
    const token = process.env[name]?.trim();
    if (!token) continue;
    const res = await githubApi(token, fetcher)('GET', repoPath(owner, repo)).catch(() => ({ status: 0, json: null }));
    if (res.status === 200) return token;
  }
  return null;
}

/** Este servidor tem alguma credencial para escrever no GitHub (GitHub App ou token)? */
export function hasWriteCredentialConfigured(): boolean {
  return GithubAppService.isConfigured() || ['EXTERNAL_AUDIT_GITHUB_TOKEN', 'GITHUB_TOKEN', 'GITHUB_APP_TOKEN'].some(name => Boolean(process.env[name]?.trim()));
}

export async function resolveRepositoryWriteApi(owner: string, repo: string, fetcher: typeof fetch = fetch): Promise<GithubApi> {
  const reasons: string[] = [];
  if (GithubAppService.isConfigured()) {
    try {
      const installation = await GithubAppService.inspectRepositoryInstallation(owner, repo);
      const access = await GithubAppService.installationToken(installation.installationId);
      if (access.permissions.contents === 'write' && access.permissions.pull_requests === 'write') return githubApi(access.token, fetcher);
      reasons.push('o GitHub App está instalado, mas sem permissão de escrita em Contents e Pull requests');
    } catch (error) {
      reasons.push(error instanceof Error ? error.message : 'GitHub App sem acesso');
    }
  }
  for (const name of ['EXTERNAL_AUDIT_GITHUB_TOKEN', 'GITHUB_TOKEN', 'GITHUB_APP_TOKEN']) {
    const token = process.env[name]?.trim();
    if (!token) continue;
    const api = githubApi(token, fetcher);
    const res = await api('GET', repoPath(owner, repo)).catch(() => ({ status: 0, json: null }));
    if (res.status === 200 && res.json?.permissions?.push) return api;
  }
  const slug = process.env.GITHUB_APP_SLUG?.trim();
  const installUrl = slug && /^[A-Za-z0-9-]{1,100}$/.test(slug) ? `https://github.com/apps/${slug}/installations/new` : null;
  throw new GithubAccessError(
    `não tenho permissão de escrita em ${owner}/${repo}${reasons.length ? ` (${reasons.join('; ')})` : ''}.` +
      (installUrl ? ` Instale o GitHub App do Froc IA nesse repositório: ${installUrl}` : ' Instale o GitHub App do Froc IA nesse repositório.'),
    installUrl,
  );
}

export interface PullRequestChecks {
  checks: Array<{ name: string; status: string; conclusion: string | null; url: string }>;
  statuses: Array<{ context: string; state: string; url: string | null }>;
  /** Todos terminaram (ou nao ha nenhum). */
  done: boolean;
  failed: string[];
  previewUrl: string | null;
}

/** CI (check-runs) e status (ex.: deploy de preview da Vercel) do commit do PR. */
export async function pullRequestChecks(api: GithubApi, owner: string, repo: string, sha: string): Promise<PullRequestChecks> {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Commit inválido.');
  const base = repoPath(owner, repo);
  const runs = await api('GET', `${base}/commits/${sha}/check-runs?per_page=50`);
  const status = await api('GET', `${base}/commits/${sha}/status`);
  const checks: PullRequestChecks['checks'] = (Array.isArray(runs.json?.check_runs) ? runs.json.check_runs : []).map((c: any) => ({
    name: String(c.name || ''), status: String(c.status || ''), conclusion: c.conclusion ? String(c.conclusion) : null, url: String(c.html_url || c.details_url || ''),
  }));
  const statuses: PullRequestChecks['statuses'] = (Array.isArray(status.json?.statuses) ? status.json.statuses : []).map((c: any) => ({
    context: String(c.context || ''), state: String(c.state || ''), url: c.target_url ? String(c.target_url) : null,
  }));
  const ok = ['success', 'neutral', 'skipped'];
  const failed = [
    ...checks.filter(c => c.status === 'completed' && c.conclusion && !ok.includes(c.conclusion)).map(c => c.name),
    ...statuses.filter(c => c.state === 'failure' || c.state === 'error').map(c => c.context),
  ];
  const done = checks.every(c => c.status === 'completed') && statuses.every(c => c.state !== 'pending');
  const preview = statuses.find(c => /vercel|netlify|preview|deploy/i.test(c.context) && c.state === 'success' && c.url);
  return { checks, statuses, done, failed, previewUrl: preview?.url || null };
}
