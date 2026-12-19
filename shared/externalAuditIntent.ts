/**
 * Comandos de conversa da Auditoria completa de projetos externos (somente administrador).
 * Tudo acontece na conversa: o Froc IA responde e relata o andamento como mensagens.
 */
import { isProjectConversationMessage } from './projectIntent.js';

const normalize = (value: string) =>
  value.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

const GITHUB_REPO_URL = /https?:\/\/(?:www\.)?github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/tree\/[^\s?#]+)?/gi;
const AUDIT_WORD = /\b(?:audit(?:e|ar|a|ou|em|oria|orias|ando|ado|ada)?|auditoria|varredura|varra|revise|revisar|corrija|corrigir|conserte|consertar|arrume|arrumar)\b/;
const QUESTION_START = /^(?:como|qual|quais|por que|porque|o que|quando|onde|sera que|e possivel|da pra|posso|voce consegue|vc consegue|consegue)\b/;

export function githubUrlsIn(text: string): string[] {
  return [...(text || '').matchAll(GITHUB_REPO_URL)].map(m => m[0].replace(/[.,;:!?)\]]+$/, ''));
}

/** "faça uma auditoria completa em https://github.com/dono/repo" → o link do repositório. */
export function auditRequestUrls(text: string): { sourceUrl: string | null; urls: string[] } | null {
  const raw = (text || '').trim();
  const normalized = normalize(raw);
  if (!raw || !AUDIT_WORD.test(normalized)) return null;
  if (QUESTION_START.test(normalized) && /\?\s*$/.test(raw)) return null;
  const urls = githubUrlsIn(raw);
  return { sourceUrl: urls[0] || null, urls };
}

/** Pedido de auditoria do ZIP enviado (o ZIP fica guardado alguns minutos esperando o pedido). */
export function isZipAuditRequest(text: string): boolean {
  const normalized = normalize(text);
  return AUDIT_WORD.test(normalized) && /\b(?:zip|arquivo|projeto|este|esse|isso|anexo|enviado|mandei)\b/.test(normalized)
    && !(QUESTION_START.test(normalized) && /\?\s*$/.test(text.trim()));
}

const MERGE_OK = /^(?:(?:ja\s+)?(?:o\s+)?merge\s+(?:ok|feito|pronto|realizado|concluido)|(?:ja\s+)?(?:cliquei|cliuei|clikei|clique|dei|fiz)\s+(?:em\s+|no\s+|o\s+)?merge(?:\s+ok)?|mergei|mesclei)[.!\s]*$/;

export function isMergeOkCommand(text: string): boolean {
  const normalized = normalize(text || '');
  return normalized.split(/\s+/).length <= 6 && MERGE_OK.test(normalized);
}

const OPEN_PR = /\b(?:abr(?:a|e|ir)|cri(?:e|a|ar)|tent(?:e|a|ar))\b.{0,30}\b(?:pr|pull request|pull-request)\b/;

export function isOpenPullRequestCommand(text: string): boolean {
  const normalized = normalize(text || '');
  return normalized.split(/\s+/).length <= 12 && OPEN_PR.test(normalized);
}

const STATUS = /\b(?:auditoria|auditorias)\b.*\b(?:status|andamento|como (?:esta|ta|anda|vai)|terminou|acabou|pronta|pronto|ja foi|quanto falta)\b|\b(?:status|andamento|como (?:esta|ta|anda|vai)|terminou|acabou)\b.*\b(?:auditoria)\b|^e a auditoria\b/;

export function isAuditStatusQuestion(text: string): boolean {
  return STATUS.test(normalize(text || ''));
}

/**
 * Mensagem do administrador que deve ir direto para a conversa (o servidor decide):
 * pedido de auditoria com link, "merge ok", "abra o PR" ou pergunta sobre a auditoria.
 * Evita que o chat a desvie para o editor de código, o importador ou o criador de projetos.
 */
export function isAuditConversationMessage(text: string): boolean {
  return Boolean(auditRequestUrls(text)?.sourceUrl) || isMergeOkCommand(text) || isOpenPullRequestCommand(text) || isAuditStatusQuestion(text) ||
    Boolean(parseRuleCommand(text)) || Boolean(parseScheduleCommand(text)) || isProjectConversationMessage(text);
}

const FOLLOW_UP = /^(?:ok+|okay|blz|beleza|certo|ta bom|ta|tudo bem|show|perfeito|valeu|obrigad[oa]|aguardando|esperando|to esperando|estou esperando|e ai|e agora|e entao|cade|cade o resultado|e o resultado|ja foi|terminou|acabou|\?+|\.+)[\s!?.]*$/;

/** "ok", "e aí?", "cadê?" logo depois de pedir a auditoria: quem responde é o andamento real, não o chat comum. */
export function isAuditFollowUp(text: string): boolean {
  const normalized = normalize(text || '');
  return normalized.split(/\s+/).length <= 5 && FOLLOW_UP.test(normalized);
}

const WAITING_TALK = /\b(?:auditoria|executor|actions|esperando|espera|aguard\w*|demor\w*|travou|travada|parou|parada|nada|cade|minutos?|horas?|ainda|status|andamento|comecou|comecar|rodando|fila|pipeline|esteira|funcionou|funciona|resultado)\b/;

/** Conversa sobre a espera ("já faz 20 minutos", "travou?") — só vale quando há auditoria andando. */
export function isAuditWaitingTalk(text: string): boolean {
  const normalized = normalize(text || '');
  return normalized.split(/\s+/).length <= 30 && WAITING_TALK.test(normalized);
}

// ---------------------------------------------------------------------------
// Regras do dono por projeto e auditoria semanal (tudo pela conversa)
// ---------------------------------------------------------------------------
export type RuleCommand =
  | { action: 'add'; repo: string; text: string }
  | { action: 'list'; repo: string }
  | { action: 'delete'; repo: string; index: number };

const REPO_NAME = '([A-Za-z0-9][A-Za-z0-9._-]{0,99})';

/** "regra do froc-x-uber: corrida aceita volta em 30 minutos", "regras do froc-x-uber", "apague a regra 2 do froc-x-uber". */
export function parseRuleCommand(text: string): RuleCommand | null {
  const raw = (text || '').trim();
  const add = raw.match(new RegExp(`^(?:nova\\s+)?regra\\s+(?:do|da|de|para|pro|no|na)\\s+(?:projeto\\s+)?${REPO_NAME}\\s*[:\\-–—]\\s*([\\s\\S]{3,500})$`, 'i'));
  if (add) return { action: 'add', repo: add[1].toLowerCase(), text: add[2].trim() };
  const list = normalize(raw).match(new RegExp(`^(?:quais\\s+(?:sao\\s+)?(?:as\\s+)?|liste\\s+(?:as\\s+)?|mostre\\s+(?:as\\s+)?|ver\\s+(?:as\\s+)?)?regras\\s+(?:do|da|de|para|no|na)\\s+(?:projeto\\s+)?${REPO_NAME}\\s*\\??$`, 'i'));
  if (list) return { action: 'list', repo: list[1].toLowerCase() };
  const del = normalize(raw).match(new RegExp(`^(?:apague|remova|tire|delete|exclua|apaga|remove)\\s+a\\s+regra\\s+(\\d{1,2})\\s+(?:do|da|de|no|na)\\s+(?:projeto\\s+)?${REPO_NAME}[.!]?$`, 'i'));
  if (del) return { action: 'delete', repo: del[2].toLowerCase(), index: Number(del[1]) };
  return null;
}

export type ScheduleCommand =
  | { action: 'start'; url: string }
  | { action: 'stop'; repo: string }
  | { action: 'list' };

const WEEKLY = /\b(?:toda(?:s as)? semana(?:s)?|semanalmente|auditoria semanal|uma vez por semana|todo (?:domingo|sabado|segunda|terca|quarta|quinta|sexta)|toda (?:segunda|terca|quarta|quinta|sexta))\b/;

/** "audite https://github.com/dono/repo toda semana", "pare a auditoria semanal do repo", "auditorias agendadas". */
export function parseScheduleCommand(text: string): ScheduleCommand | null {
  const normalized = normalize(text || '');
  const urls = githubUrlsIn(text || '');
  const stop = normalized.match(new RegExp(`\\b(?:pare|parar|desligue|desligar|cancele|cancelar|desative|desativar|tire)\\b.*\\b(?:auditoria semanal|auditoria automatica|toda semana|auditorias semanais)\\b.*\\b(?:do|da|de|no|na)\\s+(?:projeto\\s+)?${REPO_NAME}`, 'i'));
  if (stop) return { action: 'stop', repo: stop[1].toLowerCase().replace(/[.!?]+$/, '') };
  if (urls.length && WEEKLY.test(normalized) && AUDIT_WORD.test(normalized)) return { action: 'start', url: urls[0] };
  if (/\b(?:auditorias? (?:agendadas?|semanais|automaticas)|quais auditorias (?:estao )?agendadas)\b/.test(normalized)) return { action: 'list' };
  return null;
}
