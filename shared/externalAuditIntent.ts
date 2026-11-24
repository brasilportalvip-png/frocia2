/**
 * Comandos de conversa da Auditoria completa de projetos externos (somente administrador).
 * Tudo acontece na conversa: o Froc IA responde e relata o andamento como mensagens.
 */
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
  return Boolean(auditRequestUrls(text)?.sourceUrl) || isMergeOkCommand(text) || isOpenPullRequestCommand(text) || isAuditStatusQuestion(text);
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
