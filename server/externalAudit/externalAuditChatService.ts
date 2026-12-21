import { adminDb, isFirebaseAdminConfigured } from '../lib/firebaseAdmin.js';
import { GithubAutomationService } from '../selfEvolution/githubAutomationService.js';
import type { ExecutionParams } from '../ai/types/ai.js';
import {
  EXTERNAL_AUDIT_WORKFLOW,
  ExternalAuditError,
  ExternalAuditService,
  parseGithubRepoUrl,
  type DbLike,
  type ExternalAuditDoc,
} from './externalAuditService.js';
import { resolveRepositoryWriteApi } from './githubPullRequest.js';
import {
  auditRequestUrls,
  githubUrlsIn,
  isAuditFollowUp,
  isAuditWaitingTalk,
  isAuditStatusQuestion,
  isMergeOkCommand,
  isOpenPullRequestCommand,
  isZipAuditRequest,
  parseRuleCommand,
  parseScheduleCommand,
} from '../../shared/externalAuditIntent.js';
import { formatAuditStarted, formatChangeStarted } from './externalAuditMessages.js';
import { changeInstruction, findProjectMention, normalizeText, isChangeCancel, isChangeCancelLoose, isChangeConfirm, isChangeConfirmLoose, isChangeRequest, isLiveCheckRequest, isReadinessCheck, isStartNow, parseProjectCommand, type ProjectRef, parseTextSwap } from '../../shared/projectIntent.js';
import { fuzzyProjectMention, projectBrain, worthAskingBrain, type BrainDecision } from './projectBrain.js';
import { hasChangeSignal, hasProblemSignal } from '../../shared/frocLexicon.js';
import { DEFAULT_PROJECTS, formatLiveCheck, liveSiteCheck, ProjectRegistry } from './projectRegistry.js';

/** Projetos conhecidos (sem ler o banco): para saber se a mensagem pode ser sobre um projeto. */
const KNOWN_PROJECTS: ProjectRef[] = DEFAULT_PROJECTS.map(p => ({ ...p, id: p.name }));
import { hasWriteCredentialConfigured } from './githubPullRequest.js';

/**
 * A auditoria de projetos externos acontece na conversa (somente administrador):
 * "faça uma auditoria completa em <link>", "merge ok", "abra o PR", "como está a auditoria?".
 * Mensagens que não são sobre isso seguem para o chat normal (retorna null).
 */
export async function externalAuditReply(service: ExternalAuditService, params: {
  role?: string; uid: string; tenantId: string; conversationId?: string | null; prompt: string; hasAttachments: boolean;
}, actions: ActionsLookup = async () => null): Promise<string | null> {
  if (params.role !== 'admin' || !params.conversationId || params.hasAttachments) return null;
  const prompt = params.prompt.trim();
  const conversationId = params.conversationId;
  const urls = githubUrlsIn(prompt);

  // Projetos do dono, pedido específico e conferência do site no ar.
  const projectReply = await projectConversationReply(service, { uid: params.uid, tenantId: params.tenantId, conversationId, prompt }, fetchForLiveCheck);
  if (projectReply) return projectReply;
  // Regras do dono por projeto: "regra do froc-x-uber: ...", "regras do froc-x-uber", "apague a regra 2 do froc-x-uber".
  const ruleCommand = parseRuleCommand(prompt);
  if (ruleCommand) {
    const known = await service.knownRepos(params.uid);
    if (known.has(ruleCommand.repo)) {
      if (ruleCommand.action === 'add') {
        const rules = await service.addRule(params.uid, ruleCommand.repo, ruleCommand.text);
        return `📌 **Regra salva para o ${ruleCommand.repo}.** Toda auditoria dele vai respeitar:\n${rules.map((r, i) => `${i + 1}. ${r}`).join('\n')}`;
      }
      if (ruleCommand.action === 'delete') {
        const { removed, rules } = await service.deleteRule(params.uid, ruleCommand.repo, ruleCommand.index);
        if (!removed) return `Não existe a regra ${ruleCommand.index} no ${ruleCommand.repo}. Diga "regras do ${ruleCommand.repo}" para ver a lista.`;
        return `🗑️ Apaguei a regra "${removed}" do ${ruleCommand.repo}.${rules.length ? `\nFicaram:\n${rules.map((r, i) => `${i + 1}. ${r}`).join('\n')}` : ' Não sobrou nenhuma regra.'}`;
      }
      const rules = await service.rulesFor(params.uid, ruleCommand.repo);
      return rules.length
        ? `**Regras do ${ruleCommand.repo}** (toda auditoria respeita):\n${rules.map((r, i) => `${i + 1}. ${r}`).join('\n')}\n\nPara acrescentar: "regra do ${ruleCommand.repo}: ...". Para apagar: "apague a regra 2 do ${ruleCommand.repo}".`
        : `O ${ruleCommand.repo} ainda não tem regras salvas. Para criar: "regra do ${ruleCommand.repo}: corrida aceita volta para o passageiro em 30 minutos".`;
    }
  }

  // Auditoria semanal: "audite <link> toda semana", "pare a auditoria semanal do <projeto>", "auditorias agendadas".
  const scheduleCommand = parseScheduleCommand(prompt);
  if (scheduleCommand?.action === 'list') {
    const list = await service.schedules(params.uid);
    return list.length
      ? `🗓️ **Auditorias semanais ligadas:**\n${list.map(s => `- ${s.owner}/${s.repo} — próxima por volta de ${new Date(s.lastQueuedAt + s.everyDays * 86_400_000).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`).join('\n')}`
      : 'Nenhuma auditoria semanal ligada. Para ligar: "audite https://github.com/dono/repo toda semana".';
  }
  if (scheduleCommand?.action === 'stop') {
    const stopped = await service.unschedule(params.uid, scheduleCommand.repo);
    return stopped.length ? `⏹️ Desliguei a auditoria semanal do ${scheduleCommand.repo}.` : `Não há auditoria semanal ligada para o ${scheduleCommand.repo}.`;
  }

  const followUp = isAuditFollowUp(prompt);
  // Sem nenhum sinal de auditoria, nem consulta o banco: a mensagem segue para o chat normal.
  const waitingTalk = !urls.length && isAuditWaitingTalk(prompt);
  if (!urls.length && !followUp && !waitingTalk && !isMergeOkCommand(prompt) && !isOpenPullRequestCommand(prompt) && !isAuditStatusQuestion(prompt) &&
      !(auditRequestUrls(prompt) && isZipAuditRequest(prompt))) return null;
  const audits = () => service.forConversation(params.uid, conversationId);

  // "merge ok" → confere no GitHub o PR aberto nesta conversa.
  if (isMergeOkCommand(prompt)) {
    const target = (await audits()).find(a => a.pr?.url && a.merge?.status !== 'merged');
    if (!target) return null;
    const merge = await service.verifyMerge(target);
    if (merge.status === 'merged') {
      const repoName = target.source.type === 'github' ? target.source.repo : target.target?.repo;
      const project = repoName ? (await new ProjectRegistry(service.deps.db, service.now).list(params.uid).catch(() => [] as ProjectRef[])).find(p => p.repo?.toLowerCase() === repoName.toLowerCase()) : null;
      const site = project?.siteUrl ? `\n\n🌐 A Vercel publica sozinha em 1 a 3 minutos. Depois diga **"confira o site do ${project.name}"** que eu abro ${project.siteUrl} e confiro se entrou no ar.` : '';
      return `✅ **Confirmado no GitHub:** o Pull Request #${merge.number} de **${target.label}** foi mesclado${merge.mergedAt ? ` em ${new Date(merge.mergedAt).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}` : ''}. ${target.change ? 'O pedido está no código.' : 'As correções da auditoria estão no código.'}${site}`;
    }
    if (merge.status === 'open') return `Ainda não: o Pull Request #${merge.number} continua **aberto** (${merge.url}). Falta clicar em **Merge pull request**. Depois me diga "merge ok" de novo.`;
    if (merge.status === 'closed') return `O Pull Request #${merge.number} foi **fechado sem merge** (${merge.url}). As correções não entraram no código.`;
    return `Não encontrei no GitHub o Pull Request da branch \`${target.result?.branch}\`. Ele pode ter sido apagado.`;
  }

  // "abra o PR" (ou o link do repositório para o PR de um ZIP).
  const waitingPr = (await audits()).find(a => a.status === 'completed' && a.result?.changedFiles.length && !a.pr?.url);
  if (waitingPr && (isOpenPullRequestCommand(prompt) || (urls.length && waitingPr.source.type === 'zip' && !waitingPr.target))) {
    let doc: ExternalAuditDoc = waitingPr;
    const repo = urls.length ? parseGithubRepoUrl(urls[0]) : null;
    if (repo && doc.source.type === 'zip') doc = await service.setTarget(doc, { owner: repo.owner, repo: repo.repo, url: repo.url });
    const pr = await service.openPullRequest(doc);
    if (pr.url) return `✅ **Abri o Pull Request #${pr.number}:** ${pr.url}\n\nConfira, clique em **Merge** e me diga **"merge ok"**.`;
    return `⚠️ Não consegui abrir o Pull Request: ${pr.error}`;
  }

  // "ok" / "e aí?" enquanto a auditoria anda: responde o andamento real (o chat comum não sabe dele).
  if (followUp || waitingTalk) {
    const active = (await audits()).find(a => a.status === 'queued' || a.status === 'running');
    if (active) return auditProgressReport(active, service.now(), actions, () => service.redispatch(active));
    if (followUp) return null;
  }

  // "como está a auditoria?"
  if (isAuditStatusQuestion(prompt)) {
    const latest = (await audits())[0];
    if (!latest) return null;
    if (latest.status === 'queued' || latest.status === 'running') return auditProgressReport(latest, service.now(), actions, () => service.redispatch(latest));
    if (latest.status === 'failed') return `A auditoria de **${latest.label}** parou: ${latest.error || 'erro no executor'}. Mande o pedido de novo para eu refazer.`;
    return latest.pr?.url
      ? `A auditoria de **${latest.label}** terminou. Pull Request: ${latest.pr.url}${latest.merge?.status === 'merged' ? ' (já mesclado ✅)' : ' — falta o seu Merge.'}`
      : `A auditoria de **${latest.label}** terminou${latest.result?.changedFiles.length ? `, mas o PR não abriu: ${latest.pr?.error || 'diga "abra o PR"'}` : ' sem correções automáticas'}.`;
  }

  // Novo pedido: ZIP enviado antes ou link público do GitHub.
  const request = auditRequestUrls(prompt);
  if (!request) return null;
  const zip = isZipAuditRequest(prompt) ? await service.pendingZip(params.uid) : null;
  let created: ExternalAuditDoc;
  if (zip) {
    const target = request.urls[0] ? parseGithubRepoUrl(request.urls[0]) : null;
    created = await service.create({ uid: params.uid, tenantId: params.tenantId, conversationId,
      source: { type: 'zip', ...zip }, target: target ? { owner: target.owner, repo: target.repo, url: target.url } : null });
  } else {
    const repo = request.sourceUrl ? parseGithubRepoUrl(request.sourceUrl) : null;
    if (!repo) return null;
    const running = (await audits()).find(a => (a.status === 'queued' || a.status === 'running') && a.source.type === 'github' && a.source.owner === repo.owner && a.source.repo === repo.repo);
    if (running) return `A auditoria de **${running.label}** já está ${running.status === 'running' ? 'rodando' : 'na fila'} nesta conversa. Vou escrevendo o andamento aqui.`;
    created = await service.create({ uid: params.uid, tenantId: params.tenantId, conversationId,
      source: { type: 'github', owner: repo.owner, repo: repo.repo, ref: repo.ref, url: repo.url }, target: null });
    if (scheduleCommand?.action === 'start') {
      await service.schedule({ uid: params.uid, tenantId: params.tenantId, conversationId, owner: repo.owner, repo: repo.repo, url: repo.url });
      const rules = await service.rulesFor(params.uid, repo.repo);
      return `${formatAuditStarted(created.label, Boolean(created.dispatch?.success), created.dispatch?.message || '')}\n\n🗓️ **Auditoria semanal ligada:** toda semana eu audito o ${repo.repo} de novo e escrevo o resultado aqui nesta conversa.${rules.length ? ` Ela respeita as ${rules.length} regra(s) que você salvou.` : ''}`;
    }
  }
  const savedRules = created.source.type === 'github' ? await service.rulesFor(params.uid, created.source.repo) : [];
  const started = formatAuditStarted(created.label, Boolean(created.dispatch?.success), created.dispatch?.message || '') +
    (savedRules.length ? `\n\n📌 Vou respeitar as ${savedRules.length} regra(s) que você salvou para o ${created.source.type === 'github' ? created.source.repo : ''}.` : '');
  return created.source.type === 'zip' && !created.target
    ? `${started}\n\nComo veio em ZIP, no fim vou precisar do link do repositório no GitHub para abrir o PR (pode mandar já ou quando eu terminar).`
    : started;
}

/** Busca usada na conferência do site (trocada nos testes). */
export let fetchForLiveCheck: typeof fetch = (input, init) => fetch(input, init);
export function setLiveCheckFetch(fetcher: typeof fetch) { fetchForLiveCheck = fetcher; }

/**
 * "meus projetos", "projeto X: repo … site …", pedido específico ("no Froc Rota, adicione…" → confirma com
 * "pode começar") e "confira o site do X". Devolve null quando a mensagem não é sobre isso.
 */
export async function projectConversationReply(service: ExternalAuditService, params: { uid: string; tenantId: string; conversationId: string; prompt: string },
  fetcher: typeof fetch = fetchForLiveCheck): Promise<string | null> {
  const prompt = params.prompt.trim();
  if (!prompt) return null;
  const registry = new ProjectRegistry(service.deps.db, service.now);
  const command = parseProjectCommand(prompt);
  const readiness = isReadinessCheck(prompt);

  if (readiness) return readinessReport(service, registry, params.uid, fetcher);
  if (command?.action === 'list') return listReport(registry, params.uid);
  if (command?.action === 'upsert') {
    const saved = await registry.upsert(params.uid, command);
    return `📌 **Projeto ${saved.name} salvo:** ${saved.repo ? `repositório \`${saved.owner}/${saved.repo}\`` : 'sem repositório'}${saved.siteUrl ? `, site ${saved.siteUrl}` : ''}${saved.androidPackage ? `, app ${saved.androidPackage}` : ''}.`;
  }
  if (command?.action === 'remove') {
    const removed = await registry.remove(params.uid, command.name);
    return removed ? `🗑️ Tirei o projeto **${removed.name}** da sua lista.` : `Não achei o projeto "${command.name}" na sua lista. Diga "meus projetos" para ver os nomes.`;
  }

  // Conversa comum nem consulta o banco: só segue se a mensagem pode ser sobre os projetos.
  const live = isLiveCheckRequest(prompt);
  let change = isChangeRequest(prompt);
  const shortAnswer = isChangeConfirmLoose(prompt) || isChangeCancelLoose(prompt);
  const knownProject = findProjectMention(prompt, KNOWN_PROJECTS) || fuzzyProjectMention(prompt, KNOWN_PROJECTS);
  // "pode ser azul em vez de verde", "e também aumenta": ajuste no pedido que está esperando.
  const amendLike = /\b(?:em vez|ao inves|na verdade|tambem|alem disso|e mais|mas|so que|corrigindo|aproveita|aproveitando|esqueci de dizer|faltou)\b/.test(normalizeText(prompt));
  if (!live && !change && !shortAnswer && !amendLike && !knownProject && !hasChangeSignal(prompt) && !hasProblemSignal(prompt)) return null;

  // Pedido esperando o "sim": qualquer jeito de dizer sim começa; qualquer "não" cancela.
  const pending = await registry.peekPending(params.uid, params.conversationId).catch(() => null);
  if (pending && isChangeCancelLoose(prompt)) {
    return (await registry.dropPending(params.uid, params.conversationId)) ? '👍 Cancelei o pedido. Não mexi em nada.' : null;
  }
  if (pending && isChangeConfirmLoose(prompt)) return startPending(service, registry, params);
  // Sem pedido esperando, "pode começar" e "cancela o pedido" não são com esta parte (seguem para o andamento/chat).
  if (!pending && (isChangeConfirm(prompt) || isChangeCancel(prompt))) return null;

  const projects = await registry.list(params.uid);
  let project = findProjectMention(prompt, projects) || (change || live ? fuzzyProjectMention(prompt, projects) : null);
  let instruction = change ? changeInstruction(prompt) : '';
  let startNow = isStartNow(prompt);

  // O dicionário não resolveu (frase diferente, projeto citado de outro jeito, "sim/não" com outras palavras):
  // pergunta ao cérebro (Gemini), que entende qualquer jeito de falar.
  const decided = (change && project) || (live && project && !change);
  let decision: BrainDecision | null = null;
  if (!decided && worthAskingBrain(prompt, projects, Boolean(pending))) {
    decision = await projectBrain()({ prompt, projects, pending: pending ? { projectName: pending.projectName, instruction: pending.instruction } : null }).catch(() => null);
  }
  if (decision) {
    const named = decision.project ? projects.find(p => p.name === decision!.project) || null : null;
    if (decision.intent === 'none') return null;
    if (decision.intent === 'list_projects') return listReport(registry, params.uid);
    if (decision.intent === 'readiness') return readinessReport(service, registry, params.uid, fetcher);
    if (decision.intent === 'cancel' && pending) {
      return (await registry.dropPending(params.uid, params.conversationId)) ? '👍 Cancelei o pedido. Não mexi em nada.' : null;
    }
    if (decision.intent === 'confirm' && pending) return startPending(service, registry, params);
    if (decision.intent === 'amend' && pending) {
      const target = named || projects.find(p => p.name === pending.projectName) || null;
      if (target) { project = target; change = true; instruction = decision.instruction; startNow = startNow || decision.startNow; }
    }
    if (decision.intent === 'live_check' && (named || project)) {
      const target = named || project!;
      if (!target.siteUrl) return `O projeto **${target.name}** não tem site cadastrado. Me mande: "projeto ${target.name}: site https://..."`;
      return formatLiveCheck(target.name, await liveSiteCheck(target, fetcher));
    }
    if (decision.intent === 'change') {
      change = true;
      project = named || project;
      instruction = decision.instruction.length >= 5
        ? `${decision.instruction}${normalizedDiffers(decision.instruction, prompt) ? ` (palavras do dono: "${prompt.replace(/\s+/g, ' ').slice(0, 600)}")` : ''}`.slice(0, 2000)
        : changeInstruction(prompt);
      startNow = startNow || decision.startNow;
      if (!project) {
        return `Entendi o pedido, mas não sei em qual projeto: ${projects.map(p => `**${p.name}**`).join(', ')}.\nRepita dizendo o nome (ex.: "no ${projects[0]?.name || 'Froc Rota'}, ${decision.instruction.slice(0, 80)}").`;
      }
    }
  }

  // Pedido com o link de um repositório que ainda não está na lista: vale só para este pedido.
  if (!project && change) {
    const repo = parseGithubRepoUrl(githubUrlsIn(prompt)[0]);
    if (repo) project = { id: `${repo.owner}-${repo.repo}`.toLowerCase(), name: repo.repo, aliases: [], owner: repo.owner, repo: repo.repo, siteUrl: null, androidPackage: null };
  }
  if (live && project && !change) {
    if (!project.siteUrl) return `O projeto **${project.name}** não tem site cadastrado. Me mande: "projeto ${project.name}: site https://..."`;
    return formatLiveCheck(project.name, await liveSiteCheck(project, fetcher));
  }
  if (change && project) {
    if (!project.repo || !project.owner) return `Para mexer no **${project.name}** preciso do repositório no GitHub. Me mande: **"projeto ${project.name}: repo https://github.com/dono/repo"** e depois repita o pedido.`;
    // Antes de gastar crédito: confere se o Froc IA consegue abrir o PR nesse repositório.
    const access = await writeAccess(service, project.owner, project.repo);
    if (access.ok === false) return `⛔ **Ainda não posso fazer pedidos em ${project.name}** (\`${project.owner}/${project.repo}\`): ${access.reason}\n\nNão comecei nada e nenhum crédito foi gasto. Depois de liberar, repita o pedido.`;
    await registry.savePending(params.uid, params.conversationId, project, instruction || changeInstruction(prompt));
    // "faz agora", "sem perguntar", "urgente": começa direto, sem esperar o "sim".
    if (startNow) return startPending(service, registry, params);
    const quick = parseTextSwap(instruction);
    const what = quick ? `trocar **"${quick.from}"** por **"${quick.to}"**` : `> ${instruction}`;
    return [
      `**${project.name}:** ${quick ? what : `\n${what}`}`,
      '',
      `${quick ? 'Leva poucos minutos.' : 'Eu aviso aqui o Pull Request assim que ele abrir.'} Responda **"pode começar"** (ou "sim", "pode", "manda") — ou **"cancela o pedido"**.`,
    ].join('\n');
  }
  return null;
}

const normalizedDiffers = (a: string, b: string) => {
  const n = (x: string) => x.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return n(a) !== n(b);
};

/** Começa o pedido que estava esperando (cria o trabalho e aciona o executor). */
async function startPending(service: ExternalAuditService, registry: ProjectRegistry, params: { uid: string; tenantId: string; conversationId: string }): Promise<string | null> {
  const pending = await registry.takePending(params.uid, params.conversationId);
  if (!pending) return null;
  const running = (await service.forConversation(params.uid, params.conversationId))
    .find(a => (a.status === 'queued' || a.status === 'running') && a.source.type === 'github' && a.source.owner === pending.owner && a.source.repo === pending.repo);
  if (running) return `Já tem um trabalho ${running.status === 'running' ? 'rodando' : 'na fila'} em **${running.label}** nesta conversa. Espere ele terminar e peça de novo, para os dois não mexerem nos mesmos arquivos.`;
  const created = await service.create({ uid: params.uid, tenantId: params.tenantId, conversationId: params.conversationId,
    source: { type: 'github', owner: pending.owner, repo: pending.repo, ref: null, url: `https://github.com/${pending.owner}/${pending.repo}` }, target: null,
    change: { instruction: pending.instruction, projectName: pending.projectName } });
  return formatChangeStarted(pending.projectName, created.label, pending.instruction, Boolean(created.dispatch?.success), created.dispatch?.message || '');
}

async function listReport(registry: ProjectRegistry, uid: string): Promise<string> {
  const projects = await registry.list(uid);
  return `📁 **Seus projetos (${projects.length}):**\n${projects.map(p => `- **${p.name}** — ${p.repo ? `\`${p.owner}/${p.repo}\`` : 'sem repositório cadastrado'}${p.siteUrl ? ` · ${p.siteUrl}` : ''}${p.androidPackage ? ` · app ${p.androidPackage}` : ''}`).join('\n')}\n\n` +
    'Para cadastrar ou completar: **"projeto Froc X: repo https://github.com/dono/repo site https://... app com.exemplo.app"**. Para tirar: **"remova o projeto Froc X"**.\n' +
    'Depois é só pedir do seu jeito, com o nome do projeto: **"no Froc Rota, adicione …"**, **"o login do Musa não funciona"**, **"confira o site do Froc Sobrenatural"**.';
}

async function readinessReport(service: ExternalAuditService, registry: ProjectRegistry, uid: string, fetcher: typeof fetch): Promise<string> {
  // Sem IA: só confere se o Froc IA consegue abrir PR em cada projeto e se o site responde.
  const projects = await registry.list(uid);
  const lines: string[] = [];
  for (const p of projects) {
    const repo = p.repo && p.owner ? await writeAccess(service, p.owner, p.repo) : null;
    const site = p.siteUrl ? await siteResponds(p.siteUrl, fetcher) : null;
    const status = repo?.ok === true && site !== false ? '✅' : repo?.ok === false ? '❌' : '⚠️';
    const repoText = !p.repo ? 'sem repositório cadastrado (só conferência do site)'
      : repo?.ok === true ? 'pode receber pedidos (Froc IA tem permissão de abrir PR)'
        : repo?.ok === false ? `**sem permissão de abrir PR**: ${repo.reason}` : `repositório cadastrado; ${repo?.reason}`;
    lines.push(`- ${status} **${p.name}** — ${repoText}${p.siteUrl ? ` · site ${site ? 'no ar' : 'NÃO respondeu'}` : ''}`);
  }
  const blocked = lines.filter(l => l.startsWith('- ❌')).length;
  return `🔎 **Prontidão para pedidos (não gasta crédito de IA):**\n${lines.join('\n')}\n\n` +
    (blocked ? `Corrija os ❌ antes de pedir nesses projetos: sem a permissão, o executor faria o trabalho e não conseguiria abrir o PR.` : 'Tudo pronto: os projetos com ✅ podem receber pedidos.') +
    '\n\n"meus projetos", "confira o site do X" e este teste não usam a IA. Só a auditoria e o pedido (depois do "pode começar") usam.';
}

/** O Froc IA consegue abrir PR neste repositório? (GitHub App ou token com escrita) */
/** Quem decide se este servidor tem credencial do GitHub (trocado nos testes). */
export let writeCredentialConfigured: () => boolean = () => hasWriteCredentialConfigured();
export function setWriteCredentialConfigured(fn: () => boolean) { writeCredentialConfigured = fn; }

/**
 * ok: true = pode abrir PR; false = a credencial existe mas não alcança o repositório (bloqueia antes de gastar);
 * null = este servidor não tem credencial própria (o executor do GitHub Actions usa a dele): não bloqueia.
 */
async function writeAccess(service: ExternalAuditService, owner: string, repo: string): Promise<{ ok: boolean | null; reason: string }> {
  try {
    await service.deps.writeApi(owner, repo);
    return { ok: true, reason: '' };
  } catch (error) {
    if (!writeCredentialConfigured()) return { ok: null, reason: 'não consigo conferir daqui (a credencial do GitHub fica no executor); ele confere ao abrir o PR' };
    return { ok: false, reason: error instanceof Error ? error.message.slice(0, 300) : 'sem acesso de escrita' };
  }
}

async function siteResponds(url: string, fetcher: typeof fetch): Promise<boolean> {
  try {
    const response = await fetcher(`${url.replace(/\/+$/, '')}/`, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(10_000) });
    return response.status < 400;
  } catch {
    return false;
  }
}

/** Andamento real de uma auditoria que ainda não terminou. */
export function auditProgressText(audit: ExternalAuditDoc, now: number): string {
  const minutes = Math.max(0, Math.round((now - audit.createdAt) / 60_000));
  const since = minutes < 1 ? 'agora há pouco' : `há ${minutes} min`;
  if (audit.status === 'queued') {
    const late = minutes >= 10;
    return `A auditoria de **${audit.label}** foi pedida ${since} e está na fila do executor${audit.dispatch?.success ? ' (já acionado no GitHub Actions)' : ''}. ` +
      (late ? 'Ainda não começou: se o disparo não pegou, o executor roda sozinho de hora em hora e eu escrevo aqui quando começar.'
        : 'Primeiro o GitHub Actions monta o executor isolado (leva alguns minutos); quando ele baixar o projeto, eu escrevo aqui.');
  }
  return `A auditoria de **${audit.label}** está rodando (pedida ${since}). ` +
    (audit.messageCount ? `Já escrevi ${audit.messageCount} atualização(ões) acima; ` : 'O executor já pegou o pedido; ') +
    (audit.change
      ? 'o link do Pull Request aparece aqui assim que ele abrir. O executor instala o projeto, faz o pedido e roda os testes e o build antes de entregar (nada vai sem conferir).'
      : 'as próximas etapas aparecem aqui sozinhas. Instalar, testar e corrigir um projeto inteiro costuma levar de 20 a 90 minutos (projetos grandes podem passar disso; o limite é de 3 horas).');
}

export interface ActionsRun { id: number; status: string; conclusion: string | null; event: string; createdAt: string; url: string; failedStep?: string | null }
/** Execuções recentes do workflow da auditoria (null quando o site não consegue consultar o GitHub). */
export type ActionsLookup = () => Promise<ActionsRun[] | null>;

function describeRun(run: ActionsRun): string {
  const when = new Date(run.createdAt).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
  const origin = run.event === 'schedule' ? 'automática' : run.event === 'workflow_dispatch' ? 'acionada pelo site' : run.event;
  const state = run.status !== 'completed'
    ? (run.status === 'in_progress' ? '⏳ rodando agora' : '🕒 esperando para começar')
    : run.conclusion === 'success' ? '✅ terminou sem erro'
      : `❌ ${run.conclusion === 'cancelled' ? 'cancelada' : 'falhou'}${run.failedStep ? ` no passo "${run.failedStep}"` : ''}`;
  return `- ${when} · ${origin} · ${state} — ${run.url}`;
}

/** Andamento real + o que o GitHub Actions está fazendo de fato (quando ainda não começou). */
export async function auditProgressReport(audit: ExternalAuditDoc, now: number, actions: ActionsLookup,
  redispatch: () => Promise<{ success: boolean; message: string } | null> = async () => null): Promise<string> {
  const base = auditProgressText(audit, now);
  if (audit.status !== 'queued') return base;
  let runs: ActionsRun[] | null = null;
  try { runs = await actions(); } catch { runs = null; }
  if (!runs) return `${base}\n\nNão consegui consultar o GitHub Actions daqui para ver por que ainda não começou.`;
  if (!runs.length) return `${base}\n\nO GitHub Actions não tem nenhuma execução do workflow de auditoria: o disparo não chegou lá.`;
  const lines = runs.slice(0, 3).map(describeRun);
  const latest = runs[0];
  const verdict = latest.status !== 'completed'
    ? 'Tem execução em andamento ou esperando: assim que ela pegar o pedido, eu escrevo aqui.'
    : latest.conclusion === 'success'
      ? 'A última execução terminou sem pegar este pedido; a próxima automática deve pegar.'
      : `A última execução falhou${latest.failedStep ? ` no passo "${latest.failedStep}"` : ''} antes de começar a auditoria. Esse é o problema a corrigir: abra o link e mande o texto do passo vermelho para o Claude.`;
  // Nada rodando nem esperando e o pedido continua parado: aciona de novo na hora.
  let retry = '';
  if (runs.every(run => run.status === 'completed')) {
    const again = await redispatch().catch(() => null);
    if (again) retry = again.success ? '\n\n🔁 Acionei o executor de novo agora; ele deve começar em alguns minutos.' : `\n\nTentei acionar de novo, mas o GitHub recusou: ${again.message}`;
  }
  return `${base}\n\n**No GitHub Actions agora:**\n${lines.join('\n')}\n\n${verdict}${retry}`;
}

let shared: ExternalAuditService | null = null;
export function externalAuditService(): ExternalAuditService {
  if (!isFirebaseAdminConfigured()) throw new ExternalAuditError('database_unavailable', 'Banco de dados indisponível no servidor.', 503);
  shared ||= new ExternalAuditService({
    db: adminDb as unknown as DbLike,
    dispatch: () => GithubAutomationService.dispatchWorkflow(EXTERNAL_AUDIT_WORKFLOW, process.env.GITHUB_BASE_BRANCH || 'main'),
    writeApi: (owner, repo) => resolveRepositoryWriteApi(owner, repo),
  });
  return shared;
}

/** Consulta real do workflow da auditoria no GitHub (com o passo que falhou, se falhou). */
export const githubActionsRuns: ActionsLookup = async () => {
  try {
    const runs = await GithubAutomationService.latestWorkflowRuns(EXTERNAL_AUDIT_WORKFLOW, process.env.GITHUB_BASE_BRANCH || 'main', 3);
    for (const run of runs) {
      if (run.status === 'completed' && run.conclusion !== 'success') {
        const failed = await GithubAutomationService.workflowRunFailedStep(run.id).catch(() => null);
        (run as ActionsRun).failedStep = failed?.step || null;
      }
    }
    return runs;
  } catch {
    return null;
  }
};

/** Ponto de entrada usado pelo chat (mesmo formato das respostas operacionais). */
export class ExternalAuditChatService {
  static async respond(params: ExecutionParams) {
    if (params.trustedUserRole !== 'admin' || !params.conversationId || !isFirebaseAdminConfigured()) return null;
    const tenantId = params.tenantId || `user:${params.userId}`;
    let text: string | null;
    let service: ExternalAuditService | null = null;
    try {
      service = externalAuditService();
      text = await externalAuditReply(service, { role: params.trustedUserRole, uid: params.userId, tenantId,
        conversationId: params.conversationId, prompt: params.prompt, hasAttachments: Boolean(params.attachments?.length) }, githubActionsRuns);
    } catch (error) {
      const asked = Boolean(auditRequestUrls(params.prompt)) || isMergeOkCommand(params.prompt) || isOpenPullRequestCommand(params.prompt) || isAuditStatusQuestion(params.prompt) ||
        Boolean(parseProjectCommand(params.prompt)) || isChangeConfirm(params.prompt);
      // Um link do GitHub sem pedido de auditoria segue para o chat normal mesmo se a consulta falhar.
      if (!asked) return null;
      text = `⚠️ ${error instanceof Error ? error.message : 'Não consegui registrar a auditoria agora.'}`;
    }
    if (!text || !service) return null;
    let executionId = `external-audit-chat-${Date.now()}`;
    try {
      executionId = await service.postExchange({ uid: params.userId, tenantId, conversationId: params.conversationId, prompt: params.prompt, reply: text });
    } catch (error) {
      console.warn('[external-audit] resposta entregue; histórico indisponível.', error instanceof Error ? error.message : error);
    }
    return { text, modelUsed: 'external-audit', executionId, consumedCredits: 0, citations: [], fallbackUsed: false,
      operationalControl: { kind: 'external_audit' }, evidence: { researchStatus: 'not_requested', ragStatus: 'not_requested',
        socialSearchStatus: 'not_requested', siteAuditStatus: 'not_requested', siteAuditPages: 0,
        sourceCount: 0, sourceDomains: [], socialPlatforms: [] } };
  }
}
