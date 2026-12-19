import { normalizeText, type ProjectRef } from '../../shared/projectIntent.js';
import type { DbLike } from './externalAuditService.js';

/**
 * Cadastro dos projetos do administrador (repo no GitHub, site publicado, app Android) e a
 * conferência do site no ar. Com o cadastro, o dono fala só o nome ("no Froc Rota, adicione…").
 */
export const OWNER_PROJECTS = 'owner_projects';
export const PENDING_CHANGES = 'external_audit_pending_changes';
export const PENDING_CHANGE_TTL_MS = 30 * 60_000;

/**
 * Projetos conferidos em 19/12/2026 (repositório público e site no ar). Os que não têm repositório
 * público confirmado entram só com o site: o dono completa com "projeto X: repo https://github.com/...".
 */
export const DEFAULT_PROJECTS: Array<Omit<ProjectRef, 'id'>> = [
  { name: 'Portal Vip Brasil', aliases: ['portal vip', 'portalvip'], owner: 'brasilportalvip-png', repo: 'Portal-Vip-Brasil', siteUrl: 'https://portal-vip-brasil.vercel.app', androidPackage: null },
  { name: 'Froc Rota Turismo', aliases: ['froc rota', 'rota turismo'], owner: 'brasilportalvip-png', repo: 'Froc-Rota-Turismo', siteUrl: 'https://froc-rota-turismo.vercel.app', androidPackage: null },
  { name: 'Froc Sobrenatural', aliases: ['froc sobrenatural caca fantasma', 'caca fantasma', 'sobrenatural'], owner: 'brasilportalvip-png', repo: 'Froc-Sobrenatural-Ca-a-Fantasma', siteUrl: 'https://froc-sobrenatural-ca-a-fantasma.vercel.app', androidPackage: 'com.froc.sobrenatural' },
  { name: 'Froc IA Marketing Engine', aliases: ['froc ia marketing', 'marketing engine', 'froc.ia marketing'], owner: 'brasilportalvip-png', repo: 'Froc.-IA-Marketing-Engine', siteUrl: 'https://froc-ia-marketing-engine.vercel.app', androidPackage: null },
  { name: 'Froc IA', aliases: ['frocia2', 'froc.ia', 'este site', 'o proprio froc ia'], owner: 'brasilportalvip-png', repo: 'frocia2', siteUrl: 'https://frocia2.vercel.app', androidPackage: null },
  { name: 'Froc X', aliases: ['froc x uber', 'frocx'], owner: null, repo: null, siteUrl: 'https://froc-x-uber.vercel.app', androidPackage: null },
  { name: 'Manual Católico', aliases: ['manual catolico', 'irmao teofilo'], owner: null, repo: null, siteUrl: 'https://manual-cat-lico.vercel.app', androidPackage: null },
  { name: 'Oráculos TS', aliases: ['oraculos ts', 'oraculos'], owner: null, repo: null, siteUrl: 'https://oraculos-ts.vercel.app', androidPackage: null },
  { name: 'Exu Responde', aliases: ['exu responde'], owner: null, repo: null, siteUrl: 'https://exu-responde.vercel.app', androidPackage: null },
  { name: 'Maria Padilha', aliases: ['maria padilha rainha das 7 encruzilhadas', 'maria padilha'], owner: null, repo: null, siteUrl: 'https://maria-padilha-rainha-das-7-encruzil.vercel.app', androidPackage: null },
];

export const projectSlug = (name: string) => normalizeText(name).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'projeto';
const docId = (uid: string, slug: string) => `${uid.replace(/[^A-Za-z0-9_-]/g, '_')}__${slug}`;

export class ProjectRegistry {
  constructor(private readonly db: DbLike, private readonly now: () => number = Date.now) {}

  /** Projetos do administrador; na primeira vez, cadastra os projetos conhecidos. */
  async list(uid: string): Promise<ProjectRef[]> {
    const snap = await this.db.collection(OWNER_PROJECTS).where('uid', '==', uid).limit(200).get();
    let docs = snap.docs.map(d => d.data());
    if (!docs.length) {
      for (const p of DEFAULT_PROJECTS) {
        const id = projectSlug(p.name);
        const doc = { ...p, id, uid, active: true, createdAt: this.now(), updatedAt: this.now() };
        await this.db.collection(OWNER_PROJECTS).doc(docId(uid, id)).set(doc);
        docs.push(doc);
      }
    }
    return docs.filter(d => d.active !== false).map(d => ({
      id: d.id, name: d.name, aliases: Array.isArray(d.aliases) ? d.aliases : [], owner: d.owner || null, repo: d.repo || null,
      siteUrl: d.siteUrl || null, androidPackage: d.androidPackage || null,
    })).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  }

  async upsert(uid: string, input: { name: string; owner: string | null; repo: string | null; siteUrl: string | null; androidPackage: string | null }): Promise<ProjectRef> {
    const projects = await this.list(uid);
    const key = normalizeText(input.name);
    const existing = projects.find(p => normalizeText(p.name) === key || p.aliases.some(a => normalizeText(a) === key));
    const id = existing?.id || projectSlug(input.name);
    const merged: ProjectRef = {
      id, name: existing?.name || input.name.trim().slice(0, 60), aliases: existing?.aliases || [],
      owner: input.owner ?? existing?.owner ?? null, repo: input.repo ?? existing?.repo ?? null,
      siteUrl: safeSiteUrl(input.siteUrl) ?? existing?.siteUrl ?? null, androidPackage: input.androidPackage ?? existing?.androidPackage ?? null,
    };
    await this.db.collection(OWNER_PROJECTS).doc(docId(uid, id)).set({ ...merged, uid, active: true, updatedAt: this.now(), createdAt: this.now() }, { merge: true });
    return merged;
  }

  async remove(uid: string, name: string): Promise<ProjectRef | null> {
    const key = normalizeText(name);
    const hit = (await this.list(uid)).find(p => normalizeText(p.name) === key || p.aliases.some(a => normalizeText(a) === key));
    if (!hit) return null;
    await this.db.collection(OWNER_PROJECTS).doc(docId(uid, hit.id)).update({ active: false, updatedAt: this.now() });
    return hit;
  }

  // ---------------------------------------------------------------- pedido esperando confirmação
  private pendingRef(uid: string, conversationId: string) {
    return this.db.collection(PENDING_CHANGES).doc(`${uid}__${conversationId}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 300));
  }

  async savePending(uid: string, conversationId: string, project: ProjectRef, instruction: string): Promise<void> {
    await this.pendingRef(uid, conversationId).set({ uid, conversationId, projectId: project.id, projectName: project.name, owner: project.owner, repo: project.repo, instruction, createdAt: this.now() });
  }

  async takePending(uid: string, conversationId: string): Promise<{ projectName: string; owner: string; repo: string; instruction: string } | null> {
    const ref = this.pendingRef(uid, conversationId);
    const snap = await ref.get();
    if (!snap.exists) return null;
    const data = snap.data();
    await ref.delete();
    if (data.uid !== uid || this.now() - Number(data.createdAt || 0) > PENDING_CHANGE_TTL_MS || !data.owner || !data.repo) return null;
    return { projectName: data.projectName, owner: data.owner, repo: data.repo, instruction: data.instruction };
  }

  async hasPending(uid: string, conversationId: string): Promise<boolean> {
    const snap = await this.pendingRef(uid, conversationId).get();
    return snap.exists && this.now() - Number(snap.data().createdAt || 0) <= PENDING_CHANGE_TTL_MS;
  }

  async dropPending(uid: string, conversationId: string): Promise<boolean> {
    const had = await this.hasPending(uid, conversationId);
    await this.pendingRef(uid, conversationId).delete().catch(() => undefined);
    return had;
  }
}

/** Só https e endereço público (nada de IP, localhost ou rede interna). */
export function safeSiteUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':') || !host.includes('.')) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- conferir o site no ar
export interface LiveCheckItem { ok: boolean | null; label: string; detail: string }
export interface LiveCheckResult { url: string; items: LiveCheckItem[]; problems: number; warnings: number }

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

async function grab(fetcher: Fetcher, url: string, max = 600_000): Promise<{ status: number; text: string; ms: number; type: string } | { error: string }> {
  const started = Date.now();
  try {
    const response = await fetcher(url, { redirect: 'follow', headers: { 'User-Agent': 'FrocIA-Conferencia/1.0 (+https://frocia2.vercel.app)' }, signal: AbortSignal.timeout(12_000) });
    const text = (await response.text()).slice(0, max);
    return { status: response.status, text, ms: Date.now() - started, type: response.headers.get('content-type') || '' };
  } catch (error) {
    return { error: error instanceof Error ? error.message.slice(0, 120) : 'falha de rede' };
  }
}

const meta = (html: string, attr: 'name' | 'property', key: string) => {
  const re = new RegExp(`<meta[^>]+${attr}=["']${key}["'][^>]*>`, 'i');
  const tag = html.match(re)?.[0] || '';
  return tag.match(/content=["']([^"']*)["']/i)?.[1]?.trim() || null;
};
const decode = (s: string) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

/**
 * Confere o site publicado como eu conferia à mão: página inicial, título e descrição para o Google,
 * canonical, noindex, verificação do Search Console, robots.txt, sitemap (e se as páginas dele abrem)
 * e, quando há app Android, o assetlinks.json. Leva poucos segundos; não navega o site inteiro.
 */
export async function liveSiteCheck(project: Pick<ProjectRef, 'siteUrl' | 'androidPackage' | 'name'>, fetcher: Fetcher = fetch): Promise<LiveCheckResult> {
  const base = safeSiteUrl(project.siteUrl);
  if (!base) return { url: String(project.siteUrl || ''), items: [{ ok: false, label: 'Endereço', detail: 'o projeto não tem um endereço https público cadastrado' }], problems: 1, warnings: 0 };
  const origin = new URL(base).origin;
  const items: LiveCheckItem[] = [];
  const add = (ok: boolean | null, label: string, detail: string) => items.push({ ok, label, detail });

  const home = await grab(fetcher, `${base}/`);
  if ('error' in home) add(false, 'Página inicial', `não abriu (${home.error})`);
  else {
    add(home.status === 200, 'Página inicial', `HTTP ${home.status} em ${(home.ms / 1000).toFixed(1)} s`);
    const html = home.text;
    const title = decode(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() || '');
    add(title ? (title.length <= 65 ? true : null) : false, 'Título (Google)', title ? `"${title.slice(0, 90)}"${title.length > 65 ? ` — ${title.length} caracteres, o Google corta depois de ~60` : ''}` : 'sem <title>');
    const desc = meta(html, 'name', 'description');
    add(desc ? (desc.length >= 70 && desc.length <= 170 ? true : null) : false, 'Descrição (Google)', desc ? `${desc.length} caracteres` : 'sem meta description');
    const robotsMeta = meta(html, 'name', 'robots') || '';
    add(/noindex/i.test(robotsMeta) ? false : true, 'Liberado para o Google', /noindex/i.test(robotsMeta) ? 'a página pede "noindex" (fica fora do Google)' : 'sem noindex');
    const canonical = html.match(/<link[^>]+rel=["']canonical["'][^>]*>/i)?.[0]?.match(/href=["']([^"']+)["']/i)?.[1] || null;
    add(canonical ? (canonical.startsWith(origin) ? true : null) : null, 'Endereço oficial (canonical)', canonical ? (canonical.startsWith(origin) ? canonical : `aponta para outro site: ${canonical}`) : 'não declarado');
    add(meta(html, 'name', 'google-site-verification') ? true : null, 'Search Console', meta(html, 'name', 'google-site-verification') ? 'código de verificação presente' : 'sem a meta de verificação (pode estar verificado por outro método)');
    add(meta(html, 'property', 'og:image') ? true : null, 'Imagem ao compartilhar', meta(html, 'property', 'og:image') ? 'og:image presente' : 'sem og:image (link no WhatsApp/Facebook sai sem imagem)');
    const visible = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    add(visible.split(' ').length >= 60 ? true : null, 'Texto para o Google', `${visible.split(' ').length} palavras visíveis sem JavaScript${visible.split(' ').length < 60 ? ' (pouco: o Google pode ver a página vazia)' : ''}`);
  }

  const robots = await grab(fetcher, `${origin}/robots.txt`, 100_000);
  let sitemapUrl = `${origin}/sitemap.xml`;
  if ('error' in robots || robots.status !== 200) add(null, 'robots.txt', 'error' in robots ? `não abriu (${robots.error})` : `HTTP ${robots.status}`);
  else {
    const declared = robots.text.match(/^\s*sitemap:\s*(\S+)/im)?.[1];
    if (declared) sitemapUrl = declared;
    const blocksAll = /^\s*user-agent:\s*\*\s*$[\s\S]*?^\s*disallow:\s*\/\s*$/im.test(robots.text);
    add(blocksAll ? false : true, 'robots.txt', blocksAll ? 'bloqueia o site inteiro para os buscadores' : declared ? `ok, aponta o sitemap` : 'ok (sem a linha Sitemap:)');
  }

  const sitemap = await grab(fetcher, sitemapUrl, 3_000_000);
  if ('error' in sitemap || sitemap.status !== 200 || !/<(?:urlset|sitemapindex)\b/i.test(sitemap.text)) {
    add(false, 'Sitemap', 'error' in sitemap ? `não abriu (${sitemap.error})` : `${sitemapUrl} sem sitemap válido (HTTP ${sitemap.status})`);
  } else {
    const locs = [...sitemap.text.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map(m => decode(m[1]));
    let pages = locs;
    const lastmods = [...sitemap.text.matchAll(/<lastmod>\s*([^<\s]+)\s*<\/lastmod>/gi)].map(m => m[1]);
    if (/<sitemapindex\b/i.test(sitemap.text)) {
      pages = [];
      for (const child of locs.slice(0, 6)) {
        const got = await grab(fetcher, child, 3_000_000);
        if ('error' in got || got.status !== 200) continue;
        pages.push(...[...got.text.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map(m => decode(m[1])));
        lastmods.push(...[...got.text.matchAll(/<lastmod>\s*([^<\s]+)\s*<\/lastmod>/gi)].map(m => m[1]));
      }
    }
    lastmods.sort();
    add(pages.length > 0, 'Sitemap', `${pages.length} página(s)${lastmods.length ? `, atualizado por último em ${lastmods.at(-1)!.slice(0, 10).split('-').reverse().join('/')}` : ''}`);
    const sample = pages.filter(u => u.startsWith(origin)).slice(0, 5);
    const broken: string[] = [];
    for (const u of sample) {
      const got = await grab(fetcher, u, 50_000);
      if ('error' in got || got.status >= 400) broken.push(`${u.replace(origin, '') || '/'} (${'error' in got ? got.error : `HTTP ${got.status}`})`);
    }
    if (sample.length) add(broken.length ? false : true, 'Páginas do sitemap', broken.length ? `${broken.length} de ${sample.length} conferidas com erro: ${broken.join('; ')}` : `${sample.length} de ${sample.length} conferidas abrem normalmente`);
  }

  if (project.androidPackage) {
    const links = await grab(fetcher, `${origin}/.well-known/assetlinks.json`, 100_000);
    if ('error' in links || links.status !== 200) add(false, 'App Android (assetlinks)', 'error' in links ? `não abriu (${links.error})` : `HTTP ${links.status}: sem ele o app abre com a barra do navegador`);
    else {
      try {
        const parsed = JSON.parse(links.text);
        const target = (Array.isArray(parsed) ? parsed : []).find((s: any) => s?.target?.package_name === project.androidPackage);
        const fps = Array.isArray(target?.target?.sha256_cert_fingerprints) ? target.target.sha256_cert_fingerprints : [];
        add(Boolean(target && fps.length), 'App Android (assetlinks)', target ? `${project.androidPackage} com ${fps.length} chave(s)${fps.length < 2 ? ' (o Google Play costuma precisar da chave do Play e da chave de envio)' : ''}` : `não cita o pacote ${project.androidPackage}`);
      } catch {
        add(false, 'App Android (assetlinks)', 'o arquivo não é JSON válido');
      }
    }
  }

  return { url: base, items, problems: items.filter(i => i.ok === false).length, warnings: items.filter(i => i.ok === null).length };
}

export function formatLiveCheck(name: string, result: LiveCheckResult): string {
  const icon = (ok: boolean | null) => (ok === true ? '✅' : ok === false ? '❌' : '⚠️');
  const head = result.problems
    ? `❌ **${name} no ar (${result.url}): ${result.problems} problema(s)${result.warnings ? ` e ${result.warnings} atenção(ões)` : ''}.**`
    : result.warnings ? `⚠️ **${name} no ar (${result.url}): funcionando, com ${result.warnings} ponto(s) de atenção.**` : `✅ **${name} no ar (${result.url}): tudo certo no que conferi.**`;
  return `${head}\n${result.items.map(i => `- ${icon(i.ok)} **${i.label}:** ${i.detail}`).join('\n')}\n\nConferi a página inicial, o robots.txt, o sitemap e 5 páginas dele${result.items.some(i => i.label.startsWith('App Android')) ? ' e o arquivo do app Android' : ''}. Para varrer o site inteiro, diga "audite o site ${result.url}".`;
}
