/**
 * Conversa do administrador com o Froc IA sobre os PRÓPRIOS projetos dele:
 * - "meus projetos" / "projeto Froc Rota: repo https://github.com/... site https://... app com.x.y";
 * - pedido específico: "adicione a wemobi como parceira de ônibus no Froc Rota" (confirma com "pode começar");
 * - "confira o site do Froc Sobrenatural" (checagem do site publicado).
 * Funções puras: o servidor decide com a lista de projetos do banco.
 */
export interface ProjectRef {
  id: string;
  name: string;
  aliases: string[];
  owner: string | null;
  repo: string | null;
  siteUrl: string | null;
  androidPackage: string | null;
}

import { hasChangeSignal, hasProblemSignal, isAffirmative, isNegative, wantsStartNow } from './frocLexicon.js';

export const normalizeText = (value: string) =>
  String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9.]+/g, ' ').replace(/\s+/g, ' ').trim();

const GITHUB_REPO = /https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?(?=[\s/?#,;)]|$)/i;
const SITE_URL = /https:\/\/(?!(?:www\.)?github\.com)[A-Za-z0-9.-]+\.[a-z]{2,}(?:\/[^\s,;)]*)?/i;
const ANDROID_PACKAGE = /\b([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){2,})\b/;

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
  { name: 'Froc X', aliases: ['froc x uber', 'frocx'], owner: 'brasilportalvip-png', repo: 'froc-x-uber', siteUrl: 'https://froc-x-uber.vercel.app', androidPackage: null },
  { name: 'Manual Católico', aliases: ['manual catolico', 'irmao teofilo'], owner: 'brasilportalvip-png', repo: 'Manual-Cat-lico', siteUrl: 'https://manual-cat-lico.vercel.app', androidPackage: null },
  { name: 'Musa Privé', aliases: ['musa prive', 'musa', 'musaprive'], owner: 'brasilportalvip-png', repo: 'MUSA-PRIVE', siteUrl: 'https://www.musaprive.net', androidPackage: null },
  { name: 'Cigano', aliases: ['oraculo cigano', 'cigano ia', 'o cigano'], owner: 'brasilportalvip-png', repo: 'Cigano', siteUrl: null, androidPackage: null },
  { name: 'Oráculos TS', aliases: ['oraculos ts', 'oraculos'], owner: null, repo: null, siteUrl: 'https://oraculos-ts.vercel.app', androidPackage: null },
  { name: 'Exu Responde', aliases: ['exu responde'], owner: null, repo: null, siteUrl: 'https://exu-responde.vercel.app', androidPackage: null },
  { name: 'Maria Padilha', aliases: ['maria padilha rainha das 7 encruzilhadas', 'maria padilha'], owner: 'brasilportalvip-png', repo: 'Maria-Padilha-Rainha-das-7-Encruzilhadas', siteUrl: 'https://maria-padilha-rainha-das-7-encruzil.vercel.app', androidPackage: null },
];

// ---------------------------------------------------------------- lista e cadastro
export type ProjectCommand =
  | { action: 'list' }
  | { action: 'upsert'; name: string; owner: string | null; repo: string | null; siteUrl: string | null; androidPackage: string | null }
  | { action: 'remove'; name: string };

/** "meus projetos", "projeto Froc X: repo https://github.com/dono/repo site https://... app com.froc.x", "remova o projeto Froc X". */
export function parseProjectCommand(text: string): ProjectCommand | null {
  const raw = String(text || '').trim();
  const n = normalizeText(raw);
  if (/^(?:quais sao |liste |mostre |ver )?(?:os )?(?:meus projetos|lista de projetos|projetos cadastrados|quais projetos voce conhece)$/.test(n)) return { action: 'list' };
  const remove = raw.match(/^(?:remova|apague|exclua|tire)\s+o\s+projeto\s+(.{2,60}?)[.!]?$/i);
  if (remove) return { action: 'remove', name: remove[1].trim() };
  const upsert = raw.match(/^projeto\s+(.{2,60}?)\s*[:\-–—]\s*([\s\S]{5,600})$/i);
  if (!upsert) return null;
  const rest = upsert[2];
  const gh = rest.match(GITHUB_REPO);
  const site = rest.replace(GITHUB_REPO, ' ').match(SITE_URL);
  const restSemLinks = rest.replace(GITHUB_REPO, ' ').replace(SITE_URL, ' ');
  const app = /\b(?:app|aplicativo|pacote|package)\b/i.test(restSemLinks) ? restSemLinks.match(ANDROID_PACKAGE) : null;
  if (!gh && !site && !app) return null;
  return {
    action: 'upsert', name: upsert[1].trim(),
    owner: gh ? gh[1] : null, repo: gh ? gh[2] : null,
    siteUrl: site ? site[0].replace(/[.,;)]+$/, '').replace(/\/+$/, '') : null,
    androidPackage: app ? app[1] : null,
  };
}

// ---------------------------------------------------------------- achar o projeto citado
/** Projeto citado no texto: pelo link do GitHub, pelo endereço do site ou pelo nome/apelido (o mais longo vence). */
export function findProjectMention(text: string, projects: ProjectRef[]): ProjectRef | null {
  const raw = String(text || '');
  const gh = raw.match(GITHUB_REPO);
  if (gh) {
    const hit = projects.find(p => p.owner?.toLowerCase() === gh[1].toLowerCase() && p.repo?.toLowerCase() === gh[2].toLowerCase());
    if (hit) return hit;
  }
  const lower = raw.toLowerCase();
  const bySite = projects.find(p => p.siteUrl && lower.includes(p.siteUrl.replace(/^https?:\/\//, '').toLowerCase()));
  if (bySite) return bySite;
  const n = ` ${normalizeText(raw)} `;
  let best: { p: ProjectRef; len: number } | null = null;
  for (const p of projects) {
    for (const name of [p.name, ...p.aliases, p.repo || '']) {
      const key = normalizeText(name);
      if (key.length < 4) continue;
      if (n.includes(` ${key} `) && (!best || key.length > best.len)) best = { p, len: key.length };
    }
  }
  return best?.p || null;
}

// ---------------------------------------------------------------- pedido específico
const CHANGE_VERB = /^(?:por favor |pfv |froc |froc ia )?(?:adicion\w*|acrescent\w*|coloqu\w*|coloca|inclu\w*|cri[ea]|criar|fa[cç]a|fazer|implement\w*|mud[ae]|mudar|alter\w*|troca|troque|substitu\w*|remov\w*|tir[ae]|retir\w*|corrij\w*|corrigir|consert\w*|arrum\w*|ajust\w*|atualiz\w*|melhor\w*|tradu\w*|mostr\w*|escond\w*|ative|ativar|desativ\w*|ligue|desligue|deixe|bote|bota|ponha|separe|aumente|diminua|limite)\b/;
const CONTENT = /\b(?:post|posts|postagem|legenda|legendas|roteiro|reels?|stories|story|imagem|imagens|foto|fotos|video|videos|logo|logotipo|campanha|copy|hashtags?|carrossel|thumbnail|email marketing|e mail marketing|newsletter)\b/;
const CODE = /\b(?:pagina|paginas|tela|telas|botao|botoes|api|codigo|campo|campos|formulario|menu|rodape|cabecalho|painel|banco|teste|testes|sitemap|link|links|parceir\w*|preco|precos|pacote|checkout|login|cadastro|politica|termos)\b/;
const AUDIT_ONLY = /\b(?:auditoria completa|faca uma auditoria|audite|auditar|varredura)\b/;
const QUESTION = /^(?:como|qual|quais|por que|porque|o que|quando|onde|sera que|e possivel|da pra|posso|voce consegue|vc consegue|consegue)\b/;

/**
 * Pedido de mudança num projeto (o texto vira a instrução), em qualquer jeito de falar:
 * verbo em qualquer lugar da frase ("no Musa, dá um jeito no login", "o login do Musa, conserta aí"),
 * ou só a descrição do problema ("o pagamento do Froc Rota não funciona", "erro fatal no Froc IA").
 * Auditoria completa, pergunta sem problema e pedido de conteúdo de marketing não contam.
 * O que este dicionário não pegar, o cérebro (Gemini) entende no servidor.
 */
export function isChangeRequest(text: string): boolean {
  const raw = String(text || '').trim();
  const n = normalizeText(raw.replace(/https?:\/\/\S+/g, ' '));
  if (!raw || n.split(' ').length < 3 || raw.length > 3000) return false;
  if (AUDIT_ONLY.test(n)) return false;
  const problem = hasProblemSignal(raw);
  if (QUESTION.test(n) && /\?\s*$/.test(raw) && !problem) return false;
  // Pedido de conteúdo ("crie um post sobre o Froc Rota para o Instagram") é para o chat de marketing, não mudança no código.
  if (CONTENT.test(n) && !CODE.test(n) && !problem) return false;
  return CHANGE_VERB.test(n) || hasChangeSignal(raw) || problem;
}

/** Texto do pedido limpo para o executor (sem o "por favor" e sem espaços sobrando). */
export function changeInstruction(text: string): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim().replace(/^(?:por favor|pfv)[,\s]+/i, '');
  // Só a descrição do problema, sem dizer o que fazer: o pedido é consertar.
  const onlyProblem = hasProblemSignal(clean) && !hasChangeSignal(clean) && !CHANGE_VERB.test(normalizeText(clean));
  return (onlyProblem ? `Corrigir este problema relatado pelo dono (achar a causa e consertar de verdade): ${clean}` : clean).slice(0, 2000);
}

const CONFIRM = /^(?:sim[, ]+)?(?:pode comecar|pode come[cç]ar|comece|comeca|come[cç]a|pode mandar|manda bala|confirmo o pedido|pedido confirmado|pode fazer o pedido|faz o pedido)[.!\s]*$/;
const CANCEL = /^(?:cancel[ae] o pedido|esquece o pedido|esqueca o pedido|nao faca o pedido|desist[oa] do pedido|cancela|cancelar o pedido)[.!\s]*$/;

/** "pode começar" e afins (estrito: usado também na tela para não roubar o "sim" de outras confirmações). */
export function isChangeConfirm(text: string): boolean { return CONFIRM.test(normalizeText(text)); }
export function isChangeCancel(text: string): boolean { return CANCEL.test(normalizeText(text)); }

/** No servidor, com um pedido esperando: qualquer "sim" ("pode", "vai", "manda", "bora", "ok", 👍) começa. */
export function isChangeConfirmLoose(text: string): boolean { return isChangeConfirm(text) || isAffirmative(text); }
/** No servidor, com um pedido esperando: qualquer "não" ("para", "esquece", "deixa pra lá", ❌) cancela. */
export function isChangeCancelLoose(text: string): boolean { return isChangeCancel(text) || isNegative(text); }
/** "faz agora", "sem perguntar", "urgente": começa sem pedir confirmação. */
export function isStartNow(text: string): boolean { return wantsStartNow(text); }

// ---------------------------------------------------------------- conferir o site no ar
const LIVE_CHECK = /\b(?:confir\w*|verifiqu\w*|verificar|chequ\w*|checar|olh[ae]|olhar|vej[ae]|ver|test[ae]|testar|analis\w*)\b.{0,40}\b(?:site|no ar|publicado|pagina|paginas)\b/;

/** "confira o site do Froc Sobrenatural", "veja se o Froc Rota está no ar". O projeto vem do cadastro. */
export function isLiveCheckRequest(text: string): boolean {
  const n = normalizeText(text);
  return n.split(' ').length <= 25 && (LIVE_CHECK.test(n) || /\besta no ar\b|\bentrou no ar\b|\bsubiu\b/.test(n));
}

/** "teste de prontidão", "está tudo pronto para os pedidos?": confere acessos sem gastar crédito de IA. */
export function isReadinessCheck(text: string): boolean {
  const n = normalizeText(text);
  return /\b(?:prontidao|esta (?:tudo )?pront[oa] para (?:os )?pedidos|tudo pronto para (?:os )?pedidos|pode (?:fazer|receber) pedidos|checklist (?:dos )?pedidos)\b/.test(n);
}

/** Mensagens que o chat do administrador deve mandar direto ao servidor (sem abrir editor ou comando curto do site). */
export function isProjectConversationMessage(text: string): boolean {
  return Boolean(parseProjectCommand(text)) || isChangeConfirm(text) || isChangeCancel(text) || isReadinessCheck(text) || isKnownProjectChange(text);
}

const KNOWN: ProjectRef[] = DEFAULT_PROJECTS.map((p) => ({ ...p, id: p.name }));

/**
 * Pedido de mudança/conserto num projeto conhecido ("cria uma página de contato no site do Froc Rota",
 * "o login do Musa não funciona"): vai direto para o servidor, sem abrir o criador de projetos nem o editor.
 */
export function isKnownProjectChange(text: string): boolean {
  return isChangeRequest(text) && Boolean(findProjectMention(text, KNOWN));
}

/**
 * Pedido simples de troca de texto (troque "X" por "Y", e nada mais): o executor faz direto, sem IA.
 * Mesma regra do parseTextSwap do executor (worker/external-audit.mjs); os testes conferem que batem.
 */
export function parseTextSwap(instruction: string): { from: string; to: string } | null {
  const text = String(instruction || '').replace(/\s+/g, ' ').trim();
  const m = text.match(/^(?:[^"“”]{0,80}?,\s*)?(?:por favor,?\s*)?(?:troque|troca|trocar|substitua|substituir|mude|mudar|altere|alterar|corrija|corrigir|edite|editar)\b(?:\s+(?:o|a|os|as)?\s*(?:texto|frase|título|titulo|palavra|nome|telefone|preço|preco|link|botão|botao))?\s*(?:de\s+)?["“]([^"“”]{1,300})["”]\s*(?:por|para|pra|->|→)\s*["“]([^"“”]{0,300})["”]\s*[.!]?$/i);
  if (!m || m[1] === m[2]) return null;
  return { from: m[1], to: m[2] };
}
