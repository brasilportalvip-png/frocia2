/**
 * Textos que o Froc IA escreve na conversa durante a auditoria.
 * Só relatam o que o executor realmente fez (nada é inventado ou presumido).
 */
export interface AuditCheckSummary { id: string; command: string; passed: boolean; skipped?: boolean; exitCode: number | null; excerpt?: string; environment?: string[] }
export interface AuditFindingSummary { id: string; severity: 'critica' | 'alta' | 'media' | 'baixa'; category: string; file: string | null; line: number | null; title: string; evidence?: string; recommendation?: string }

const SEVERITY = { critica: '🔴 Crítica', alta: '🟠 Alta', media: '🟡 Média', baixa: '⚪ Baixa' } as const;

function checkLine(check: AuditCheckSummary): string {
  if (check.skipped) return `- \`${check.command}\` — não rodou (a instalação falhou)`;
  if (!check.passed && check.environment?.length) return `- \`${check.command}\` — ✅ passou, menos o(s) teste(s) que precisam de um serviço que o executor não tem (ex.: banco): ${check.environment.join('; ')}`;
  return `- \`${check.command}\` — ${check.passed ? '✅ passou' : `❌ falhou (código ${check.exitCode})`}`;
}

function excerptBlock(checks: AuditCheckSummary[]): string {
  const failing = checks.filter(c => !c.passed && !c.skipped && c.excerpt && !c.environment?.length).slice(0, 2);
  return failing.map(c => `\n\nSaída de \`${c.command}\` (final):\n\`\`\`\n${String(c.excerpt).slice(-1200)}\n\`\`\``).join('');
}

export function formatAuditEvent(event: Record<string, any>): string | null {
  switch (event?.type) {
    case 'source': {
      const where = event.baseSha ? ` (branch \`${event.defaultBranch || 'padrão'}\`, commit \`${String(event.baseSha).slice(0, 7)}\`)` : '';
      const checks = Array.isArray(event.checks) && event.checks.length
        ? `Vou rodar: ${event.checks.map((c: string) => `\`${c}\``).join(', ')}.`
        : 'Este projeto não tem package.json na raiz, então não há instalação/testes automáticos; vou analisar o código.';
      return `📥 Baixei **${event.sourceLabel}**${where}: ${event.fileCount} arquivos. ${checks}`;
    }
    case 'checks_before': {
      const checks = (event.checks || []) as AuditCheckSummary[];
      if (!checks.length) return null;
      const failing = checks.filter(c => !c.passed && !c.skipped && !c.environment?.length).length;
      return `🧪 **Antes de mexer em qualquer coisa:**\n${checks.map(checkLine).join('\n')}\n\n${event.change ? `${failing ? `${failing} verificação(ões) já falhavam antes do pedido (não vou mexer nelas). ` : 'Tudo passou. '}Agora vou ler o código e planejar o pedido.` : failing ? `${failing} verificação(ões) falhando. Agora a IA está lendo o código e as saídas para achar as causas.` : 'Tudo passou. Agora a IA está lendo o código para achar defeitos que os testes não pegam.'}${excerptBlock(checks)}`;
    }
    case 'findings': {
      const findings = (event.findings || []) as AuditFindingSummary[];
      if (!findings.length) return `🔍 ${event.summary || ''}\n\nNão achei defeitos com evidência suficiente para corrigir.`;
      const top = findings.slice(0, 12).map(f => `- ${SEVERITY[f.severity]} · ${f.title}${f.file ? ` — \`${f.file}${f.line ? `:${f.line}` : ''}\`` : ''}`);
      const more = findings.length > 12 ? `\n- …e mais ${findings.length - 12} (todos vão na descrição do Pull Request).` : '';
      const team = Array.isArray(event.specialists) && event.specialists.length
        ? `\nEspecialistas: ${event.specialists.map((s: any) => `${s.label} ${s.ok ? `(${s.count})` : '(não respondeu)'}`).join(', ')}.`
        : '';
      return `🔍 **Achei ${findings.length} problema(s):**${team}\n${top.join('\n')}${more}\n\n${event.summary || ''}\n\nAgora vou provar cada um com teste antes de corrigir.`;
    }
    case 'browser_before': {
      if (!event.applicable) return `🌐 Teste no navegador: não se aplica aqui (${event.reason || 'sem build de site'}).`;
      const pages = (event.pages || []) as Array<{ path: string; errors: number }>;
      const withErrors = pages.filter(p => p.errors > 0);
      return `🌐 **Abri o site no navegador (Chromium) antes de mexer:** ${pages.length} página(s) visitada(s)${withErrors.length ? `, ${withErrors.length} já com erro antes da auditoria (${withErrors.map(p => p.path).join(', ')})` : ', sem erros'}. Toda correção vai ser conferida de novo no navegador: erro novo desfaz a correção.`;
    }
    case 'lock': {
      const tests = (event.tests || []) as string[];
      return tests.length
        ? `🔒 **Travei o comportamento atual** dos arquivos que vão mudar com ${tests.length} teste(s) que passam agora (${tests.map(t => `\`${t}\``).join(', ')}). A correção só fica se eles continuarem passando: assim só o defeito muda.${event.dropped ? ` (${event.dropped} teste(s) de trava descartado(s) por não descreverem o código atual.)` : ''}`
        : '🔒 Não consegui travar o comportamento atual com testes; a correção vai depender da prova, das verificações e do revisor.';
    }
    case 'investigate_start': {
      const list = (event.findings || []) as AuditFindingSummary[];
      return `🕵️ **Antes de acreditar em qualquer achado, vou investigar cada um no código** — abrir os arquivos, procurar quem usa, ver se roda no site de verdade. Investigando: ${list.map(f => f.id).join(', ')}.`;
    }
    case 'investigation': {
      const icon = { real: '✅ defeito real e usado pelo site', falso: '❌ falso: não é defeito', dono: '🛑 é decisão do projeto, não defeito', morto: '💤 código que o site não usa', inconclusivo: '❔ investigação inconclusiva' } as Record<string, string>;
      return `🕵️ **${event.id} ${event.title}** — ${icon[event.verdict] || event.verdict}${event.steps ? ` (${event.steps} passo(s) de investigação)` : ''}.\n${String(event.evidence || '').slice(0, 400)}`;
    }
    case 'proof_start': {
      const list = (event.findings || []) as AuditFindingSummary[];
      return `🧪 **Provando ${list.map(f => `${f.id} ${f.title}`).join('; ')}:** escrevo um teste, rodo, leio a saída e ajusto até ele falhar pelo motivo certo. Sem prova, não mexo.`;
    }
    case 'proof': {
      const proven = (event.proven || []) as AuditFindingSummary[];
      const unproven = (event.unproven || []) as AuditFindingSummary[];
      return [
        `🔬 **Resultado das provas:** ${proven.length} defeito(s) comprovado(s) por teste, ${unproven.length} não comprovado(s).`,
        ...proven.map(f => `- ✅ ${f.id} ${f.title} — o teste falhou como esperado: é defeito de verdade`),
        ...unproven.map(f => `- ⏸️ ${f.id} ${f.title} — ${(f as any).reason || 'não consegui provar'}; **não vou mexer** (fica para sua decisão)`),
      ].join('\n');
    }
    case 'review': {
      const approved = (event.approved || []) as string[];
      const rejected = (event.rejected || []) as Array<{ path: string; reason: string }>;
      return [
        `👀 **Revisor independente${event.reviewer ? ` (${event.reviewer})` : ''}**, que procura mudança de comportamento e de regra de negócio: ${approved.length} arquivo(s) aprovado(s), ${rejected.length} rejeitado(s).`,
        ...approved.map(p => `- ✅ \`${p}\``),
        ...rejected.map(r => `- ❌ \`${r.path}\` — ${r.reason} (desfeito)`),
      ].join('\n');
    }
    case 'round': {
      const files = Array.isArray(event.files) && event.files.length ? ` Arquivos: ${event.files.slice(0, 10).map((f: string) => `\`${f}\``).join(', ')}.` : '';
      const checks = Array.isArray(event.checks) && event.checks.length ? `\n${(event.checks as AuditCheckSummary[]).map(checkLine).join('\n')}` : '';
      if (event.accepted) return `🛠️ **Rodada ${event.round} de correção aceita:** ${event.message}.${files}\nRodei tudo de novo:${checks}`;
      return `↩️ **Rodada ${event.round} descartada:** ${event.message}.${files}${checks ? `\nResultado que me fez desfazer:${checks}` : ''}`;
    }
    case 'change_plan': {
      if (!event.viable) return `🧭 **Li o projeto e não vou mexer:** ${event.reason || 'o pedido não ficou claro o bastante para fazer com segurança'}.`;
      const files = Array.isArray(event.files) ? event.files : [];
      return `🧭 **Plano do pedido:** ${event.plan || ''}\nArquivos que vou mexer: ${files.map((f: string) => `\`${f}\``).join(', ')}.${event.testable ? ' Vou escrever um teste do pedido antes.' : ' Este pedido não dá para provar com teste automático; vou depender das verificações e do revisor.'}`;
    }
    case 'change_test': {
      return event.ok
        ? `🧪 **Teste do pedido pronto** (\`${event.path}\`): ele falha agora porque o pedido ainda não existe; vai passar quando eu terminar.`
        : `🧪 Não consegui um teste confiável para o pedido (${event.reason || 'sem motivo'}). Sigo sem ele, com as verificações e o revisor.`;
    }
    default:
      return null;
  }
}

export function formatAuditStarted(label: string, dispatchOk: boolean, dispatchMessage: string): string {
  return [
    `Certo. Vou fazer a auditoria completa de **${label}**, do mesmo jeito que um engenheiro faria:`,
    '1. baixar o projeto no executor isolado (sem nenhuma chave do Froc IA);',
    '2. instalar e rodar tipos, lint, testes e build;',
    '3. achar os erros com evidência;',
    '4. corrigir e rodar tudo de novo — correção que quebra algo é desfeita;',
    '5. abrir o Pull Request para você só clicar em Merge.',
    '',
    dispatchOk
      ? 'Já acionei o executor. Vou escrevendo o andamento aqui nesta conversa.'
      : `O pedido está na fila, mas não consegui acionar o executor agora (${dispatchMessage}). Ele roda sozinho de hora em hora e eu escrevo aqui quando começar.`,
  ].join('\n');
}

export function formatAuditFinished(input: {
  label: string; change?: string | null; prUrl: string | null; prNumber: number | null; changedFiles: string[]; verified: boolean;
  checksAfter: AuditCheckSummary[]; findingsCount: number; prError?: string | null;
  proven?: AuditFindingSummary[]; undecided?: Array<AuditFindingSummary & { reason: string }>; notes?: string[];
}): string {
  const order = { critica: 0, alta: 1, media: 2, baixa: 3 } as Record<string, number>;
  const undecided = [...(input.undecided || [])].sort((a, b) => (order[a.severity] ?? 9) - (order[b.severity] ?? 9) || a.id.localeCompare(b.id));
  const decide = undecided.length
    ? `\n\n**Precisa da sua decisão (não mexi) — ${undecided.length} achado(s), dos mais graves para os menos:**\n${undecided.slice(0, 30).map(f => `- ${SEVERITY[f.severity] || ''} ${f.id} ${f.title}${f.file ? ` — \`${f.file}\`` : ''}: ${f.reason}`).join('\n')}`
    : '';
  const notesText = (input.notes || []).length ? `\n\n**Observações do executor:**\n${(input.notes || []).slice(0, 8).map(n => `- ${n}`).join('\n')}` : '';
  const provenText = (input.proven || []).length
    ? `\n\n**Corrigido e provado:**\n${(input.proven || []).map(f => `- ${f.id} ${f.title}${f.file ? ` — \`${f.file}\`` : ''}`).join('\n')}`
    : '';
  if (input.change) return formatChangeFinished({ ...input, change: input.change });
  if (!input.changedFiles.length) {
    return `✅ **Auditoria de ${input.label} concluída.** Nenhuma correção passou pela prova, pelos testes e pelo revisor, então não abri Pull Request (não mexi em nada).${decide}${notesText}`;
  }
  const tested = input.verified
    ? `Cada correção tem teste-prova (falhava antes, passa depois) e foi aprovada pelo revisor independente. Testado no executor isolado depois das correções:\n${input.checksAfter.map(checkLine).join('\n')}`
    : 'Este projeto não tem testes automáticos que eu consiga rodar: **revise o PR com atenção** antes do merge.';
  if (!input.prUrl) {
    return `⚠️ **Auditoria de ${input.label} concluída, mas não consegui abrir o Pull Request:** ${input.prError || 'erro desconhecido'}\n\nAs correções (${input.changedFiles.length} arquivo(s)) estão guardadas. Quando resolver o acesso, diga **"abra o PR"** que eu abro.${provenText}\n\n${tested}${decide}`;
  }
  return [
    `✅ **Pronto. Abri o Pull Request #${input.prNumber}:** ${input.prUrl}`,
    '',
    `- ${input.changedFiles.length} arquivo(s) corrigido(s): ${input.changedFiles.slice(0, 12).map(f => `\`${f}\``).join(', ')}${input.changedFiles.length > 12 ? '…' : ''}`,
    `- ${input.findingsCount} achado(s) com evidência na descrição do PR`,
    provenText.trim(),
    '',
    tested,
    decide.trim(),
    notesText.trim(),
    '',
    'Agora vou esperar o CI e o preview do PR ficarem prontos antes de te dizer para dar Merge.',
  ].join('\n');
}

/** Fim de um pedido específico ("adicione…"): o que foi feito, como foi testado e o PR. */
function formatChangeFinished(input: {
  label: string; change: string; prUrl: string | null; prNumber: number | null; changedFiles: string[]; verified: boolean;
  checksAfter: AuditCheckSummary[]; prError?: string | null; proven?: AuditFindingSummary[];
  undecided?: Array<AuditFindingSummary & { reason: string }>; notes?: string[];
}): string {
  const notesText = (input.notes || []).length ? `\n\n**Observações do executor:**\n${(input.notes || []).slice(0, 8).map(n => `- ${n}`).join('\n')}` : '';
  if (!input.changedFiles.length) {
    const why = (input.undecided || []).map(u => `- ${u.reason}`).slice(0, 5).join('\n');
    return `⚠️ **Não consegui entregar o pedido em ${input.label}** com segurança, então não mexi em nada.\n\nPedido: "${input.change}"${why ? `\n\n**Por quê:**\n${why}` : ''}${notesText}\n\nVocê pode explicar com mais detalhes (qual tela, qual texto, qual comportamento) e pedir de novo.`;
  }
  const tested = input.verified
    ? `Rodei tudo de novo no executor isolado depois da mudança:\n${input.checksAfter.map(checkLine).join('\n')}${(input.proven || []).length ? '\nO pedido tem teste próprio (falhava antes, passa depois) e passou pelo revisor independente.' : '\nO revisor independente aprovou a mudança.'}`
    : 'Este projeto não tem testes automáticos que eu consiga rodar: **confira o PR e o preview com atenção** antes do merge.';
  if (!input.prUrl) {
    return `⚠️ **Fiz o pedido em ${input.label}, mas não consegui abrir o Pull Request:** ${input.prError || 'erro desconhecido'}\n\nAs mudanças (${input.changedFiles.length} arquivo(s)) estão guardadas. Quando resolver o acesso, diga **"abra o PR"**.\n\n${tested}`;
  }
  return [
    `✅ **Pedido feito em ${input.label}. Abri o Pull Request #${input.prNumber}:** ${input.prUrl}`,
    '',
    `Pedido: "${input.change}"`,
    `- ${input.changedFiles.length} arquivo(s): ${input.changedFiles.slice(0, 12).map(f => `\`${f}\``).join(', ')}${input.changedFiles.length > 12 ? '…' : ''}`,
    '',
    tested,
    notesText.trim(),
    '',
    'Agora vou esperar o CI e o preview do PR antes de te dizer para dar Merge.',
  ].join('\n');
}

export function formatChangeStarted(projectName: string, label: string, instruction: string, dispatchOk: boolean, dispatchMessage: string): string {
  return dispatchOk
    ? `⏳ Fazendo em **${projectName}**. Te aviso aqui quando o Pull Request estiver pronto para o Merge.`
    : `O pedido está na fila, mas não consegui acionar o executor agora (${dispatchMessage}). Ele roda sozinho de hora em hora e eu aviso aqui quando terminar.`;
}

/**
 * Pedido do dono: UMA mensagem no fim, já com o PR e o CI (em vez de um relatório por etapa).
 * Os detalhes (testes, arquivos, observações) ficam na descrição do PR.
 */
export function formatChangeReady(input: { label: string; prNumber: number | null; prUrl: string | null; changedFiles: string[];
  ci: { failed: string[]; timedOut: boolean; hasCi: boolean; previewUrl: string | null } }): string {
  const files = `${input.changedFiles.length} arquivo(s): ${input.changedFiles.slice(0, 6).map(f => `\`${f}\``).join(', ')}${input.changedFiles.length > 6 ? '…' : ''}`;
  const preview = input.ci.previewUrl ? `\nPreview: ${input.ci.previewUrl}` : '';
  if (input.ci.failed.length) return `❌ **PR #${input.prNumber} pronto, mas o CI falhou** (${input.ci.failed.join(', ')}). **Não dê Merge.** ${input.prUrl}`;
  const wait = input.ci.timedOut ? ' O CI ainda está rodando: dê Merge quando ficar verde no GitHub.' : '';
  return `✅ **Pronto: PR #${input.prNumber}** — ${input.prUrl}\n${files}${preview}\n\nPode dar **Merge** e me dizer **"merge ok"**.${wait}`;
}

export function formatAuditFailed(label: string, message: string): string {
  return `❌ **A auditoria de ${label} parou:** ${message}\n\nSe quiser, mande o pedido de novo.`;
}

export function formatCiResult(input: { prNumber: number | null; prUrl: string | null; checks: Array<{ name: string; conclusion: string | null; status: string; url: string }>;
  statuses: Array<{ context: string; state: string; url: string | null }>; failed: string[]; previewUrl: string | null; timedOut: boolean }): string {
  const lines = [
    ...input.checks.map(c => `- ${c.status !== 'completed' ? '⏳' : c.conclusion && ['success', 'neutral', 'skipped'].includes(c.conclusion) ? '✅' : '❌'} ${c.name}${c.url ? ` — ${c.url}` : ''}`),
    ...input.statuses.map(c => `- ${c.state === 'pending' ? '⏳' : c.state === 'success' ? '✅' : '❌'} ${c.context}${c.url ? ` — ${c.url}` : ''}`),
  ];
  if (!lines.length) return `ℹ️ O repositório não tem CI nem preview configurados para o PR #${input.prNumber}: só valem os testes que rodei no executor. Confira o PR e, se estiver de acordo, dê **Merge** e me diga **"merge ok"**.`;
  const preview = input.previewUrl ? `\n\n🌐 Preview para você ver funcionando antes do Merge: ${input.previewUrl}` : '';
  if (input.failed.length) return `❌ **O CI do PR #${input.prNumber} falhou** em: ${input.failed.join(', ')}. **Não dê Merge ainda.**\n${lines.join('\n')}${preview}\n\nMe peça "como está a auditoria?" ou mande o erro para o Claude revisar.`;
  if (input.timedOut) return `⏳ O CI do PR #${input.prNumber} ainda não terminou depois do tempo de espera:\n${lines.join('\n')}${preview}\n\nQuando ficar tudo verde no GitHub, pode dar Merge e me dizer **"merge ok"**.`;
  return `✅ **CI do PR #${input.prNumber} verde.**\n${lines.join('\n')}${preview}\n\nPode conferir e dar **Merge** (${input.prUrl}) e me dizer **"merge ok"**.`;
}
