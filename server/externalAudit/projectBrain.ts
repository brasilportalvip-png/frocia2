/**
 * Froc.IA — cérebro da conversa sobre os projetos do dono.
 *
 * O dicionário (shared/frocLexicon.ts) resolve na hora os jeitos comuns de pedir. Quando a frase foge
 * dele ("o povo tá reclamando que não consegue pagar no Rota", "aquele site das musas tá estranho no
 * celular, vê isso", "sabe o negócio do whatsapp? põe verde"), quem entende é o Gemini: diz se é pedido de
 * mudança/conserto, de qual projeto, o que fazer, e se é "sim"/"não" para o pedido que está esperando.
 *
 * Nunca inventa projeto: só pode escolher um nome da lista do dono. Se a IA falhar ou demorar, a conversa
 * segue pelo caminho normal (nada trava).
 */
import { env } from '../config/env.js';
import { GeminiFailoverService } from '../ai/geminiFailoverService.js';
import { findProjectMention, normalizeText, type ProjectRef } from '../../shared/projectIntent.js';
import { hasChangeSignal, hasProblemSignal } from '../../shared/frocLexicon.js';

export type BrainIntent = 'change' | 'confirm' | 'cancel' | 'amend' | 'live_check' | 'list_projects' | 'readiness' | 'none';

export interface BrainDecision {
  intent: BrainIntent;
  /** Nome exato de um projeto da lista (ou null). */
  project: string | null;
  /** O que o executor deve fazer, completo e claro, em português. */
  instruction: string;
  /** O dono mandou fazer já, sem pedir confirmação. */
  startNow: boolean;
}

export interface BrainInput {
  prompt: string;
  projects: ProjectRef[];
  pending: { projectName: string; instruction: string } | null;
}

const SCHEMA = {
  type: 'object',
  properties: {
    intent: { type: 'string', enum: ['change', 'confirm', 'cancel', 'amend', 'live_check', 'list_projects', 'readiness', 'none'] },
    project: { type: 'string' },
    instruction: { type: 'string' },
    startNow: { type: 'boolean' },
  },
  required: ['intent', 'project', 'instruction', 'startNow'],
};

const SYSTEM = `Você é o cérebro do Froc IA. Lê UMA mensagem do dono (administrador) e decide o que ele quer com os PROJETOS dele (sites e apps).
Entenda qualquer jeito de falar: gíria, erro de digitação, frase sem verbo, reclamação, ordem no meio de outro assunto, áudio transcrito.

intent:
- "change": quer que mexa no código de um projeto: consertar erro/bug/coisa que não funciona, mudar, criar, tirar, melhorar, trocar texto, cor, preço, botão, página, integração. Só a descrição de um problema ("o pagamento do Rota não funciona", "tela branca no Musa") também é "change" (ele quer que conserte).
- "confirm": é um SIM para o pedido que está esperando (ex.: "sim", "pode", "manda", "vai", "faz", "ok", "bora", "tá bom", "isso").
- "cancel": é um NÃO / cancela o pedido que está esperando.
- "amend": acrescenta ou corrige algo no pedido que está esperando ("e também troca a cor", "não, é no botão de baixo"). Em "instruction" escreva o pedido COMPLETO já corrigido.
- "live_check": quer só conferir se o site está no ar / como está publicado, sem mexer no código.
- "list_projects": quer ver a lista dos projetos.
- "readiness": quer saber se está tudo pronto para receber pedidos.
- "none": é conversa comum, pergunta geral, pedido de conteúdo (post, imagem, texto de marketing), ou não tem a ver com mexer nos projetos.

project: o nome EXATO de um projeto da lista que a mensagem cita (por nome, apelido, parte do nome, assunto óbvio ou link). Se a mensagem é sobre o pedido que está esperando e não cita outro, use o projeto dele. Se não der para saber, "". Nunca invente nome fora da lista.
instruction: para "change"/"amend", o pedido claro e completo para o engenheiro executar, em português, sem perder nenhum detalhe que o dono disse (textos exatos entre aspas, valores, cores, páginas). Se for só um problema, escreva "Corrigir: <problema>, achando a causa e consertando de verdade". Para os outros, "".
startNow: true só se o dono disse para fazer já, sem perguntar ("faz agora", "sem perguntar", "urgente", "pode fazer direto").
Responda só o JSON.`;

export type ProjectBrain = (input: BrainInput) => Promise<BrainDecision | null>;

/** O cérebro de verdade (Gemini rápido, temperatura 0, 15 s no máximo). */
export const geminiProjectBrain: ProjectBrain = async ({ prompt, projects, pending }) => {
  if (!process.env.GEMINI_API_KEY) return null;
  const lista = projects.map((p) => `- ${p.name}${p.aliases.length ? ` (também chamado: ${p.aliases.join(', ')})` : ''}${p.repo ? ` [repo ${p.repo}]` : ' [sem repositório]'}${p.siteUrl ? ` ${p.siteUrl}` : ''}`).join('\n');
  const userMessage = [
    `Projetos do dono:\n${lista}`,
    pending ? `Pedido esperando confirmação: no projeto "${pending.projectName}": ${pending.instruction}` : 'Nenhum pedido esperando confirmação.',
    `Mensagem do dono: """${prompt.slice(0, 3000)}"""`,
  ].join('\n\n');
  try {
    const { response } = await GeminiFailoverService.generate({
      model: env.GEMINI_FAST_MODEL,
      systemInstruction: SYSTEM,
      userMessage,
      responseFormat: 'json',
      jsonSchema: SCHEMA,
      temperature: 0,
      timeoutMs: 15_000,
      maxRetries: 0,
      maxOutputTokens: 1024,
    });
    return parseBrainDecision(response.text, projects);
  } catch {
    return null;
  }
};

/** Lê e valida a resposta da IA (nome de projeto só da lista). Pura, testável. */
export function parseBrainDecision(text: string, projects: ProjectRef[]): BrainDecision | null {
  let raw: any;
  try {
    raw = JSON.parse(String(text || '').replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    return null;
  }
  const intents: BrainIntent[] = ['change', 'confirm', 'cancel', 'amend', 'live_check', 'list_projects', 'readiness', 'none'];
  if (!raw || !intents.includes(raw.intent)) return null;
  const name = typeof raw.project === 'string' ? raw.project.trim() : '';
  const hit = name ? projects.find((p) => normalizeText(p.name) === normalizeText(name)) || findProjectMention(name, projects) : null;
  const instruction = typeof raw.instruction === 'string' ? raw.instruction.replace(/\s+/g, ' ').trim().slice(0, 2000) : '';
  if ((raw.intent === 'change' || raw.intent === 'amend') && instruction.length < 5) return null;
  return { intent: raw.intent, project: hit ? hit.name : null, instruction, startNow: raw.startNow === true };
}

/**
 * Vale perguntar ao cérebro? Só quando a mensagem pode ser sobre os projetos (cita um projeto, há pedido
 * esperando, ou fala de site/app/erro/mudança). Conversa comum não gasta IA aqui.
 */
export function worthAskingBrain(prompt: string, projects: ProjectRef[], hasPending: boolean): boolean {
  const raw = String(prompt || '').trim();
  if (raw.length < 2 || raw.length > 3000) return false;
  if (hasPending) return true;
  if (findProjectMention(raw, projects) || fuzzyProjectMention(raw, projects)) return true;
  const n = normalizeText(raw);
  return (hasChangeSignal(raw) || hasProblemSignal(raw)) && /\b(?:site|sites|app|aplicativo|projeto|projetos|pagina|tela|botao|painel|sistema|plataforma|repositorio|github|codigo|login|cadastro|pagamento|checkout)\b/.test(n);
}

/**
 * Projeto citado de um jeito aproximado ("musa", "rota", "sobrenatural", "o cigano", "froc x"):
 * palavras do nome com pelo menos 4 letras que aparecem na frase. Só aceita quando um projeto só bate.
 */
export function fuzzyProjectMention(text: string, projects: ProjectRef[]): ProjectRef | null {
  const words = new Set(normalizeText(text).split(' ').filter((w) => w.length >= 4));
  const generic = new Set(['froc', 'site', 'brasil', 'turismo', 'engine', 'marketing', 'portal', 'manual', 'projeto']);
  const hits = projects.filter((p) =>
    [p.name, ...p.aliases, p.repo || ''].some((name) => normalizeText(name).split(/[\s.-]+/).some((w) => w.length >= 4 && !generic.has(w) && words.has(w))));
  return hits.length === 1 ? hits[0] : null;
}

let brain: ProjectBrain = geminiProjectBrain;
/** Trocado nos testes (sem chamar a IA de verdade). */
export function setProjectBrain(fn: ProjectBrain) { brain = fn; }
export function projectBrain(): ProjectBrain { return brain; }
